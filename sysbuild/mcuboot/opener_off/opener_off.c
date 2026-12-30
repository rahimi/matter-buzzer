/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

/*
 * Drive the door opener inactive as the first thing after a reset, like
 * OpenerOffAtBoot() in src/buzzer_manager.cpp does in the application.
 *
 * Without this the pin would stay an input, its state after a reset, for as
 * long as MCUboot verifies and unpacks an update. Nothing in MCUboot touches
 * it afterwards, and it keeps its level when the application starts.
 */

#include <hal/nrf_gpio.h>
#include <soc.h>
#include <zephyr/devicetree.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/init.h>

#define OPENER_NODE DT_ALIAS(buzzer_ctrl)

static int opener_off(void)
{
	const uint32_t pin = NRF_DT_GPIOS_TO_PSEL(OPENER_NODE, gpios);
	const uint32_t inactive = (DT_GPIO_FLAGS(OPENER_NODE, gpios) & GPIO_ACTIVE_LOW) ? 1 : 0;

	/* Level first, so that the pin does not glitch when it becomes an output. */
	nrf_gpio_pin_write(pin, inactive);
	nrf_gpio_cfg_output(pin);

	return 0;
}

SYS_INIT(opener_off, EARLY, 0);
