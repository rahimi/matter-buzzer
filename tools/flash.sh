#!/usr/bin/env bash
#
# Flash the door buzzer over the XIAO's on-board CMSIS-DAP probe.
#
# For the bench. Use update_deployed.py for a device whose pairing matters.
#
# Writes MCUboot with the signed application, and the Matter factory data. The
# rest of the flash up to the factory data is erased, so that no older update is
# left in the second slot for MCUboot to install.
#
# IMPORTANT - the factory data is padded before writing.
#
#   The nRF54L15's RRAM has a 16-byte write block. The generated factory data
#   is 1422 bytes, which is 88 blocks plus 14 bytes. OpenOCD's load_image
#   silently drops that trailing partial block: it reports "1422 bytes
#   written" and returns success, but the last 14 bytes never land. The CBOR
#   map is then unterminated and the device boots with
#
#       <err> chip: [DL]Failed to parse factory data
#       <err> app: FactoryDataProvider::Init() failed [Error: 160]
#
#   Padding to a 16-byte boundary with 0xFF fixes it. The parser stops at the
#   end of the CBOR map, so trailing 0xFF is harmless.
#
# To update a device that is paired already, use --app-only: it leaves the
# factory data (credentials) and the settings (pairing) alone.
#
# Usage:  BUILD_DIR=build_bench ./tools/flash.sh [--app-only | --factory-only]

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="${BUILD_DIR:-$PROJECT_DIR/build}"
OPENOCD="${OPENOCD:-/opt/homebrew/bin/openocd}"
OBJCOPY="${OBJCOPY:-$(find /opt/nordic/ncs/toolchains -name arm-zephyr-eabi-objcopy 2>/dev/null | head -1)}"
# Not the board file from Zephyr: that one mass-erases a locked chip.
BOARD_CFG="$PROJECT_DIR/tools/openocd-no-erase.cfg"

# Written by tools/check_images.py, only if all checks of the build passed.
APP_HEX="$BUILD_DIR/mcuboot_and_app.hex"
FD_HEX="$BUILD_DIR/matter_factory_data/zephyr/factory_data.hex"
FD_PADDED="$BUILD_DIR/factory_data_padded.bin"

do_app=1
do_factory=1
case "${1:-}" in
	--app-only) do_factory=0 ;;
	--factory-only) do_app=0 ;;
	"") ;;
	*) echo "unknown option: $1" >&2; exit 2 ;;
esac

for f in "$OPENOCD" "$BOARD_CFG"; do
	[ -e "$f" ] || { echo "missing: $f" >&2; exit 1; }
done

# With two boards connected, OpenOCD would pick one of them by itself.
probes=$(ioreg -p IOUSB -l -w0 | grep -c '"USB Product Name" = "Seeed Studio XIAO nrf54' || true)
if [ "$probes" != 1 ]; then
	echo "expected exactly one XIAO on USB, found $probes" >&2
	exit 1
fi

# The factory data holds the commissioning credentials. A build without
# credentials.conf carries public placeholders, and writing those would replace
# the credentials of a device that is already set up.
# Sysbuild names the application after the directory of the checkout.
APP_NAME="$(sed -n 's/^default: *//p' "$BUILD_DIR/domains.yaml" 2>/dev/null || true)"
APP_CONFIG="$BUILD_DIR/$APP_NAME/zephyr/.config"
if [ "$do_factory" = 1 ] && ! grep -q '^CONFIG_CHIP_DEVICE_SPAKE2_PASSCODE=[0-9]' "$APP_CONFIG" 2>/dev/null; then
	echo "refusing to write factory data: cannot tell which credentials $BUILD_DIR has." >&2
	exit 1
fi
if [ "$do_factory" = 1 ] && grep -q '^CONFIG_CHIP_DEVICE_SPAKE2_PASSCODE=20202021$' "$APP_CONFIG"; then
	echo "refusing to write factory data: $BUILD_DIR has placeholder credentials." >&2
	echo "Use --app-only to keep the credentials that are on the device." >&2
	exit 1
fi

# Flash the application first. Factory data lives above it and openocd's
# nrf54l-load does not mass-erase, but writing the app last has no upside.
if [ "$do_app" = 1 ]; then
	[ -f "$APP_HEX" ] || { echo "missing $APP_HEX - build first" >&2; exit 1; }

	# The application is padded to the RRAM write block for the SAME reason
	# as the factory data below, and this one is far more dangerous.
	#
	# RRAM has a 16-byte write granularity. OpenOCD's load_image silently
	# drops a trailing partial block: it reports every byte as written and
	# returns success, but the last <16 bytes never land. Whatever the
	# linker placed in that final block is then missing from flash, and RAM
	# initialised from it comes up holding stale garbage.
	#
	# That shows up as a BUS FAULT far away from the real cause, for example
	# deep inside the BLE stack. Which symbol gets truncated depends on the
	# image size, so unrelated changes appear to "fix" or "cause" it.
	echo "==> MCUboot and application (padded to 16-byte RRAM write block)"
	APP_BIN="$BUILD_DIR/app_padded.bin"
	"$OBJCOPY" -I ihex -O binary --gap-fill 0xff --pad-to 0x172000 "$APP_HEX" "$APP_BIN.raw"
	python3 - "$APP_BIN.raw" "$APP_BIN" <<-'PY'
		import sys
		src, dst = sys.argv[1], sys.argv[2]
		data = bytearray(open(src, 'rb').read())
		pad = (-len(data)) % 16
		data += b'\xff' * pad
		open(dst, 'wb').write(data)
		print(f"   {len(data) - pad} -> {len(data)} bytes (+{pad} pad)")
	PY
	if [ "$(wc -c < "$APP_BIN")" -gt $((0x172000)) ]; then
		echo "the application would overwrite the factory data" >&2
		exit 1
	fi
	"$OPENOCD" -f "$BOARD_CFG" \
		-c "init; reset halt; mww 0x5004b500 0x101; load_image $APP_BIN 0x0 bin; exit"

	echo "==> verifying application"
	APP_SIZE=$(wc -c < "$APP_BIN" | tr -d ' ')
	"$OPENOCD" -f "$BOARD_CFG" \
		-c "init; reset halt; dump_image $BUILD_DIR/app_readback.bin 0x0 $APP_SIZE; exit" >/dev/null 2>&1
	if cmp -s "$APP_BIN" "$BUILD_DIR/app_readback.bin"; then
		echo "   verified OK ($APP_SIZE bytes)"
	else
		echo "   VERIFY FAILED - application on device does not match" >&2
		exit 1
	fi
fi

if [ "$do_factory" = 1 ]; then
	[ -f "$FD_HEX" ] || { echo "missing $FD_HEX - build first" >&2; exit 1; }

	echo "==> factory data (padded to 16-byte RRAM write block)"
	python3 - "$FD_HEX" "$FD_PADDED" <<-'PY'
		import sys
		src, dst = sys.argv[1], sys.argv[2]
		base = None; addr = None; data = bytearray()
		for line in open(src):
		    line = line.strip()
		    if not line.startswith(':'):
		        continue
		    b = bytes.fromhex(line[1:])
		    ln, off, typ = b[0], int.from_bytes(b[1:3], 'big'), b[3]
		    if typ == 4:
		        base = int.from_bytes(b[4:6], 'big') << 16
		    elif typ == 0:
		        a = (base or 0) + off
		        if addr is None:
		            addr = a
		        data += b[4:4 + ln]
		pad = (-len(data)) % 16
		data += b'\xff' * pad
		open(dst, 'wb').write(data)
		print(f"   {len(data) - pad} -> {len(data)} bytes (+{pad} pad) at 0x{addr:08x}")
		open(dst + '.addr', 'w').write(hex(addr))
	PY

	FD_ADDR="$(cat "$FD_PADDED.addr")"
	# mww enables RRAM writes, same as the board's nrf54l-load proc does.
	"$OPENOCD" -f "$BOARD_CFG" \
		-c "init; reset halt; mww 0x5004b500 0x101; load_image $FD_PADDED $FD_ADDR bin; exit"

	# Never trust a reported-successful write to RRAM - read it back.
	echo "==> verifying factory data"
	SIZE=$(wc -c < "$FD_PADDED" | tr -d ' ')
	"$OPENOCD" -f "$BOARD_CFG" \
		-c "init; reset halt; dump_image $BUILD_DIR/fd_readback.bin $FD_ADDR $SIZE; exit" >/dev/null 2>&1
	if cmp -s "$FD_PADDED" "$BUILD_DIR/fd_readback.bin"; then
		echo "   verified OK ($SIZE bytes)"
	else
		echo "   VERIFY FAILED - factory data on device does not match" >&2
		exit 1
	fi
fi

echo "==> resetting"
"$OPENOCD" -f "$BOARD_CFG" -c "init; reset run; exit" >/dev/null 2>&1
echo "done. Use ./tools/monitor.sh to watch the console."
