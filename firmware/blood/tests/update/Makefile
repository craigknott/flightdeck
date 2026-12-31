SHELL := /bin/bash
ifndef BLOOD_S3
$(error Set BLOOD_S3 to the private blood-esp32s3 checkout)
endif
TOOLS := $(BLOOD_S3)/.tools
OUT := $(abspath ../../../.work/blood/update)
DEVICE := ../../../test/device
WALL := ../../../wall/src
FLAGS := -std=gnu++11 -Wall -Werror -O1 -fsanitize=address,undefined -fno-sanitize-recover=all -I$(DEVICE) -I$(WALL) -iquote "$(OUT)"
ifeq ($(shell uname -s),Darwin)
STRIP := -Wl,-dead_strip
else
FLAGS += -ffunction-sections -fdata-sections
STRIP := -Wl,--gc-sections
endif
export HOME := $(TOOLS)/home
export TMPDIR := $(TOOLS)/tmp
export BLOOD_OFFLINE := 1
unexport BLOOD_CACHE_DIR XDG_CACHE_HOME BLOOD_STD_STORE

.PHONY: compare host
compare: host
	c++ $(FLAGS) -Dmain=device_main -c $(DEVICE)/bench.cpp -o "$(OUT)/bench.o"
	c++ $(FLAGS) -DSERVER_ADDRESS='"fallback"' $(STRIP) device.cpp main/compare.cpp \
		$(DEVICE)/{flashfile,board,cellar}.cpp ../../../test/sha256.cpp $(WALL)/words.cpp \
		../../bindings/{update,crypto}.cpp "$(OUT)/bench.o" "$(OUT)/host.a" -o "$(OUT)/update-test"
	cd "$(OUT)" && ./update-test policies >host.txt && cat host.txt && ./update-test device

host:
	mkdir -p "$(OUT)"/{std,wall}
	cp ../../workspace.blood "$(OUT)/"
	cp ../../std/*.blood "$(OUT)/std/"
	cp ../../app/{bytes,store,ota,sign}.blood probe.blood "$(OUT)/wall/"
	printf '%s\n' 'Package { name: "wall", ffi: Ffi { symbols: ["fd_test_*", "fd_hw_*"] } }' >"$(OUT)/wall/package.blood"
	{ echo 'namespace wall'; echo 'pub extern service Hw {'; cat ../../app/{board,update,crypto,net}.ffi test.ffi; echo '}'; } >"$(OUT)/wall/hw.blood"
	cd "$(OUT)" && "$(TOOLS)/blood" check wall/ && "$(TOOLS)/blood" lint wall/
	cd "$(OUT)" && "$(TOOLS)/blood" build --emit staticlib wall --emit-header flight_update.h -o host.a
