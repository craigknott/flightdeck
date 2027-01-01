from hashlib import sha256
from pathlib import Path
import json
import os
import re
import subprocess
import sys

from elftools.elf.elffile import ELFFile

sys.path.insert(0, str(Path("..").resolve()))
from audit import reachable, require, short


def graph(path, functions):
    asm = subprocess.check_output(["xtensa-esp-elf-objdump", "-d", path], text=True)
    edges, frames = {}, {}
    for part in re.split(r"^[0-9a-f]+ <", asm, flags=re.M)[1:]:
        name, body = part.split(">:\n", 1)
        if not name.startswith(("blood$wall_wall.", "fd_blood_")) and name not in ("app_main", "main_task"):
            continue
        key = short(name)
        frame = re.search(r"\bentry\s+a1, (0x[0-9a-f]+|\d+)", body)
        require(frame, f"Non-windowed {name}")
        frames[key] = int(frame[1], 0)
        direct = re.findall(r"\bcall8\s+[0-9a-f]+ <([^>]+)>", body)
        indirect = re.findall(r"\bl32r\s+(a\d+), .+?\([0-9a-f]+ <([^>]+)>\)", body)
        calls = set(re.findall(r"\bcallx8\s+(a\d+)", body))
        edges[key] = {short(t) for t in direct}
        edges[key].update(short(t) for reg, t in indirect
                          if reg in calls or t.startswith("fd_blood_") or (calls and t in functions))
    return edges, frames


def check_stacks(edges, frames):
    def height(root, target=None):
        cached = {}

        def visit(name, chain):
            require(name not in chain, f"Recursive Blood stack: {chain} -> {name}")
            if name == target:
                return 0
            if name not in frames:
                return None if target else 0
            if name not in cached:
                children = [visit(child, chain + [name]) for child in edges[name]]
                depth = max((n for n in children if n is not None), default=None if target else 0)
                cached[name] = frames[name] + depth if depth is not None else None
            return cached[name]

        return visit(root, [])

    limits = {"app_main": 8192, "fd_blood_sample": 1024, "fd_blood_radio_event": 1024}
    limits.update({"fd_blood_http_" + handler: 4096 for handler in ("join", "state", "scan", "page")})
    for root, limit in limits.items():
        size = height(root)
        require(size and size <= limit, f"{root} Blood frames {size} exceed budget {limit}")
        print(f"{root} cumulative Blood frames {size} bytes, budget {limit}")
    for function in ("esp_tls_conn_new_async", "esp_tls_conn_read", "esp_tls_conn_write"):
        tls = height("app_main", function)
        require(tls and tls <= 4608, f"Missing or oversized {function} caller stack: {tls}")
        print(f"Blood frames before {function} {tls} bytes, budget 4608")


def paths(out, table, linked):
    edges, frames = graph(out / "build/flightwall.elf", table)
    dispatched = {name for name in edges if name.startswith("fd_blood_http_")}
    dispatched.update(("fd_blood_sample", "fd_blood_radio_event"))
    check_stacks({caller: targets - dispatched for caller, targets in edges.items()}, frames)
    checks = {
        "main_task": "app_main",
        "app_main": "start_wall nvs_flash_init fd_blood_setup fd_blood_loop",
        "fd_blood_setup": "setup esp_timer_create fd_blood_sample esp_wifi_init fd_blood_radio_event "
                          "nvs_open esp_ota_get_state_partition gdma_connect gdma_start",
        "fd_blood_loop": "run live run_setup open_feed apply_word derive_session set_key take_picture "
                         "panel_show shelf_end read_offer update_mind esp_wifi_set_config esp_wifi_connect "
                         "esp_tls_conn_new_async lwip_connect mbedtls_sha256_finish esp_partition_write "
                         "esp_ota_begin esp_ota_end esp_ota_set_boot_partition esp_ota_mark_app_valid_cancel_rollback "
                         "esp_ota_mark_app_invalid_rollback_and_reboot httpd_start httpd_register_uri_handler",
        "fd_blood_sample": "fd_blood_button gpio_get_level",
        "fd_blood_radio_event": "esp_wifi_set_ps",
        "fd_blood_http_scan": "fd_blood_portal_request",
        "fd_blood_http_state": "fd_blood_portal_request",
        "fd_blood_http_join": "fd_blood_portal_request httpd_req_recv",
        "fd_blood_http_page": "httpd_resp_send",
        "fd_blood_portal_request": "form_value",
    }
    require(not ({"esp_wifi_connect", "esp_wifi_set_config"} & reachable(edges, "fd_blood_radio_event")),
            "Event callback must defer reconnect to the application task")
    used = set()
    for root, names in checks.items():
        seen = reachable(edges, root)
        missing = set(names.split()) - seen
        require(not missing, f"{root} missing linked paths {sorted(missing)}")
        if root != "main_task":
            used.update(seen)
    for name in set(checks) - {"main_task"} | {"fd_blood_button"}:
        require(re.search(rf"^{name}\s+.*?/wall\.a\(\d+-shard_\d+.o\)", linked, re.M), f"Foreign {name}")
        require(name in reachable(edges, "app_main"), f"Unreferenced export {name}")
    native = {k: n for k, n in table.items() if k.startswith("blood$wall_wall.") and short(k) in used}
    require(len(native) > 200, "Missing Blood application")
    print(f"{len(native)} reachable Blood functions, {sum(native.values())} bytes excluding ABI wrappers and assets")
    print(f"Largest individual Blood stack frame {max(frames.values())} bytes")


def check_records(out):
    values = json.loads((out / "layout.json").read_text())
    layouts = {"setup": "WALL_BYTES", "run": "WALL_BYTES", "button_step": "BUTTON_BYTES", "portal_request": "PORTAL_BYTES"}
    pattern = r"^define .*?@blood\$wall_wall\.(\w+)\$\w+\(ptr [^,\n]*?align (\d+) dereferenceable\((\d+)\) %arg_0"
    found = set()
    for path in (out / "ir").glob("*.ll"):
        for name, alignment, size in re.findall(pattern, path.read_text(), re.M):
            if name in layouts:
                require(int(size) == values[layouts[name]] and 16 % int(alignment) == 0, "Record ABI mismatch in " + name)
                found.add(name)
    require(found == set(layouts), f"Unverified record ABI: {set(layouts) - found}")


def check(out, test):
    check_records(out)
    build = out / "build"
    path = build / "flightwall.elf"
    image = (build / "flightwall.bin").read_bytes()
    linked = (build / "flightwall.map").read_text()
    config = (build / "sdkconfig").read_text()
    for setting in ("CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y", "CONFIG_LWIP_SO_RCVBUF=y",
                    "CONFIG_FREERTOS_HZ=1000", "CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ=240",
                    "CONFIG_ESP_TIMER_TASK_STACK_SIZE=4096", "CONFIG_ESP_SYSTEM_EVENT_TASK_STACK_SIZE=4096", "CONFIG_ESP_MAIN_TASK_STACK_SIZE=12288", "CONFIG_ESP_TASK_WDT_TIMEOUT_S=40",
                    "CONFIG_ESP_TASK_WDT_PANIC=y", "CONFIG_ESPTOOLPY_FLASHSIZE_8MB=y"):
        require(setting in config.splitlines(), "Missing " + setting)
    require("CONFIG_ESP_TLS_INSECURE=y" not in config, "Insecure TLS")
    require(image[:1] == b"\xe9" and image[2:4] == b"\x02\x3f" and image[12:14] == b"\x09\x00", "Unexpected image header")
    require(100001 <= len(image) <= 3342335, "Image outside the offer limits")
    version = Path("VERSION").read_bytes().strip()
    descriptor = b"offline-" + version if test else version
    require(image[32:36] == b"\x32\x54\xcd\xab" and image[48:80].split(b"\0")[0] == descriptor
            and image[80:112].split(b"\0")[0] == b"flightwall", "Bad application descriptor")
    require(image[176:208] == sha256(path.read_bytes()).digest(), "ELF mismatch")
    require(image[-32:] == sha256(image[:-32]).digest(), "Image checksum")
    require(b"Version " + Path("VERSION").read_bytes().strip() + b"\0" in image, "Version label")
    with path.open("rb") as f:
        elf = ELFFile(f)
        require(elf.elfclass == 32 and elf.little_endian and elf["e_machine"] == "EM_XTENSA", "Not Xtensa")
        syms = list(elf.get_section_by_name(".symtab").iter_symbols())
        table = {s.name: s["st_size"] for s in syms if s["st_info"]["type"] == "STT_FUNC" and s["st_size"]}
        require(not any(s.name.startswith(("fd_hw_", "xtensa_", "fd_picture")) for s in syms if s["st_info"]["type"] != "STT_FILE"), "Unlowered binding")
        static = sum(elf.get_section_by_name(n).data_size for n in (".dram0.data", ".dram0.bss", ".noinit"))
        start = next(s["st_value"] for s in syms if s.name == "_heap_start")
    require(not re.search(r"\bfd_hw_|/bindings/|/wall/src/|\.pio/build/", linked), "C++ wall linkage")
    ar = subprocess.check_output(["xtensa-esp-elf-ar", "t", build / "esp-idf/main/libmain.a"], text=True)
    require(ar.splitlines() == ["qrcodegen.c.obj"], "Foreign main component")
    commands = json.loads((build / "compile_commands.json").read_text())
    idf = Path(os.environ["IDF_PATH"]).resolve()
    for row in commands:
        src = Path(row["file"]).resolve()
        if src == build / "x509_crt_bundle.S" or src.is_relative_to(idf) or src == Path("../../wall/lib/qrcodegen/qrcodegen.c").resolve():
            continue
        require(src == build / "project_elf_src_esp32s3.c" and not src.read_text().strip(), f"Non-SDK source {src}")
    members = subprocess.check_output(["xtensa-esp-elf-ar", "t", out / "wall.a"], text=True).splitlines()
    require(members and all(re.fullmatch(r"\d+-(?:(?:const_)?shard_\d+|library_metadata)\.o|data\.o", m)
                            for m in members), "Unexpected archive members")
    if not test:
        require(not re.search(r"fd_blood_secure_server|wall_data_secure_|wall_wall\.(?:test_wall|loader_check|matrix_check|secure_check)\$", linked),
                "Offline code in device")
        data = Path("../../wall/src/roots.h").read_bytes()
        roots = re.search(rb'R"PEM\((.*?)\)PEM"', data, re.S)[1]
        require(roots + b"\0" in image, "Missing production certificate roots")
        require(json.loads((out / "layout.json").read_text())["DEFAULT_BYTES"] == 1, "Embedded trial server")
        paths(out, table, linked)
        require(Path("../../wall/src/page.html").read_bytes() + b"\0" in image, "Missing setup page")
        require(next(s["st_size"] for s in syms if s.name == "wallTransfer") == 2048, "Transfer buffer")
    print(f"Flash {len(image)} bytes, static RAM {static} bytes, heap start {start:#x}")
    print(f"SHA-256 {sha256(image).hexdigest()}")


if __name__ == "__main__":
    check(Path(sys.argv[1]).resolve(), sys.argv[2] == "test")
