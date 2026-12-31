//! Host-level routes: the `/health` capability probe and the idle-chat
//! window setting.

use std::net::SocketAddr;

use axum::{
    extract::{ConnectInfo, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::{Deserialize, Serialize};

use crate::web::host_policy;
use crate::web::ws::AppState;

/// Liveness + capability probe for the ACP web server. Returns JSON so the
/// web client can discover the server's write-admission policy
/// (`allowRemoteWrites`) instead of guessing from `window.location.hostname`
/// (wrong for Cloudflare tunnel domains). The admission bool mirrors the
/// EXACT per-request `check_local_only` admission for the requesting peer:
/// `!shared_live_writes_denied && (peer.is_loopback() || allow_remote_writes)`.
/// A loopback peer (e.g. a `localhost` browser on the standalone server, no
/// opt-in) is admitted regardless of `allow_remote_writes`, so `/health`
/// reports `true` for it — matching what its `/worktree/*` writes would face.
/// Desktop shared-live sets `shared_live_writes_denied` when sharing is
/// view-only, so it reports `false` for every peer (writes are genuinely
/// denied there); sharing with full control clears it, so tunnelled
/// (loopback) peers report `true`.
///
/// `setupRequired` (gh-1105) is always `false` here: the normal-mode router
/// registers no `/setup/*` routes, so advertising `true` would mount the
/// onboarding wizard against endpoints that 404 — bricking the client for
/// exactly the not-yet-persisted standalone installs the flag was meant to
/// help (an explicit-argv install, or a config file deleted post-boot).
/// Reconfiguration of a running server goes through `/server/config` and
/// Settings → Server instead. Only the setup-mode router's own `/health`
/// (`web::setup`) reports `true`.
pub(super) async fn health_check(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    rune_client: Option<Extension<RuneClientOn>>,
) -> impl IntoResponse {
    // The same predicate `/ws`, `/terminal/ws` and the write routes use.
    let allow = crate::web::capabilities::write_decision(
        peer,
        crate::web::capabilities::WriteFlags::from_state(&state),
    )
    .is_allowed();
    // Durable boundary log (AGENTS.md): record the capability-admission
    // decision. No peer address or credentials logged — only the decision
    // + whether the deployment-mode deny or opt-in governed it.
    tracing::debug!(
        target: "termul::web::router",
        allow_remote_writes = allow,
        shared_live_denied = state.shared_live_writes_denied,
        opt_in = state.allow_remote_writes,
        "health capability probe",
    );
    (
        StatusCode::OK,
        Json(HealthBody {
            status: "ok",
            allow_remote_writes: allow,
            case_insensitive_paths: PATHS_CASE_INSENSITIVE_BY_TARGET,
            setup_required: false,
            standalone_server: state.server_admin.is_some(),
            rune_client: rune_client.is_some_and(|Extension(RuneClientOn(on))| on),
            remote_policy: host_policy::current().as_str(),
        }),
    )
}

/// The source of truth for the web client's path case rule (#641). A per-volume
/// probe would need a path, and `/health` is host-wide.
const PATHS_CASE_INSENSITIVE_BY_TARGET: bool = cfg!(any(windows, target_os = "macos"));

/// `GET /health` response body.
#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HealthBody {
    status: &'static str,
    allow_remote_writes: bool,
    case_insensitive_paths: bool,
    /// `true` only on the setup-mode router (`web::setup`); normal mode
    /// always reports `false` — see [`health_check`].
    #[schemars(description = r#"`true` only while the server runs in first-run setup mode; `false` once it is configured."#)]
    setup_required: bool,
    /// `true` when served by standalone `troupe-server`; `false` on the
    /// desktop shared-live host.
    #[schemars(description = r#"`true` when served by standalone `troupe-server`; `false` on desktop shared-live remote."#)]
    standalone_server: bool,
    /// `true` when this host serves the Rune web client at `/rune/`.
    #[schemars(description = r#"`true` when this host serves the experimental Rune web client at `/rune/`, so `/?ui=rune` switches this device to it."#)]
    rune_client: bool,
    /// Administrator remote-access policy pinned at startup (`unrestricted`, `view-only`, or `off`).
    #[schemars(description = r#"Administrator remote-access policy pinned at startup: `unrestricted`, `view-only`, or `off`."#)]
    remote_policy: &'static str,
}

/// Whether the router serves the Rune web client, for `/health`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct RuneClientOn(pub bool);

/// `GET /host/agent-idle-window` — the live idle-chat window. Same `IpcResult`
/// envelope as the other host reads so the web client can parse it with
/// `getJson`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentIdleWindowBody {
    success: bool,
    data: crate::web::agent_reaper::AgentIdleWindowStatus,
}

pub(super) async fn agent_idle_window() -> impl IntoResponse {
    let data = crate::web::agent_reaper::resolved_agent_idle_window();
    tracing::debug!(
        target: "termul::web::agent_reaper",
        secs = data.secs,
        source = data.source,
        "agent idle window probe"
    );
    (StatusCode::OK, Json(idle_window_ok(data)))
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetAgentIdleWindowRequest {
    secs: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentIdleWindowError {
    success: bool,
    error: String,
    code: String,
}

fn idle_window_ok(data: crate::web::agent_reaper::AgentIdleWindowStatus) -> AgentIdleWindowBody {
    AgentIdleWindowBody {
        success: true,
        data,
    }
}

/// `POST /host/agent-idle-window` — save the Settings choice. A flag or
/// `$TERMUL_AGENT_IDLE_REAP_SECS` keeps the live window. View-only peers
/// (shared-live, or a remote peer without `--allow-remote-writes`) are refused.
pub(super) async fn set_agent_idle_window(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<SetAgentIdleWindowRequest>,
) -> Response {
    let allowed = crate::web::capabilities::write_decision(
        peer,
        crate::web::capabilities::WriteFlags::from_state(&state),
    )
    .is_allowed();
    if !allowed {
        tracing::info!(
            target: "termul::web::agent_reaper",
            "agent idle window change refused for a view-only peer"
        );
        return (
            StatusCode::FORBIDDEN,
            Json(AgentIdleWindowError {
                success: false,
                error: "this connection cannot change host settings".to_string(),
                code: "FORBIDDEN".to_string(),
            }),
        )
            .into_response();
    }
    if matches!(body.secs, Some(0)) {
        return (
            StatusCode::BAD_REQUEST,
            Json(AgentIdleWindowError {
                success: false,
                error: "agent idle window must be greater than 0 seconds".to_string(),
                code: "INVALID_IDLE_WINDOW".to_string(),
            }),
        )
            .into_response();
    }
    crate::web::agent_reaper::set_agent_idle_window_override(body.secs);
    let data = crate::web::agent_reaper::resolved_agent_idle_window();
    (StatusCode::OK, Json(idle_window_ok(data))).into_response()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FocusedSessionBody {
    success: bool,
    data: FocusedSessionStatus,
}

#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FocusedSessionStatus {
    session_id: Option<String>,
}

/// `GET /host/focused-session` — the session the main canvas last reported.
pub(super) async fn focused_session(State(state): State<AppState>) -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(FocusedSessionBody {
            success: true,
            data: FocusedSessionStatus {
                session_id: state.acp.focused_session_id().map(|id| id.0),
            },
        }),
    )
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetFocusedSessionRequest {
    session_id: Option<String>,
}

/// `POST /host/focused-session` — the renderer reports the active main-canvas
/// session (`null`: none). The focused agent is never idle-reaped; the previous
/// focused agent keeps the 2-hour window. View-only peers are refused.
pub(super) async fn set_focused_session(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<SetFocusedSessionRequest>,
) -> Response {
    let allowed = crate::web::capabilities::write_decision(
        peer,
        crate::web::capabilities::WriteFlags::from_state(&state),
    )
    .is_allowed();
    if !allowed {
        tracing::info!(
            target: "termul::web::agent_reaper",
            "focused session change refused for a view-only peer"
        );
        return (
            StatusCode::FORBIDDEN,
            Json(AgentIdleWindowError {
                success: false,
                error: "this connection cannot change host settings".to_string(),
                code: "FORBIDDEN".to_string(),
            }),
        )
            .into_response();
    }
    state.acp.set_focused_session(
        body.session_id
            .filter(|session_id| !session_id.is_empty())
            .map(crate::acp::SessionId),
    );
    (
        StatusCode::OK,
        Json(FocusedSessionBody {
            success: true,
            data: FocusedSessionStatus {
                session_id: state.acp.focused_session_id().map(|id| id.0),
            },
        }),
    )
        .into_response()
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReportAgentPresenceRequest {
    #[serde(default)]
    focused_session_id: Option<String>,
    #[serde(default)]
    app_visible: bool,
    #[serde(default)]
    user_active: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FocusedSessionReportBody {
    success: bool,
    data: FocusedSessionStatus,
}

/// `POST /host/agent-presence` — the renderer reports focused session, app
/// visibility and real user activity. Pure in-memory hints; missing or stale
/// reports fall back to the ordinary 3-minute background window.
pub(super) async fn report_agent_presence(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<ReportAgentPresenceRequest>,
) -> Response {
    let allowed = crate::web::capabilities::write_decision(
        peer,
        crate::web::capabilities::WriteFlags::from_state(&state),
    )
    .is_allowed();
    if !allowed {
        return (
            StatusCode::FORBIDDEN,
            Json(AgentIdleWindowError {
                success: false,
                error: "this connection cannot change host settings".to_string(),
                code: "FORBIDDEN".to_string(),
            }),
        )
            .into_response();
    }
    state
        .acp
        .report_agent_presence(crate::acp::manager::AgentPresenceReport {
            focused_session_id: body
                .focused_session_id
                .filter(|session_id| !session_id.is_empty())
                .map(crate::acp::SessionId),
            app_visible: body.app_visible,
            user_active: body.user_active,
        });
    (
        StatusCode::OK,
        Json(FocusedSessionReportBody {
            success: true,
            data: FocusedSessionStatus {
                session_id: state.acp.focused_session_id().map(|id| id.0),
            },
        }),
    )
        .into_response()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GroupHopLimitBody {
    success: bool,
    data: GroupHopLimitStatus,
}

#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GroupHopLimitStatus {
    limit: u32,
}

pub(super) async fn group_hop_limit() -> impl IntoResponse {
    let data = GroupHopLimitStatus {
        limit: crate::commands::bot_groups::current_group_hop_limit(),
    };
    (StatusCode::OK, Json(GroupHopLimitBody { success: true, data }))
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetGroupHopLimitRequest {
    limit: u32,
}

/// `POST /host/bot-group-hop-limit` — save the owner's group-chat ceiling.
/// Peer-mail hop limits are separate. View-only peers are refused.
pub(super) async fn set_group_hop_limit(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<SetGroupHopLimitRequest>,
) -> Response {
    let allowed = crate::web::capabilities::write_decision(
        peer,
        crate::web::capabilities::WriteFlags::from_state(&state),
    )
    .is_allowed();
    if !allowed {
        tracing::info!(
            target: "termul::web::router",
            "group chat hop limit change refused for a view-only peer"
        );
        return (
            StatusCode::FORBIDDEN,
            Json(AgentIdleWindowError {
                success: false,
                error: "this connection cannot change host settings".to_string(),
                code: "FORBIDDEN".to_string(),
            }),
        )
            .into_response();
    }
    if let Err(error) = crate::commands::bot_groups::apply_group_hop_limit(body.limit) {
        tracing::info!(
            target: "termul::web::router",
            "group chat hop limit rejected (limit {}): {}",
            body.limit,
            error
        );
        return (
            StatusCode::BAD_REQUEST,
            Json(AgentIdleWindowError {
                success: false,
                error,
                code: "INVALID_GROUP_HOP_LIMIT".to_string(),
            }),
        )
            .into_response();
    }
    let data = GroupHopLimitStatus {
        limit: crate::commands::bot_groups::current_group_hop_limit(),
    };
    tracing::info!(target: "termul::web::router", limit = data.limit, "group chat hop limit updated");
    (StatusCode::OK, Json(GroupHopLimitBody { success: true, data })).into_response()
}
