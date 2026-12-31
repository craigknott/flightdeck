from pathlib import Path
import subprocess

Import("env")

firmware = Path(env.subst("$PROJECT_DIR")).parent
out = firmware / ".work" / "blood"
subprocess.run(["make", "library"], cwd=firmware / "blood", check=True)
archive = env.File(str(out / "wall.a"))
env.Append(CPPPATH=[str(out / "include")], LIBS=[archive])
env.Depends("$BUILD_DIR/${PROGNAME}.elf", archive)
