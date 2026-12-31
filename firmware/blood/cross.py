from pathlib import Path
import os
import re
import shutil
import subprocess
import sys

tools = Path(os.environ["BLOOD_S3"]) / ".tools"
clang = tools / "esp-clang/bin/clang"
prefix = str(tools / "xtensa-esp-elf/bin/xtensa-esp-elf-")
root = Path(sys.argv[1]).resolve()
ir = root / "ir"
if ir.exists():
    shutil.rmtree(ir)
env = dict(os.environ, BLOOD_STD_STORE="0", BLOOD_CC=str(clang))
subprocess.run([tools / "blood-app", "build", "--target", "esp32s3", "--emit", "staticlib",
                "--emit-ir", "wall", "-o", ir], cwd=root, env=env, check=True)
objects = []
for path in sorted([*ir.glob("*-shard_*.ll"), *ir.glob("*-const_shard_*.ll"), *ir.glob("*-library_metadata.ll")]):
    obj = path.with_suffix(".o")
    subprocess.run([clang, "--target=xtensa-esp-unknown-elf", "-mcpu=esp32s3", "-Os",
                    "-ffreestanding", "-fno-pic", "-ffunction-sections", "-fdata-sections",
                    "-Werror", "-c", path, "-o", obj], check=True)
    objects.append(obj)
archive = root / "wall.a"
archive.unlink(missing_ok=True)
subprocess.run([prefix + "ar", "rcs", archive, *objects], check=True)
symbols = subprocess.check_output([prefix + "nm", "-g", archive], text=True)
defined = set(re.findall(r"^[0-9a-f]+ \w (.+)$", symbols, re.M))
external = set(re.findall(r"^ +U (.+)$", symbols, re.M)) - defined
(root / "undefined.txt").write_text("\n".join(sorted(external)) + "\n")
allowed = r"fd_hw_\w+|mem(?:cpy|move|set|cmp)|__(?:u?div|u?mod|mul|ashl|lshr|ashr)di3|__blood_trap_(?:assertion_failed|integer_overflow|bounds_check|division_by_zero)"
unknown = sorted(name for name in external if not re.fullmatch(allowed, name))
if not objects or unknown:
    raise SystemExit(f"Unexpected Xtensa dependencies: {unknown[:12]}")
