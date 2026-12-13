//! The provider list: what a save stores, what a delete removes, and that a key
//! lives in the vault and never in a reply or a log line.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::json;

use super::store::STORE_KEY;
use super::*;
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
