//! Antigravity OAuth credential parsing, refresh, and public identity lookup.
//!
//! Only the Account's own stored credential files are read through
//! [`crate::acp::cli_credential_lifecycle`]. Tokens are never logged, returned
//! in error messages, or written to any plaintext file here.

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::Value;

use crate::acp::login_claims::{identity_from_jwt, identity_from_value};

/// Standard Google OAuth token endpoint used when a credential omits `token_uri`.
pub(crate) const DEFAULT_TOKEN_URI: &str = "https://oauth2.googleapis.com/token";
/// Google's official OIDC userinfo endpoint, used when a refreshed response has
/// no `id_token` (the usual Google refresh response includes one).
const USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// An access token this close to expiry is refreshed before use.
const EXPIRY_MARGIN_SECS: i64 = 60;

/// One Antigravity credential document, tolerant of the bundled ACP server's
/// flat `acp_token.json` and the external CLI's nested `{"token": {...}}` file.
#[derive(Clone)]
pub(crate) struct AntigravityCredential {
    pub(crate) access_token: Option<String>,
    /// Unix epoch seconds when known.
    pub(crate) expires_at: Option<i64>,
    pub(crate) refresh_token: Option<String>,
    pub(crate) client_id: Option<String>,
    pub(crate) client_secret: Option<String>,
    pub(crate) token_uri: String,
    pub(crate) project_id: Option<String>,
    /// Public email/name already present in the credential document.
    pub(crate) identity: Option<String>,
}

impl std::fmt::Debug for AntigravityCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AntigravityCredential")
            .field("has_access_token", &self.access_token.is_some())
            .field("has_refresh_token", &self.refresh_token.is_some())
            .field("has_client", &(self.client_id.is_some() && self.client_secret.is_some()))
            .field("has_identity", &self.identity.is_some())
            .finish()
    }
}

/// Why a token could not be refreshed or read. Deliberately free of secrets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TokenError {
    MissingRefresh,
    Rejected(u16),
    Network,
    Unreadable,
}

/// Successful OAuth refresh response fields.
pub(crate) struct RefreshedToken {
    pub(crate) access_token: String,
    pub(crate) id_token: Option<String>,
}

/// Parse an Antigravity token JSON document. Returns `None` when the document
/// contains no credential or identity fields.
#[must_use]
pub(crate) fn parse_credential(contents: &str) -> Option<AntigravityCredential> {
    let value: Value = serde_json::from_str(contents).ok()?;
    let nested = value
        .get("token")
        .filter(|value| value.is_object())
        .or_else(|| value.get("tokens").filter(|value| value.is_object()));
    let strings = [nested, Some(&value)];
    let field = |keys: &[&str]| -> Option<String> {
        for candidate in strings.iter().flatten() {
            for key in keys {
                if let Some(text) = candidate.get(*key).and_then(Value::as_str) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() && !trimmed.chars().any(char::is_control) {
                        return Some(trimmed.to_string());
                    }
                }
            }
        }
        None
    };

    let access_token = field(&["access_token", "accessToken"]);
    let refresh_token = field(&["refresh_token", "refreshToken"]);
    let client_id = field(&["client_id", "clientId"]);
    let client_secret = field(&["client_secret", "clientSecret"]);
    let token_uri = field(&["token_uri", "tokenUri"]).unwrap_or_else(|| DEFAULT_TOKEN_URI.to_string());
    let project_id = field(&["project_id", "projectId"]);
    let expires_at = strings
        .iter()
        .flatten()
        .find_map(|candidate| {
            ["expires_at", "expiresAt", "expiry_date", "expiryDate", "expiry"]
                .iter()
                .find_map(|key| candidate.get(*key).and_then(parse_expiry))
        });
    let identity = strings
        .iter()
        .flatten()
        .find_map(|candidate| identity_from_value(candidate));

    if access_token.is_none()
        && refresh_token.is_none()
        && identity.is_none()
        && strings
            .iter()
            .flatten()
            .all(|candidate| candidate.get("id_token").is_none())
    {
        return None;
    }
    Some(AntigravityCredential {
        access_token,
        expires_at,
        refresh_token,
        client_id,
        client_secret,
        token_uri,
        project_id,
        identity,
    })
}

fn parse_expiry(value: &Value) -> Option<i64> {
    if let Some(number) = value.as_i64() {
        return Some(if number > 10_000_000_000 { number / 1000 } else { number });
    }
    if let Some(number) = value.as_f64() {
        let number = number as i64;
        return Some(if number > 10_000_000_000 { number / 1000 } else { number });
    }
    let text = value.as_str()?.trim();
    if let Ok(number) = text.parse::<i64>() {
        return Some(if number > 10_000_000_000 { number / 1000 } else { number });
    }
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|time| time.timestamp())
}

/// External CLI documents omit the client. Never mix halves from different sources.
fn select_oauth_client(
    runtime: (Option<&str>, Option<&str>),
    bundled: (Option<&str>, Option<&str>),
) -> Option<(String, String)> {
    [runtime, bundled].into_iter().find_map(|(id, secret)| {
        let id = id?.trim();
        let secret = secret?.trim();
        (!id.is_empty() && !secret.is_empty()).then(|| (id.to_owned(), secret.to_owned()))
    })
}

fn configured_oauth_client() -> Option<(String, String)> {
    let id = std::env::var("TRELLIS_ANTIGRAVITY_OAUTH_CLIENT_ID").ok();
    let secret = std::env::var("TRELLIS_ANTIGRAVITY_OAUTH_CLIENT_SECRET").ok();
    select_oauth_client(
        (id.as_deref(), secret.as_deref()),
        (
            option_env!("TRELLIS_ANTIGRAVITY_OAUTH_CLIENT_ID"),
            option_env!("TRELLIS_ANTIGRAVITY_OAUTH_CLIENT_SECRET"),
        ),
    )
}

impl AntigravityCredential {
    fn access_token_usable(&self, now: i64) -> bool {
        self.access_token.is_some()
            && self
                .expires_at
                .is_none_or(|expiry| expiry > now.saturating_add(EXPIRY_MARGIN_SECS))
    }

    /// Prefer document credentials. Only send the configured pair to Google.
    fn refresh_client(&self) -> Option<(String, String)> {
        match (&self.client_id, &self.client_secret) {
            (Some(id), Some(secret)) => Some((id.clone(), secret.clone())),
            _ if self.token_uri == DEFAULT_TOKEN_URI => configured_oauth_client(),
            _ => None,
        }
    }

    pub(crate) fn can_refresh(&self) -> bool {
        self.refresh_token.is_some() && self.refresh_client().is_some()
    }

    /// Whether this document can produce a Cloud Code access token, either
    /// directly or by refreshing it.
    pub(crate) fn can_fetch_quota(&self) -> bool {
        self.access_token.is_some() || self.can_refresh()
    }
}

/// HTTP client with the Windows system proxy fallback. Explicit proxy
/// environment variables keep winning (reqwest reads them by default); when
/// none are set and the Windows system proxy is on, its HTTP(S) endpoint is
/// attached the same way child processes get it.
pub(crate) fn http_client() -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().timeout(REQUEST_TIMEOUT);
    if !has_env_proxy() {
        if let Some(proxy) = crate::process_util::read_windows_system_proxy() {
            let url = proxy
                .https
                .as_deref()
                .or(proxy.http.as_deref())
                .or(proxy.all.as_deref());
            if let Some(url) = url.filter(|url| {
                url.starts_with("http://") || url.starts_with("https://")
            }) {
                if let Ok(proxy) = reqwest::Proxy::all(url) {
                    builder = builder.proxy(proxy);
                }
            }
        }
    }
    builder
        .build()
        .map_err(|_| "Could not prepare the Antigravity connection".to_string())
}

fn has_env_proxy() -> bool {
    std::env::vars_os().any(|(key, value)| {
        let key = key.to_string_lossy();
        let value = value.to_string_lossy();
        (key.eq_ignore_ascii_case("HTTP_PROXY")
            || key.eq_ignore_ascii_case("HTTPS_PROXY")
            || key.eq_ignore_ascii_case("ALL_PROXY"))
            && !value.trim().is_empty()
    })
}

/// In-memory cache of network-resolved identities, keyed by a one-way hash of
/// the credential fields that identify the login. A refresh-token-only file
/// would otherwise hit the token endpoint on every Account-list poll.
fn identity_cache() -> &'static parking_lot::Mutex<HashMap<u64, String>> {
    static CACHE: OnceLock<parking_lot::Mutex<HashMap<u64, String>>> = OnceLock::new();
    CACHE.get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
}

fn credential_cache_key(credential: &AntigravityCredential) -> Option<u64> {
    if credential.refresh_token.is_none() && credential.access_token.is_none() {
        return None;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    credential.client_id.hash(&mut hasher);
    credential.client_secret.hash(&mut hasher);
    credential.refresh_token.hash(&mut hasher);
    credential.access_token.hash(&mut hasher);
    credential.token_uri.hash(&mut hasher);
    Some(hasher.finish())
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

/// Exchange the stored refresh token for a fresh access token (and usually an
/// ID token). The token endpoint is the credential's own `token_uri`.
pub(crate) async fn refresh_access_token(
    client: &reqwest::Client,
    credential: &AntigravityCredential,
) -> Result<RefreshedToken, TokenError> {
    let Some(refresh_token) = credential.refresh_token.as_deref() else {
        return Err(TokenError::MissingRefresh);
    };
    let Some((client_id, client_secret)) = credential.refresh_client() else {
        return Err(TokenError::MissingRefresh);
    };
    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("client_id", &client_id)
        .append_pair("client_secret", &client_secret)
        .append_pair("refresh_token", refresh_token)
        .append_pair("grant_type", "refresh_token")
        .finish();
    let response = client
        .post(&credential.token_uri)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(form)
        .send()
        .await
        .map_err(|_| TokenError::Network)?;
    let status = response.status();
    if !status.is_success() {
        log::warn!(
            "[antigravity-oauth] token refresh answered HTTP {}",
            status.as_u16()
        );
        return Err(TokenError::Rejected(status.as_u16()));
    }
    let value: Value = response.json().await.map_err(|_| TokenError::Unreadable)?;
    let access_token = value
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_string)
        .ok_or(TokenError::Unreadable)?;
    let id_token = value
        .get("id_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_string);
    Ok(RefreshedToken {
        access_token,
        id_token,
    })
}

/// Use the stored access token when it is still valid, else refresh it.
pub(crate) async fn access_token(
    client: &reqwest::Client,
    credential: &AntigravityCredential,
) -> Result<String, TokenError> {
    if credential.access_token_usable(now_secs()) {
        if let Some(token) = &credential.access_token {
            return Ok(token.clone());
        }
    }
    if credential.can_refresh() {
        return refresh_access_token(client, credential)
            .await
            .map(|refreshed| refreshed.access_token);
    }
    if let Some(token) = &credential.access_token {
        return Ok(token.clone());
    }
    Err(TokenError::MissingRefresh)
}

/// Resolve the real Google email/name for an Account: public claims already in
/// the token document, else an OAuth refresh's ID token, else Google's OIDC
/// userinfo endpoint. `None` on any failure; no secret is logged.
pub(crate) async fn resolve_identity(
    client: &reqwest::Client,
    credential: &AntigravityCredential,
) -> Option<String> {
    if let Some(identity) = &credential.identity {
        return Some(identity.clone());
    }
    let cache_key = credential_cache_key(credential);
    if let Some(key) = cache_key {
        if let Some(identity) = identity_cache().lock().get(&key) {
            return Some(identity.clone());
        }
    }
    let (access_token, refreshed_identity) = if credential.access_token_usable(now_secs()) {
        (credential.access_token.clone(), None)
    } else if credential.can_refresh() {
        match refresh_access_token(client, credential).await {
            Ok(refreshed) => {
                let identity = refreshed.id_token.as_deref().and_then(identity_from_jwt);
                (Some(refreshed.access_token), identity)
            }
            Err(_) => {
                log::warn!("[antigravity-accounts] identity refresh failed");
                return None;
            }
        }
    } else {
        (credential.access_token.clone(), None)
    };
    if let Some(identity) = refreshed_identity {
        if let Some(key) = cache_key {
            identity_cache().lock().insert(key, identity.clone());
        }
        return Some(identity);
    }
    let access_token = access_token?;
    let response = client
        .get(USERINFO_URL)
        .bearer_auth(access_token)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        log::warn!(
            "[antigravity-accounts] identity lookup answered HTTP {}",
            response.status().as_u16()
        );
        return None;
    }
    let value: Value = response.json().await.ok()?;
    let identity = identity_from_value(&value)?;
    if let Some(key) = cache_key {
        identity_cache().lock().insert(key, identity.clone());
    }
    Some(identity)
}

#[cfg(test)]
#[path = "token_tests.rs"]
mod tests;
