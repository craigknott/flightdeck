APP_COMPILER := $(TOOLS)/blood-app
ABI := $(OUT)/abi
APP := $(OUT)/app

$(APP_COMPILER): application.patch slices.patch $(TOOLS)/blood-s3
	set -e; dir=$$(mktemp -d "$(TOOLS)/app.XXXXXX"); trap 'rm -rf "$$dir"' EXIT; \
	cp -R "$(TOOLS)/src/." "$$dir"; cd "$$dir"; git apply "$(CURDIR)/slices.patch"; \
	git apply "$(CURDIR)/application.patch"; "$(TOOLS)/blood" build --dev blood.drive.main -o "$@"

.PHONY: abi
abi: setup $(APP_COMPILER)
	mkdir -p "$(ABI)/wall" "$(ABI)/std"
	cp workspace.blood "$(ABI)"
	cp std/*.blood "$(ABI)/std/"
	cp tests/abi/abi.blood wall/package.blood "$(ABI)/wall/"
	sed -i.bak 's/"fd_blood_\*"/"fd_blood_*","fd_hw_*"/' "$(ABI)/wall/package.blood"
	cd "$(ABI)" && "$(TOOLS)/blood" build --emit staticlib wall --emit-header flight_abi.h -o host.a
	c++ -std=c++11 -Wall -Werror -I"$(ABI)" tests/abi/main/abi.cpp "$(ABI)/host.a" -o "$(ABI)/test"
	"$(ABI)/test"
	"$(TOOLS)/venv/bin/python" cross.py "$(ABI)"
	"$(TOOLS)/venv/bin/python" qemu.py abi 'Blood ABI OK 512 calls'

.PHONY: feed
feed: setup $(APP_COMPILER)
	$(MAKE) -C tests/feed compare
	"$(TOOLS)/venv/bin/python" cross.py "$(OUT)/feed"
	"$(TOOLS)/venv/bin/python" qemu.py feed "$$(cat "$(OUT)/feed/host.txt")"

.PHONY: graphics
graphics: setup $(APP_COMPILER)
	$(MAKE) -C tests/render qemu
	$(MAKE) -C tests/panel host qemu

.PHONY: services
services: setup $(APP_COMPILER)
	$(MAKE) -C tests/net qemu
	$(MAKE) -C tests/portal qemu
	$(MAKE) -C tests/update compare
	"$(TOOLS)/venv/bin/python" cross.py "$(OUT)/update"
	"$(TOOLS)/venv/bin/python" qemu.py update "$$(cat "$(OUT)/update/host.txt")"

.PHONY: app-host scripted app-library
app-host scripted: setup
	set -e; target="$(OUT)/$(if $(filter scripted,$@),scripted,app)"; \
	rm -rf "$$target/wall"; mkdir -p "$$target"/{wall,std}; \
	cp workspace.blood "$$target"; cp std/*.blood "$$target/std/"; cp app/*.blood "$$target/wall/"; \
	if test "$@" = scripted; then rm "$$target/wall/ota.blood"; cp tests/scripted/*.blood "$$target/wall/"; fi; \
	for name in display picture; do sed '/^@export/d' "wall/$$name.blood" > "$$target/wall/$$name.blood"; done; \
	echo 'Package { name: "wall", ffi: Ffi { symbols: ["fd_hw_*", "fd_blood_*"] } }' > "$$target/wall/package.blood"; \
	{ echo 'namespace wall'; echo 'pub extern service Hw {'; cat app/*.ffi; echo '}'; } > "$$target/wall/hw.blood"; \
	cd "$$target"; "$(TOOLS)/blood" check wall/; "$(TOOLS)/blood" lint wall/; \
	"$(TOOLS)/blood" build --emit staticlib wall --emit-header flight_app.h -o host.a

app-library: app-host $(APP_COMPILER)
	"$(TOOLS)/venv/bin/python" cross.py "$(APP)"

.PHONY: audit
audit:
	"$(TOOLS)/venv/bin/python" audit.py

include tests/loop/target.mk
