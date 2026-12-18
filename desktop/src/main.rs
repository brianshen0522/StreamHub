//! StreamHub for the desktop.
//!
//! The web client, in a window of its own. There is no second interface to
//! keep in step with the first: the window opens the StreamHub server and the
//! page it serves is the app. What this shell adds is what a browser tab
//! cannot be — a window with no browser around it and no system title bar, a
//! place in the Dock, downloads that land in Downloads, and a way to replace
//! itself when a newer shell is published.
//!
//! The page knows it is in here from the user agent (`StreamHubDesktop/…`),
//! and draws its own title bar accordingly; see `frontend/src/desktop.js`.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod update;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tauri::webview::DownloadEvent;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// The one server this build talks to.
pub const SERVER: &str = match option_env!("STREAMHUB_DESKTOP_URL") {
    Some(url) => url,
    None => "https://streamhub.gugulu.tw",
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// For a server whose pages predate this app and so do not know to draw a
/// title bar: without one the window could not be moved at all. A page that
/// does know marks itself `sh-desktop` before this runs, and is left alone.
const OLD_SERVER_FALLBACK: &str = r#"
window.addEventListener("DOMContentLoaded", () => {
  if (location.protocol === "tauri:" || document.documentElement.classList.contains("sh-desktop")) return;
  const strip = document.createElement("div");
  strip.setAttribute("data-tauri-drag-region", "");
  strip.style.cssText = "position:fixed;top:0;left:0;right:0;height:26px;z-index:2147483647";
  document.body.appendChild(strip);
  const style = document.createElement("style");
  style.textContent = ".usr-side,.adm-side{padding-top:46px!important}";
  document.head.appendChild(style);
});
"#;

/// Safari's own agent with the shell's name on the end. The front of it has
/// to stay Safari's: the page picks its playback path from the engine it is
/// in, and this is that engine.
fn user_agent() -> String {
    let platform = if cfg!(target_os = "macos") { "Mac" } else if cfg!(windows) { "Windows" } else { "Linux" };
    format!(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 \
         (KHTML, like Gecko) Version/18.0 Safari/605.1.15 StreamHubDesktop/{VERSION} ({platform})"
    )
}

/// Whether the window itself may go to `url`.
///
/// It may show the bundled launch page and the StreamHub server, and nothing
/// else. A link that leads anywhere else is somebody else's page, and it opens
/// in the browser — it must never be shown in a window whose page is allowed
/// to ask the shell for things.
fn stays_in_window(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "about" | "blob" | "data" => true,
        "http" | "https" => {
            // The launch page is served from a local host name on some platforms.
            if url.host_str() == Some("tauri.localhost") {
                return true;
            }
            tauri::Url::parse(SERVER).map(|server| server.origin() == url.origin()).unwrap_or(false)
        }
        _ => false,
    }
}

fn open_in_browser(url: &tauri::Url) {
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("/usr/bin/open").arg(url.as_str()).spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url.as_str()]).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = std::process::Command::new("xdg-open").arg(url.as_str()).spawn();
}

/// A name in `dir` that nothing has yet: `Film.mp4`, then `Film 2.mp4`.
fn free_name(dir: &std::path::Path, wanted: &std::ffi::OsStr) -> PathBuf {
    let wanted = std::path::Path::new(wanted);
    let stem = wanted.file_stem().and_then(|s| s.to_str()).unwrap_or("StreamHub download");
    let ext = wanted.extension().and_then(|s| s.to_str());
    let mut n = 1u32;
    loop {
        let name = match (n, ext) {
            (1, Some(ext)) => format!("{stem}.{ext}"),
            (1, None) => stem.to_string(),
            (_, Some(ext)) => format!("{stem} {n}.{ext}"),
            (_, None) => format!("{stem} {n}"),
        };
        let candidate = dir.join(name);
        if !candidate.exists() {
            return candidate;
        }
        n += 1;
    }
}

fn reveal(path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("/usr/bin/open").arg("-R").arg(path).spawn();
    #[cfg(not(target_os = "macos"))]
    let _ = path;
}

fn main() {
    let updater = Arc::new(update::Updater::new(SERVER));

    tauri::Builder::default()
        .manage(updater.clone())
        .invoke_handler(tauri::generate_handler![update::update_state, update::install_update])
        .setup(move |app| {
            // The web view does not say where a finished download went, so the
            // path chosen for it is kept here until it finishes.
            let saving: Arc<Mutex<Option<PathBuf>>> = Arc::new(Mutex::new(None));
            let downloads = app.path().download_dir().ok();

            let handoff = format!(
                "window.__STREAMHUB_DESKTOP__ = Object.freeze({{ server: {}, version: {} }});\n{}",
                serde_json::to_string(SERVER)?,
                serde_json::to_string(VERSION)?,
                OLD_SERVER_FALLBACK,
            );

            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("StreamHub")
                .inner_size(1320.0, 840.0)
                .min_inner_size(940.0, 600.0)
                .center()
                .user_agent(&user_agent())
                .initialization_script(handoff)
                .on_navigation(|url| {
                    if stays_in_window(url) {
                        true
                    } else {
                        open_in_browser(url);
                        false
                    }
                })
                .on_download(move |_webview, event| {
                    match event {
                        DownloadEvent::Requested { destination, .. } => {
                            let Some(dir) = downloads.as_deref() else { return false };
                            let wanted = destination.file_name().map(|n| n.to_os_string()).unwrap_or_default();
                            let path = free_name(dir, &wanted);
                            *destination = path.clone();
                            *saving.lock().unwrap() = Some(path);
                        }
                        DownloadEvent::Finished { success, .. } => {
                            if let (true, Some(path)) = (success, saving.lock().unwrap().take()) {
                                reveal(&path);
                            }
                        }
                        _ => {}
                    }
                    true
                });

            // No title bar: the page runs to the top edge and draws its own,
            // with the three window buttons set into its corner.
            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(16.0, 22.0));

            builder.build()?;

            let cache = app.path().app_cache_dir()?;
            update::watch(app.handle().clone(), updater.clone(), cache);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("StreamHub failed to start");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_server_and_the_launch_page_stay_in_the_window() {
        let ok = |s: &str| stays_in_window(&tauri::Url::parse(s).unwrap());
        assert!(ok("tauri://localhost/index.html"));
        assert!(ok(&format!("{SERVER}/favorites")));
        assert!(ok("blob:https://streamhub.gugulu.tw/1234"));
        assert!(!ok("https://example.com/"));
        // The same name on another scheme or port is another origin.
        assert!(!ok("https://streamhub.gugulu.tw.example.com/"));
        assert!(!ok("file:///etc/passwd"));
    }

    #[test]
    fn a_download_never_overwrites() {
        let dir = std::env::temp_dir().join(format!("sh-desktop-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = free_name(&dir, std::ffi::OsStr::new("Film.mp4"));
        assert_eq!(first.file_name().unwrap(), "Film.mp4");
        std::fs::write(&first, b"x").unwrap();
        let second = free_name(&dir, std::ffi::OsStr::new("Film.mp4"));
        assert_eq!(second.file_name().unwrap(), "Film 2.mp4");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
