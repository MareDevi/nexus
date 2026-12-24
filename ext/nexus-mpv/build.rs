fn main() {
    #[cfg(target_os = "linux")]
    {
        println!("cargo:rustc-link-lib=mpv");
        println!("cargo:rustc-link-lib=dl");
    }
}
