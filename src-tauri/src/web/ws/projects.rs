//! Project WS handlers: `create_session`/`load_session`, project CRUD and the
//! host default.

use super::*;
use crate::web::project_registry::{
    set_default_project, AddProject, ProjectCommandError, ProjectHost, UpdateProject,
};
use std::path::Path;

/// `create_session` → `AcpManager::new_session(agent_id, cwd, mcp_servers)`.
/// Reply payload = the `NewSessionOutcome` (camelCase: sessionId/modes/models/configOptions).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateSessionPayload {
    agent_id: crate::acp::AgentId,
    /// Required for a project chat. Omitted for a quick chat: the host derives it.
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    mcp_servers: Vec<agent_client_protocol::schema::v1::McpServer>,
    #[serde(default)]
    ephemeral: bool,
    /// Story 8: an ephemeral session the client may later promote to durable
    /// (`promote_session`) — keeps the host plan-MCP injection it would
    /// otherwise skip. Ignored for non-ephemeral creates; unknown to older
    /// servers (additive).
    #[serde(default)]
    promotable: bool,
    /// One-shot model-query temporary session: the caller releases it right
    /// after reading the result (never promoted; reaper fallback applies).
    #[serde(default)]
    one_shot_query: bool,
    #[serde(default)]
    additional_directories: Vec<String>,
    /// Owning project. Optional: omitted → the host matches `cwd` against the
    /// registry, else stamps the unassigned sentinel. Stamped once at creation.
    /// Ignored for a quick chat.
    #[serde(default)]
    project_id: Option<String>,
    /// `"quick"` creates a chat with no project. The host mints the folder.
    #[serde(default)]
    kind: Option<String>,
    /// The bot this chat runs as. The host compiles the bot's files into
    /// standing instructions at creation; an edit afterwards applies to the
    /// next chat, not this one.
    #[serde(default)]
    bot_slug: Option<String>,
    /// This chat is the bot's home chat (the first row of its tree).
    #[serde(default)]
    bot_home: bool,
    /// Home-chat launch transaction id (renderer placeholder id).
    #[serde(default)]
    bot_home_txn: Option<String>,
    /// Explicit routing-slot account key for a hot-switched session.
    #[serde(default)]
    account_key: Option<String>,
    /// Target model for a hot-switched session.
    #[serde(default)]
    model_id: Option<String>,
    /// Initial-route decision produced by the host's unified routing service
    /// (`/routing/resolve-initial`) for this new bot session.
    #[serde(default)]
    initial_route: Option<crate::routing::InitialRouteDecision>,
}

/// The project id a new session is stamped with: the explicit registered id,
/// else the registry project owning `cwd`, else [`crate::acp::session_persistence::UNASSIGNED_PROJECT_ID`].
/// An explicit id the registry does not know is `Err(id)` (→ `not_found`).
pub(super) fn resolve_session_project(
    registry: &ProjectRegistry,
    explicit: Option<&str>,
    cwd: &str,
) -> Result<String, String> {
    match explicit.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) if registry.contains(id) => Ok(id.to_string()),
        Some(id) => Err(id.to_string()),
        None => Ok(registry
            .find_by_path(cwd)
            .unwrap_or_else(|| crate::acp::session_persistence::UNASSIGNED_PROJECT_ID.to_string())),
    }
}

pub(crate) async fn handle_create_session(
    id: String,
    payload: &Value,
    acp: &Arc<AcpManager>,
    registry: &Arc<ProjectRegistry>,
    command_id: Option<String>,
    bots: Option<&crate::bots::Bots>,
) -> WsReply {
    let parsed: CreateSessionPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed create_session payload (want agentId, cwd, mcpServers?): {e}"),
            );
        }
    };
    let quick = parsed.kind.as_deref() == Some("quick");
    if quick && parsed.ephemeral {
        return WsReply::err(
            id,
            WsErrorCode::Unsupported,
            "a quick chat cannot be ephemeral",
        );
    }
    if quick
        && parsed
            .bot_slug
            .as_deref()
            .map(str::trim)
            .is_some_and(|slug| !slug.is_empty())
    {
        return WsReply::err(
            id,
            WsErrorCode::Unsupported,
            "a quick chat cannot run as a bot",
        );
    }
    // A quick chat never uses a client cwd. The host mints
    // `~/.troupe/quick-chats/<id>` and the session runs there.
    let prepared_quick = if quick {
        match crate::acp::quick_chat::prepare_new_chat_dir() {
            Ok((chat_id, dir)) => Some((
                chat_id,
                crate::path_validation::strip_verbatim_prefix(&dir.to_string_lossy()).into_owned(),
            )),
            Err(message) => {
                warn!(
                    target: "termul::web::ws",
                    "create_session: quick chat folder was not created: {message}"
                );
                return WsReply::err(id, WsErrorCode::Unsupported, message);
            }
        }
    } else {
        None
    };
    let cwd = match &prepared_quick {
        Some((_, dir)) => dir.clone(),
        None => parsed.cwd,
    };
    // A chat may run as a bot. The package is compiled now and carried on the
    // session for its whole life: editing the bot later applies to the next
    // chat, never to a turn already in flight.
    let bot = match parsed
        .bot_slug
        .as_deref()
        .map(str::trim)
        .filter(|slug| !slug.is_empty())
    {
        Some(slug) => match bots {
            Some(bots) => match bots.get(slug) {
                Ok(view) if !view.meta.enabled => {
                    if let Some((chat_id, _)) = &prepared_quick {
                        let _ = crate::acp::quick_chat::remove_chat_dir(chat_id);
                    }
                    return WsReply::err_with_code(
                        id,
                        "BOT_PAUSED",
                        format!("BOT_PAUSED: bot {} is paused", view.meta.slug),
                    );
                }
                Ok(view) => Some(view),
                Err(error) => return WsReply::err(id, WsErrorCode::Unsupported, error.to_string()),
            },
            None => {
                return WsReply::err(
                    id,
                    WsErrorCode::Unsupported,
                    "BOT_STORE_UNAVAILABLE: this host has no bot directory",
                )
            }
        },
        None => None,
    };
    // A bot chat may name no workspace: the bot's own default working folder
    // is the fallback, and its own folder is the fallback of that. Any other
    // chat still needs one.
    let cwd = if !quick && cwd.trim().is_empty() {
        match bot.as_ref() {
            Some(view) => view
                .meta
                .default_working_dir
                .clone()
                .filter(|dir| !dir.trim().is_empty())
                .unwrap_or_else(|| view.folder_path.clone()),
            None => {
                return WsReply::err(
                    id,
                    WsErrorCode::Unsupported,
                    "create_session requires a non-empty `cwd`",
                )
            }
        }
    } else {
        cwd
    };
    // A project chat cannot start outside every registered project, and it
    // cannot start inside the quick-chat root. Desktop IPC and `/ws` share
    // this handler. An ephemeral warm session may use a host-chosen cwd that
    // is not a project; it still cannot use the quick-chat root.
    if !quick {
        if crate::acp::quick_chat::is_quick_chat_path(&cwd) {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                "that folder is reserved for quick chats",
            );
        }
        // A bot chat's workspace is the bot's own folder, which is not a
        // project by design: it is the bot's notes and skills, not a repo.
        //
        // The check is not lexical: a cwd containing a parent component is
        // refused outright (a path like <bot>/../../etc would pass a string
        // prefix test), and both sides are canonicalized so a link cannot
        // point outside either.
        if !quick && has_parent_dir(&cwd) {
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                "create_session refuses a cwd containing a parent directory",
            );
        }
        let bot_workspace = match bot.as_ref() {
            Some(view) => is_inside(&cwd, std::path::Path::new(&view.folder_path)),
            None => false,
        };
        if !parsed.ephemeral && !bot_workspace && registry.find_by_path(&cwd).is_none() {
            warn!(
                target: "termul::web::ws",
                "create_session: cwd is outside every registered project"
            );
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                "create_session cwd must be inside a registered project",
            );
        }
    }
    // The host stamps the owning project once, here: explicit registered id,
    // else the registry project owning `cwd`, else the unassigned sentinel.
    // A quick chat is never matched to a project, even when a project contains
    // the quick-chat root.
    let project_id = if quick {
        Ok(crate::acp::session_persistence::UNASSIGNED_PROJECT_ID.to_string())
    } else {
        resolve_session_project(registry, parsed.project_id.as_deref(), &cwd)
    };
    let project_id = match project_id {
        Ok(project_id) => project_id,
        Err(unknown) => {
            warn!(
                target: "termul::web::ws",
                project_id = %unknown,
                "create_session: unknown projectId"
            );
            return WsReply::err(
                id,
                WsErrorCode::NotFound,
                format!("project '{unknown}' not found"),
            );
        }
    };
    // Compile only once, after resolving the project that supplies shared skills.
    let bot_binding = bot.as_ref().map(|view| view.meta.engine_binding.clone());
    let app_data = bots.and_then(|service| service.root().parent().map(Path::to_path_buf));
    let mut bot = if let (Some(service), Some(view)) = (bots, bot) {
        let project_root = if project_id == crate::acp::session_persistence::UNASSIGNED_PROJECT_ID {
            None
        } else {
            registry.canonical_root(&project_id).map(|path| {
                crate::path_validation::strip_verbatim_prefix(&path.to_string_lossy()).into_owned()
            })
        };
        let service = (*service).clone();
        let slug = view.meta.slug;
        match tokio::task::spawn_blocking(move || {
            service.session_package_with_project(&slug, project_root.as_deref())
        })
        .await
        {
            Ok(Ok(package)) => Some(package),
            Ok(Err(error)) => return WsReply::err(id, WsErrorCode::Unsupported, error.to_string()),
            Err(error) => {
                return WsReply::err(
                    id,
                    WsErrorCode::Unsupported,
                    format!("bot session package task failed: {error}"),
                )
            }
        }
    } else {
        None
    };
    // Unified initial-route decision (Item #238/#246): every bot session start
    // consumes the same Rust decision result resolved from live host sources.
    // An explicit hot-switch target (accountKey + ephemeral/promotable) is not
    // exempt: the host re-resolves its target base agent config, canonical
    // account key, model/thinking and pause/cooldown state right here.
    // A renderer-supplied decision is only a hint and can never bypass a pause
    // or cooldown committed in between.
    if parsed.initial_route.is_some() {
        log::debug!(
            target: "termul::web::ws",
            "create_session: re-resolving the initial route on the host"
        );
    }
    let explicit_hot_switch = parsed
        .account_key
        .as_deref()
        .map(str::trim)
        .is_some_and(|key| !key.is_empty());
    let hot_switch_binding = if explicit_hot_switch {
        let hint = parsed.initial_route.as_ref();
        let launch_base = acp
            .agent_launch(&parsed.agent_id)
            .and_then(|launch| launch.base_config_id);
        let target_agent = hint
            .and_then(|route| route.agent_id.as_deref())
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .or_else(|| {
                bot_binding
                    .as_ref()
                    .and_then(|binding| binding.agent_id.as_deref())
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
            })
            .or(launch_base);
        let account_key = parsed
            .account_key
            .as_deref()
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let provider_id = account_key
            .strip_prefix("provider:")
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        Some(crate::bots::EngineBinding {
            kind: if provider_id.is_some() {
                crate::bots::EngineKind::OpenCodeApi
            } else {
                crate::bots::EngineKind::Acp
            },
            agent_id: target_agent,
            provider_id,
            model: parsed
                .model_id
                .clone()
                .or_else(|| hint.and_then(|route| route.model_id.clone()))
                .or_else(|| {
                    bot_binding
                        .as_ref()
                        .and_then(|binding| binding.model.clone())
                }),
            thought_level: hint
                .and_then(|route| route.thinking_level.clone())
                .or_else(|| {
                    bot_binding
                        .as_ref()
                        .and_then(|binding| binding.thought_level.clone())
                }),
            pool_id: Some(crate::routing::AUTO_POOL_ID.to_string()),
            account_id: Some(account_key),
        })
    } else {
        None
    };
    let effective_route_binding = hot_switch_binding.as_ref().or(bot_binding.as_ref());
    let route_decision = if let Some(binding) = effective_route_binding {
        if explicit_hot_switch
            && hot_switch_binding
                .as_ref()
                .and_then(|binding| binding.agent_id.as_deref())
                .is_none()
        {
            if let Some((chat_id, _)) = &prepared_quick {
                let _ = crate::acp::quick_chat::remove_chat_dir(chat_id);
            }
            return WsReply::err_with_code(
                id,
                "ROUTING_INVALID_INPUT",
                "hot switch is missing its target base agent config id",
            );
        }
        let resolved = crate::routing::decide_host_initial_route(
            acp.as_ref(),
            crate::web::store::global().as_deref(),
            crate::secrets::SecretService::global(),
            app_data.as_deref().unwrap_or_else(|| Path::new(".")),
            binding,
        )
        .await;
        match resolved {
            Ok(decision) => Some(decision),
            Err(error) => {
                if let Some((chat_id, _)) = &prepared_quick {
                    let _ = crate::acp::quick_chat::remove_chat_dir(chat_id);
                }
                let code = if error.code == "POOL_EXHAUSTED" {
                    "POOL_EXHAUSTED"
                } else {
                    "ROUTING_INVALID_INPUT"
                };
                return WsReply::err_with_code(id, code, error.message);
            }
        }
    } else {
        None
    };
    if let (Some(decision), Some(package)) = (route_decision.as_ref(), bot.as_mut()) {
        decision.apply_to_bot_package(package);
    }
    // A routed session names the process the client spawned (a UUID) or a
    // session-agent handle. Resolve it against the actual launch record: the
    // base config id, derived-config relationship and account identity must
    // all match the route decision; only a genuinely stale/missing process is
    // replaced, preserving derived `extraArgs` and reclaiming the unused old
    // process. Never compare a base config id directly with a process UUID.
    let mut session_agent_id = parsed.agent_id.clone();
    if let Some(target_key) = route_decision
        .as_ref()
        .and_then(|decision| decision.agent_id.as_deref())
        .map(str::trim)
        .filter(|key| !key.is_empty())
    {
        let extra_args = bot
            .as_ref()
            .map(|package| package.extra_args.as_slice())
            .unwrap_or(&[]);
        match acp
            .resolve_route_agent(
                &session_agent_id,
                target_key,
                route_decision
                    .as_ref()
                    .and_then(|decision| decision.account_key.as_deref()),
                Some(&project_id),
                bot.as_ref().map(|package| package.slug.as_str()),
                extra_args,
            )
            .await
        {
            Ok(agent_id) => session_agent_id = agent_id,
            Err(error) => {
                if let Some((chat_id, _)) = &prepared_quick {
                    let _ = crate::acp::quick_chat::remove_chat_dir(chat_id);
                }
                return WsReply::err(id, WsErrorCode::Unsupported, error);
            }
        }
    }
    // A project being removed or archived takes no new sessions.
    if registry.is_removing(&project_id) {
        if let Some((chat_id, _)) = &prepared_quick {
            let _ = crate::acp::quick_chat::remove_chat_dir(chat_id);
        }
        warn!(
            target: "termul::web::ws",
            project_id = %project_id,
            "create_session: project is being removed"
        );
        return WsReply::err(
            id,
            WsErrorCode::ProjectBusy,
            format!("project '{project_id}' is being removed or archived"),
        );
    }
    let was_active = registry.is_active(&project_id);
    // An ephemeral session never writes a permanent binding at create time:
    // the resolved route binding travels in memory on the driver's temporary
    // metadata and is persisted only by the atomic promote transaction.
    let temporary_binding = if parsed.ephemeral {
        route_decision.as_ref().map(|decision| decision.to_session_binding())
    } else {
        None
    };
    match acp
        .new_session_with_context(
            &session_agent_id,
            cwd,
            parsed.mcp_servers,
            SessionCreationContext {
                project_id: Some(project_id.clone()),
                ephemeral: parsed.ephemeral,
                promotable: parsed.promotable,
                one_shot_query: parsed.one_shot_query,
                ephemeral_binding: temporary_binding,
                additional_directories: parsed.additional_directories,
                command_id,
                quick_chat_id: prepared_quick.as_ref().map(|(chat_id, _)| chat_id.clone()),
                bot,
                bot_home: parsed.bot_home,
                bot_home_txn: parsed.bot_home_txn,
                account_key: route_decision
                    .as_ref()
                    .and_then(|decision| decision.account_key.clone())
                    .or_else(|| parsed.account_key.clone()),
                model_id: route_decision
                    .as_ref()
                    .and_then(|decision| decision.model_id.clone())
                    .or_else(|| parsed.model_id.clone()),
                thinking_level: route_decision
                    .as_ref()
                    .and_then(|decision| decision.thinking_level.clone()),
                ..Default::default()
            },
        )
        .await
    {
        Ok(mut outcome) => {
            // The session took a while to start. A remove or archive that began
            // meanwhile could not see it, so stop it here instead of leaving it
            // bound to a project that is going away or gone.
            if registry.project_left_while_starting(&project_id, was_active) {
                warn!(
                    target: "termul::web::ws",
                    project_id = %project_id,
                    "create_session: project was removed while the session started; stopping it"
                );
                acp.stop_project_sessions(
                    &parsed.agent_id,
                    std::slice::from_ref(&outcome.session_id.0),
                )
                .await;
                return WsReply::err(
                    id,
                    WsErrorCode::ProjectBusy,
                    format!("project '{project_id}' is being removed or archived"),
                );
            }
            if parsed.ephemeral {
                // Temporary sessions are prohibited from writing
                // SessionBindings at create time (Item #264 P1-3), regardless
                // of hot-switch: the binding stays in driver memory until the
                // atomic promote commit. Return the in-memory binding for the
                // renderer mirror without touching disk.
                if let Some(binding) = route_decision
                    .as_ref()
                    .map(|decision| decision.to_session_binding())
                {
                    if binding.agent_id.trim().is_empty() {
                        let carrier = outcome
                            .agent_id
                            .clone()
                            .unwrap_or_else(|| session_agent_id.clone());
                        acp.rollback_created_session(
                            &carrier,
                            outcome.session_id.clone(),
                            true,
                        )
                        .await;
                        return WsReply::err_with_code(
                            id,
                            "ROUTING_BINDING_FAILED",
                            "initial route has no effective agent for this session",
                        );
                    }
                    outcome.session_binding = Some(binding);
                }
            } else if let Some(binding) = route_decision
                .as_ref()
                .map(|decision| decision.to_session_binding())
            {
                let persisted = if binding.agent_id.trim().is_empty() {
                    Err(crate::routing::RoutingError::invalid_input(
                        "initial route has no effective agent for this session",
                    ))
                } else if let Some(dir) = app_data.as_deref() {
                    crate::routing::SessionBindings::new(dir).set(&outcome.session_id.0, binding)
                } else {
                    Err(crate::routing::RoutingError::invalid_input(
                        "host has no app data directory for session bindings",
                    ))
                };
                match persisted {
                    Ok(saved) => outcome.session_binding = Some(saved),
                    Err(error) => {
                        // Never let an unbound routed session go live: no
                        // first prompt can be sent without its binding.
                        let carrier = outcome
                            .agent_id
                            .clone()
                            .unwrap_or_else(|| session_agent_id.clone());
                        acp.rollback_created_session(
                            &carrier,
                            outcome.session_id.clone(),
                            parsed.ephemeral,
                        )
                        .await;
                        warn!(
                            target: "termul::web::ws",
                            session_id = %crate::logging::redact_session_id(&outcome.session_id.0),
                            code = %error.code,
                            "create_session: could not persist the initial session binding; launch rolled back"
                        );
                        return WsReply::err_with_code(id, "ROUTING_BINDING_FAILED", error.message);
                    }
                }
            }
            ok_with_payload(id, &outcome)
        }
        Err(e) => {
            if let Some((chat_id, _)) = &prepared_quick {
                let _ = crate::acp::quick_chat::remove_chat_dir(chat_id);
            }
            acp_err_to_reply(id, e)
        }
    }
}

/// `set_default_project` WS request payload. Changes the host's default
/// project.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SetDefaultProjectPayload {
    project_id: String,
}

/// `add_project` WS request payload (Option B). Mirrors the
/// `POST /projects` body + the desktop `addProject` renderer store action.
/// `id` is client-minted; a repeat with the same id and path is ok.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AddProjectPayload {
    id: String,
    name: String,
    path: String,
    color: String,
    #[serde(default)]
    is_archived: bool,
}

/// `update_project` WS request payload (Option B). All fields optional (partial
/// update). Mirrors `PUT /projects/{id}`. `path` moves the project's root.
/// `cascade` lets an archive or a root move stop the project's live sessions
/// and terminals instead of being refused `project_busy`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct UpdateProjectPayload {
    project_id: String,
    name: Option<String>,
    color: Option<String>,
    is_archived: Option<bool>,
    path: Option<String>,
    #[serde(default)]
    cascade: bool,
}

/// `remove_project` WS request payload (Option B). Mirrors
/// `DELETE /projects/{id}`. `cascade` stops the project's live sessions and
/// terminals instead of refusing `project_busy`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RemoveProjectPayload {
    project_id: String,
    #[serde(default)]
    cascade: bool,
}

/// The command service over this connection's host pieces.
fn project_host(env: &HandlerEnv) -> ProjectHost<'_> {
    ProjectHost {
        registry: &env.registry,
        acp: &env.acp,
        pty: &env.pty,
        relay: &env.relay,
    }
}

/// A refused project command as a failing reply (`project_busy` carries the
/// bound entity list in `err.details`).
fn project_error_reply(id: String, error: &ProjectCommandError) -> WsReply {
    match error.details() {
        Some(details) => WsReply::err_with_details(id, error.ws_code(), error.message(), details),
        None => WsReply::err(id, error.ws_code(), error.message()),
    }
}

/// `set_default_project` WS handler — the explicit host-default change.
/// Unknown/archived/pathless targets reply `not_found`.
pub(super) async fn handle_set_default_project(
    id: String,
    payload: &Value,
    env: &HandlerEnv,
) -> WsReply {
    let parsed: SetDefaultProjectPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            warn!(
                target: "termul::web::ws",
                error = e.to_string(),
                "set_default_project: malformed payload (want projectId)"
            );
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed set_default_project payload (want projectId): {e}"),
            );
        }
    };
    match set_default_project(&env.registry, &env.relay, &parsed.project_id) {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(error) => project_error_reply(id, &error),
    }
}

/// `add_project` WS handler — register a project (idempotent by id).
pub(super) async fn handle_add_project(id: String, payload: &Value, env: &HandlerEnv) -> WsReply {
    let parsed: AddProjectPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            warn!(
                target: "termul::web::ws",
                error = e.to_string(),
                "add_project: malformed payload (want id + name + path + color)"
            );
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed add_project payload: {e}"),
            );
        }
    };
    let added = project_host(env)
        .add(AddProject {
            id: parsed.id,
            name: parsed.name,
            path: parsed.path,
            color: parsed.color,
            is_archived: parsed.is_archived,
        })
        .await;
    match added {
        Ok(project) => WsReply::ok(id, Some(json!({ "project": project }))),
        Err(error) => project_error_reply(id, &error),
    }
}

/// `update_project` WS handler — patch a project's display fields; archive and
/// restore go through `isArchived` and a root move through `path` (archiving or
/// moving a busy project honors `cascade`).
pub(super) async fn handle_update_project(
    id: String,
    payload: &Value,
    env: &HandlerEnv,
) -> WsReply {
    let parsed: UpdateProjectPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            warn!(
                target: "termul::web::ws",
                error = e.to_string(),
                "update_project: malformed payload (want projectId)"
            );
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed update_project payload: {e}"),
            );
        }
    };
    let updated = project_host(env)
        .update(UpdateProject {
            project_id: parsed.project_id,
            name: parsed.name,
            color: parsed.color,
            is_archived: parsed.is_archived,
            path: parsed.path,
            cascade: parsed.cascade,
        })
        .await;
    match updated {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(error) => project_error_reply(id, &error),
    }
}

/// `remove_project` WS handler — remove a project (an absent id is ok; a busy
/// project is refused `project_busy` unless `cascade` stops its entities).
pub(super) async fn handle_remove_project(
    id: String,
    payload: &Value,
    env: &HandlerEnv,
) -> WsReply {
    let parsed: RemoveProjectPayload = match serde_json::from_value(payload.clone()) {
        Ok(p) => p,
        Err(e) => {
            warn!(
                target: "termul::web::ws",
                error = e.to_string(),
                "remove_project: malformed payload (want projectId)"
            );
            return WsReply::err(
                id,
                WsErrorCode::Unsupported,
                format!("malformed remove_project payload: {e}"),
            );
        }
    };
    match project_host(env)
        .remove(&parsed.project_id, parsed.cascade)
        .await
    {
        Ok(()) => WsReply::ok(id, Some(json!({}))),
        Err(error) => project_error_reply(id, &error),
    }
}

/// `load_session` → `AcpManager::load_session(agent_id, session_id, cwd)`.
/// Reply payload = the camelCase reopen option snapshot.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LoadResumeSessionPayload {
    pub(super) agent_id: crate::acp::AgentId,
    pub(super) session_id: crate::acp::SessionId,
    #[serde(default)]
    pub(super) cwd: String,
    #[serde(default)]
    pub(super) additional_directories: Vec<String>,
    /// Absent: reopen without a client MCP list (history open, Resume chat).
    /// Present, including `[]`: connect these servers and the host plan server.
    #[serde(default)]
    pub(super) mcp_servers: Option<Vec<agent_client_protocol::schema::v1::McpServer>>,
}

pub(super) async fn handle_load_session(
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
                format!("malformed load_session payload (want agentId, sessionId, cwd): {e}"),
            );
        }
    };
    let cwd = match super::lifecycle::cwd_for_reopen(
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
        .load_session(
            &parsed.agent_id,
            parsed.session_id,
            cwd,
            parsed.additional_directories,
            parsed.mcp_servers,
        )
        .await
    {
        Ok(outcome) => ok_with_payload(id, &outcome),
        Err(e) => acp_err_to_reply(id, e),
    }
}

/// Whether any component of the path is a parent: such a cwd is never accepted
/// as a session workspace, whatever it resolves to.
fn has_parent_dir(cwd: &str) -> bool {
    std::path::Path::new(cwd)
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
}

/// Whether the path really sits under `root`, after both are canonicalized. A
/// missing path or a link that resolves elsewhere answers `false`.
fn is_inside(cwd: &str, root: &std::path::Path) -> bool {
    let Ok(cwd) = std::path::Path::new(cwd).canonicalize() else {
        return false;
    };
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    cwd.starts_with(root)
}
