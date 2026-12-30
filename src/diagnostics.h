/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

#include <cstdint>

/*
 * Counters and last known values that survive a reset, for finding out why a
 * device without a console restarted or dropped off the network.
 *
 * They live at a fixed address (diagnostics_ram in the devicetree) in RAM that
 * is not cleared at boot, protected by a magic number and a CRC. They survive
 * every kind of reset, an update included, but not a loss of power. Nothing is
 * written to flash. The boot report is part of the end-user support log that a
 * controller can read, see remote_log.h.
 */
namespace Diagnostics
{
/* Why the firmware itself decided to restart. */
enum class RebootReason : uint32_t { kNone = 0, kThreadDetached, kInitFailed, kUpdate };

/* Log what the previous run left behind. */
void LogBootReport();

void SetBatteryMv(int32_t millivolts);

/* Store the RSSI of the Thread parent as last seen by the radio, and start a
 * new period for counting retries. Sends nothing. Matter thread only. */
void SampleLink();

/* Count and log a lost or a new connection, with what the radio knew about it.
 * Matter thread only. */
void NoteDetach();
void NoteAttach();

/* Consecutive reboots made to recover, the input of the reboot back-off. */
uint32_t RecoveryReboots();
void ClearRecoveryReboots();

/* Count a recovery reboot and remember its reason for the next boot. */
void NoteRecoveryReboot(RebootReason reason);

/* The next boot is the one that installs an update. */
void NoteUpdateReboot();
} /* namespace Diagnostics */
