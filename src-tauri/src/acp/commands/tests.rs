use std::fs;
use std::io::Write as _;

use super::*;

fn executable_file(path: &std::path::Path, bytes: &[u8]) {
    let mut file = fs::File::create(path).unwrap();
    file.write_all(bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = file.metadata().unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(path, permissions).unwrap();
    }
}

/// Zero is meaningless for the three strictly-positive timeouts and must
/// be rejected at the IPC boundary (the resolvers also filter it
/// defensively). Rejection happens BEFORE the override is stored, so
/// these assertions never mutate the shared override statics.
#[test]
fn zero_overrides_are_rejected_for_strictly_positive_timeouts() {
    assert!(acp_set_turn_idle_timeout(Some(0)).is_err());
    assert!(acp_set_session_new_timeout(Some(0)).is_err());
    assert!(acp_set_session_reopen_timeout(Some(0)).is_err());
    assert!(acp_set_agent_idle_window(Some(0)).is_err());
}

#[test]
fn unsafe_authorization_url_is_refused_with_its_code() {
    let refusal = host_auth_url("javascript:alert(1)").unwrap_err();
    assert!(!refusal.success);
    assert_eq!(refusal.code.as_deref(), Some("MCP_UNSAFE_URL"));
    assert_eq!(
        refusal.error.as_deref(),
        Some("refused an unsafe link: only https links are allowed")
    );
}

#[test]
fn host_opened_authorization_url_allows_https_and_loopback_http() {
    assert_eq!(
        host_auth_url("https://auth.example.com/authorize?state=abc")
            .map(String::from)
            .ok(),
        Some("https://auth.example.com/authorize?state=abc".to_string())
    );
    assert_eq!(
        host_auth_url("http://127.0.0.1:4100/authorize")
            .map(String::from)
            .ok(),
        Some("http://127.0.0.1:4100/authorize".to_string())
    );
}

#[test]
fn a_bare_codex_name_resolves_on_the_project_path() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    fs::create_dir(&bin).unwrap();
    let codex = bin.join("codex");
    executable_file(&codex, b"#!/bin/sh\nexit 0\n");

    let resolved = resolve_codex_probe_program("codex", bin.to_str().unwrap());

    assert_eq!(resolved.program, codex.to_string_lossy());
}

#[test]
fn an_explicit_codex_path_is_not_replaced_by_the_search_path() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    fs::create_dir(&bin).unwrap();
    executable_file(&bin.join("codex"), b"");
    let explicit = root.path().join("real-codex");
    executable_file(&explicit, b"");

    let resolved = resolve_codex_probe_program(explicit.to_str().unwrap(), bin.to_str().unwrap());

    assert_eq!(resolved.program, explicit.to_string_lossy());
}

#[test]
fn the_probe_search_path_keeps_a_project_path() {
    let project = "/opt/project-codex-bin";
    let search = codex_probe_search_path(Some(project));
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    assert!(
        search.split(delimiter).any(|segment| segment == project),
        "{search}"
    );
    assert!(codex_probe_search_path(Some("  "))
        .split(delimiter)
        .all(|segment| segment != "  "));
}

#[test]
fn the_login_probe_scrubs_host_credentials_and_sets_the_account_home() {
    let command = codex_command(
        &["login", "status"],
        Some("/tmp/codex-account".to_string()),
        Some("/opt/codex"),
        None,
    );
    let command = command.as_std();
    let env: Vec<(String, Option<String>)> = command
        .get_envs()
        .map(|(key, value)| {
            (
                key.to_string_lossy().into_owned(),
                value.map(|item| item.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert!(
        env.iter()
            .any(|(key, value)| key == "OPENAI_API_KEY" && value.is_none()),
        "{env:?}"
    );
    assert!(
        env.iter()
            .any(|(key, value)| key == "CODEX_ACCESS_TOKEN" && value.is_none()),
        "{env:?}"
    );
    assert!(
        env.iter()
            .any(|(key, value)| key == "CODEX_CONFIG" && value.is_none()),
        "{env:?}"
    );
    assert!(
        env.iter()
            .any(|(key, value)| key == "CODEX_HOME"
                && value.as_deref() == Some("/tmp/codex-account")),
        "{env:?}"
    );
}

#[test]
fn the_login_probe_command_asks_for_login_status() {
    let command = codex_command(&["login", "status"], None, Some("/opt/codex"), None);
    let command = command.as_std();
    let args: Vec<String> = command
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    assert_eq!(command.get_program().to_string_lossy(), "/opt/codex");
    assert_eq!(
        args,
        [
            "-c",
            "cli_auth_credentials_store=\"file\"",
            "login",
            "status"
        ]
    );
}

#[test]
fn the_device_login_command_forces_file_storage_and_scrubs_host_credentials() {
    let resolved = crate::pty::manager::ResolvedProgram::with_args(
        "codex".to_string(),
        vec!["shim.js".to_string()],
    );
    let command = codex_device_login_command(&resolved, "/tmp/codex-account");
    let args: Vec<String> = command
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        args,
        [
            "shim.js",
            "-c",
            "cli_auth_credentials_store=\"file\"",
            "login",
            "--device-auth"
        ]
    );
    let env: Vec<(String, Option<String>)> = command
        .get_envs()
        .map(|(key, value)| {
            (
                key.to_string_lossy().into_owned(),
                value.map(|item| item.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert!(env
        .iter()
        .any(|(key, value)| key == "CODEX_HOME" && value.as_deref() == Some("/tmp/codex-account")));
    assert!(env
        .iter()
        .any(|(key, value)| key == "OPENAI_API_KEY" && value.is_none()));
    assert!(env
        .iter()
        .any(|(key, value)| key == "CODEX_ACCESS_TOKEN" && value.is_none()));
    assert!(env
        .iter()
        .any(|(key, value)| key == "CODEX_CONFIG" && value.is_none()));
}

#[tokio::test]
async fn codex_login_status_and_logout_require_an_explicit_trellis_account_home() {
    assert!(matches!(
        codex_login_status(None, Some("/no/such/codex"), None).await,
        CodexLoginProbe::Unavailable
    ));
    assert!(
        codex_login_status(Some("  ".to_string()), Some("/no/such/codex"), None).await
            == CodexLoginProbe::Unavailable
    );
    assert!(codex_logout(None).await.is_err());
    assert!(codex_logout(Some(String::new())).await.is_err());
    assert!(run_codex_device_login(None).is_err());
}

#[tokio::test]
async fn managed_codex_login_status_and_logout_use_encrypted_lifecycle_store() {
    use crate::acp::cli_credential_lifecycle::{load_file, store_file, CliProvider};
    use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("codex-accounts").join("default");
    std::fs::create_dir_all(&dir).unwrap();
    let backend = std::sync::Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.codex-cmd-{}",
        uuid::Uuid::new_v4().simple()
    );
    let _guard = install_test_backend(
        &namespace,
        std::sync::Arc::clone(&backend) as std::sync::Arc<dyn CredentialBackend>,
    );
    let token = "SYNTHETIC_CODEX_LIFECYCLE_TOKEN_4e8a";
    store_file(
        CliProvider::Codex,
        "default",
        "auth",
        format!(r#"{{"tokens":{{"refresh_token":"{token}"}}}}"#).as_bytes(),
    )
    .unwrap();
    let home = dir.to_string_lossy().into_owned();
    assert_eq!(
        codex_login_status(Some(home.clone()), None, None).await,
        CodexLoginProbe::SignedIn
    );
    assert!(
        std::fs::symlink_metadata(dir.join("auth.json")).is_err(),
        "status must read the encrypted store, not materialize a plaintext file"
    );
    assert!(std::fs::symlink_metadata(dir.join(".trellis-cli-credential.marker")).is_err());
    codex_logout(Some(home.clone())).await.unwrap();
    assert_eq!(
        load_file(CliProvider::Codex, "default", "auth").unwrap(),
        None
    );
    assert_eq!(
        codex_login_status(Some(home), None, None).await,
        CodexLoginProbe::SignedOut
    );
}

#[tokio::test]
async fn codex_logout_purges_active_lease_and_restart_never_resurrects_the_login() {
    use crate::acp::cli_credential_lifecycle::{
        acquire, cleanup_provider_state_dir, load_file, store_file, CliProvider,
    };
    use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};

    let root = tempfile::tempdir().unwrap();
    let state_dir = root.path().to_path_buf();
    let dir = state_dir.join("codex-accounts").join("work");
    let backend = std::sync::Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.codex-logout-{}",
        uuid::Uuid::new_v4().simple()
    );
    let _guard = install_test_backend(
        &namespace,
        std::sync::Arc::clone(&backend) as std::sync::Arc<dyn CredentialBackend>,
    );
    let token = "SYNTHETIC_CODEX_LOGOUT_TOKEN_91b2";
    store_file(
        CliProvider::Codex,
        "work",
        "auth",
        format!(r#"{{"tokens":{{"refresh_token":"{token}"}}}}"#).as_bytes(),
    )
    .unwrap();

    let lease = acquire(CliProvider::Codex, "work", &dir).unwrap();
    assert!(
        dir.join("auth.json").is_file(),
        "an active lease materializes the token for the CLI"
    );
    let home = dir.to_string_lossy().into_owned();
    codex_logout(Some(home.clone())).await.unwrap();
    assert_eq!(load_file(CliProvider::Codex, "work", "auth").unwrap(), None);
    assert!(
        std::fs::symlink_metadata(dir.join("auth.json")).is_err(),
        "logout removes the materialized credential while the lease is active"
    );
    assert!(
        backend.entries().is_empty(),
        "logout purged the encrypted store"
    );

    // A late CLI refresh writes auth.json again after revocation; releasing the
    // lease must not capture it back into the encrypted store.
    std::fs::write(
        dir.join("auth.json"),
        format!(r#"{{"tokens":{{"refresh_token":"{token}-late"}}}}"#),
    )
    .unwrap();
    drop(lease);
    assert_eq!(
        load_file(CliProvider::Codex, "work", "auth").unwrap(),
        None,
        "a revoked lease never resurrects a late credential"
    );
    assert!(std::fs::symlink_metadata(dir.join("auth.json")).is_err());
    assert!(std::fs::symlink_metadata(dir.join(".trellis-cli-credential.marker")).is_err());
    assert!(std::fs::symlink_metadata(dir.join(".trellis-cli-credential.revoked")).is_err());

    // Startup cleanup after a host restart also leaves no credential behind.
    cleanup_provider_state_dir(&state_dir, CliProvider::Codex);
    assert_eq!(load_file(CliProvider::Codex, "work", "auth").unwrap(), None);
    assert!(std::fs::symlink_metadata(dir.join("auth.json")).is_err());
    assert_eq!(
        codex_login_status(Some(home), None, None).await,
        CodexLoginProbe::SignedOut
    );

    // Every backend call was under the Trellis namespace/account scheme; no
    // shared Codex keyring service was touched.
    let calls = backend.calls();
    assert!(
        !calls.is_empty(),
        "the encrypted lifecycle used the mock credential backend"
    );
    let expected_service = format!("{namespace}.credentials");
    for call in calls {
        assert_eq!(call.service, expected_service, "{call:?}");
        assert!(call.account.starts_with("trellis:codex:"), "{call:?}");
        assert_ne!(call.service, "Codex Auth", "{call:?}");
    }
}
