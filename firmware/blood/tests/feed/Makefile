SHELL := /bin/bash
ifndef BLOOD_S3
$(error Set BLOOD_S3 to an absolute path to a private blood-esp32s3 checkout)
endif
TOOLS := $(BLOOD_S3)/.tools
OUT := $(abspath ../../../.work/blood/feed)
SRC := ../../../wall/src
QR := ../../../wall/lib/qrcodegen
export HOME := $(TOOLS)/home
export TMPDIR := $(TOOLS)/tmp
export BLOOD_OFFLINE := 1
unexport BLOOD_CACHE_DIR XDG_CACHE_HOME BLOOD_STD_STORE

.PHONY: host workspace compare
compare: host
	cc -c $(QR)/qrcodegen.c -o "$(OUT)/qr.o"
	c++ -std=c++11 -Wall -Werror -O1 -fsanitize=address,undefined -fno-sanitize-recover=all \
		-I"$(OUT)" -I$(SRC) -I$(QR) compare.cpp stock.cpp $(SRC)/{feed,card,film,canvas}.cpp \
		../../../test/sha256.cpp ../../bindings/crypto.cpp "$(OUT)/qr.o" "$(OUT)/host.a" -o "$(OUT)/compare"
	"$(OUT)/compare" >"$(OUT)/host.txt"
	cat "$(OUT)/host.txt"

host: workspace
	cd "$(OUT)" && "$(TOOLS)/blood" check wall/ && "$(TOOLS)/blood" lint wall/
	cd "$(OUT)" && "$(TOOLS)/blood" build --emit staticlib wall --emit-header flight_feed.h -o host.a

workspace:
	mkdir -p "$(OUT)"/{std,wall}
	cp ../../workspace.blood "$(OUT)/"
	cp ../../std/*.blood "$(OUT)/std/"
	cp ../../app/{bytes,sign,feed,card,canvas}.blood probe.blood "$(OUT)/wall/"
	sed '/^@export/d' ../../wall/picture.blood >"$(OUT)/wall/picture.blood"
	printf '%s\n' 'Package { name: "wall", ffi: Ffi { symbols: ["fd_test_*", "fd_hw_*"] } }' >"$(OUT)/wall/package.blood"
	{ echo 'namespace wall'; echo 'pub extern service Hw {'; cat ../../app/{render,crypto}.ffi; echo '}'; } >"$(OUT)/wall/hw.blood"
