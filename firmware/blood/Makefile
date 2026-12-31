SHELL := /bin/bash
ifndef BLOOD_S3
$(error Set BLOOD_S3 to an absolute path to a private blood-esp32s3 checkout)
endif
TOOLS := $(BLOOD_S3)/.tools
OUT := $(abspath ../.work/blood)
CLANG := $(TOOLS)/esp-clang/bin/clang
COMPILER := $(TOOLS)/blood-flight
export HOME := $(TOOLS)/home
export TMPDIR := $(TOOLS)/tmp
export BLOOD_OFFLINE := 1
export PATH := $(TOOLS)/xtensa-esp-elf/bin:$(TOOLS):$(PATH)
unexport BLOOD_CACHE_DIR XDG_CACHE_HOME BLOOD_STD_STORE

.NOTPARALLEL:
.PHONY: setup host library
setup:
	test "$$(git -C "$(BLOOD_S3)" rev-parse HEAD)" = ec5666585e97b290aadba6685a77e40e0b5ac9ab
	$(MAKE) -C "$(BLOOD_S3)" setup
	mkdir -p "$(OUT)/include"

$(COMPILER): slices.patch $(TOOLS)/blood-s3
	set -e; dir=$$(mktemp -d "$(TOOLS)/flight.XXXXXX"); trap 'rm -rf "$$dir"' EXIT; \
	cp -R "$(TOOLS)/src/." "$$dir"; cd "$$dir"; git apply "$(CURDIR)/slices.patch"; \
	"$(TOOLS)/blood" build --dev blood.drive.main -o "$@"

host: setup
	"$(TOOLS)/blood" check wall/
	"$(TOOLS)/blood" lint wall/
	"$(TOOLS)/blood" build --emit staticlib wall --emit-header "$(OUT)/include/flight_blood.h" -o "$(OUT)/host.a"

library: host $(COMPILER)
	rm -rf "$(OUT)/ir"
	BLOOD_STD_STORE=0 BLOOD_CC="$(CLANG)" "$(COMPILER)" build --target esp32s3 --emit staticlib --emit-ir wall -o "$(OUT)/ir"
	"$(CLANG)" --target=xtensa-esp-unknown-elf -mcpu=esp32s3 -Os -ffreestanding -fno-pic -ffunction-sections -Werror -c "$(OUT)"/ir/*-shard_*.ll -o "$(OUT)/wall.o"
	"$(TOOLS)/xtensa-esp-elf/bin"/xtensa-esp-elf-nm -u "$(OUT)/wall.o" >"$(OUT)/undefined.txt"
	test ! -s "$(OUT)/undefined.txt" || { cat "$(OUT)/undefined.txt"; exit 1; }
	rm -f "$(OUT)/wall.a"
	"$(TOOLS)/xtensa-esp-elf/bin"/xtensa-esp-elf-ar rcs "$(OUT)/wall.a" "$(OUT)/wall.o"

WALL := ../wall/src
IDF := $(BLOOD_S3)/build/flight
export IDF_PATH := $(TOOLS)/esp-idf
export IDF_TOOLS_PATH := $(TOOLS)
export IDF_PYTHON_ENV_PATH := $(TOOLS)/venv
export ESP_ROM_ELF_DIR := $(TOOLS)
export IDF_SKIP_CHECK_SUBMODULES := 1
export IDF_COMPONENT_MANAGER := 0
export PATH := $(TOOLS)/venv/bin:$(TOOLS)/qemu/bin:$(PATH)

.PHONY: compare idf
compare: host
	cc -c ../wall/lib/qrcodegen/qrcodegen.c -o "$(OUT)/qr.o"
	c++ -std=c++11 -Wall -Werror -O1 -fsanitize=address,undefined -fno-sanitize-recover=all -DFD_BLOOD_PICTURE \
		-I"$(OUT)/include" -I$(WALL) -I../wall/lib/qrcodegen bench/main/*.cpp $(WALL)/{feed,card,film,sign,canvas}.cpp \
		../test/sha256.cpp "$(OUT)/qr.o" "$(OUT)/host.a" -o "$(OUT)/compare-host"
	"$(OUT)/compare-host" >"$(OUT)/host.txt"
	cat "$(OUT)/host.txt"

idf: library
	"$(TOOLS)/venv/bin/cmake" -S bench -B "$(IDF)" -G Ninja -DIDF_TARGET=esp32s3 -DSDKCONFIG="$(IDF)/sdkconfig" -DPYTHON="$(TOOLS)/venv/bin/python"
	"$(TOOLS)/venv/bin/cmake" --build "$(IDF)" --parallel 6
	cd "$(IDF)" && python -m esptool --chip esp32s3 merge_bin -o qemu.bin --fill-flash-size 2MB @flash_args

.PHONY: qemu
qemu: compare idf
	"$(TOOLS)/venv/bin/python" check.py $(CHECK_FLAGS)

include application.mk
