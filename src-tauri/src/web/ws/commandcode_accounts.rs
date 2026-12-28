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
///
/// `start_commandcode_login { accountId, apiKey }` uses the explicit API-key
/// fallback only: the host validates the key for that Account and stores it
/// encrypted, never opening a browser or a console. The request is accepted
/// only over the desktop Tauri IPC carrier; a present `apiKey` field
/// (including empty, null, or non-string values) never falls back to OAuth.
pub(super) async fn handle_start_commandcode_login(id: String, payload: &Value) -> WsReply {
    let parsed = match account_id(payload) {
        Ok(parsed) => parsed,
        Err(message) => return WsReply::err(id, WsErrorCode::Unsupported, message),
    };
    if let Some(api_key_value) = payload.get("apiKey") {
        let api_key = match api_key_value.as_str() {
            Some(value) => value,
            None => {
                return WsReply::err(
                    id,
                    WsErrorCode::Unsupported,
                    "Enter a Command Code API key.".to_string(),
                )
            }
        };
        return match crate::acp::commandcode_accounts::start_login_with_api_key(
            &parsed.account_id,
            api_key,
        )
        .await
        {
            Ok(()) => WsReply::ok(id, Some(json!({}))),
            Err(message) => WsReply::err(id, WsErrorCode::Unsupported, message),
        };
    }
    match crate::acp::commandcode_accounts::start_login(&parsed.account_id) {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => WsReply::err(id, WsErrorCode::Unsupported, message),
    }
}

/// `list_commandcode_usage` ignores its payload: the read always asks the CLI
/// API. The client sends `{ force? }` for symmetry with the other providers.
pub(super) async fn handle_list_commandcode_usage(id: String) -> WsReply {
    match crate::acp::commandcode_accounts::usage().await {
        Ok(usage) => ok_with_payload(id, &json!({ "usage": [usage] })),
        Err(error) => {
            warn!(error = %error, "list_commandcode_usage failed");
            WsReply::err(id, WsErrorCode::Unsupported, error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_present_api_key_field_never_falls_back_and_nothing_echoes_the_key() {
        let marker = "CMDCODE_HANDLER_KEY_MARKER_3c8e";
        let cases = [
            json!({ "accountId": "default", "apiKey": null }),
            json!({ "accountId": "default", "apiKey": 42 }),
            json!({ "accountId": "default", "apiKey": "" }),
            json!({ "accountId": "default", "apiKey": "   " }),
        ];
        for payload in cases {
            let reply = handle_start_commandcode_login("k".to_string(), &payload).await;
            assert!(!reply.ok, "{payload}");
            let error = reply.err.expect("error reply");
            assert_eq!(error.message, "Enter a Command Code API key.");
            assert!(!error.message.contains(marker));
        }
        for payload in [
            json!({ "accountId": "default", "apiKey": "bad\nkey" }),
            json!({ "accountId": "missing", "apiKey": format!("{marker}\nrest") }),
        ] {
            let reply = handle_start_commandcode_login("k".to_string(), &payload).await;
            assert!(!reply.ok, "{payload}");
            let error = reply.err.expect("error reply");
            assert_eq!(error.message, "That Command Code API key is not valid.");
            assert!(!error.message.contains(marker));
        }
        let malformed = handle_start_commandcode_login(
            "k".to_string(),
            &json!({ "apiKey": format!("{marker}\n") }),
        )
        .await;
        assert!(!malformed.ok);
        let error = malformed.err.expect("error reply");
        assert!(!error.message.contains(marker), "{error:?}");
    }
}
