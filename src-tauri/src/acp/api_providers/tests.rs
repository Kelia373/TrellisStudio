//! The provider list: what a save stores, what a delete removes, and that a key
//! lives in the vault and never in a reply or a log line.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::json;

use super::discover::DiscoverModelsRequest;
use super::store::STORE_KEY;
use super::*;
use crate::acp::config::AgentConfig;
use crate::secrets::{SecretError, SecretVault};
use crate::web::store::{StorePolicy, WebStore};

#[derive(Default)]
struct MemoryVault {
    entries: parking_lot::Mutex<HashMap<String, String>>,
}

impl SecretVault for MemoryVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        Ok(self.entries.lock().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        self.entries
            .lock()
            .insert(account.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        self.entries.lock().remove(account);
        Ok(())
    }
}

fn fixture() -> (
    tempfile::TempDir,
    WebStore,
    Arc<MemoryVault>,
    SecretService,
) {
    let dir = tempfile::tempdir().unwrap();
    let store = WebStore::open(dir.path().join("store.json"), StorePolicy::default()).unwrap();
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>);
    (dir, store, vault, service)
}

fn request(kind: ApiProviderKind) -> SaveApiProviderRequest {
    SaveApiProviderRequest {
        id: None,
        name: "Relay".into(),
        kind,
        base_url: "https://api.example.com/v1".into(),
        models: vec!["gpt-5".into(), "gpt-5-mini".into()],
        default_model: Some("gpt-5".into()),
        enabled: None,
        agent_id: None,
        api_key: None,
    }
}

#[test]
fn a_saved_provider_lists_without_its_key_and_then_reports_it_configured() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);

    let saved = providers.save(request(ApiProviderKind::OpenAiCompatible)).unwrap();
    assert!(saved.config.id.starts_with("apip-"));
    assert!(!saved.has_api_key, "no key was sent");

    let listed = providers.list().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].config.name, "Relay");
    assert_eq!(listed[0].config.kind, ApiProviderKind::OpenAiCompatible);
    assert!(!listed[0].has_api_key);
}

#[test]
fn the_key_goes_to_the_vault_under_provider_id_api_key() {
    let (_dir, store, vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut body = request(ApiProviderKind::Anthropic);
    body.api_key = Some("sk-ant-live".into());

    let saved = providers.save(body).unwrap();

    assert!(saved.has_api_key);
    assert_eq!(
        vault
            .entries
            .lock()
            .get(&format!("provider:{}:api_key", saved.config.id))
            .map(String::as_str),
        Some("sk-ant-live")
    );
    assert_eq!(
        providers.api_key_of(&saved.config.id).unwrap().as_deref(),
        Some("sk-ant-live")
    );
}

#[test]
fn an_update_keeps_the_stored_key_and_an_empty_one_removes_it() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut create = request(ApiProviderKind::OpenAiCompatible);
    create.api_key = Some("sk-1".into());
    let saved = providers.save(create).unwrap();

    let mut rename = request(ApiProviderKind::OpenAiCompatible);
    rename.id = Some(saved.config.id.clone());
    rename.name = "Relay 2".into();
    let updated = providers.save(rename).unwrap();
    assert_eq!(updated.config.name, "Relay 2");
    assert!(updated.has_api_key, "an update without a key keeps the stored one");

    let mut clear = request(ApiProviderKind::OpenAiCompatible);
    clear.id = Some(saved.config.id.clone());
    clear.api_key = Some(String::new());
    let cleared = providers.save(clear).unwrap();
    assert!(!cleared.has_api_key, "an empty key removes it");
}

#[test]
fn deleting_a_provider_removes_its_key_and_a_second_delete_is_quiet() {
    let (_dir, store, vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut body = request(ApiProviderKind::OpenAiCompatible);
    body.api_key = Some("sk-1".into());
    let saved = providers.save(body).unwrap();

    providers.delete(&saved.config.id).unwrap();

    assert!(providers.list().unwrap().is_empty());
    assert_eq!(vault.entries.lock().len(), 0, "no orphaned key");
    providers.delete(&saved.config.id).unwrap();
}

#[test]
fn a_key_never_appears_in_a_reply_or_a_debug_line() {
    let mut body = request(ApiProviderKind::OpenAiCompatible);
    body.api_key = Some("sk-do-not-print".into());

    let shown = format!("{:?}", body);
    assert!(!shown.contains("sk-do-not-print"), "{shown}");
    assert!(shown.contains("<redacted>"));

    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let saved = providers.save(body).unwrap();
    let wire = serde_json::to_string(&providers.list().unwrap()).unwrap();
    assert!(!wire.contains("sk-do-not-print"), "{wire}");
    assert!(wire.contains("\"hasApiKey\":true"), "{wire}");
    assert!(saved.has_api_key);
}

#[test]
fn models_may_be_empty_when_saving_a_provider() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut body = request(ApiProviderKind::OpenAiCompatible);
    body.models = Vec::new();
    body.default_model = None;

    let saved = providers.save(body).unwrap();

    assert!(saved.config.models.is_empty());
    assert_eq!(saved.config.default_model, None);
    let listed = providers.list().unwrap();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].config.models.is_empty());
}

#[tokio::test]
async fn a_health_handshake_persists_discovered_models_when_saved_list_is_empty() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut body = request(ApiProviderKind::OpenAiCompatible);
    body.models = Vec::new();
    body.default_model = None;
    body.api_key = Some("sk-health".into());
    let saved = providers.save(body).unwrap();
    assert!(saved.config.models.is_empty());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let _ = stream.read(&mut buf).await;
        let body = r#"{"data":[{"id":"MiniMax-M2"},{"id":"MiniMax-M1"}]}"#;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
    });
    let health = providers
        .check_health(CheckApiProviderHealthRequest {
            provider_id: Some(saved.config.id.clone()),
            kind: None,
            base_url: Some(format!("http://{addr}")),
            api_key: Some("sk-health".into()),
            auto_detect: false,
        })
        .await
        .unwrap();
    assert!(health.ok);
    assert_eq!(health.model_count, Some(2));
    assert_eq!(health.models, vec!["MiniMax-M1", "MiniMax-M2"]);
    let persisted = providers.config_of(&saved.config.id).unwrap().unwrap();
    assert_eq!(persisted.models, vec!["MiniMax-M1", "MiniMax-M2"]);
    assert_eq!(persisted.default_model.as_deref(), Some("MiniMax-M1"));
    handle.await.unwrap();
}

#[test]
fn a_health_target_for_an_existing_provider_reads_the_saved_key_when_none_is_resent() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut created = request(ApiProviderKind::Anthropic);
    created.agent_id = Some("claude-acp".into());
    created.api_key = Some("sk-stored-health".into());
    let saved = providers.save(created).unwrap();

    let target = providers
        .resolve_health_target(&CheckApiProviderHealthRequest {
            provider_id: Some(saved.config.id.clone()),
            kind: Some(ApiProviderKind::Anthropic),
            base_url: Some("https://api.example.com".into()),
            api_key: None,
            auto_detect: false,
        })
        .unwrap();
    assert_eq!(target.kind, ApiProviderKind::Anthropic);
    assert_eq!(target.base_url, "https://api.example.com");
    assert_eq!(target.api_key.as_deref(), Some("sk-stored-health"));

    // A fresh key in the dialog wins over the stored one.
    let fresh = providers
        .resolve_health_target(&CheckApiProviderHealthRequest {
            provider_id: Some(saved.config.id.clone()),
            kind: None,
            base_url: None,
            api_key: Some("sk-fresh".into()),
            auto_detect: false,
        })
        .unwrap();
    assert_eq!(fresh.kind, ApiProviderKind::Anthropic);
    assert_eq!(fresh.base_url, "https://api.example.com/v1");
    assert_eq!(fresh.api_key.as_deref(), Some("sk-fresh"));
    assert!(!format!("{fresh:?}").contains("sk-fresh"));
}

#[tokio::test]
async fn a_changed_base_url_origin_never_sends_the_saved_key_to_the_new_host() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut created = request(ApiProviderKind::OpenAiCompatible);
    created.base_url = "http://127.0.0.1:1/v1".into();
    created.api_key = Some("sk-original-origin".into());
    let saved = providers.save(created).unwrap();

    // A second local listener stands in for the new origin. It must never see
    // a request when the key is only the saved one.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let new_base = format!("http://{addr}/v1");

    let error = providers
        .resolve_health_target(&CheckApiProviderHealthRequest {
            provider_id: Some(saved.config.id.clone()),
            kind: None,
            base_url: Some(new_base.clone()),
            api_key: None,
            auto_detect: false,
        })
        .unwrap_err();
    assert!(matches!(error, ApiProviderError::Invalid(_)), "{error}");
    assert!(
        error.to_string().contains("origin changed"),
        "{error}"
    );

    let checked = providers
        .check_health(CheckApiProviderHealthRequest {
            provider_id: Some(saved.config.id.clone()),
            kind: Some(ApiProviderKind::OpenAiCompatible),
            base_url: Some(new_base.clone()),
            api_key: None,
            auto_detect: false,
        })
        .await;
    assert!(matches!(checked, Err(ApiProviderError::Invalid(_))));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), listener.accept())
            .await
            .is_err(),
        "the second origin must not receive the saved key"
    );

    // Saving a cross-origin URL while leaving the key field blank is refused
    // too, and leaves the stored provider untouched.
    let mut move_origin = request(ApiProviderKind::OpenAiCompatible);
    move_origin.id = Some(saved.config.id.clone());
    move_origin.base_url = new_base;
    move_origin.api_key = None;
    let error = providers.save(move_origin).unwrap_err();
    assert!(matches!(error, ApiProviderError::Invalid(_)), "{error}");
    let unchanged = providers.config_of(&saved.config.id).unwrap().unwrap();
    assert_eq!(unchanged.base_url, "http://127.0.0.1:1/v1");
    assert_eq!(
        providers.api_key_of(&saved.config.id).unwrap().as_deref(),
        Some("sk-original-origin")
    );

    // An explicit new key is accepted for the new origin.
    let mut explicit = request(ApiProviderKind::OpenAiCompatible);
    explicit.id = Some(saved.config.id.clone());
    explicit.base_url = format!("http://{addr}/v1");
    explicit.api_key = Some("sk-new-origin".into());
    providers.save(explicit).unwrap();
    assert_eq!(
        providers.api_key_of(&saved.config.id).unwrap().as_deref(),
        Some("sk-new-origin")
    );
}

#[test]
fn applying_provider_runtime_env_scopes_and_isolates_a_non_opencode_launch() {
    let claude = bound_provider(
        ApiProviderKind::Anthropic,
        Some("claude-acp"),
        "https://api.anthropic.com",
    );
    let mut launch = AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("acp-registry:claude-acp".into()),
        name: "Claude".into(),
        command: "node".into(),
        args: vec!["claude-acp.js".into()],
        env: HashMap::from([
            ("ANTHROPIC_AUTH_TOKEN".to_string(), "oauth-token".to_string()),
            ("CLAUDE_CODE_OAUTH_TOKEN".to_string(), "oauth".to_string()),
            ("CLAUDE_CONFIG_DIR".to_string(), "/home/me/.claude".to_string()),
        ]),
        allow_terminal: false,
    };

    let env = apply_provider_runtime_env(&claude, "sk-ant-provider", &mut launch).unwrap();
    assert!(!env.is_opencode_overlay());
    assert_eq!(
        launch.config_id.as_deref(),
        Some("provider:apip-1:claude-acp"),
        "a provider-scoped id keeps managed OAuth account prep away"
    );
    assert_eq!(
        launch.env.get("ANTHROPIC_API_KEY").map(String::as_str),
        Some("sk-ant-provider")
    );
    assert_eq!(
        launch.env.get("ANTHROPIC_BASE_URL").map(String::as_str),
        Some("https://api.anthropic.com")
    );
    assert!(!launch.env.contains_key("ANTHROPIC_AUTH_TOKEN"));
    assert!(!launch.env.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
    assert!(!launch.env.contains_key("CLAUDE_CONFIG_DIR"));
    assert_eq!(
        launch
            .env
            .get(crate::acp::claude_agent::STRIP_CLAUDE_CREDENTIALS)
            .map(String::as_str),
        Some("api-key")
    );

    let codex = bound_provider(
        ApiProviderKind::OpenAiCompatible,
        Some("codex-acp"),
        "https://api.deepseek.com/v1",
    );
    let mut codex_launch = AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("acp-registry:codex-acp".into()),
        name: "Codex".into(),
        command: "codex-acp".into(),
        args: Vec::new(),
        env: HashMap::from([
            ("CODEX_HOME".to_string(), "/home/me/.codex".to_string()),
            ("CODEX_ACCESS_TOKEN".to_string(), "oauth".to_string()),
        ]),
        allow_terminal: false,
    };
    apply_provider_runtime_env(&codex, "sk-openai-provider", &mut codex_launch).unwrap();
    assert_eq!(
        codex_launch.config_id.as_deref(),
        Some("provider:apip-1:codex-acp")
    );
    assert_eq!(
        codex_launch.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("sk-openai-provider")
    );
    assert_eq!(
        codex_launch.env.get("OPENAI_BASE_URL").map(String::as_str),
        Some("https://api.deepseek.com/v1")
    );
    assert!(!codex_launch.env.contains_key("CODEX_HOME"));
    assert!(!codex_launch.env.contains_key("CODEX_ACCESS_TOKEN"));
    assert_eq!(
        codex_launch
            .env
            .get(crate::acp::codex_agent::STRIP_CODEX_API_CREDENTIALS)
            .map(String::as_str),
        Some("api-key")
    );

    // Another provider id gives another process identity, so two keys never
    // share a live agent.
    let mut second = codex.clone();
    second.id = "apip-2".into();
    let mut second_launch = AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("acp-registry:codex-acp".into()),
        name: "Codex".into(),
        command: "codex-acp".into(),
        args: Vec::new(),
        env: HashMap::new(),
        allow_terminal: false,
    };
    apply_provider_runtime_env(&second, "sk-second", &mut second_launch).unwrap();
    assert_ne!(codex_launch.config_id, second_launch.config_id);
    assert!(!format!("{codex:?}").contains("sk-openai-provider"));
}

#[test]
fn applying_provider_runtime_env_leaves_opencode_on_its_overlay_path() {
    let opencode = bound_provider(ApiProviderKind::OpenAiCompatible, None, "https://api.example.com/v1");
    let mut launch = AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("acp-registry:opencode".into()),
        name: "OpenCode".into(),
        command: "opencode".into(),
        args: vec!["acp".into()],
        env: HashMap::new(),
        allow_terminal: false,
    };
    let env = apply_provider_runtime_env(&opencode, "sk-open-code", &mut launch).unwrap();
    assert!(env.is_opencode_overlay());
    assert_eq!(launch.config_id.as_deref(), Some("acp-registry:opencode"));
    assert!(launch.env.is_empty(), "opencode keeps the overlay path unchanged");
}

#[test]
fn a_provider_without_a_name_a_bad_url_or_an_unknown_default_model_is_refused() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);

    let mut unnamed = request(ApiProviderKind::OpenAiCompatible);
    unnamed.name = "  ".into();
    assert!(matches!(
        providers.save(unnamed).unwrap_err(),
        ApiProviderError::Invalid(_)
    ));

    let mut bad_url = request(ApiProviderKind::OpenAiCompatible);
    bad_url.base_url = "api.example.com".into();
    assert!(matches!(
        providers.save(bad_url).unwrap_err(),
        ApiProviderError::Invalid(_)
    ));

    let mut bad_model = request(ApiProviderKind::OpenAiCompatible);
    bad_model.default_model = Some("not-listed".into());
    assert!(matches!(
        providers.save(bad_model).unwrap_err(),
        ApiProviderError::Invalid(_)
    ));

    assert!(providers.list().unwrap().is_empty(), "nothing was stored");
}

#[test]
fn the_stored_list_is_an_envelope_the_renderer_can_read_back() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    providers.save(request(ApiProviderKind::Anthropic)).unwrap();

    let stored = store.peek(STORE_KEY).unwrap().unwrap();
    assert_eq!(stored["_version"], json!(1));
    let entry = &stored["data"][0];
    assert_eq!(entry["kind"], json!("anthropic"));
    assert_eq!(entry["baseUrl"], json!("https://api.example.com/v1"));
    assert!(entry.get("apiKey").is_none(), "no key in the list");
}

#[test]
fn an_update_that_names_a_provider_that_no_longer_exists_is_refused() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);

    let mut stale = request(ApiProviderKind::OpenAiCompatible);
    stale.id = Some("apip-deleted".into());

    let error = providers.save(stale).unwrap_err();
    assert!(matches!(error, ApiProviderError::NotFound(_)));
    assert_eq!(error.code(), "API_PROVIDER_NOT_FOUND");
    assert!(
        providers.list().unwrap().is_empty(),
        "a stale panel never resurrects a deleted provider"
    );
}

#[test]
fn each_kind_maps_to_the_opencode_plugin_that_reads_it() {
    assert_eq!(
        ApiProviderKind::OpenAiCompatible.opencode_npm(),
        "@ai-sdk/openai-compatible"
    );
    assert_eq!(ApiProviderKind::Anthropic.opencode_npm(), "@ai-sdk/anthropic");
}

#[test]
fn the_compatibility_table_is_the_one_source_for_each_kind() {
    assert_eq!(
        ApiProviderKind::OpenAiCompatible.compatible_agent_ids(),
        &["opencode", "codex-acp", "pi-acp"]
    );
    assert_eq!(
        ApiProviderKind::Anthropic.compatible_agent_ids(),
        &["opencode", "claude-acp", "pi-acp"]
    );
    assert_eq!(ApiProviderKind::OpenAiCompatible.default_agent_id(), "opencode");
    assert_eq!(ApiProviderKind::Anthropic.default_agent_id(), "opencode");
    assert!(ApiProviderKind::OpenAiCompatible.is_compatible_agent("codex-acp"));
    assert!(!ApiProviderKind::OpenAiCompatible.is_compatible_agent("claude-acp"));
    assert!(ApiProviderKind::Anthropic.is_compatible_agent("claude-acp"));
    assert!(!ApiProviderKind::Anthropic.is_compatible_agent("codex-acp"));
}

#[test]
fn an_old_stored_provider_without_agent_id_reads_as_opencode() {
    let (_dir, store, _vault, service) = fixture();
    store
        .update_as_host(STORE_KEY, crate::web::store::unix_ms(), |_| {
            json!({
                "_version": 1,
                "data": [{
                    "id": "apip-old",
                    "name": "Old Relay",
                    "kind": serde_json::to_value(ApiProviderKind::OpenAiCompatible).unwrap(),
                    "baseUrl": "https://api.example.com/v1",
                    "models": ["gpt-5"],
                    "defaultModel": "gpt-5",
                    "enabled": true
                }]
            })
        })
        .unwrap();
    let providers = ApiProviders::new(&store, service);

    let listed = providers.list().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].config.agent_id, None);
    assert_eq!(listed[0].config.effective_agent_id(), "opencode");
    assert_eq!(listed[0].effective_agent_id, "opencode");
    assert_eq!(
        listed[0].compatible_agent_ids,
        vec!["opencode", "codex-acp", "pi-acp"]
    );
}

#[test]
fn a_save_binds_a_compatible_agent_body_and_returns_the_view_fields() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut body = request(ApiProviderKind::OpenAiCompatible);
    body.agent_id = Some(" codex-acp ".into());

    let saved = providers.save(body).unwrap();

    assert_eq!(saved.config.agent_id.as_deref(), Some("codex-acp"));
    assert_eq!(saved.effective_agent_id, "codex-acp");
    assert_eq!(
        saved.compatible_agent_ids,
        vec!["opencode", "codex-acp", "pi-acp"]
    );

    let wire = serde_json::to_value(&saved).unwrap();
    assert_eq!(wire["agentId"], json!("codex-acp"));
    assert_eq!(wire["effectiveAgentId"], json!("codex-acp"));
    assert_eq!(
        wire["compatibleAgentIds"],
        json!(["opencode", "codex-acp", "pi-acp"])
    );
    assert_eq!(wire["hasApiKey"], json!(false));
}

#[test]
fn a_blank_or_missing_agent_id_defaults_to_opencode_and_is_omitted_on_disk() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut blank = request(ApiProviderKind::Anthropic);
    blank.agent_id = Some("   ".into());

    let saved = providers.save(blank).unwrap();
    assert_eq!(saved.config.agent_id, None);
    assert_eq!(saved.effective_agent_id, "opencode");
    assert_eq!(
        saved.compatible_agent_ids,
        vec!["opencode", "claude-acp", "pi-acp"]
    );
    let stored = store.peek(STORE_KEY).unwrap().unwrap();
    assert!(stored["data"][0].get("agentId").is_none(), "default stays implicit");
}

#[test]
fn an_incompatible_agent_body_is_refused_with_the_allowed_list() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);

    let mut openai_on_claude = request(ApiProviderKind::OpenAiCompatible);
    openai_on_claude.agent_id = Some("claude-acp".into());
    let error = providers.save(openai_on_claude).unwrap_err();
    assert!(matches!(error, ApiProviderError::Invalid(_)));
    let shown = error.to_string();
    assert!(shown.contains("claude-acp"), "{shown}");
    assert!(shown.contains("opencode, codex-acp, pi-acp"), "{shown}");

    let mut anthropic_on_codex = request(ApiProviderKind::Anthropic);
    anthropic_on_codex.agent_id = Some("codex-acp".into());
    let error = providers.save(anthropic_on_codex).unwrap_err();
    assert!(matches!(error, ApiProviderError::Invalid(_)));
    let shown = error.to_string();
    assert!(shown.contains("codex-acp"), "{shown}");
    assert!(shown.contains("opencode, claude-acp, pi-acp"), "{shown}");

    let mut anthropic_on_pi = request(ApiProviderKind::Anthropic);
    anthropic_on_pi.agent_id = Some("pi-acp".into());
    assert_eq!(
        providers.save(anthropic_on_pi).unwrap().effective_agent_id,
        "pi-acp"
    );

    let mut unknown = request(ApiProviderKind::OpenAiCompatible);
    unknown.agent_id = Some("gemini-cli".into());
    assert!(matches!(
        providers.save(unknown).unwrap_err(),
        ApiProviderError::Invalid(_)
    ));
}

#[test]
fn updating_a_provider_can_rebind_its_agent_body() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let saved = providers.save(request(ApiProviderKind::OpenAiCompatible)).unwrap();
    assert_eq!(saved.effective_agent_id, "opencode");

    let mut rebind = request(ApiProviderKind::OpenAiCompatible);
    rebind.id = Some(saved.config.id.clone());
    rebind.agent_id = Some("pi-acp".into());
    let updated = providers.save(rebind).unwrap();
    assert_eq!(updated.config.agent_id.as_deref(), Some("pi-acp"));
    assert_eq!(updated.effective_agent_id, "pi-acp");
    assert_eq!(providers.list().unwrap()[0].effective_agent_id, "pi-acp");
}

fn bound_provider(kind: ApiProviderKind, agent_id: Option<&str>, base_url: &str) -> ApiProviderConfig {
    ApiProviderConfig {
        id: "apip-1".into(),
        name: "Relay".into(),
        kind,
        base_url: base_url.into(),
        models: vec!["m".into()],
        default_model: None,
        enabled: true,
        agent_id: agent_id.map(str::to_string),
    }
}

#[test]
fn provider_runtime_env_keeps_opencode_on_the_overlay_path() {
    for kind in [ApiProviderKind::OpenAiCompatible, ApiProviderKind::Anthropic] {
        let config = bound_provider(kind, None, "https://api.example.com/v1");
        let env = provider_runtime_env(&config, "sk-live").unwrap();
        assert!(env.is_opencode_overlay());
        assert!(env.vars().is_empty());
        assert_eq!(env, ProviderRuntimeEnv::OpenCodeOverlay);
    }
}

#[test]
fn provider_runtime_env_maps_each_body_to_its_protocol_variables() {
    let codex = bound_provider(
        ApiProviderKind::OpenAiCompatible,
        Some("codex-acp"),
        "https://api.deepseek.com/v1",
    );
    let env = provider_runtime_env(&codex, "sk-secret").unwrap();
    assert_eq!(
        env.vars(),
        &[
            ("OPENAI_API_KEY", "sk-secret".to_string()),
            ("OPENAI_BASE_URL", "https://api.deepseek.com/v1".to_string()),
        ]
    );
    let shown = format!("{env:?}");
    assert!(!shown.contains("sk-secret"), "{shown}");
    assert!(shown.contains("<redacted>"), "{shown}");

    let claude = bound_provider(
        ApiProviderKind::Anthropic,
        Some("claude-acp"),
        "https://api.anthropic.com",
    );
    let env = provider_runtime_env(&claude, "sk-ant").unwrap();
    assert_eq!(
        env.vars(),
        &[
            ("ANTHROPIC_API_KEY", "sk-ant".to_string()),
            ("ANTHROPIC_BASE_URL", "https://api.anthropic.com".to_string()),
        ]
    );

    let pi_openai = bound_provider(
        ApiProviderKind::OpenAiCompatible,
        Some("pi-acp"),
        "https://api.example.com/v1",
    );
    assert_eq!(
        provider_runtime_env(&pi_openai, "sk-pi").unwrap().vars(),
        &[
            ("OPENAI_API_KEY", "sk-pi".to_string()),
            ("OPENAI_BASE_URL", "https://api.example.com/v1".to_string()),
        ]
    );

    let pi_anthropic = bound_provider(
        ApiProviderKind::Anthropic,
        Some("pi-acp"),
        "https://api.anthropic.com",
    );
    assert_eq!(
        provider_runtime_env(&pi_anthropic, "sk-pi-a").unwrap().vars(),
        &[
            ("ANTHROPIC_API_KEY", "sk-pi-a".to_string()),
            ("ANTHROPIC_BASE_URL", "https://api.anthropic.com".to_string()),
        ]
    );
}

#[test]
fn provider_runtime_env_refuses_an_incompatible_or_keyless_provider() {
    let stale = bound_provider(
        ApiProviderKind::OpenAiCompatible,
        Some("claude-acp"),
        "https://api.example.com/v1",
    );
    let error = provider_runtime_env(&stale, "sk").unwrap_err();
    assert!(matches!(error, ApiProviderError::Invalid(_)));
    assert!(error.to_string().contains("opencode, codex-acp, pi-acp"));

    let ok = bound_provider(
        ApiProviderKind::Anthropic,
        Some("claude-acp"),
        "https://api.anthropic.com",
    );
    let error = provider_runtime_env(&ok, "").unwrap_err();
    assert!(matches!(error, ApiProviderError::Invalid(_)));
    assert!(!error.to_string().contains("sk"));
}

#[test]
fn openai_compatible_kind_uses_the_single_hyphen_wire_name_and_accepts_the_legacy_alias() {
    assert_eq!(
        serde_json::to_string(&ApiProviderKind::OpenAiCompatible).unwrap(),
        "\"openai-compatible\""
    );
    assert_eq!(
        serde_json::to_string(&ApiProviderKind::Anthropic).unwrap(),
        "\"anthropic\""
    );
    assert_eq!(
        serde_json::from_str::<ApiProviderKind>("\"openai-compatible\"").unwrap(),
        ApiProviderKind::OpenAiCompatible
    );
    assert_eq!(
        serde_json::from_str::<ApiProviderKind>("\"open-ai-compatible\"").unwrap(),
        ApiProviderKind::OpenAiCompatible
    );
    assert_eq!(
        serde_json::from_str::<ApiProviderKind>("\"anthropic\"").unwrap(),
        ApiProviderKind::Anthropic
    );
    assert!(serde_json::from_str::<ApiProviderKind>("\"openai_compatible\"").is_err());

    let schema = serde_json::to_value(schemars::schema_for!(ApiProviderKind)).unwrap();
    let rendered = schema.to_string();
    assert!(rendered.contains("\"openai-compatible\""), "{rendered}");
    assert!(rendered.contains("\"anthropic\""), "{rendered}");
    assert!(!rendered.contains("open-ai-compatible"), "{rendered}");
}

#[test]
fn the_health_request_wire_shape_accepts_optional_kind_and_auto_detect() {
    let auto: CheckApiProviderHealthRequest = serde_json::from_value(json!({
        "baseUrl": "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic",
        "apiKey": "sk-auto-wire",
        "autoDetect": true
    }))
    .unwrap();
    assert!(auto.kind.is_none());
    assert!(auto.auto_detect);
    assert!(!format!("{auto:?}").contains("sk-auto-wire"));

    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let target = providers.resolve_health_target(&auto).unwrap();
    assert_eq!(target.kind, ApiProviderKind::Anthropic);
    assert!(target.auto_detect);
    assert_eq!(target.api_key.as_deref(), Some("sk-auto-wire"));
}

#[test]
fn saving_an_openai_compatible_request_from_the_wire_works_and_stores_the_slug() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let request: SaveApiProviderRequest = serde_json::from_value(json!({
        "name": "Aliyun Token Plan",
        "kind": "openai-compatible",
        "baseUrl": "https://api.example.com/v1",
        "apiKey": "sk-save-wire"
    }))
    .unwrap();
    let saved = providers.save(request).unwrap();
    assert_eq!(saved.config.kind, ApiProviderKind::OpenAiCompatible);
    assert!(saved.has_api_key);
    let stored = store.peek(STORE_KEY).unwrap().unwrap();
    assert_eq!(stored["data"][0]["kind"], json!("openai-compatible"));

    let legacy: SaveApiProviderRequest = serde_json::from_value(json!({
        "name": "Legacy Relay",
        "kind": "open-ai-compatible",
        "baseUrl": "https://api.example.com/v1"
    }))
    .unwrap();
    let saved_legacy = providers.save(legacy).unwrap();
    assert_eq!(saved_legacy.config.kind, ApiProviderKind::OpenAiCompatible);
    let listed = providers.list().unwrap();
    assert_eq!(listed.len(), 2);
}

#[tokio::test]
async fn a_check_health_request_from_the_wire_with_openai_compatible_kind_probes_models() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let read = stream.read(&mut buf).await.unwrap_or(0);
        let request = String::from_utf8_lossy(&buf[..read]).to_string();
        let body = r#"{"data":[{"id":"qwen-max"}]}"#;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
        request
    });
    let request: CheckApiProviderHealthRequest = serde_json::from_value(json!({
        "kind": "openai-compatible",
        "baseUrl": format!("http://{addr}"),
        "apiKey": "sk-wire-health"
    }))
    .unwrap();
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);

    let health = providers.check_health(request).await.unwrap();
    assert!(health.ok, "{health:?}");
    assert_eq!(
        health.detected_kind,
        Some(ApiProviderKind::OpenAiCompatible)
    );
    assert_eq!(health.models, vec!["qwen-max"]);
    let wire = serde_json::to_value(&health).unwrap();
    assert_eq!(wire["detectedKind"], json!("openai-compatible"));
    let seen = handle.await.unwrap();
    assert!(seen.starts_with("GET /models "), "{seen}");
    assert!(seen
        .to_ascii_lowercase()
        .contains("authorization: bearer sk-wire-health"));
}

#[test]
fn bot_launch_eligibility_requires_enabled_and_a_stored_key() {
    let (_dir, store, _vault, service) = fixture();
    let providers = ApiProviders::new(&store, service);
    let mut usable = request(ApiProviderKind::OpenAiCompatible);
    usable.api_key = Some("sk-usable".into());
    let usable = providers.save(usable).unwrap();

    let mut disabled = request(ApiProviderKind::OpenAiCompatible);
    disabled.name = "Disabled".into();
    disabled.enabled = Some(false);
    disabled.api_key = Some("sk-disabled".into());
    let disabled = providers.save(disabled).unwrap();

    let mut no_key = request(ApiProviderKind::OpenAiCompatible);
    no_key.name = "No key".into();
    let no_key = providers.save(no_key).unwrap();

    assert!(providers.schedulable_config(&usable.config.id).is_ok());
    let error = providers
        .schedulable_config(&disabled.config.id)
        .unwrap_err();
    assert_eq!(error.code(), "API_PROVIDER_DISABLED");
    let error = providers.schedulable_config(&no_key.config.id).unwrap_err();
    assert_eq!(error.code(), "API_PROVIDER_KEY_MISSING");

    let readiness = providers.verify_channel(&disabled.config.id).unwrap();
    assert!(!readiness.ready);
    assert_eq!(readiness.code.as_deref(), Some("API_PROVIDER_DISABLED"));
    let readiness = providers.verify_channel(&no_key.config.id).unwrap();
    assert!(!readiness.ready);
    assert_eq!(readiness.code.as_deref(), Some("API_PROVIDER_KEY_MISSING"));

    // Both transports share the same discovery resolution and wire codes.
    let request = DiscoverModelsRequest {
        provider_id: Some(usable.config.id.clone()),
        kind: None,
        base_url: None,
        api_key: None,
    };
    let target = resolve_discover_target(Some(&providers), &request).unwrap();
    assert_eq!(target.kind, ApiProviderKind::OpenAiCompatible);
    assert_eq!(target.api_key, "sk-usable");
    let missing = DiscoverModelsRequest {
        provider_id: Some("apip-missing".into()),
        kind: None,
        base_url: None,
        api_key: None,
    };
    let error = resolve_discover_target(Some(&providers), &missing).unwrap_err();
    assert_eq!(error.code(), "API_PROVIDER_NOT_FOUND");
    let keyless = DiscoverModelsRequest {
        provider_id: Some(no_key.config.id.clone()),
        kind: None,
        base_url: None,
        api_key: None,
    };
    let error = resolve_discover_target(Some(&providers), &keyless).unwrap_err();
    assert_eq!(error.code(), "API_PROVIDER_KEY_MISSING");
}
