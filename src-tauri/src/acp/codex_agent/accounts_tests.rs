use std::sync::Arc;

use super::{CodexAgentService, CodexSignInCheck, FixedLogins};
use crate::acp::codex_accounts::{strip_signed_out_tag, CodexAccountStore};
use crate::acp::codex_agent::{CODEX_ACP_CONFIG_ID, CODEX_CONFIG_ENV, CODEX_HOME_ENV};
use crate::acp::config::AgentConfig;

fn host(signed_out: &[&str]) -> (tempfile::TempDir, CodexAgentService, Arc<FixedLogins>) {
    let root = tempfile::tempdir().unwrap();
    let store = Arc::new(CodexAccountStore::new(
        root.path(),
        root.path().join("shared"),
    ));
    let probe = Arc::new(FixedLogins::new(signed_out));
    let service = CodexAgentService::with_probe(
        Arc::clone(&store),
        probe.clone() as Arc<dyn crate::acp::codex_agent::CodexLoginStatus>,
    );
    (root, service, probe)
}

fn codex_config() -> AgentConfig {
    AgentConfig {
        trusted_base_config_id: None,
        config_id: Some(CODEX_ACP_CONFIG_ID.to_string()),
        name: "Codex".to_string(),
        command: "npx".to_string(),
        args: vec![],
        env: [("OPENAI_API_KEY".to_string(), "sk-test".to_string())]
            .into_iter()
            .collect(),
        allow_terminal: false,
    }
}

#[tokio::test]
async fn the_snapshot_reports_each_home_login_and_no_secret() {
    let (_root, service, _) = host(&["default"]);
    let work = service.insert_profile("Work").unwrap();
    let snapshot = service.profile_list().await.unwrap();
    let text = serde_json::to_string(&snapshot).unwrap();
    assert!(!text.to_ascii_lowercase().contains("token"));
    assert!(!text.contains("sk-"));
    let signed_in = |id: &str| {
        snapshot
            .profiles
            .iter()
            .find(|row| row.id == id)
            .unwrap()
            .signed_in
    };
    assert_eq!(signed_in("default"), Some(false));
    assert_eq!(signed_in(&work.id), Some(true));
    assert!(!snapshot.auto_switch);
}

#[tokio::test]
async fn choosing_a_signed_out_account_leaves_the_store_unchanged() {
    let root = tempfile::tempdir().unwrap();
    let store = Arc::new(CodexAccountStore::new(
        root.path(),
        root.path().join("shared"),
    ));
    let work = store.add("Work").unwrap();
    let service = CodexAgentService::with_probe(
        Arc::clone(&store),
        Arc::new(FixedLogins::new(&[work.id.as_str()]))
            as Arc<dyn crate::acp::codex_agent::CodexLoginStatus>,
    );
    let error = service
        .set_project_account("office", Some(&work.id), None, CodexSignInCheck::Required)
        .await
        .unwrap_err();
    assert_eq!(
        strip_signed_out_tag(&error),
        Some(
            "The Codex account \"Work\" is not signed in. Sign in to it in Settings → Provider, then choose it again."
        )
    );
    assert!(service
        .set_default_account(&work.id, CodexSignInCheck::Required)
        .await
        .unwrap_err()
        .contains("ACP_CODEX_ACCOUNT_SIGNED_OUT"));
    assert!(store.snapshot().unwrap().project_profiles.is_empty());
    assert_eq!(store.snapshot().unwrap().default_account_id, "default");
    assert!(service
        .set_default_account(&work.id, CodexSignInCheck::Skip)
        .await
        .is_ok());
    assert_eq!(store.snapshot().unwrap().default_account_id, work.id);
}

#[tokio::test]
async fn an_expected_account_loses_before_the_sign_in_probe() {
    let (_root, service, _) = host(&[]);
    let work = service.insert_profile("Work").unwrap();
    assert!(service
        .set_project_account(
            "office",
            Some(&work.id),
            Some("default"),
            CodexSignInCheck::Required
        )
        .await
        .unwrap());
    let applied = service
        .set_project_account("office", None, Some("default"), CodexSignInCheck::Required)
        .await
        .unwrap();
    assert!(!applied);
}

#[tokio::test]
async fn remove_signs_out_that_home_then_moves_projects() {
    let (root, service, probe) = host(&[]);
    let work = service.insert_profile("Work").unwrap();
    service
        .set_project_account("office", Some(&work.id), None, CodexSignInCheck::Required)
        .await
        .unwrap();
    let moved = service.remove_account(&work.id).await.unwrap();
    assert_eq!(moved.moved_project_ids, vec!["office".to_string()]);
    assert!(moved.moved_chat_ids.is_empty());
    let logouts = probe.logouts.lock().unwrap().clone();
    assert_eq!(
        logouts[0].as_deref(),
        Some(root.path().join("codex-accounts").join(&work.id).as_path())
    );
    assert!(!service.has_account(&work.id).unwrap());
    assert!(service.remove_account("default").await.is_err());
    assert_eq!(probe.logouts.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn sign_in_spawn_sets_the_account_home_without_a_login_check() {
    let root = tempfile::tempdir().unwrap();
    let store = Arc::new(CodexAccountStore::new(
        root.path(),
        root.path().join("shared"),
    ));
    let work = store.add("Work").unwrap();
    let probe = Arc::new(FixedLogins::new(&[work.id.as_str()]));
    let service = CodexAgentService::with_probe(
        store,
        probe.clone() as Arc<dyn crate::acp::codex_agent::CodexLoginStatus>,
    );
    let mut config = codex_config();
    service
        .prepare_sign_in_config(&mut config, &work.id)
        .await
        .unwrap();
    assert!(probe.logouts.lock().unwrap().is_empty());
    assert!(!config.env.contains_key("OPENAI_API_KEY"));
    let home = config.env.get(CODEX_HOME_ENV).unwrap();
    assert!(home.ends_with(&work.id));
    let home_path = std::path::Path::new(home);
    assert!(home_path.is_dir());
    let account_config = std::fs::read_to_string(home_path.join("config.toml")).unwrap();
    assert!(
        account_config.starts_with("cli_auth_credentials_store = \"file\"\n"),
        "{account_config}"
    );
    let merged: serde_json::Value =
        serde_json::from_str(config.env.get(CODEX_CONFIG_ENV).unwrap()).unwrap();
    assert_eq!(merged["cli_auth_credentials_store"], "file");
    config.config_id = Some("acp-registry:claude-acp".to_string());
    assert!(service
        .prepare_sign_in_config(&mut config, &work.id)
        .await
        .is_err());
}

#[tokio::test]
async fn the_built_in_sign_in_spawn_sets_its_trellis_home_and_strips_keys() {
    let (root, service, _) = host(&["default"]);
    let mut config = codex_config();
    config
        .env
        .insert(CODEX_HOME_ENV.to_string(), "/tmp/other".to_string());
    service
        .prepare_sign_in_config(&mut config, "default")
        .await
        .unwrap();
    let expected = root.path().join("codex-accounts").join("default");
    assert_eq!(
        config.env.get(CODEX_HOME_ENV).map(String::as_str),
        expected.to_str()
    );
    assert!(expected.is_dir());
    let account_config = std::fs::read_to_string(expected.join("config.toml")).unwrap();
    assert!(
        account_config.starts_with("cli_auth_credentials_store = \"file\"\n"),
        "{account_config}"
    );
    let merged: serde_json::Value =
        serde_json::from_str(config.env.get(CODEX_CONFIG_ENV).unwrap()).unwrap();
    assert_eq!(merged["cli_auth_credentials_store"], "file");
    assert!(!config.env.contains_key("OPENAI_API_KEY"));
    assert_eq!(
        config
            .env
            .get(crate::acp::codex_agent::STRIP_CODEX_API_CREDENTIALS)
            .map(String::as_str),
        Some("1")
    );
}

#[tokio::test]
async fn switching_accounts_uses_distinct_forced_file_configs_and_homes() {
    let root = tempfile::tempdir().unwrap();
    let shared = root.path().join("shared");
    std::fs::create_dir_all(&shared).unwrap();
    let shared_provider_secret = "SYNTHETIC_SWITCH_PROVIDER_BEARER_8a1f";
    let shared_mcp_secret = "SYNTHETIC_SWITCH_MCP_ENV_0c73";
    let shared_config = format!(
        "model = \"shared-model\"\n\
cli_auth_credentials_store = \"auto\"\n\
[model_providers.external]\n\
http_headers = {{ Authorization = \"Bearer {shared_provider_secret}\" }}\n\
[mcp_servers.external]\n\
env = {{ API_TOKEN = \"{shared_mcp_secret}\" }}\n"
    );
    std::fs::write(shared.join("config.toml"), &shared_config).unwrap();
    let store = Arc::new(CodexAccountStore::new(
        &root.path().join("state"),
        shared.clone(),
    ));
    let work = store.add("Work").unwrap();
    let spare = store.add("Spare").unwrap();
    let service = CodexAgentService::with_probe(
        Arc::clone(&store),
        Arc::new(FixedLogins::new(&[])) as Arc<dyn crate::acp::codex_agent::CodexLoginStatus>,
    );

    let mut first = codex_config();
    service
        .prepare_managed_config_for_project(&mut first, None)
        .await
        .unwrap();
    let default_home = first.env.get(CODEX_HOME_ENV).unwrap().clone();
    assert!(default_home.ends_with("default"));
    let default_text =
        std::fs::read_to_string(std::path::Path::new(&default_home).join("config.toml")).unwrap();
    assert_eq!(default_text, "cli_auth_credentials_store = \"file\"\n");

    service
        .set_project_account("office", Some(&work.id), None, CodexSignInCheck::Required)
        .await
        .unwrap();
    let mut second = codex_config();
    service
        .prepare_managed_config_for_project(&mut second, Some("office"))
        .await
        .unwrap();
    let work_home = second.env.get(CODEX_HOME_ENV).unwrap().clone();
    assert!(work_home.ends_with(&work.id));
    assert_ne!(work_home, default_home);

    service
        .set_project_account("office", Some(&spare.id), None, CodexSignInCheck::Required)
        .await
        .unwrap();
    let mut third = codex_config();
    service
        .prepare_managed_config_for_project(&mut third, Some("office"))
        .await
        .unwrap();
    let spare_home = third.env.get(CODEX_HOME_ENV).unwrap().clone();
    assert!(spare_home.ends_with(&spare.id));
    assert_ne!(spare_home, work_home);
    for home in [&default_home, &work_home, &spare_home] {
        let home_path = std::path::Path::new(home);
        let text = std::fs::read_to_string(home_path.join("config.toml")).unwrap();
        assert_eq!(text, "cli_auth_credentials_store = \"file\"\n");
        assert!(!home_path.join(".trellis-codex-config.v1").exists());
        for secret in [shared_provider_secret, shared_mcp_secret] {
            assert!(!text.contains(secret));
        }
    }
    // Switching never rewrites the shared user config or copies its secrets.
    assert_eq!(
        std::fs::read_to_string(shared.join("config.toml")).unwrap(),
        shared_config
    );
    let logs = crate::web::log_capture::logged_lines().join("\n");
    for secret in [shared_provider_secret, shared_mcp_secret] {
        assert!(!logs.contains(secret), "external secret was logged");
    }
}

#[tokio::test]
async fn removing_an_account_removes_its_forced_config_but_not_shared_config() {
    let root = tempfile::tempdir().unwrap();
    let shared = root.path().join("shared");
    std::fs::create_dir_all(&shared).unwrap();
    let shared_config = "model = \"shared-model\"\ncli_auth_credentials_store = \"auto\"\n[mcp_servers.external]\nenv = { API_TOKEN = \"SYNTHETIC_REMOVE_MCP_SECRET_6d2e\" }\n";
    std::fs::write(shared.join("config.toml"), shared_config).unwrap();
    let store = Arc::new(CodexAccountStore::new(
        &root.path().join("state"),
        shared.clone(),
    ));
    let work = store.add("Work").unwrap();
    let dir = store.prepare_config_dir(&work.id).unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.join("config.toml")).unwrap(),
        "cli_auth_credentials_store = \"file\"\n"
    );
    let service = CodexAgentService::with_probe(
        Arc::clone(&store),
        Arc::new(FixedLogins::new(&[])) as Arc<dyn crate::acp::codex_agent::CodexLoginStatus>,
    );
    service.remove_account(&work.id).await.unwrap();
    assert!(!dir.exists());
    assert!(shared.join("config.toml").is_file());
    assert_eq!(
        std::fs::read_to_string(shared.join("config.toml")).unwrap(),
        shared_config
    );
}

#[tokio::test]
async fn login_probe_refresh_logout_and_failure_paths_never_copy_or_log_external_secrets() {
    use crate::acp::cli_credential_lifecycle::{acquire, load_file, store_file, CliProvider};
    use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};

    let root = tempfile::tempdir().unwrap();
    let shared = root.path().join("shared");
    std::fs::create_dir_all(&shared).unwrap();
    let provider_secret = "SYNTHETIC_FLOW_PROVIDER_BEARER_4e9a";
    let mcp_env_secret = "SYNTHETIC_FLOW_MCP_ENV_2c7d";
    let mcp_header_secret = "SYNTHETIC_FLOW_MCP_HEADER_8b1e";
    let shared_config = format!(
        "model = \"external-model\"\n\
cli_auth_credentials_store = \"auto\"\n\
[model_providers.external]\n\
base_url = \"https://example.invalid/v1\"\n\
http_headers = {{ Authorization = \"Bearer {provider_secret}\" }}\n\
[mcp_servers.external]\n\
env = {{ API_TOKEN = \"{mcp_env_secret}\" }}\n\
http_headers = {{ Authorization = \"Bearer {mcp_header_secret}\" }}\n"
    );
    std::fs::write(shared.join("config.toml"), &shared_config).unwrap();
    let store = Arc::new(CodexAccountStore::new(
        &root.path().join("state"),
        shared.clone(),
    ));
    let work = store.add("Work").unwrap();
    store
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let service = CodexAgentService::with_probe(
        Arc::clone(&store),
        Arc::new(FixedLogins::new(&[])) as Arc<dyn crate::acp::codex_agent::CodexLoginStatus>,
    );
    let backend = Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.codex-flow-{}",
        uuid::Uuid::new_v4().simple()
    );
    let _guard = install_test_backend(
        &namespace,
        Arc::clone(&backend) as Arc<dyn CredentialBackend>,
    );

    // Probe path (profile list) and managed launch/sign-in preparation.
    service.profile_list().await.unwrap();
    let mut launch = codex_config();
    service
        .prepare_managed_config_for_project(&mut launch, Some("office"))
        .await
        .unwrap();
    let home = launch.env.get(CODEX_HOME_ENV).unwrap().clone();
    let home_path = std::path::PathBuf::from(&home);
    let mut sign_in = codex_config();
    service
        .prepare_sign_in_config(&mut sign_in, &work.id)
        .await
        .unwrap();
    assert_eq!(
        sign_in.env.get(CODEX_HOME_ENV).unwrap(),
        &home,
        "launch and sign-in use the same Trellis-owned Account home"
    );

    let initial =
        r#"{"tokens":{"refresh_token":"SYNTHETIC_FLOW_TOKEN_INITIAL_7a2c"}}"#;
    store_file(CliProvider::Codex, &work.id, "auth", initial.as_bytes()).unwrap();
    let refreshed =
        r#"{"tokens":{"refresh_token":"SYNTHETIC_FLOW_TOKEN_REFRESHED_5f18"}}"#;
    let status = crate::acp::commands::codex_login_status(Some(home.clone()), None, None).await;
    assert_eq!(status, crate::acp::commands::CodexLoginProbe::SignedIn);
    assert!(
        std::fs::symlink_metadata(home_path.join("auth.json")).is_err(),
        "the managed login probe reads the encrypted store, not a plaintext file"
    );

    // Refresh path: an active lease materializes auth.json, the CLI refreshes
    // it, and release captures the refreshed token encrypted and cleans up.
    let lease = acquire(CliProvider::Codex, &work.id, &home_path).unwrap();
    assert!(home_path.join("auth.json").is_file());
    std::fs::write(home_path.join("auth.json"), refreshed.as_bytes()).unwrap();
    drop(lease);
    assert_eq!(
        load_file(CliProvider::Codex, &work.id, "auth").unwrap(),
        Some(refreshed.as_bytes().to_vec())
    );
    assert!(std::fs::symlink_metadata(home_path.join("auth.json")).is_err());

    // Logout path clears the encrypted login and the materialized file.
    crate::acp::commands::codex_logout(Some(home.clone()))
        .await
        .unwrap();
    assert_eq!(
        load_file(CliProvider::Codex, &work.id, "auth").unwrap(),
        None
    );
    assert_eq!(
        crate::acp::commands::codex_login_status(Some(home.clone()), None, None).await,
        crate::acp::commands::CodexLoginProbe::SignedOut
    );

    // Failure path: an un-preparable managed config fails closed before env
    // mutation and never copies or logs external secrets.
    std::fs::remove_file(home_path.join("config.toml")).unwrap();
    std::fs::create_dir_all(home_path.join("config.toml")).unwrap();
    let mut failed = codex_config();
    let error = service
        .prepare_managed_config_for_project(&mut failed, Some("office"))
        .await
        .unwrap_err();
    assert_eq!(error, crate::acp::codex_accounts::MANAGED_CONFIG_ERROR);
    assert!(!failed.env.contains_key(CODEX_HOME_ENV));
    assert!(!failed.env.contains_key(CODEX_CONFIG_ENV));
    assert_eq!(
        failed.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-test")
    );

    // No managed Account file (config, sidecar, auth) or log carries an
    // external shared-config secret.
    let secrets = [provider_secret, mcp_env_secret, mcp_header_secret];
    let logs = crate::web::log_capture::logged_lines().join("\n");
    for secret in secrets {
        assert!(!logs.contains(secret), "external secret was logged");
    }
    let Ok(entries) = std::fs::read_dir(&home_path) else {
        panic!("account dir readable");
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.is_file() {
            let bytes = std::fs::read(&path).unwrap_or_default();
            let text = String::from_utf8_lossy(&bytes);
            for secret in secrets {
                assert!(
                    !text.contains(secret),
                    "external secret leaked into {}",
                    path.display()
                );
            }
        }
    }
    assert!(!home_path.join(".trellis-codex-config.v1").exists());
    assert_eq!(
        std::fs::read_to_string(shared.join("config.toml")).unwrap(),
        shared_config,
        "external shared config is never modified"
    );
    assert!(
        backend.entries().is_empty(),
        "logout removed encrypted login"
    );
    let calls = backend.calls();
    assert!(!calls.is_empty());
    let expected_service = format!("{namespace}.credentials");
    for call in calls {
        assert_eq!(call.service, expected_service, "{call:?}");
        assert!(call.account.starts_with("trellis:codex:"), "{call:?}");
        assert_ne!(call.service, "Codex Auth", "{call:?}");
    }
}

#[tokio::test]
async fn sign_in_refuses_a_managed_config_that_cannot_force_file_storage() {
    let (root, service, _) = host(&[]);
    let dir = root.path().join("codex-accounts").join("default");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::create_dir_all(dir.join("config.toml")).unwrap();
    let mut config = codex_config();
    let error = service
        .prepare_sign_in_config(&mut config, "default")
        .await
        .unwrap_err();
    assert_eq!(error, crate::acp::codex_accounts::MANAGED_CONFIG_ERROR);
    assert!(!config.env.contains_key(CODEX_HOME_ENV));
    assert!(!config.env.contains_key(CODEX_CONFIG_ENV));
    assert_eq!(
        config.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-test")
    );
}

#[test]
fn a_missing_account_cannot_start_a_terminal_login() {
    let (_root, service, _) = host(&[]);
    let error = service.run_account_cli_login("ffff").unwrap_err();
    assert_eq!(error, "That Codex account does not exist");
}

#[test]
fn a_terminal_login_refuses_a_managed_config_that_cannot_force_file_storage() {
    let (root, service, _) = host(&[]);
    let dir = root.path().join("codex-accounts").join("default");
    std::fs::create_dir_all(dir.join("config.toml")).unwrap();
    let error = service.run_account_cli_login("default").unwrap_err();
    assert_eq!(error, crate::acp::codex_accounts::MANAGED_CONFIG_ERROR);
}

struct FlipDefault {
    store: Arc<CodexAccountStore>,
    flipped: std::sync::atomic::AtomicBool,
}

#[async_trait::async_trait]
impl crate::acp::codex_agent::CodexLoginStatus for FlipDefault {
    async fn login_status(
        &self,
        _codex_home: Option<&std::path::Path>,
        _codex_bin: Option<&str>,
        _project_path: Option<&str>,
    ) -> Result<Option<bool>, String> {
        if !self.flipped.swap(true, std::sync::atomic::Ordering::SeqCst) {
            let other = self.store.add("Other").unwrap();
            self.store.set_default(&other.id).unwrap();
        }
        Ok(Some(true))
    }
}

#[tokio::test]
async fn following_the_default_refuses_when_it_changes_during_the_check() {
    let root = tempfile::tempdir().unwrap();
    let store = Arc::new(CodexAccountStore::new(
        root.path(),
        root.path().join("shared"),
    ));
    let work = store.add("Work").unwrap();
    store
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let service = CodexAgentService::with_probe(
        Arc::clone(&store),
        Arc::new(FlipDefault {
            store: Arc::clone(&store),
            flipped: std::sync::atomic::AtomicBool::new(false),
        }),
    );
    let error = service
        .set_project_account("office", None, None, CodexSignInCheck::Required)
        .await
        .unwrap_err();
    assert!(
        error.contains("changed while its sign-in was checked"),
        "{error}"
    );
    let snapshot = store.snapshot().unwrap();
    assert_eq!(
        snapshot.project_profiles.get("office").map(String::as_str),
        Some(work.id.as_str())
    );
}

#[test]
fn device_login_args_are_chatgpt_only() {
    assert_eq!(
        crate::acp::commands::CODEX_DEVICE_LOGIN_ARGS,
        &["login", "--device-auth"][..]
    );
}

#[test]
fn system_uses_the_explicit_host_state_directory_for_codex_accounts() {
    let root = tempfile::tempdir().unwrap();
    let state_dir = root.path().join("app-data");
    std::fs::create_dir_all(&state_dir).unwrap();
    let service = CodexAgentService::system(state_dir.clone());
    assert_eq!(service.state_dir(), Some(state_dir.as_path()));
    assert!(
        !state_dir.join("acp-registry-binaries").exists(),
        "the account store state dir is the explicit app-data dir, not an ACP install root"
    );
}

struct ToggleLogin(std::sync::atomic::AtomicBool);

#[async_trait::async_trait]
impl crate::acp::codex_agent::CodexLoginStatus for ToggleLogin {
    async fn login_status(
        &self,
        _codex_home: Option<&std::path::Path>,
        _codex_bin: Option<&str>,
        _project_path: Option<&str>,
    ) -> Result<Option<bool>, String> {
        Ok(Some(self.0.load(std::sync::atomic::Ordering::SeqCst)))
    }
}

#[tokio::test]
async fn a_logged_in_default_account_takes_the_email_from_the_id_token_and_respects_a_rename()
{
    use crate::acp::cli_credential_lifecycle::{delete_file, store_file, CliProvider};
    use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
    use base64::Engine as _;

    let jwt = |email: &str| {
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(br#"{"alg":"none","typ":"JWT"}"#);
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::json!({ "email": email }).to_string());
        format!("{header}.{payload}.sig")
    };
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    let store = Arc::new(CodexAccountStore::new(&state, root.path().join("shared")));
    let probe = Arc::new(ToggleLogin(std::sync::atomic::AtomicBool::new(true)));
    let service = CodexAgentService::with_probe(
        Arc::clone(&store),
        probe as Arc<dyn crate::acp::codex_agent::CodexLoginStatus>,
    );
    let backend = Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.codex-name-{}",
        uuid::Uuid::new_v4().simple()
    );
    let _guard = install_test_backend(
        &namespace,
        Arc::clone(&backend) as Arc<dyn CredentialBackend>,
    );
    let secret = "CODEX_REFRESH_SECRET_MARKER_7f2a";
    let auth = serde_json::json!({
        "tokens": {
            "id_token": jwt("person@example.com"),
            "refresh_token": secret
        }
    })
    .to_string();
    store_file(CliProvider::Codex, "default", "auth", auth.as_bytes()).unwrap();

    let snapshot = service.profile_list().await.unwrap();
    let builtin = snapshot
        .profiles
        .iter()
        .find(|row| row.id == "default")
        .unwrap();
    assert_eq!(builtin.name, "person@example.com");
    assert!(builtin.builtin);
    assert_eq!(builtin.signed_in, Some(true));
    assert!(!crate::web::log_capture::logged_lines()
        .join("\n")
        .contains(secret));

    service.rename_account("default", "My Codex").unwrap();
    let auth = serde_json::json!({
        "tokens": { "id_token": jwt("other@example.com"), "refresh_token": secret }
    })
    .to_string();
    store_file(CliProvider::Codex, "default", "auth", auth.as_bytes()).unwrap();
    let snapshot = service.profile_list().await.unwrap();
    let builtin = snapshot
        .profiles
        .iter()
        .find(|row| row.id == "default")
        .unwrap();
    assert_eq!(builtin.name, "My Codex");

    // A fresh, automatically named default Account returns to "Default" when
    // it is signed out.
    let fresh = tempfile::tempdir().unwrap();
    let fresh_store = Arc::new(CodexAccountStore::new(
        &fresh.path().join("state"),
        fresh.path().join("shared"),
    ));
    let fresh_probe = Arc::new(ToggleLogin(std::sync::atomic::AtomicBool::new(true)));
    let fresh_service = CodexAgentService::with_probe(
        Arc::clone(&fresh_store),
        fresh_probe.clone() as Arc<dyn crate::acp::codex_agent::CodexLoginStatus>,
    );
    store_file(CliProvider::Codex, "default", "auth", auth.as_bytes()).unwrap();
    let snapshot = fresh_service.profile_list().await.unwrap();
    assert_eq!(snapshot.profiles[0].name, "other@example.com");
    fresh_probe
        .0
        .store(false, std::sync::atomic::Ordering::SeqCst);
    // The fresh Store uses its own encrypted entry; clear the shared test
    // credential so the probe's signed-out state is consistent.
    delete_file(CliProvider::Codex, "default", "auth").unwrap();
    let snapshot = fresh_service.profile_list().await.unwrap();
    assert_eq!(snapshot.profiles[0].signed_in, Some(false));
    assert_eq!(snapshot.profiles[0].name, "Default");
}
