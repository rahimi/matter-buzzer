/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

/*
 * Antenna selection for the Seeed XIAO nRF54L15.
 *
 * The board routes the radio through an RF switch with two controls, both
 * declared in the board devicetree as regulator-fixed nodes with
 * regulator-boot-on:
 *
 *   rfsw_pwr  P2.03  GPIO_ACTIVE_HIGH  powers the RF switch IC
 *   rfsw_ctl  P2.05  GPIO_ACTIVE_LOW   selects which antenna is routed
 *
 * Because both are regulator-boot-on, CONFIG_REGULATOR=y alone is enough to
 * power the switch and select the *ceramic* antenna. That is the default and
 * needs no code. This module exists only to select the *external* u.FL
 * antenna, which requires actively deasserting rfsw_ctl.
 *
 * Polarity, per Seeed's own zephyr-rfsw example:
 *
 *   external antenna  ->  rfsw_ctl logic 0 (inactive)  ->  pin physically HIGH
 *   ceramic antenna   ->  rfsw_ctl logic 1 (active)    ->  pin physically LOW
 *
 * Selection runs from SYS_INIT at APPLICATION level, i.e. after the fixed
 * regulator driver has initialised but before the Matter stack brings the
 * radio up. Switching the antenna after the radio is transmitting is not
 * something this module supports.
 */

/* Returns 0 on success, negative errno otherwise. Called automatically via
 * SYS_INIT; exposed for tests and for callers that want to re-assert it. */
int AntennaSelectConfigured();
