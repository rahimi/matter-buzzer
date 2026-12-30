/*
 * Copyright (c) 2024 Nordic Semiconductor ASA
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

#include "board/board.h"

#include <platform/CHIPDeviceLayer.h>

#include <zephyr/kernel.h>

#include <cstdint>

class AppTask {
public:
	static AppTask &Instance()
	{
		static AppTask sAppTask;
		return sAppTask;
	};

	CHIP_ERROR StartApp();

	/**
	 * @brief Bring the Door Lock cluster in line with the opener.
	 *
	 * Reports kUnlocked while the opener is active and kLocked otherwise. Every
	 * change is accompanied by a LockOperation event. Matter thread only.
	 */
	static void PublishLockState();

private:
	CHIP_ERROR Init();

	static CHIP_ERROR OnServerReady();
	static void MatterEventHandler(const chip::DeviceLayer::ChipDeviceEvent *event, intptr_t arg);

	static void ButtonEventHandler(Nrf::ButtonState state, Nrf::ButtonMask hasChanged);
	static void ToggleBuzzer();

	/* Battery monitoring */
	static void InitBatteryMonitoring();
	static void MeasureBattery();
	static void PublishBattery(int32_t voltageMv);
};
