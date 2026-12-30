#!/usr/bin/env bash
#
# Watch the XIAO's console (CMSIS-DAP virtual COM port, 115200 8N1).
#
# Usage:  ./tools/monitor.sh            # follow until Ctrl-C
#         ./tools/monitor.sh -o log.txt # also tee to a file
#
# Two things this gets right that are easy to get wrong by hand:
#
#  1. stty must be applied to the ALREADY-OPEN descriptor. Doing
#     "stty -f /dev/cu.X 115200" and then a separate "cat /dev/cu.X" does not
#     work on macOS - opening the port resets the line settings and you get
#     garbage. Hence the "(stty ...; cat) < port" form below.
#
#  2. Cleanup kills the child by PID, never by pattern. Do NOT reach for
#     pkill -f here: "-f" matches the whole command line, and a short
#     substring like "cat" also matches every process running from
#     /Appli-cat-ions/.

set -euo pipefail

PORT="${PORT:-}"
LOGFILE=""

while [ $# -gt 0 ]; do
	case "$1" in
		-o|--output) LOGFILE="$2"; shift 2 ;;
		-p|--port) PORT="$2"; shift 2 ;;
		*) echo "usage: $0 [-p /dev/cu.usbmodemXXXX] [-o logfile]" >&2; exit 2 ;;
	esac
done

if [ -z "$PORT" ]; then
	PORT=$(ls /dev/cu.usbmodem* 2>/dev/null | head -1 || true)
fi

[ -n "$PORT" ] || { echo "no /dev/cu.usbmodem* found - is the board plugged in?" >&2; exit 1; }

# Refuse to start if something already holds the port. Two readers on one tty
# split the byte stream between them, and the result is not an obvious error -
# it is plausible-looking log output with chunks silently missing, which is far
# worse. Note pgrep cannot find these: the redirect is shell-level, so the port
# name never appears in the reader's argv. lsof on the device node is the only
# reliable check.
if command -v lsof >/dev/null 2>&1; then
	holders=$(lsof -t "$PORT" 2>/dev/null || true)
	if [ -n "$holders" ]; then
		echo "$PORT is already open by PID(s): $(echo "$holders" | tr '\n' ' ')" >&2
		echo "Close it first, or: kill $(echo "$holders" | tr '\n' ' ')" >&2
		exit 1
	fi
fi

echo "reading $PORT at 115200 (Ctrl-C to stop)" >&2

CAT_PID=""
cleanup() {
	# By PID only. See the note at the top of this file.
	[ -n "$CAT_PID" ] && kill "$CAT_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

if [ -n "$LOGFILE" ]; then
	( stty 115200 raw -echo -ixon; cat ) < "$PORT" | tee "$LOGFILE" &
else
	( stty 115200 raw -echo -ixon; cat ) < "$PORT" &
fi
CAT_PID=$!
wait "$CAT_PID"
