ifndef BLOOD_S3
$(error Set BLOOD_S3 to the private blood-esp32s3 checkout)
endif
TOOLS := $(BLOOD_S3)/.tools
OUT := $(abspath ../../../.work/blood/portal)
APP := ../../app
WALL := ../../../wall/src
export HOME := $(TOOLS)/home
export TMPDIR := $(TOOLS)/tmp
export BLOOD_OFFLINE := 1
unexport BLOOD_CACHE_DIR XDG_CACHE_HOME BLOOD_STD_STORE

.PHONY: test
test:
	mkdir -p "$(OUT)/wall" "$(OUT)/include" "$(OUT)/std"
	cp ../../workspace.blood "$(OUT)/"
	cp ../../std/*.blood "$(OUT)/std/"
	echo 'Package { name: "wall", ffi: Ffi { symbols: ["fd_blood_*", "fd_test_*", "fd_hw_*"] } }' > "$(OUT)/wall/package.blood"
	cp $(APP)/net.blood $(APP)/bytes.blood $(APP)/portal.blood $(APP)/form.blood probe.blood "$(OUT)/wall/"
	{ echo 'namespace wall'; echo 'pub extern service Hw {'; cat $(APP)/net.ffi $(APP)/portal.ffi; \
		echo 'pub fn now() -> u32 = "fd_hw_now";'; echo 'pub fn delay(ms: u32) = "fd_hw_delay";'; \
		echo 'pub fn random() -> u32 = "fd_hw_random";'; echo 'pub fn watchdog() = "fd_hw_watchdog";'; echo '}'; } > "$(OUT)/wall/hw.blood"
	cd "$(OUT)" && "$(TOOLS)/blood" check wall/ && "$(TOOLS)/blood" lint wall/ && \
		"$(TOOLS)/blood" build --emit staticlib wall --emit-header include/flight_app.h -o host.a
	cp ../../../test/device/Arduino.h "$(OUT)/include/"
	$(CXX) -std=c++11 -Wall -Werror -O1 -fsanitize=address,undefined -fno-sanitize-recover=all \
		-DStream=Print -I"$(OUT)/include" -I../../../test/arduino -I$(WALL) \
		compare.cpp ../../bindings/portal.cpp $(WALL)/words.cpp "$(OUT)/host.a" -o "$(OUT)/compare-portal"
	"$(OUT)/compare-portal" > "$(OUT)/host.txt"
	cat "$(OUT)/host.txt"

.PHONY: qemu
qemu: test
	cd ../.. && "$(TOOLS)/venv/bin/python" cross.py "$(OUT)"
	cd ../.. && "$(TOOLS)/venv/bin/python" qemu.py portal "$$(cat "$(OUT)/host.txt")"
