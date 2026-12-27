use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    #[cfg(target_os = "linux")]
    {
        println!("cargo:rustc-link-lib=mpv");
        println!("cargo:rustc-link-lib=dl");
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let shaders_dir = manifest_dir.join("../../assets/shaders");
    println!("cargo:rerun-if-changed={}", shaders_dir.display());

    let mut files: Vec<String> = fs::read_dir(&shaders_dir)
        .expect("assets/shaders directory must exist")
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if (name.ends_with(".glsl") || name.ends_with(".hook")) && entry.path().is_file() {
                Some(name)
            } else {
                None
            }
        })
        .collect();
    files.sort();

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let mut code = String::from("pub const EMBEDDED_BUILTIN_SHADERS: &[(&str, &[u8])] = &[\n");
    for name in &files {
        let abs = fs::canonicalize(shaders_dir.join(name)).expect("canonicalize shader");
        let abs_str = abs.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
        code.push_str(&format!("    (\"{name}\", include_bytes!(\"{abs_str}\")),\n"));
    }
    code.push_str("];\n");
    fs::write(out_dir.join("builtin_shaders_embedded.rs"), code)
        .expect("write builtin_shaders_embedded.rs");
}
