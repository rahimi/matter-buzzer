/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "remote_log.h"

#include "diagnostic/diagnostic_logs_provider.h"

#include <zephyr/kernel.h>
#include <zephyr/logging/log_backend.h>
#include <zephyr/logging/log_ctrl.h>
#include <zephyr/logging/log_output.h>

#include <algorithm>
#include <iterator>
#include <string_view>

/*
 * The SDK has a backend like this one (NCS_SAMPLE_MATTER_DIAGNOSTIC_LOGS_REDIRECT).
 * It is not used, because it stores Matter's informational messages including
 * the onboarding codes, knows no module of ours but "app", and has no panic
 * handler: LOG_PANIC() calls the missing function.
 */

namespace
{
using chip::app::Clusters::DiagnosticLogs::IntentEnum;

/* rf_probe is missing on purpose, it would fill the log within the hour. */
constexpr std::string_view kOwnModules[] = {
	"active_hold", "antenna", "app", "battery_monitor", "diagnostics", "ota", "recovery", "ring_sensor",
};

constexpr uint32_t kFormat = LOG_OUTPUT_FLAG_LEVEL | LOG_OUTPUT_FLAG_TIMESTAMP | LOG_OUTPUT_FLAG_FORMAT_TIMESTAMP |
			     LOG_OUTPUT_FLAG_CRLF_LFONLY;

bool IsOwnModule(int16_t sourceId)
{
	const char *name = log_source_name_get(Z_LOG_LOCAL_DOMAIN_ID, sourceId);

	return name != nullptr &&
	       std::find(std::begin(kOwnModules), std::end(kOwnModules), std::string_view(name)) !=
		       std::end(kOwnModules);
}

int Store(uint8_t *data, size_t length, void *context)
{
	/* An error means that Init() has not run yet. */
	(void)Nrf::Matter::DiagnosticLogProvider::GetInstance().PushLog(*static_cast<const IntentEnum *>(context),
									data, length);

	return static_cast<int>(length);
}

/* One line at a time. Longer ones are stored in pieces. */
uint8_t sLine[128];

LOG_OUTPUT_DEFINE(sOutput, Store, sLine, sizeof(sLine));

void Process(const log_backend *, log_msg_generic *generic)
{
	static constexpr IntentEnum kOwnLog = IntentEnum::kEndUserSupport;
	static constexpr IntentEnum kNetworkLog = IntentEnum::kNetworkDiag;

	log_msg *msg = &generic->log;
	const uint8_t level = log_msg_get_level(msg);
	const int16_t sourceId = log_msg_get_source_id(msg);

	/* After a fault, messages arrive in the fault handler, where the mutex
	 * that protects the buffers must not be used. The crash log is stored
	 * separately. */
	if (k_is_in_isr()) {
		return;
	}

	/* printk() and raw output have no level or no source. */
	if (level == LOG_LEVEL_NONE || sourceId < 0) {
		return;
	}

	const bool own = IsOwnModule(sourceId);

	if (!own && level > LOG_LEVEL_WRN) {
		return;
	}

	log_output_ctx_set(&sOutput, const_cast<IntentEnum *>(own ? &kOwnLog : &kNetworkLog));
	log_output_msg_process(&sOutput, msg, kFormat);
}

/* Required, although there is nothing to do: messages are stored at once. */
void Panic(const log_backend *) {}

constexpr log_backend_api kApi = {
	.process = Process,
	.panic = Panic,
};

LOG_BACKEND_DEFINE(remote_log_backend, kApi, true /* autostart */);
} /* namespace */

namespace RemoteLog
{
void Init()
{
	/* Matter does this as well, but too late for the boot report. The second
	 * call has no effect. */
	(void)Nrf::Matter::DiagnosticLogProvider::GetInstance().Init();
}
} /* namespace RemoteLog */
