//! Command Code Account WS handlers: list, add, rename, select, remove, sign in
//! and out, and read the selected Account's usage. Keys never leave the host.

use super::*;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CommandCodeAccountIdPayload {
    account_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RenameCommandCodeAccountPayload {
    account_id: String,
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AddCommandCodeAccountPayload {
    name: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ListCommandCodeUsagePayload {
    #[serde(default)]
    force: bool,
}

fn account_id(payload: &Value) -> Result<CommandCodeAccountIdPayload, String> {
    serde_json::from_value(payload.clone()).map_err(|error| {
        format!("malformed Command Code account payload (want accountId): {error}")
    })
}

/// `list_commandcode_accounts` → the secret-free Account snapshot.
pub(super) async fn handle_list_commandcode_accounts(id: String) -> WsReply {
    ok_with_payload(id, &crate::acp::commandcode_accounts::snapshot())
}

/// `add_commandcode_account { name }` → the new signed-out Account.
pub(super) async fn handle_add_commandcode_account(id: String, payload: &Value) -> WsReply {
    let parsed: AddCommandCodeAccountPayload = match serde_json::from_value(payload.clone()) {
        Ok(parsed) => parsed,
        Err(error) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed add_commandcode_account payload (want name): {error}"),
            )
        }
    };
    match crate::acp::commandcode_accounts::add(&parsed.name) {
        Ok(account) => ok_with_payload(id, &account),
        Err(message) => WsReply::err(id, WsErrorCode::Unsupported, message),
    }
}

/// `rename_commandcode_account { accountId, name }` → `{}`.
pub(super) async fn handle_rename_commandcode_account(id: String, payload: &Value) -> WsReply {
    let parsed: RenameCommandCodeAccountPayload = match serde_json::from_value(payload.clone()) {
        Ok(parsed) => parsed,
        Err(error) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!(
                    "malformed rename_commandcode_account payload (want accountId, name): {error}"
                ),
            )
        }
    };
    match crate::acp::commandcode_accounts::rename(&parsed.account_id, &parsed.name) {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => WsReply::err(id, WsErrorCode::Unsupported, message),
    }
}

/// `set_default_commandcode_account { accountId }` → `{}`.
pub(super) async fn handle_set_default_commandcode_account(
    id: String,
    payload: &Value,
) -> WsReply {
    let parsed = match account_id(payload) {
        Ok(parsed) => parsed,
        Err(message) => return WsReply::err(id, WsErrorCode::Unsupported, message),
    };
    match crate::acp::commandcode_accounts::set_default(&parsed.account_id) {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => WsReply::err(id, WsErrorCode::Unsupported, message),
    }
}

/// `remove_commandcode_account { accountId }` → `{}`.
pub(super) async fn handle_remove_commandcode_account(id: String, payload: &Value) -> WsReply {
    let parsed = match account_id(payload) {
        Ok(parsed) => parsed,
        Err(message) => return WsReply::err(id, WsErrorCode::Unsupported, message),
    };
    match crate::acp::commandcode_accounts::remove(&parsed.account_id) {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => WsReply::err(id, WsErrorCode::Unsupported, message),
    }
}

/// `logout_commandcode_account { accountId }` → `{}`.
pub(super) async fn handle_logout_commandcode_account(id: String, payload: &Value) -> WsReply {
    let parsed = match account_id(payload) {
        Ok(parsed) => parsed,
        Err(message) => return WsReply::err(id, WsErrorCode::Unsupported, message),
    };
    match crate::acp::commandcode_accounts::logout(&parsed.account_id) {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => WsReply::err(id, WsErrorCode::Unsupported, message),
    }
}

/// `start_commandcode_login { accountId }` → `{}`: opens the CLI's login
/// console. The client lists again until the Account is signed in.
pub(super) async fn handle_start_commandcode_login(id: String, payload: &Value) -> WsReply {
    let parsed = match account_id(payload) {
        Ok(parsed) => parsed,
        Err(message) => return WsReply::err(id, WsErrorCode::Unsupported, message),
    };
    match crate::acp::commandcode_accounts::start_login(&parsed.account_id) {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => WsReply::err(id, WsErrorCode::Unsupported, message),
    }
}

/// `list_commandcode_usage { force? }` → `{ usage: [...] }` for the selected
/// Account. The CLI API is alpha; a failure answers with an error.
pub(super) async fn handle_list_commandcode_usage(id: String, payload: &Value) -> WsReply {
    let _parsed: ListCommandCodeUsagePayload =
        serde_json::from_value(payload.clone()).unwrap_or_default();
    match crate::acp::commandcode_accounts::usage().await {
        Ok(usage) => ok_with_payload(id, &json!({ "usage": [usage] })),
        Err(error) => {
            warn!(error = %error, "list_commandcode_usage failed");
            WsReply::err(id, WsErrorCode::Unsupported, error)
        }
    }
}
