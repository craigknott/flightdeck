from hashlib import sha256
from pathlib import Path
import re
import subprocess
import sys

from elftools.elf.elffile import ELFFile
from qemu import emulate

out = Path("../.work/blood/app").resolve()
build = Path("../wall/.pio/build").resolve()
roots = {
    "fd_blood_setup": ("setup()", "setup", "fd_hw_radio", "fd_hw_dma_start", "inspect_boot"),
    "fd_blood_loop": ("loop()", "run", "live", "run_setup", "open_feed", "feed_take",
                      "apply_word", "sign_target", "derive_session", "net_find", "net_open",
                      "fd_hw_tls_begin", "fd_hw_tls_connect", "fd_hw_wifi_begin", "keep_server",
                      "set_key", "take_picture", "show_page", "draw_glyph", "play", "run_veil",
                      "panel_show", "fd_hw_dma_flip", "carry_film", "shelf_end", "read_offer",
                      "update_mind", "fd_hw_ota_accept", "fd_hw_ota_rollback", "fd_hw_ota_write"),
    "fd_blood_button": ("sample()", "button_step"),
    "fd_blood_portal_request": ("(anonymous namespace)::respond(", "portal_request", "form_value"),
}


def require(condition, error):
    if not condition:
        raise SystemExit(error)


def short(name):
    return name.partition("blood$wall_wall.")[2].partition("$")[0] or name


def reachable(edges, start):
    seen = set()
    pending = [start]
    while pending:
        node = pending.pop()
        if node not in seen:
            seen.add(node)
            pending.extend(edges.get(node, []))
    return seen


def sources():
    bodies = {}
    edges = {}
    for path in sorted((out / "wall").glob("*.blood")):
        if path.name in ("hw.blood", "package.blood"):
            continue
        text = path.read_text()
        for match in re.finditer(r"^(?:pub|priv) fn (\w+)\(.*?(?=^(?:@|pub |priv )|\Z)", text, re.M | re.S):
            name, body = match[1], match[0]
            bodies[name] = sum(bool(line.strip()) for line in body.splitlines())
            edges[name] = set(re.findall(r"\b(\w+)\(", body.split(")", 1)[1]))
    active = set().union(*(reachable(edges, spec[1]) for spec in roots.values())) & bodies.keys()
    print("Source call graph:", len(active), "functions,", sum(bodies[key] for key in active),
          "nonblank lines in reachable Blood definitions, excluding declarations, records and assets")
    print("Excluded functions:", sorted(set(bodies) - active))
    return active


def hardware():
    reference = Path("../wall/src/panel.cpp").read_text()
    adapter = Path("bindings/panel.cpp").read_text()
    for pattern in (r"i2s_pins \w+ = (\{[^}]+\})", r"cfg\.(double_buff = [^;]+)",
                    r"cfg\.(i2sspeed = [^;]+)", r"cfg\.(min_refresh_rate = [^;]+)",
                    r"cfg\.(latch_blanking = [^;]+)", r"cfg\.(clkphase = [^;]+)"):
        expected = re.search(pattern, reference)
        found = re.search(pattern, adapter)
        require(expected and found and expected[1] == found[1], f"Panel mismatch for {pattern}")
    require("cfg(128, 64, 1, pins)" in adapter, "Unexpected panel dimensions")


def contributions(linked, variant):
    section = linked.partition("\n.flash.text ")[2].partition("\n.flash_rodata_dummy")[0]
    pattern = (rf"0x[0-9a-f]+\s+(0x[0-9a-f]+) (?:\.pio/build/{variant}/src/(\S+\.cpp\.o)"
               r"|.+?/app/wall\.a\(.*\))$")
    native = bindings = 0
    for line in section.splitlines():
        match = re.search(pattern, line)
        if match:
            if match[2]:
                bindings += int(match[1], 16)
            else:
                native += int(match[1], 16)
    require(native and bindings, "Missing application .flash.text contributions")
    print(variant, ".flash.text bytes from Blood archive", native, "and bindings", bindings,
          f"({100 * native / (native + bindings):.1f}% Blood by linked size)")


def check(folder, active):
    path = folder / "firmware.elf"
    image = (folder / "firmware.bin").read_bytes()
    require(image[176:208] == sha256(path.read_bytes()).digest(), f"{folder.name} ELF mismatch")
    require(image[-32:] == sha256(image[:-32]).digest(), f"{folder.name} checksum mismatch")
    with path.open("rb") as stream:
        elf = ELFFile(stream)
        require(elf.elfclass == 32 and elf.little_endian and elf["e_machine"] == "EM_XTENSA",
                f"{path} is not an ESP32-S3 ELF")
        symbols = {sym.name: sym["st_size"] for sym in elf.get_section_by_name(".symtab").iter_symbols()
                   if sym["st_info"]["type"] == "STT_FUNC" and sym["st_size"]}
    linked = (folder / "firmware.map").read_text()
    contributions(linked, folder.name)
    objects = set(re.findall(rf"\.pio/build/{folder.name}/src/([\w.-]+)\.cpp\.o\b", linked))
    require(objects == {"board", "crypto", "net", "panel", "portal", "render", "sha", "traps", "update"},
            f"Unexpected application objects in {folder.name}: {sorted(objects)}")
    code = subprocess.check_output(["xtensa-esp-elf-objdump", "-Cd", path], text=True)
    bodies = dict(part.split(">:\n", 1) for part in re.split(r"^[0-9a-f]+ <", code, flags=re.M)[1:])
    frames = {}
    edges = {}
    size = {}
    for name, body in bodies.items():
        if not name.startswith(("fd_blood_", "blood$wall_wall.")):
            continue
        key = short(name)
        frame = re.search(r"\bentry\s+a1, (0x[0-9a-f]+|\d+)", body)
        require(frame, f"Missing windowed entry in {key}")
        frames[key] = int(frame[1], 0)
        size[key] = symbols[name]
        targets = set(re.findall(r"\bcall8\s+[0-9a-f]+ <([^>]+)>", body))
        if "callx8" in body:
            targets.update(re.findall(r"\bl32r.*?\([0-9a-f]+ <((?:blood\$wall_wall\.|fd_hw_)\w+[^>]*)>\)", body))
        edges[key] = {short(target) for target in targets}

    def stack(node, path):
        require(node not in path, f"Recursive call to {node}")
        if node not in edges:
            return 0, [node]
        height, tail = max((stack(child, path + [node]) for child in edges[node]), default=(0, []))
        return frames[node] + height, [node] + tail

    included = set()
    for entry, (caller, *required) in roots.items():
        match = next((b for name, b in bodies.items() if name.startswith(caller)), "")
        require(re.search(rf"\bcall8\s+[0-9a-f]+ <{entry}>", match), f"Missing {caller} -> {entry}")
        require(re.search(r"\bretw\b", bodies[entry]), f"Missing windowed return in {entry}")
        require(re.search(rf"^{entry}\s+.*?/app/wall.a\(", linked, re.M), f"Foreign {entry}")
        seen = reachable(edges, entry)
        missing = set(required) - seen
        require(not missing, f"{entry} missing {sorted(missing)}")
        included.update(seen)
        height, chain = stack(entry, [])
        print(folder.name, caller, "call8", entry, "Blood frames", height, "->".join(chain))
    native = (included & size.keys()) - roots.keys()
    require(not (native - active), f"Unaccounted Blood functions: {sorted(native - active)}")
    print(folder.name, len(native), "linked Blood functions,", sum(size[name] for name in native),
          "function bytes excluding ABI wrappers, literals, assets and SDK")
    print(folder.name, "SHA-256", sha256(image).hexdigest())


if __name__ == "__main__":
    hardware()
    active = sources()
    for variant in ("blood-app", "blood-app-shared"):
        check(build / variant, active)
    flash = out / "boot.bin"
    subprocess.run([sys.executable, "-m", "esptool", "--chip", "esp32s3", "merge_bin",
                    "-o", flash, "--fill-flash-size", "8MB", "0", "bootloader.bin",
                    "0x8000", "partitions.bin", "0x10000", "firmware.bin"],
                   cwd=build / "blood-app-shared", check=True)
    boot = emulate(flash, out / "boot.log", "why NOT_FOUND")
    require("the panel didn't start" not in boot, "Panel initialization failed")
    print("Offline Arduino image reached the reset-history read following the startup screen")
