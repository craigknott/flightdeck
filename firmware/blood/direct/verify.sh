#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
: "${BLOOD_S3:?See firmware/blood/direct/README.md}"
unset FLIGHTDECK_WALL_BUILD FLIGHTDECK_OTA_TRIAL
export WALL_SERVER=""
make -C firmware/blood app-host scripted
make -C firmware/blood/tests/panel host
for target in device test; do
    ./firmware/blood/direct/build.sh "$target"
done
(
    cd firmware/blood/direct
    export PATH="$BLOOD_S3/.tools/venv/bin:$BLOOD_S3/.tools/qemu/bin:$PATH"
    python matrix_oracle.py
    python offline.py
)
node firmware/test/ram.ts --stage-direct
export FLIGHTDECK_WALL_BUILD=blood-direct-shared
pnpm exec vitest run firmware/test
FLIGHTDECK_OTA_TRIAL="$PWD/firmware/.work/blood-direct-ota" \
    pnpm exec vitest run firmware/test/device.test.ts -t 'trials the staged Blood'
