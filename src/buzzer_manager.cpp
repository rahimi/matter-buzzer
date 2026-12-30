/*
 * Copyright (c) 2024 Nordic Semiconductor ASA
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "buzzer_manager.h"

#include <hal/nrf_gpio.h>
#include <soc.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/init.h>
#include <zephyr/logging/log.h>

LOG_MODULE_DECLARE(app, CONFIG_CHIP_APP_LOG_LEVEL);

BuzzerManager BuzzerManager::sBuzzer;

#define OPENER_NODE DT_ALIAS(buzzer_ctrl)

namespace
{
const gpio_dt_spec sOpener = GPIO_DT_SPEC_GET(OPENER_NODE, gpios);

/*
 * Drive the opener inactive as the first thing after a reset.
 *
 * At this level neither the kernel nor any driver runs yet, hence the direct
 * register access. Until here the pin is an input, its state after a reset.
 */
int OpenerOffAtBoot()
{
	const uint32_t pin = NRF_DT_GPIOS_TO_PSEL(OPENER_NODE, gpios);
	const uint32_t inactive = (DT_GPIO_FLAGS(OPENER_NODE, gpios) & GPIO_ACTIVE_LOW) ? 1 : 0;

	/* Level first, so that the pin does not glitch when it becomes an output. */
	nrf_gpio_pin_write(pin, inactive);
	nrf_gpio_cfg_output(pin);

	return 0;
}

SYS_INIT(OpenerOffAtBoot, EARLY, 0);

void SetOpener(bool active)
{
	(void)gpio_pin_set_dt(&sOpener, active ? 1 : 0);
}
} /* namespace */

int BuzzerManager::Init(StateChangeCallback callback)
{
	mCallback = callback;
	k_timer_init(&mTimer, TimerExpired, nullptr);

	if (!gpio_is_ready_dt(&sOpener)) {
		LOG_ERR("Opener output device not ready");
		return -ENODEV;
	}

	const int ret = gpio_pin_configure_dt(&sOpener, GPIO_OUTPUT_INACTIVE);

	if (ret < 0) {
		LOG_ERR("Failed to configure the opener output: %d", ret);
		return ret;
	}

	mReady = true;
	return 0;
}

bool BuzzerManager::Unlock(const Operation &operation)
{
	if (!mReady) {
		LOG_ERR("Opener output not usable");
		return false;
	}

	k_spinlock_key_t key = k_spin_lock(&mLock);

	if (mState.mActive) {
		k_spin_unlock(&mLock, key);
		LOG_INF("Opener already active, ignoring unlock");
		return true;
	}

	/* The timer runs before the output is on, never the other way round. */
	k_timer_start(&mTimer, K_MSEC(CONFIG_BUZZER_ACTIVATION_DURATION_MS), K_NO_WAIT);
	SetOpener(true);
	mState = { true, operation };

	k_spin_unlock(&mLock, key);

	LOG_INF("Opener active for %d ms", CONFIG_BUZZER_ACTIVATION_DURATION_MS);
	mCallback();

	return true;
}

void BuzzerManager::Lock(const Operation &operation)
{
	k_spinlock_key_t key = k_spin_lock(&mLock);
	const bool wasActive = mState.mActive;

	SetOpener(false);
	k_timer_stop(&mTimer);
	if (wasActive) {
		mState = { false, operation };
	}

	k_spin_unlock(&mLock, key);

	if (wasActive) {
		LOG_INF("Opener switched off");
		mCallback();
	}
}

BuzzerManager::State BuzzerManager::GetState() const
{
	k_spinlock_key_t key = k_spin_lock(&mLock);
	const State state = mState;

	k_spin_unlock(&mLock, key);

	return state;
}

/* Runs in the system timer interrupt. */
void BuzzerManager::TimerExpired(k_timer *)
{
	BuzzerManager &self = BuzzerMgr();
	k_spinlock_key_t key = k_spin_lock(&self.mLock);

	SetOpener(false);
	self.mState.mActive = false;
	self.mState.mOperation = {};
	self.mState.mOperation.mSource = OperationSource::kAuto;

	k_spin_unlock(&self.mLock, key);

	self.mCallback();
}
