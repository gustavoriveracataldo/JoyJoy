fn main() {
    println!("cargo:rerun-if-changed=src/linux/encoder.c");
    let engine = std::env::var_os("CARGO_FEATURE_ENGINE").is_some();
    if !engine || std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux") {
        return;
    }
    let mut build = cc::Build::new();
    build.file("src/linux/encoder.c").warnings_into_errors(true);
    for lib in ["libavcodec", "libavutil", "libswscale"] {
        let found = pkg_config::probe_library(lib).expect("falta ffmpeg (paquete -devel)");
        for path in found.include_paths {
            build.include(path);
        }
    }
    build.compile("jjencoder");
}
