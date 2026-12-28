use super::*;
use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend, TestGuard};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

struct Fixture {
    state: tempfile::TempDir,
    base_dir: PathBuf,
    backend: Arc<MockBackend>,
    _creds: TestGuard,
}

fn fixture(provider: CliProvider) -> Fixture {
    let state = tempfile::tempdir().unwrap();
    let base_dir = state
        .path()
        .join(provider.accounts_dir_name())
        .join("default");
    std::fs::create_dir_all(&base_dir).unwrap();
    let backend = Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.lifecycle-{}",
        uuid::Uuid::new_v4().simple()
    );
    let guard = install_test_backend(
        &namespace,
        Arc::clone(&backend) as Arc<dyn CredentialBackend>,
    );
    Fixture {
        state,
        base_dir,
        backend,
        _creds: guard,
    }
}

fn assert_tree_has_no_bytes(root: &Path, needle: &[u8]) {
    if !root.exists() {
        return;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if is_link_like(&meta) {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                let bytes = std::fs::read(&path).unwrap_or_default();
                assert!(
                    !bytes
                        .windows(needle.len().max(1))
                        .any(|w| needle.is_empty() || w == needle),
                    "plaintext token leaked into {}",
                    path.display()
                );
            }
        }
    }
}

fn assert_no_lifecycle_residue(provider: CliProvider, base_dir: &Path) {
    for spec in provider.files() {
        assert!(
            std::fs::symlink_metadata(base_dir.join(spec.relative_path)).is_err(),
            "materialized credential remained at {}",
            spec.relative_path
        );
    }
    for name in [MARKER_FILE, LOCK_FILE, REVOKED_FILE] {
        assert!(
            std::fs::symlink_metadata(base_dir.join(name)).is_err(),
            "lifecycle metadata remained at {name}"
        );
    }
}

fn logs_contain(needle: &str) -> bool {
    crate::web::log_capture::logged_lines()
        .join("\n")
        .contains(needle)
}

#[test]
fn encrypted_store_round_trips_large_files_in_chunks_without_plaintext() {
    let fx = fixture(CliProvider::Codex);
    let marker = "SYNTHETIC_LARGE_TOKEN_6f4b91";
    let mut bytes = vec![b'a'; 1900];
    bytes.extend_from_slice(marker.as_bytes());
    bytes.extend_from_slice(&vec![b'b'; 1900]);
    store_file(CliProvider::Codex, "default", "auth", &bytes).unwrap();
    assert_eq!(
        load_file(CliProvider::Codex, "default", "auth").unwrap(),
        Some(bytes)
    );
    assert!(provider_has_credentials(CliProvider::Codex, "default").unwrap());
    assert_tree_has_no_bytes(fx.state.path(), marker.as_bytes());
    delete_file(CliProvider::Codex, "default", "auth").unwrap();
    assert_eq!(
        load_file(CliProvider::Codex, "default", "auth").unwrap(),
        None
    );
    assert!(!provider_has_credentials(CliProvider::Codex, "default").unwrap());
}

#[test]
fn acquire_materializes_owner_only_file_and_release_captures_refresh() {
    let fx = fixture(CliProvider::Codex);
    let old_token = "SYNTHETIC_OLD_TOKEN_71c9";
    let new_token = "SYNTHETIC_REFRESHED_TOKEN_9a2f";
    store_file(
        CliProvider::Codex,
        "default",
        "auth",
        format!(r#"{{"tokens":{{"refresh_token":"{old_token}"}}}}"#).as_bytes(),
    )
    .unwrap();

    let lease = acquire(CliProvider::Codex, "default", &fx.base_dir).unwrap();
    let path = fx.base_dir.join("auth.json");
    let materialized = std::fs::read_to_string(&path).unwrap();
    assert!(materialized.contains(old_token));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "materialized credential must be owner-only");
    }
    // The CLI refreshes the token in its own restricted Account directory.
    std::fs::write(
        &path,
        format!(r#"{{"tokens":{{"refresh_token":"{new_token}"}}}}"#),
    )
    .unwrap();
    drop(lease);

    assert_no_lifecycle_residue(CliProvider::Codex, &fx.base_dir);
    let stored = load_file(CliProvider::Codex, "default", "auth")
        .unwrap()
        .unwrap();
    assert!(String::from_utf8(stored).unwrap().contains(new_token));
    assert_tree_has_no_bytes(fx.state.path(), new_token.as_bytes());
    assert!(!logs_contain(old_token));
    assert!(!logs_contain(new_token));
}

#[test]
fn concurrent_leases_clean_only_when_the_last_user_releases() {
    let fx = fixture(CliProvider::Claude);
    let old_token = "SYNTHETIC_CLAUDE_OLD_2b8d";
    let new_token = "SYNTHETIC_CLAUDE_REFRESH_c4e1";
    store_file(
        CliProvider::Claude,
        "default",
        "credentials",
        old_token.as_bytes(),
    )
    .unwrap();

    let first = acquire(CliProvider::Claude, "default", &fx.base_dir).unwrap();
    let second = acquire(CliProvider::Claude, "default", &fx.base_dir).unwrap();
    let path = fx.base_dir.join(".credentials.json");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), old_token);
    std::fs::write(&path, new_token).unwrap();
    drop(first);
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        new_token,
        "the last lease keeps the materialization"
    );
    drop(second);
    assert_no_lifecycle_residue(CliProvider::Claude, &fx.base_dir);
    assert_eq!(
        load_file(CliProvider::Claude, "default", "credentials").unwrap(),
        Some(new_token.as_bytes().to_vec())
    );
}

#[test]
fn storage_failure_never_keeps_plaintext_or_falls_back() {
    {
        let fx = fixture(CliProvider::Codex);
        let old_token = "SYNTHETIC_BEFORE_OUTAGE_a13c";
        let new_token = "SYNTHETIC_UNSAVED_REFRESH_f03d";
        store_file(CliProvider::Codex, "default", "auth", old_token.as_bytes()).unwrap();

        let lease = acquire(CliProvider::Codex, "default", &fx.base_dir).unwrap();
        let path = fx.base_dir.join("auth.json");
        std::fs::write(&path, new_token).unwrap();
        fx.backend.set_failing(true);
        drop(lease);

        assert_no_lifecycle_residue(CliProvider::Codex, &fx.base_dir);
        assert_tree_has_no_bytes(fx.state.path(), new_token.as_bytes());
        assert!(!logs_contain(old_token));
        assert!(!logs_contain(new_token));
        fx.backend.set_failing(false);
        assert_eq!(
            load_file(CliProvider::Codex, "default", "auth").unwrap(),
            Some(old_token.as_bytes().to_vec())
        );
    }

    // A store failure during acquisition fails closed before any plaintext
    // credential file is written.
    let fresh = fixture(CliProvider::Claude);
    fresh.backend.set_failing(true);
    assert!(acquire(CliProvider::Claude, "default", &fresh.base_dir).is_err());
    assert_no_lifecycle_residue(CliProvider::Claude, &fresh.base_dir);
}

#[test]
fn purge_revokes_active_lease_and_prevents_resurrection() {
    let fx = fixture(CliProvider::Antigravity);
    let old_token = "SYNTHETIC_AGY_OLD_5d7e";
    let late_token = "SYNTHETIC_AGY_LATE_RESURRECT_0c1a";
    store_file(
        CliProvider::Antigravity,
        "default",
        "token",
        old_token.as_bytes(),
    )
    .unwrap();
    let token_path = fx.base_dir.join("antigravity-acp/acp_token.json");
    let lease = acquire(CliProvider::Antigravity, "default", &fx.base_dir).unwrap();
    assert_eq!(std::fs::read_to_string(&token_path).unwrap(), old_token);
    purge_credentials(CliProvider::Antigravity, "default", Some(&fx.base_dir)).unwrap();
    assert!(load_file(CliProvider::Antigravity, "default", "token")
        .unwrap()
        .is_none());
    // The late in-flight CLI writes its refreshed token again.
    std::fs::write(&token_path, late_token).unwrap();
    drop(lease);

    assert_no_lifecycle_residue(CliProvider::Antigravity, &fx.base_dir);
    assert!(load_file(CliProvider::Antigravity, "default", "token")
        .unwrap()
        .is_none());
    assert!(
        load_file(CliProvider::Antigravity, "default", "business_token")
            .unwrap()
            .is_none()
    );
    assert!(!logs_contain(late_token));
    // A fresh login may start again after an explicit logout.
    let fresh = acquire(CliProvider::Antigravity, "default", &fx.base_dir).unwrap();
    assert!(!token_path.exists());
    drop(fresh);
}

#[test]
fn external_agy_token_is_captured_encrypted_and_logout_cannot_resurrect_it() {
    let fx = fixture(CliProvider::Antigravity);
    let token = "SYNTHETIC_AGY_EXTERNAL_FILE_TOKEN_82f4";
    let path = fx
        .base_dir
        .join("antigravity-acp/jetski-standalone-oauth-token");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let lease = acquire(CliProvider::Antigravity, "default", &fx.base_dir).unwrap();
    // The external Antigravity CLI writes its file token while the sign-in
    // agent holds the lease; a snapshot captures it through refresh_active.
    std::fs::write(&path, token).unwrap();
    refresh_active(CliProvider::Antigravity, "default", &fx.base_dir).unwrap();
    assert_eq!(
        load_file(CliProvider::Antigravity, "default", "external_token").unwrap(),
        Some(token.as_bytes().to_vec())
    );
    // Success: killing the sign-in agent drops the lease, deletes plaintext,
    // and the encrypted token remains for restart.
    drop(lease);
    assert_no_lifecycle_residue(CliProvider::Antigravity, &fx.base_dir);
    assert_tree_has_no_bytes(fx.state.path(), token.as_bytes());
    assert_eq!(
        load_file(CliProvider::Antigravity, "default", "external_token")
            .unwrap()
            .as_deref(),
        Some(token.as_bytes())
    );

    // A second lease materializes the stored external token into the CLI's
    // app-data directory for reuse after restart.
    let second = acquire(CliProvider::Antigravity, "default", &fx.base_dir).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), token);
    // Logout while the lease is active: a late token write and lease drop can
    // never put the credential back, and a retry starts clean.
    purge_credentials(CliProvider::Antigravity, "default", Some(&fx.base_dir)).unwrap();
    std::fs::write(&path, "SYNTHETIC_AGY_LATE_RESURRECT_55c1").unwrap();
    drop(second);
    assert_no_lifecycle_residue(CliProvider::Antigravity, &fx.base_dir);
    assert_eq!(
        load_file(CliProvider::Antigravity, "default", "external_token").unwrap(),
        None
    );
    assert!(!logs_contain("SYNTHETIC_AGY_LATE_RESURRECT_55c1"));
    let retry = acquire(CliProvider::Antigravity, "default", &fx.base_dir).unwrap();
    assert!(!path.exists());
    drop(retry);
    assert_no_lifecycle_residue(CliProvider::Antigravity, &fx.base_dir);
}

#[test]
fn startup_cleanup_only_removes_owned_stale_files_and_never_follows_links() {
    let fx = fixture(CliProvider::Codex);
    let state_root = fx.state.path().join(CliProvider::Codex.accounts_dir_name());
    let old_token = "SYNTHETIC_STALE_OWNED_3d4c";
    store_file(CliProvider::Codex, "default", "auth", old_token.as_bytes()).unwrap();
    let lease = acquire(CliProvider::Codex, "default", &fx.base_dir).unwrap();
    let stale_file = fx.base_dir.join("auth.json");
    std::mem::forget(lease);
    simulate_host_crash_for_test(CliProvider::Codex, "default", &fx.base_dir);
    assert!(stale_file.exists());
    cleanup_provider_state_dir(fx.state.path(), CliProvider::Codex);
    assert_no_lifecycle_residue(CliProvider::Codex, &fx.base_dir);
    assert_eq!(
        load_file(CliProvider::Codex, "default", "auth").unwrap(),
        Some(old_token.as_bytes().to_vec())
    );

    // An active lease survives startup cleanup.
    let active = acquire(CliProvider::Codex, "default", &fx.base_dir).unwrap();
    assert!(stale_file.exists());
    cleanup_provider_state_dir(fx.state.path(), CliProvider::Codex);
    assert!(stale_file.exists());
    drop(active);
    assert_no_lifecycle_residue(CliProvider::Codex, &fx.base_dir);

    // Old/unmarked credential data is preserved and fails closed on acquire.
    let legacy_dir = state_root.join("legacy");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    let legacy_token = "SYNTHETIC_OLD_UNOWNED_c82a";
    std::fs::write(legacy_dir.join("auth.json"), legacy_token).unwrap();
    cleanup_provider_state_dir(fx.state.path(), CliProvider::Codex);
    assert_eq!(
        std::fs::read_to_string(legacy_dir.join("auth.json")).unwrap(),
        legacy_token
    );
    assert!(acquire(CliProvider::Codex, "legacy", &legacy_dir).is_err());
    assert_eq!(
        std::fs::read_to_string(legacy_dir.join("auth.json")).unwrap(),
        legacy_token
    );

    // A marker from another app instance is not this instance's stale lease.
    let other_dir = state_root.join("other");
    std::fs::create_dir_all(&other_dir).unwrap();
    let other_token = "SYNTHETIC_OTHER_INSTANCE_91e7";
    std::fs::write(
        other_dir.join(MARKER_FILE),
        format!("{MARKER_MAGIC}\ncom.trellis-studio.app.other-instance\ncodex\nother\n"),
    )
    .unwrap();
    std::fs::write(other_dir.join("auth.json"), other_token).unwrap();
    cleanup_provider_state_dir(fx.state.path(), CliProvider::Codex);
    assert_eq!(
        std::fs::read_to_string(other_dir.join("auth.json")).unwrap(),
        other_token
    );
    assert!(other_dir.join(MARKER_FILE).exists());

    #[cfg(windows)]
    {
        // A junction at a credential path is removed as a link only; the
        // outside target is never touched.
        let link_account = state_root.join("linked");
        std::fs::create_dir_all(&link_account).unwrap();
        std::fs::write(
            link_account.join(MARKER_FILE),
            owner_token(CliProvider::Codex, "linked"),
        )
        .unwrap();
        let target = fx.state.path().join("outside-target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("sentinel.txt"), b"keep").unwrap();
        crate::junction::create_junction(&target, &link_account.join("auth.json")).unwrap();
        cleanup_provider_state_dir(fx.state.path(), CliProvider::Codex);
        assert!(!link_account.join("auth.json").exists());
        assert_eq!(std::fs::read(target.join("sentinel.txt")).unwrap(), b"keep");
    }
    assert_tree_has_no_bytes(fx.state.path(), old_token.as_bytes());
}

fn spawn_writer_then_stay(provider: CliProvider, path: &Path, token: &str) -> std::process::Child {
    let _ = provider;
    #[cfg(windows)]
    {
        let file = std::fs::File::create(path).expect("open child output");
        let command = format!("echo {token} & ping -n 30 127.0.0.1 >nul");
        Command::new("cmd")
            .args(["/C", &command])
            .stdin(Stdio::null())
            .stdout(Stdio::from(file))
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn synthetic CLI child")
    }
    #[cfg(unix)]
    {
        let file = std::fs::File::create(path).expect("open child output");
        let command = format!("printf '%s' '{token}'; sleep 30");
        Command::new("sh")
            .args(["-c", &command])
            .stdin(Stdio::null())
            .stdout(Stdio::from(file))
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn synthetic CLI child")
    }
}

fn spawn_writer(provider: CliProvider, path: &Path, token: &str) -> std::process::Child {
    let _ = provider;
    #[cfg(windows)]
    {
        let file = std::fs::File::create(path).expect("open child output");
        let command = format!("echo {token}");
        Command::new("cmd")
            .args(["/C", &command])
            .stdin(Stdio::null())
            .stdout(Stdio::from(file))
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn synthetic CLI child")
    }
    #[cfg(unix)]
    {
        let file = std::fs::File::create(path).expect("open child output");
        let command = format!("printf '%s' '{token}'");
        Command::new("sh")
            .args(["-c", &command])
            .stdin(Stdio::null())
            .stdout(Stdio::from(file))
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn synthetic CLI child")
    }
}

fn wait_for_file_contains(path: &Path, needle: &str) -> bool {
    for _ in 0..100 {
        if let Ok(text) = std::fs::read_to_string(path) {
            if text.contains(needle) {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[test]
fn actual_child_refresh_is_captured_encrypted_on_normal_exit() {
    let fx = fixture(CliProvider::Claude);
    let old_token = "SYNTHETIC_CHILD_OLD_b7a3";
    let new_token = "SYNTHETIC_CHILD_REFRESH_f6d2";
    store_file(
        CliProvider::Claude,
        "default",
        "credentials",
        old_token.as_bytes(),
    )
    .unwrap();
    let path = fx.base_dir.join(".credentials.json");
    let lease = acquire(CliProvider::Claude, "default", &fx.base_dir).unwrap();
    let child = spawn_writer(CliProvider::Claude, &path, new_token);
    let status = {
        let mut child = child;
        child.wait().expect("synthetic child exit")
    };
    assert!(status.success());
    assert!(wait_for_file_contains(&path, new_token));
    assert!(std::fs::read_to_string(&path).unwrap().contains(new_token));
    drop(lease);

    assert_no_lifecycle_residue(CliProvider::Claude, &fx.base_dir);
    let stored = load_file(CliProvider::Claude, "default", "credentials")
        .unwrap()
        .unwrap();
    assert!(String::from_utf8(stored).unwrap().contains(new_token));
    assert_tree_has_no_bytes(fx.state.path(), new_token.as_bytes());
    assert!(!logs_contain(old_token));
    assert!(!logs_contain(new_token));
}

#[test]
fn interrupted_child_and_host_crash_restart_cleans_without_resurrection_or_global_touch() {
    let fx = fixture(CliProvider::Codex);
    let old_token = "SYNTHETIC_CRASH_OLD_14be";
    let late_token = "SYNTHETIC_LATE_CHILD_REFRESH_8e2d";
    store_file(CliProvider::Codex, "default", "auth", old_token.as_bytes()).unwrap();
    let global_dir = fx.state.path().join("fake-global-home").join(".codex");
    std::fs::create_dir_all(&global_dir).unwrap();
    let global_auth = global_dir.join("auth.json");
    let global_sentinel = "SYNTHETIC_GLOBAL_SENTINEL_NEVER_TOUCHED";
    std::fs::write(&global_auth, global_sentinel).unwrap();

    let path = fx.base_dir.join("auth.json");
    let lease = acquire(CliProvider::Codex, "default", &fx.base_dir).unwrap();
    let mut child = spawn_writer_then_stay(CliProvider::Codex, &path, late_token);
    assert!(wait_for_file_contains(&path, late_token));
    let _ = child.kill();
    let _ = child.wait();

    // The synthetic CLI wrote a refreshed plaintext token, then the host
    // process died without running Drop. The next startup cleanup sees the
    // stale owned files and lock and removes them before use.
    std::mem::forget(lease);
    simulate_host_crash_for_test(CliProvider::Codex, "default", &fx.base_dir);
    assert!(std::fs::read_to_string(&path).unwrap().contains(late_token));
    assert_eq!(
        std::fs::read_to_string(&global_auth).unwrap(),
        global_sentinel
    );
    cleanup_provider_state_dir(fx.state.path(), CliProvider::Codex);

    assert_no_lifecycle_residue(CliProvider::Codex, &fx.base_dir);
    assert_tree_has_no_bytes(fx.state.path(), late_token.as_bytes());
    assert_eq!(
        std::fs::read_to_string(&global_auth).unwrap(),
        global_sentinel
    );
    assert_eq!(
        load_file(CliProvider::Codex, "default", "auth").unwrap(),
        Some(old_token.as_bytes().to_vec()),
        "an interrupted host never captures the late unverified refresh"
    );
    assert!(!logs_contain(old_token));
    assert!(!logs_contain(late_token));
    assert!(!logs_contain(global_sentinel));

    // Using the account after restart materializes only the last verified
    // encrypted credential, never the late plaintext token.
    let restarted = acquire(CliProvider::Codex, "default", &fx.base_dir).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), old_token);
    drop(restarted);
    assert_no_lifecycle_residue(CliProvider::Codex, &fx.base_dir);
}
