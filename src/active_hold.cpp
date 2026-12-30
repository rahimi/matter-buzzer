/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "active_hold.h"

#include <app/icd/server/ICDNotifier.h>
#include <app/server/Server.h>
#include <platform/CHIPDeviceLayer.h>

#include <zephyr/logging/log.h>

#include <algorithm>

LOG_MODULE_REGISTER(active_hold, CONFIG_CHIP_APP_LOG_LEVEL);

using namespace ::chip;
using namespace ::chip::System::Clock::Literals;

namespace
{
/* StayActiveRequest() grants 30 s at most, so a longer hold is made of several
 * requests. They overlap, to leave no gap when a timer is late. */
constexpr System::Clock::Milliseconds64 kMaxRequest = 30_s;
constexpr System::Clock::Milliseconds64 kRenewInterval = 20_s;

System::Clock::Timestamp sDeadline;

void Renew(System::Layer *, void *)
{
	const System::Clock::Timestamp now = System::SystemClock().GetMonotonicTimestamp();

	if (now >= sDeadline) {
		return;
	}

	const System::Clock::Milliseconds64 remaining = sDeadline - now;

	/* The first call enters active mode if the device is idle. The second
	 * is only accepted in active mode, and extends it. */
	app::ICDNotifier::GetInstance().NotifyNetworkActivityNotification();
	Server::GetInstance().GetICDManager().StayActiveRequest(
		static_cast<uint32_t>(std::min(remaining, kMaxRequest).count()));

	if (remaining > kMaxRequest) {
		CHIP_ERROR err = DeviceLayer::SystemLayer().StartTimer(
			std::chrono::duration_cast<System::Clock::Timeout>(kRenewInterval), Renew, nullptr);

		if (err != CHIP_NO_ERROR) {
			LOG_ERR("Failed to renew active mode: %" CHIP_ERROR_FORMAT, err.Format());
		}
	}
}
} /* namespace */

namespace ActiveHold
{
void Start()
{
	if (CONFIG_RING_ACTIVE_HOLD_S == 0) {
		return;
	}

	sDeadline = System::SystemClock().GetMonotonicTimestamp() +
		    System::Clock::Seconds32(CONFIG_RING_ACTIVE_HOLD_S);

	/* StartTimer() replaces a timer that is still running. */
	Renew(nullptr, nullptr);
}
} /* namespace ActiveHold */
