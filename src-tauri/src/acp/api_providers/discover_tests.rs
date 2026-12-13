//! Model discovery: which endpoint each dialect uses, and what a provider's
//! answer is allowed to look like.

use super::discover::{DiscoverError, DiscoverModelsRequest, models_url, parse_models};
use super::store::ApiProviderKind;

#[test]
fn the_endpoint_follows_the_dialect() {
    assert_eq!(
        models_url(ApiProviderKind::OpenAiCompatible, "https://api.example.com/v1").unwrap(),
        "https://api.example.com/v1/models"
    );
    assert_eq!(
        models_url(ApiProviderKind::Anthropic, "https://api.anthropic.com").unwrap(),
        "https://api.anthropic.com/v1/models"
    );
}

#[test]
fn a_base_that_already_ends_in_v1_is_not_doubled() {
    assert_eq!(
        models_url(ApiProviderKind::Anthropic, "https://proxy.example.com/v1/").unwrap(),
        "https://proxy.example.com/v1/models"
    );
}

#[test]
fn a_base_url_that_is_not_http_is_refused() {
    let error = models_url(ApiProviderKind::OpenAiCompatible, "api.example.com").unwrap_err();
    assert_eq!(error.code(), "API_PROVIDER_BAD_URL");
}

#[test]
fn both_dialects_answer_data_entries() {
    let value = serde_json::json!({
        "data": [
            { "id": "gpt-5-mini" },
            { "id": "gpt-5" },
            { "id": "gpt-5" }
        ]
    });

    assert_eq!(parse_models(&value).unwrap(), vec!["gpt-5", "gpt-5-mini"]);
}

#[test]
fn a_proxy_shorthand_of_models_entries_is_read_too() {
    let value = serde_json::json!({
        "models": ["claude-sonnet", { "id": "claude-opus" }, { "name": "claude-haiku" }]
    });

    assert_eq!(
        parse_models(&value).unwrap(),
        vec!["claude-haiku", "claude-opus", "claude-sonnet"]
    );
}

#[test]
fn an_answer_without_models_is_unreadable() {
    for value in [
        serde_json::json!({}),
        serde_json::json!({ "data": [] }),
        serde_json::json!({ "data": [{ "id": "  " }] }),
        serde_json::json!({ "error": { "message": "bad key" } }),
    ] {
        assert_eq!(
            parse_models(&value).unwrap_err().code(),
            "API_PROVIDER_DISCOVER_UNREADABLE"
        );
    }
}

#[test]
fn the_request_debug_line_never_carries_the_key() {
    let request = DiscoverModelsRequest {
        provider_id: None,
        kind: Some(ApiProviderKind::OpenAiCompatible),
        base_url: Some("https://api.example.com/v1".into()),
        api_key: Some("sk-do-not-print".into()),
    };

    let shown = format!("{request:?}");

    assert!(!shown.contains("sk-do-not-print"), "{shown}");
    assert!(shown.contains("<redacted>"), "{shown}");
    assert_eq!(
        DiscoverError::MissingBaseUrl.code(),
        "API_PROVIDER_BASE_URL_REQUIRED"
    );
    assert_eq!(
        DiscoverError::KeyMissing("(unsaved)".into()).code(),
        "API_PROVIDER_KEY_MISSING"
    );
}
