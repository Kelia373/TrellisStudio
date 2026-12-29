use super::*;
use crate::server_update::UpdateChannel;

/// An unknown channel must fail WITHOUT any network call — the parse is
/// the gate, so a bogus value never reaches reqwest.
#[tokio::test]
async fn fetch_channel_manifest_rejects_unknown_channel_without_network() {
    let result = fetch_channel_manifest("bogus").await;
    let err = result.expect_err("bogus channel must error");
    assert!(
        err.contains("unknown update channel"),
        "unexpected error: {err}"
    );
}

/// Parity guard: the accepted channels must map to the same URLs
/// `server_update::UpdateChannel::manifest_url()` returns. If someone
/// changes the Rust constant, this breaks — prompting a check that the
/// renderer `CHANNEL_MANIFEST_URLS` constant (the error-message source)
/// is updated in lockstep so the surfaced error keeps naming the right URL.
#[test]
fn channel_manifest_urls_match_server_update() {
    assert_eq!(
        UpdateChannel::Stable.manifest_url(),
        "https://dl.marginworks.org/trellis/latest-stable.json"
    );
    assert_eq!(
        UpdateChannel::Stable.manifest_urls(),
        &[
            "https://dl.marginworks.org/trellis/latest-stable.json",
            "https://github.com/Kelia373/TrellisStudio/releases/latest/download/latest-stable.json",
        ][..]
    );
    assert_eq!(
        UpdateChannel::Nightly.manifest_url(),
        "https://github.com/Kelia373/TrellisStudio/releases/download/nightly/nightly.json"
    );
    assert_eq!(
        UpdateChannel::Nightly.manifest_urls(),
        &["https://github.com/Kelia373/TrellisStudio/releases/download/nightly/nightly.json"][..]
    );
}

#[tokio::test]
async fn fetch_first_manifest_object_uses_primary_without_touching_fallback() {
    use std::cell::RefCell;
    let calls = RefCell::new(Vec::new());
    let result = fetch_first_manifest_object(
        "stable",
        UpdateChannel::Stable.manifest_urls(),
        |url| {
            calls.borrow_mut().push(url);
            std::future::ready(Ok(serde_json::json!({ "version": "1.0.1" })))
        },
    )
    .await
    .expect("primary manifest succeeds");
    assert_eq!(result["version"], "1.0.1");
    assert_eq!(*calls.borrow(), vec![UpdateChannel::Stable.manifest_urls()[0]]);
}

#[tokio::test]
async fn fetch_first_manifest_object_falls_back_to_github_on_network_error() {
    use std::cell::RefCell;
    let calls = RefCell::new(Vec::new());
    let result = fetch_first_manifest_object(
        "stable",
        UpdateChannel::Stable.manifest_urls(),
        |url| {
            calls.borrow_mut().push(url);
            let outcome = if url.starts_with("https://dl.marginworks.org/") {
                Err(format!("network error fetching channel manifest from {url}: timed out"))
            } else {
                Ok(serde_json::json!({ "version": "1.0.1", "platforms": {} }))
            };
            std::future::ready(outcome)
        },
    )
    .await
    .expect("fallback manifest succeeds");
    assert_eq!(result["version"], "1.0.1");
    assert_eq!(
        *calls.borrow(),
        UpdateChannel::Stable.manifest_urls().to_vec()
    );
}

#[tokio::test]
async fn fetch_first_manifest_object_falls_back_on_non_2xx_and_non_object_body() {
    use std::cell::RefCell;
    let calls = RefCell::new(Vec::new());
    let result = fetch_first_manifest_object(
        "stable",
        UpdateChannel::Stable.manifest_urls(),
        |url| {
            calls.borrow_mut().push(url);
            let outcome = if url.starts_with("https://dl.marginworks.org/") {
                Err(format!("channel manifest {url} returned HTTP 503"))
            } else {
                Ok(serde_json::json!({ "version": "1.0.1" }))
            };
            std::future::ready(outcome)
        },
    )
    .await
    .expect("fallback after 503 succeeds");
    assert_eq!(result["version"], "1.0.1");
    assert_eq!(calls.borrow().len(), 2);

    calls.borrow_mut().clear();
    let result = fetch_first_manifest_object(
        "stable",
        UpdateChannel::Stable.manifest_urls(),
        |url| {
            calls.borrow_mut().push(url);
            let outcome = if url.starts_with("https://dl.marginworks.org/") {
                Ok(serde_json::json!("not an object"))
            } else {
                Ok(serde_json::json!({ "version": "1.0.1" }))
            };
            std::future::ready(outcome)
        },
    )
    .await
    .expect("fallback after non-object body succeeds");
    assert_eq!(result["version"], "1.0.1");
    assert_eq!(calls.borrow().len(), 2);
}

#[tokio::test]
async fn fetch_first_manifest_object_reports_last_source_error() {
    let err = fetch_first_manifest_object(
        "stable",
        UpdateChannel::Stable.manifest_urls(),
        |url| {
            let outcome = Err(format!("channel manifest {url} returned HTTP 404"));
            std::future::ready(outcome)
        },
    )
    .await
    .expect_err("all sources fail");
    assert!(
        err.contains("https://github.com/Kelia373/TrellisStudio/releases/latest/download/latest-stable.json")
            && err.contains("HTTP 404"),
        "unexpected error: {err}"
    );
}

#[test]
fn signed_channel_endpoint_is_nightly_only() {
    assert_eq!(
        signed_channel_endpoint(UpdateChannel::Nightly),
        Some(UpdateChannel::Nightly.manifest_url())
    );
    assert_eq!(signed_channel_endpoint(UpdateChannel::Stable), None);
}

#[test]
fn resolve_signed_channel_rejects_unsupported_channels_without_network() {
    assert_eq!(
        resolve_signed_channel("nightly"),
        Ok(UpdateChannel::Nightly)
    );
    let stable = resolve_signed_channel("stable").expect_err("stable uses check()");
    assert!(
        stable.contains("does not support in-app updates"),
        "{stable}"
    );
    let bogus = resolve_signed_channel("bogus").expect_err("bogus channel");
    assert!(bogus.contains("unknown update channel"), "{bogus}");
}

fn v(s: &str) -> semver::Version {
    semver::Version::parse(s).expect("valid semver")
}

fn nightly_accepts(current: &str, remote: &str) -> bool {
    accepts_channel_update(UpdateChannel::Nightly, &v(current), &v(remote))
}

#[test]
fn nightly_offers_only_newer_builds() {
    assert!(nightly_accepts("0.5.37", "0.5.38"));
    assert!(nightly_accepts("0.5.37", "0.5.120"));
    assert!(!nightly_accepts("0.5.37", "0.5.37"), "installed build");
    assert!(!nightly_accepts("0.5.38", "0.5.37"), "older build");
}

#[test]
fn nightly_moves_across_stable_minors() {
    assert!(nightly_accepts("0.5.37", "0.6.0"), "next stable");
    assert!(nightly_accepts("0.6.0", "0.6.1"), "stable install switching to Nightly");
    assert!(!nightly_accepts("0.6.0", "0.5.37"), "nightly of an older minor");
    assert!(!nightly_accepts("0.6.0", "0.6.0"), "nightly with no commits since the stable");
}

#[test]
fn a_build_from_before_the_x_y_n_scheme_is_offered_the_new_nightly() {
    assert!(nightly_accepts("0.5.0-nightly.20261124.116.c181ffe", "0.5.37"));
    assert!(nightly_accepts("0.5.0", "0.5.37"));
}

#[test]
fn stable_never_accepts_signed_channel_updates() {
    assert!(!accepts_channel_update(
        UpdateChannel::Stable,
        &v("0.5.0"),
        &v("0.5.37")
    ));
}

/// Stable never reads the Nightly manifest and Nightly never reads the
/// Stable one.
#[test]
fn stable_and_nightly_manifests_never_cross() {
    let nightly = signed_channel_endpoint(UpdateChannel::Nightly).expect("nightly endpoint");
    assert!(nightly.ends_with("/releases/download/nightly/nightly.json"));
    assert_ne!(nightly, UpdateChannel::Stable.manifest_url());
    assert!(!nightly.contains("/latest/download/"));
    assert_eq!(signed_channel_endpoint(UpdateChannel::Stable), None);

    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../tauri.conf.json")).expect("tauri.conf.json");
    let stable_endpoints = config["plugins"]["updater"]["endpoints"]
        .as_array()
        .expect("stable updater endpoints");
    assert!(!stable_endpoints.is_empty());
    for endpoint in stable_endpoints {
        let endpoint = endpoint.as_str().expect("endpoint string");
        assert!(!endpoint.contains("nightly"), "{endpoint}");
        assert_ne!(endpoint, nightly);
    }
}

#[test]
fn tauri_conf_updater_endpoints_prefer_r2_mirror_then_github() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../tauri.conf.json")).expect("tauri.conf.json");
    let endpoints: Vec<&str> = config["plugins"]["updater"]["endpoints"]
        .as_array()
        .expect("stable updater endpoints")
        .iter()
        .map(|endpoint| endpoint.as_str().expect("endpoint string"))
        .collect();
    assert_eq!(
        endpoints,
        vec![
            "https://dl.marginworks.org/trellis/latest.json",
            "https://github.com/Kelia373/TrellisStudio/releases/latest/download/latest.json",
        ]
    );
}

#[test]
fn dev_builds_disable_the_desktop_updater() {
    // Dev config explicitly disables the updater plugin.
    let dev_config: serde_json::Value = serde_json::from_str(include_str!(
        "../../tauri.conf.dev.json"
    ))
    .expect("tauri.conf.dev.json");
    assert_eq!(
        dev_config["plugins"]["updater"]["active"],
        serde_json::Value::Bool(false)
    );

    // lib.rs must only register the updater plugin for release builds; a debug
    // binary must never offer to overwrite itself or the installed app.
    let lib_rs = include_str!("../lib.rs");
    assert!(
        lib_rs.contains("#[cfg(debug_assertions)]\n    let mut builder = builder;"),
        "debug builds must keep the updater plugin unregistered"
    );
    assert!(
        lib_rs.contains(
            "#[cfg(not(debug_assertions))]\n    let mut builder = builder.plugin(tauri_plugin_updater::Builder::new().build());"
        ),
        "release builds must register the signed updater plugin"
    );
    assert_eq!(crate::identity::is_dev_build(), cfg!(debug_assertions));
}

// --- localized release notes (notes_i18n) ---

#[test]
fn parse_notes_i18n_extracts_non_empty_localized_strings() {
    let raw = serde_json::json!({
        "version": "1.0.1",
        "notes": "standard notes",
        "notes_i18n": {
            "zh-CN": "  中文说明  ",
            "en": "English notes",
            "empty": "   ",
            "bad": 42
        }
    });
    let parsed = parse_notes_i18n(&raw).expect("localized notes");
    assert_eq!(parsed.get("zh-CN").map(String::as_str), Some("中文说明"));
    assert_eq!(parsed.get("en").map(String::as_str), Some("English notes"));
    assert_eq!(parsed.len(), 2);
}

#[test]
fn parse_notes_i18n_returns_none_for_legacy_or_empty_manifests() {
    assert!(parse_notes_i18n(&serde_json::json!({ "version": "1.0.1" })).is_none());
    assert!(parse_notes_i18n(&serde_json::json!({ "notes_i18n": {} })).is_none());
    assert!(parse_notes_i18n(&serde_json::json!({ "notes_i18n": [] })).is_none());
}

// --- Windows portable build detection ---

#[test]
fn install_dir_from_uninstall_value_handles_quoted_and_icon_indexed_paths() {
    assert_eq!(
        install_dir_from_uninstall_value(r#""C:\Program Files\Trellis""#),
        Some(std::path::PathBuf::from(r"C:\Program Files\Trellis"))
    );
    assert_eq!(
        install_dir_from_uninstall_value(r#""C:\Program Files\Trellis\trellis-studio.exe",0"#),
        Some(std::path::PathBuf::from(r"C:\Program Files\Trellis"))
    );
    assert_eq!(
        install_dir_from_uninstall_value(
            r"C:\Users\me\AppData\Local\Programs\Trellis\uninstall.exe"
        ),
        Some(std::path::PathBuf::from(
            r"C:\Users\me\AppData\Local\Programs\Trellis"
        ))
    );
    assert_eq!(install_dir_from_uninstall_value("   "), None);
}

#[test]
fn install_location_keeps_dotted_directory_names_and_uninstall_args_are_stripped() {
    assert_eq!(
        install_dir_from_install_location(r"C:\Users\me\AppData\Local\Programs\Trellis.v1.0"),
        Some(std::path::PathBuf::from(
            r"C:\Users\me\AppData\Local\Programs\Trellis.v1.0"
        ))
    );
    assert_eq!(
        install_dir_from_install_location(r#""C:\Program Files\Trellis Studio.1.0\"#),
        Some(std::path::PathBuf::from(
            r"C:\Program Files\Trellis Studio.1.0"
        ))
    );
    assert_eq!(
        install_dir_from_uninstall_value(r#""C:\App\Trellis\uninstall.exe" /currentuser"#),
        Some(std::path::PathBuf::from(r"C:\App\Trellis"))
    );
    assert_eq!(
        install_dir_from_uninstall_value(r"C:\App\Trellis\uninstall.exe /S"),
        Some(std::path::PathBuf::from(r"C:\App\Trellis"))
    );
    assert_eq!(
        install_dir_from_uninstall_value(r"C:\Program Files\Trellis.2\app.exe,-123"),
        Some(std::path::PathBuf::from(r"C:\Program Files\Trellis.2"))
    );
}

#[test]
fn uninstall_registry_identity_requires_trellis_fields() {
    assert!(is_trellis_uninstall_identity(
        "{com.trellis-studio.app}",
        None
    ));
    assert!(is_trellis_uninstall_identity(
        "{some-guid}",
        Some("Trellis")
    ));
    assert!(is_trellis_uninstall_identity(
        "TrellisStudio",
        Some("Something")
    ));
    assert!(!is_trellis_uninstall_identity(
        "{other-app}",
        Some("Other App")
    ));
    assert!(!is_trellis_uninstall_identity("RandomTool", None));
}

#[test]
fn detect_portable_install_requires_no_uninstaller_and_no_registered_dir() {
    let dir = tempfile::tempdir().expect("tempdir");
    let own = dir.path().to_path_buf();

    // Portable zip: no uninstall.exe next to the exe and no registry entry.
    assert!(detect_portable_install(&own, false, &[]));

    // NSIS installer: uninstall.exe lives beside the exe.
    assert!(!detect_portable_install(&own, true, &[]));

    // MSI/NSIS install registered in uninstall registry (trailing slash and
    // case differences must still match).
    let registered = std::path::PathBuf::from(format!("{}\\", own.display()));
    assert!(!detect_portable_install(&own, false, &[registered]));

    // A registry entry for a different folder does not mark this dir installed.
    let other = tempfile::tempdir().expect("other tempdir");
    assert!(detect_portable_install(
        &own,
        false,
        &[other.path().to_path_buf()]
    ));

    // The portable marker file shipped inside the zip is recognized.
    assert_eq!(PORTABLE_MARKER_FILE_NAME, ".trellis-portable");
}

#[test]
fn is_portable_install_never_reports_in_dev_or_test_builds() {
    if crate::identity::is_dev_build() {
        assert!(!is_portable_install());
    }
    #[cfg(not(target_os = "windows"))]
    assert!(!is_portable_install());
}

// --- portable zip download URLs ---

#[test]
fn portable_download_urls_prefer_r2_and_fall_back_to_github() {
    let urls = portable_download_urls("1.0.1").expect("valid version");
    assert_eq!(
        urls.primary,
        "https://dl.marginworks.org/trellis/releases/1.0.1/Trellis_1.0.1_x64-portable.zip"
    );
    assert_eq!(
        urls.fallback,
        "https://github.com/Kelia373/TrellisStudio/releases/download/v1.0.1/Trellis_1.0.1_x64-portable.zip"
    );
    assert_eq!(
        portable_download_urls("v1.0.1").expect("leading v allowed"),
        urls
    );
    assert_eq!(
        select_portable_download_url(&urls, true),
        urls.primary.as_str()
    );
    assert_eq!(
        select_portable_download_url(&urls, false),
        urls.fallback.as_str()
    );
}

#[test]
fn portable_download_urls_reject_path_injection() {
    assert!(portable_download_urls("").is_none());
    assert!(portable_download_urls("../1.0.1").is_none());
    assert!(portable_download_urls("1.0.1/../../evil").is_none());
}

#[tokio::test]
async fn resolve_portable_download_url_rejects_invalid_version_without_network() {
    let result = updater_resolve_portable_download_url("../evil".into()).await;
    assert!(!result.success);
    assert_eq!(result.code.as_deref(), Some("INVALID_UPDATE_INFO"));
}
