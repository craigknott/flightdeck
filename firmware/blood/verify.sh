#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${BLOOD_S3:?Set BLOOD_S3 to a private blood-esp32s3 checkout}"
unset FLIGHTDECK_OTA_TRIAL FLIGHTDECK_WALL_BUILD
node firmware/test/ram.ts --app
cp firmware/.work/blood/wall.o firmware/.work/blood/linked.o
make -C firmware/blood qemu CHECK_FLAGS=--wall
cmp firmware/.work/blood/linked.o firmware/.work/blood/wall.o
make -C firmware/blood audit loop abi feed graphics services scripted
node firmware/test/ram.ts --stage-app
export FLIGHTDECK_WALL_BUILD=blood-app-shared
pnpm exec vitest run firmware/test
FLIGHTDECK_OTA_TRIAL="$PWD/firmware/.work/blood-app-ota" \
  pnpm exec vitest run firmware/test/device.test.ts -t 'trials the staged Blood'
FLIGHTDECK_WALL_BUILD=blood-app pnpm exec vitest run firmware/test/device.test.ts \
  -t 'prefers the strongest|rollback|rolls back|trial|signed firmware'
