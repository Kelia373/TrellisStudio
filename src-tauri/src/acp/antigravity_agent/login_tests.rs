use std::fs;

use super::*;

fn write_token(home: &Path, file: &str, body: &str) {
    let dir = home.join(AGENT_DIR);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(file), body).unwrap();
}

#[test]
fn a_home_without_token_files_is_signed_out() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(token_file_login(root.path()), Some(false));
}

#[test]
fn the_consumer_or_the_business_token_file_signs_a_home_in() {
    let root = tempfile::tempdir().unwrap();
    write_token(root.path(), TOKEN_FILE, "login");
    assert_eq!(token_file_login(root.path()), Some(true));

    let root = tempfile::tempdir().unwrap();
    write_token(root.path(), TOKEN_FILE, "");
    write_token(root.path(), BUSINESS_TOKEN_FILE, "login");
    assert_eq!(token_file_login(root.path()), Some(true));
}

#[test]
fn an_empty_token_file_is_signed_out() {
    let root = tempfile::tempdir().unwrap();
    write_token(root.path(), TOKEN_FILE, "");
    assert_eq!(token_file_login(root.path()), Some(false));
}

#[test]
fn a_token_path_that_is_not_a_file_is_unknown() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join(AGENT_DIR).join(TOKEN_FILE)).unwrap();
    assert_eq!(token_file_login(root.path()), None);
    // A confirmed login in the other file still wins.
    write_token(root.path(), BUSINESS_TOKEN_FILE, "login");
    assert_eq!(token_file_login(root.path()), Some(true));
}

#[test]
fn external_agy_token_files_sign_a_home_in() {
    let root = tempfile::tempdir().unwrap();
    write_token(root.path(), EXTERNAL_TOKEN_FILE, "login");
    assert_eq!(token_file_login(root.path()), Some(true));

    let root = tempfile::tempdir().unwrap();
    write_token(root.path(), EXTERNAL_LEGACY_TOKEN_FILE, "login");
    assert_eq!(token_file_login(root.path()), Some(true));

    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join(AGENT_DIR)).unwrap();
    fs::write(root.path().join(EXTERNAL_TOKEN_FILE), "login").unwrap();
    assert_eq!(token_file_login(root.path()), Some(true));
}

#[tokio::test]
async fn logout_deletes_only_the_token_files_of_an_account_home() {
    let root = tempfile::tempdir().unwrap();
    write_token(root.path(), TOKEN_FILE, "login");
    write_token(root.path(), BUSINESS_TOKEN_FILE, "login");
    write_token(root.path(), EXTERNAL_TOKEN_FILE, "login");
    write_token(root.path(), "settings.json", "{}");
    let probe = SystemAntigravityLoginProbe;
    assert_eq!(probe.login_status(Some(root.path())).await, Ok(Some(true)));
    probe.logout(Some(root.path())).await.unwrap();
    assert_eq!(probe.login_status(Some(root.path())).await, Ok(Some(false)));
    assert!(root.path().join(AGENT_DIR).join("settings.json").is_file());
    // A second sign-out has nothing to delete and still succeeds.
    probe.logout(Some(root.path())).await.unwrap();
    // The host home is never signed out here.
    probe.logout(None).await.unwrap();
}

#[test]
fn removing_the_login_files_keeps_the_rest_of_the_agent_dir() {
    let root = tempfile::tempdir().unwrap();
    write_token(root.path(), TOKEN_FILE, "login");
    write_token(root.path(), BUSINESS_TOKEN_FILE, "login");
    write_token(root.path(), "settings.json", "{}");

    remove_token_files(root.path()).unwrap();

    assert_eq!(token_file_login(root.path()), Some(false));
    assert!(root.path().join(AGENT_DIR).join("settings.json").is_file());
    // A second call has nothing to delete and still succeeds.
    remove_token_files(root.path()).unwrap();
}

#[tokio::test]
async fn managed_home_login_probe_and_logout_use_encrypted_lifecycle_store() {
    use crate::acp::cli_credential_lifecycle::{load_file, store_file, CliProvider};
    use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("antigravity-accounts").join("default");
    fs::create_dir_all(&dir).unwrap();
    let backend = std::sync::Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.agy-login-{}",
        uuid::Uuid::new_v4().simple()
    );
    let _guard = install_test_backend(
        &namespace,
        std::sync::Arc::clone(&backend) as std::sync::Arc<dyn CredentialBackend>,
    );
    let token = "SYNTHETIC_ANTIGRAVITY_LIFECYCLE_TOKEN_c3d9";
    store_file(
        CliProvider::Antigravity,
        "default",
        "token",
        format!(r#"{{"refresh_token":"{token}"}}"#).as_bytes(),
    )
    .unwrap();
    let probe = SystemAntigravityLoginProbe;
    assert_eq!(probe.login_status(Some(&dir)).await, Ok(Some(true)));
    assert!(
        fs::symlink_metadata(dir.join(AGENT_DIR).join(TOKEN_FILE)).is_err(),
        "login status must not materialize a plaintext token file"
    );
    probe.logout(Some(&dir)).await.unwrap();
    assert_eq!(probe.login_status(Some(&dir)).await, Ok(Some(false)));
    assert_eq!(
        load_file(CliProvider::Antigravity, "default", "token").unwrap(),
        None
    );
    assert_eq!(
        load_file(CliProvider::Antigravity, "default", "business_token").unwrap(),
        None
    );
    assert_eq!(
        load_file(CliProvider::Antigravity, "default", "external_token").unwrap(),
        None
    );
}

#[tokio::test]
async fn managed_home_recognizes_external_cli_token_stored_encrypted() {
    use crate::acp::cli_credential_lifecycle::{load_file, store_file, CliProvider};
    use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("antigravity-accounts").join("default");
    fs::create_dir_all(&dir).unwrap();
    let backend = std::sync::Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.agy-external-login-{}",
        uuid::Uuid::new_v4().simple()
    );
    let _guard = install_test_backend(
        &namespace,
        std::sync::Arc::clone(&backend) as std::sync::Arc<dyn CredentialBackend>,
    );
    assert!(CliProvider::Antigravity
        .store_keys()
        .contains(&"external_token"));
    let token = "SYNTHETIC_ANTIGRAVITY_EXTERNAL_TOKEN_3e7b";
    store_file(
        CliProvider::Antigravity,
        "default",
        "external_token",
        format!(r#"{{"token":{{"refresh_token":"{token}"}}}}"#).as_bytes(),
    )
    .unwrap();
    let probe = SystemAntigravityLoginProbe;
    assert_eq!(probe.login_status(Some(&dir)).await, Ok(Some(true)));
    assert!(fs::symlink_metadata(
        dir.join(AGENT_DIR)
            .join(EXTERNAL_TOKEN_FILE)
    )
    .is_err());
    probe.logout(Some(&dir)).await.unwrap();
    assert_eq!(probe.login_status(Some(&dir)).await, Ok(Some(false)));
    assert_eq!(
        load_file(CliProvider::Antigravity, "default", "external_token").unwrap(),
        None
    );
}

#[tokio::test]
async fn managed_home_reads_public_email_from_the_stored_id_token() {
    use crate::acp::cli_credential_lifecycle::{store_file, CliProvider};
    use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
    use base64::Engine as _;

    let identity = |email: &str| {
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(br#"{"alg":"none","typ":"JWT"}"#);
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::json!({ "email": email }).to_string());
        format!("{header}.{payload}.sig")
    };
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("antigravity-accounts").join("default");
    fs::create_dir_all(&dir).unwrap();
    let backend = std::sync::Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.agy-identity-{}",
        uuid::Uuid::new_v4().simple()
    );
    let _guard = install_test_backend(
        &namespace,
        std::sync::Arc::clone(&backend) as std::sync::Arc<dyn CredentialBackend>,
    );
    let secret = "SYNTHETIC_AGY_REFRESH_MARKER_91f2";
    store_file(
        CliProvider::Antigravity,
        "default",
        "token",
        serde_json::json!({
            "refresh_token": secret,
            "id_token": identity("person@example.com"),
            "client_id": "client",
            "client_secret": "secret",
            "token_uri": "https://oauth2.googleapis.com/token"
        })
        .to_string()
        .as_bytes(),
    )
    .unwrap();
    let probe = SystemAntigravityLoginProbe;
    assert_eq!(
        probe.account_identity(Some(&dir)).await.as_deref(),
        Some("person@example.com")
    );
    assert_eq!(probe.account_identity(None).await, None);
    assert!(!crate::web::log_capture::logged_lines()
        .join("\n")
        .contains(secret));
}
