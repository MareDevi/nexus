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
    let nsh_source_dir = manifest_dir.join("nsh-source-dir");
    let crate_dir = match fs::read_to_string(&nsh_source_dir) {
        Ok(dir) if !dir.trim().is_empty() => {
            println!("cargo:rerun-if-changed={}", nsh_source_dir.display());
            PathBuf::from(dir.trim())
        }
        _ => manifest_dir,
    };
    let shaders_dir = crate_dir.join("../../assets/shaders");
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
        let shader_path = shaders_dir.join(name);
        code.push_str(&format!(
            "    ({name:?}, include_bytes!({shader_path:?})),\n"
        ));
    }
    code.push_str("];\n");
    fs::write(out_dir.join("builtin_shaders_embedded.rs"), code)
        .expect("write builtin_shaders_embedded.rs");
}
