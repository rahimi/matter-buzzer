/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "antenna.h"

#include <zephyr/device.h>
#include <zephyr/devicetree.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/init.h>
#include <zephyr/logging/log.h>

LOG_MODULE_REGISTER(antenna, CONFIG_CHIP_APP_LOG_LEVEL);

#define RFSW_CTL_NODE DT_NODELABEL(rfsw_ctl)

#if !DT_NODE_EXISTS(RFSW_CTL_NODE)
#error "rfsw_ctl not found in devicetree - is this a XIAO nRF54L15 board?"
#endif

namespace
{
/*
 * The GPIO is driven directly rather than through the regulator API, even
 * though rfsw_ctl is declared as a regulator-fixed node.
 *
 * Why: rfsw_ctl is regulator-boot-on, so it is already enabled at init.
 * The usage refcount from the boot-on path does not line up with a later
 * regulator_disable(), so that call does not move the pin and the antenna stays
 * the same.
 *
 * Seeed's own zephyr-rfsw example builds a gpio_dt_spec from the regulator
 * node's enable-gpios and drives it directly. This mirrors that.
 *
 * Polarity, per that example: "to get a physical high level (Inactive state),
 * we need to set the logic to 0" for the external antenna. rfsw_ctl is
 * GPIO_ACTIVE_LOW, so logic 0 == pin physically HIGH == external.
 */
const struct gpio_dt_spec sRfswCtl = {
	.port = DEVICE_DT_GET(DT_GPIO_CTLR(RFSW_CTL_NODE, enable_gpios)),
	.pin = DT_GPIO_PIN(RFSW_CTL_NODE, enable_gpios),
	.dt_flags = static_cast<gpio_dt_flags_t>(DT_GPIO_FLAGS(RFSW_CTL_NODE, enable_gpios)),
};
} /* namespace */

int AntennaSelectConfigured()
{
	if (!gpio_is_ready_dt(&sRfswCtl)) {
		LOG_ERR("rfsw_ctl GPIO not ready");
		return -ENODEV;
	}

	int ret = gpio_pin_configure_dt(&sRfswCtl, GPIO_OUTPUT);

	if (ret < 0) {
		LOG_ERR("Failed to configure rfsw_ctl: %d", ret);
		return ret;
	}

#ifdef CONFIG_XIAO_ANTENNA_EXTERNAL
	/* logic 0 -> pin physically HIGH -> external u.FL */
	ret = gpio_pin_set_dt(&sRfswCtl, 0);
#else
	/* logic 1 -> pin physically LOW -> on-board ceramic */
	ret = gpio_pin_set_dt(&sRfswCtl, 1);
#endif

	if (ret < 0) {
		LOG_ERR("Failed to set rfsw_ctl: %d", ret);
		return ret;
	}

	LOG_INF("Antenna: %s (rfsw_ctl logic %d)",
		IS_ENABLED(CONFIG_XIAO_ANTENNA_EXTERNAL) ? "EXTERNAL u.FL" : "ceramic on-board",
		IS_ENABLED(CONFIG_XIAO_ANTENNA_EXTERNAL) ? 0 : 1);

	return 0;
}

namespace
{
int AntennaSysInit()
{
	/* Not fatal: a failure means "not the antenna you asked for", not
	 * "no radio" - the board boots with the ceramic antenna selected. */
	(void)AntennaSelectConfigured();
	return 0;
}
} /* namespace */

/* APPLICATION level: after GPIO drivers are up, before the radio starts. */
SYS_INIT(AntennaSysInit, APPLICATION, CONFIG_APPLICATION_INIT_PRIORITY);
