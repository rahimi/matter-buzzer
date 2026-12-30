/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

#include <platform/CHIPDeviceLayer.h>

#include <zephyr/kernel.h>
#include <zephyr/sys/util.h>

/*
 * Runs a function on the Matter thread. Submit() may be called from any
 * context, interrupts included.
 *
 * The function has to work from the current state, not from an event: requests
 * made before it has run are merged into one. In return a request cannot get
 * lost. Posting straight to the Matter event queue is not allowed in an
 * interrupt, and both that queue and the application's can be full.
 */
class MatterWork {
public:
	using Function = void (*)();

	explicit MatterWork(Function function) : mFunction(function)
	{
		k_work_init_delayable(&mWork, Handler);
	}

	void Submit() { k_work_schedule(&mWork, K_NO_WAIT); }

private:
	static constexpr uint32_t kRetryMs = 100;

	static void Handler(k_work *work)
	{
		MatterWork *self = CONTAINER_OF(k_work_delayable_from_work(work), MatterWork, mWork);
		Function function = self->mFunction;

		if (chip::DeviceLayer::SystemLayer().ScheduleLambda([function] { function(); }) != CHIP_NO_ERROR) {
			k_work_schedule(&self->mWork, K_MSEC(kRetryMs));
		}
	}

	k_work_delayable mWork;
	Function mFunction;
};
