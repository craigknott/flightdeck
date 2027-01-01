from pathlib import Path
import subprocess
import sys

from loader import OTA_NEW, OTA_PENDING_VERIFY, OTA_VALID, build_flash, check_otadata, ota_entry, require, verify_all

sys.path.insert(0, str(Path("..").resolve()))
from qemu import emulate


def boot_release(out):
    stock = Path("../../wall/.pio/build/wall")
    build = out / "device/build"
    flash = out / "stock-loader.bin"
    partitions = (stock / "partitions.bin").read_bytes()
    require(partitions == (build / "partition_table/partition-table.bin").read_bytes(), "Partition table changed")
    build_flash(flash, (stock / "bootloader.bin").read_bytes(), partitions, (stock / "firmware.bin").read_bytes(),
                (build / "flightwall.bin").read_bytes(), ota_entry(1, OTA_VALID), ota_entry(2, OTA_NEW), 0)
    text = emulate(flash, out / "device.uart", "phy_init: phy_version", 45, extra=("-accel", "tcg,thread=single"))
    require("the panel didn't start" not in text and "Guru Meditation" not in text, "Release startup failed")
    require(Path("VERSION").read_text().strip() in text, "Stock bootloader selected the wrong image")
    check_otadata(flash, [(1, OTA_VALID), (2, OTA_PENDING_VERIFY)], "release")
    print("Stock bootloader started the direct image on trial and reached PHY calibration")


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
