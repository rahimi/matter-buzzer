#!/usr/bin/env bash
# Read everything from a XIAO nRF54L15 over USB without halting, resetting or writing it.
# The result contains pairing keys, so it goes outside the repository.
# usage: capture.sh <name>    -> ~/dev/device-backups/<name>-<timestamp>/
set -euo pipefail
umask 077
name="${1:?name, e.g. buzzer}"
here="$(cd "$(dirname "$0")" && pwd)"
probes=$(ioreg -p IOUSB -l -w0 | grep -c '"USB Product Name" = "Seeed Studio XIAO nrf54' || true)
[ "$probes" = 1 ] || { echo "STOP: expected exactly 1 XIAO on USB, found $probes" >&2; exit 1; }
out="${BACKUP_DIR:-$HOME/dev/device-backups}/$name-$(date +%Y-%m-%d_%H%M%S)"; mkdir -p "$out"; cd "$out"
ocd() { openocd -f "$here/openocd-no-erase.cfg" -c "gdb_port disabled; tcl_port disabled; telnet_port disabled" -c "$1" >>openocd.log 2>&1; }
# shellcheck disable=SC2016 # Tcl variables, not shell
regs='foreach {n a c} {RESETREAS 0x5010E600 1 GPIO0 0x5010A000 5 GPIO1 0x500D8200 5 GPIO2 0x50050400 5 DHCSR 0xE000EDF0 1 CFSR 0xE000ED28 4 RRAMC_REGION3 0x5004B568 2 RRAMC_REGION4 0x5004B570 2} { echo "REG $n [string trim [capture "mdw $a $c"]]" }'
# volatile data first: RAM and registers, then two complete flash reads
ocd "init; adapter speed 4000; $regs; dump_image ram-1.bin 0x20000000 0x40000; sleep 3000; dump_image ram-2.bin 0x20000000 0x40000; exit" || { tail -5 openocd.log; echo "STOP: cannot read this chip (locked or no contact). Nothing was changed." >&2; exit 1; }
ocd "init; adapter speed 4000; dump_image rram.bin 0x0 0x17D000; dump_image rram-check.bin 0x0 0x17D000; dump_image uicr.bin 0x00FFD000 0x1000; dump_image ficr.bin 0x00FFC000 0x1000; $regs; exit"
grep '^REG' openocd.log
[ "$(stat -f %z rram.bin)" = 1560576 ] || { echo "STOP: flash dump has the wrong size" >&2; exit 1; }
if cmp -s rram.bin rram-check.bin; then echo "BACKUP OK: two full reads identical"; rm rram-check.bin
elif cmp -s -n $((0x173000)) rram.bin rram-check.bin; then
	# Normal for a running device, which saves counters and sessions.
	echo "BACKUP OK: firmware and factory data identical, the device saved settings in between"
else
	echo "STOP: two reads of the firmware differ, the connection is not reliable" >&2; exit 1
fi
cmp -s ram-1.bin ram-2.bin && echo "note: RAM did not change in 3 s" || echo "device is running (RAM changing)"
shasum -a 256 ./*.bin > SHA256SUMS; echo "saved in $out"
