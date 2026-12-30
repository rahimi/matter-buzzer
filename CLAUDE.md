# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a **Matter-over-Thread door buzzer system** for Apple Home integration, running on the **Seeed Studio XIAO nRF54L15** module. The device is a battery-powered Thread SED (Sleepy End Device) with ordinary polling.

### System Architecture

The device needs two connections to a door intercom:

1. **Door Buzzer Control (Output)**: D10/P2.02 → relay module or optocoupler → potential-free control input of the intercom
2. **Door Ring Detection (Input)**: potential-free contact that closes when somebody rings → D1/P1.05

**Key Requirements:**
- Ultra-low power consumption for battery operation (multi-year battery life target)
- Matter-over-Thread protocol for Apple Home integration
- Battery percentage reporting and low battery warnings
- Never router-capable (MTD build), SED with ordinary polling

### GPIO Pin Assignments

**IMPORTANT - nRF54L15 GPIO Limitations:**
- **P0 and P1**: Support GPIOTE interrupts (use for inputs that need interrupt-driven detection)
- **P2**: Does NOT support GPIOTE interrupts (MCU power domain, only for outputs or polled inputs)

| Function | Pin | GPIO | Notes |
|----------|-----|------|-------|
| Buzzer Control Output | D10 | P2.02 | Active high, no interrupt needed |
| Door Ring Detection Input | D1 | P1.05 | Active low with pull-up, interrupt-driven |
| Battery ADC | AIN7 | P1.14 | ADC channel 7 |
| Battery Enable | - | P1.15 | Controls TPS22916CYFPR load switch |

---

## Build System

nRF Connect SDK v3.4.0, sysbuild, devicetree partitions (Partition Manager is gone), MCUboot in overwrite-only mode with compressed updates.

| File | Purpose |
|------|---------|
| `sysbuild.conf`, `Kconfig.sysbuild` | MCUboot, Matter OTA file, signing key |
| `sysbuild.cmake` | Stops without the signing key, runs `tools/check_images.py` after every build |
| `sysbuild/mcuboot/` | MCUboot: no UART, console or log; `opener_off/` drives P2.02 inactive first thing |
| `prj.conf` | Base configuration, UART console, placeholder credentials |
| `prj_battery.conf` + `boards/..._battery.overlay` | No UART, log output, LEDs or unused peripherals |
| `prj_battery_rtt.conf` | On top of prj_battery.conf: log over RTT |
| `credentials.conf` | Per-device credentials, gitignored, see credentials.example.conf |
| `boards/xiao_nrf54l15_memory_map.dtsi` | Flash partitions, retained RAM, opener pin. Shared by application **and MCUboot** |
| `boards/xiao_nrf54l15_nrf54l15_cpuapp.overlay` | Other pins, load switch fix |

Flash layout. The last two **must not move**, the pairing of a deployed device is in them:

| Partition | Address | Size |
|-----------|---------|------|
| MCUboot | 0x0 | 52K |
| slot 0, application | 0xD000 | 864K |
| slot 1, compressed update | 0xE5000 | 564K |
| factory data | 0x172000 | 4K |
| settings | 0x173000 | 40K |

### Building

Deployment, for updates over the air and `--app-only`. For the first installation of a device leave out `USE_CREDENTIALS_CONF=OFF`, so that the factory data gets the values from `credentials.conf`:
```bash
nrfutil toolchain-manager launch --ncs-version v3.4.0 -- \
    env ZEPHYR_BASE="$HOME/ncs/v3.4.0/zephyr" \
    west build -b xiao_nrf54l15/nrf54l15/cpuapp -p always -d build_deploy -- \
    -DEXTRA_CONF_FILE="prj_battery.conf" \
    -DEXTRA_DTC_OVERLAY_FILE="boards/xiao_nrf54l15_nrf54l15_cpuapp_battery.overlay" \
    -DUSE_CREDENTIALS_CONF=OFF
```

Bench:
```bash
nrfutil toolchain-manager launch --ncs-version v3.4.0 -- \
    env ZEPHYR_BASE="$HOME/ncs/v3.4.0/zephyr" \
    west build -b xiao_nrf54l15/nrf54l15/cpuapp -p always -d build_bench -- \
    -DEXTRA_CONF_FILE="prj_battery.conf;prj_battery_rtt.conf" \
    -DEXTRA_DTC_OVERLAY_FILE="boards/xiao_nrf54l15_nrf54l15_cpuapp_battery.overlay" \
    -DCONFIG_RF_PROBE=y -DCONFIG_XIAO_ANTENNA_EXTERNAL=y
```

- Always `-p always`. `-p auto` misses changes to `sysbuild.conf`.
- `west build ... | tail` reports the exit code of `tail`. Redirect to a file instead.
- Check `build_*/matter-buzzer/zephyr/.config`, not prj.conf.

Every build fails if a slot has less than 5 % free. Results, in the build directory:

| File | Content |
|------|---------|
| `mcuboot_and_app.hex` | MCUboot and signed application in whole 16-byte blocks, for SWD. No factory data |
| `matter-buzzer.ota` | Signed, compressed update for a Matter OTA provider |
| `matter-buzzer/zephyr/zephyr.signed.hex` | Signed application alone. `zephyr.hex` is unsigned and **does not boot** |

### Signing key

`~/.config/matter-buzzer/signing-key.pem`, not in the repository. **Back it up**: without it a deployed device can only be updated over SWD.

### Updates over the air

- Raise `PATCHLEVEL` in `VERSION`. The device ignores versions that are not higher than its own.
- Try the bench build on the bench board first. Overwrite-only means **no way back**: a signed firmware that does not work needs SWD.
- The device asks its default OTA provider once a day, or at once after `AnnounceOTAProvider` with reason `UrgentUpdateAvailable`.
- It restarts only while the opener is off (`src/ota.cpp`). An interrupted download starts over, an interrupted installation is repeated by MCUboot.

### Logs over the air

Diagnostic Logs cluster on endpoint 0, `RetrieveLogsRequest`. Ask for BDX: without it only the oldest 1024 bytes arrive.

| Intent | Content |
|--------|---------|
| `EndUserSupport` (0) | Our own modules, with the boot report |
| `NetworkDiag` (1) | Warnings and errors of everything else |
| `CrashLogs` (2) | Registers and reason of the last crash |

A lost connection leaves three lines in the first one:

```
Thread detached: parent last heard at -91 dBm, average -88 dBm
Before that: 412 retries for 530 frames in 1260 s, battery 3870 mV
Thread attached after 38 s: parent 0x8400 at -84 dBm
```

(Made-up values.) Weak signal and many retries point to range, a strong signal to the parent having gone away. The frames count from the last battery reading, or from the last attach. 0 dBm means unknown.

They are in RAM: they survive a reset and an update, not a loss of power. `src/remote_log.cpp` decides what is stored. Never let Matter's informational messages in, the onboarding codes are among them.

### Flashing

`tools/flash.sh` is for the bench: it writes MCUboot with the signed application and erases the rest up to the factory data. `tools/update_deployed.py` is for a device whose pairing matters. MCUboot write-protects its own 52K until the next reset, so halt the CPU at reset before writing there.

```bash
BUILD_DIR=build_deploy ./tools/flash.sh --app-only   # paired device, keeps the pairing
BUILD_DIR=build_bench ./tools/flash.sh               # bench board, writes credentials too
```

- Not `west flash`: OpenOCD silently drops a trailing partial 16-byte RRAM block. The script pads and reads back.
- **Never mass-erase a paired device.** It destroys the hardware unique key, and with it the stored Matter keys.

### Data model

`tools/zap-sync.sh`, then `tools/zap-generate.sh` (ZAP 2025.10.23). `lock.zap` has `featureLevel` 107, the highest this ZAP supports.

---

## Project Structure

```
src/
├── main.cpp              # Entry, boot report, reboot if start-up fails
├── app_task.cpp/h        # Start-up, lock state, battery reporting, button
├── buzzer_manager.cpp/h  # Opener output, switched off in the timer interrupt
├── ring_sensor.cpp/h     # Ring input: latched on the edge, confirmed, release debounced
├── active_hold.cpp/h     # Keeps ICD active mode after a ring
├── recovery.cpp/h        # Re-attach and reboot when Thread stays detached
├── diagnostics.cpp/h     # Counters in RAM that survive a reset
├── ota.cpp/h             # Matter OTA requestor, waits for the opener
├── remote_log.cpp/h      # Which messages a controller can read
├── battery_monitor.cpp/h # ADC reading with load switch control
├── matter_work.h         # Interrupt-safe way onto the Matter thread
├── endpoints.h           # Endpoint numbers
├── antenna.cpp/h         # RF switch
├── rf_probe.cpp          # Bench only, CONFIG_RF_PROBE
└── zcl_callbacks.cpp     # Door Lock cluster callbacks
```

### Custom Kconfig Options ([Kconfig](Kconfig))

- `CONFIG_BUZZER_ACTIVATION_DURATION_MS`: Default 5000ms (5 seconds)
- `CONFIG_DOOR_RING_CONFIRM_MS`: Default 10ms the contact has to be closed to count as a ring
- `CONFIG_DOOR_RING_DEBOUNCE_MS`: Default 100ms of quiet until a ring is over
- `CONFIG_BATTERY_CHECK_INTERVAL_MS`: Default 1800000ms (30 minutes)
- `CONFIG_BATTERY_WARNING_VOLTAGE_MV`: Default 3600mV (roughly 10% left)
- `CONFIG_BATTERY_CRITICAL_VOLTAGE_MV`: Default 3450mV (a few percent left)
- `CONFIG_DOOR_RING_MIN_REPORT_MS`: Default 1000ms, shortest time a ring is reported
- `CONFIG_RING_ACTIVE_HOLD_S`: Default 60s of fast polling after a ring
- `CONFIG_THREAD_REATTACH_TIMEOUT_S` / `_REBOOT_TIMEOUT_S` / `_REBOOT_TIMEOUT_MAX_S`: Default 300 / 1200 / 86400
- `CONFIG_THREAD_STABLE_TIME_S`: Default 600s attached before the reboot back-off is reset
- `CONFIG_BATTERY_SETTLE_TIME_S`: Default 30s from the first attach to the first reading
- `CONFIG_XIAO_ANTENNA_EXTERNAL`: Default n (ceramic antenna). `prj_battery.conf` sets y

---

## Matter Device Configuration

The device appears in Apple Home as a **door lock** with additional sensors:

- **Endpoint 0**: Root node with Power Source cluster (battery reporting)
- **Endpoint 1**: Door Lock cluster (unlock = activate buzzer for 5 seconds)
- **Endpoint 2**: Boolean State cluster (contact sensor for door ring detection)

**Commissioning credentials** are per device and never committed, see `credentials.example.conf`.

Boolean State on endpoint 2: `true` = idle, `false` = ringing. Door Lock: `kUnlocked` while the opener is active, `kLocked` otherwise.

### Thread and ICD configuration ([prj.conf](prj.conf))

- MTD, SED, SIT ICD. Slow poll 1000 ms, fast poll 200 ms.
- `CONFIG_CHIP_THREAD_SSED=n`. `CONFIG_OPENTHREAD_CSL_RECEIVER` still resolves to `y`, because Nordic's prebuilt MTD library selects it, but nothing sets a CSL period and so CSL stays off.
- LIT is for sensors only. A lock has to receive commands.

---

## Build Troubleshooting

### Common Issues and Solutions

1. **Kconfig LOG_BACKEND errors**:
   - Symptom: `LOG_BACKEND_RTT/UART unsatisfied dependencies`
   - Solution: Use `CONFIG_LOG_MODE_DEFERRED=y` instead of `LOG_MODE_MINIMAL`

2. **TEMP_NRF5_MPSL dependency warning**:
   - Symptom: Temperature sensor not found in devicetree
   - Solution: Add `CONFIG_NRF_802154_TEMPERATURE_UPDATE=n`

3. **NFC linker errors**:
   - Symptom: `undefined reference to 'nfc_platform_event_handler'`
   - Solution: Disable NFC: `CONFIG_CHIP_NFC_ONBOARDING_PAYLOAD=n`

4. **GPIO interrupts not working on P2 pins**:
    - Symptom: Input pin doesn't trigger interrupts
    - Cause: P2 (MCU power domain) does NOT support GPIOTE
    - Solution: Move input to P0 or P1 pins (D0-D5 on XIAO are P1, D6-D10 are P2)

---

## Hardware Reference

### Seeed Studio XIAO nRF54L15

#### Battery Monitoring Architecture
- **Load Switch**: TPS22916CYFPR intelligent power switch for on-demand battery measurement
- **Control GPIO**: P1.15 - controls TPS22916CYFPR enable (active high)
- **ADC Channel**: Channel 7 (P1.14/AIN7_VBAT) reads battery voltage
- **Voltage Divider**: 2:1 ratio - multiply ADC reading by 2 for actual battery voltage
- **ADC Gain**: ADC_GAIN_1_4 required for correct voltage range

#### Battery Monitoring Workflow
1. Enable the `vbat_pwr` regulator (P1.15), wait 100 ms
2. Discard one sample, take the median of five
3. Multiply by 2 for the voltage divider
4. Disable the regulator

The board devicetree sets `regulator-boot-on` on `vbat_pwr`. That starts the regulator's reference count at 1, so enable + disable would never switch it off and the divider would drain the cell all the time. The overlay deletes the property. Do not add it back.

#### Resources
- Wiki: https://wiki.seeedstudio.com/xiao_nrf54l15_sense_getting_started/
- Battery example: https://github.com/Seeed-Studio/platform-seeedboards/tree/main/examples/zephyr-battery
- Zephyr board: https://docs.zephyrproject.org/latest/boards/seeed/xiao_nrf54l15/doc/index.html

### Circuit Design Considerations

#### Interface to the intercom
- **Door Ring Input**: a potential-free contact between the GPIO and GND is enough, the internal pull-up does the rest. The input goes straight to the chip: **never connect a contact that carries a voltage** without an optocoupler. Must be on P0 or P1 for interrupts
- **Door Buzzer Output**: GPIO → relay module or optocoupler → control input of the intercom. Can be on P2

#### Power Management
- Disable UART in firmware when running on battery
- Enable internal pull-up/pull-down resistors on GPIOs
- Use regulator enable/disable around ADC battery readings to control load switch

---

## Battery Reporting in Apple Home

### Power Source Cluster (0x002f / ClusterId 47)
- **Attributes**: BatVoltage, BatPercentRemaining, BatChargeLevel, BatReplacementNeeded
- **Percentage**: read off a typical discharge curve (`src/battery_monitor.cpp`), not a straight line. It is an estimate that leans low, because the curve depends on the cell

### What Apple Home shows
- Below `CONFIG_BATTERY_WARNING_VOLTAGE_MV`: a warning sign on the tile and "low battery" in the accessory
- The percentage in the settings of the accessory. Home may keep showing an older value for a while
- To see the warning without an empty cell, build with a threshold above the current voltage, for example `-DCONFIG_BATTERY_WARNING_VOLTAGE_MV=5000`. Never install that on a device in use

---

## Environment

- nRF Connect SDK v3.4.0 in `~/ncs/v3.4.0`, toolchain through `nrfutil toolchain-manager`
- ZAP 2025.10.23 in `~/tools/zap-2025.10.23-arm64`
- Target board: `xiao_nrf54l15/nrf54l15/cpuapp`
