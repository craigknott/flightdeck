#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${BLOOD_S3:?Set BLOOD_S3 to a private blood-esp32s3 checkout}"
unset FLIGHTDECK_OTA_TRIAL
node firmware/test/ram.ts --blood
cp firmware/.work/blood/wall.o firmware/.work/blood/linked.o
make -C firmware/blood qemu CHECK_FLAGS=--wall
cmp firmware/.work/blood/linked.o firmware/.work/blood/wall.o
node firmware/test/ram.ts --stage-blood
export FLIGHTDECK_WALL_BUILD=blood-shared
pnpm exec vitest run firmware/test
FLIGHTDECK_OTA_TRIAL="$PWD/firmware/.work/blood-ota" \
  pnpm exec vitest run firmware/test/device.test.ts -t 'trials the staged Blood'

make -C firmware/blood abi
make -C firmware/blood feed graphics
make -C firmware/blood services
