mod bindings;
use std::{env, fs, path::PathBuf};

fn main() {
    if env::var_os("CARGO_FEATURE_FULL").is_none() {
        return;
    }
    let dir = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    println!("cargo:rerun-if-changed=bindings.rs");
    println!("cargo:rerun-if-changed=FULL_VERSION");
    println!("cargo:rerun-if-changed=../wall/src/roots.h");
    println!("cargo:rerun-if-env-changed=WALL_SERVER");
    println!(
        "cargo:rustc-env=FD_SERVER={}",
        env::var("WALL_SERVER").unwrap_or_default()
    );
    let version = fs::read_to_string("FULL_VERSION").unwrap();
    println!("cargo:rustc-env=FD_VERSION={}", version.trim());
    let header = fs::read_to_string("../wall/src/roots.h").unwrap();
    let pem = header
        .split_once("R\"PEM(")
        .unwrap()
        .1
        .split_once(")PEM\"")
        .unwrap()
        .0;
    fs::write(dir.join("roots.pem"), format!("{pem}\0")).unwrap();
    let (rust, cpp) = bindings::generate(env::var_os("CARGO_FEATURE_BENCH").is_some());
    fs::write(dir.join("vendor.rs"), rust).unwrap();
    fs::create_dir_all(dir.join("abi")).unwrap();
    fs::write(dir.join("abi/vendor.cpp"), cpp).unwrap();
    let file = "../wall/src/fonts.h";
    println!("cargo:rerun-if-changed={file}");
    let fonts = fs::read_to_string(file).unwrap();
    let mut out = String::new();
    for name in ["small", "semi", "clock", "light"] {
        let values = |prefix: &str| {
            fonts
                .lines()
                .find(|s| s.starts_with(prefix))
                .unwrap()
                .split_once(" = ")
                .unwrap()
                .1
                .trim_end_matches(';')
                .trim_matches(&[' '][..])
        };
        let glyphs = values(&format!("static const Glyph {name}_glyphs[]"));
        let glyphs = glyphs[1..glyphs.len() - 1]
            .replace('{', "Glyph(")
            .replace('}', ")");
        let rows = values(&format!("static const uint32_t {name}_rows[]"))
            .replace('{', "[")
            .replace('}', "]");
        let ident = name.to_uppercase();
        let first = values(&format!("static const Font {ident} "))
            .trim_start_matches('{')
            .split(',')
            .next()
            .unwrap();
        out += &format!(
            "static {ident}:Font=Font{{first:{first}, glyphs:&[{glyphs}], rows:&{rows}}};\n"
        );
    }
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("fonts.rs"),
        out,
    )
    .unwrap();
}
