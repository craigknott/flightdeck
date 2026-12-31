LOOP_OUT := $(OUT)/loop
LOOP_SRC := tests/loop/main
LOOP_QR := ../wall/lib/qrcodegen
LOOP_FLAGS := -O1 -Wall -Werror -fsanitize=address,undefined -fno-sanitize-recover=all

.PHONY: loop-host loop
loop-host:
	test -s "$(APP)/host.a" && test -s "$(APP)/flight_app.h"
	mkdir -p "$(LOOP_OUT)"
	"$(TOOLS)/venv/bin/python" $(LOOP_SRC)/vectors.py "$(LOOP_OUT)/vectors.h"
	cc $(LOOP_FLAGS) -c $(LOOP_QR)/qrcodegen.c -o "$(LOOP_OUT)/qr.o"
	c++ -std=c++11 $(LOOP_FLAGS) -I"$(APP)" -I"$(LOOP_OUT)" -I$(LOOP_QR) -I../wall/src \
		$(LOOP_SRC)/main.cpp bindings/{render,crypto}.cpp ../test/sha256.cpp "$(LOOP_OUT)/qr.o" \
		"$(APP)/host.a" -o "$(LOOP_OUT)/loop-host"
	"$(LOOP_OUT)/loop-host"

loop: loop-host
	test -s "$(APP)/wall.a"
	"$(TOOLS)/venv/bin/python" qemu.py loop "Blood loop OK"
