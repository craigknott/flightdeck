from pathlib import Path
import os
import subprocess
import sys
import time


def emulate(image, log, marker, timeout=60, *, extra=()):
    command = [
        "qemu-system-xtensa", *extra, "-M", "esp32s3", "-m", "32M", "-display", "none",
        "-serial", f"file:{log}", "-monitor", "none", "-nic", "none", "-no-reboot",
        "-drive", f"file={image},if=mtd,format=raw,cache=writethrough",
        "-global", "driver=timer.esp32s3.timg,property=wdt_disable,value=true",
    ]
    log.write_bytes(b"")
    with subprocess.Popen(command) as process:
        try:
            deadline = time.monotonic() + timeout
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


if __name__ == "__main__":
    name, expected = sys.argv[1:]
    folder = Path(os.environ["BLOOD_S3"]) / "build" / ("flight-" + name)
    subprocess.run(["cmake", "-S", "tests/" + name, "-B", folder, "-G", "Ninja",
                    "-DIDF_TARGET=esp32s3", f"-DSDKCONFIG={folder}/sdkconfig",
                    f"-DPYTHON={sys.executable}"], check=True)
    subprocess.run(["cmake", "--build", folder, "--parallel", "6"], check=True)
    subprocess.run([sys.executable, "-m", "esptool", "--chip", "esp32s3", "merge_bin",
                    "-o", "qemu.bin", "--fill-flash-size", "2MB", "@flash_args"], cwd=folder, check=True)
    log = Path("../.work/blood") / name / "uart.log"
    result = emulate(folder / "qemu.bin", log, "Returned from app_main()", 120)
    if expected not in result.splitlines():
        raise SystemExit(f"Missing {expected} in {log}")
    print(f"QEMU {name} passed: {expected}")
