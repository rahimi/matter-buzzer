/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

/*
 * Keeps the device in ICD active mode, i.e. polling at the fast interval, for
 * CONFIG_RING_ACTIVE_HOLD_S. Calling it again while it is running starts the
 * time from the beginning.
 */
namespace ActiveHold
{
/* Matter thread only. */
void Start();
} /* namespace ActiveHold */
