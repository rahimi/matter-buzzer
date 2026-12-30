#!/usr/bin/env bash
# Shared environment for the ZAP wrappers.
#
# `west` is not a system command - it lives inside the nrfutil toolchain
# environment, which is why `west zap-gui` at a bare prompt fails with
# "command not found".

set -euo pipefail

export PATH="$HOME/.local/bin:$PATH"

# West workspace (west commands must run from inside it)
NCS_WORKSPACE="${NCS_WORKSPACE:-$HOME/ncs/v3.4.0}"
NCS_VERSION="${NCS_VERSION:-v3.4.0}"

# ZAP build pinned by modules/lib/matter/scripts/setup/zap.version
# (v2025.10.23-nightly). Native arm64 - no Rosetta.
export ZAP_INSTALL_PATH="${ZAP_INSTALL_PATH:-$HOME/tools/zap-2025.10.23-arm64}"

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ZAP_FILE="${ZAP_FILE:-$PROJECT_DIR/src/default_zap/lock.zap}"
ZAP_OUT="${ZAP_OUT:-$PROJECT_DIR/src/default_zap/zap-generated}"

# Matter's cluster library, passed explicitly on every invocation.
#
# A .zap file records the zcl.json location internally as a path relative to
# itself ("pathRelativity": "relativeToZap"). That path is only valid for the
# directory the file was authored in - copy the .zap elsewhere, or move NCS,
# and generation fails looking for zcl.json in the wrong place.
#
# Passing -j/--zcl explicitly overrides the recorded path, so this project
# does not care where the .zap has been or where NCS is installed.
MATTER_PATH="${MATTER_PATH:-$NCS_WORKSPACE/modules/lib/matter}"
MATTER_ZCL="${MATTER_ZCL:-$MATTER_PATH/src/app/zap-templates/zcl/zcl.json}"

if [ ! -f "$MATTER_ZCL" ]; then
	echo "Matter zcl.json not found at $MATTER_ZCL" >&2
	exit 1
fi

if [ ! -x "$ZAP_INSTALL_PATH/zap-cli" ]; then
	echo "ZAP not found at $ZAP_INSTALL_PATH" >&2
	echo "Expected the v2025.10.23-nightly mac-arm64 build." >&2
	exit 1
fi

ncs_run() {
	( cd "$NCS_WORKSPACE" && \
	  nrfutil toolchain-manager launch --ncs-version "$NCS_VERSION" -- "$@" )
}
