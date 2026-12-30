/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

/*
 * Log messages for the Matter Diagnostic Logs cluster.
 *
 *   end-user support log  everything our own modules log
 *   network log           warnings and errors of everything else, which is
 *                         mostly Matter and Thread
 *
 * Informational messages of the SDK never get here, whatever the log level of
 * the build is. That keeps the volume down, and it keeps the onboarding codes
 * out, which Matter prints at that level.
 *
 * Both logs are ring buffers in RAM that survives a reset but not a loss of
 * power. Nothing is written to flash, and nothing is sent until a controller
 * asks for it.
 */
namespace RemoteLog
{
/* Call it before the first message that has to be kept. */
void Init();
} /* namespace RemoteLog */
