from hashlib import sha256
from pathlib import Path
import os
import re
import subprocess
import sys
import tempfile
import time

from elftools.elf.elffile import ELFFile

out = Path("../.work/blood").resolve()
build = Path("../wall/.pio/build").resolve()
idf = Path(os.environ["BLOOD_S3"]) / "build/flight"
callers = {
    "begin": "Feed::take",
    "picture": "Feed::take",
    "frame": "Film::read",
    "solid": "Dress::solid",
    "compose": "Dress::row",
    "rgb888": "panelShow",
}


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def refusals():
    tools = Path(os.environ["BLOOD_S3"]) / ".tools"
    env = dict(os.environ, BLOOD_STD_STORE="0", BLOOD_CC=str(tools / "esp-clang/bin/clang"))
    with tempfile.TemporaryDirectory(dir=idf) as tmp:
        root = Path(tmp)
        (root / "package.blood").write_bytes(Path("wall/package.blood").read_bytes())
        for signature, reason in [
            ("(x: [u16]) -> u32 { 1 }", "or byte slices"),
            ("(x: [u8]) -> u32 { if x[0] == 0 { 1 } else { 0 } }", "trap-free"),
            ("(x: u32) -> u32 { x + 1 }", "trap-free"),
            ("(a: u32, b: u32, c: u32, d: u32) -> u32 { d }", "at most three"),
        ]:
            (root / "probe.blood").write_text(
                'namespace wall\n@export("fd_blood_probe")\npub fn probe' + signature + '\n')
            result = subprocess.run([tools / "blood-flight", "build", "--target", "esp32s3",
                                     "--emit", "staticlib", "--emit-ir", "wall", "-o", "ir"],
                                    cwd=root, env=env, text=True, capture_output=True)
            require(result.returncode and reason in result.stderr,
                    f"Expected {reason} rejection for {signature}, got {result.stderr}")


def check(path, wall=False):
    with path.open("rb") as stream:
        elf = ELFFile(stream)
        require(elf.elfclass == 32 and elf.little_endian and elf["e_machine"] == "EM_XTENSA",
                f"{path} is not a little-endian Xtensa ELF32")
    code = subprocess.check_output(["xtensa-esp-elf-objdump", "-C", "-d", path], text=True)
    for name, caller in callers.items():
        symbol = f"fd_blood_{name}"
        body = code.partition(f"<{symbol}>:\n")[2].split("\n\n")[0]
        require(re.search(r"\bentry\s+a1,", body) and re.search(r"\bretw\b", body),
                f"Missing windowed {symbol} in {path}")
        if path.suffix == ".elf":
            source = code
            if wall:
                label = re.search(rf"^[0-9a-f]+ <{re.escape(caller)}\([^\n]*>:$", code, re.M)
                require(label, f"Missing caller {caller} in {path}")
                source = code[label.end():].split("\n\n", 1)[0]
            call = re.search(rf"\bcall8\s+[0-9a-f]+ <{symbol}>", source)
            require(call, f"Missing call to {symbol} in {caller if wall else 'bench'} in {path}")
            print(path.parent.name, caller if wall else "bench", call[0])
        if name == "picture":
            require(not re.search(r"\bmov(?:\.n)?\s+a7, a1\b", body),
                    "Frame pointer overwrites the sixth argument")


def emulate(image, name, marker):
    log = out / name
    command = [
        "qemu-system-xtensa", "-M", "esp32s3", "-m", "32M", "-display", "none",
        "-serial", f"file:{log}", "-monitor", "none", "-nic", "none", "-no-reboot",
        "-drive", f"file={image},if=mtd,format=raw",
        "-global", "driver=timer.esp32s3.timg,property=wdt_disable,value=true",
    ]
    log.write_bytes(b"")
    with subprocess.Popen(command) as process:
        try:
            deadline = time.monotonic() + 30
            while process.poll() is None and time.monotonic() < deadline:
                text = log.read_text(errors="replace")
                if marker in text:
                    return text
                if "abort()" in text or "Guru Meditation" in text:
                    break
                time.sleep(0.1)
            raise SystemExit(f"ESP32-S3 did not reach {marker}, see {log}")
        finally:
            process.terminate()


refusals()
check(out / "wall.o")
check(idf / "flight.elf")
expected = (out / "host.txt").read_text().strip()
result = emulate(idf / "qemu.bin", "uart.log", "Returned from app_main()")
require(expected.startswith("Blood OK ") and expected in result.splitlines(), "QEMU differs from host")
print("ESP32-S3 QEMU and host:", expected)

if "--wall" in sys.argv:
    for variant in ("blood", "blood-shared"):
        folder = build / variant
        elf = folder / "firmware.elf"
        check(elf, wall=True)
        image = (folder / "firmware.bin").read_bytes()
        require(image[176:208] == sha256(elf.read_bytes()).digest(), f"{variant} ELF mismatch")
        require(image[-32:] == sha256(image[:-32]).digest(), f"{variant} image checksum mismatch")
    flash = idf / "wall.bin"
    subprocess.run([sys.executable, "-m", "esptool", "--chip", "esp32s3", "merge_bin",
                    "-o", flash, "--fill-flash-size", "8MB", "0", "bootloader.bin",
                    "0x8000", "partitions.bin", "0x10000", "firmware.bin"],
                   cwd=build / "blood-shared", check=True)
    boot = emulate(flash, "boot.log", "why NOT_FOUND")
    require("the panel didn't start" not in boot, "Panel initialization failed during boot")
    print("Wall boot reached the reset history read after the startup screen in offline QEMU")
