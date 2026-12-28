fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        let gradle = "gen/android/app/build.gradle.kts";
        println!("cargo:rerun-if-changed={gradle}");
        if std::fs::read_to_string(gradle)
            .is_ok_and(|text| text.contains("// Workspace Android updates"))
        {
            println!("cargo:rustc-env=WORKSPACE_ANDROID_UPDATER=1");
        } else if std::env::var("PROFILE").as_deref() == Ok("release") {
            panic!("After Android init, run python scripts/sync-android-updater.py from workspace before building");
        }
    }
    tauri_build::build();
    // Make Tauri's generated resource.lib available to the Windows test harness.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        let out = std::env::var("OUT_DIR").unwrap();
        println!("cargo:rustc-link-search=native={out}");
    }
}
