from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import re
import shutil
import subprocess


def lower(source, addresses):
    declarations = set()

    def replace(match):
        ret, symbol, args = match.groups()
        op = symbol.removeprefix("xtensa_")
        params = ", ".join(f"{t} %a{i}" for i, t in enumerate(args.split(", "))) if args else ""
        address = "%p = inttoptr i32 %a0 to ptr\n"
        if op in ("ptr", "buf", "portal_ptr", "portal_buf"):
            body = "%v = ptrtoint ptr %a0 to i32\nret i32 %v"
        elif op in ("get8", "get16", "get32", "load_reg"):
            n = {"get8": 8, "get16": 16}.get(op, 32)
            how = "volatile " if op == "load_reg" else ""
            align = 4 if how else 1
            body = address + f"%v = load {how}i{n}, ptr %p, align {align}\n"
            body += "%r = zext i16 %v to i32\nret i32 %r" if n == 16 else f"ret i{n} %v"
        elif op in ("set8", "set16", "set32", "store_reg"):
            n = {"set8": 8, "set16": 16}.get(op, 32)
            how = "volatile " if op == "store_reg" else ""
            align = 4 if how else 1
            body = address + ("%r = trunc i32 %a1 to i16\n" if n == 16 else "")
            value = "%r" if n == 16 else "%a1"
            body += f"store {how}i{n} {value}, ptr %p, align {align}\nret void"
        elif op in ("atomic_exchange", "atomic_or"):
            operation = "xchg" if op == "atomic_exchange" else "or"
            body = address + f"%v = atomicrmw {operation} ptr %p, i32 %a1 seq_cst, align 4\nret i32 %v"
        elif op == "copy":
            declarations.add("declare void @llvm.memcpy.p0.p0.i32(ptr, ptr, i32, i1 immarg)")
            body = address + "%src = inttoptr i32 %a1 to ptr\n"
            body += "call void @llvm.memcpy.p0.p0.i32(ptr %p, ptr %src, i32 %a2, i1 false)\nret void"
        elif op == "zero":
            declarations.add("declare void @llvm.memset.p0.i32(ptr, i8, i32, i1 immarg)")
            body = address + "call void @llvm.memset.p0.i32(ptr %p, i8 0, i32 %a1, i1 false)\nret void"
        else:
            target = addresses[op]
            declarations.add(f"@{target} = external global i8")
            body = f"ret i32 ptrtoint (ptr @{target} to i32)"
        return f"define internal {ret} @{symbol}({params}) alwaysinline nounwind {{\n{body}\n}}"

    pattern = r"^declare (.+?) @(xtensa_\w+)\(([^)]*)\) nounwind$"
    result = re.sub(pattern, replace, source, flags=re.M)
    for line in sorted(declarations):
        symbol = re.search(r"@([\w.]+)", line)[1]
        if not re.search(r"^(?:define |declare |@).*?@" + re.escape(symbol) + r"\(", source, re.M):
            result += "\n" + line + "\n"
    return result


def compile_wall(out, memory, addresses):
    tools = Path(os.environ["TOOLS"])
    clang = tools / "esp-clang/bin/clang"
    ir = out / "ir"
    if ir.exists():
        shutil.rmtree(ir)
    env = dict(os.environ, BLOOD_STD_STORE="0", BLOOD_CC=str(clang))
    subprocess.run([out.parent / "blood-idf", "build", "--target", "esp32s3", "--emit", "staticlib",
                    "--emit-ir", "wall", "-o", ir], cwd=out, env=env, check=True)
    modules = sorted([*ir.glob("*-shard_*.ll"), *ir.glob("*-const_shard_*.ll"), *ir.glob("*-library_metadata.ll")])
    data = "\n".join(modules[0].read_text().splitlines()[:3]) + "\n"
    for name, value in sorted(memory.items()):
        symbol = addresses[name]
        if isinstance(value, int):
            assert value > 0
            data += f"@{symbol} = global [{value} x i8] zeroinitializer, align 16\n"
        else:
            kind = "global" if name == "radio_defaults" else "constant"
            content = "".join(f"\\{x:02x}" for x in value)
            data += f'@{symbol} = {kind} [{len(value)} x i8] c"{content}", align 16\n'
    (ir / "data.ll").write_text(data)
    modules.append(ir / "data.ll")

    def compile_one(path):
        obj = path.with_suffix(".o")
        path.write_text(lower(path.read_text(), addresses))
        subprocess.run([clang, "--target=xtensa-esp-unknown-elf", "-mcpu=esp32s3", "-Os", "-ffreestanding",
                        "-fno-pic", "-ffunction-sections", "-fdata-sections", "-Werror", "-c", path, "-o", obj], check=True)
        return obj

    with ThreadPoolExecutor(max_workers=5) as pool:
        objects = list(pool.map(compile_one, modules))
    archive = out / "wall.a"
    archive.unlink(missing_ok=True)
    subprocess.run(["xtensa-esp-elf-ar", "rcs", archive, *objects], check=True)
