from pathlib import Path
import json
import re
import shutil
import subprocess
import sys

from layout import assets, constants
from target import compile_wall


def service(paths, addresses):
    functions, aliases = {}, {}
    signatures = {}
    for path in paths:
        for line in path.read_text().splitlines():
            if not line.strip():
                continue
            name, signature, symbol = re.fullmatch(r'\s*pub fn (\w+)(.+?) = "(\w+)";\s*', line).groups()
            abi = re.sub(r"\w+: ", "", signature)
            if symbol in signatures:
                other, spec = signatures[symbol]
                if abi != spec:
                    raise ValueError(f"Conflicting ABI for {symbol}: {abi} vs {spec}")
                aliases[name] = other
                continue
            signatures[symbol] = (name, abi)
            if name in functions:
                raise ValueError("Duplicated SDK binding " + name)
            functions[name] = line.strip()
    for name in addresses:
        if name in functions:
            raise ValueError("Duplicate storage " + name)
        functions[name] = f'pub fn {name}() -> u32 = "xtensa_{name}";'
    return "\n".join(functions.values()), aliases


def check_bindings():
    application = Path("../app")
    expected, supplied = {}, {}
    calls = set()
    for path in sorted(application.glob("*.ffi")):
        for name, signature in re.findall(r'pub fn (\w+)(.+?) = "', path.read_text()):
            expected[name] = re.sub(r"\w+: ", "", signature)
    for path in sorted(application.glob("*.blood")):
        calls.update(re.findall(r"\bHw\.(\w+)\(", path.read_text()))
    for path in sorted(Path(".").glob("*.blood")):
        for name, signature in re.findall(r"pub fn hw_(\w+)(.+?) needs ", path.read_text()):
            supplied[name] = re.sub(r"\w+: ", "", signature)
    if not calls or calls != set(expected) or supplied != expected:
        raise ValueError(f"Direct operations disagree: {calls ^ set(expected)}, {supplied.items() ^ expected.items()}")
    print(f"{len(calls)} application operations called and matched by Blood definitions")


def assemble(out, test):
    check_bindings()
    paths = [Path("."), Path("checks")] if test else [Path(".")]

    def files(ext):
        return [file for path in paths for file in sorted(path.glob("*." + ext))]

    values = constants(out, files("layout"))
    memory = assets(out, values)
    if test:
        from certificates import certificates
        for name, value in certificates().items():
            memory[name] = value
            values[name.upper() + "_BYTES"] = len(value)
    addresses = {}
    for path in files("mem"):
        for line in path.read_text().splitlines():
            if not line.strip():
                continue
            name, item = line.split()
            assert name not in memory and name not in addresses
            if item.startswith("&"):
                addresses[name] = item[1:]
            else:
                memory[name] = int(item) if item.isdecimal() else values[item]
    for name in memory:
        addresses[name] = "wallTransfer" if name == "transfer" else "wall_data_" + name
    bindings, aliases = service(files("ffi"), addresses)
    sdk = "namespace wall\npub extern service Sdk {\n" + bindings + "\n}\n"
    sdk += "".join(f"pub const {k}: u32 = {v}u32\n" for k, v in sorted(values.items()))
    (out / "layout.json").write_text(json.dumps(values, indent=2, sort_keys=True))
    wall = out / "wall"
    if wall.exists():
        shutil.rmtree(wall)
    wall.mkdir()
    shutil.copy("../workspace.blood", out)
    shutil.copytree("../std", out / "std", dirs_exist_ok=True)
    (wall / "sdk.blood").write_text(sdk)
    symbols = set(re.findall(r'= "(\w+)";', sdk))
    for path in [*sorted(Path("../app").glob("*.blood")), *files("blood")]:
        if test and path.name == "entry.blood":
            continue
        code = path.read_text()
        if path.parent == Path("../app"):
            code = re.sub(r"\bHw\.(\w+)\(", r"hw_\1(", code.replace("needs { Hw }", "needs { Sdk }"))
        for alias, name in aliases.items():
            code = code.replace("Sdk." + alias + "(", "Sdk." + name + "(")
        symbols.update(re.findall(r'@export\("(\w+)"\)', code))
        dest = wall / path.name
        assert not dest.exists(), path
        dest.write_text(code)
    for name in ("picture", "display"):
        code = Path("../wall", name + ".blood").read_text()
        (wall / (name + ".blood")).write_text(re.sub(r"^@export.*\n", "", code, flags=re.M))
    package = 'Package { name: "wall", ffi: Ffi { symbols: ' + json.dumps(sorted(symbols)) + ' } }\n'
    (wall / "package.blood").write_text(package)
    subprocess.run([out.parent / "blood-idf", "check", "wall/"], cwd=out, check=True)
    subprocess.run([out.parent / "blood-idf", "lint", "wall/"], cwd=out, check=True)
    compile_wall(out, memory, addresses)


if __name__ == "__main__":
    assemble(Path(sys.argv[1]), sys.argv[2] == "test")
