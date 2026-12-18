//! How the shell replaces itself.
//!
//! The page inside the window updates whenever the server does; this is for
//! the shell around it, which changes rarely but has no store to come from.
//!
//! The server only ever says "there is a newer build, and here is its
//! fingerprint". What makes a download trustworthy is not where it came from
//! but the signature on that fingerprint, checked against a key compiled into
//! this binary: a server that has been taken over, or anything sitting
//! between it and this machine, can withhold an update but cannot forge one.
//! The same arrangement the television uses, with a signature of our own
//! standing in for the one Android checks for it.
//!
//! Nothing is applied behind the viewer's back. A verified build waits,
//! unpacked, until the page's "restart to update" is pressed — an app that
//! relaunched itself in the middle of a film would be worse than a stale one.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};

/// The public half of the key releases are signed with. The private half is
/// on the release machine and nowhere else; see `stage-update.mjs`.
const PUBLIC_KEY_HEX: &str = include_str!("../update-key.pub");

/// The platform's name in the update address and inside the signed message.
const PLATFORM: &str = if cfg!(target_os = "macos") { "mac" } else if cfg!(windows) { "windows" } else { "linux" };

const MAX_MANIFEST_BYTES: u64 = 4096;
const MAX_BUNDLE_BYTES: u64 = 300 * 1024 * 1024;
const FIRST_CHECK: Duration = Duration::from_secs(20);
const BETWEEN_CHECKS: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Debug, Deserialize, PartialEq)]
pub struct Manifest {
    pub version: String,
    pub size: u64,
    pub sha256: String,
    /// Base64, over `signed_message`.
    pub signature: String,
}

enum State {
    Idle,
    Ready { version: String, bundle: PathBuf },
}

pub struct Updater {
    server: String,
    state: Mutex<State>,
}

impl Updater {
    pub fn new(server: &str) -> Self {
        Self { server: server.to_string(), state: Mutex::new(State::Idle) }
    }
}

/// `1.10.0` is newer than `1.9.3`: compared number by number, never as text.
pub fn parse_version(text: &str) -> Option<Vec<u64>> {
    let parts: Option<Vec<u64>> = text.split('.').map(|part| part.parse().ok()).collect();
    parts.filter(|parts| !parts.is_empty() && parts.len() <= 4)
}

pub fn is_newer(offered: &str, running: &str) -> bool {
    match (parse_version(offered), parse_version(running)) {
        (Some(offered), Some(running)) => offered > running,
        _ => false,
    }
}

/// Exactly what a release signature covers. The platform and the version are
/// in it so a genuine signature cannot be replayed to install another
/// platform's build or to walk an installation back to an older one.
pub fn signed_message(platform: &str, manifest: &Manifest) -> String {
    format!("streamhub-desktop:{platform}:{}:{}:{}", manifest.version, manifest.size, manifest.sha256)
}

pub fn verify(platform: &str, manifest: &Manifest, public_key_hex: &str) -> Result<(), String> {
    if manifest.sha256.len() != 64 || !manifest.sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err("malformed checksum".into());
    }
    if manifest.size == 0 || manifest.size > MAX_BUNDLE_BYTES {
        return Err("implausible size".into());
    }
    if parse_version(&manifest.version).is_none() {
        return Err("malformed version".into());
    }
    let key: [u8; 32] = hex::decode(public_key_hex.trim())
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or("bad public key")?;
    let key = VerifyingKey::from_bytes(&key).map_err(|_| "bad public key")?;
    let signature = base64::engine::general_purpose::STANDARD
        .decode(manifest.signature.trim())
        .map_err(|_| "malformed signature")?;
    let signature = Signature::from_slice(&signature).map_err(|_| "malformed signature")?;
    key.verify(signed_message(platform, manifest).as_bytes(), &signature)
        .map_err(|_| "signature does not match".to_string())
}

fn fetch_manifest(server: &str) -> Result<Option<Manifest>, String> {
    let url = format!("{server}/api/v1/updates/desktop/{PLATFORM}");
    let response = ureq::get(&url).timeout(Duration::from_secs(30)).call().map_err(|e| e.to_string())?;
    if response.status() == 204 {
        return Ok(None);
    }
    let mut body = String::new();
    response.into_reader().take(MAX_MANIFEST_BYTES).read_to_string(&mut body).map_err(|e| e.to_string())?;
    serde_json::from_str(&body).map(Some).map_err(|e| e.to_string())
}

/// Downloads the offered build, refusing a byte more than was signed for and
/// anything whose checksum is not the signed one.
fn download(server: &str, manifest: &Manifest, into: &Path) -> Result<(), String> {
    // From the configured server and from nowhere else: the manifest carries
    // no address, so nothing it says can point this at another download.
    let url = format!("{server}/api/v1/updates/desktop/{PLATFORM}/{}.zip", manifest.sha256);
    let response = ureq::get(&url).timeout(Duration::from_secs(30 * 60)).call().map_err(|e| e.to_string())?;
    let mut reader = response.into_reader().take(manifest.size + 1);
    let mut file = std::fs::File::create(into).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut total = 0u64;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        total += read as u64;
        if total > manifest.size {
            return Err("download is longer than the release".into());
        }
        hash.update(&buffer[..read]);
        std::io::Write::write_all(&mut file, &buffer[..read]).map_err(|e| e.to_string())?;
    }
    if total != manifest.size {
        return Err("download is shorter than the release".into());
    }
    if hex::encode(hash.finalize()) != manifest.sha256 {
        return Err("download does not match the release checksum".into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn unpack(archive: &Path, into: &Path) -> Result<PathBuf, String> {
    let _ = std::fs::remove_dir_all(into);
    std::fs::create_dir_all(into).map_err(|e| e.to_string())?;
    let status = std::process::Command::new("/usr/bin/ditto")
        .arg("-x").arg("-k").arg(archive).arg(into)
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("could not unpack the release".into());
    }
    let bundle = into.join("StreamHub.app");
    if !bundle.join("Contents/Info.plist").is_file() || !bundle.join("Contents/MacOS").is_dir() {
        return Err("the release does not contain StreamHub.app".into());
    }
    Ok(bundle)
}

#[cfg(not(target_os = "macos"))]
fn unpack(_archive: &Path, _into: &Path) -> Result<PathBuf, String> {
    Err("updates are not implemented on this platform yet".into())
}

fn check(updater: &Updater, cache: &Path) -> Result<(), String> {
    if matches!(*updater.state.lock().unwrap(), State::Ready { .. }) {
        return Ok(());
    }
    let Some(manifest) = fetch_manifest(&updater.server)? else { return Ok(()) };
    if !is_newer(&manifest.version, crate::VERSION) {
        return Ok(());
    }
    // Before a byte is downloaded: an offer nobody signed is not an offer.
    verify(PLATFORM, &manifest, PUBLIC_KEY_HEX)?;

    std::fs::create_dir_all(cache).map_err(|e| e.to_string())?;
    let archive = cache.join("update.zip");
    download(&updater.server, &manifest, &archive)?;
    let bundle = unpack(&archive, &cache.join("update"))?;
    let _ = std::fs::remove_file(&archive);
    *updater.state.lock().unwrap() = State::Ready { version: manifest.version, bundle };
    Ok(())
}

/// Checks shortly after launch and a few times a day after that.
pub fn watch(app: tauri::AppHandle, updater: Arc<Updater>, cache: PathBuf) {
    // For exercising the whole path on a machine nobody is sitting at: apply
    // a verified update as soon as it is ready instead of waiting to be asked.
    // It skips the question, never the verification.
    let unattended = std::env::var_os("STREAMHUB_DESKTOP_AUTOINSTALL").is_some();
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK);
        loop {
            match check(&updater, &cache) {
                Err(reason) => eprintln!("update check: {reason}"),
                Ok(()) if unattended => {
                    if let Err(reason) = install(&app, &updater) {
                        eprintln!("update install: {reason}");
                    }
                }
                Ok(()) => {}
            }
            std::thread::sleep(BETWEEN_CHECKS);
        }
    });
}

#[tauri::command]
pub fn update_state(updater: tauri::State<'_, Arc<Updater>>) -> serde_json::Value {
    match &*updater.state.lock().unwrap() {
        State::Idle => serde_json::json!({ "current": crate::VERSION, "ready": null }),
        State::Ready { version, .. } => serde_json::json!({ "current": crate::VERSION, "ready": version }),
    }
}

/// The `.app` this process was started from.
#[cfg(target_os = "macos")]
fn running_bundle() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bundle = exe.ancestors().nth(3).ok_or("not running from an app bundle")?;
    if bundle.extension().and_then(|e| e.to_str()) != Some("app") {
        return Err("not running from an app bundle".into());
    }
    Ok(bundle.to_path_buf())
}

#[cfg(target_os = "macos")]
fn swap_in(staged: &Path) -> Result<PathBuf, String> {
    let current = running_bundle()?;
    let aside = current.with_extension("app.previous");
    let _ = std::fs::remove_dir_all(&aside);
    // Fails for a copy macOS is running from a read-only, randomised path —
    // an app opened straight out of Downloads. That one has to be moved to
    // Applications by hand first, and saying so beats half an update.
    std::fs::rename(&current, &aside)
        .map_err(|_| "StreamHub cannot update itself from here. Move it to the Applications folder and open it again.")?;
    let copied = std::process::Command::new("/usr/bin/ditto").arg(staged).arg(&current).status();
    if !matches!(copied, Ok(status) if status.success()) {
        let _ = std::fs::remove_dir_all(&current);
        let _ = std::fs::rename(&aside, &current);
        return Err("The update could not be installed. The current version was kept.".into());
    }
    let _ = std::fs::remove_dir_all(&aside);
    Ok(current)
}

#[tauri::command]
pub fn install_update(app: tauri::AppHandle, updater: tauri::State<'_, Arc<Updater>>) -> Result<(), String> {
    install(&app, &updater)
}

fn install(app: &tauri::AppHandle, updater: &Updater) -> Result<(), String> {
    let staged = match &*updater.state.lock().unwrap() {
        State::Ready { bundle, .. } => bundle.clone(),
        State::Idle => return Err("There is no update to install.".into()),
    };
    #[cfg(target_os = "macos")]
    {
        let installed = swap_in(&staged)?;
        let _ = std::fs::remove_dir_all(staged.parent().unwrap_or(&staged));
        let _ = std::process::Command::new("/usr/bin/open").arg("-n").arg(&installed).spawn();
        app.exit(0);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, staged);
        Err("Updates are not implemented on this platform yet.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Made with Node's `crypto.sign` by `stage-update.mjs --self-test`, so the
    // signer and the verifier are known to agree on the message and encoding.
    const TEST_KEY: &str = include_str!("../test-fixtures/key.pub");
    const TEST_MANIFEST: &str = include_str!("../test-fixtures/latest.json");

    fn fixture() -> Manifest {
        serde_json::from_str(TEST_MANIFEST).unwrap()
    }

    #[test]
    fn versions_compare_as_numbers() {
        assert!(is_newer("1.10.0", "1.9.3"));
        assert!(is_newer("0.9.1", "0.9.0"));
        assert!(!is_newer("0.9.0", "0.9.0"));
        assert!(!is_newer("0.8.9", "0.9.0"));
        // Anything unparseable is never an upgrade.
        assert!(!is_newer("latest", "0.9.0"));
        assert!(!is_newer("1.0.0-beta", "0.9.0"));
    }

    #[test]
    fn a_release_signed_by_the_key_verifies() {
        assert_eq!(verify("mac", &fixture(), TEST_KEY), Ok(()));
    }

    #[test]
    fn a_changed_checksum_version_size_or_platform_does_not() {
        let mut m = fixture();
        m.sha256 = "0".repeat(64);
        assert!(verify("mac", &m, TEST_KEY).is_err());

        let mut m = fixture();
        m.version = "99.0.0".into();
        assert!(verify("mac", &m, TEST_KEY).is_err());

        let mut m = fixture();
        m.size += 1;
        assert!(verify("mac", &m, TEST_KEY).is_err());

        assert!(verify("windows", &fixture(), TEST_KEY).is_err());
    }

    #[test]
    fn another_key_does_not_verify_it() {
        assert!(verify("mac", &fixture(), PUBLIC_KEY_HEX).is_err());
    }
}
