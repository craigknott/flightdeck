from pathlib import Path
import subprocess

Import("env")

firmware = Path(env.subst("$PROJECT_DIR")).parent
root = firmware / "blood"
out = firmware / ".work/blood/app"
subprocess.run(["make", "app-library"], cwd=root, check=True)
archive = env.File(str(out / "wall.a"))
env.Replace(PROJECT_SRC_DIR=str(root / "bindings"))
env.Append(CPPPATH=[str(out), str(firmware / "wall/src")], LIBS=[archive])
env.Depends("$BUILD_DIR/${PROGNAME}.elf", archive)
