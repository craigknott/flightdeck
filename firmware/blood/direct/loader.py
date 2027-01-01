from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
import zlib

FLASH_SIZE = 8 * 1024 * 1024
BOOTLOADER_OFFSET = 0x0
PARTITIONS_OFFSET = 0x8000
OTADATA_OFFSET = 0xE000
OTADATA_SECTOR = 0x1000
OTA0_OFFSET = 0x10000
OTA1_OFFSET = 0x340000
OTA_SLOT_SIZE = 0x330000
SPIFFS_OFFSET = 0x670000
SPIFFS_SIZE = 0x180000

OTA_NEW = 0
OTA_PENDING_VERIFY = 1
OTA_VALID = 2
OTA_INVALID = 3
OTA_ABORTED = 4

MODE_ROLLBACK_INVALID = 1
MODE_ROLLBACK_ABORT = 2
MODE_ACCEPT = 3
MODE_UPGRADE_STOCK = 4

MAGIC = b"FDLDR001"
PAYLOAD_OFFSET = 0x1000


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def ota_crc(seq):
    return zlib.crc32(struct.pack("<I", seq), 0xFFFFFFFF) & 0xFFFFFFFF


def ota_entry(seq, state):
    return struct.pack("<I20sII", seq, b"\xff" * 20, state, ota_crc(seq))


def parse_partitions(data):
    found = {}
    for off in range(0, len(data), 32):
        magic, ptype, subtype, offset, size, label, flags = struct.unpack("<2sBBII16sI", data[off:off + 32])
        if magic != b"\xaa\x50":
            break
        name = label.split(b"\x00", 1)[0].decode("ascii")
        found[name] = (ptype, subtype, offset, size, flags)
    return found


def app_idf_version(image):
    require(len(image) >= 288 and image[0] == 0xE9, "Invalid ESP32-S3 image header")
    magic = struct.unpack_from("<I", image, 32)[0]
    require(magic == 0xABCD5432, f"Missing esp_app_desc_t magic: {magic:#x}")
    return image[32 + 112:32 + 144].split(b"\x00", 1)[0].decode("ascii", errors="replace")


def read_otadata(flash_path):
    raw = flash_path.read_bytes()
    entries = []
    for slot in (0, 1):
        off = OTADATA_OFFSET + slot * OTADATA_SECTOR
        seq, _, state, crc = struct.unpack_from("<I20sII", raw, off)
        entries.append((seq, state, crc, crc == ota_crc(seq)))
    return entries


def check_otadata(flash_path, expected, label):
    entries = read_otadata(flash_path)
    for slot, (exp_seq, exp_state) in enumerate(expected):
        seq, state, crc, crc_ok = entries[slot]
        require(
            seq == exp_seq and state == exp_state and crc_ok,
            f"{label}: otadata[{slot}] expected seq={exp_seq} state={exp_state}, got seq={seq} state={state} crc={crc:#x} valid={crc_ok}",
        )


def build_flash(path, bootloader, partitions, ota0, ota1, otadata0, otadata1, mode, payload=b""):
    image = bytearray(b"\xff" * FLASH_SIZE)
    image[BOOTLOADER_OFFSET:BOOTLOADER_OFFSET + len(bootloader)] = bootloader
    image[PARTITIONS_OFFSET:PARTITIONS_OFFSET + len(partitions)] = partitions
    if ota0 is not None:
        image[OTA0_OFFSET:OTA0_OFFSET + len(ota0)] = ota0
    if ota1 is not None:
        image[OTA1_OFFSET:OTA1_OFFSET + len(ota1)] = ota1
    image[OTADATA_OFFSET:OTADATA_OFFSET + 32] = otadata0
    image[OTADATA_OFFSET + OTADATA_SECTOR:OTADATA_OFFSET + OTADATA_SECTOR + 32] = otadata1
    header = MAGIC + struct.pack("<III", mode, len(payload), PAYLOAD_OFFSET if payload else 0)
    image[SPIFFS_OFFSET:SPIFFS_OFFSET + len(header)] = header
    if payload:
        require(PAYLOAD_OFFSET + len(payload) <= SPIFFS_SIZE, "Payload exceeds spiffs partition")
        image[SPIFFS_OFFSET + PAYLOAD_OFFSET:SPIFFS_OFFSET + PAYLOAD_OFFSET + len(payload)] = payload
    path.write_bytes(image)


def qemu_cmd(flash_path, log_path):
    return [
        "qemu-system-xtensa", "-accel", "tcg,thread=single", "-M", "esp32s3", "-m", "32M", "-display", "none",
        "-serial", f"file:{log_path}", "-monitor", "none", "-nic", "none", "-no-reboot",
        "-drive", f"file={flash_path},if=mtd,format=raw,cache=writethrough",
        "-global", "driver=timer.esp32s3.timg,property=wdt_disable,value=true",
    ]


def run_until_exit(flash_path, log_path, required_markers, timeout=60):
    log_path.write_bytes(b"")
    with subprocess.Popen(qemu_cmd(flash_path, log_path), stderr=subprocess.DEVNULL) as proc:
        try:
            deadline = time.monotonic() + timeout
            while proc.poll() is None and time.monotonic() < deadline:
                text = log_path.read_text(errors="replace")
                if "LOADER_FAIL" in text or "abort()" in text or "Guru Meditation" in text:
                    proc.terminate()
                    proc.wait(timeout=5)
                    raise SystemExit(f"Blood boot failed:\n{text}")
                time.sleep(0.05)
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)
                raise SystemExit(f"QEMU did not exit cleanly within {timeout}s:\n{log_path.read_text(errors='replace')}")
            rc = proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)
    text = log_path.read_text(errors="replace")
    require(rc == 0, f"QEMU exited with {rc}:\n{text}")
    require("LOADER_FAIL" not in text and "abort()" not in text and "Guru Meditation" not in text, f"Crash in UART:\n{text}")
    for marker in required_markers:
        require(marker in text, f"Missing {marker!r} in UART:\n{text}")
    return text


def run_stock_boot(flash_path, log_path, timeout=30):
    log_path.write_bytes(b"")
    with subprocess.Popen(qemu_cmd(flash_path, log_path), stderr=subprocess.DEVNULL) as proc:
        try:
            deadline = time.monotonic() + timeout
            seen_worn = None
            while proc.poll() is None and time.monotonic() < deadline:
                text = log_path.read_text(errors="replace")
                if "why NOT_FOUND" in text:
                    time.sleep(0.1)
                    break
                if "worn NOT_FOUND" in text:
                    if seen_worn is None:
                        seen_worn = time.monotonic()
                    elif time.monotonic() - seen_worn >= 0.5:
                        break
                if "LOADER_" in text or "abort()" in text or "Guru Meditation" in text:
                    break
                time.sleep(0.05)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)
    text = log_path.read_text(errors="replace")
    require(
        "Preferences.cpp" in text and "ssid NOT_FOUND" in text and "worn NOT_FOUND" in text,
        f"Stock wall did not boot:\n{text}",
    )
    require("the panel didn't start" not in text, f"Stock panel init failed:\n{text}")
    require("abort()" not in text and "Guru Meditation" not in text, f"Stock crash:\n{text}")
    require("LOADER_" not in text and "ESP-IDF:          v5.5.2" not in text, f"Blood booted instead of stock:\n{text}")
    return text


def check_nvs(root, bootloader, partitions, stock_fw, blood_fw):
    require(parse_partitions(partitions)["nvs"] == (1, 2, 0x9000, 0x5000, 0), "NVS partition changed")
    flash = root / "nvs.bin"
    log = root / "nvs.log"
    for version, name in [(0xfd, "future version"), (0xfe, "no free page")]:
        nvs = bytearray(b"\xff" * 0x5000)
        for i in range(5):
            header = struct.pack("<IB", i, version) + b"\xff" * 19
            page = struct.pack("<I", 0xfffffffc) + header + struct.pack("<I", zlib.crc32(header, 0xffffffff))
            nvs[i * 4096:i * 4096 + 32] = page
        for trial in (False, True):
            build_flash(flash, bootloader, partitions, stock_fw, blood_fw,
                        ota_entry(1, OTA_VALID), ota_entry(2, OTA_NEW if trial else OTA_VALID), MODE_ACCEPT)
            with flash.open("r+b") as f:
                f.seek(0x9000)
                f.write(nvs)
            if trial:
                run_until_exit(flash, log, ["Storage unavailable during trial"])
                check_otadata(flash, [(1, OTA_VALID), (2, OTA_INVALID)], "NVS rollback")
                require(flash.read_bytes()[0x9000:0xe000] == nvs, "Trial erased NVS")
            else:
                run_until_exit(flash, log, ["Storage recovered", "LOADER_VALID_REBOOT_OK"])
                check_otadata(flash, [(1, OTA_VALID), (2, OTA_VALID)], "NVS recovery")
                require(flash.read_bytes()[0x9000:0xe000] != nvs, "Unrecovered NVS")
        print(f"cross-loader OK: {name} recovered on settled power-on, preserved on trial rollback")


def verify_all(test_out):
    stock_dir = Path("../../wall/.pio/build/wall").resolve()
    bootloader = (stock_dir / "bootloader.bin").read_bytes()
    partitions = (stock_dir / "partitions.bin").read_bytes()
    stock_fw = (stock_dir / "firmware.bin").read_bytes()
    blood_fw = (Path(test_out) / "build/flightwall.bin").read_bytes()

    parts = parse_partitions(partitions)
    require(parts.get("otadata") == (1, 0, OTADATA_OFFSET, 0x2000, 0), f"Unexpected otadata partition: {parts.get('otadata')}")
    require(parts.get("app0") == (0, 0x10, OTA0_OFFSET, OTA_SLOT_SIZE, 0), f"Unexpected app0 partition: {parts.get('app0')}")
    require(parts.get("app1") == (0, 0x11, OTA1_OFFSET, OTA_SLOT_SIZE, 0), f"Unexpected app1 partition: {parts.get('app1')}")
    require(parts.get("spiffs") == (1, 0x82, SPIFFS_OFFSET, SPIFFS_SIZE, 0), f"Unexpected spiffs partition: {parts.get('spiffs')}")

    require(len(stock_fw) <= OTA_SLOT_SIZE and PAYLOAD_OFFSET + len(stock_fw) <= SPIFFS_SIZE, "Stock image size out of range")
    require(len(blood_fw) <= OTA_SLOT_SIZE, "Blood image size out of range")
    stock_idf = app_idf_version(stock_fw)
    blood_idf = app_idf_version(blood_fw)
    require(stock_idf.startswith("v4.4.7"), f"Expected stock ESP-IDF v4.4.7, got {stock_idf}")
    require(blood_idf.startswith("v5.5.2"), f"Expected Blood ESP-IDF v5.5.2, got {blood_idf}")

    with tempfile.TemporaryDirectory(prefix="blood-loader-") as tmp:
        root = Path(tmp)
        check_nvs(root, bootloader, partitions, stock_fw, blood_fw)

        flash = root / "rollback-invalid.bin"
        log = root / "rollback-invalid.log"
        build_flash(flash, bootloader, partitions, stock_fw, blood_fw,
                    ota_entry(1, OTA_VALID), ota_entry(2, OTA_NEW), MODE_ROLLBACK_INVALID)
        run_until_exit(flash, log, ["ESP-IDF:          v5.5.2", "LOADER_PENDING_OK", "LOADER_ROLLBACK_INVALID"])
        check_otadata(flash, [(1, OTA_VALID), (2, OTA_INVALID)], "rollback-invalid boot 1")
        run_stock_boot(flash, log)
        check_otadata(flash, [(1, OTA_VALID), (2, OTA_INVALID)], "rollback-invalid boot 2")
        print("cross-loader OK: NEW -> PENDING_VERIFY -> invalid rollback -> stock ota_0")

        flash = root / "rollback-abort.bin"
        log = root / "rollback-abort.log"
        build_flash(flash, bootloader, partitions, stock_fw, blood_fw,
                    ota_entry(1, OTA_VALID), ota_entry(2, OTA_NEW), MODE_ROLLBACK_ABORT)
        run_until_exit(flash, log, ["ESP-IDF:          v5.5.2", "LOADER_PENDING_OK", "LOADER_ABORT_RESTART"])
        check_otadata(flash, [(1, OTA_VALID), (2, OTA_PENDING_VERIFY)], "rollback-abort boot 1")
        run_stock_boot(flash, log)
        check_otadata(flash, [(1, OTA_VALID), (2, OTA_ABORTED)], "rollback-abort boot 2")
        print("cross-loader OK: NEW -> PENDING_VERIFY -> unconfirmed abort -> stock ota_0")

        flash = root / "accept.bin"
        log = root / "accept.log"
        build_flash(flash, bootloader, partitions, stock_fw, blood_fw,
                    ota_entry(1, OTA_VALID), ota_entry(2, OTA_NEW), MODE_ACCEPT)
        run_until_exit(flash, log, ["ESP-IDF:          v5.5.2", "LOADER_PENDING_OK", "LOADER_ACCEPT_OK"])
        check_otadata(flash, [(1, OTA_VALID), (2, OTA_VALID)], "accept boot 1")
        run_until_exit(flash, log, ["ESP-IDF:          v5.5.2", "LOADER_VALID_REBOOT_OK"])
        check_otadata(flash, [(1, OTA_VALID), (2, OTA_VALID)], "accept boot 2")
        print("cross-loader OK: NEW -> PENDING_VERIFY -> accept VALID -> reboot stays on Blood ota_1")

        flash = root / "upgrade-stock.bin"
        log = root / "upgrade-stock.log"
        build_flash(flash, bootloader, partitions, None, blood_fw,
                    ota_entry(1, OTA_VALID), ota_entry(2, OTA_NEW), MODE_UPGRADE_STOCK, payload=stock_fw)
        run_until_exit(flash, log, ["ESP-IDF:          v5.5.2", "LOADER_PENDING_OK", "LOADER_BAD_REJECT_OK", "LOADER_UPGRADE_OK"], timeout=120)
        check_otadata(flash, [(3, OTA_NEW), (2, OTA_VALID)], "upgrade-stock boot 1")
        written_ota0 = flash.read_bytes()[OTA0_OFFSET:OTA0_OFFSET + len(stock_fw)]
        require(written_ota0 == stock_fw, "ota_0 bytes after upgrade do not match stock firmware.bin")
        run_stock_boot(flash, log)
        check_otadata(flash, [(3, OTA_PENDING_VERIFY), (2, OTA_VALID)], "upgrade-stock boot 2")
        print("cross-loader OK: Blood ota_1 esp_ota_begin/write/end/set_boot -> stock ota_0")


if __name__ == "__main__":
    require(len(sys.argv) == 2, "Usage: python loader.py <test-out-dir>")
    verify_all(sys.argv[1])
