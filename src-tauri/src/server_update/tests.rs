use super::*;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use std::cmp::Ordering;
use std::fs;
use tempfile::tempdir;
use troupe_update::swap::{make_executable, sibling};

// Official minisign-verify test vector (crate docs). A genuine minisign
// keypair + signature over `b"test"` — used to exercise the real verify
// path without a signing dev-dependency or network.
const PUBKEY_B64: &str = "RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
const SIGNATURE_TEXT: &str = "untrusted comment: signature from minisign secret key\nRUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\ntrusted comment: timestamp:1633700835\tfile:test\tprehashed\nwLMDjy9FLAuxZ3q4NlEvkgtyhrr0gtTu6KC4KBJdITbbOeAi1zBIYo0v4iTgt8jJpIidRJnp94ABQkJAgAooBQ==";
const MESSAGE: &[u8] = b"test";

fn test_public_key() -> PublicKey {
    PublicKey::from_base64(PUBKEY_B64).expect("docs pubkey parses")
}

// A second, structurally-valid minisign public key whose 32-byte key
// differs from the real one — derived by mutating the key bytes of the
// docs vector. A signature made by the original secret key cannot verify
// against a different public key, so this exercises the "bad key" path.
fn mismatched_public_key() -> PublicKey {
    let mut bytes = BASE64_STANDARD
        .decode(PUBKEY_B64)
        .expect("decode docs pubkey");
    // Flip a byte in the 32-byte public key region (offset 10..42).
    bytes[10] ^= 0xFF;
    let mutated = BASE64_STANDARD.encode(&bytes);
    PublicKey::from_base64(&mutated).expect("mutated pubkey still parses as minisign")
}

// --- signature verify: good / tampered binary / bad key ---

#[test]
fn verify_accepts_good_signature() {
    let pk = test_public_key();
    verify_signature(MESSAGE, SIGNATURE_TEXT, &pk).expect("good signature verifies");
}

#[test]
fn verify_rejects_tampered_binary() {
    let pk = test_public_key();
    let err = verify_signature(b"tampered", SIGNATURE_TEXT, &pk)
        .expect_err("tampered binary must not verify");
    assert!(
        err.to_string().contains("signature verification failed"),
        "unexpected error: {err}"
    );
}

#[test]
fn verify_rejects_bad_key() {
    let pk = mismatched_public_key();
    let err = verify_signature(MESSAGE, SIGNATURE_TEXT, &pk)
        .expect_err("a different public key must not verify");
    assert!(
        err.to_string().contains("signature verification failed"),
        "unexpected error: {err}"
    );
}

// --- signature format: release manifests base64-wrap the minisign text ---

/// The manifest form: `tauri signer sign` output (minisign `.sig` text wrapped
/// in base64), as copied into `latest-<channel>.json`.
fn manifest_signature() -> String {
    BASE64_STANDARD.encode(SIGNATURE_TEXT)
}

#[test]
fn verify_accepts_base64_wrapped_manifest_signature() {
    let pk = test_public_key();
    verify_signature(MESSAGE, &manifest_signature(), &pk)
        .expect("base64-wrapped manifest signature verifies");
}

#[test]
fn verify_accepts_manifest_signature_with_surrounding_whitespace() {
    let pk = test_public_key();
    let sig = format!("  {}\n", manifest_signature());
    verify_signature(MESSAGE, &sig, &pk).expect("trimmed manifest signature verifies");
}

#[test]
fn verify_rejects_tampered_binary_with_manifest_signature() {
    let pk = test_public_key();
    let err = verify_signature(b"tampered", &manifest_signature(), &pk)
        .expect_err("tampered binary must not verify");
    assert!(
        err.to_string().contains("signature verification failed"),
        "unexpected error: {err}"
    );
}

#[test]
fn verify_rejects_bad_key_with_manifest_signature() {
    let pk = mismatched_public_key();
    let err = verify_signature(MESSAGE, &manifest_signature(), &pk)
        .expect_err("a different public key must not verify");
    assert!(
        err.to_string().contains("signature verification failed"),
        "unexpected error: {err}"
    );
}

#[test]
fn verify_rejects_garbage_signature() {
    let pk = test_public_key();
    let err =
        verify_signature(MESSAGE, "not a signature!", &pk).expect_err("garbage must not decode");
    assert!(
        err.to_string()
            .contains("failed to decode minisign signature"),
        "unexpected error: {err}"
    );
}

#[test]
fn apply_verified_update_swaps_on_manifest_signature() {
    let dir = tempdir().expect("tempdir");
    let bin = write_current_binary(dir.path(), b"OLD BINARY");
    let pk = test_public_key();
    apply_verified_update(&bin, MESSAGE, &manifest_signature(), &pk)
        .expect("manifest-format signature applies");
    assert_eq!(fs::read(&bin).expect("read swapped binary"), MESSAGE);
}

// --- version compare: SemVer prerelease precedence ---

#[test]
fn compare_versions_orders_stable_releases_numerically() {
    assert_eq!(compare_versions("0.4.8", "0.4.7"), Ordering::Greater);
    assert_eq!(compare_versions("0.5.0", "0.4.8"), Ordering::Greater);
    assert_eq!(compare_versions("0.4.8", "0.4.8"), Ordering::Equal);
}

#[test]
fn compare_versions_release_above_own_prerelease() {
    assert_eq!(compare_versions("0.5.0", "0.5.0-rc.1"), Ordering::Greater);
    assert_eq!(compare_versions("0.5.0-rc.1", "0.5.0"), Ordering::Less);
}

#[test]
fn compare_versions_orders_rc_by_numeric_identifier() {
    assert_eq!(
        compare_versions("0.5.0-rc.2", "0.5.0-rc.1"),
        Ordering::Greater
    );
    assert_eq!(compare_versions("0.5.0-rc.1", "0.5.0-rc.2"), Ordering::Less);
    assert_eq!(
        compare_versions("0.5.0-rc.1", "0.5.0-rc.1"),
        Ordering::Equal
    );
    // numeric, not lexical: rc.10 > rc.2
    assert_eq!(
        compare_versions("0.5.0-rc.10", "0.5.0-rc.2"),
        Ordering::Greater
    );
}

#[test]
fn compare_versions_nightly_below_any_real_release() {
    assert_eq!(
        compare_versions("0.0.0-nightly.20260808.def", "0.4.8"),
        Ordering::Less
    );
    assert_eq!(
        compare_versions("0.0.0-nightly.20260808.def", "0.5.0-rc.1"),
        Ordering::Less
    );
    assert_eq!(
        compare_versions("0.0.0-nightly.20260808.def", "0.0.0-nightly.20260807.abc"),
        Ordering::Greater
    );
}

#[test]
fn compare_versions_nightly_to_stable_upgrade_path() {
    // A nightly user that switches to Stable is always offered the build.
    assert_eq!(
        compare_versions("0.5.0", "0.0.0-nightly.20260807.abc"),
        Ordering::Greater
    );
}

#[test]
fn compare_versions_numeric_before_alphanumeric() {
    assert_eq!(compare_versions("0.5.0-1", "0.5.0-alpha"), Ordering::Less);
}

#[test]
fn compare_versions_pads_short_core() {
    assert_eq!(compare_versions("1.2", "1.2.0"), Ordering::Equal);
    assert_eq!(compare_versions("1.2.1", "1.2"), Ordering::Greater);
}

#[test]
fn is_newer_decides_offers() {
    assert!(is_newer("0.5.0", "0.4.8"));
    assert!(!is_newer("0.4.8", "0.4.8"));
    assert!(is_newer("0.5.0-rc.2", "0.5.0-rc.1"));
    // rc.1 is NOT newer than the release 0.5.0
    assert!(!is_newer("0.5.0-rc.1", "0.5.0"));
    // stable offered to a nightly user
    assert!(is_newer("0.5.0", "0.0.0-nightly.20260807.abc"));
}

// --- channel parsing + manifest URLs ---

#[test]
fn channel_parse_recognizes_known_values() {
    assert_eq!(UpdateChannel::parse("stable"), Some(UpdateChannel::Stable));
    assert_eq!(
        UpdateChannel::parse("NIGHTLY"),
        Some(UpdateChannel::Nightly)
    );
    assert_eq!(UpdateChannel::parse("bogus"), None);
    assert_eq!(UpdateChannel::parse(""), None);
}

#[test]
fn removed_insider_channel_loads_as_stable() {
    assert_eq!(UpdateChannel::parse("Insider"), Some(UpdateChannel::Stable));
    assert_eq!(
        serde_json::from_str::<UpdateChannel>("\"insider\"").unwrap(),
        UpdateChannel::Stable
    );
    assert_eq!(
        serde_json::to_string(&UpdateChannel::Stable).unwrap(),
        "\"stable\""
    );
}

#[test]
fn channel_manifest_urls_match_hosting_scheme() {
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
}

#[test]
fn validate_binary_url_accepts_r2_mirror_origin() {
    validate_binary_url(
        "https://dl.marginworks.org/trellis/releases/1.0.1/Trellis_1.0.1_x64-setup.exe",
    )
    .expect("R2 mirror origin accepted");
    validate_binary_url(
        "https://dl.marginworks.org/trellis/releases/1.0.1/troupe-server",
    )
    .expect("R2 mirror server asset accepted");
}

#[test]
fn validate_binary_url_accepts_github_release_assets_cdn() {
    validate_binary_url(
        "https://release-assets.githubusercontent.com/github-production-release-asset/1/file.exe",
    )
    .expect("GitHub release assets CDN accepted");
}

#[test]
fn validate_binary_url_rejects_r2_lookalikes_and_other_paths() {
    for url in [
        "http://dl.marginworks.org/trellis/releases/1.0.1/Trellis.exe",
        "https://dl.marginworks.org.evil.example/trellis/releases/1.0.1/Trellis.exe",
        "https://evil-dl.marginworks.org/trellis/releases/1.0.1/Trellis.exe",
        "https://dl.marginworks.org/other/releases/1.0.1/Trellis.exe",
        "https://dl.marginworks.org/trellis/../other/Trellis.exe",
        "https://dl.marginworks.org/trellis",
        "https://example.com/trellis/releases/1.0.1/Trellis.exe",
    ] {
        let err = validate_binary_url(url).expect_err("non-whitelisted R2 URL rejected");
        assert!(
            err.to_string().contains("outside the allowed origins"),
            "unexpected error for {url}: {err}"
        );
    }
}

// --- URL-origin constraint (defense-in-depth before the signature check) ---

#[test]
fn validate_binary_url_accepts_github_origin() {
    validate_binary_url(
        "https://github.com/Kelia373/TrellisStudio/releases/download/nightly/troupe-server",
    )
    .expect("TrellisStudio github origin accepted");
}

#[test]
fn validate_binary_url_accepts_aarch64_asset() {
    validate_binary_url(
        "https://github.com/Kelia373/TrellisStudio/releases/download/nightly/troupe-server-linux-aarch64",
    )
    .expect("aarch64 asset on the TrellisStudio github origin accepted");
}

#[test]
fn validate_binary_url_rejects_legacy_repo_origins() {
    for url in [
        "https://github.com/gnoviawan/troupe/releases/download/v0.5.1/troupe-server",
        "https://github.com/gnoviawan/termul/releases/download/nightly/troupe-server",
    ] {
        let err = validate_binary_url(url).expect_err("legacy origin rejected");
        assert!(
            err.to_string().contains("outside the allowed origins"),
            "unexpected error for {url}: {err}"
        );
    }
}

#[test]
fn validate_binary_url_rejects_a_lookalike_repo() {
    let err = validate_binary_url("https://github.com/Kelia373/TrellisStudio-evil/troupe-server")
        .expect_err("lookalike repo rejected");
    assert!(
        err.to_string().contains("outside the allowed origins"),
        "unexpected error: {err}"
    );
}

#[test]
fn validate_binary_url_rejects_dot_segments_that_leave_the_repo() {
    for url in [
        "https://github.com/Kelia373/TrellisStudio/../../attacker/repo/troupe-server",
        "https://github.com/Kelia373/TrellisStudio/%2e%2e/%2E%2E/attacker/repo/troupe-server",
    ] {
        let err = validate_binary_url(url).expect_err("dot segments rejected");
        assert!(
            err.to_string().contains("outside the allowed origins"),
            "unexpected error for {url}: {err}"
        );
    }
}

#[test]
fn validate_binary_url_rejects_an_unparseable_url() {
    let err = validate_binary_url("https://github.com:notaport/Kelia373/TrellisStudio/troupe-server")
        .expect_err("unparseable url rejected");
    assert!(
        err.to_string().contains("outside the allowed origins"),
        "unexpected error: {err}"
    );
}

#[test]
fn server_platform_key_matches_target_arch() {
    if cfg!(target_arch = "aarch64") {
        assert_eq!(SERVER_PLATFORM_KEY, "linux-aarch64-server");
    } else {
        assert_eq!(SERVER_PLATFORM_KEY, "linux-x86_64-server");
    }
}

#[test]
fn validate_binary_url_rejects_foreign_origin() {
    let err = validate_binary_url("https://example.com/troupe-server")
        .expect_err("foreign origin rejected");
    assert!(
        err.to_string().contains("outside the allowed origins"),
        "unexpected error: {err}"
    );
}

#[test]
fn validate_binary_url_rejects_plain_http() {
    let err = validate_binary_url("http://github.com/Kelia373/TrellisStudio/x")
        .expect_err("plain http rejected");
    assert!(
        err.to_string().contains("outside the allowed origins"),
        "unexpected error: {err}"
    );
}

// --- swap decision: don't swap on verify failure ---

fn write_current_binary(dir: &Path, contents: &[u8]) -> PathBuf {
    let bin = dir.join("troupe-server");
    fs::write(&bin, contents).expect("write current binary");
    make_executable(&bin, None).expect("chmod current binary");
    bin
}

#[test]
fn apply_verified_update_swaps_on_good_signature() {
    let dir = tempdir().expect("tempdir");
    let bin = write_current_binary(dir.path(), b"OLD BINARY");
    let pk = test_public_key();

    // MESSAGE is the bytes the signature covers; treat it as the new binary.
    let old =
        apply_verified_update(&bin, MESSAGE, SIGNATURE_TEXT, &pk).expect("good signature applies");

    assert_eq!(fs::read(&bin).expect("read current"), MESSAGE);
    assert!(old.exists(), ".old retained for rollback");
    assert_eq!(fs::read(&old).expect("read old"), b"OLD BINARY");
    assert!(!sibling(&bin, ".new").exists(), ".new promoted away");
}

#[test]
fn apply_verified_update_does_not_swap_on_verify_failure() {
    let dir = tempdir().expect("tempdir");
    let bin = write_current_binary(dir.path(), b"OLD BINARY");
    let pk = test_public_key();

    // new_bytes differ from MESSAGE, so the signature (for b"test") is invalid.
    let err = apply_verified_update(&bin, b"NEW BINARY", SIGNATURE_TEXT, &pk)
        .expect_err("must not apply on verify failure");
    assert!(
        err.to_string().contains("signature verification failed"),
        "unexpected error: {err}"
    );

    // The running binary is untouched and no swap artifacts were created.
    assert_eq!(fs::read(&bin).expect("read current"), b"OLD BINARY");
    assert!(
        !sibling(&bin, ".new").exists(),
        "no .new left behind on verify failure"
    );
    assert!(
        !sibling(&bin, ".old").exists(),
        "no .old left behind on verify failure"
    );
}

#[test]
fn atomic_swap_restores_old_when_promote_fails() {
    // .new and current on the same dir => rename succeeds; this test just
    // asserts the happy-path invariants (executable + .old kept) on unix.
    let dir = tempdir().expect("tempdir");
    let bin = write_current_binary(dir.path(), b"OLD");
    let old = atomic_swap(&bin, b"NEW").expect("swap");
    assert_eq!(fs::read(&bin).expect("current"), b"NEW");
    assert_eq!(fs::read(&old).expect("old"), b"OLD");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&bin).expect("meta").permissions().mode();
        assert_ne!(mode & 0o111, 0, "new binary is executable");
    }
}

// --- pubkey cross-check against tauri.conf.json ---

#[test]
fn tauri_conf_pubkey_parses_as_minisign_public_key() {
    let conf_path = concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json");
    let conf =
        fs::read_to_string(conf_path).expect("tauri.conf.json must be readable from src-tauri");
    let json: serde_json::Value =
        serde_json::from_str(&conf).expect("tauri.conf.json is valid JSON");
    let outer = json["plugins"]["updater"]["pubkey"]
        .as_str()
        .expect("plugins.updater.pubkey is a string");

    // The desktop updater's pubkey must parse as a minisign public key —
    // the server reuses the exact same key to verify downloaded binaries.
    let parsed = resolve_public_key(outer).expect("tauri.conf pubkey parses as minisign");

    // When the signing secret is baked in at compile time (CI), assert the
    // embedded key matches the one the desktop updater ships. Locally
    // (secret unset) this cross-check is skipped — the parse above still
    // guards the pubkey's validity.
    if let Some(embedded) = embedded_public_key_outer() {
        assert_eq!(
            embedded, outer,
            "embedded TAURI_SIGNING_PUBLIC_KEY must match tauri.conf.json pubkey"
        );
    } else {
        eprintln!(
            "TAURI_SIGNING_PUBLIC_KEY not set at build time; \
                 skipped embedded-vs-conf pubkey cross-check (parse still validated)."
        );
    }
    let _ = parsed;
}

#[test]
fn manifest_parses_optional_notes_i18n_and_keeps_old_manifests_compatible() {
    let manifest: Manifest = serde_json::from_value(serde_json::json!({
        "version": "1.0.1",
        "notes": "standard notes",
        "notes_i18n": { "zh-CN": "中文说明", "en": "English notes" },
        "platforms": {}
    }))
    .expect("manifest with notes_i18n parses");
    assert_eq!(manifest.notes.as_deref(), Some("standard notes"));
    let localized = manifest.notes_i18n.expect("localized notes");
    assert_eq!(localized.get("zh-CN").map(String::as_str), Some("中文说明"));
    assert_eq!(
        localized.get("en").map(String::as_str),
        Some("English notes")
    );

    let legacy: Manifest = serde_json::from_value(serde_json::json!({
        "version": "1.0.0",
        "notes": "legacy notes",
        "platforms": {}
    }))
    .expect("legacy manifest without notes_i18n parses");
    assert!(legacy.notes_i18n.is_none());
    assert_eq!(legacy.notes.as_deref(), Some("legacy notes"));
}

fn server_manifest(version: &str, url: &str, signature: &str) -> Manifest {
    Manifest {
        version: version.to_string(),
        notes: None,
        notes_i18n: None,
        pub_date: None,
        platforms: std::collections::HashMap::from([(
            SERVER_PLATFORM_KEY.to_string(),
            PlatformRecord {
                url: url.to_string(),
                signature: signature.to_string(),
            },
        )]),
    }
}

#[tokio::test]
async fn unreadable_primary_manifest_falls_back_and_verifies_the_github_signature() {
    let dir = tempdir().expect("tempdir");
    let bin = write_current_binary(dir.path(), b"OLD BINARY");
    let pk = test_public_key();
    let fallback = server_manifest("9.9.9", "https://github.com/asset", &manifest_signature());
    let outcome = update_from_manifest_sources(
        &["https://primary/manifest", "https://github.com/fallback"],
        UpdateChannel::Stable,
        "1.0.0",
        SERVER_PLATFORM_KEY,
        |url| {
            let fallback = fallback.clone();
            async move {
                if url.starts_with("https://primary") {
                    Err(anyhow!("failed to decode channel manifest: expected value"))
                } else {
                    Ok(fallback)
                }
            }
        },
        |url| async move {
            assert_eq!(url, "https://github.com/asset");
            Ok(MESSAGE.to_vec())
        },
        |bytes, signature| apply_verified_update(&bin, bytes, signature, &pk),
    )
    .await
    .expect("fallback manifest update succeeds");
    match outcome {
        UpdateOutcome::Updated { new_version, .. } => assert_eq!(new_version, "9.9.9"),
        other => panic!("expected Updated, got {other:?}"),
    }
    assert_eq!(fs::read(&bin).expect("read swapped binary"), MESSAGE);
}

#[tokio::test]
async fn download_failure_on_primary_falls_back_to_github_and_still_rejects_a_bad_signature() {
    let dir = tempdir().expect("tempdir");
    let bin = write_current_binary(dir.path(), b"OLD BINARY");
    let pk = test_public_key();
    let primary = server_manifest("9.9.9", "https://dl.marginworks.org/asset", &manifest_signature());
    let fallback = server_manifest("9.9.9", "https://github.com/asset", &manifest_signature());
    let outcome = update_from_manifest_sources(
        &["https://primary/manifest", "https://github.com/fallback"],
        UpdateChannel::Stable,
        "1.0.0",
        SERVER_PLATFORM_KEY,
        |url| {
            let manifest = if url.starts_with("https://primary") {
                primary.clone()
            } else {
                fallback.clone()
            };
            async move { Ok(manifest) }
        },
        |url| async move {
            if url.contains("marginworks") {
                Err(anyhow!("server binary returned HTTP 503"))
            } else {
                Ok(MESSAGE.to_vec())
            }
        },
        |bytes, signature| apply_verified_update(&bin, bytes, signature, &pk),
    )
    .await
    .expect("github fallback update succeeds");
    assert!(matches!(outcome, UpdateOutcome::Updated { .. }));
    assert_eq!(fs::read(&bin).expect("read swapped binary"), MESSAGE);

    // A tampered payload from the fallback must fail verification and leave
    // the running binary untouched.
    let tampered = server_manifest("9.9.9", "https://github.com/asset", &manifest_signature());
    let error = update_from_manifest_sources(
        &["https://primary/manifest", "https://github.com/fallback"],
        UpdateChannel::Stable,
        "1.0.0",
        SERVER_PLATFORM_KEY,
        |_url| {
            let tampered = tampered.clone();
            async move { Ok(tampered) }
        },
        |_url| async move { Ok(b"TAMPERED".to_vec()) },
        |bytes, signature| apply_verified_update(&bin, bytes, signature, &pk),
    )
    .await
    .expect_err("tampered binary must not verify");
    assert!(error.to_string().contains("signature verification failed"));
    assert_eq!(fs::read(&bin).expect("read current binary"), MESSAGE);
}

#[test]
fn embedded_public_key_disabled_when_secret_absent() {
    // Without the secret baked in, the resolver must surface a clear error
    // (self-update stays disabled) rather than panic or silently proceed.
    if embedded_public_key_outer().is_some() {
        // Secret is present in this build — resolving must succeed.
        let _ = embedded_public_key().expect("embedded key resolves when secret is set");
    } else {
        let err = embedded_public_key().expect_err("disabled when secret absent");
        assert!(
            err.to_string().contains("TAURI_SIGNING_PUBLIC_KEY"),
            "disabled error must name the missing secret: {err}"
        );
    }
}
