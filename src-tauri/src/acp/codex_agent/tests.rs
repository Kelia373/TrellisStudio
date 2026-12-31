use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::{
    effective_home, merged_codex_config_env, CodexAgentService, CodexLaunchAuth, HomeSource,
    CODEX_ACP_CONFIG_ID, CODEX_CONFIG_ENV, CODEX_HOME_ENV, STRIP_CODEX_API_CREDENTIALS,
};
use crate::acp::claude_agent::LaunchChat;
use crate::acp::codex_accounts::{strip_signed_out_tag, CodexAccountStore};
use crate::acp::config::AgentConfig;
use crate::acp::config::SessionId;

/// Records each probed home. A home equal to `signed_out` reports signed out.
struct RecordingProbe {
    probed: parking_lot::Mutex<Vec<Option<PathBuf>>>,
    bins: parking_lot::Mutex<Vec<Option<String>>>,
    paths: parking_lot::Mutex<Vec<Option<String>>>,
    signed_out: Option<PathBuf>,
    /// The host home (`None`) reports signed out.
    host_signed_out: bool,
    /// The probe cannot run the Codex CLI.
    unavailable: bool,
    /// When set, the probe checks the directory already exists.
    require_dir: bool,
}

#[async_trait::async_trait]
impl super::CodexLoginStatus for RecordingProbe {
    async fn login_status(
        &self,
        codex_home: Option<&Path>,
        codex_bin: Option<&str>,
        project_path: Option<&str>,
    ) -> Result<Option<bool>, String> {
        self.bins.lock().push(codex_bin.map(str::to_string));
        self.paths.lock().push(project_path.map(str::to_string));
        if self.require_dir {
            let dir = codex_home.expect("a created home");
            assert!(dir.is_dir(), "Codex home must exist before the login probe");
        }
        self.probed.lock().push(codex_home.map(Path::to_path_buf));
        if self.unavailable {
            return Ok(None);
        }
        let signed_out = match codex_home {
            None => self.host_signed_out,
            Some(dir) => self.signed_out.as_deref() == Some(dir),
        };
        Ok(Some(!signed_out))
    }
}

struct Host {
    root: tempfile::TempDir,
    service: CodexAgentService,
    accounts: Arc<CodexAccountStore>,
    runtime: Arc<RecordingProbe>,
}

fn host(signed_out: impl FnOnce(&CodexAccountStore) -> Option<PathBuf>) -> Host {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    let accounts = Arc::new(CodexAccountStore::new(&state, root.path().join("shared")));
    let runtime = Arc::new(RecordingProbe {
        probed: parking_lot::Mutex::new(Vec::new()),
        signed_out: signed_out(&accounts),
        bins: parking_lot::Mutex::new(Vec::new()),
        paths: parking_lot::Mutex::new(Vec::new()),
        host_signed_out: false,
        unavailable: false,
        require_dir: false,
    });
    let service = CodexAgentService::with_probe(Arc::clone(&accounts), runtime.clone());
    Host {
        root,
        service,
        accounts,
        runtime,
    }
}

fn managed() -> AgentConfig {
    AgentConfig {
        trusted_base_config_id: None,
        config_id: Some(CODEX_ACP_CONFIG_ID.to_string()),
        name: "Codex".to_string(),
        command: "npx".to_string(),
        args: vec![
            "-y".to_string(),
            "@agentclientprotocol/codex-acp@1.12.0".to_string(),
        ],
        env: HashMap::from([
            ("OPENAI_API_KEY".to_string(), "sk-test".to_string()),
            ("CODEX_ACCESS_TOKEN".to_string(), "token-test".to_string()),
        ]),
        allow_terminal: false,
    }
}

fn with_home(dir: &str) -> AgentConfig {
    let mut config = managed();
    config
        .env
        .insert(CODEX_HOME_ENV.to_string(), dir.to_string());
    config
}

#[tokio::test]
async fn a_project_account_exports_its_home_strips_keys_and_probes_that_login() {
    let h = host(|_| None);
    let work = h.accounts.add("Work").unwrap();
    h.accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let dir = h.accounts.config_dir(&work.id).unwrap();

    let mut config = managed();
    assert!(h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert_eq!(
        config.env.get(CODEX_HOME_ENV).map(String::as_str),
        dir.to_str()
    );
    assert!(!config.env.contains_key("OPENAI_API_KEY"));
    assert!(!config.env.contains_key("CODEX_ACCESS_TOKEN"));
    assert_eq!(
        config
            .env
            .get(STRIP_CODEX_API_CREDENTIALS)
            .map(String::as_str),
        Some("1")
    );
    assert_eq!(h.runtime.probed.lock().as_slice(), &[Some(dir.clone())]);
    assert!(dir.join("sessions").is_dir());
}

#[tokio::test]
async fn a_chat_exports_its_own_home_and_a_sibling_keeps_the_project_home() {
    let h = host(|_| None);
    let work = h.accounts.add("Work").unwrap();
    let spare = h.accounts.add("Spare").unwrap();
    h.accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    h.accounts
        .set_chat_account("office", "chat-1", Some(&spare.id), None)
        .unwrap();
    let spare_dir = h.accounts.config_dir(&spare.id).unwrap();
    let work_dir = h.accounts.config_dir(&work.id).unwrap();

    let mut own = managed();
    let auth = h
        .service
        .prepare_managed_launch(
            &mut own,
            Some("office"),
            &LaunchChat::Existing(SessionId("chat-1".to_string())),
        )
        .await
        .unwrap();
    assert_eq!(auth, CodexLaunchAuth::Account(spare.id.clone()));
    assert_eq!(
        own.env.get(CODEX_HOME_ENV).map(String::as_str),
        spare_dir.to_str()
    );

    let mut follow = managed();
    h.service
        .prepare_managed_launch(
            &mut follow,
            Some("office"),
            &LaunchChat::Existing(SessionId("chat-2".to_string())),
        )
        .await
        .unwrap();
    assert_eq!(
        follow.env.get(CODEX_HOME_ENV).map(String::as_str),
        work_dir.to_str()
    );
}

#[tokio::test]
async fn the_builtin_account_uses_its_trellis_home_strips_keys_and_checks_login() {
    let h = host(|_| None);
    let default_dir = h.accounts.ensure_config_dir("default").unwrap();
    let mut config = with_home("relative/home");
    assert!(h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert_eq!(
        config.env.get(CODEX_HOME_ENV).map(String::as_str),
        default_dir.to_str()
    );
    assert!(!config.env.contains_key("OPENAI_API_KEY"));
    assert!(!config.env.contains_key("CODEX_ACCESS_TOKEN"));
    assert_eq!(
        config
            .env
            .get(STRIP_CODEX_API_CREDENTIALS)
            .map(String::as_str),
        Some("1")
    );
    assert_eq!(h.runtime.probed.lock().as_slice(), &[Some(default_dir)]);
}

#[tokio::test]
async fn a_signed_out_project_account_names_the_account_and_leaves_env_unchanged() {
    let h = host(|accounts| {
        let work = accounts.add("Work").unwrap();
        accounts
            .set_project_account("office", Some(&work.id), None)
            .unwrap();
        accounts.config_dir(&work.id)
    });
    let mut config = managed();
    let error = h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap_err();
    assert_eq!(
        strip_signed_out_tag(&error),
        Some(
            "The Codex account \"Work\" is not signed in. Run `codex login` for that account, then retry."
        )
    );
    assert!(!config.env.contains_key(CODEX_HOME_ENV));
    assert_eq!(
        config.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-test")
    );
}

#[tokio::test]
async fn a_project_env_home_overrides_the_linked_account() {
    let h = host(|_| None);
    let work = h.accounts.add("Work").unwrap();
    h.accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let override_home = h.root.path().join("codex-work-home");
    let mut config = with_home(override_home.to_str().unwrap());
    assert!(h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert_eq!(
        config.env.get(CODEX_HOME_ENV).map(String::as_str),
        override_home.to_str()
    );
    assert_eq!(h.runtime.probed.lock().as_slice(), &[Some(override_home)]);
    assert!(!config.env.contains_key("OPENAI_API_KEY"));
    assert!(!config.env.contains_key("CODEX_ACCESS_TOKEN"));
}

#[tokio::test]
async fn a_signed_out_project_env_home_names_the_project_env() {
    let root = tempfile::tempdir().unwrap();
    let override_home = root.path().join("codex-signed-out-home");
    let h = host(|_| Some(override_home.clone()));
    let mut config = with_home(override_home.to_str().unwrap());
    let error = h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap_err();
    assert_eq!(
        strip_signed_out_tag(&error),
        Some("The Codex profile set by CODEX_HOME in the project environment is not signed in. Run `codex login` with that CODEX_HOME, then retry.")
    );
}

#[tokio::test]
async fn a_relative_project_env_home_falls_back_to_the_account_dir() {
    let h = host(|_| None);
    let work = h.accounts.add("Work").unwrap();
    h.accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let account_dir = h.accounts.config_dir(&work.id).unwrap();
    let mut config = with_home("relative/dir");
    assert!(h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert_eq!(
        config.env.get(CODEX_HOME_ENV).map(String::as_str),
        account_dir.to_str()
    );
    assert_eq!(h.runtime.probed.lock().as_slice(), &[Some(account_dir)]);
}

#[tokio::test]
async fn the_home_directory_exists_before_the_login_probe() {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    let accounts = Arc::new(CodexAccountStore::new(&state, root.path().join("shared")));
    let runtime = Arc::new(RecordingProbe {
        probed: parking_lot::Mutex::new(Vec::new()),
        signed_out: None,
        bins: parking_lot::Mutex::new(Vec::new()),
        paths: parking_lot::Mutex::new(Vec::new()),
        host_signed_out: false,
        unavailable: false,
        require_dir: true,
    });
    let service = CodexAgentService::with_probe(accounts, runtime);
    let home = root.path().join("brand-new-home");
    assert!(!home.exists());
    let mut config = with_home(home.to_str().unwrap());
    assert!(service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert!(home.is_dir());
}

#[test]
fn a_tilde_project_env_home_resolves_under_home() {
    let home = std::env::temp_dir().join("home-of-me");
    let env = HashMap::from([(CODEX_HOME_ENV.to_string(), "~/.codex-work".to_string())]);
    let (dir, source) = effective_home(&env, None, Some(&home));
    assert_eq!(dir, Some(home.join(".codex-work")));
    assert_eq!(source, HomeSource::ProjectEnv);
    let env = HashMap::from([(CODEX_HOME_ENV.to_string(), "~".to_string())]);
    let (dir, _) = effective_home(&env, None, Some(&home));
    assert_eq!(dir, Some(home));
}

#[test]
fn a_tilde_project_env_home_without_a_home_is_ignored() {
    let env = HashMap::from([(CODEX_HOME_ENV.to_string(), "~/.codex-work".to_string())]);
    let (dir, source) = effective_home(&env, None, None);
    assert_eq!(dir, None);
    assert_eq!(source, HomeSource::Host);
}

#[tokio::test]
async fn a_signed_out_builtin_account_is_rejected_not_bypassed() {
    let h = host(|accounts| accounts.config_dir("default"));
    let runtime = Arc::clone(&h.runtime);
    let mut config = managed();
    let error = h
        .service
        .prepare_managed_config_for_project(&mut config, None)
        .await
        .unwrap_err();
    assert_eq!(
        strip_signed_out_tag(&error),
        Some(
            "The Codex account \"Default\" is not signed in. Run `codex login` for that account, then retry."
        )
    );
    assert!(!config.env.contains_key(CODEX_HOME_ENV));
    assert_eq!(
        config.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-test")
    );
    assert_eq!(
        runtime.probed.lock().as_slice(),
        &[h.accounts.config_dir("default")]
    );
}

#[tokio::test]
async fn a_missing_cli_for_a_linked_account_is_not_a_signed_out_error() {
    let root = tempfile::tempdir().unwrap();
    let accounts = Arc::new(CodexAccountStore::new(
        &root.path().join("state"),
        root.path().join("shared"),
    ));
    let work = accounts.add("Work").unwrap();
    accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let runtime = Arc::new(RecordingProbe {
        probed: parking_lot::Mutex::new(Vec::new()),
        signed_out: None,
        bins: parking_lot::Mutex::new(Vec::new()),
        paths: parking_lot::Mutex::new(Vec::new()),
        host_signed_out: false,
        unavailable: true,
        require_dir: false,
    });
    let service = CodexAgentService::with_probe(Arc::clone(&accounts), runtime);
    let mut config = managed();
    let error = service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap_err();
    assert!(
        strip_signed_out_tag(&error).is_none(),
        "a missing CLI must not look like a signed-out account: {error}"
    );
    assert!(
        error.contains("not installed") || error.contains("not on PATH"),
        "{error}"
    );
}

#[test]
fn merged_codex_config_preserves_user_keys_and_forces_file_store() {
    let env = HashMap::from([(
        CODEX_CONFIG_ENV.to_string(),
        r#"{"model":"gpt-user","cli_auth_credentials_store":"keyring","features":{"x":true}}"#
            .to_string(),
    )]);
    let merged = merged_codex_config_env(&env).unwrap();
    let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(value["model"], "gpt-user");
    assert_eq!(value["features"]["x"], true);
    assert_eq!(value["cli_auth_credentials_store"], "file");

    // A lowercase explicit env variant is replaced by the canonical name.
    let lowercase = HashMap::from([("codex_config".to_string(), r#"{"model":"old"}"#.to_string())]);
    let merged = merged_codex_config_env(&lowercase).unwrap();
    let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(value["model"], "old");
    assert_eq!(value["cli_auth_credentials_store"], "file");

    // No explicit env produces only the forced key.
    let empty = merged_codex_config_env(&HashMap::new()).unwrap();
    let value: serde_json::Value = serde_json::from_str(&empty).unwrap();
    assert_eq!(value.as_object().unwrap().len(), 1);
    assert_eq!(value["cli_auth_credentials_store"], "file");

    let invalid = HashMap::from([(CODEX_CONFIG_ENV.to_string(), "not json".to_string())]);
    assert!(merged_codex_config_env(&invalid).is_err());
    let array = HashMap::from([(CODEX_CONFIG_ENV.to_string(), "[]".to_string())]);
    assert!(merged_codex_config_env(&array).is_err());
    let conflict = HashMap::from([(
        CODEX_CONFIG_ENV.to_string(),
        r#"{"cli_auth_credentials_store.mode":"keyring"}"#.to_string(),
    )]);
    assert!(merged_codex_config_env(&conflict).is_err());
}

#[test]
fn an_inherited_codex_config_is_overridden_not_merged_or_passed_to_the_child() {
    use agent_client_protocol::schema::v1::EnvVariable;

    let inherited_secret = "SYNTHETIC_INHERITED_CODEX_CONFIG_SECRET_3e2a";
    let mut config_env = HashMap::new();
    super::apply_managed_codex_config(&mut config_env).unwrap();
    let value: serde_json::Value =
        serde_json::from_str(config_env.get(CODEX_CONFIG_ENV).unwrap()).unwrap();
    assert_eq!(value["cli_auth_credentials_store"], "file");
    assert_eq!(value.as_object().unwrap().len(), 1);

    let env_vars: Vec<EnvVariable> = config_env
        .iter()
        .map(|(key, value)| EnvVariable::new(key.clone(), value.clone()))
        .collect();
    let mut command = std::process::Command::new("fake-codex");
    command.env(
        CODEX_CONFIG_ENV,
        format!(r#"{{"inherited":"{inherited_secret}"}}"#),
    );
    crate::acp::agent_process::apply_stdio_env(&mut command, &env_vars);
    let child_values: Vec<String> = command
        .get_envs()
        .filter(|(key, _)| key.eq_ignore_ascii_case(CODEX_CONFIG_ENV))
        .filter_map(|(_, value)| value.map(|v| v.to_string_lossy().into_owned()))
        .collect();
    assert_eq!(child_values.len(), 1, "{child_values:?}");
    assert!(
        !child_values[0].contains(inherited_secret),
        "inherited CODEX_CONFIG leaked to child: {}",
        child_values[0]
    );
    let child: serde_json::Value = serde_json::from_str(&child_values[0]).unwrap();
    assert_eq!(child["cli_auth_credentials_store"], "file");
    assert_eq!(child.as_object().unwrap().len(), 1);
}

#[tokio::test]
async fn a_managed_account_forces_file_storage_and_preserves_existing_codex_config() {
    let root = tempfile::tempdir().unwrap();
    let shared = root.path().join("shared");
    std::fs::create_dir_all(&shared).unwrap();
    let provider_secret = "SYNTHETIC_SHARED_PROVIDER_BEARER_52ad";
    let mcp_env_secret = "SYNTHETIC_SHARED_MCP_ENV_7b31";
    let mcp_header_secret = "SYNTHETIC_SHARED_MCP_HEADER_9c46";
    let shared_config = format!(
        "model = \"shared-model\"\n\
cli_auth_credentials_store = \"keyring\"\n\
[model_providers.external]\n\
base_url = \"https://example.invalid/v1\"\n\
http_headers = {{ Authorization = \"Bearer {provider_secret}\" }}\n\
[mcp_servers.external]\n\
env = {{ API_TOKEN = \"{mcp_env_secret}\" }}\n\
http_headers = {{ Authorization = \"Bearer {mcp_header_secret}\" }}\n"
    );
    std::fs::write(shared.join("config.toml"), &shared_config).unwrap();
    let state = root.path().join("state");
    let accounts = Arc::new(CodexAccountStore::new(&state, shared.clone()));
    let work = accounts.add("Work").unwrap();
    accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let runtime = Arc::new(RecordingProbe {
        probed: parking_lot::Mutex::new(Vec::new()),
        signed_out: None,
        bins: parking_lot::Mutex::new(Vec::new()),
        paths: parking_lot::Mutex::new(Vec::new()),
        host_signed_out: false,
        unavailable: false,
        require_dir: false,
    });
    let service = CodexAgentService::with_probe(Arc::clone(&accounts), runtime);
    let mut config = managed();
    config.env.insert(
        CODEX_CONFIG_ENV.to_string(),
        r#"{"model":"session-model","features":{"plan":true},"cli_auth_credentials_store":"keyring"}"#
            .to_string(),
    );
    service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap();
    let home = config.env.get(CODEX_HOME_ENV).unwrap();
    let home_path = Path::new(home);
    let account_config = std::fs::read_to_string(home_path.join("config.toml")).unwrap();
    assert_eq!(account_config, "cli_auth_credentials_store = \"file\"\n");
    assert!(!home_path.join(".trellis-codex-config.v1").exists());
    for secret in [provider_secret, mcp_env_secret, mcp_header_secret] {
        assert!(!account_config.contains(secret));
        let held = std::fs::read_to_string(home_path.join("config.toml")).unwrap();
        assert!(!held.contains(secret));
    }
    assert_eq!(
        std::fs::read_to_string(shared.join("config.toml")).unwrap(),
        shared_config,
        "the shared user config is never modified"
    );
    let merged: serde_json::Value =
        serde_json::from_str(config.env.get(CODEX_CONFIG_ENV).unwrap()).unwrap();
    assert_eq!(merged["model"], "session-model");
    assert_eq!(merged["features"]["plan"], true);
    assert_eq!(merged["cli_auth_credentials_store"], "file");
    let merged_text = config.env.get(CODEX_CONFIG_ENV).unwrap();
    for secret in [provider_secret, mcp_env_secret, mcp_header_secret] {
        assert!(!merged_text.contains(secret));
    }
    let logs = crate::web::log_capture::logged_lines().join("\n");
    for secret in [provider_secret, mcp_env_secret, mcp_header_secret] {
        assert!(!logs.contains(secret), "external secret was logged");
    }
}

#[tokio::test]
async fn invalid_codex_config_fails_before_a_managed_spawn_mutates_env() {
    let h = host(|_| None);
    let mut config = managed();
    config
        .env
        .insert(CODEX_CONFIG_ENV.to_string(), "not-json".to_string());
    let error = h
        .service
        .prepare_managed_config_for_project(&mut config, None)
        .await
        .unwrap_err();
    assert!(error.contains("not valid JSON"), "{error}");
    assert!(!config.env.contains_key(CODEX_HOME_ENV));
    assert_eq!(
        config.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-test")
    );
    assert!(!config.env.contains_key(STRIP_CODEX_API_CREDENTIALS));
}

#[tokio::test]
async fn a_managed_account_whose_config_cannot_force_file_storage_fails_closed() {
    let h = host(|_| None);
    let dir = h.accounts.ensure_config_dir("default").unwrap();
    // A directory where the managed config belongs makes preparation fail;
    // spawning must stop instead of letting Codex use its default keyring.
    std::fs::remove_file(dir.join("config.toml")).unwrap();
    std::fs::create_dir_all(dir.join("config.toml")).unwrap();
    let mut config = managed();
    let error = h
        .service
        .prepare_managed_config_for_project(&mut config, None)
        .await
        .unwrap_err();
    assert_eq!(error, crate::acp::codex_accounts::MANAGED_CONFIG_ERROR);
    assert!(!config.env.contains_key(CODEX_HOME_ENV));
    assert_eq!(
        config.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-test")
    );
    assert!(h.runtime.probed.lock().is_empty());
}

#[tokio::test]
async fn another_agent_keeps_its_api_key_and_codex_home() {
    let h = host(|_| None);
    let mut config = managed();
    config.config_id = Some("acp-registry:claude-acp".to_string());
    config
        .env
        .insert(CODEX_HOME_ENV.to_string(), "/tmp/keep".to_string());
    assert!(!h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert_eq!(
        config.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-test")
    );
    assert_eq!(
        config.env.get(CODEX_HOME_ENV).map(String::as_str),
        Some("/tmp/keep")
    );
    assert!(h.runtime.probed.lock().is_empty());
}

#[tokio::test]
async fn an_inactive_service_does_not_prepare_codex() {
    let service = CodexAgentService::without_host_state();
    let mut config = managed();
    assert!(!service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert!(config.env.contains_key("OPENAI_API_KEY"));
}

#[tokio::test]
async fn a_missing_codex_cli_is_not_reported_as_signed_out() {
    let root = tempfile::tempdir().unwrap();
    let accounts = Arc::new(CodexAccountStore::new(
        &root.path().join("state"),
        root.path().join("shared"),
    ));
    let work = accounts.add("Work").unwrap();
    accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let runtime = Arc::new(RecordingProbe {
        probed: parking_lot::Mutex::new(Vec::new()),
        bins: parking_lot::Mutex::new(Vec::new()),
        paths: parking_lot::Mutex::new(Vec::new()),
        signed_out: None,
        host_signed_out: false,
        unavailable: true,
        require_dir: false,
    });
    let service = CodexAgentService::with_probe(accounts, runtime);
    let mut config = managed();
    let error = service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap_err();
    assert!(strip_signed_out_tag(&error).is_none(), "{error}");
    assert!(error.contains("CODEX_PATH"), "{error}");
    assert!(!config.env.contains_key(STRIP_CODEX_API_CREDENTIALS));
}

#[tokio::test]
async fn the_login_probe_uses_the_project_codex_path() {
    let h = host(|_| None);
    let work = h.accounts.add("Work").unwrap();
    h.accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let mut config = managed();
    config
        .env
        .insert("CODEX_PATH".to_string(), "/opt/codex".to_string());
    assert!(h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert_eq!(
        h.runtime.bins.lock().as_slice(),
        &[Some("/opt/codex".to_string())]
    );
}

#[tokio::test]
async fn the_login_probe_receives_the_project_path() {
    let h = host(|_| None);
    let work = h.accounts.add("Work").unwrap();
    h.accounts
        .set_project_account("office", Some(&work.id), None)
        .unwrap();
    let mut config = managed();
    config
        .env
        .insert("PATH".to_string(), "/opt/project-bin".to_string());
    config
        .env
        .insert("CODEX_PATH".to_string(), "codex".to_string());
    assert!(h
        .service
        .prepare_managed_config_for_project(&mut config, Some("office"))
        .await
        .unwrap());
    assert_eq!(
        h.runtime.paths.lock().as_slice(),
        &[Some("/opt/project-bin".to_string())]
    );
    assert_eq!(
        h.runtime.bins.lock().as_slice(),
        &[Some("codex".to_string())]
    );
}
