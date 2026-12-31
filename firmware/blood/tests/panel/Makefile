ifndef BLOOD_S3
$(error Set BLOOD_S3 to the private blood-esp32s3 checkout)
endif
TOOLS := $(BLOOD_S3)/.tools
FILMS := $(abspath ../../../.work/blood/app/films)
PANEL := $(abspath ../../../.work/blood/panel)
WALL = $(OUT)/wall
APP := ../../app
SRC := ../../../wall/src
export HOME := $(TOOLS)/home
export TMPDIR := $(TOOLS)/tmp
export BLOOD_OFFLINE := 1
unexport BLOOD_CACHE_DIR XDG_CACHE_HOME BLOOD_STD_STORE

.PHONY: host films-workspace panel-workspace compare qemu
host films-workspace: OUT = $(FILMS)
host: films-workspace
	cp bench.blood "$(WALL)"
	cd "$(OUT)" && "$(TOOLS)/blood" check wall/ && "$(TOOLS)/blood" lint wall/ && "$(TOOLS)/blood" build --emit staticlib wall --emit-header flight_app.h -o host.a

films-workspace panel-workspace:
	mkdir -p "$(WALL)" "$(OUT)/std"
	cp ../../workspace.blood "$(OUT)"
	cp ../../std/*.blood "$(OUT)/std/"
	printf '%s\n' 'Package { name: "wall", ffi: Ffi { symbols: ["fd_hw_*", "fd_test_*"] } }' > "$(WALL)/package.blood"
	cp $(APP)/bytes.blood $(APP)/shelf.blood $(APP)/film.blood $(APP)/panel.blood "$(WALL)"
	sed '/^@export/d' ../../wall/display.blood > "$(WALL)/display.blood"
	{ printf '%s\n' 'namespace wall' 'pub extern service Hw {' '    pub fn now() -> u32 = "fd_hw_now";' '    pub fn delay(ms: u32) = "fd_hw_delay";'; cat $(APP)/panel.ffi; echo '}'; } > "$(WALL)/ffi.blood"

compare panel-workspace: OUT = $(PANEL)
compare: panel-workspace
	cp probe.blood "$(WALL)"
	cd "$(OUT)" && "$(TOOLS)/blood" check wall/ && "$(TOOLS)/blood" lint wall/ && "$(TOOLS)/blood" build --emit staticlib wall --emit-header flight_panel.h -o host.a
	c++ -std=c++11 -Wall -Werror -O1 -fsanitize=address,undefined -fno-sanitize-recover=all \
		-I"$(OUT)" -I$(SRC) main/probe.cpp $(SRC)/film.cpp ../../../test/sha256.cpp "$(OUT)/host.a" -o "$(OUT)/compare"
	"$(OUT)/compare"

export IDF_PATH := $(TOOLS)/esp-idf
export IDF_TOOLS_PATH := $(TOOLS)
export IDF_PYTHON_ENV_PATH := $(TOOLS)/venv
export ESP_ROM_ELF_DIR := $(TOOLS)
export IDF_SKIP_CHECK_SUBMODULES := 1
export IDF_COMPONENT_MANAGER := 0
export PATH := $(TOOLS)/venv/bin:$(TOOLS)/qemu/bin:$(TOOLS)/xtensa-esp-elf/bin:$(PATH)

qemu: compare
	"$(TOOLS)/venv/bin/python" ../../cross.py "$(PANEL)"
	cd ../.. && "$(TOOLS)/venv/bin/python" qemu.py panel 'Blood panel OK 15 flips, 1717 brightness settings'
