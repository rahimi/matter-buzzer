/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

/*
 * Firmware updates over Matter.
 *
 * The SDK's OTA requestor downloads the signed, compressed image into the
 * second slot. This module adds what the SDK does not do:
 *
 *   - the image is checked in flash before it is handed to MCUboot
 *   - the update waits, and the device does not restart, while the door
 *     opener is active
 *   - the provider is told that the update was applied. The SDK expects an
 *     image that has to be confirmed after a swap, which MCUboot's overwrite
 *     mode does not have
 *
 * An interrupted download starts again from the beginning. MCUboot checks the
 * signature before it touches the running image, and starts over if power
 * fails while it installs the new one.
 */
namespace Ota
{
/* Matter thread only, right after the Matter server has started and before the
 * event loop runs. The SDK would install its own requestor otherwise. */
void Init();
} /* namespace Ota */
