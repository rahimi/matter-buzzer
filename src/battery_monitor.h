/*
 * Copyright (c) 2024 Nordic Semiconductor ASA
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

#include <cstdint>

/**
 * @brief Initialize battery monitoring.
 *
 * Sets up ADC channel 7 for battery voltage measurement and configures
 * the vbat_pwr regulator (TPS22916CYFPR load switch) for on-demand measurement.
 *
 * @return 0 on success, negative error code on failure.
 */
int BatteryMonitorInit();

/**
 * @brief Read battery voltage in millivolts.
 *
 * Closes the load switch between the battery and the voltage divider, waits for
 * the voltage to settle, takes several samples and opens the switch again. The
 * first sample is discarded, the result is the median of the others.
 *
 * Blocks for about 200 ms.
 *
 * @return Battery voltage in mV on success, negative error code on failure.
 */
int32_t BatteryReadVoltageMv();

/**
 * @brief Calculate battery percentage from voltage.
 *
 * Follows the discharge curve of a typical single lithium cell, 100 % at 4200 mV
 * and 0 % at 3000 mV. An estimate: the curve depends on the cell.
 *
 * @param voltageMv Battery voltage in millivolts.
 * @return Battery percentage (0-100).
 */
uint8_t BatteryVoltageToPercent(int32_t voltageMv);

/**
 * @brief Get battery percentage in Matter format (0-200).
 *
 * Matter Power Source cluster uses half-percent units (0-200 = 0-100%).
 *
 * @param voltageMv Battery voltage in millivolts.
 * @return Battery percentage in Matter format (0-200).
 */
uint8_t BatteryVoltageToMatterPercent(int32_t voltageMv);
