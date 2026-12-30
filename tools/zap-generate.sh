#!/usr/bin/env bash
#
# Regenerate the Matter data model C++ from lock.zap.
#
# Only needed after the .zap changes. The build itself never runs ZAP:
# NCS calls chip_configure_data_model() with BYPASS_IDL, so it compiles the
# committed contents of src/default_zap/zap-generated/ directly.
#
# Commit the output. Takes roughly a minute.
#
# Usage:  ./tools/zap-generate.sh

source "$(dirname "${BASH_SOURCE[0]}")/zap-env.sh"

mkdir -p "$ZAP_OUT"

echo "ZAP     : $ZAP_INSTALL_PATH"
echo "zap file: $ZAP_FILE"
echo "output  : $ZAP_OUT"
echo

# NOTE: no -j here. west zap-generate accepts -j/--zcl but does not forward
# it to generate.py, so the zcl.json path recorded inside the .zap always
# wins. If this fails with "src/app/zap-templates/zcl/zcl.json does not
# exist", the .zap is pointing somewhere stale - run ./tools/zap-sync.sh.
ncs_run west zap-generate -z "$ZAP_FILE" -o "$ZAP_OUT"

echo
echo "Generated:"
ls -1 "$ZAP_OUT"
