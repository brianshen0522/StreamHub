fn main() {
    // Which server this build opens. One deployment, so it is fixed at build
    // time, as it is in every other client; plain http is for a server on the
    // build machine and nothing else.
    println!("cargo:rerun-if-env-changed=STREAMHUB_DESKTOP_URL");
    if let Ok(url) = std::env::var("STREAMHUB_DESKTOP_URL") {
        let local = url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:");
        assert!(
            url.starts_with("https://") || local,
            "STREAMHUB_DESKTOP_URL must be https, or http on this machine"
        );
        assert!(!url.ends_with('/'), "STREAMHUB_DESKTOP_URL must not end with a slash");
    }

    // Naming the app's commands is what lets a capability grant them: the
    // page that calls them is served by the StreamHub server, not bundled,
    // and a remote page may call only what it has been granted by name.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["update_state", "install_update"]),
        ),
    )
    .expect("tauri build step");
}
