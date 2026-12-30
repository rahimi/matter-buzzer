.. _matter_door_buzzer_sample:

Matter: Door Buzzer
###################

.. contents::
   :local:
   :depth: 2

This sample implements a Matter-over-Thread door buzzer controller for Apple Home integration.
The device appears as a door lock in Apple Home, where the "unlock" command activates the door buzzer.

It works with a door intercom that has a potential-free control input for the door opener and a potential-free contact that closes when somebody rings:

* **Door Buzzer Control**: GPIO output closes the control input that triggers the door opener
* **Door Ring Detection**: GPIO input detects the closed ring contact

Requirements
************

Hardware:

* Seeed Studio XIAO nRF54L15
* Single-cell 3.7 V lithium battery (optional, USB powered for development)
* Relay module or optocoupler between the output and the control input of the intercom
* A potential-free ring contact, or an optocoupler if the contact carries a voltage. The input goes straight to the chip and tolerates no more than its supply voltage

Overview
********

The device is a Thread Sleepy End Device (SED): it never routes, and polls its parent once per second, or five times per second while active.

Features:

* Matter Door Lock cluster (unlock = activate buzzer for 5 seconds)
* Matter Boolean State cluster for door ring detection
* Matter Power Source cluster for battery level reporting
* Opener switched off by the timer interrupt itself, with a hardware watchdog behind it
* Recovery from a lost Thread network: re-attach after 5 minutes, reboot after 20, with back-off
* Configurable timing via Kconfig

Configuration
*************

Key Kconfig options in ``Kconfig``:

* ``CONFIG_BUZZER_ACTIVATION_DURATION_MS`` - Buzzer pulse duration (default 5000ms)
* ``CONFIG_DOOR_RING_DEBOUNCE_MS`` - Input debounce time (default 100ms)
* ``CONFIG_RING_ACTIVE_HOLD_S`` - Fast polling after a ring (default 60s)
* ``CONFIG_THREAD_REATTACH_TIMEOUT_S``, ``CONFIG_THREAD_REBOOT_TIMEOUT_S`` - Recovery times
* ``CONFIG_BATTERY_CHECK_INTERVAL_MS`` - Battery measurement interval (default 30 minutes)
* ``CONFIG_XIAO_ANTENNA_EXTERNAL`` - Use the U.FL connector (default: ceramic antenna; ``prj_battery.conf`` enables it)

Building
********

West exists only inside the toolchain environment (nRF Connect SDK v3.4.0 in ``~/ncs/v3.4.0``).

The build needs the firmware signing key in ``~/.config/matter-buzzer/signing-key.pem`` and prints how to create one if it is missing.

Deployment build, no log output. It uses the U.FL connector: without an external antenna set ``CONFIG_XIAO_ANTENNA_EXTERNAL=n`` in ``prj_battery.conf``::

    nrfutil toolchain-manager launch --ncs-version v3.4.0 -- \
        env ZEPHYR_BASE="$HOME/ncs/v3.4.0/zephyr" \
        west build -b xiao_nrf54l15/nrf54l15/cpuapp -p always -d build_deploy -- \
        -DEXTRA_CONF_FILE="prj_battery.conf" \
        -DEXTRA_DTC_OVERLAY_FILE="boards/xiao_nrf54l15_nrf54l15_cpuapp_battery.overlay" \
        -DUSE_CREDENTIALS_CONF=OFF

Bench build, log over RTT, external antenna, RF probe::

    nrfutil toolchain-manager launch --ncs-version v3.4.0 -- \
        env ZEPHYR_BASE="$HOME/ncs/v3.4.0/zephyr" \
        west build -b xiao_nrf54l15/nrf54l15/cpuapp -p always -d build_bench -- \
        -DEXTRA_CONF_FILE="prj_battery.conf;prj_battery_rtt.conf" \
        -DEXTRA_DTC_OVERLAY_FILE="boards/xiao_nrf54l15_nrf54l15_cpuapp_battery.overlay" \
        -DCONFIG_RF_PROBE=y -DCONFIG_XIAO_ANTENNA_EXTERNAL=y

``-DUSE_CREDENTIALS_CONF=OFF`` is for updates of a device that has its credentials already.
For the first installation fill in ``credentials.conf`` (see below), leave that option out and run ``tools/flash.sh``, which writes the factory data as well.

Each build directory then has ``mcuboot_and_app.hex`` for the first installation over SWD and ``matter-buzzer.ota`` for updates over Matter.
To release an update, raise ``PATCHLEVEL`` in ``VERSION`` first.
``tools/controller`` installs updates over Matter and reads the status and the logs of a device. ``CLAUDE.md`` describes the details.

Use ``tools/flash.sh`` instead of ``west flash``: it pads the images to the 16-byte write block of the RRAM and reads them back.
Update a device that is already paired with ``--app-only``, and never erase the whole chip, because that destroys the pairing::

    BUILD_DIR=build_deploy ./tools/flash.sh --app-only

Commissioning
*************

The discriminator and passcode are per device and not part of this repository.
Copy ``credentials.example.conf`` to ``credentials.conf``, which git ignores, and fill in your own values.

Pin Assignments
***************

* **D10 (P2.02)**: Buzzer control output, active high
* **D1 (P1.05)**: Door ring detection input, active low with pull-up
* **P1.14 (AIN7)**: Battery voltage ADC input
* **P1.15**: Battery measurement enable (TPS22916CYFPR load switch)