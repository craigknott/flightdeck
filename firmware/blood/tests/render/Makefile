SHELL := /bin/bash
ifndef BLOOD_S3
$(error Set BLOOD_S3 to a private blood-esp32s3 checkout)
endif
TOOLS := $(BLOOD_S3)/.tools
OUT := $(abspath ../../../.work/blood/render)
SRC := ../../../wall/src
QR := ../../../wall/lib/qrcodegen
SAN := -O1 -fsanitize=address,undefined -fno-sanitize-recover=all
export HOME := $(TOOLS)/home
export TMPDIR := $(TOOLS)/tmp
export BLOOD_OFFLINE := 1
unexport BLOOD_CACHE_DIR XDG_CACHE_HOME BLOOD_STD_STORE

.PHONY: host qemu
host:
	mkdir -p "$(OUT)"/{wall,std}
	cp ../../workspace.blood "$(OUT)"
	cp ../../std/*.blood "$(OUT)/std/"
	cp ../../app/{bytes,canvas,card,screens}.blood compare.blood "$(OUT)/wall/"
	echo 'Package { name: "wall", ffi: Ffi { symbols: ["fd_hw_*", "fd_blood_*"] } }' >"$(OUT)/wall/package.blood"
	{ echo 'namespace wall'; echo 'pub extern service Hw {'; cat ../../app/render.ffi; echo '}'; } >"$(OUT)/wall/hw.blood"
	cd "$(OUT)" && "$(TOOLS)/blood" check wall/ && "$(TOOLS)/blood" lint wall/
	cd "$(OUT)" && "$(TOOLS)/blood" build --emit staticlib wall --emit-header render.h -o render.a
	$(CC) $(SAN) -c $(QR)/qrcodegen.c -o "$(OUT)/qr.o"
	$(CXX) $(SAN) -std=c++11 -Wall -Werror -iquote"$(OUT)" -I$(SRC) -I$(QR) \
	    main/compare.cpp $(SRC)/{canvas,card,screens,words}.cpp ../../bindings/render.cpp \
	    "$(OUT)/render.a" "$(OUT)/qr.o" -o "$(OUT)/render-test"
	"$(OUT)/render-test" >"$(OUT)/host.txt"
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
	cd ../.. && "$(TOOLS)/venv/bin/python" qemu.py render "$$(cat "$(OUT)/host.txt")"
