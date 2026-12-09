//! Command Code Account WS handler: list the one local login the Command Code
//! CLI keeps on this host. Read-only: the CLI owns sign-in, and there is
//! nothing to choose or switch.

use super::*;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RenameCommandCodeAccountPayload {
    name: String,
}

/// `rename_commandcode_account { name }` → `{}`: Troupe's display name only;
/// the CLI's auth file is untouched.
pub(super) async fn handle_rename_commandcode_account(
    id: String,
    payload: &Value,
) -> WsReply {
    let parsed: RenameCommandCodeAccountPayload = match serde_json::from_value(payload.clone()) {
        Ok(parsed) => parsed,
        Err(error) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed rename_commandcode_account payload (want name): {error}"),
            )
        }
    };
    match crate::acp::commandcode_accounts::rename(&parsed.name) {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => {
            warn!(error = %message, "rename_commandcode_account failed");
            WsReply::err(id, WsErrorCode::Unsupported, message)
        }
    }
}

/// `logout_commandcode_account` → `{}`: runs `cmdc logout`, which removes the
/// CLI's auth file. Troupe's display name stays.
pub(super) async fn handle_logout_commandcode_account(id: String) -> WsReply {
    match crate::acp::commandcode_accounts::logout() {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => {
            warn!(error = %message, "logout_commandcode_account failed");
            WsReply::err(id, WsErrorCode::Unsupported, message)
        }
    }
}

/// `start_commandcode_login` → `{}`: the host opens the Command Code CLI's own
/// login console (`cmdc login`), which opens the browser. The client keeps
/// listing the accounts until it is signed in.
pub(super) async fn handle_start_commandcode_login(id: String) -> WsReply {
    match crate::acp::commandcode_accounts::start_login() {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(message) => {
            warn!(error = %message, "start_commandcode_login failed");
            WsReply::err(id, WsErrorCode::Unsupported, message)
        }
    }
}

/// `list_commandcode_accounts` → the secret-free Account snapshot.
pub(super) async fn handle_list_commandcode_accounts(id: String) -> WsReply {
    let snapshot = crate::acp::commandcode_accounts::snapshot();
    let signed_in = snapshot.accounts.first().and_then(|account| account.signed_in);
    info!(signed_in = ?signed_in, "Command Code account listed over ws");
    ok_with_payload(id, &snapshot)
}
