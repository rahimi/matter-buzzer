#
# Copyright (c) 2026
#
# SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
#

# Included by sysbuild after all images have been added.

# Never fall back to the example keys that come with MCUboot: everybody has
# those, so everybody could sign an update for this door opener.
string(CONFIGURE "${SB_CONFIG_BOOT_SIGNATURE_KEY_FILE}" signing_key)
if(NOT EXISTS "${signing_key}")
  message(FATAL_ERROR
    "Firmware signing key not found: ${signing_key}\n"
    "Restore it from the backup. A device accepts updates only if they are "
    "signed with the key its MCUboot was built with. To start over with a new "
    "key, for devices that will be flashed over SWD:\n"
    "  mkdir -p -m 700 ~/.config/matter-buzzer\n"
    "  (umask 077; openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 "
    "-out ~/.config/matter-buzzer/signing-key.pem)"
  )
endif()

# Keeps the door opener off while MCUboot runs.
set(mcuboot_EXTRA_ZEPHYR_MODULES ${CMAKE_CURRENT_LIST_DIR}/sysbuild/mcuboot/opener_off
    CACHE INTERNAL "Modules of the MCUboot image")

# Check keys, signatures, addresses and sizes of what was really built. A failed
# check fails the build. If all is well, write MCUboot and the signed application
# to mcuboot_and_app.hex, for the first installation over SWD.
add_custom_target(check_images ALL
  COMMAND ${PYTHON_EXECUTABLE} ${CMAKE_CURRENT_LIST_DIR}/tools/check_images.py
    --key ${signing_key}
    --zephyr-base ${ZEPHYR_BASE}
    --mcuboot-source ${ZEPHYR_MCUBOOT_MODULE_DIR}
    --build-dir ${CMAKE_BINARY_DIR}
    --app ${DEFAULT_IMAGE}
  COMMENT "Checking keys, signatures and sizes of the images"
  VERBATIM
)
add_dependencies(check_images ${DEFAULT_IMAGE} mcuboot)
