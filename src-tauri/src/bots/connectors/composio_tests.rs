//! Composio connector tests over a local mock HTTP server and an in-memory
//! encrypted vault: key custody, connected account parsing, OAuth links,
//! whitelist persistence and host-proxied tool calls.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use crate::secrets::{SecretError, SecretScope, SecretService, SecretVault};

use super::composio::{
    bot_execute, bot_search, delete_key, ensure_app_allowed, key_configured,
    parse_connected_accounts, parse_tool_summaries, pick_auth_config_id, save_key, start_oauth,
    status, ComposioError, StartComposioOAuthRequest,
};
use super::{
    load, prompt_section_with_statuses, save, BotComposioBinding, BotConnectorsConfig, ConnectorId,
    ConnectorState, ConnectorStatus,
};

#[derive(Default)]
struct MemoryVault {
    entries: Mutex<HashMap<String, String>>,
}

impl SecretVault for MemoryVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        Ok(self.entries.lock().unwrap().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        self.entries
            .lock()
            .unwrap()
            .insert(account.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        self.entries.lock().unwrap().remove(account);
        Ok(())
    }
}

fn vault_service() -> (Arc<MemoryVault>, SecretService) {
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>);
    (vault, service)
}

#[derive(Debug, Clone)]
struct Recorded {
    method: String,
    path: String,
    query: String,
    api_key: Option<String>,
    body: String,
}

struct MockComposio {
    recorded: Mutex<Vec<Recorded>>,
    accounts: Mutex<Vec<Value>>,
    /// Optional prebuilt `GET /connected_accounts` pages (cursor pagination).
    account_pages: Mutex<Option<Vec<Value>>>,
    auth_configs: Mutex<Vec<Value>>,
    tools: Mutex<Vec<Value>>,
    execute_result: Mutex<Value>,
}

impl Default for MockComposio {
    fn default() -> Self {
        let notion_tool = json!({
            "slug": "NOTION_CREATE_PAGE",
            "name": "Create Notion page",
            "description": "Create a page in Notion",
            "toolkit": { "slug": "notion", "name": "Notion" },
            "input_parameters": { "type": "object", "properties": { "title": { "type": "string" } } }
        });
        let github_tool = json!({
            "slug": "GITHUB_CREATE_ISSUE",
            "name": "Create GitHub issue",
            "description": "Create an issue",
            "toolkit": { "slug": "github", "name": "GitHub" },
            "input_parameters": { "type": "object" }
        });
        Self {
            recorded: Mutex::new(Vec::new()),
            accounts: Mutex::new(vec![
                json!({
                    "id": "ca-notion",
                    "toolkit": { "slug": "notion" },
                    "status": "ACTIVE",
                    "alias": "Owner Notion",
                    "is_disabled": false
                }),
                json!({
                    "id": "ca-slack",
                    "toolkit": { "slug": "slack" },
                    "status": "EXPIRED",
                    "alias": null,
                    "is_disabled": false
                }),
            ]),
            account_pages: Mutex::new(None),
            auth_configs: Mutex::new(vec![]),
            tools: Mutex::new(vec![notion_tool, github_tool]),
            execute_result: Mutex::new(json!({
                "successful": true,
                "data": { "page_id": "page-123" },
                "error": null
            })),
        }
    }
}

impl MockComposio {
    fn requests(&self) -> Vec<Recorded> {
        self.recorded.lock().unwrap().clone()
    }

    async fn handle(
        self: Arc<Self>,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        let path = uri.path().to_string();
        let query = uri.query().unwrap_or_default().to_string();
        let api_key = headers
            .get("x-api-key")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let body_text = String::from_utf8_lossy(&body).to_string();
        self.recorded.lock().unwrap().push(Recorded {
            method: method.to_string(),
            path: path.clone(),
            query: query.clone(),
            api_key: api_key.clone(),
            body: body_text.clone(),
        });
        if api_key.as_deref() != Some("valid-key") {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": { "message": "invalid api key", "slug": "AUTH_INVALID" } })),
            )
                .into_response();
        }
        match (method.as_str(), path.as_str()) {
            ("GET", "/api/v3/connected_accounts") => {
                if let Some(pages) = self.account_pages.lock().unwrap().clone() {
                    if query.contains("cursor=boom") {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({ "error": { "message": "page failed" } })),
                        )
                            .into_response();
                    }
                    let page_index = if query.contains("cursor=next-page") { 1 } else { 0 };
                    return Json(
                        pages
                            .get(page_index)
                            .cloned()
                            .unwrap_or_else(|| json!({ "items": [] })),
                    )
                    .into_response();
                }
                Json(json!({ "items": self.accounts.lock().unwrap().clone() })).into_response()
            }
            ("GET", "/api/v3/auth_configs") => {
                Json(json!({ "items": self.auth_configs.lock().unwrap().clone() })).into_response()
            }
            ("POST", "/api/v3/connected_accounts/link") => {
                let parsed: Value = serde_json::from_str(&body_text).unwrap_or(Value::Null);
                if parsed
                    .get("auth_config_id")
                    .and_then(Value::as_str)
                    .is_none()
                {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": { "message": "auth_config_id is required" } })),
                    )
                        .into_response();
                }
                (
                    StatusCode::CREATED,
                    Json(json!({
                        "redirect_url": "https://auth.composio.dev/link/notion-123",
                        "connected_account_id": "ca-new",
                        "expires_at": "2026-12-28T00:00:00Z",
                        "link_token": "lt"
                    })),
                )
                    .into_response()
            }
            ("GET", "/api/v3/tools") => {
                Json(json!({ "items": self.tools.lock().unwrap().clone() })).into_response()
            }
            ("GET", "/api/v3/tools/NOTION_CREATE_PAGE") => Json(json!({
                "slug": "NOTION_CREATE_PAGE",
                "toolkit": { "slug": "notion", "name": "Notion" }
            }))
            .into_response(),
            ("GET", "/api/v3/tools/GITHUB_CREATE_ISSUE") => Json(json!({
                "slug": "GITHUB_CREATE_ISSUE",
                "toolkit": { "slug": "github", "name": "GitHub" }
            }))
            .into_response(),
            ("POST", "/api/v3/tools/execute/NOTION_CREATE_PAGE") => {
                Json(self.execute_result.lock().unwrap().clone()).into_response()
            }
            ("POST", "/api/v3/tools/execute/GITHUB_CREATE_ISSUE") => {
                Json(json!({ "successful": true, "data": { "issue": 1 } })).into_response()
            }
            _ => (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": { "message": "not found" } })),
            )
                .into_response(),
        }
    }
}

async fn serve_mock(mock: Arc<MockComposio>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/api/v3", listener.local_addr().unwrap());
    let app = axum::Router::new()
        .fallback(
            move |State(state): State<Arc<MockComposio>>,
                  method: Method,
                  uri: Uri,
                  headers: HeaderMap,
                  body: Bytes| async move {
                let state = Arc::clone(&state);
                // Re-use the shared mock through the closure's captured Arc.
                state.handle(method, uri, headers, body).await
            },
        )
        .with_state(mock);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    base
}

fn connected_status() -> ConnectorStatus {
    ConnectorStatus {
        id: ConnectorId::Composio,
        name: "Composio".into(),
        description: String::new(),
        state: ConnectorState::Connected,
        connected: true,
        available: true,
        account: None,
        host: Some("backend.composio.dev".into()),
        detail: None,
        login_command: None,
        guidance: None,
    }
}

#[test]
fn connected_accounts_parse_v3_and_nested_shapes() {
    let v3 = json!({
        "items": [
            {
                "id": "ca-1",
                "toolkit": { "slug": "notion" },
                "status": "ACTIVE",
                "alias": "Work Notion",
                "is_disabled": false
            },
            {
                "id": "ca-2",
                "toolkit": { "slug": "slack" },
                "status": "EXPIRED",
                "state": { "val": { "displayName": "Acme Workspace" } },
                "is_disabled": false
            },
            {
                "id": "ca-3",
                "toolkit": { "slug": "gmail" },
                "status": "ACTIVE",
                "is_disabled": true
            }
        ]
    });
    let accounts = parse_connected_accounts(&v3);
    assert_eq!(accounts.len(), 3);
    assert_eq!(accounts[0].id, "ca-1");
    assert_eq!(accounts[0].app_slug, "notion");
    assert_eq!(accounts[0].status, "ACTIVE");
    assert_eq!(accounts[0].account_label.as_deref(), Some("Work Notion"));
    assert!(accounts[0].active);
    assert_eq!(accounts[1].app_slug, "slack");
    assert!(!accounts[1].active);
    assert_eq!(accounts[1].account_label.as_deref(), Some("Acme Workspace"));
    // A disabled account is never reported active even when status says ACTIVE.
    assert_eq!(accounts[2].app_slug, "gmail");
    assert!(!accounts[2].active);

    let legacy = json!([
        { "id": "ca-4", "app_slug": "linear", "status": "active", "account_label": "Linear team" }
    ]);
    let parsed = parse_connected_accounts(&legacy);
    assert_eq!(parsed[0].app_slug, "linear");
    assert_eq!(parsed[0].account_label.as_deref(), Some("Linear team"));
    assert!(parsed[0].active);
}

#[tokio::test]
async fn composio_key_is_validated_stored_in_the_encrypted_vault_and_deleted() {
    let mock = Arc::new(MockComposio::default());
    let base = serve_mock(Arc::clone(&mock)).await;
    let (vault, service) = vault_service();

    assert!(!key_configured(&service));
    let missing = status(&service, &base).await.unwrap();
    assert!(!missing.configured);
    assert!(missing.accounts.is_empty());
    assert!(mock.requests().is_empty(), "no network call without a key");

    // A rejected key is refused and never written to the vault.
    let error = save_key(&service, &base, "bad-key").await.unwrap_err();
    assert_eq!(error.code(), "COMPOSIO_KEY_INVALID");
    assert!(!error.to_string().contains("bad-key"));
    assert!(!key_configured(&service));
    assert!(vault.entries.lock().unwrap().is_empty());

    let empty = save_key(&service, &base, "   ").await.unwrap_err();
    assert_eq!(empty.code(), "COMPOSIO_KEY_EMPTY");

    // A valid key is validated with x-api-key first, then stored encrypted.
    let saved = save_key(&service, &base, " valid-key ").await.unwrap();
    assert!(saved.configured);
    assert_eq!(saved.accounts.len(), 2);
    assert_eq!(saved.accounts[0].app_slug, "notion");
    assert_eq!(
        saved.accounts[0].account_label.as_deref(),
        Some("Owner Notion")
    );
    assert!(key_configured(&service));
    assert_eq!(
        vault
            .entries
            .lock()
            .unwrap()
            .get("composio:global:api_key")
            .map(String::as_str),
        Some("valid-key")
    );
    let first = mock
        .requests()
        .into_iter()
        .rev()
        .find(|record| record.method == "GET" && record.path == "/api/v3/connected_accounts")
        .expect("validation request");
    assert_eq!(first.api_key.as_deref(), Some("valid-key"));

    let listed = status(&service, &base).await.unwrap();
    assert!(listed.configured);
    assert_eq!(listed.accounts.len(), 2);
    let wire = serde_json::to_string(&listed).unwrap();
    assert!(!wire.contains("valid-key"), "{wire}");

    let cleared = delete_key(&service).unwrap();
    assert!(!cleared.configured);
    assert!(cleared.accounts.is_empty());
    assert!(!key_configured(&service));
    assert!(vault.entries.lock().unwrap().is_empty());
}

#[test]
fn auth_config_picker_prefers_enabled_composio_managed_configs() {
    let body = json!({
        "items": [
            { "id": "ac-disabled", "status": "DISABLED", "toolkit": { "slug": "notion" } },
            { "id": "ac-custom", "status": "ENABLED", "toolkit": { "slug": "notion" }, "is_composio_managed": false },
            { "id": "ac-managed", "status": "ENABLED", "toolkit": { "slug": "notion" }, "is_composio_managed": true },
            { "id": "ac-slack", "status": "ENABLED", "toolkit": { "slug": "slack" }, "is_composio_managed": true }
        ]
    });
    assert_eq!(
        pick_auth_config_id(&body, "notion").as_deref(),
        Some("ac-managed")
    );
    assert_eq!(
        pick_auth_config_id(&body, "slack").as_deref(),
        Some("ac-slack")
    );
    let only_custom = json!({
        "items": [
            { "id": "ac-custom", "status": "ENABLED", "toolkit": { "slug": "notion" }, "is_composio_managed": false }
        ]
    });
    assert_eq!(
        pick_auth_config_id(&only_custom, "notion").as_deref(),
        Some("ac-custom")
    );
    assert!(pick_auth_config_id(&json!({ "items": [] }), "notion").is_none());
}

#[tokio::test]
async fn oauth_link_is_honest_without_auth_config_and_returns_a_real_redirect_url() {
    let mock = Arc::new(MockComposio::default());
    let base = serve_mock(Arc::clone(&mock)).await;
    let (_vault, service) = vault_service();
    service
        .set(SecretScope::Composio, "global", "api_key", "valid-key")
        .unwrap();

    let request = StartComposioOAuthRequest {
        app_slug: "Notion".into(),
        auth_config_id: None,
    };
    let missing = start_oauth(&service, &base, &request).await.unwrap_err();
    assert_eq!(missing.code(), "COMPOSIO_AUTH_CONFIG_MISSING");
    assert!(missing.to_string().contains("Auth Config"));
    assert!(
        !mock
            .requests()
            .iter()
            .any(|record| record.path == "/api/v3/connected_accounts/link"),
        "no link is fabricated without an auth config"
    );

    mock.auth_configs.lock().unwrap().push(json!({
        "id": "ac-notion",
        "status": "ENABLED",
        "toolkit": { "slug": "notion" },
        "is_composio_managed": true
    }));
    let link = start_oauth(&service, &base, &request).await.unwrap();
    assert_eq!(link.app_slug, "notion");
    assert_eq!(
        link.redirect_url,
        "https://auth.composio.dev/link/notion-123"
    );
    assert_eq!(link.auth_config_id.as_deref(), Some("ac-notion"));
    assert_eq!(link.connected_account_id.as_deref(), Some("ca-new"));
    assert_eq!(link.expires_at.as_deref(), Some("2026-12-28T00:00:00Z"));

    let requests = mock.requests();
    let config_request = requests
        .iter()
        .find(|record| record.path == "/api/v3/auth_configs")
        .expect("auth config lookup");
    assert!(config_request.query.contains("toolkit_slug=notion"));
    let link_request = requests
        .iter()
        .find(|record| record.path == "/api/v3/connected_accounts/link")
        .expect("link request");
    let body: Value = serde_json::from_str(&link_request.body).unwrap();
    assert_eq!(body["auth_config_id"], "ac-notion");
    assert_eq!(body["user_id"], "trellis-host");
}

#[test]
fn bot_composio_whitelist_persists_normalizes_and_renders_the_prompt_section() {
    let dir = tempfile::tempdir().unwrap();
    let config = BotConnectorsConfig {
        github: Default::default(),
        google: Default::default(),
        composio: BotComposioBinding {
            enabled: true,
            apps: vec![
                " Notion ".into(),
                "".into(),
                "SLACK".into(),
                "notion".into(),
                "google-calendar".into(),
            ],
            default_account_id: Some("  ca-notion  ".into()),
        },
    };
    let saved = save(dir.path(), config).unwrap();
    assert_eq!(
        saved.composio.apps,
        vec!["notion", "slack", "google-calendar"]
    );
    assert_eq!(
        saved.composio.default_account_id.as_deref(),
        Some("ca-notion")
    );
    assert_eq!(
        saved.composio_allowed_apps(),
        Some(vec![
            "notion".to_string(),
            "slack".to_string(),
            "google-calendar".to_string()
        ])
    );
    assert_eq!(load(dir.path()).unwrap(), saved);
    let raw: Value =
        serde_json::from_slice(&std::fs::read(super::config_path(dir.path())).unwrap()).unwrap();
    assert_eq!(raw["composio"]["enabled"], true);
    assert_eq!(
        raw["composio"]["apps"],
        json!(["notion", "slack", "google-calendar"])
    );

    let bad = BotConnectorsConfig {
        composio: BotComposioBinding {
            enabled: true,
            apps: vec!["bad slug".into()],
            default_account_id: None,
        },
        ..Default::default()
    };
    assert_eq!(
        save(dir.path(), bad).unwrap_err().code(),
        "BOT_INVALID_INPUT"
    );

    let disabled = BotConnectorsConfig::default();
    assert!(disabled.composio_allowed_apps().is_none());
    assert!(super::composio_tools_enabled(dir.path()));
    let enabled_empty = BotConnectorsConfig {
        composio: BotComposioBinding {
            enabled: true,
            apps: vec![],
            default_account_id: None,
        },
        ..Default::default()
    };
    assert!(enabled_empty.composio_allowed_apps().is_none());
    save(dir.path(), enabled_empty).unwrap();
    assert!(!super::composio_tools_enabled(dir.path()));
    save(dir.path(), saved).unwrap();

    let statuses = vec![connected_status()];
    let rendered = prompt_section_with_statuses(dir.path(), &statuses).expect("prompt section");
    assert!(rendered.contains("# Connectors"));
    assert!(rendered.contains("## Composio"));
    assert!(rendered.contains("notion, slack, google-calendar"));
    assert!(rendered.contains("bot_composio_search"));
    assert!(rendered.contains("bot_composio_execute"));
    assert!(rendered.contains("host API key configured (encrypted; never exposed to this bot)"));
    assert!(!rendered.contains("valid-key"));
}

#[test]
fn tool_summaries_are_filtered_to_the_bot_whitelist_and_whitelist_denials_are_hard() {
    let body = json!({
        "items": [
            {
                "slug": "NOTION_CREATE_PAGE",
                "name": "Create Notion page",
                "description": "Create a page in Notion",
                "toolkit": { "slug": "notion" },
                "input_parameters": { "type": "object" }
            },
            {
                "slug": "GITHUB_CREATE_ISSUE",
                "name": "Create GitHub issue",
                "description": "Create an issue",
                "toolkit": { "slug": "github" },
                "input_parameters": { "type": "object" }
            }
        ]
    });
    let tools = parse_tool_summaries(&body, &["notion".to_string()]);
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["tool_slug"], "NOTION_CREATE_PAGE");
    assert_eq!(tools[0]["toolkit"], "notion");
    assert_eq!(tools[0]["input_parameters"]["type"], "object");

    assert!(ensure_app_allowed(&["notion".to_string()], "Notion").is_ok());
    let denied = ensure_app_allowed(&["notion".to_string()], "github").unwrap_err();
    assert_eq!(denied.code(), "COMPOSIO_APP_NOT_ALLOWED");
    assert!(denied.to_string().contains("github"));
}

fn bot_with_composio(dir: &std::path::Path, enabled: bool, apps: &[&str]) {
    let config = BotConnectorsConfig {
        github: Default::default(),
        google: Default::default(),
        composio: BotComposioBinding {
            enabled,
            apps: apps.iter().map(|app| (*app).to_string()).collect(),
            default_account_id: None,
        },
    };
    save(dir, config).unwrap();
}

#[tokio::test]
async fn host_composio_proxy_searches_within_whitelist_and_blocks_unauthorized_apps() {
    let mock = Arc::new(MockComposio::default());
    let base = serve_mock(Arc::clone(&mock)).await;
    let (_vault, service) = vault_service();
    service
        .set(SecretScope::Composio, "global", "api_key", "valid-key")
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    bot_with_composio(dir.path(), true, &["notion"]);

    let found = bot_search(
        &service,
        dir.path(),
        &base,
        &json!({ "query": "create page" }),
    )
    .await
    .unwrap();
    assert_eq!(found["allowed_apps"], json!(["notion"]));
    let tools = found["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["tool_slug"], "NOTION_CREATE_PAGE");
    let search_request = mock
        .requests()
        .into_iter()
        .find(|record| record.path == "/api/v3/tools")
        .expect("tools request");
    assert!(search_request.query.contains("toolkit_slug=notion"));
    assert!(search_request.query.contains("query=create+page"));
    assert_eq!(search_request.api_key.as_deref(), Some("valid-key"));
    assert!(!found.to_string().contains("valid-key"));

    // Out-of-scope app filter: refused before any network request.
    let before = mock.requests().len();
    let denied = bot_search(&service, dir.path(), &base, &json!({ "app": "github" }))
        .await
        .unwrap_err();
    assert_eq!(denied.code(), "COMPOSIO_APP_NOT_ALLOWED");
    assert_eq!(mock.requests().len(), before);

    // Disabled composio: refused before any network request.
    bot_with_composio(dir.path(), false, &["notion"]);
    let disabled = bot_search(&service, dir.path(), &base, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(disabled.code(), "COMPOSIO_DISABLED");
    assert_eq!(mock.requests().len(), before);

    // Enabled but without any whitelisted app: refused before any network request.
    bot_with_composio(dir.path(), true, &[]);
    let empty = bot_search(&service, dir.path(), &base, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(empty.code(), "COMPOSIO_DISABLED");
    assert_eq!(mock.requests().len(), before);

    // Missing vault key: refused with a clear key error.
    bot_with_composio(dir.path(), true, &["notion"]);
    let (_empty_vault, empty_service) = vault_service();
    let no_key = bot_search(&empty_service, dir.path(), &base, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(no_key.code(), "COMPOSIO_KEY_MISSING");
    assert_eq!(mock.requests().len(), before);
}

#[tokio::test]
async fn host_composio_execute_blocks_out_of_scope_tools_and_runs_whitelisted_ones() {
    let mock = Arc::new(MockComposio::default());
    let base = serve_mock(Arc::clone(&mock)).await;
    let (_vault, service) = vault_service();
    service
        .set(SecretScope::Composio, "global", "api_key", "valid-key")
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    bot_with_composio(dir.path(), true, &["notion"]);

    // GitHub tool metadata resolves to github, which is not whitelisted:
    // refused before any execute call is made.
    let denied = bot_execute(
        &service,
        dir.path(),
        &base,
        &json!({ "tool_slug": "GITHUB_CREATE_ISSUE", "arguments": { "title": "x" } }),
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code(), "COMPOSIO_APP_NOT_ALLOWED");
    assert!(
        !mock
            .requests()
            .iter()
            .any(|record| record.path.contains("/tools/execute/")),
        "no execute request for an out-of-scope app"
    );

    let executed = bot_execute(
        &service,
        dir.path(),
        &base,
        &json!({
            "tool_slug": "NOTION_CREATE_PAGE",
            "arguments": { "title": "Hello" }
        }),
    )
    .await
    .unwrap();
    assert_eq!(executed["successful"], true);
    assert_eq!(executed["data"]["page_id"], "page-123");
    assert!(!executed.to_string().contains("valid-key"));

    let requests = mock.requests();
    let metadata = requests
        .iter()
        .find(|record| record.path == "/api/v3/tools/NOTION_CREATE_PAGE")
        .expect("tool metadata request");
    assert_eq!(metadata.api_key.as_deref(), Some("valid-key"));
    let execute = requests
        .iter()
        .find(|record| record.path == "/api/v3/tools/execute/NOTION_CREATE_PAGE")
        .expect("execute request");
    let body: Value = serde_json::from_str(&execute.body).unwrap();
    assert_eq!(body["arguments"]["title"], "Hello");
    assert_eq!(body["connected_account_id"], "ca-notion");
    assert_eq!(body["user_id"], "trellis-host");

    // Requesting an account that is not an active connection of this app is refused.
    let wrong_account = bot_execute(
        &service,
        dir.path(),
        &base,
        &json!({
            "tool_slug": "NOTION_CREATE_PAGE",
            "connected_account_id": "ca-slack"
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(wrong_account.code(), "COMPOSIO_ACCOUNT_NOT_ALLOWED");

    // No active connection for the whitelisted app is reported honestly.
    mock.accounts
        .lock()
        .unwrap()
        .retain(|account| account["id"] != "ca-notion");
    let disconnected = bot_execute(
        &service,
        dir.path(),
        &base,
        &json!({ "tool_slug": "NOTION_CREATE_PAGE" }),
    )
    .await
    .unwrap_err();
    assert_eq!(disconnected.code(), "COMPOSIO_APP_NOT_CONNECTED");

    // Invalid tool slug is rejected before network access.
    let before = mock.requests().len();
    let invalid = bot_execute(
        &service,
        dir.path(),
        &base,
        &json!({ "tool_slug": "NOTION CREATE PAGE" }),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid.code(), "COMPOSIO_TOOL_INVALID");
    assert_eq!(mock.requests().len(), before);

    // Keep the helper type used so dead-code warnings stay quiet in test builds.
    let _ = ComposioError::new("X", "y");
}

#[tokio::test]
async fn host_composio_execute_rejects_ambiguous_active_accounts_regardless_of_list_order() {
    let (_vault, service) = vault_service();
    service
        .set(SecretScope::Composio, "global", "api_key", "valid-key")
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    bot_with_composio(dir.path(), true, &["notion"]);

    for order in [
        ["ca-notion-a", "ca-notion-b"],
        ["ca-notion-b", "ca-notion-a"],
    ] {
        let mut config = load(dir.path()).unwrap();
        config.composio.default_account_id = None;
        save(dir.path(), config).unwrap();
        let mock = Arc::new(MockComposio::default());
        let base = serve_mock(Arc::clone(&mock)).await;
        *mock.accounts.lock().unwrap() = order
            .iter()
            .map(|id| {
                json!({
                    "id": id,
                    "toolkit": { "slug": "notion" },
                    "status": "ACTIVE",
                    "alias": format!("label-{id}"),
                    "is_disabled": false
                })
            })
            .collect();

        // No explicit id and no saved default: never blindly pick the first.
        let ambiguous = bot_execute(
            &service,
            dir.path(),
            &base,
            &json!({ "tool_slug": "NOTION_CREATE_PAGE", "arguments": {} }),
        )
        .await
        .unwrap_err();
        assert_eq!(ambiguous.code(), "COMPOSIO_ACCOUNT_REQUIRED");
        let message = ambiguous.to_string();
        assert!(message.contains("ca-notion-a"), "{message}");
        assert!(message.contains("ca-notion-b"), "{message}");
        assert!(message.contains("connected_account_id"), "{message}");
        assert!(
            !mock
                .requests()
                .iter()
                .any(|record| record.path.contains("/tools/execute/")),
            "ambiguous selection must not execute"
        );

        // A saved bot default binding selects that account independent of order.
        let mut config = load(dir.path()).unwrap();
        config.composio.default_account_id = Some("ca-notion-b".to_string());
        save(dir.path(), config).unwrap();
        let executed = bot_execute(
            &service,
            dir.path(),
            &base,
            &json!({ "tool_slug": "NOTION_CREATE_PAGE", "arguments": {} }),
        )
        .await
        .unwrap();
        assert_eq!(executed["successful"], true);
        let execute = mock
            .requests()
            .into_iter()
            .find(|record| record.path == "/api/v3/tools/execute/NOTION_CREATE_PAGE")
            .expect("execute request");
        let body: Value = serde_json::from_str(&execute.body).unwrap();
        assert_eq!(body["connected_account_id"], "ca-notion-b");
    }
}

#[tokio::test]
async fn connected_accounts_follow_cursor_pagination_and_report_page_failures() {
    let mock = Arc::new(MockComposio::default());
    let base = serve_mock(Arc::clone(&mock)).await;
    let (_vault, service) = vault_service();
    service
        .set(SecretScope::Composio, "global", "api_key", "valid-key")
        .unwrap();

    *mock.account_pages.lock().unwrap() = Some(vec![
        json!({
            "items": [{
                "id": "ca-page-1",
                "toolkit": { "slug": "notion" },
                "status": "ACTIVE",
                "is_disabled": false
            }],
            "next_cursor": "next-page"
        }),
        json!({
            "items": [{
                "id": "ca-page-2",
                "toolkit": { "slug": "slack" },
                "status": "ACTIVE",
                "is_disabled": false
            }],
            "next_cursor": null
        }),
    ]);
    let listed = status(&service, &base).await.unwrap();
    assert!(listed.configured);
    let ids: Vec<&str> = listed
        .accounts
        .iter()
        .map(|account| account.id.as_str())
        .collect();
    assert_eq!(ids, vec!["ca-page-1", "ca-page-2"]);
    let page_requests: Vec<Recorded> = mock
        .requests()
        .into_iter()
        .filter(|record| record.path == "/api/v3/connected_accounts")
        .collect();
    assert_eq!(page_requests.len(), 2);
    assert!(page_requests[0].query.contains("limit=100"));
    assert!(page_requests[1].query.contains("cursor=next-page"));
    assert!(page_requests[1].query.contains("limit=100"));

    // A later page failing is surfaced as an API error, not as "not connected".
    *mock.account_pages.lock().unwrap() = Some(vec![json!({
        "items": [{
            "id": "ca-page-1",
            "toolkit": { "slug": "notion" },
            "status": "ACTIVE",
            "is_disabled": false
        }],
        "next_cursor": "boom"
    })]);
    let failed = status(&service, &base).await.unwrap_err();
    assert_eq!(failed.code(), "COMPOSIO_API_ERROR");
}
