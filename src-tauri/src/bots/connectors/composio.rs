//! Composio connector: encrypted API key custody plus host-proxied tool calls.
//!
//! The host keeps the user's Composio API key in the shared secret vault
//! (`composio:global:api_key`); the key is never returned to the renderer,
//! written to disk in plaintext, injected into a bot's environment or prompt,
//! or logged. All Composio HTTP calls happen in the Rust host with the
//! `x-api-key` header and the official v3 REST API.
//!
//! A bot only stores `{ enabled, apps }` in `.trellis/connectors.json`. When
//! that bot has Composio enabled with at least one whitelisted app, the host
//! MCP child exposes `bot_composio_search` and `bot_composio_execute`; both
//! verify the target app against that bot's whitelist before touching the
//! Composio API, and execution uses the vaulted key on the host side.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::secrets::{SecretScope, SecretService};

use super::{ConnectorId, ConnectorState, ConnectorStatus};

/// Official Composio REST API v3 base URL.
pub const COMPOSIO_API_BASE: &str = "https://backend.composio.dev/api/v3";
/// Vault owner used for the one host-wide Composio API key.
pub const COMPOSIO_KEY_OWNER: &str = "global";
/// Vault value name of the Composio API key.
pub const COMPOSIO_KEY_NAME: &str = "api_key";
/// Stable user id sent to Composio for this host's connections.
pub const COMPOSIO_USER_ID: &str = "trellis-host";
/// Environment override for the API base (tests and local proxies).
pub const COMPOSIO_API_BASE_ENV: &str = "TRELLIS_COMPOSIO_API_BASE";
/// Longest app slug accepted.
const MAX_APP_SLUG_CHARS: usize = 100;
/// Search results returned to a bot in one call.
const MAX_SEARCH_RESULTS: usize = 25;
/// Longest tool description kept in a search summary.
const MAX_TOOL_DESCRIPTION_CHARS: usize = 600;

/// A structured, value-free Composio failure. `Display` is `CODE: message`, so
/// the renderer and Tauri transports see the same stable prefix.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComposioError {
    pub code: &'static str,
    pub message: String,
}

impl ComposioError {
    #[must_use]
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    #[must_use]
    pub fn code(&self) -> &'static str {
        self.code
    }
}

impl std::fmt::Display for ComposioError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ComposioError {}

/// One connected account as listed by Composio `GET /connected_accounts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComposioConnectedAccount {
    pub id: String,
    pub app_slug: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    /// True when Composio reports the connection `ACTIVE` and not disabled.
    #[serde(default)]
    pub active: bool,
}

/// Key custody + connected account state returned to the renderer.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComposioStatus {
    pub configured: bool,
    pub accounts: Vec<ComposioConnectedAccount>,
}

/// The browser OAuth link created for one app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComposioOAuthLink {
    pub app_slug: String,
    pub redirect_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

/// Request body for initiating browser OAuth for one app.
#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartComposioOAuthRequest {
    pub app_slug: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_config_id: Option<String>,
}

/// Request body for saving and validating a Composio API key.
#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveComposioKeyRequest {
    pub api_key: String,
}

/// Configured API base, honoring the test/local override.
#[must_use]
pub fn api_base() -> String {
    std::env::var(COMPOSIO_API_BASE_ENV)
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| COMPOSIO_API_BASE.to_string())
}

fn string_field(value: &Value, keys: &[&str]) -> Option<String> {
    let object = value.as_object()?;
    for key in keys {
        if let Some(found) = object.get(*key).and_then(Value::as_str) {
            let trimmed = found.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut clipped: String = text.chars().take(max).collect();
    clipped.push('…');
    clipped
}

/// Validate and normalize a Composio app/toolkit slug.
pub fn normalize_app_slug(raw: &str) -> Result<String, ComposioError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_APP_SLUG_CHARS
        || !trimmed
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
    {
        return Err(ComposioError::new(
            "COMPOSIO_APP_INVALID",
            "应用标识只允许字母、数字、下划线或连字符（例如 notion、slack、googlecalendar）",
        ));
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn normalize_tool_slug(raw: &str) -> Result<String, ComposioError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > 200
        || !trimmed
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
    {
        return Err(ComposioError::new(
            "COMPOSIO_TOOL_INVALID",
            "工具标识只允许字母、数字、下划线或连字符（例如 NOTION_CREATE_PAGE）",
        ));
    }
    Ok(trimmed.to_string())
}

fn account_items(body: &Value) -> Vec<&Value> {
    if let Some(array) = body.as_array() {
        return array.iter().collect();
    }
    for key in [
        "items",
        "data",
        "connected_accounts",
        "connectedAccounts",
        "accounts",
    ] {
        if let Some(array) = body.get(key).and_then(Value::as_array) {
            return array.iter().collect();
        }
    }
    Vec::new()
}

fn nested_string(value: &Value, path: &[&str]) -> Option<String> {
    let mut cursor = value;
    for segment in path {
        cursor = cursor.get(*segment)?;
    }
    let trimmed = cursor.as_str()?.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn parse_connected_account(item: &Value) -> Option<ComposioConnectedAccount> {
    let app_slug = string_field(
        item,
        &["app_slug", "appSlug", "toolkit_slug", "toolkitSlug", "app"],
    )
    .or_else(|| nested_string(item, &["toolkit", "slug"]))
    .or_else(|| nested_string(item, &["toolkit", "name"]))?
    .trim()
    .to_ascii_lowercase();
    if app_slug.is_empty() {
        return None;
    }
    let id = string_field(item, &["id", "connected_account_id", "connectedAccountId"])
        .unwrap_or_else(|| app_slug.clone());
    let status = string_field(item, &["status"])
        .or_else(|| nested_string(item, &["state", "val", "status"]))
        .or_else(|| nested_string(item, &["state", "status"]))
        .unwrap_or_else(|| "UNKNOWN".to_string());
    let disabled = item
        .get("is_disabled")
        .or_else(|| item.get("isDisabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let account_label = string_field(item, &["account_label", "accountLabel", "alias"])
        .or_else(|| nested_string(item, &["state", "val", "displayName"]))
        .or_else(|| nested_string(item, &["state", "val", "email"]))
        .or_else(|| nested_string(item, &["state", "val", "username"]))
        .or_else(|| nested_string(item, &["state", "val", "workspace_name"]))
        .or_else(|| string_field(item, &["word_id", "wordId"]));
    let active = status.eq_ignore_ascii_case("ACTIVE") && !disabled;
    Some(ComposioConnectedAccount {
        id,
        app_slug,
        status,
        account_label,
        active,
    })
}

/// Parse `GET /connected_accounts` (object with `items`/`data`, or a bare
/// array) into the wire shape. Pure so tests cover every accepted shape.
#[must_use]
pub fn parse_connected_accounts(body: &Value) -> Vec<ComposioConnectedAccount> {
    account_items(body)
        .into_iter()
        .filter_map(parse_connected_account)
        .collect()
}

fn parse_redirect_url(body: &Value) -> Option<String> {
    string_field(
        body,
        &["redirect_url", "redirectUrl", "redirect_uri", "redirectUri"],
    )
    .or_else(|| nested_string(body, &["data", "redirect_url"]))
    .or_else(|| nested_string(body, &["data", "redirectUrl"]))
}

fn parse_error_detail(body: &Value, raw_text: &str) -> String {
    if let Some(message) = body
        .get("error")
        .and_then(|error| error.get("message").and_then(Value::as_str))
        .or_else(|| body.get("message").and_then(Value::as_str))
        .or_else(|| body.get("error").and_then(Value::as_str))
        .map(str::trim)
        .filter(|detail| !detail.is_empty())
    {
        return truncate_chars(message, 300);
    }
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return "empty response".to_string();
    }
    truncate_chars(trimmed, 300)
}

/// Pick the auth config id for `app_slug` from `GET /auth_configs` items.
/// Prefers an enabled config, Composio-managed first; `None` when the project
/// has no usable auth config for that toolkit.
#[must_use]
pub fn pick_auth_config_id(body: &Value, app_slug: &str) -> Option<String> {
    let want = app_slug.trim().to_ascii_lowercase();
    let mut fallback: Option<String> = None;
    for item in account_items(body) {
        let toolkit = string_field(item, &["toolkit_slug", "toolkitSlug"])
            .or_else(|| nested_string(item, &["toolkit", "slug"]))
            .map(|slug| slug.to_ascii_lowercase());
        if let Some(toolkit) = toolkit {
            if toolkit != want {
                continue;
            }
        }
        let status = string_field(item, &["status"]).unwrap_or_default();
        if status.eq_ignore_ascii_case("DISABLED") {
            continue;
        }
        let Some(id) = string_field(item, &["id", "auth_config_id", "authConfigId"]) else {
            continue;
        };
        let managed = item
            .get("is_composio_managed")
            .or_else(|| item.get("isComposioManaged"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if managed {
            return Some(id);
        }
        if fallback.is_none() {
            fallback = Some(id);
        }
    }
    fallback
}

fn parse_tool_summary(item: &Value, allowed: &[String]) -> Option<Value> {
    let slug = string_field(item, &["slug", "tool_slug", "name"])?;
    let toolkit = string_field(item, &["toolkit_slug", "toolkitSlug"])
        .or_else(|| nested_string(item, &["toolkit", "slug"]))
        .map(|slug| slug.to_ascii_lowercase())?;
    if !allowed.iter().any(|app| app.eq_ignore_ascii_case(&toolkit)) {
        return None;
    }
    let name = string_field(item, &["name", "display_name", "displayName"])
        .unwrap_or_else(|| slug.clone());
    let description = string_field(
        item,
        &["description", "human_description", "humanDescription"],
    )
    .map(|text| truncate_chars(&text, MAX_TOOL_DESCRIPTION_CHARS))
    .unwrap_or_default();
    let input_parameters = item
        .get("input_parameters")
        .or_else(|| item.get("inputParameters"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    Some(json!({
        "tool_slug": slug,
        "name": name,
        "description": description,
        "toolkit": toolkit,
        "input_parameters": input_parameters,
    }))
}

/// Parse `GET /tools` into compact summaries, hard-filtered to the bot's
/// whitelisted app slugs so out-of-scope schemas never reach the model.
#[must_use]
pub fn parse_tool_summaries(body: &Value, allowed_apps: &[String]) -> Vec<Value> {
    let allowed: Vec<String> = allowed_apps
        .iter()
        .map(|app| app.trim().to_ascii_lowercase())
        .collect();
    account_items(body)
        .into_iter()
        .filter_map(|item| parse_tool_summary(item, &allowed))
        .take(MAX_SEARCH_RESULTS)
        .collect()
}

fn parse_tool_toolkit(body: &Value, tool_slug: &str) -> Option<String> {
    let mut candidates: Vec<&Value> = vec![body];
    if let Some(items) = body.get("items").and_then(Value::as_array) {
        candidates.extend(items.iter());
    }
    if let Some(data) = body.get("data") {
        candidates.push(data);
        if let Some(items) = data.get("items").and_then(Value::as_array) {
            candidates.extend(items.iter());
        }
    }
    for candidate in candidates {
        let slug = string_field(candidate, &["slug", "tool_slug", "toolSlug"]);
        if let Some(found) = slug {
            if !found.eq_ignore_ascii_case(tool_slug) {
                continue;
            }
        } else if candidate.get("toolkit").is_none() && candidate.get("toolkit_slug").is_none() {
            continue;
        }
        if let Some(toolkit) = string_field(candidate, &["toolkit_slug", "toolkitSlug"])
            .or_else(|| nested_string(candidate, &["toolkit", "slug"]))
        {
            return Some(toolkit.trim().to_ascii_lowercase());
        }
    }
    None
}

/// Enforce that `toolkit` is in the bot's whitelist. Returns the error a tool
/// call sees; pure so tests cover the denial path without the network.
pub fn ensure_app_allowed(allowed_apps: &[String], toolkit: &str) -> Result<(), ComposioError> {
    if allowed_apps
        .iter()
        .any(|app| app.eq_ignore_ascii_case(toolkit.trim()))
    {
        Ok(())
    } else {
        Err(ComposioError::new(
            "COMPOSIO_APP_NOT_ALLOWED",
            format!("应用 `{toolkit}` 不在当前 Bot 的 Composio 白名单中，宿主已拦截该调用"),
        ))
    }
}

/// Cursor for the next page of `GET /connected_accounts`, when Composio
/// returned one. Accepts the camelCase/snake_case v3 shapes.
fn next_connected_accounts_cursor(body: &Value) -> Option<String> {
    string_field(
        body,
        &[
            "next_cursor",
            "nextCursor",
            "next_page_cursor",
            "nextPageCursor",
        ],
    )
    .or_else(|| nested_string(body, &["data", "next_cursor"]))
    .or_else(|| nested_string(body, &["data", "nextCursor"]))
    .or_else(|| nested_string(body, &["metadata", "next_cursor"]))
    .or_else(|| nested_string(body, &["metadata", "nextCursor"]))
}

/// Maximum connected-account pages fetched for one status/execute call. A
/// cursor loop hits this guard instead of hanging the host.
const MAX_CONNECTED_ACCOUNT_PAGES: usize = 500;

fn available_account_options(accounts: &[&ComposioConnectedAccount]) -> String {
    accounts
        .iter()
        .map(|account| match account.account_label.as_deref() {
            Some(label) if !label.trim().is_empty() => format!("{} ({label})", account.id),
            _ => account.id.clone(),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

struct ComposioClient {
    base: String,
    http: reqwest::Client,
}

impl ComposioClient {
    fn new(base_url: &str) -> Self {
        let base = base_url.trim().trim_end_matches('/').to_string();
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { base, http }
    }

    fn url_with_query(&self, path: &str, params: &[(&str, &str)]) -> String {
        let mut url = format!("{}{path}", self.base);
        if !params.is_empty() {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(params.iter().copied())
                .finish();
            url.push('?');
            url.push_str(&query);
        }
        url
    }

    async fn get_json(
        &self,
        path: &str,
        params: &[(&str, &str)],
        api_key: &str,
    ) -> Result<Value, ComposioError> {
        let response = self
            .http
            .get(self.url_with_query(path, params))
            .header("x-api-key", api_key)
            .header("accept", "application/json")
            .send()
            .await
            .map_err(|error| {
                ComposioError::new(
                    "COMPOSIO_UNREACHABLE",
                    format!("无法连接 Composio API：{error}"),
                )
            })?;
        self.read_json(response).await
    }

    async fn read_json(&self, response: reqwest::Response) -> Result<Value, ComposioError> {
        let status = response.status();
        let text = response.text().await.map_err(|error| {
            ComposioError::new(
                "COMPOSIO_RESPONSE_INVALID",
                format!("无法读取 Composio 响应：{error}"),
            )
        })?;
        let parsed = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
        if !status.is_success() {
            return Err(status_error(status.as_u16(), &parsed, &text));
        }
        if parsed.is_null() && !text.trim().is_empty() {
            return Err(ComposioError::new(
                "COMPOSIO_RESPONSE_INVALID",
                "Composio 返回了无法解析的 JSON 响应",
            ));
        }
        Ok(parsed)
    }

    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        api_key: &str,
        body: Option<Value>,
    ) -> Result<Value, ComposioError> {
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.base))
            .header("x-api-key", api_key)
            .header("accept", "application/json");
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|error| {
            ComposioError::new(
                "COMPOSIO_UNREACHABLE",
                format!("无法连接 Composio API：{error}"),
            )
        })?;
        self.read_json(response).await
    }

    /// Fetch every connected account page using Composio's cursor pagination.
    async fn fetch_connected_accounts(
        &self,
        api_key: &str,
    ) -> Result<Vec<ComposioConnectedAccount>, ComposioError> {
        let mut accounts = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors: HashSet<String> = HashSet::new();
        for _ in 0..MAX_CONNECTED_ACCOUNT_PAGES {
            let mut params: Vec<(&str, String)> = vec![("limit", "100".to_string())];
            if let Some(cursor) = cursor.as_deref() {
                params.push(("cursor", cursor.to_string()));
            }
            let borrowed: Vec<(&str, &str)> = params
                .iter()
                .map(|(key, value)| (*key, value.as_str()))
                .collect();
            let body = self
                .get_json("/connected_accounts", &borrowed, api_key)
                .await?;
            accounts.extend(parse_connected_accounts(&body));
            match next_connected_accounts_cursor(&body) {
                Some(next) => {
                    if !seen_cursors.insert(next.clone()) {
                        return Err(ComposioError::new(
                            "COMPOSIO_RESPONSE_INVALID",
                            "Composio 返回了重复的连接账号分页游标，已停止拉取以避免死循环",
                        ));
                    }
                    cursor = Some(next);
                }
                None => return Ok(accounts),
            }
        }
        Err(ComposioError::new(
            "COMPOSIO_RESPONSE_INVALID",
            format!(
                "Composio 连接账号分页超过 {MAX_CONNECTED_ACCOUNT_PAGES} 页仍未结束，已停止拉取"
            ),
        ))
    }

    async fn resolve_auth_config(
        &self,
        api_key: &str,
        app_slug: &str,
        explicit: Option<&str>,
    ) -> Result<String, ComposioError> {
        if let Some(id) = explicit.map(str::trim).filter(|id| !id.is_empty()) {
            return Ok(id.to_string());
        }
        let body = self
            .get_json("/auth_configs", &[("toolkit_slug", app_slug)], api_key)
            .await?;
        pick_auth_config_id(&body, app_slug).ok_or_else(|| {
            ComposioError::new(
                "COMPOSIO_AUTH_CONFIG_MISSING",
                format!(
                    "Composio 中尚未为应用 `{app_slug}` 配置可用的 Auth Config（鉴权配置）。请先在 Composio 控制台的 Auth Configs 中为该应用创建并启用一个 Auth Config，然后重试；不要伪造授权链接。"
                ),
            )
        })
    }

    async fn start_link(
        &self,
        api_key: &str,
        app_slug: &str,
        auth_config_id: Option<&str>,
    ) -> Result<ComposioOAuthLink, ComposioError> {
        let auth_config = self
            .resolve_auth_config(api_key, app_slug, auth_config_id)
            .await?;
        let body = json!({
            "auth_config_id": auth_config,
            "user_id": COMPOSIO_USER_ID,
        });
        let response = self
            .send(
                reqwest::Method::POST,
                "/connected_accounts/link",
                api_key,
                Some(body),
            )
            .await?;
        let redirect_url = parse_redirect_url(&response).ok_or_else(|| {
            ComposioError::new(
                "COMPOSIO_OAUTH_FAILED",
                "Composio 未返回 OAuth 跳转链接（redirect_url）；请检查该应用的 Auth Config 后重试",
            )
        })?;
        Ok(ComposioOAuthLink {
            app_slug: app_slug.to_string(),
            redirect_url,
            auth_config_id: Some(auth_config),
            connected_account_id: string_field(
                &response,
                &["connected_account_id", "connectedAccountId"],
            ),
            expires_at: string_field(&response, &["expires_at", "expiresAt"]),
        })
    }

    async fn search_tools(
        &self,
        api_key: &str,
        allowed_apps: &[String],
        query: Option<&str>,
    ) -> Result<Vec<Value>, ComposioError> {
        let joined = allowed_apps.join(",");
        let mut params: Vec<(&str, String)> =
            vec![("toolkit_slug", joined), ("limit", "50".to_string())];
        if let Some(query) = query {
            params.push(("query", query.to_string()));
        }
        let borrowed: Vec<(&str, &str)> = params
            .iter()
            .map(|(key, value)| (*key, value.as_str()))
            .collect();
        let body = self.get_json("/tools", &borrowed, api_key).await?;
        Ok(parse_tool_summaries(&body, allowed_apps))
    }

    async fn tool_toolkit(&self, api_key: &str, tool_slug: &str) -> Result<String, ComposioError> {
        let body = self
            .send(
                reqwest::Method::GET,
                &format!("/tools/{tool_slug}"),
                api_key,
                None,
            )
            .await?;
        parse_tool_toolkit(&body, tool_slug).ok_or_else(|| {
            ComposioError::new(
                "COMPOSIO_TOOL_INVALID",
                format!(
                    "Composio 未返回工具 `{tool_slug}` 所属应用，无法校验白名单，宿主已拒绝执行"
                ),
            )
        })
    }

    async fn execute_tool(
        &self,
        api_key: &str,
        tool_slug: &str,
        arguments: Value,
        connected_account_id: Option<&str>,
    ) -> Result<Value, ComposioError> {
        let mut body = json!({
            "arguments": arguments,
            "user_id": COMPOSIO_USER_ID,
        });
        if let Some(account_id) = connected_account_id {
            body["connected_account_id"] = Value::String(account_id.to_string());
        }
        let response = self
            .send(
                reqwest::Method::POST,
                &format!("/tools/execute/{tool_slug}"),
                api_key,
                Some(body),
            )
            .await?;
        let successful = response
            .get("successful")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if !successful {
            let detail = response
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Composio 工具执行失败")
                .to_string();
            return Err(ComposioError::new("COMPOSIO_TOOL_FAILED", detail));
        }
        Ok(response)
    }
}

fn status_error(status: u16, body: &Value, raw_text: &str) -> ComposioError {
    let detail = parse_error_detail(body, raw_text);
    if status == 401 || status == 403 {
        return ComposioError::new(
            "COMPOSIO_KEY_INVALID",
            format!("Composio API Key 无效或无权访问（HTTP {status}）：{detail}"),
        );
    }
    ComposioError::new(
        "COMPOSIO_API_ERROR",
        format!("Composio API 返回 HTTP {status}：{detail}"),
    )
}

fn vault_error(error: impl std::fmt::Display) -> ComposioError {
    ComposioError::new(
        "COMPOSIO_SECRET_UNAVAILABLE",
        format!("无法访问本机加密凭据存储：{error}"),
    )
}

/// Whether the host has a Composio API key stored. Never returns the key.
#[must_use]
pub fn key_configured(service: &SecretService) -> bool {
    service
        .contains(SecretScope::Composio, COMPOSIO_KEY_OWNER, COMPOSIO_KEY_NAME)
        .unwrap_or(false)
}

/// Resolve the vaulted Composio key for host-side API calls. Never log it.
pub fn resolve_key(service: &SecretService) -> Result<String, ComposioError> {
    match service
        .resolve(SecretScope::Composio, COMPOSIO_KEY_OWNER, COMPOSIO_KEY_NAME)
        .map_err(vault_error)?
    {
        Some(key) if !key.trim().is_empty() => Ok(key),
        _ => Err(ComposioError::new(
            "COMPOSIO_KEY_MISSING",
            "尚未在 Bot 设置 → 连接器中保存 Composio API Key",
        )),
    }
}

/// Validate `api_key` against Composio and, only when accepted, store it in
/// the encrypted vault. Returns the key status plus the connected accounts
/// fetched during validation.
pub async fn save_key(
    service: &SecretService,
    base_url: &str,
    api_key: &str,
) -> Result<ComposioStatus, ComposioError> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(ComposioError::new(
            "COMPOSIO_KEY_EMPTY",
            "请输入 Composio API Key",
        ));
    }
    if key
        .chars()
        .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err(ComposioError::new(
            "COMPOSIO_KEY_INVALID",
            "Composio API Key 不能包含空白或控制字符",
        ));
    }
    let client = ComposioClient::new(base_url);
    let accounts = client.fetch_connected_accounts(key).await?;
    service
        .set(
            SecretScope::Composio,
            COMPOSIO_KEY_OWNER,
            COMPOSIO_KEY_NAME,
            key,
        )
        .map_err(vault_error)?;
    log::info!("[composio] API key validated and stored in the encrypted vault");
    Ok(ComposioStatus {
        configured: true,
        accounts,
    })
}

/// Delete the stored key. Idempotent from the renderer's point of view.
pub fn delete_key(service: &SecretService) -> Result<ComposioStatus, ComposioError> {
    service
        .delete(SecretScope::Composio, COMPOSIO_KEY_OWNER, COMPOSIO_KEY_NAME)
        .map_err(vault_error)?;
    log::info!("[composio] API key removed from the encrypted vault");
    Ok(ComposioStatus::default())
}

/// Key state and the current project's connected accounts. A missing key is
/// reported honestly as `configured: false` with no network call.
pub async fn status(
    service: &SecretService,
    base_url: &str,
) -> Result<ComposioStatus, ComposioError> {
    if !key_configured(service) {
        return Ok(ComposioStatus::default());
    }
    let key = resolve_key(service)?;
    let client = ComposioClient::new(base_url);
    let accounts = client.fetch_connected_accounts(&key).await?;
    Ok(ComposioStatus {
        configured: true,
        accounts,
    })
}

/// Ask Composio for the browser OAuth link of `app_slug`. When the app has no
/// enabled Auth Config in the project, returns `COMPOSIO_AUTH_CONFIG_MISSING`
/// with honest guidance instead of fabricating a link.
pub async fn start_oauth(
    service: &SecretService,
    base_url: &str,
    request: &StartComposioOAuthRequest,
) -> Result<ComposioOAuthLink, ComposioError> {
    let app_slug = normalize_app_slug(&request.app_slug)?;
    let key = resolve_key(service)?;
    let client = ComposioClient::new(base_url);
    client
        .start_link(&key, &app_slug, request.auth_config_id.as_deref())
        .await
}

fn bot_composio_binding(bot_dir: &Path) -> Result<(Vec<String>, Option<String>), ComposioError> {
    let config = super::load(bot_dir).map_err(|error| {
        ComposioError::new(
            "COMPOSIO_CONFIG_INVALID",
            format!("无法读取该 Bot 的连接器配置：{}", error.code()),
        )
    })?;
    let allowed = config.composio_allowed_apps().ok_or_else(|| {
        ComposioError::new(
            "COMPOSIO_DISABLED",
            "当前 Bot 未启用 Composio 或尚未勾选任何已连接应用",
        )
    })?;
    let default_account_id = config
        .composio
        .default_account_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    Ok((allowed, default_account_id))
}

fn bot_allowed_apps(bot_dir: &Path) -> Result<Vec<String>, ComposioError> {
    Ok(bot_composio_binding(bot_dir)?.0)
}

/// Host proxy for `bot_composio_search`: searches tools only within the bot's
/// whitelisted apps. An explicit `app` outside the whitelist is refused before
/// any network call.
pub async fn bot_search(
    service: &SecretService,
    bot_dir: &Path,
    base_url: &str,
    input: &Value,
) -> Result<Value, ComposioError> {
    let allowed = bot_allowed_apps(bot_dir)?;
    let app_filter = match input.get("app").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => {
            let app = normalize_app_slug(raw)?;
            ensure_app_allowed(&allowed, &app)?;
            Some(app)
        }
        _ => None,
    };
    let query = input
        .get("query")
        .or_else(|| input.get("q"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let key = resolve_key(service)?;
    let client = ComposioClient::new(base_url);
    let scope = match &app_filter {
        Some(app) => vec![app.clone()],
        None => allowed.clone(),
    };
    let mut tools = client.search_tools(&key, &scope, query).await?;
    if let Some(app) = &app_filter {
        tools.retain(|tool| {
            tool.get("toolkit")
                .and_then(Value::as_str)
                .is_some_and(|toolkit| toolkit.eq_ignore_ascii_case(app))
        });
    }
    Ok(json!({
        "allowed_apps": allowed,
        "tools": tools,
    }))
}

fn tool_slug_from(input: &Value) -> Result<String, ComposioError> {
    let raw = input
        .get("tool_slug")
        .or_else(|| input.get("toolSlug"))
        .or_else(|| input.get("slug"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    normalize_tool_slug(raw)
}

fn arguments_from(input: &Value) -> Result<Value, ComposioError> {
    let arguments = input
        .get("arguments")
        .or_else(|| input.get("args"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    if !arguments.is_object() {
        return Err(ComposioError::new(
            "COMPOSIO_TOOL_INVALID",
            "bot_composio_execute 的 `arguments` 必须是 JSON 对象",
        ));
    }
    Ok(arguments)
}

/// Host proxy for `bot_composio_execute`: rejects tools outside the bot's
/// whitelisted apps (verified from Composio tool metadata), then executes with
/// the vaulted key and returns Composio's result.
pub async fn bot_execute(
    service: &SecretService,
    bot_dir: &Path,
    base_url: &str,
    input: &Value,
) -> Result<Value, ComposioError> {
    let (allowed, default_account_id) = bot_composio_binding(bot_dir)?;
    let tool_slug = tool_slug_from(input)?;
    let arguments = arguments_from(input)?;
    let requested_account = input
        .get("connected_account_id")
        .or_else(|| input.get("connectedAccountId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let key = resolve_key(service)?;
    let client = ComposioClient::new(base_url);
    let toolkit = client.tool_toolkit(&key, &tool_slug).await?;
    ensure_app_allowed(&allowed, &toolkit)?;
    let accounts = client.fetch_connected_accounts(&key).await?;
    let active: Vec<&ComposioConnectedAccount> = accounts
        .iter()
        .filter(|account| account.active && account.app_slug.eq_ignore_ascii_case(&toolkit))
        .collect();
    if active.is_empty() {
        return Err(ComposioError::new(
            "COMPOSIO_APP_NOT_CONNECTED",
            format!(
                "应用 `{toolkit}` 尚未在 Composio 中处于已连接（ACTIVE）状态，请先在 Bot 设置 → 连接器中完成授权"
            ),
        ));
    }
    let options = available_account_options(&active);
    let account_id = match requested_account {
        Some(requested) => active
            .iter()
            .find(|account| account.id == requested)
            .map(|account| account.id.clone())
            .ok_or_else(|| {
                ComposioError::new(
                    "COMPOSIO_ACCOUNT_NOT_ALLOWED",
                    format!(
                        "connected_account_id `{requested}` 不属于已授权的 {toolkit} 活跃连接；可选账号：{options}"
                    ),
                )
            })?,
        None => {
            if let Some(default_id) = default_account_id.as_deref() {
                active
                    .iter()
                    .find(|account| account.id == default_id)
                    .map(|account| account.id.clone())
                    .ok_or_else(|| {
                        ComposioError::new(
                            "COMPOSIO_ACCOUNT_NOT_ALLOWED",
                            format!(
                                "Bot 已保存的默认 Composio 账号 `{default_id}` 不是 {toolkit} 的活跃连接；可选账号：{options}。请更新默认绑定或显式传入 connected_account_id"
                            ),
                        )
                    })?
            } else if active.len() == 1 {
                active[0].id.clone()
            } else {
                return Err(ComposioError::new(
                    "COMPOSIO_ACCOUNT_REQUIRED",
                    format!(
                        "应用 `{toolkit}` 在 Composio 中有多个活跃连接账号（{options}），无法自动选择；请显式传入 connected_account_id，或在 Bot 连接器配置中保存 defaultAccountId 默认绑定后重试"
                    ),
                ));
            }
        }
    };
    client
        .execute_tool(&key, &tool_slug, arguments, Some(&account_id))
        .await
}

/// Fast host probe used by `bots_connectors_status`: key configured means the
/// connector is connected; no network call is made here.
#[must_use]
pub fn probe_status() -> ConnectorStatus {
    let configured = key_configured(&SecretService::global());
    ConnectorStatus {
        id: ConnectorId::Composio,
        name: ConnectorId::Composio.display_name().to_string(),
        description:
            "通过 Composio 加密托管 API Key 与浏览器 OAuth 连接 250+ 应用，由宿主代理执行并限定每个 Bot 可调用的应用。"
                .to_string(),
        state: if configured {
            ConnectorState::Connected
        } else {
            ConnectorState::NotConnected
        },
        connected: configured,
        available: true,
        account: None,
        host: Some("backend.composio.dev".to_string()),
        detail: configured.then(|| "已加密托管 API Key".to_string()),
        login_command: None,
        guidance: if configured {
            Some("在下方刷新已连接应用，或连接新应用完成浏览器 OAuth 授权。".to_string())
        } else {
            Some(
                "尚未保存 Composio API Key。在下方输入 Key 并保存校验后，即可连接 250+ 应用。"
                    .to_string(),
            )
        },
    }
}
