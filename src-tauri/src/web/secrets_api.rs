//! Secret vault routes: name a secret, save it, delete it, or ask whether it is
//! configured — never read it back.
//!
//! These exist because the renderer writes an MCP server's `env`/`headers`
//! values in place, and an encrypted value must stay on the host: the settings
//! form saves the value here and keeps `${NAME}` in the server config. The
//! reply carries a name and a yes/no; a value never crosses this boundary, and
//! no log line or error message carries one either.
//!
//! Every route sits behind the same local-only guard as the other host-state
//! writes (`check_local_only`): a secret is host state, and a remote client
//! cannot set or probe one.

use std::collections::BTreeMap;
use std::net::SocketAddr;

use axum::{
    body::Bytes,
    extract::{ConnectInfo, State},
    Json,
};
use serde::Deserialize;

use crate::secrets::{SecretError, SecretScope, SecretService};
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

impl SecretError {
    /// The stable wire code for a failed secret operation. The message is the
    /// error's own text, which carries a name at most — never a value.
    fn wire_code(&self) -> &'static str {
        match self {
            Self::Missing(_) => "SECRET_MISSING",
            Self::KeychainUnavailable => "KEYCHAIN_UNAVAILABLE",
            Self::InvalidName(_) => "SECRET_INVALID_NAME",
            Self::EmptyValue => "SECRET_EMPTY_VALUE",
            Self::VerifyFailed(_) => "SECRET_VERIFY_FAILED",
            Self::Store(_) => "SECRET_STORE_UNAVAILABLE",
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScopeRequest {
    pub scope: String,
    pub owner: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecretConfiguredRequest {
    pub scope: String,
    pub owner: String,
    #[serde(default)]
    pub names: Vec<String>,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecretSetRequest {
    pub scope: String,
    pub owner: String,
    pub name: String,
    pub value: String,
}

/// The one body that carries a value, so the one `Debug` that must not print
/// it: a `?`/`%` log call on this struct is a credential leak otherwise.
impl std::fmt::Debug for SecretSetRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretSetRequest")
            .field("scope", &self.scope)
            .field("owner", &self.owner)
            .field("name", &self.name)
            .field("value", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecretDeleteRequest {
    pub scope: String,
    pub owner: String,
    pub name: String,
}

/// `POST /secrets/configured` — body `{scope, owner, names}` →
/// `{configured: {name: bool}}`.
pub async fn configured(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<BTreeMap<String, bool>>> {
    if let Some(forbidden) = check_local_only::<BTreeMap<String, bool>>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/secrets/configured",
    ) {
        return Json(forbidden);
    }
    let request: SecretConfiguredRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "secrets: malformed configured request");
            return Json(IpcBody::err(
                "Malformed secret request",
                "SECRET_INVALID_REQUEST",
            ));
        }
    };
    let scope = match SecretScope::parse(&request.scope) {
        Some(scope) => scope,
        None => {
            return Json(IpcBody::err(
                format!("Unknown secret scope '{}'", request.scope),
                "SECRET_INVALID_SCOPE",
            ))
        }
    };
    let service = SecretService::global();
    let mut configured = BTreeMap::new();
    for name in request.names {
        match service.contains(scope, &request.owner, &name) {
            Ok(present) => {
                configured.insert(name, present);
            }
            Err(error) => {
                tracing::warn!(
                    scope = %request.scope,
                    owner = %request.owner,
                    code = error.wire_code(),
                    "secrets: configured check failed"
                );
                return Json(IpcBody::err(error.to_string(), error.wire_code()));
            }
        }
    }
    Json(IpcBody::ok(configured))
}

/// `POST /secrets/set` — body `{scope, owner, name, value}` → `{}`.
pub async fn set(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<()>> {
    if let Some(forbidden) = check_local_only::<()>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/secrets/set",
    ) {
        return Json(forbidden);
    }
    let request: SecretSetRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "secrets: malformed set request");
            return Json(IpcBody::err(
                "Malformed secret request",
                "SECRET_INVALID_REQUEST",
            ));
        }
    };
    write(SecretOp::Set, request).await
}

/// `POST /secrets/delete` — body `{scope, owner, name}` → `{}`.
pub async fn delete(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<()>> {
    if let Some(forbidden) = check_local_only::<()>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/secrets/delete",
    ) {
        return Json(forbidden);
    }
    let request: SecretDeleteRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "secrets: malformed delete request");
            return Json(IpcBody::err(
                "Malformed secret request",
                "SECRET_INVALID_REQUEST",
            ));
        }
    };
    write(
        SecretOp::Delete,
        SecretSetRequest {
            scope: request.scope,
            owner: request.owner,
            name: request.name,
            value: String::new(),
        },
    )
    .await
}

enum SecretOp {
    Set,
    Delete,
}

/// The shared tail of `set` and `delete`: validate the scope, run the vault
/// operation, and report only its outcome. The value is never logged.
async fn write(op: SecretOp, request: SecretSetRequest) -> Json<IpcBody<()>> {
    let scope = match SecretScope::parse(&request.scope) {
        Some(scope) => scope,
        None => {
            return Json(IpcBody::err(
                format!("Unknown secret scope '{}'", request.scope),
                "SECRET_INVALID_SCOPE",
            ))
        }
    };
    let service = SecretService::global();
    let outcome = match op {
        SecretOp::Set => service.set(scope, &request.owner, &request.name, &request.value),
        SecretOp::Delete => service.delete(scope, &request.owner, &request.name),
    };
    match outcome {
        Ok(()) => Json(IpcBody::ok(())),
        Err(error) => {
            tracing::warn!(
                scope = %request.scope,
                owner = %request.owner,
                name = %request.name,
                code = error.wire_code(),
                "secrets: write failed"
            );
            Json(IpcBody::err(error.to_string(), error.wire_code()))
        }
    }
}


