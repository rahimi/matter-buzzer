/*
 * Copyright (c) 2024 Nordic Semiconductor ASA
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "battery_monitor.h"

#include <zephyr/drivers/adc.h>
#include <zephyr/drivers/regulator.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>

#include <algorithm>
#include <iterator>

LOG_MODULE_REGISTER(battery_monitor, CONFIG_CHIP_APP_LOG_LEVEL);

namespace
{
/* Charge left in a single lithium-ion or lithium-polymer cell that is almost
 * unloaded, highest voltage first. The voltage is flat in the middle and drops
 * quickly below about 3.7 V, so a straight line from 3.0 V to 4.2 V would show
 * 53 % for a cell that is nearly empty.
 *
 * An estimate, not measured on a specific cell: the chemistries differ by some
 * 20 points around 3.6 V. The values lean towards the lower ones, because being
 * told to charge too early does no harm. */
struct CurvePoint {
	int32_t millivolts;
	int32_t percent;
};

constexpr CurvePoint kCurve[] = {
	{ 4200, 100 }, { 4100, 90 }, { 4000, 78 }, { 3900, 62 }, { 3840, 52 }, { 3800, 43 },
	{ 3750, 31 },  { 3700, 20 }, { 3650, 12 }, { 3600, 8 },	 { 3500, 4 },  { 3300, 1 },
	{ 3000, 0 },
};

constexpr int32_t PercentFromCurve(int32_t voltageMv)
{
	if (voltageMv >= kCurve[0].millivolts) {
		return kCurve[0].percent;
	}

	for (size_t i = 1; i < std::size(kCurve); i++) {
		const CurvePoint &above = kCurve[i - 1];
		const CurvePoint &below = kCurve[i];

		if (voltageMv >= below.millivolts) {
			return below.percent + (above.percent - below.percent) * (voltageMv - below.millivolts) /
						       (above.millivolts - below.millivolts);
		}
	}

	return 0;
}

constexpr bool CurveNeverRisesWhileDischarging()
{
	for (int32_t mv = 2900; mv < 4300; mv++) {
		const int32_t here = PercentFromCurve(mv);

		if (here < 0 || here > 100 || PercentFromCurve(mv + 1) < here) {
			return false;
		}
	}
	return true;
}

static_assert(CurveNeverRisesWhileDischarging());
static_assert(PercentFromCurve(0) == 0 && PercentFromCurve(3000) == 0);
static_assert(PercentFromCurve(4200) == 100 && PercentFromCurve(5000) == 100);
static_assert(PercentFromCurve(3840) == 52 && PercentFromCurve(3638) == 11);

/* ADC stabilization time after enabling regulator */
constexpr uint32_t kAdcStabilizationMs = 100;

/* An odd number of samples, spread over a time that is long compared with a
 * radio transmission. The median ignores the ones a transmission pulled down. */
constexpr size_t kSampleCount = 5;
constexpr uint32_t kSampleSpacingMs = 20;

/* ADC channel 7 for battery voltage (P1.14/AIN7_VBAT) */
#define BATTERY_ADC_NODE DT_PATH(zephyr_user)

#if DT_NODE_HAS_PROP(BATTERY_ADC_NODE, io_channels)
static const struct adc_dt_spec sAdcChannel = ADC_DT_SPEC_GET_BY_IDX(BATTERY_ADC_NODE, 7);
#else
#error "ADC io-channels not defined in zephyr,user node"
#endif

/* vbat_pwr regulator that controls TPS22916CYFPR load switch via GPIO P1.15 */
#define VBAT_PWR_NODE DT_NODELABEL(vbat_pwr)
#if DT_NODE_EXISTS(VBAT_PWR_NODE)
static const struct device *sVbatRegulator = DEVICE_DT_GET(VBAT_PWR_NODE);
#else
#error "vbat_pwr regulator not found in devicetree"
#endif

static bool sBatteryInitialized = false;
static int16_t sAdcBuffer = 0;

static struct adc_sequence sAdcSequence = {
	.buffer = &sAdcBuffer,
	.buffer_size = sizeof(sAdcBuffer),
};

int32_t SampleMv(bool calibrate)
{
	sAdcSequence.calibrate = calibrate;

	int err = adc_read_dt(&sAdcChannel, &sAdcSequence);

	if (err < 0) {
		LOG_ERR("ADC read failed: %d", err);
		return err;
	}

	/* A reading around 0 V can come out slightly negative. */
	int32_t millivolts = std::max<int32_t>(sAdcBuffer, 0);

	err = adc_raw_to_millivolts_dt(&sAdcChannel, &millivolts);
	if (err < 0) {
		LOG_ERR("ADC raw to mV conversion failed: %d", err);
		return err;
	}

	return millivolts * 2; /* the divider halves the battery voltage */
}

int32_t MeasureMv()
{
	/* Discarded: it includes the calibration, and the input may not have
	 * settled yet. */
	int32_t sample = SampleMv(true);

	if (sample < 0) {
		return sample;
	}

	int32_t samples[kSampleCount];

	for (int32_t &entry : samples) {
		k_sleep(K_MSEC(kSampleSpacingMs));
		entry = SampleMv(false);
		if (entry < 0) {
			return entry;
		}
	}

	std::sort(std::begin(samples), std::end(samples));

	return samples[kSampleCount / 2];
}
} /* namespace */

int BatteryMonitorInit()
{
	int err;

	/* Check if regulator device is ready */
	if (!device_is_ready(sVbatRegulator)) {
		LOG_ERR("vbat_pwr regulator device not ready");
		return -ENODEV;
	}

	/* Check if ADC device is ready */
	if (!adc_is_ready_dt(&sAdcChannel)) {
		LOG_ERR("ADC device not ready");
		return -ENODEV;
	}

	/* Setup ADC channel */
	err = adc_channel_setup_dt(&sAdcChannel);
	if (err < 0) {
		LOG_ERR("Failed to setup ADC channel: %d", err);
		return err;
	}

	/* Initialize ADC sequence */
	err = adc_sequence_init_dt(&sAdcChannel, &sAdcSequence);
	if (err < 0) {
		LOG_ERR("Failed to initialize ADC sequence: %d", err);
		return err;
	}

	sBatteryInitialized = true;
	LOG_INF("Battery monitor initialized");

	return 0;
}

int32_t BatteryReadVoltageMv()
{
	if (!sBatteryInitialized) {
		LOG_ERR("Battery monitor not initialized");
		return -EINVAL;
	}

	/* Close the TPS22916CYFPR load switch. */
	int err = regulator_enable(sVbatRegulator);

	if (err < 0) {
		LOG_ERR("Failed to enable vbat regulator: %d", err);
		return err;
	}

	k_sleep(K_MSEC(kAdcStabilizationMs));

	const int32_t voltageMv = MeasureMv();

	/* Open it again. This only works because the overlay removes
	 * regulator-boot-on from vbat_pwr, see there. */
	err = regulator_disable(sVbatRegulator);
	if (err < 0) {
		LOG_WRN("Failed to disable vbat regulator: %d", err);
	}
	if (regulator_is_enabled(sVbatRegulator)) {
		LOG_WRN("The battery divider is still connected and drains the cell");
	}

	return voltageMv;
}

uint8_t BatteryVoltageToPercent(int32_t voltageMv)
{
	return static_cast<uint8_t>(PercentFromCurve(voltageMv));
}

uint8_t BatteryVoltageToMatterPercent(int32_t voltageMv)
{
	/* Matter uses half-percent units (0-200 = 0-100%) */
	return static_cast<uint8_t>(BatteryVoltageToPercent(voltageMv) * 2);
}
