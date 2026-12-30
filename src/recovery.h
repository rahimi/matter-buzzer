/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

/*
 * Brings the device back when it has lost its Thread network.
 *
 *   detached for THREAD_REATTACH_TIMEOUT_S  stop and start Thread
 *   detached for THREAD_REBOOT_TIMEOUT_S    cold reboot
 *
 * The reboot time doubles with every recovery reboot in a row, up to
 * THREAD_REBOOT_TIMEOUT_MAX_S, and starts over once the device has stayed
 * attached for THREAD_STABLE_TIME_S. The device never reboots while the door
 * opener is active, and does nothing at all until it is commissioned.
 */
namespace Recovery
{
/* Matter thread only, after the Matter server has started. */
void Init();

/* For a failed start-up. Waits, with the same back-off, then reboots. */
[[noreturn]] void RebootAfterInitFailure();
} /* namespace Recovery */
