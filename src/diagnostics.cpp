/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "diagnostics.h"

#include <platform/CHIPDeviceLayer.h>
#include <platform/ThreadStackManager.h>

#include <openthread/link.h>
#include <openthread/thread.h>

#include <app_version.h>
#include <zephyr/devicetree.h>
#include <zephyr/drivers/hwinfo.h>
#include <zephyr/init.h>
#include <zephyr/kernel.h>
#include <zephyr/linker/devicetree_regions.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/crc.h>

LOG_MODULE_REGISTER(diagnostics, CONFIG_CHIP_APP_LOG_LEVEL);

namespace
{
constexpr uint32_t kMagic = 0x42555A31; /* "BUZ1", change it with the layout */
constexpr int32_t kUnknown = INT32_MIN;

struct Record {
	uint32_t magic;
	uint32_t resetCause;
	uint32_t bootCount;
	uint32_t detachCount;
	uint32_t recoveryReboots;
	Diagnostics::RebootReason rebootReason;
	int32_t parentRssi;
	int32_t batteryMv;
	uint32_t crc; /* over everything above */
};

/* In RAM that neither this image nor MCUboot uses for anything else, see
 * boards/xiao_nrf54l15_memory_map.dtsi. Not __noinit: MCUboot runs before every
 * start of the application and would overwrite that. */
#define RECORD_NODE DT_NODELABEL(diagnostics_ram)

Z_GENERIC_SECTION(LINKER_DT_NODE_REGION_NAME(RECORD_NODE)) Record sDiagnosticsRecord;

static_assert(sizeof(Record) <= DT_REG_SIZE(RECORD_NODE));

/* What sDiagnosticsRecord held when this run started. */
Record sPrevious;
bool sPreviousValid;

k_spinlock sLock;

uint32_t Checksum(const Record &record)
{
	return crc32_ieee(reinterpret_cast<const uint8_t *>(&record), offsetof(Record, crc));
}

template <typename Change> void Update(Change change)
{
	k_spinlock_key_t key = k_spin_lock(&sLock);

	change(sDiagnosticsRecord);
	sDiagnosticsRecord.crc = Checksum(sDiagnosticsRecord);

	k_spin_unlock(&sLock, key);
}

int OnBoot()
{
	uint32_t cause = 0;

	/* Has to run before the Matter stack starts, which reads the reset
	 * cause for its own diagnostics and clears it. */
	(void)hwinfo_get_reset_cause(&cause);

	sPreviousValid = sDiagnosticsRecord.magic == kMagic &&
			 sDiagnosticsRecord.crc == Checksum(sDiagnosticsRecord);

	if (sPreviousValid) {
		sPrevious = sDiagnosticsRecord;
	}

	Update([cause](Record &record) {
		if (!sPreviousValid) {
			record = {};
			record.magic = kMagic;
			record.parentRssi = kUnknown;
			record.batteryMv = kUnknown;
		}

		record.resetCause = cause;
		record.bootCount++;
		record.rebootReason = Diagnostics::RebootReason::kNone;
	});

	return 0;
}

SYS_INIT(OnBoot, POST_KERNEL, CONFIG_KERNEL_INIT_PRIORITY_DEFAULT);

const char *ResetCauseName(uint32_t cause)
{
	if (cause & RESET_WATCHDOG) {
		return "watchdog";
	}
	if (cause & RESET_CPU_LOCKUP) {
		return "CPU lockup";
	}
	if (cause & RESET_SOFTWARE) {
		return "software";
	}
	if (cause & RESET_PIN) {
		return "reset pin";
	}
	if (cause & RESET_DEBUG) {
		return "debugger";
	}
	return cause == 0 ? "not reported" : "other";
}

const char *RebootReasonName(Diagnostics::RebootReason reason)
{
	switch (reason) {
	case Diagnostics::RebootReason::kThreadDetached:
		return "Thread detached for too long";
	case Diagnostics::RebootReason::kInitFailed:
		return "start-up failed";
	case Diagnostics::RebootReason::kUpdate:
		return "firmware update";
	default:
		return "none";
	}
}

/* What the radio knows about the connection to the Thread parent. */
struct Link {
	int64_t takenAtMs;
	int32_t averageRssi;
	int32_t lastRssi;
	uint32_t frames;
	uint32_t retries;
	uint16_t parentRloc16;
};

/* Only used on the Matter thread. Both count from the start of the device. */
Link sPeriodStart;
int64_t sDetachedAtMs;

Link ReadLink()
{
	using namespace chip::DeviceLayer;

	Link link = { .takenAtMs = k_uptime_get(), .averageRssi = kUnknown, .lastRssi = kUnknown };
	int8_t rssi = 0;
	otRouterInfo parent = {};

	ThreadStackMgr().LockThreadStack();

	otInstance *instance = ThreadStackMgrImpl().OTInstance();

	if (otThreadGetParentAverageRssi(instance, &rssi) == OT_ERROR_NONE) {
		link.averageRssi = rssi;
	}
	if (otThreadGetParentLastRssi(instance, &rssi) == OT_ERROR_NONE) {
		link.lastRssi = rssi;
	}
	if (otThreadGetParentInfo(instance, &parent) == OT_ERROR_NONE) {
		link.parentRloc16 = parent.mRloc16;
	}

	const otMacCounters *counters = otLinkGetCounters(instance);

	link.frames = counters->mTxTotal;
	link.retries = counters->mTxRetry;

	ThreadStackMgr().UnlockThreadStack();

	return link;
}

/* 0 dBm stands for unknown, no radio ever reports it here. */
int32_t RssiForLog(int32_t rssi)
{
	return rssi == kUnknown ? 0 : rssi;
}

uint32_t SecondsBetween(int64_t fromMs, int64_t toMs)
{
	return static_cast<uint32_t>((toMs - fromMs) / MSEC_PER_SEC);
}
} /* namespace */

namespace Diagnostics
{
void LogBootReport()
{
	LOG_INF("Boot %u, firmware %s, reset cause: %s (0x%x)", sDiagnosticsRecord.bootCount,
		APP_VERSION_EXTENDED_STRING, ResetCauseName(sDiagnosticsRecord.resetCause),
		sDiagnosticsRecord.resetCause);

	if (!sPreviousValid) {
		LOG_INF("No data from a previous run (power was removed, or first boot)");
		return;
	}

	LOG_INF("Previous run: requested reboot: %s, recovery reboots in a row: %u, detach count: %u",
		RebootReasonName(sPrevious.rebootReason), sPrevious.recoveryReboots, sPrevious.detachCount);

	if ((sDiagnosticsRecord.resetCause & RESET_SOFTWARE) &&
	    sPrevious.rebootReason == Diagnostics::RebootReason::kNone) {
		LOG_WRN("The application did not ask for this reset: a crash (see the crash log) or a factory reset");
	}
	if (sPrevious.parentRssi != kUnknown) {
		LOG_INF("Previous run: last parent RSSI %d dBm", sPrevious.parentRssi);
	}
	if (sPrevious.batteryMv != kUnknown) {
		LOG_INF("Previous run: last battery reading %d mV", sPrevious.batteryMv);
	}
}

void SetBatteryMv(int32_t millivolts)
{
	Update([millivolts](Record &record) { record.batteryMv = millivolts; });
}

void SampleLink()
{
	const Link link = ReadLink();

	sPeriodStart = link;

	if (link.averageRssi != kUnknown) {
		Update([&link](Record &record) { record.parentRssi = link.averageRssi; });
	}
}

void NoteDetach()
{
	/* OpenThread keeps the values of the lost parent until it has a new one. */
	const Link link = ReadLink();

	Update([&link](Record &record) {
		record.detachCount++;
		if (link.averageRssi != kUnknown) {
			record.parentRssi = link.averageRssi;
		}
	});

	sDetachedAtMs = link.takenAtMs;

	/* Weak signal and many retries: range. Strong signal and few retries:
	 * the parent went away. */
	LOG_WRN("Thread detached: parent last heard at %d dBm, average %d dBm", RssiForLog(link.lastRssi),
		RssiForLog(link.averageRssi));
	LOG_WRN("Before that: %u retries for %u frames in %u s, battery %d mV", link.retries - sPeriodStart.retries,
		link.frames - sPeriodStart.frames, SecondsBetween(sPeriodStart.takenAtMs, link.takenAtMs),
		sDiagnosticsRecord.batteryMv == kUnknown ? 0 : sDiagnosticsRecord.batteryMv);
}

void NoteAttach()
{
	SampleLink();

	LOG_INF("Thread attached after %u s: parent 0x%04x at %d dBm",
		SecondsBetween(sDetachedAtMs, sPeriodStart.takenAtMs), sPeriodStart.parentRloc16,
		RssiForLog(sPeriodStart.averageRssi));
}

uint32_t RecoveryReboots()
{
	return sDiagnosticsRecord.recoveryReboots;
}

void ClearRecoveryReboots()
{
	Update([](Record &record) { record.recoveryReboots = 0; });
}

void NoteRecoveryReboot(RebootReason reason)
{
	Update([reason](Record &record) {
		record.recoveryReboots++;
		record.rebootReason = reason;
	});
}

void NoteUpdateReboot()
{
	Update([](Record &record) { record.rebootReason = RebootReason::kUpdate; });
}
} /* namespace Diagnostics */
