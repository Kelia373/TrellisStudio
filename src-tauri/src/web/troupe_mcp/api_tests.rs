use std::net::SocketAddr;

use axum::body::Body;
use axum::extract::connect_info::MockConnectInfo;
use axum::http::{Method, Request};
use serde_json::{json, Value};
use tower::ServiceExt;

use super::*;

const LOOPBACK: &str = "127.0.0.1:50000";
const LAN: &str = "192.168.1.9:50000";

fn flags(allow_remote_writes: bool, shared_live_writes_denied: bool) -> WriteFlags {
    WriteFlags {
        allow_remote_writes,
        shared_live_writes_denied,
    }
}

async fn send(
    token_gated: bool,
    write_flags: WriteFlags,
    peer: &str,
    bearer: bool,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> Value {
    let peer: SocketAddr = peer.parse().expect("peer");
    let router = troupe_mcp_settings_router::<()>(McpRouteState {
        token_gated,
        write_flags,
    })
    .layer(MockConnectInfo(peer));
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .body(body.map_or_else(Body::empty, |body| Body::from(body.to_string())))
        .expect("request");
    if bearer {
        request.extensions_mut().insert(BearerVerified);
    }
    let response = router.oneshot(request).await.expect("response");
    assert_eq!(response.status(), 200, "refusals are HTTP 200 envelopes");
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("body");
    serde_json::from_slice(&bytes).expect("json")
}

fn code(reply: &Value) -> &str {
    reply["code"].as_str().unwrap_or("")
}

#[tokio::test]
async fn a_gated_host_needs_the_token_even_to_read() {
    let open = flags(false, false);
    let reply = send(true, open, LOOPBACK, false, Method::GET, STATUS_ROUTE, None).await;
    assert_eq!(code(&reply), "FORBIDDEN");
    // Admitted: this test binary never installs the host, so the service
    // itself answers.
    let reply = send(true, open, LAN, true, Method::GET, STATUS_ROUTE, None).await;
    assert_eq!(code(&reply), "CAPABILITY_UNAVAILABLE");
    let reply = send(
        false,
        open,
        LOOPBACK,
        false,
        Method::GET,
        STATUS_ROUTE,
        None,
    )
    .await;
    assert_eq!(code(&reply), "CAPABILITY_UNAVAILABLE");
    let reply = send(false, open, LAN, false, Method::GET, STATUS_ROUTE, None).await;
    assert_eq!(
        code(&reply),
        "FORBIDDEN",
        "ungated hosts serve loopback only"
    );
}

#[tokio::test]
async fn changes_follow_the_remote_write_rules() {
    let on = Some(json!({ "enabled": true }));
    let forget = Some(json!({ "clientId": "client-1" }));
    for (uri, body) in [(SETTINGS_ROUTE, &on), (FORGET_ROUTE, &forget)] {
        let reply = send(
            true,
            flags(false, false),
            LAN,
            true,
            Method::POST,
            uri,
            body.clone(),
        )
        .await;
        assert_eq!(
            code(&reply),
            "FORBIDDEN",
            "{uri}: remote peers are view-only"
        );
        let reply = send(
            true,
            flags(false, true),
            LOOPBACK,
            true,
            Method::POST,
            uri,
            body.clone(),
        )
        .await;
        assert_eq!(
            code(&reply),
            "FORBIDDEN",
            "{uri}: shared-live refuses changes"
        );
        let reply = send(
            true,
            flags(true, false),
            LAN,
            true,
            Method::POST,
            uri,
            body.clone(),
        )
        .await;
        assert_eq!(
            code(&reply),
            "CAPABILITY_UNAVAILABLE",
            "{uri}: --allow-remote-writes admits the change"
        );
    }
}

#[tokio::test]
async fn a_malformed_change_is_named() {
    let open = flags(false, false);
    let reply = send(
        true,
        open,
        LOOPBACK,
        true,
        Method::POST,
        SETTINGS_ROUTE,
        Some(json!({ "enabled": "yes" })),
    )
    .await;
    assert_eq!(code(&reply), "INVALID_REQUEST");
    let reply = send(
        true,
        open,
        LOOPBACK,
        true,
        Method::POST,
        SETTINGS_ROUTE,
        Some(json!({ "enabled": true, "token": "x" })),
    )
    .await;
    assert_eq!(
        code(&reply),
        "INVALID_REQUEST",
        "unknown fields are refused"
    );
    let reply = send(
        true,
        open,
        LOOPBACK,
        true,
        Method::POST,
        FORGET_ROUTE,
        Some(json!({})),
    )
    .await;
    assert_eq!(code(&reply), "INVALID_REQUEST");
}
