//! Session lifecycle WS handlers: resume/promote/close/dispose-ephemeral,
//! `list_sessions`, and `register_discovered_session`.

use super::*;

/// Frozen replay contract 1 (story 3): history reconstruction belongs to
/// `get_session_payload` / `recover_session_snapshot`; `resume_session` NEVER
/// emits replay events or a replay snapshot. Inject the explicit
/// `"replaySnapshot": null` marker into the ok payload at the WS boundary so
/// clients get an unambiguous signal — the shared `SessionReopenOutcome`
/// struct itself stays untouched for story 3.
pub(super) fn resume_ok_payload(
    id: String,
    outcome: &crate::acp::manager::SessionReopenOutcome,
) -> WsReply {
    let mut value = serde_json::to_value(outcome).unwrap_or_else(|e| {
        warn!("[ws] failed to serialize resume_session outcome: {e}");
        json!({})
    });
    if let Some(obj) = value.as_object_mut() {
        obj.insert("replaySnapshot".to_string(), Value::Null);
    }
    WsReply::ok(id, Some(value))
}

/// `resume_session` → `AcpManager::resume_session(agent_id, session_id, cwd, additional_directories)`.
/// Reply payload = the camelCase reopen option snapshot + the explicit
/// `"replaySnapshot": null` marker (CAP-11; see [`resume_ok_payload`]).
pub(super) async fn handle_resume_session(
    id: String,
    payload: &Value,
    acp: &Arc<AcpManager>,
    registry: &Arc<ProjectRegistry>,
) -> WsReply {
    let parsed: LoadResumeSessionPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed resume_session payload (want agentId, sessionId, cwd): {e}"),
            )
        }
    };
    let cwd = match cwd_for_reopen(
        acp,
        registry.as_ref(),
        &parsed.agent_id,
        &parsed.session_id.0,
        &parsed.cwd,
    )
    .await
    {
        Ok(cwd) => cwd,
        Err(message) => {
            return WsReply::err(id, WsErrorCode::Unsupported, message);
        }
    };
    match acp
        .resume_session(
            &parsed.agent_id,
            parsed.session_id,
            cwd,
            parsed.additional_directories,
            parsed.mcp_servers,
        )
        .await
    {
        Ok(outcome) => resume_ok_payload(id, &outcome),
        Err(e) => acp_err_to_reply(id, e),
    }
}

/// `close_session` → `AcpManager::close_session(agent_id, session_id)`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloseSessionPayload {
    agent_id: crate::acp::AgentId,
    session_id: crate::acp::SessionId,
}

/// `promote_session` WS request payload (story 8). Mirrors
/// `close_session`'s `{agentId, sessionId}` shape.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PromoteSessionPayload {
    agent_id: crate::acp::AgentId,
    session_id: crate::acp::SessionId,
    #[serde(default)]
    bot_home_txn: Option<String>,
    /// Strict hot-switch atomic commit fields (additive).
    #[serde(default)]
    bot_home: Option<bool>,
    #[serde(default)]
    binding: Option<crate::routing::SessionActiveBinding>,
    #[serde(default)]
    switch_record: Option<crate::acp::session_persistence::AgentSwitchRecord>,
}

/// `promote_session` → `AcpManager::promote_session(agent_id, session_id)`.
/// Story 8 (ephemeral warm pool): promotes a backend-ephemeral warm-pool
/// session to durable — the driver registers the persistence metadata captured
/// at `session/new` and clears the ephemeral mark, so the first real prompt
/// persists. Idempotent for already-durable sessions; `not_found` for sessions
/// the driver never created.
pub(super) async fn handle_promote_session(
    id: String,
    payload: &Value,
    acp: &Arc<AcpManager>,
) -> WsReply {
    let parsed: PromoteSessionPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            tracing::warn!(
                target: "termul::web::ws",
                error = %e,
                "promote_session: malformed payload"
            );
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed promote_session payload (want agentId, sessionId): {e}"),
            );
        }
    };
    let session_id = parsed.session_id.clone();
    let commit =
        (parsed.bot_home.is_some() || parsed.binding.is_some() || parsed.switch_record.is_some())
            .then_some(crate::acp::manager::PromoteCommit {
                bot_home: parsed.bot_home,
                binding: parsed.binding,
                switch_record: parsed.switch_record,
            });
    match acp
        .promote_session_with_commit(
            &parsed.agent_id,
            parsed.session_id,
            parsed.bot_home_txn,
            commit,
        )
        .await
    {
        Ok(session_binding) => {
            tracing::info!(
                target: "termul::web::ws",
                agent_id = %parsed.agent_id,
                session_id = %session_id,
                "promote_session: warm-pool session promoted to durable"
            );
            let payload = match session_binding {
                Some(binding) => json!({ "sessionBinding": binding }),
                None => json!({}),
            };
            WsReply::ok(id, Some(payload))
        }
        // An unknown session id is a lookup failure, not an unsupported call
        // (mirrors the `unknown agent` mapping in `acp_err_to_reply`).
        Err(e) if e.starts_with("unknown session") => {
            tracing::warn!(
                target: "termul::web::ws",
                agent_id = %parsed.agent_id,
                session_id = %session_id,
                error = %e,
                "promote_session: unknown session"
            );
            WsReply::err(id, WsErrorCode::NotFound, e)
        }
        Err(e) => {
            tracing::warn!(
                target: "termul::web::ws",
                agent_id = %parsed.agent_id,
                session_id = %session_id,
                error = %e,
                "promote_session: promotion failed"
            );
            acp_err_to_reply(id, e)
        }
    }
}

pub(super) async fn handle_dispose_ephemeral_session(
    id: String,
    payload: &Value,
    acp: &Arc<AcpManager>,
    relay: &Arc<WsRelaySink>,
    subscribed_clients: &Subscriptions,
) -> WsReply {
    let parsed: CloseSessionPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!(
                    "malformed dispose_ephemeral_session payload (want agentId, sessionId): {e}"
                ),
            )
        }
    };
    let disposed_session_id = parsed.session_id.clone();
    let result = acp
        .dispose_ephemeral_session(&parsed.agent_id, parsed.session_id)
        .await;
    match result {
        Ok(()) => {
            for client_id in subscribed_clients.remove_session(&disposed_session_id.0) {
                relay.unsubscribe(&disposed_session_id.0, client_id);
            }
            relay.forget_session(&disposed_session_id.0).await;
            WsReply::ok(id, Some(json!({})))
        }
        Err(e) => acp_err_to_reply(id, e),
    }
}

pub(super) async fn handle_close_session(
    id: String,
    payload: &Value,
    acp: &Arc<AcpManager>,
) -> WsReply {
    let parsed: CloseSessionPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed close_session payload (want agentId, sessionId): {e}"),
            )
        }
    };
    let result = acp.close_session(&parsed.agent_id, parsed.session_id).await;
    match result {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(e) => acp_err_to_reply(id, e),
    }
}

/// Folder `list_sessions` asks the agent to list.
///
/// Desktop IPC (`Carrier::Ipc`) keeps the client cwd. A remote `/ws` client
/// (including a view-only peer; `list_sessions` is a read) cannot pick an
/// arbitrary folder. A supplied cwd is canonicalized (it must exist and be a directory; `..`
/// and symlinks cannot walk out) and is then checked with a component-wise
/// `Path::starts_with` against a similarly canonicalized project root.
/// Verbatim `\\?\` prefixes are stripped on both sides first so a Windows
/// prefix mismatch cannot pass or fail the check by itself. With `projectId`,
/// the cwd must sit inside that project. Without `projectId`, a cwd inside
/// any registered project is accepted. If cwd is omitted, the host uses the
/// named project or the host default.
pub(super) fn resolve_list_sessions_cwd(
    carrier: crate::web::capabilities::Carrier,
    registry: &crate::web::project_registry::ProjectRegistry,
    project_id: Option<&str>,
    client_cwd: Option<&str>,
) -> Result<Option<String>, String> {
    if let Some(cwd) = client_cwd.map(str::trim).filter(|value| !value.is_empty()) {
        match crate::acp::quick_chat::listing_decision(cwd) {
            crate::acp::quick_chat::ListingDecision::Locked(path) => return Ok(Some(path)),
            crate::acp::quick_chat::ListingDecision::Rejected(message) => return Err(message),
            crate::acp::quick_chat::ListingDecision::NotQuick => {}
        }
    }
    if carrier == crate::web::capabilities::Carrier::Ipc {
        return Ok(client_cwd.map(str::to_string));
    }

    let cwd = client_cwd.map(str::trim).filter(|value| !value.is_empty());
    let explicit_id = project_id.map(str::trim).filter(|value| !value.is_empty());

    if let Some(id) = explicit_id {
        let ctx = registry
            .switch_context(id)
            .ok_or_else(|| format!("project '{id}' not found"))?;
        return listing_cwd_for_project(registry, &ctx.project_id, &ctx.cwd, cwd);
    }

    if let Some(cwd) = cwd {
        let resolved = canonicalize_list_cwd(cwd)?;
        if !cwd_is_inside_any_registered_root(registry, &resolved) {
            return Err("list_sessions cwd must be a registered project folder".to_string());
        }
        return Ok(Some(listing_path_string(&resolved)));
    }

    let default_id = registry
        .snapshot()
        .default_project_id
        .ok_or_else(|| "list_sessions needs an active project folder".to_string())?;
    let ctx = registry
        .switch_context(&default_id)
        .ok_or_else(|| "list_sessions needs an active project folder".to_string())?;
    Ok(Some(ctx.cwd))
}

fn listing_cwd_for_project(
    registry: &crate::web::project_registry::ProjectRegistry,
    project_id: &str,
    project_cwd: &str,
    client_cwd: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(cwd) = client_cwd else {
        return Ok(Some(project_cwd.to_string()));
    };
    let resolved = canonicalize_list_cwd(cwd)?;
    let root = registry
        .canonical_root(project_id)
        .ok_or_else(|| "list_sessions cwd must be the active project folder".to_string())?;
    if !cwd_is_inside_root(&resolved, &root) {
        return Err("list_sessions cwd must be the active project folder".to_string());
    }
    Ok(Some(listing_path_string(&resolved)))
}

fn cwd_is_inside_any_registered_root(
    registry: &crate::web::project_registry::ProjectRegistry,
    resolved: &std::path::Path,
) -> bool {
    registry.snapshot().projects.iter().any(|project| {
        registry
            .canonical_root(&project.id)
            .is_some_and(|root| cwd_is_inside_root(resolved, &root))
    })
}

/// Component-wise containment after both sides are canonicalized and any
/// Windows verbatim prefix is stripped. Do not compare raw strings: a
/// prefix check on `"<root>\\..\\.."` would incorrectly succeed.
fn cwd_is_inside_root(resolved: &std::path::Path, root: &std::path::Path) -> bool {
    listing_path_buf(resolved).starts_with(listing_path_buf(root))
}

fn canonicalize_list_cwd(cwd: &str) -> Result<std::path::PathBuf, String> {
    let refused =
        || "list_sessions cwd must be an existing folder inside a registered project".to_string();
    let resolved = std::fs::canonicalize(cwd).map_err(|_| refused())?;
    let metadata = std::fs::metadata(&resolved).map_err(|_| refused())?;
    if !metadata.is_dir() {
        return Err(refused());
    }
    Ok(resolved)
}

fn listing_path_buf(path: &std::path::Path) -> std::path::PathBuf {
    std::path::PathBuf::from(listing_path_string(path))
}

/// Cwd for `resume_session` and `load_session`.
///
/// A quick session ignores the client path. The host derives
/// `~/.troupe/quick-chats/<id>`. A client path that claims that root is
/// refused for every other session, on desktop IPC and on `/ws`.
///
/// A persisted project session must reopen in its persisted directory, in a
/// managed worktree of that project, or inside the worktree recorded on the
/// session. A missing/invalid recorded worktree, a nested registered project,
/// or another checkout is refused instead of falling back. Legacy/unassigned
/// records may only keep their persisted folder. A live ephemeral session is
/// accepted only when the agent proves it is ephemeral and reports its live
/// session root; a missing, unreadable or corrupt record is refused with a
/// relocate hint rather than treated as ephemeral.
pub(super) async fn cwd_for_reopen(
    acp: &Arc<AcpManager>,
    registry: &ProjectRegistry,
    agent_id: &crate::acp::AgentId,
    session_id: &str,
    client_cwd: &str,
) -> Result<String, String> {
    let metadata = match acp.persistence() {
        Some(persistence) => match persistence.metadata(session_id) {
            Ok(metadata) => Some(metadata),
            Err(crate::acp::session_persistence::SessionPersistenceError::SessionNotFound) => None,
            Err(error) => {
                return Err(format!(
                    "this session's saved record could not be read ({error}); reopen it from history or relocate the folder"
                ));
            }
        },
        None => None,
    };
    if let Some(metadata) = metadata {
        return resolve_persisted_cwd(registry, &metadata, client_cwd).await;
    }
    cwd_for_live_ephemeral(acp, agent_id, session_id, client_cwd).await
}

const REOPEN_DIR_UNKNOWN: &str =
    "cannot determine this session's working directory; reopen it from history or relocate the folder";

async fn cwd_for_live_ephemeral(
    acp: &Arc<AcpManager>,
    agent_id: &crate::acp::AgentId,
    session_id: &str,
    client_cwd: &str,
) -> Result<String, String> {
    let ephemeral = acp
        .is_ephemeral_session(agent_id, crate::acp::SessionId(session_id.to_string()))
        .await;
    if !matches!(ephemeral, Ok(true)) {
        return Err(REOPEN_DIR_UNKNOWN.to_string());
    }
    reject_quick_root(client_cwd)?;
    let client_trim = client_cwd.trim();
    if client_trim.is_empty() {
        return Err("cwd is required".to_string());
    }
    let client_dir =
        canonical_session_dir(client_trim).ok_or_else(|| REOPEN_DIR_UNKNOWN.to_string())?;
    let roots = acp
        .agent_session_roots(agent_id)
        .await
        .map_err(|_| REOPEN_DIR_UNKNOWN.to_string())?;
    let live_root = roots
        .into_iter()
        .find(|(id, _)| id == session_id)
        .and_then(|(_, path)| canonical_session_dir(&plain_session_dir(&path)))
        .ok_or_else(|| REOPEN_DIR_UNKNOWN.to_string())?;
    if client_dir != live_root {
        return Err("cwd does not match this session's live working directory".to_string());
    }
    Ok(plain_session_dir(&client_dir))
}

pub(super) async fn resolve_persisted_cwd(
    registry: &ProjectRegistry,
    metadata: &crate::acp::session_persistence::SessionMetadata,
    client_cwd: &str,
) -> Result<String, String> {
    if metadata.kind == crate::acp::session_persistence::SessionKind::Quick {
        let chat_id = metadata.quick_chat_id.as_deref().unwrap_or("");
        return crate::acp::quick_chat::cwd_for_quick_session(chat_id);
    }
    reject_quick_root(client_cwd)?;
    let client_trim = client_cwd.trim();
    if client_trim.is_empty() {
        return Err("cwd is required".to_string());
    }
    let client_dir = canonical_session_dir(client_trim)
        .ok_or_else(|| "the session working directory is not an existing folder".to_string())?;
    if metadata.cwd.trim().is_empty() {
        return Err(
            "this session's saved record has no working directory; reopen it from history or relocate the folder"
                .to_string(),
        );
    }
    let recorded_worktree = match metadata.worktree_path.as_deref() {
        Some(path) => Some(canonical_session_dir(path).ok_or_else(|| {
            "the session's recorded worktree is no longer available; relocate the folder instead of reopening in another checkout"
                .to_string()
        })?),
        None => None,
    };
    let persisted_dir = canonical_session_dir(&metadata.cwd).ok_or_else(|| {
        "the session's persisted working directory is no longer available; relocate the folder"
            .to_string()
    })?;
    let persisted_project = metadata
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .filter(|id| *id != crate::acp::session_persistence::UNASSIGNED_PROJECT_ID);
    if let Some(project_id) = persisted_project {
        let snapshot = registry.snapshot();
        if let Some(project) = snapshot
            .projects
            .iter()
            .find(|project| project.id == project_id)
        {
            let project_root = project
                .path
                .as_deref()
                .and_then(canonical_session_dir)
                .ok_or_else(|| {
                    "the session's persisted project folder is no longer available; relocate the folder"
                        .to_string()
                })?;
            let owner =
                most_specific_project_owner(&snapshot.projects, &client_dir, Some(&project.id));
            if owner.as_deref().is_some_and(|owner| owner != project.id) {
                return Err(
                    "cwd belongs to another registered project and does not belong to this session's persisted project"
                        .to_string(),
                );
            }
            if let Some(worktree) = recorded_worktree.as_ref() {
                if !persisted_dir.starts_with(worktree) || !client_dir.starts_with(worktree) {
                    return Err(
                        "cwd does not belong to this session's recorded worktree; relocate the worktree instead of reopening in another checkout"
                            .to_string(),
                    );
                }
                verify_recorded_worktree(&project_root, worktree).await?;
                return Ok(plain_session_dir(&client_dir));
            }
            if !persisted_dir.starts_with(&project_root) {
                return Err(
                    "the session's persisted working directory does not belong to its persisted project; relocate the folder"
                        .to_string(),
                );
            }
            if !client_dir.starts_with(&project_root) {
                return Err(
                    "cwd does not belong to this session's persisted project or its worktree"
                        .to_string(),
                );
            }
            let managed_worktrees = project_root.join(".termul").join("worktrees");
            let persisted_in_managed = persisted_dir.starts_with(&managed_worktrees);
            let client_in_managed = client_dir.starts_with(&managed_worktrees);
            if persisted_in_managed || client_in_managed {
                let managed_roots = listed_managed_worktree_roots(&project_root).await?;
                if persisted_in_managed {
                    let persisted_root = managed_roots
                        .iter()
                        .find(|root| persisted_dir.starts_with(root))
                        .ok_or_else(|| {
                            "the session's persisted working directory is not a registered worktree of its project; relocate the folder"
                                .to_string()
                        })?;
                    let client_root = managed_roots
                        .iter()
                        .find(|root| client_dir.starts_with(root))
                        .ok_or_else(|| {
                            "cwd is not inside a registered worktree of this project (the worktrees container and plain folders are not checkouts); relocate the folder"
                                .to_string()
                        })?;
                    if client_root != persisted_root {
                        return Err(
                            "cwd belongs to another worktree checkout; reopen the session in its own worktree or relocate the folder"
                                .to_string(),
                        );
                    }
                    return Ok(plain_session_dir(&client_dir));
                }
                if client_dir == persisted_dir {
                    return Ok(plain_session_dir(&client_dir));
                }
                if !managed_roots
                    .iter()
                    .any(|root| client_dir.starts_with(root))
                {
                    return Err(
                        "cwd does not match this session's persisted working directory or a registered managed worktree of its project; the worktrees container and plain folders are not checkouts"
                            .to_string(),
                    );
                }
                return Ok(plain_session_dir(&client_dir));
            }
            if client_dir == persisted_dir {
                return Ok(plain_session_dir(&client_dir));
            }
            return Err(
                "cwd does not match this session's persisted working directory".to_string(),
            );
        }
    }
    // Legacy / unassigned / removed-project records: only the persisted folder
    // itself is trusted, so a stale client cwd can never move the session.
    if client_dir == persisted_dir {
        Ok(plain_session_dir(&client_dir))
    } else {
        Err("cwd does not match this session's persisted working directory".to_string())
    }
}

async fn verify_recorded_worktree(
    project_root: &std::path::Path,
    worktree: &std::path::Path,
) -> Result<(), String> {
    let root = project_root.to_path_buf();
    let target = worktree.to_path_buf();
    tokio::task::spawn_blocking(move || {
        crate::worktree::verify_registered_linked_worktree(&root, &target)
    })
    .await
    .map_err(|_| {
        "could not verify this session's recorded worktree; relocate the folder instead of reopening in another checkout"
            .to_string()
    })?
    .map_err(|_| {
        "the session's recorded worktree is not a live worktree registered to this session's project; relocate the folder instead of reopening in another checkout"
            .to_string()
    })
}

async fn listed_managed_worktree_roots(
    project_root: &std::path::Path,
) -> Result<Vec<std::path::PathBuf>, String> {
    let root = project_root.to_path_buf();
    let listed = tokio::task::spawn_blocking(move || {
        crate::worktree::resolve_registered_worktree_roots(&root)
    })
    .await
    .map_err(|_| "could not verify this project's worktrees; relocate the folder".to_string())?
    .map_err(|_| "could not verify this project's worktrees; relocate the folder".to_string())?;
    let container = project_root.join(".termul").join("worktrees");
    Ok(listed
        .into_iter()
        .filter_map(|root| canonical_session_dir(&root.to_string_lossy()))
        .filter(|root| root.starts_with(&container) && root != &container)
        .collect())
}

fn most_specific_project_owner(
    projects: &[crate::web::project_registry::ProjectSummary],
    dir: &std::path::Path,
    preferred: Option<&str>,
) -> Option<String> {
    let mut best: Option<(usize, String)> = None;
    for project in projects {
        let Some(root) = project.path.as_deref().and_then(canonical_session_dir) else {
            continue;
        };
        if !dir.starts_with(&root) {
            continue;
        }
        let len = root.as_os_str().len();
        let wins = best.as_ref().is_none_or(|(best_len, best_id)| {
            len > *best_len
                || (len == *best_len
                    && preferred == Some(project.id.as_str())
                    && best_id != &project.id)
        });
        if wins {
            best = Some((len, project.id.clone()));
        }
    }
    best.map(|(_, id)| id)
}

fn reject_quick_root(client_cwd: &str) -> Result<(), String> {
    match crate::acp::quick_chat::listing_decision(client_cwd) {
        crate::acp::quick_chat::ListingDecision::NotQuick => Ok(()),
        crate::acp::quick_chat::ListingDecision::Locked(_) => {
            Err("that folder is reserved for quick chats".to_string())
        }
        crate::acp::quick_chat::ListingDecision::Rejected(message) => Err(message),
    }
}

fn canonical_session_dir(path: &str) -> Option<std::path::PathBuf> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = crate::path_validation::strip_verbatim_prefix(trimmed);
    let canonical = std::fs::canonicalize(stripped.as_ref()).ok()?;
    canonical.is_dir().then_some(canonical)
}

fn plain_session_dir(path: &std::path::Path) -> String {
    crate::path_validation::strip_verbatim_prefix(&path.to_string_lossy()).into_owned()
}

fn listing_path_string(path: &std::path::Path) -> String {
    crate::path_validation::strip_verbatim_prefix(&path.to_string_lossy()).into_owned()
}

/// `list_sessions` → `AcpManager::list_sessions` with a host-resolved cwd
/// on the `/ws` carrier (see [`resolve_list_sessions_cwd`]).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ListSessionsPayload {
    agent_id: crate::acp::AgentId,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
}

pub(super) async fn handle_list_sessions(id: String, payload: &Value, env: &HandlerEnv) -> WsReply {
    let parsed: ListSessionsPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!(
                    "malformed list_sessions payload (want agentId, projectId?, cwd?, cursor?): {e}"
                ),
            )
        }
    };
    let cwd = match resolve_list_sessions_cwd(
        env.carrier,
        &env.registry,
        parsed.project_id.as_deref(),
        parsed.cwd.as_deref(),
    ) {
        Ok(cwd) => cwd,
        Err(message) => {
            let code = if message.contains("not found") {
                WsErrorCode::NotFound
            } else {
                WsErrorCode::Unsupported
            };
            return WsReply::err(id, code, message);
        }
    };
    match env
        .acp
        .list_sessions(&parsed.agent_id, cwd, parsed.cursor)
        .await
    {
        Ok(resp) => ok_with_payload(id, &resp),
        Err(e) => acp_err_to_reply(id, e),
    }
}

/// Persist metadata for an agent-owned session returned by `session/list`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RegisterDiscoveredSessionPayload {
    session_id: String,
    agent_id: crate::acp::AgentId,
    cwd: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    updated_at: Option<u64>,
    #[serde(default)]
    project_id: Option<String>,
}

pub(super) async fn handle_register_discovered_session(
    id: String,
    payload: &Value,
    acp: &Arc<AcpManager>,
    relay: &Arc<WsRelaySink>,
) -> WsReply {
    let parsed: RegisterDiscoveredSessionPayload = match serde_json::from_value(payload.clone()) {
        Ok(parsed) => parsed,
        Err(error) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!(
                    "malformed register_discovered_session payload (want sessionId, agentId, cwd): {error}"
                ),
            )
        }
    };
    if parsed.session_id.trim().is_empty() || parsed.cwd.trim().is_empty() {
        return WsReply::err(
            id,
            WsErrorCode::Unsupported,
            "sessionId and cwd are required",
        );
    }
    let Some(persistence) = relay.persistence() else {
        return WsReply::err(
            id,
            WsErrorCode::Unsupported,
            "session persistence unavailable",
        );
    };
    let stable_agent_namespace = match acp.stable_agent_namespace(&parsed.agent_id) {
        Ok(namespace) => namespace,
        Err(error) => return acp_err_to_reply(id, error),
    };
    match persistence
        .register_discovered_session(
            crate::acp::SessionRegistration {
                bot_slug: None,
                bot_home: None,
                bot_session_kind: None,
                ref_id: None,
                archived_at: None,
                session_id: parsed.session_id,
                stable_agent_namespace,
                runtime_agent_id: Some(parsed.agent_id.0),
                project_id: parsed.project_id,
                cwd: parsed.cwd.into(),
                ..Default::default()
            },
            parsed.title,
            parsed.updated_at,
        )
        .await
    {
        Ok(metadata) => {
            tracing::info!(
                target: "termul::web::ws",
                session_id = %metadata.session_id,
                "register_discovered_session: metadata promoted"
            );
            ok_with_payload(id, &crate::acp::SessionIndexEntry::from(&metadata))
        }
        Err(error) => {
            tracing::warn!(
                target: "termul::web::ws",
                error = %error,
                "register_discovered_session: persistence failed"
            );
            WsReply::err(
                id,
                WsErrorCode::Unsupported,
                "failed to persist discovered session metadata",
            )
        }
    }
}
