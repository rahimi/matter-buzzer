#!/usr/bin/env bash
#
# Point lock.zap at THIS machine's Matter SDK, and convert the data model
# to the SDK's current schema.
#
# Why this exists:
#   A .zap file stores the location of Matter's zcl.json and
#   app-templates.json *inside itself*, as paths relative to the .zap
#   ("pathRelativity": "relativeToZap"). Those paths are only valid in the
#   directory the file was authored in. Copy the .zap into a new project -
#   or install NCS somewhere else - and generation fails hunting for
#   zcl.json in a directory that does not exist.
#
#   west zap-generate does NOT override this: its -j flag is not forwarded
#   to the underlying generate.py, so the recorded path always wins.
#   zap-sync is the command that actually rewrites it.
#
# Run this once after copying in a .zap from the Matter SDK or another
# project, then run ./tools/zap-generate.sh. Re-run after an NCS upgrade.
#
# Usage:  ./tools/zap-sync.sh

source "$(dirname "${BASH_SOURCE[0]}")/zap-env.sh"

echo "zap file: $ZAP_FILE"
echo "matter  : $MATTER_PATH"
echo

ncs_run west zap-sync -z "$ZAP_FILE" -m "$MATTER_PATH"

echo
echo "Recorded paths now:"
python3 -c "
import json,sys
d=json.load(open('$ZAP_FILE'))
for p in d.get('package',[]):
    print('  ', p.get('type'), '->', p.get('path'))
"
