#!/usr/bin/env bash
#
# Open the ZAP GUI on this project's data model, with Matter's zcl.json
# wired up.
#
# Running the ZAP binary directly (e.g. browsing to localhost:9070) loads
# ZAP's built-in *Zigbee* cluster library, which is why Matter device types
# appear to be missing. `west zap-gui` passes Matter's zcl.json for you.
#
# Usage:  ./tools/zap-gui.sh
#
# If macOS blocks the app sandbox, re-run as:
#         ./tools/zap-gui.sh --fix-permissions

source "$(dirname "${BASH_SOURCE[0]}")/zap-env.sh"

echo "ZAP     : $ZAP_INSTALL_PATH"
echo "zap file: $ZAP_FILE"
echo "zcl.json: $MATTER_ZCL"
echo

ncs_run west zap-gui -z "$ZAP_FILE" -j "$MATTER_ZCL" "$@"
