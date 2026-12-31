SHELL := /bin/bash
ifndef BLOOD_S3
$(error Set BLOOD_S3 to a private blood-esp32s3 checkout)
endif
TOOLS := $(BLOOD_S3)/.tools
OUT := $(abspath ../../../.work/blood/net)
APP := ../../app
WALL := ../../../wall/src
export HOME := $(TOOLS)/home
export TMPDIR := $(TOOLS)/tmp
export BLOOD_OFFLINE := 1
unexport BLOOD_CACHE_DIR XDG_CACHE_HOME BLOOD_STD_STORE

.PHONY: host qemu
host:
	mkdir -p "$(OUT)"/{wall,std}
	cp ../../workspace.blood "$(OUT)"
	cp ../../std/*.blood "$(OUT)/std/"
	echo 'Package { name: "wall", ffi: Ffi { symbols: ["fd_net_*", "fd_hw_*"] } }' > "$(OUT)/wall/package.blood"
	cp $(APP)/{net,discovery,bytes}.blood probe.blood "$(OUT)/wall/"
	{ echo 'namespace wall'; echo 'pub extern service Hw {'; cat $(APP)/net.ffi; \
		echo 'pub fn now() -> u32 = "fd_hw_now";'; echo 'pub fn delay(ms: u32) = "fd_hw_delay";'; \
		echo 'pub fn watchdog() = "fd_hw_watchdog";'; echo '}'; } > "$(OUT)/wall/hw.blood"
	cd "$(OUT)" && "$(TOOLS)/blood" check wall/ && "$(TOOLS)/blood" lint wall/ && \
		"$(TOOLS)/blood" build --emit staticlib wall --emit-header probe.h -o host.a
	$(CXX) -std=c++11 -Wall -Werror -O1 -fsanitize=address,undefined -fno-sanitize-recover=all \
		-iquote"$(OUT)" -I$(WALL) compare.cpp $(WALL)/words.cpp $(WALL)/discovery.cpp "$(OUT)/host.a" -o "$(OUT)/compare-host"
	"$(OUT)/compare-host" > "$(OUT)/host.txt"
	cat "$(OUT)/host.txt"

export IDF_PATH := $(TOOLS)/esp-idf
export IDF_TOOLS_PATH := $(TOOLS)
export IDF_PYTHON_ENV_PATH := $(TOOLS)/venv
export ESP_ROM_ELF_DIR := $(TOOLS)
export IDF_SKIP_CHECK_SUBMODULES := 1
export IDF_COMPONENT_MANAGER := 0
export PATH := $(TOOLS)/venv/bin:$(TOOLS)/qemu/bin:$(TOOLS)/xtensa-esp-elf/bin:$(TOOLS):$(PATH)

qemu: host
	cd ../.. && "$(TOOLS)/venv/bin/python" cross.py "$(OUT)"
	cd ../.. && "$(TOOLS)/venv/bin/python" qemu.py net "$$(cat "$(OUT)/host.txt")"
