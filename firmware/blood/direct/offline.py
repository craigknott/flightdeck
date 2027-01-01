from pathlib import Path
import subprocess
import sys

from loader import OTA_ABORTED, OTADATA_OFFSET, OTADATA_SECTOR, run_stock_boot, OTA_NEW, OTA_PENDING_VERIFY, OTA_VALID, build_flash, check_otadata, ota_entry, require, verify_all

sys.path.insert(0, str(Path("..").resolve()))
from qemu import emulate


def check_starts(flash, expected):
    contents = flash.read_bytes()[0x9000:0xe000]
    seen = []
    for offset in range(0, len(contents), 4096):
        page = contents[offset:offset + 4096]
        if page[:4] not in (b"\xfe\xff\xff\xff", b"\xfc\xff\xff\xff"):
            continue
        states = int.from_bytes(page[32:64], "little")
        for i in range(126):
            entry = page[64 + i * 32:96 + i * 32]
            if ((states >> (2 * i)) & 3) == 2 and entry[1] == 1 and entry[8:24].split(b"\0")[0] == b"starts":
                seen.append(entry[24])
    require(seen == [expected], f"NVS boot counter {seen}, expected {expected}")


def boot_release(out):
    stock = Path("../../wall/.pio/build/wall")
    build = out / "device/build"
    flash = out / "stock-loader.bin"
    partitions = (stock / "partitions.bin").read_bytes()
    require(partitions == (build / "partition_table/partition-table.bin").read_bytes(), "Partition table changed")
    build_flash(flash, (stock / "bootloader.bin").read_bytes(), partitions, (stock / "firmware.bin").read_bytes(),
                (build / "flightwall.bin").read_bytes(), ota_entry(1, OTA_VALID), b"\xff" * 32, 0)
    run_stock_boot(flash, out / "before.uart")
    check_starts(flash, 1)
    with flash.open("r+b") as image:
        image.seek(OTADATA_OFFSET + OTADATA_SECTOR)
        image.write(ota_entry(2, OTA_NEW))
    text = emulate(flash, out / "device.uart", "phy_init: phy_version", 45, extra=("-accel", "tcg,thread=single"))
    require("the panel didn't start" not in text and "Guru Meditation" not in text, "Release startup failed")
    require(Path("VERSION").read_text().strip() in text, "Stock bootloader selected the wrong image")
    check_otadata(flash, [(1, OTA_VALID), (2, OTA_PENDING_VERIFY)], "release")
    check_starts(flash, 2)
    print("Stock bootloader started the direct image on trial and reached PHY calibration")
    run_stock_boot(flash, out / "after.uart")
    check_otadata(flash, [(1, OTA_VALID), (2, OTA_ABORTED)], "unconfirmed release")
    check_starts(flash, 0)
    print("Stock -> direct -> stock preserved NVS quick-start counter 1 -> 2 -> 0")


def exercise(out):
    build = out / "test/build"
    flash = out / "checks.bin"
    subprocess.run([sys.executable, "-m", "esptool", "--chip", "esp32s3", "merge_bin", "-o", flash,
                    "--fill-flash-size", "8MB", "@flash_args"], cwd=build, check=True)
    log = out / "checks.uart"
    text = emulate(flash, log, "Returned from app_main()", 90, extra=("-accel", "tcg,thread=single"))
    for marker in ("Storage, digest, flash, assets and input OK", "UDP OK", "HTTP OK", "TLS OK", "Station OK", "Direct SDK OK"):
        require(marker in text.splitlines(), f"Missing {marker}, see {log}")
        print(marker)


if __name__ == "__main__":
    folder = Path("../../.work/blood/direct").resolve()
    boot_release(folder)
    exercise(folder)
    verify_all(folder / "test")
