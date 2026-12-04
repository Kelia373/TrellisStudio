//! The desktop updater's pieces: the key matches the classic app's, the manifest source and
//! install mode, the newer-version check, a signature failure stages nothing, and the
//! standalone swap keeps `.old` files.

use std::fs;
use std::path::PathBuf;

use sha2::{Digest, Sha256};
use troupe_update::Asset;

use super::*;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../crates/troupe-update/fixtures");

fn fixture(name: &str) -> Vec<u8> {
    fs::read(PathBuf::from(FIXTURES).join(name)).unwrap()
}

fn test_key() -> minisign_verify::PublicKey {
    troupe_update::resolve_public_key(&String::from_utf8(fixture("test.key.pub")).unwrap()).unwrap()
}

fn good() -> (Vec<u8>, String, &'static str) {
    if cfg!(windows) {
        (fixture("good.zip"), String::from_utf8(fixture("good.zip.sig")).unwrap(), "zip")
    } else {
        (fixture("good.tar.gz"), String::from_utf8(fixture("good.tar.gz.sig")).unwrap(), "tar.gz")
    }
}

fn asset_for(version: &str, bytes: &[u8], signature: &str, ext: &str) -> Asset {
    let platform = troupe_update::platform_key().unwrap_or("linux-x64");
    Asset {
        file: format!("troupe-rune-{version}-{platform}.{ext}"),
        url: format!("https://github.com/gnoviawan/troupe/releases/download/nightly/troupe-rune-{version}-{platform}.{ext}"),
        sha256: Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect(),
        size: bytes.len() as u64,
        signature: signature.to_owned(),
    }
}

#[test]
fn the_updater_key_is_the_classic_apps_key() {
    let conf = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../src-tauri/tauri.conf.json")).unwrap();
    let conf: serde_json::Value = serde_json::from_str(&conf).unwrap();
    assert_eq!(conf["plugins"]["updater"]["pubkey"].as_str(), Some(UPDATER_PUBKEY));
    troupe_update::resolve_public_key(UPDATER_PUBKEY).unwrap();
}

#[test]
fn the_source_is_the_channel_unless_overridden() {
    let url = model::updater::NIGHTLY_MANIFEST;
    assert_eq!(Source::pick(url, |_| None), Source::Release(url.to_owned()));
    assert_eq!(Source::pick(url, |_| Some("https://example.test/m.json".into())), Source::Url("https://example.test/m.json".into()));
    assert_eq!(Source::pick(url, |_| Some("file:///tmp/m.json".into())), Source::File("/tmp/m.json".into()));
}

#[test]
fn the_classic_app_puts_installs_beside_its_own() {
    // Absolute on every OS (`/opt/troupe` is not absolute on Windows).
    let base = std::env::temp_dir();
    let data = base.join("data");
    let classic_exe = base.join("troupe-classic");
    let exe = base.join("troupe-rune");
    let given = classic_exe.to_string_lossy().into_owned();
    let classic = crate::switch_back::classic_exe(|name| (name == crate::switch_back::CLASSIC_EXE_ENV).then(|| given.clone())).unwrap();
    assert_eq!(
        mode_for(&data, Some(classic.clone()), Some(exe.clone())),
        Some(Mode::Classic { root: data.join("rune"), classic })
    );
    assert_eq!(mode_for(&data, None, Some(exe.clone())), Some(Mode::Standalone { exe }));
}

#[test]
fn only_a_newer_version_is_offered() {
    let (bytes, sig, ext) = good();
    let platform = troupe_update::platform_key().unwrap_or("linux-x64");
    let asset = asset_for("0.6.130", &bytes, &sig, ext);
    let manifest: troupe_update::Manifest = serde_json::from_value(serde_json::json!({
        "schema": 1, "version": "0.6.130",
        "platforms": { platform: { "file": asset.file, "url": asset.url, "sha256": asset.sha256, "size": asset.size, "signature": asset.signature } },
    }))
    .unwrap();
    assert!(compare(&manifest, platform, "0.6.121").unwrap().is_some());
    assert!(compare(&manifest, platform, "0.6.130").unwrap().is_none());
    assert!(compare(&manifest, platform, "0.7.0").unwrap().is_none());
    assert!(compare(&manifest, "plan9-x64", "0.6.121").is_err());
}

#[test]
fn errors_name_no_url_or_path() {
    assert_eq!(redact("cannot read https://github.com/x/y.tar.gz from /home/alice/app"), "cannot read … from …");
    assert_eq!(redact("the download returned HTTP 404"), "the download returned HTTP 404");
}

#[test]
fn a_bad_signature_stages_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let exe = dir.path().join(troupe_update::rune_exe_name());
    let (bytes, _, ext) = good();
    let wrong = String::from_utf8(fixture(if cfg!(windows) { "good.tar.gz.sig" } else { "good.zip.sig" })).unwrap();
    let asset = asset_for("9.9.1", &bytes, &wrong, ext);
    assert!(stage(&exe, "9.9.1", &asset, &bytes, &test_key()).is_err());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    let mut tampered = bytes.clone();
    tampered[10] ^= 0xff;
    let asset = asset_for("9.9.1", &bytes, &good().1, ext);
    assert!(stage(&exe, "9.9.1", &asset, &tampered, &test_key()).is_err());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn a_standalone_install_swaps_files_and_keeps_old_ones() {
    let dir = tempfile::tempdir().unwrap();
    let exe = dir.path().join(troupe_update::rune_exe_name());
    fs::write(&exe, b"old rune").unwrap();
    let (bytes, sig, ext) = good();
    let asset = asset_for("9.9.1", &bytes, &sig, ext);
    let staging = stage(&exe, "9.9.1", &asset, &bytes, &test_key()).unwrap();
    assert!(staging.join(troupe_update::rune_exe_name()).is_file());
    swap_in(&exe, &staging).unwrap();
    assert!(!staging.exists());
    assert_ne!(fs::read(&exe).unwrap(), b"old rune");
    let old = PathBuf::from(format!("{}.old", exe.display()));
    assert_eq!(fs::read(&old).unwrap(), b"old rune");
    remove_leftovers(&exe);
    assert!(!old.exists());
    assert!(exe.is_file());
}

/// A staging folder with `VERSION` and `troupe-rune`, where `troupe-rune` cannot be written
/// (its `.new` is a folder), so the swap fails after `VERSION` went in.
fn failing_swap(dir: &std::path::Path) -> (PathBuf, PathBuf) {
    let exe = dir.join("troupe-rune");
    fs::write(&exe, b"old rune").unwrap();
    fs::create_dir(dir.join("troupe-rune.new")).unwrap();
    let staging = dir.join(".update-9.9.1");
    fs::create_dir(&staging).unwrap();
    fs::write(staging.join("VERSION"), b"9.9.1").unwrap();
    fs::write(staging.join("troupe-rune"), b"new rune").unwrap();
    (exe, staging)
}

#[test]
fn a_failed_swap_deletes_a_file_the_update_added() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, staging) = failing_swap(dir.path());
    let message = format!("{:#}", swap_in(&exe, &staging).unwrap_err());
    assert!(message.starts_with("cannot replace troupe-rune: cannot write the new troupe-rune: "), "{message}");
    assert!(!dir.path().join("VERSION").exists());
    assert!(!dir.path().join("VERSION.old").exists());
    assert_eq!(fs::read(&exe).unwrap(), b"old rune");
}

#[test]
fn a_failed_swap_puts_a_replaced_file_back() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, staging) = failing_swap(dir.path());
    fs::write(dir.path().join("VERSION"), b"0.6.121").unwrap();
    assert!(swap_in(&exe, &staging).is_err());
    assert_eq!(fs::read(dir.path().join("VERSION")).unwrap(), b"0.6.121");
    assert!(!dir.path().join("VERSION.old").exists());
    assert_eq!(fs::read(&exe).unwrap(), b"old rune");
}
