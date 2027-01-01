#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
: "${BLOOD_S3:?Use the pinned private Blood ESP32-S3 checkout}"
test "$(git -C "$BLOOD_S3" rev-parse HEAD)" = ec5666585e97b290aadba6685a77e40e0b5ac9ab
export WALL_SERVER=""
export TOOLS="$BLOOD_S3/.tools"
export HOME="$TOOLS/home" TMPDIR="$TOOLS/tmp" BLOOD_OFFLINE=1
export IDF_PATH="$TOOLS/flight-idf" IDF_TOOLS_PATH="$TOOLS" IDF_PYTHON_ENV_PATH="$TOOLS/venv" ESP_ROM_ELF_DIR="$TOOLS"
test "$(git -C "$IDF_PATH" rev-parse HEAD)" = 30aaf64524299d3bde422ca9a2848090d1bc5d0f
export IDF_SKIP_CHECK_SUBMODULES=1 IDF_COMPONENT_MANAGER=0
export PATH="$TOOLS/venv/bin:$TOOLS/qemu/bin:$TOOLS/xtensa-esp-elf/bin:$TOOLS:$PATH"
unset BLOOD_CACHE_DIR XDG_CACHE_HOME BLOOD_STD_STORE BLOOD_CC
out="$(cd .. && pwd)/../.work/blood/direct"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
if [[ ! -x "$out/blood-idf" || target.patch -nt "$out/blood-idf" || ../application.patch -nt "$out/blood-idf" || ../slices.patch -nt "$out/blood-idf" ]]; then
    (
        dir="$(mktemp -d "$TMPDIR/wall-idf.XXXXXX")"
        trap 'rm -rf "$dir"' EXIT
        cp -R "$TOOLS/src/." "$dir"
        root=$PWD
        cd "$dir"
        git apply "$root/../slices.patch"
        git apply "$root/../application.patch"
        git apply "$root/target.patch"
        "$TOOLS/blood" build --dev blood.drive.main -o "$out/blood-idf"
    )
fi
if [[ ${1:-} == compiler ]]; then exit; fi
target="${1:-device}"
case "$target" in device|test) ;; *) exit 2;; esac
export WALL_OUT="$out/$target"
build="$WALL_OUT/build"
mkdir -p "$build"
defaults="$PWD/sdkconfig.defaults"
version="$(cat VERSION)"
if [[ "$target" = test ]]; then
    defaults="$defaults;$PWD/checks/sdkconfig.defaults"
    version="offline-$version"
fi
if [[ sdkconfig.defaults -nt "$build/sdkconfig" || ( "$target" = test && checks/sdkconfig.defaults -nt "$build/sdkconfig" ) ]]; then
    rm -f "$build/sdkconfig"
fi
cmake -S . -B "$build" -DSDKCONFIG_DEFAULTS="$defaults" -G Ninja -DIDF_TARGET=esp32s3 -DSDKCONFIG="$build/sdkconfig" -DPYTHON="$TOOLS/venv/bin/python" -DPROJECT_VER="$version"
if [[ ! -s "$out/../app/flight_app.h" ]] || find ../app -type f -newer "$out/../app/flight_app.h" | grep -q .; then
    make -C .. app-host
fi
python assemble.py "$WALL_OUT" "$target"
cmake --build "$build" --parallel 6
python inspect_elf.py "$WALL_OUT" "$target"
