import json
from pathlib import Path
import subprocess

Import("env")

root = Path(env.subst("$PROJECT_DIR")).parent / "rust"
target = "xtensa-esp32s3-none-elf"
full = env.subst("$PIOENV") == "rust-full"
out = root / "target" / "full" if full else root / "target"
options = ["--features", "full", "-Zbuild-std=core,alloc"] if full else ["-Zbuild-std=core"]
build = subprocess.run(
    ["cargo", "build", "--locked", "--release", "--message-format=json-render-diagnostics", *options,
     "--target", target, "--target-dir", str(out)],
    cwd=root,
    check=True, stdout=subprocess.PIPE, text=True,
)
if full:
    records = (json.loads(line) for line in build.stdout.splitlines())
    [directory] = [Path(msg["out_dir"]) for msg in records
                   if msg["reason"] == "build-script-executed" and "wall-picture" in msg["package_id"]]
    env.Replace(PROJECT_SRC_DIR=str(directory / "abi"))
    symbols = ["qrcodegen_encodeText", "_Z5setupv", "_Z4loopv",
               "_Z27getArduinoLoopTaskStackSizev", "verifyRollbackLater"]
    env.Append(LINKFLAGS=["-Wl,--undefined=" + name for name in symbols])
archive = env.File(str(out / target / "release" / "libwall_picture.a"))
env.Append(LIBS=[archive])
env.Depends("$BUILD_DIR/${PROGNAME}.elf", archive)
