from pathlib import Path
from elftools.elf.elffile import ELFFile
import json
import os
import re
import shlex
import struct
import subprocess


def fonts(src):
    table = bytearray(48)
    for i, name in enumerate(["small", "light", "semi", "clock"]):
        first, count = map(int, re.search(r"Font " + name.upper() + r" = \{(\d+), (\d+),", src).groups())
        metrics = re.search(name + r"_glyphs\[\] = \{(.*?)\};", src)[1]
        rows = re.search(name + r"_rows\[\] = \{(.*?)\};", src)[1]
        pixels = [int(n, 0) for n in rows.split(",")]
        offset = len(table)
        for item in re.findall(r"\{(.*?)\}", metrics):
            fields = list(map(int, item.split(",")))
            assert fields[-1] + fields[1] <= len(pixels)
            table.extend(struct.pack("<BBbbBxH", *fields))
        assert len(table) - offset == count * 8
        struct.pack_into("<BBxxII", table, 12 * i, first, count, offset, len(table))
        table.extend(struct.pack(f"<{len(pixels)}I", *pixels))
    return bytes(table)


def extract(out, name, source, section):
    commands = json.loads((out / "build/compile_commands.json").read_text())
    entry = next(r for r in commands if r["file"].endswith("/qrcodegen.c"))
    args = shlex.split(entry["command"])
    obj = out / (name + ".probe")
    src = out / (name + ".c")
    src.write_text("#include <stdint.h>\n#include <stddef.h>\n" + source)
    subprocess.run([*args[:args.index("-o")], "-c", src, "-o", obj], check=True, cwd=entry["directory"])
    with obj.open("rb") as stream:
        file = ELFFile(stream)
        assert file.elfclass == 32 and file.little_endian and file["e_machine"] == "EM_XTENSA"
        data = file.get_section_by_name(section).data()
        relocations = file.get_section_by_name(".rela" + section)
        if relocations:
            syms = file.get_section(relocations["sh_link"])
            for r in relocations.iter_relocations():
                symbol = syms.get_symbol(r["r_info_sym"]).name
                if (name, r["r_offset"], r["r_addend"], symbol) != ("radio_defaults", 0, 0, "g_wifi_osi_funcs"):
                    raise ValueError(f"Unmapped SDK initializer relocation {name}: {symbol}")
    return data


def constants(out, paths):
    values = {}
    for path in paths:
        headers, keys, expressions = [], [], []
        for line in path.read_text().splitlines():
            if not line.strip():
                continue
            if line.startswith("#"):
                headers.append(line)
            else:
                label, expr = map(str.strip, line.split("=", 1))
                assert re.fullmatch("[A-Za-z_][A-Za-z_0-9]*", label)
                keys.append(label)
                expressions.append("(uint32_t)(" + expr + ")")
        code = "\n".join(headers) + '\n__attribute__((section(".values"),used)) const uint32_t values[] = {\n'
        data = extract(out, path.stem, code + ",\n".join(expressions) + "\n};\n", ".values")
        for key, value in zip(keys, struct.unpack(f"<{len(keys)}I", data)):
            if values.setdefault(key, value) != value:
                raise ValueError("Conflicting definition " + key)
    assert values["TICKS_PER_SECOND"] == 1000 and values["WDT_SECONDS"] == 40
    assert values["SDK_POWER_ON"] == 1 and values["QR_BYTES"] == 107 and values["TIMER_ARGS"] <= 64
    header = (out.parent.parent / "app/flight_app.h").read_text()
    for name in ("Wall", "Button", "Portal"):
        values[name.upper() + "_BYTES"] = int(re.search(r"sizeof\(wall_" + name + r"\) == (\d+)", header)[1])
    return values


def assets(out, values):
    source = Path("../../wall/src")
    roots = re.search(rb'R"PEM\((.*?)\)PEM"', (source / "roots.h").read_bytes(), re.S)[1] + b"\0"
    page = (source / "page.html").read_bytes()
    version = Path("VERSION").read_bytes().strip() + b"\0"
    server = os.environ.get("WALL_SERVER", "").encode() + b"\0"
    assert len(version) <= 24 and len(server) <= 80
    defaults = {}
    for name, header, typename, macro in [
        ("radio_defaults", "esp_wifi.h", "wifi_init_config_t", "WIFI_INIT_CONFIG_DEFAULT"),
        ("http_defaults", "esp_http_server.h", "httpd_config_t", "HTTPD_DEFAULT_CONFIG"),
    ]:
        code = f'#include <{header}>\n#define g_wifi_default_wpa_crypto_funcs {{0}}\n'
        code += f'__attribute__((section(".initdata"),used)) const {typename} config = {macro}();\n'
        defaults[name] = extract(out, name, code, ".initdata")
    assert len(defaults["radio_defaults"]) == values["RADIO_BYTES"]
    values.update(PAGE_BYTES=len(page), ROOTS_BYTES=len(roots), VERSION_BYTES=len(version), DEFAULT_BYTES=len(server))
    return dict(defaults, button_name=b"button\0", roots=roots, page=page + b"\0", faces=fonts((source / "fonts.h").read_text()),
                version_label=b"Version " + version, server_name=server)
