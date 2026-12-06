//! `pairing.create`: mint a short-lived pairing URL for a trusted operator.

use super::*;
use crate::web::auth::pairing::{can_create_pairing, pairing_url};
use crate::web::auth::registry::{Access, Approval};
use troupe_protocol::ws::{PairingCreatePayload, PairingCreateReply};


/// Re-read the live registry state before minting: access or approval may
/// have changed after this socket authenticated.
fn live_can_create_pairing(
    principal: &crate::web::auth::principal::DevicePrincipal,
    auth: &crate::web::auth::principal::RemoteAuth,
) -> bool {
    match principal {
        crate::web::auth::principal::DevicePrincipal::HostLocal { .. } => true,
        crate::web::auth::principal::DevicePrincipal::Device { device_id, .. } => {
            auth.device(device_id).is_some_and(|device| {
                !device.revoked
                    && matches!(device.access, Access::FullControl)
                    && matches!(device.approval, Approval::Approved)
            })
        }
        crate::web::auth::principal::DevicePrincipal::Legacy { .. } => false,
    }
}

fn refusal(id: String, code: &str, message: &str) -> WsReply {
    WsReply::err_with_code(id, code.to_string(), message.to_string())
}

/// Run `pairing.create {access}`. Capability classification deliberately
/// delegates trust authorization here: this is neither an ordinary write nor a
/// host-local-only request — approved full-control devices may use it too.
pub(super) async fn handle_pairing_create(id: String, payload: &Value, env: &HandlerEnv) -> WsReply {
    let Some(principal) = env.principal.get() else {
        return refusal(id, "PAIRING_NOT_AUTHORIZED", "only an approved full-control device or the host-local operator may create a pairing");
    };
    if !can_create_pairing(principal) {
        return refusal(id, "PAIRING_NOT_AUTHORIZED", "only an approved full-control device or the host-local operator may create a pairing");
    }
    let payload = match serde_json::from_value::<PairingCreatePayload>(payload.clone()) {
        Ok(payload) => payload,
        Err(_) => return WsReply::err(id, WsErrorCode::Unsupported, "malformed pairing.create payload (want access)"),
    };
    let access = match payload.access {
        troupe_protocol::ws::DeviceAccess::ViewOnly => Access::ViewOnly,
        troupe_protocol::ws::DeviceAccess::FullControl => Access::FullControl,
    };
    let Some(auth) = env.remote_auth() else {
        return refusal(id, "PAIRING_UNAVAILABLE", "this host has no remote device identity");
    };
    if !live_can_create_pairing(principal, &auth) {
        return refusal(id, "PAIRING_NOT_AUTHORIZED", "only an approved full-control device or the host-local operator may create a pairing");
    }
    let Some(listeners) = env.relay.listeners() else {
        return refusal(id, "PAIRING_UNAVAILABLE", "this host has no remote access route");
    };
    let status = listeners.status().await;
    let route = status
        .tunnel
        .or_else(|| status.lan.and_then(|lan| lan.urls.into_iter().next()));
    let Some(route) = route else {
        return refusal(id, "PAIRING_UNAVAILABLE", "no LAN listener or tunnel is sharing this host");
    };
    let grant = match auth.create_pairing(access, crate::web::auth::challenge::now(), crate::web::host_policy::current()) {
        Ok(grant) => grant,
        Err(error) => return refusal(id, error.code(), error.code()),
    };
    let host = auth.host();
    let url = match pairing_url(&route, &grant.code, &host.id, &host.public_spki) {
        Ok(url) => url,
        Err(error) => return refusal(id, error.code(), error.code()),
    };
    ok_with_payload(id, &PairingCreateReply { url, expires_at: grant.expires_at })
}
