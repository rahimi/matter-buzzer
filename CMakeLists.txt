#
# Copyright (c) 2023 Nordic Semiconductor ASA
#
# SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
#

cmake_minimum_required(VERSION 3.20.0)

# Per-device commissioning credentials, if present.
#
# credentials.conf is gitignored and holds this unit's real discriminator,
# passcode and serial number. It is merged after prj.conf, so it overrides the
# placeholder values there. Absent (e.g. a fresh clone) the build still works,
# using the placeholders - tools/flash.sh refuses to write factory data that
# was built from them.
#
# -DUSE_CREDENTIALS_CONF=OFF ignores the file. Use it for an image that will
# only ever be flashed with "flash.sh --app-only" onto a device that keeps the
# factory data it already has.
#
# See credentials.example.conf.
option(USE_CREDENTIALS_CONF "Merge credentials.conf over prj.conf" ON)
if(EXISTS "${SYSBUILD_CACHE}")
  # Sysbuild hands -D options over in a file, which Zephyr reads only after the
  # list of configuration files has been fixed.
  file(STRINGS "${SYSBUILD_CACHE}" from_sysbuild REGEX "^USE_CREDENTIALS_CONF:")
  if(from_sysbuild MATCHES "=(.*)$")
    set(USE_CREDENTIALS_CONF "${CMAKE_MATCH_1}")
  endif()
endif()
if(USE_CREDENTIALS_CONF AND EXISTS ${CMAKE_CURRENT_SOURCE_DIR}/credentials.conf)
  list(APPEND EXTRA_CONF_FILE ${CMAKE_CURRENT_SOURCE_DIR}/credentials.conf)
  message(STATUS "Using per-device credentials.conf")
else()
  message(STATUS "Building with PLACEHOLDER commissioning credentials. "
                 "Flash the application only (tools/flash.sh --app-only).")
endif()

find_package(Zephyr HINTS $ENV{ZEPHYR_BASE})

project(door_buzzer)

# Enable GNU STD support.
include(${ZEPHYR_CONNECTEDHOMEIP_MODULE_DIR}/config/nrfconnect/app/enable-gnu-std.cmake)

# NORDIC SDK APP START

# Include all source files that are located in the Matter common directory.
include(${ZEPHYR_NRF_MODULE_DIR}/samples/matter/common/cmake/source_common.cmake)

# Include Data Model utils
include(${ZEPHYR_NRF_MODULE_DIR}/samples/matter/common/cmake/data_model.cmake)

include(${ZEPHYR_NRF_MODULE_DIR}/samples/matter/common/cmake/zap_helpers.cmake)
ncs_get_zap_parent_dir(ZAP_PARENT_DIR)

target_include_directories(app PRIVATE
  src
  ${ZAP_PARENT_DIR}
)

target_sources(app PRIVATE
  src/active_hold.cpp
  src/antenna.cpp
  src/app_task.cpp
  src/battery_monitor.cpp
  src/buzzer_manager.cpp
  src/diagnostics.cpp
  src/main.cpp
  src/ota.cpp
  src/recovery.cpp
  src/remote_log.cpp
  src/ring_sensor.cpp
  src/zcl_callbacks.cpp
)

# The MCUboot image format, for src/ota.cpp.
target_link_libraries(app PRIVATE MCUBOOT_BOOTUTIL)

if(CONFIG_RF_PROBE)
  target_sources(app PRIVATE src/rf_probe.cpp)
endif()

ncs_configure_data_model()
# NORDIC SDK APP END
