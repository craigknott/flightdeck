from pathlib import Path
import subprocess

Import("env")

root = Path(env.subst("$PROJECT_DIR")).parent / "rust"
target = "xtensa-esp32s3-none-elf"
out = root / "target"
subprocess.run(
    ["cargo", "build", "--locked", "--release", "-Zbuild-std=core",
     "--target", target, "--target-dir", str(out)],
    cwd=root,
    check=True,
)
archive = env.File(str(out / target / "release" / "libwall_picture.a"))
env.Append(LIBS=[archive])
env.Depends("$BUILD_DIR/${PROGNAME}.elf", archive)
