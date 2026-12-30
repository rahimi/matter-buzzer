/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "recovery.h"

#include "buzzer_manager.h"
#include "diagnostics.h"

#include "app/task_executor.h"

#include <platform/CHIPDeviceLayer.h>
#include <platform/ThreadStackManager.h>

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/logging/log_ctrl.h>
#include <zephyr/sys/reboot.h>

#include <algorithm>

LOG_MODULE_REGISTER(recovery, CONFIG_CHIP_APP_LOG_LEVEL);

using namespace ::chip;
using namespace ::chip::DeviceLayer;

BUILD_ASSERT(CONFIG_THREAD_REBOOT_TIMEOUT_S > CONFIG_THREAD_REATTACH_TIMEOUT_S,
	     "The reboot has to come after the re-attach");
BUILD_ASSERT(CONFIG_THREAD_REBOOT_TIMEOUT_MAX_S >= CONFIG_THREAD_REBOOT_TIMEOUT_S);

namespace
{
/* First delay after a failed start-up, and the retry while the opener is on. */
constexpr uint32_t kInitFailureDelayS = 60;
constexpr uint32_t kOpenerActiveRetryS = 10;
/* How often to look for a detach whose event got lost. */
constexpr uint32_t kCheckIntervalS = 600;

enum class Stage : uint8_t {
	kIdle, /* attached, or not commissioned */
	kWaitingToReattach,
	kWaitingToReboot,
};

/* Only used on the Matter thread. */
Stage sStage = Stage::kIdle;

uint32_t WithBackOff(uint32_t seconds)
{
	const uint32_t shift = std::min<uint32_t>(Diagnostics::RecoveryReboots(), 16);

	return static_cast<uint32_t>(
		std::min<uint64_t>(static_cast<uint64_t>(seconds) << shift, CONFIG_THREAD_REBOOT_TIMEOUT_MAX_S));
}

/* Returns only if the opener is active. */
void RebootUnlessOpenerActive(Diagnostics::RebootReason reason)
{
	/* Interrupts stay locked from the check to the reset, so that the
	 * opener cannot be switched on in between. */
	const unsigned int key = irq_lock();

	if (BuzzerMgr().IsActive()) {
		irq_unlock(key);
		return;
	}

	Diagnostics::NoteRecoveryReboot(reason);
	sys_reboot(SYS_REBOOT_COLD);
}

void InitFailureHandler(k_work *work)
{
	LOG_PANIC(); /* write out what is still buffered */
	RebootUnlessOpenerActive(Diagnostics::RebootReason::kInitFailed);
	k_work_schedule(k_work_delayable_from_work(work), K_SECONDS(kOpenerActiveRetryS));
}

K_WORK_DELAYABLE_DEFINE(sInitFailureWork, InitFailureHandler);

void OnTimer(System::Layer *, void *);

void StartTimer(uint32_t seconds)
{
	CHIP_ERROR err = SystemLayer().StartTimer(System::Clock::Seconds32(seconds), OnTimer, nullptr);

	if (err != CHIP_NO_ERROR) {
		LOG_ERR("Failed to start the recovery timer: %" CHIP_ERROR_FORMAT, err.Format());
	}
}

void OnStable(System::Layer *, void *)
{
	Diagnostics::ClearRecoveryReboots();
}

void OnDetached()
{
	if (sStage != Stage::kIdle || !ThreadStackMgr().IsThreadProvisioned()) {
		return;
	}

	SystemLayer().CancelTimer(OnStable, nullptr);

	sStage = Stage::kWaitingToReattach;
	StartTimer(CONFIG_THREAD_REATTACH_TIMEOUT_S);
}

void OnAttached()
{
	SystemLayer().CancelTimer(OnTimer, nullptr);
	sStage = Stage::kIdle;

	(void)SystemLayer().StartTimer(System::Clock::Seconds32(CONFIG_THREAD_STABLE_TIME_S), OnStable, nullptr);
}

void RestartThread()
{
	CHIP_ERROR err = ThreadStackMgr().SetThreadEnabled(false);

	if (err == CHIP_NO_ERROR) {
		err = ThreadStackMgr().SetThreadEnabled(true);
	}
	if (err != CHIP_NO_ERROR) {
		LOG_ERR("Failed to restart Thread: %" CHIP_ERROR_FORMAT, err.Format());
	}
}

void OnTimer(System::Layer *, void *)
{
	if (!ThreadStackMgr().IsThreadProvisioned()) {
		sStage = Stage::kIdle;
		return;
	}
	if (ThreadStackMgr().IsThreadAttached()) {
		OnAttached();
		return;
	}

	if (sStage == Stage::kWaitingToReattach) {
		/* The back-off only ever lengthens the reboot time, so this
		 * difference cannot become negative. */
		const uint32_t rebootDelayS =
			WithBackOff(CONFIG_THREAD_REBOOT_TIMEOUT_S) - CONFIG_THREAD_REATTACH_TIMEOUT_S;

		LOG_WRN("Detached for %d s, restarting Thread. Reboot in %u s", CONFIG_THREAD_REATTACH_TIMEOUT_S,
			rebootDelayS);
		RestartThread();
		sStage = Stage::kWaitingToReboot;
		StartTimer(rebootDelayS);
		return;
	}

	if (BuzzerMgr().IsActive()) {
		StartTimer(kOpenerActiveRetryS);
		return;
	}

	LOG_WRN("Still detached, rebooting");
	LOG_PANIC(); /* write out what is still buffered */
	RebootUnlessOpenerActive(Diagnostics::RebootReason::kThreadDetached);

	/* The opener was switched on just now. */
	StartTimer(kOpenerActiveRetryS);
}

/* The "lost" event is dropped if the event queue is full. */
void PeriodicCheck(System::Layer *, void *)
{
	if (!ThreadStackMgr().IsThreadAttached()) {
		OnDetached(); /* does nothing if a recovery is running already */
	}

	(void)SystemLayer().StartTimer(System::Clock::Seconds32(kCheckIntervalS), PeriodicCheck, nullptr);
}

void EventHandler(const ChipDeviceEvent *event, intptr_t)
{
	if (event->Type != DeviceEventType::kThreadConnectivityChange) {
		return;
	}

	if (event->ThreadConnectivityChange.Result == kConnectivity_Established) {
		Diagnostics::NoteAttach();
		OnAttached();
	} else if (event->ThreadConnectivityChange.Result == kConnectivity_Lost) {
		Diagnostics::NoteDetach();
		OnDetached();
	}
}
} /* namespace */

namespace Recovery
{
void Init()
{
	CHIP_ERROR err = PlatformMgr().AddEventHandler(EventHandler, 0);

	if (err != CHIP_NO_ERROR) {
		LOG_ERR("Failed to register the event handler: %" CHIP_ERROR_FORMAT, err.Format());
	}

	/* A device that never attaches after boot gets no "lost" event. */
	if (ThreadStackMgr().IsThreadAttached()) {
		OnAttached();
	} else {
		OnDetached();
	}

	PeriodicCheck(nullptr, nullptr);
}

void RebootAfterInitFailure()
{
	const uint32_t delayS = WithBackOff(kInitFailureDelayS);

	LOG_ERR("Start-up failed, rebooting in %u s", delayS);
	k_work_schedule(&sInitFailureWork, K_SECONDS(delayS));

	/* The watchdog may be running already, and is fed by a task on this
	 * thread. Sleeping here instead would let it cut the delay short. */
	while (true) {
		Nrf::DispatchNextTask();
	}
}
} /* namespace Recovery */
