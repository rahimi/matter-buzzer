/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

/*
 * Periodic Thread link-quality probe, for comparing antenna configurations.
 *
 * The question this exists to answer: is the external u.FL antenna actually
 * better than the on-board ceramic one, in a given place? Build each antenna
 * configuration, let it settle, and compare the parent RSSI.
 *
 * Only compiled in when CONFIG_RF_PROBE is enabled - this is a measurement
 * tool, not something to ship.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>

#include <openthread/instance.h>
#include <openthread/thread.h>
#include <zephyr/net/openthread.h>

LOG_MODULE_REGISTER(rf_probe, CONFIG_CHIP_APP_LOG_LEVEL);

namespace
{
constexpr uint32_t kProbeIntervalMs = 5000;

struct k_work_delayable sProbeWork;

const char *RoleName(otDeviceRole role)
{
	switch (role) {
	case OT_DEVICE_ROLE_DISABLED: return "disabled";
	case OT_DEVICE_ROLE_DETACHED: return "detached";
	case OT_DEVICE_ROLE_CHILD:    return "child";
	case OT_DEVICE_ROLE_ROUTER:   return "router";
	case OT_DEVICE_ROLE_LEADER:   return "leader";
	default:                      return "?";
	}
}

void ProbeHandler(struct k_work *work)
{
	ARG_UNUSED(work);

	otInstance *instance = openthread_get_default_instance();

	if (instance == nullptr) {
		LOG_WRN("rf: no OpenThread instance");
		k_work_reschedule(&sProbeWork, K_MSEC(kProbeIntervalMs));
		return;
	}

	const otDeviceRole role = otThreadGetDeviceRole(instance);

	int8_t avgRssi = 0;
	int8_t lastRssi = 0;
	const bool haveAvg = otThreadGetParentAverageRssi(instance, &avgRssi) == OT_ERROR_NONE;
	const bool haveLast = otThreadGetParentLastRssi(instance, &lastRssi) == OT_ERROR_NONE;

	otRouterInfo parent;
	const bool haveParent = otThreadGetParentInfo(instance, &parent) == OT_ERROR_NONE;

	/* One line per sample, easy to grep and average:
	 *   rf: role=child avg=-52 last=-51 lq_in=3 lq_out=3 */
	LOG_INF("rf: role=%s avg=%d last=%d lq_in=%u lq_out=%u",
		RoleName(role),
		haveAvg ? avgRssi : 0,
		haveLast ? lastRssi : 0,
		haveParent ? parent.mLinkQualityIn : 0,
		haveParent ? parent.mLinkQualityOut : 0);

	k_work_reschedule(&sProbeWork, K_MSEC(kProbeIntervalMs));
}

int RfProbeInit()
{
	k_work_init_delayable(&sProbeWork, ProbeHandler);
	/* Give Thread time to attach before the first sample. */
	k_work_reschedule(&sProbeWork, K_MSEC(15000));
	return 0;
}
} /* namespace */

SYS_INIT(RfProbeInit, APPLICATION, CONFIG_APPLICATION_INIT_PRIORITY);
