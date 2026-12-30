/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

/*
 * Door ring input (alias doorring-detect), reported as Boolean State:
 *
 *   StateValue true   contact closed   idle
 *   StateValue false  contact open     ringing
 *
 * The first edge is latched in the interrupt and counts as a ring if the contact
 * is still closed after CONFIG_DOOR_RING_CONFIRM_MS. The end is debounced by
 * CONFIG_DOOR_RING_DEBOUNCE_MS.
 */
namespace RingSensor
{
/* Returns 0 on success, negative errno otherwise. Call between
 * Nrf::Matter::PrepareServer() and Nrf::Matter::StartServer(). */
int Init();

/* Write the current state to the cluster. Matter thread only. */
void Publish();
} /* namespace RingSensor */
