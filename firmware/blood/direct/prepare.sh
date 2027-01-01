#!/usr/bin/env bash
set -euo pipefail
: "${BLOOD_S3:?Use the private support checkout}"
tools="$BLOOD_S3/.tools"
idf="$tools/flight-idf"
if [[ ! -d "$idf" ]]; then
    git clone --no-hardlinks --no-checkout "$tools/esp-idf" "$idf"
    git -C "$idf" remote set-url origin https://github.com/espressif/esp-idf.git
    git -C "$idf" checkout --detach 30aaf64524299d3bde422ca9a2848090d1bc5d0f
fi
test "$(git -C "$idf" rev-parse HEAD)" = 30aaf64524299d3bde422ca9a2848090d1bc5d0f
git -C "$idf" submodule update --init --depth 1 --jobs 5 \
    components/bootloader/subproject/components/micro-ecc/micro-ecc \
    components/mqtt/esp-mqtt components/heap/tlsf components/mbedtls/mbedtls components/lwip/lwip \
    components/esp_wifi/lib components/esp_phy/lib components/esp_coex/lib
