/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "ota.h"

#include "buzzer_manager.h"
#include "diagnostics.h"

#include <app/clusters/ota-requestor/BDXDownloader.h>
#include <app/clusters/ota-requestor/DefaultOTARequestor.h>
#include <app/clusters/ota-requestor/DefaultOTARequestorDriver.h>
#include <app/clusters/ota-requestor/DefaultOTARequestorStorage.h>
#include <app/server/Server.h>
#include <platform/CHIPDeviceLayer.h>
#include <platform/nrfconnect/OTAImageProcessorImpl.h>
#include <platform/nrfconnect/Reboot.h>

#include <bootutil/image.h>
#include <dfu/dfu_target.h>
#include <psa/crypto.h>

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/logging/log_ctrl.h>
#include <zephyr/storage/flash_map.h>

#include <algorithm>
#include <cstring>

LOG_MODULE_REGISTER(ota, CONFIG_CHIP_APP_LOG_LEVEL);

using namespace ::chip;
using namespace ::chip::DeviceLayer;

namespace
{
/* The opener is on for a few seconds at most. */
constexpr uint32_t kOpenerActiveRetryMs = 1000;
/* Time for the reply to the provider to leave before the restart. */
constexpr uint32_t kRestartDelayMs = CHIP_DEVICE_CONFIG_OTA_REQUESTOR_REBOOT_DELAY_MS;

class HashOperation {
public:
	~HashOperation() { psa_hash_abort(&mOperation); }
	psa_hash_operation_t *Get() { return &mOperation; }

private:
	psa_hash_operation_t mOperation = PSA_HASH_OPERATION_INIT;
};

/*
 * Compare the image in the second slot with the SHA-256 it carries.
 *
 * This catches a download that was not stored completely or correctly, without
 * a restart. It says nothing about who made the image: MCUboot checks the
 * signature, after the restart and before it erases anything.
 */
bool IsStoredImageComplete(const flash_area *slot)
{
	uint8_t buffer[256];
	image_header header;

	if (flash_area_read(slot, 0, &header, sizeof(header)) != 0 || header.ih_magic != IMAGE_MAGIC) {
		return false;
	}

	const uint64_t hashedSize =
		static_cast<uint64_t>(header.ih_hdr_size) + header.ih_img_size + header.ih_protect_tlv_size;

	if (hashedSize >= slot->fa_size) {
		return false;
	}

	HashOperation hash;
	uint8_t digest[PSA_HASH_LENGTH(PSA_ALG_SHA_256)];
	size_t digestSize;

	if (psa_hash_setup(hash.Get(), PSA_ALG_SHA_256) != PSA_SUCCESS) {
		return false;
	}

	const off_t end = static_cast<off_t>(hashedSize);

	for (off_t offset = 0; offset < end;) {
		const size_t size = std::min<size_t>(sizeof(buffer), end - offset);

		if (flash_area_read(slot, offset, buffer, size) != 0 ||
		    psa_hash_update(hash.Get(), buffer, size) != PSA_SUCCESS) {
			return false;
		}
		offset += size;
	}

	if (psa_hash_finish(hash.Get(), digest, sizeof(digest), &digestSize) != PSA_SUCCESS) {
		return false;
	}

	/* The unprotected TLVs follow the hashed part. */
	image_tlv_info info;

	if (flash_area_read(slot, end, &info, sizeof(info)) != 0 || info.it_magic != IMAGE_TLV_INFO_MAGIC) {
		return false;
	}

	const off_t tlvEnd = end + info.it_tlv_tot;

	for (off_t offset = end + sizeof(info); offset < tlvEnd;) {
		image_tlv tlv;

		if (flash_area_read(slot, offset, &tlv, sizeof(tlv)) != 0) {
			return false;
		}
		offset += sizeof(tlv);

		if (tlv.it_type == IMAGE_TLV_SHA256) {
			return tlv.it_len == digestSize && flash_area_read(slot, offset, buffer, digestSize) == 0 &&
			       memcmp(buffer, digest, digestSize) == 0;
		}
		offset += tlv.it_len;
	}

	return false;
}

bool IsStoredImageComplete()
{
	const flash_area *slot;

	if (flash_area_open(PARTITION_ID(slot1_partition), &slot) != 0) {
		return false;
	}

	const bool complete = IsStoredImageComplete(slot);

	flash_area_close(slot);
	return complete;
}

[[noreturn]] void Restart()
{
	PlatformMgr().HandleServerShuttingDown();
	k_msleep(CHIP_DEVICE_CONFIG_SERVER_SHUTDOWN_ACTIONS_SLEEP_MS);
	LOG_PANIC(); /* write out what is still buffered */

	while (true) {
		/* Interrupts stay locked from the check to the reset, so that
		 * the opener cannot be switched on in between. */
		const unsigned int key = irq_lock();

		if (!BuzzerMgr().IsActive()) {
			Diagnostics::NoteUpdateReboot();
			Reboot(SoftwareRebootReason::kSoftwareUpdate);
		}

		/* Switched on by the button just now. Its timer switches it off
		 * without any help from this thread. */
		irq_unlock(key);
		k_msleep(kOpenerActiveRetryMs);
	}
}

/* Hand the image over to MCUboot and restart, as soon as the opener is off. */
void InstallWhenOpenerIsOff(System::Layer *, void *)
{
	if (BuzzerMgr().IsActive()) {
		LOG_INF("Opener active, the update waits");
		(void)SystemLayer().StartTimer(System::Clock::Milliseconds32(kOpenerActiveRetryMs),
					       InstallWhenOpenerIsOff, nullptr);
		return;
	}

	const int err = dfu_target_schedule_update(-1);

	if (err != 0) {
		LOG_ERR("Failed to hand the update over to MCUboot: %d", err);
		GetRequestorInstance()->CancelImageUpdate();
		return;
	}

	LOG_INF("Restarting to install the update");
	Restart();
}

class ImageProcessor : public OTAImageProcessorImpl {
public:
	/* The provider has agreed. An error makes the requestor give up on this
	 * update and go back to idle. */
	CHIP_ERROR Apply() override
	{
		if (!IsStoredImageComplete()) {
			LOG_ERR("The downloaded image is damaged, not installing it");
			return CHIP_ERROR_INTEGRITY_CHECK_FAILED;
		}

		return SystemLayer().StartTimer(System::Clock::Milliseconds32(kRestartDelayMs), InstallWhenOpenerIsOff,
						nullptr);
	}

	/* Called if the version that was to be installed is the one running. In
	 * overwrite mode there is nothing left to confirm. */
	CHIP_ERROR ConfirmCurrentImage() override
	{
		LOG_INF("Update installed");
		SetImageConfirmed();
		return OTAImageProcessorImpl::ConfirmCurrentImage();
	}
};

DefaultOTARequestorStorage sStorage;
DefaultOTARequestorDriver sDriver;
BDXDownloader sDownloader;
DefaultOTARequestor sRequestor;
ImageProcessor sImageProcessor;

void EventHandler(const ChipDeviceEvent *event, intptr_t)
{
	if (event->Type != DeviceEventType::kOtaStateChanged) {
		return;
	}

	switch (event->OtaStateChanged.newState) {
	case kOtaDownloadInProgress:
		LOG_INF("Update: download started");
		break;
	case kOtaDownloadComplete:
		LOG_INF("Update: download complete");
		break;
	case kOtaDownloadFailed:
	case kOtaDownloadAborted:
		LOG_WRN("Update: download failed");
		break;
	default:
		break;
	}
}
} /* namespace */

namespace Ota
{
void Init()
{
	sImageProcessor.SetOTADownloader(&sDownloader);
	sDownloader.SetImageProcessorDelegate(&sImageProcessor);
	sStorage.Init(Server::GetInstance().GetPersistentStorage());

	CHIP_ERROR err = sRequestor.Init(Server::GetInstance(), sStorage, sDriver, sDownloader);

	if (err != CHIP_NO_ERROR) {
		LOG_ERR("Failed to start the OTA requestor: %" CHIP_ERROR_FORMAT, err.Format());
	}

	SetRequestorInstance(&sRequestor);
	sDriver.Init(&sRequestor, &sImageProcessor);

	(void)PlatformMgr().AddEventHandler(EventHandler, 0);
}
} /* namespace Ota */
