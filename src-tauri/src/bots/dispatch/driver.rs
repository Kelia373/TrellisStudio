//! Production driver for peer-mail and group turns backed by the ACP manager
//! and the durable session store.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::schema::v1::{ContentBlock, StopReason, TextContent};
use async_trait::async_trait;

use super::workspace::ResolvedWorkspace;
use super::{
    BotDriver, TaskSession, TurnOutcome, TurnRequest, BOT_PAUSED_CODE, MAX_TURNS_CODE,
    TIMEOUT_CODE,
};
use crate::acp::config::{AgentConfig, SessionId};
use crate::acp::manager::{
    AcpManager, PromptAcceptHook, SessionCreationContext, SessionLaunchSnapshot,
};
use crate::acp::session_persistence::BotSessionKind;
use crate::bots::{EngineKind, PermissionBias, SessionPackage};

/// Record one accepted prompt on the relay (seq + durable write + live
/// subscribers) and emit the same payload to every non-relay sink so the
/// desktop window's event channel receives it too. The relay is never emitted
/// through `EventSink::emit` here: that would publish a second record and
/// duplicate both the disk entry and the rendered bubble.
fn broadcast_user_prompt(
    sinks: &[Arc<dyn crate::web::EventSink>],
    sid: &str,
    payload: serde_json::Value,
    turn_id: Option<&str>,
) {
    let Some(relay) = sinks.iter().find_map(|sink| sink.as_ws_relay()) else {
        return;
    };
    relay.record_user_prompt(sid, payload.clone());
    let event = crate::web::sink::AcpEvent {
        sid: Some(sid.to_string()),
        type_: crate::acp::events::EVENT_USER_PROMPT,
        payload,
    };
    for sink in sinks.iter().filter(|sink| sink.as_ws_relay().is_none()) {
        sink.emit(&event);
    }
    for sink in sinks {
        sink.note_prompt_accepted(sid, turn_id);
    }
}

/// Wait for a background prompt without any permission-grace or wall-clock
/// deadline. A long-running task (or one parked on a human approval) must be
/// allowed to finish instead of being force-interrupted after 30 seconds.
async fn await_prompt_without_deadline<F: std::future::Future>(future: F) -> F::Output {
    future.await
}

pub struct AcpBotDriver {
    manager: Arc<AcpManager>,
    data_dir: PathBuf,
    turn_timeout: Duration,
}

impl AcpBotDriver {
    pub fn new(manager: Arc<AcpManager>, data_dir: PathBuf) -> Self {
        Self {
            manager,
            data_dir,
            turn_timeout: Duration::from_secs(10 * 60),
        }
    }

    /// The bot's permission bias maps to the host-level full-access switch:
    /// `full-access` auto-approves every permission request. `same-as-chat`
    /// inherits the permission tier of the chat that dispatched this turn;
    /// the controlled biases keep approval cards for a human to answer.
    fn bias_requests_full_access(bias: PermissionBias) -> bool {
        matches!(bias, PermissionBias::FullAccess)
    }

    /// Resolve whether this dispatched session runs with host full access.
    /// `same-as-chat` inherits from the dispatching chat (or item source
    /// session) when that session is in full access; an explicit `ask` never
    /// inherits.
    fn effective_full_access(
        manager: &AcpManager,
        bias: PermissionBias,
        source_session_id: Option<&str>,
    ) -> bool {
        Self::effective_full_access_with(bias, source_session_id, |id| {
            manager.session_has_full_access(id)
        })
    }

    fn effective_full_access_with(
        bias: PermissionBias,
        source_session_id: Option<&str>,
        has_full_access: impl Fn(&str) -> bool,
    ) -> bool {
        if Self::bias_requests_full_access(bias) {
            return true;
        }
        if bias != PermissionBias::SameAsChat {
            return false;
        }
        source_session_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .is_some_and(&has_full_access)
    }

    /// Background dispatch always opens the bot's dedicated background
    /// (mcp-off) OpenCode channel, never the shared chat process: releasing a
    /// task must not kill the chat agent and cold-start the user's next
    /// message.
    fn uses_background_bot_channel() -> bool {
        true
    }

    async fn apply_permission_bias(
        &self,
        agent_id: &crate::acp::AgentId,
        session_id: &SessionId,
        bot: &SessionPackage,
        source_session_id: Option<&str>,
    ) -> Result<(), String> {
        let enabled = Self::effective_full_access(
            self.manager.as_ref(),
            bot.permission_bias,
            source_session_id.or(Some(session_id.0.as_str())),
        );
        self.manager
            .set_session_full_access(agent_id, session_id.clone(), enabled)
            .await?;
        if bot.permission_bias == PermissionBias::AcceptEdits && !enabled {
            // Dispatch has no UI chip to pick the tier after launch: apply
            // the host-managed accept-edits tier from session creation so
            // edit tools are auto-approved while commands still surface.
            self.manager
                .set_mode(
                    agent_id,
                    session_id.clone(),
                    crate::acp::session::HOST_ACCEPT_EDITS_MODE_ID.to_string(),
                )
                .await?;
        }
        Ok(())
    }

    /// The ACP launch config for this bot, or `None` when the bot runs on the
    /// host-managed OpenCode API channel (created/reused below through the
    /// manager's bot-agent path instead of an ACP CLI launch config).
    fn launch_config(bot: &SessionPackage) -> Result<Option<AgentConfig>, String> {
        if bot.engine_binding.kind == EngineKind::OpenCodeApi {
            if bot
                .engine_binding
                .provider_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .is_none()
            {
                return Err("BOT_PROVIDER_MISSING: this bot has no API provider".to_string());
            }
            return Ok(None);
        }
        let key = bot
            .engine_binding
            .agent_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "bot has no configured ACP agent".to_string())?;
        // Headless test harness: an installed fake agent registers its
        // synthetic launch config under its agent key. Test/harness builds
        // only; production never compiles this lookup.
        #[cfg(any(test, feature = "test-harness"))]
        if let Some(mut config) = crate::test_harness::lookup_harness_launch_config(key) {
            crate::acp::manager::ensure_extra_args(&mut config.args, &bot.extra_args);
            return Ok(Some(config));
        }
        let engine = crate::acp::orchestrator::installed()
            .ok_or_else(|| "the orchestrator agent registry is unavailable".to_string())?;
        let mut config = engine
            .launch_config(key)
            .ok_or_else(|| format!("agent {key} is not configured"))?;
        crate::acp::manager::ensure_extra_args(&mut config.args, &bot.extra_args);
        Ok(Some(config))
    }

    fn existing_task_session(
        &self,
        bot_slug: &str,
        kind: BotSessionKind,
        ref_id: &str,
        workspace: &ResolvedWorkspace,
    ) -> Option<(String, String)> {
        let persistence = self.manager.persistence()?;
        let entries = persistence.list_sessions();
        entries
            .into_iter()
            .filter(|entry| {
                entry.bot_slug.as_deref() == Some(bot_slug)
                    && entry.bot_session_kind == Some(kind)
                    && entry.ref_id.as_deref() == Some(ref_id)
                    && entry.archived_at.is_none()
                    && workspace.matches_metadata(&entry.cwd, entry.project_id.as_deref())
            })
            .max_by_key(|entry| entry.last_activity_at)
            .map(|entry| (entry.session_id, entry.cwd))
    }

    async fn last_reply(&self, session_id: &str) -> Option<String> {
        let persistence = self.manager.persistence()?;
        let payload = persistence
            .session_payload_tail_async(session_id, 20)
            .await
            .ok()?;
        for message in payload.messages.iter().rev() {
            if message.role != "agent" {
                continue;
            }
            let text = message
                .blocks
                .iter()
                .filter_map(|block| {
                    if block.get("type").and_then(serde_json::Value::as_str) == Some("text") {
                        block
                            .get("text")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_string)
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            let text = text.trim();
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
        None
    }

    /// Reopen an existing persisted session for `bot` on the freshly spawned
    /// `agent_id`. Returns `Ok(None)` when the session does not exist, is
    /// archived, or belongs to another bot.
    #[allow(clippy::too_many_arguments)]
    async fn reopen_existing(
        &self,
        agent_id: &crate::acp::AgentId,
        bot_slug: &str,
        session_id: &str,
        bot: &SessionPackage,
        fallback_cwd: &str,
        allow_archived: bool,
        source_session_id: Option<&str>,
    ) -> Result<Option<(String, String, Option<String>)>, String> {
        let Some(entry) = self.manager.persistence().and_then(|persistence| {
            persistence.list_sessions().into_iter().find(|entry| {
                entry.session_id == session_id
                    && entry.bot_slug.as_deref() == Some(bot_slug)
                    && (allow_archived || entry.archived_at.is_none())
            })
        }) else {
            return Ok(None);
        };
        let cwd = if entry.cwd.trim().is_empty() {
            fallback_cwd.to_string()
        } else {
            entry.cwd.clone()
        };
        let target = SessionId::new(entry.session_id.clone());
        let caps = match self.manager.capabilities(agent_id) {
            Ok(caps) => caps,
            Err(error) => {
                let _ = self.manager.kill(agent_id).await;
                return Err(error);
            }
        };
        let reopened = if caps.session_capabilities.resume.is_some() {
            self.manager
                .resume_task_session(agent_id, target.clone(), cwd.clone(), bot)
                .await
        } else if caps.load_session {
            self.manager
                .load_task_session(agent_id, target.clone(), cwd.clone(), bot)
                .await
        } else {
            Err("agent cannot reopen the requested chat session".to_string())
        };
        match reopened {
            Ok(outcome) => {
                let snapshot = SessionLaunchSnapshot {
                    models: outcome.models,
                    config_options: outcome.config_options,
                };
                if let Err(error) = self
                    .manager
                    .apply_and_verify_launch_target(
                        agent_id,
                        &target,
                        snapshot,
                        bot.engine_binding.model.as_deref(),
                        bot.engine_binding.thought_level.as_deref(),
                    )
                    .await
                {
                    let _ = self.manager.kill(agent_id).await;
                    return Err(error);
                }
                if let Err(error) = self
                    .apply_permission_bias(agent_id, &target, bot, source_session_id)
                    .await
                {
                    let _ = self.manager.kill(agent_id).await;
                    return Err(error);
                }
                Ok(Some((entry.session_id, cwd, entry.project_id)))
            }
            Err(error) => {
                // Open-stage `session not found` leaves the freshly spawned
                // process with no session at all. Reclaim it immediately
                // instead of leaving an orphan behind for the next retry's
                // Home/route switch.
                if super::is_session_not_found_reason(&error) {
                    self.manager
                        .reclaim_agent_if_sessionless(
                            agent_id,
                            "open-stage session not found",
                        )
                        .await;
                }
                Err(format!(
                    "target chat session {} could not be reopened: {error}",
                    crate::logging::redact_session_id(session_id)
                ))
            }
        }
    }

    /// Restart recovery for one interrupted background bot turn: wake the
    /// bot's agent, restore the session context (`session/resume` when the
    /// agent advertises it, otherwise `session/load`), and deliver the system
    /// continuation prompt. The caller has already recorded the single
    /// automatic attempt, so a crash during this resume parks the turn for
    /// manual handling on the next boot.
    pub(crate) async fn recover_interrupted_turn(
        &self,
        record: &crate::acp::session_recovery::InFlightTurnRecord,
    ) -> Result<(), String> {
        let slug = record
            .bot_slug
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "interrupted bot task has no bot slug".to_string())?;
        let persistence = self
            .manager
            .persistence()
            .ok_or_else(|| "session persistence unavailable".to_string())?;
        let entry = persistence
            .list_sessions()
            .into_iter()
            .find(|entry| entry.session_id == record.session_id)
            .ok_or_else(|| {
                format!(
                    "interrupted session {} no longer exists",
                    crate::logging::redact_session_id(&record.session_id)
                )
            })?;
        if entry.archived_at.is_some() {
            return Err("the interrupted bot session is archived".to_string());
        }
        let service = crate::bots::Bots::new(&self.data_dir);
        let slug = slug.to_owned();
        let mut bot = tokio::task::spawn_blocking(move || service.session_package(&slug))
            .await
            .map_err(|error| format!("bot recovery package task failed: {error}"))?
            .map_err(|error| error.to_string())?;
        // Cold recovery drives the interrupted session on its own persisted
        // binding, never on the Bot's current defaults.
        if let Some(binding) = crate::routing::SessionBindings::new(&self.data_dir)
            .get(&record.session_id)
            .map_err(|error| error.to_string())?
        {
            let account_key = binding.account_id.clone();
            let decision = crate::routing::InitialRouteDecision {
                pool_id: binding.effective_pool_id().to_string(),
                slot_id: None,
                provider_id: account_key
                    .as_deref()
                    .and_then(|key| key.strip_prefix("provider:"))
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string),
                account_key,
                agent_id: (!binding.agent_id.trim().is_empty())
                    .then(|| binding.agent_id.trim().to_string()),
                model_id: binding.model_id,
                thinking_level: binding.thinking_level,
            };
            decision.apply_to_bot_package(&mut bot);
        }
        let cwd = record
            .cwd
            .clone()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .or_else(|| {
                Some(entry.cwd.trim().to_string()).filter(|value| !value.is_empty())
            })
            .ok_or_else(|| "interrupted bot session has no working directory".to_string())?;
        let agent_id = match Self::launch_config(&bot)? {
            Some(config) if crate::acp::manager::is_opencode_agent_config(&config) => {
                self.manager
                    .ensure_acp_opencode_bot_agent(
                        &bot,
                        config,
                        Self::uses_background_bot_channel(),
                    )
                    .await?
                    .agent_id
            }
            Some(config) => {
                self.manager
                    .spawn_with_command_id(
                        config,
                        None,
                        crate::acp::SpawnScope {
                            account_key: bot.engine_binding.account_id.clone(),
                            ..crate::acp::SpawnScope::default()
                        },
                    )
                    .await?
                    .agent_id
            }
            None => {
                self.manager
                    .ensure_bot_agent(&bot, Self::uses_background_bot_channel())
                    .await?
                    .agent_id
            }
        };
        let session_id = SessionId::new(record.session_id.clone());
        let caps = match self.manager.capabilities(&agent_id) {
            Ok(caps) => caps,
            Err(error) => {
                let _ = self.manager.kill(&agent_id).await;
                return Err(error);
            }
        };
        let reopened = if caps.session_capabilities.resume.is_some() {
            self.manager
                .resume_task_session(&agent_id, session_id.clone(), cwd.clone(), &bot)
                .await
        } else if caps.load_session {
            self.manager
                .load_task_session(&agent_id, session_id.clone(), cwd, &bot)
                .await
        } else {
            Err("agent cannot reopen a persisted task session".to_string())
        };
        let reopen_outcome = match reopened {
            Ok(outcome) => outcome,
            Err(error) => {
                let _ = self.manager.kill(&agent_id).await;
                return Err(error);
            }
        };
        if let Err(error) = self
            .manager
            .apply_and_verify_launch_target(
                &agent_id,
                &session_id,
                SessionLaunchSnapshot {
                    models: reopen_outcome.models,
                    config_options: reopen_outcome.config_options,
                },
                bot.engine_binding.model.as_deref(),
                bot.engine_binding.thought_level.as_deref(),
            )
            .await
        {
            let _ = self.manager.kill(&agent_id).await;
            return Err(error);
        }
        if let Err(error) = self
            .apply_permission_bias(&agent_id, &session_id, &bot, None)
            .await
        {
            let _ = self.manager.kill(&agent_id).await;
            return Err(error);
        }
        let content = vec![ContentBlock::Text(TextContent::new(
            crate::acp::session_recovery::RECOVERY_CONTINUE_PROMPT.to_string(),
        ))];
        let started = match self
            .manager
            .start_prompt(&agent_id, session_id.clone(), content, None, None)
            .await
        {
            Ok(started) => started,
            Err(error) => {
                let _ = self.manager.kill(&agent_id).await;
                return Err(error);
            }
        };
        let outcome = tokio::time::timeout(
            self.turn_timeout,
            self.manager.wait_prompt(started),
        )
        .await;
        if outcome.is_err() {
            let _ = self
                .manager
                .cancel_prompt(&agent_id, session_id.clone())
                .await;
        }
        // Terminal outcome: the interrupted turn is no longer in flight.
        crate::acp::session_recovery::clear_turn_global(&record.session_id);
        let _ = self
            .manager
            .close_session(&agent_id, session_id)
            .await;
        let _ = self.manager.kill(&agent_id).await;
        match outcome {
            Ok(Ok(_stop_reason)) => Ok(()),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(format!(
                "recovery turn timed out after {:?}",
                self.turn_timeout
            )),
        }
    }
}

#[async_trait]
impl BotDriver for AcpBotDriver {
    async fn account_availability(
        &self,
    ) -> Option<crate::acp::account_availability::AccountAvailabilitySnapshot> {
        let store = crate::web::store::global();
        Some(
            crate::acp::account_availability::snapshot_for_host(
                self.manager.as_ref(),
                store.as_deref(),
                crate::secrets::SecretService::global(),
                Some(&self.data_dir),
            )
            .await,
        )
    }

    async fn open_task_session(
        &self,
        bot_slug: &str,
        bot: &SessionPackage,
        turn: &TurnRequest,
    ) -> Result<TaskSession, String> {
        if turn.cwd.trim().is_empty() {
            return Err(
                "turn has no resolved execution directory; refusing to open a session".to_string(),
            );
        }
        let workspace = ResolvedWorkspace {
            project_id: turn.project_id.clone(),
            cwd: turn.cwd.clone(),
            worktree_path: turn.worktree_path.clone(),
        };
        let agent_id = match Self::launch_config(bot)? {
            Some(config) if crate::acp::manager::is_opencode_agent_config(&config) => {
                // Ordinary ACP OpenCode bots run on the same isolated overlay
                // channel (AGENTS.md + skills, no first-prompt package).
                self.manager
                    .ensure_acp_opencode_bot_agent(
                        bot,
                        config,
                        Self::uses_background_bot_channel(),
                    )
                    .await?
                    .agent_id
            }
            Some(config) => {
                self.manager
                    .spawn_with_command_id(
                        config,
                        None,
                        crate::acp::SpawnScope {
                            account_key: bot.engine_binding.account_id.clone(),
                            ..crate::acp::SpawnScope::default()
                        },
                    )
                    .await?
                    .agent_id
            }
            // OpenCode API bots run on the host-managed process keyed by
            // (bot, provider, mcp posture); a background task uses its own
            // mcp-off channel so releasing it never kills the bot's chat
            // process (which would cold-start the user's next message).
            None => {
                self.manager
                    .ensure_bot_agent(bot, Self::uses_background_bot_channel())
                    .await?
                    .agent_id
            }
        };
        if let Some(target_id) = turn
            .target_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            let reopened = self
                .reopen_existing(
                    &agent_id,
                    bot_slug,
                    target_id,
                    bot,
                    &turn.cwd,
                    turn.allow_archived_target,
                    turn.origin_session_id.as_deref(),
                )
                .await?;
            let Some((session_id, cwd, project_id)) = reopened else {
                self.manager
                    .reclaim_agent_if_sessionless(&agent_id, "open-stage target session missing")
                    .await;
                return Err(format!(
                    "target chat session {} does not exist or does not belong to bot {bot_slug}",
                    crate::logging::redact_session_id(target_id)
                ));
            };
            return Ok(TaskSession {
                bot_slug: bot_slug.to_string(),
                agent_id,
                session_id: SessionId::new(session_id),
                cwd,
                project_id,
                ref_id: turn.ref_id.clone(),
                created_new: false,
            });
        }
        // `turn.origin_session_id` is only the permission source (see
        // `apply_permission_bias` below); explicit routes carry their own
        // `target_session_id`, so the origin is never reopened implicitly.
        let recorded = if turn.fresh_session {
            None
        } else {
            turn.session_ref
                .as_deref()
                .filter(|id| !id.trim().is_empty())
                .map(str::to_string)
        };
        let existing = if let Some(recorded) = recorded.as_deref() {
            let found_entry = self.manager.persistence().and_then(|persistence| {
                persistence
                    .list_sessions()
                    .into_iter()
                    .find(|entry| {
                        entry.session_id.as_str() == recorded
                            && entry.bot_slug.as_deref() == Some(bot_slug)
                            && entry.bot_session_kind == Some(turn.kind)
                            && entry.ref_id.as_deref() == Some(turn.ref_id.as_str())
                            && entry.archived_at.is_none()
                    })
            });
            let Some(entry) = found_entry else {
                let _ = self.manager.kill(&agent_id).await;
                return Err(format!(
                    "recorded group session {} is unavailable; refusing to fall back to \
                     another group session",
                    crate::logging::redact_session_id(recorded)
                ));
            };
            if !workspace.matches_metadata(&entry.cwd, entry.project_id.as_deref()) {
                let _ = self.manager.kill(&agent_id).await;
                return Err(format!(
                    "recorded group session {} does not match the required project or working \
                     directory; refusing to reopen or fall back to another group session",
                    crate::logging::redact_session_id(recorded)
                ));
            }
            Some((entry.session_id, turn.cwd.clone()))
        } else if turn.fresh_session {
            None
        } else {
            self.existing_task_session(bot_slug, turn.kind, &turn.ref_id, &workspace)
        };
        let cwd = turn.cwd.clone();
        if let Some((existing_id, _)) = existing {
            let session_id = SessionId::new(existing_id.clone());
            let caps = match self.manager.capabilities(&agent_id) {
                Ok(caps) => caps,
                Err(error) => {
                    let _ = self.manager.kill(&agent_id).await;
                    return Err(error);
                }
            };
            let reopened = if caps.session_capabilities.resume.is_some() {
                self.manager
                    .resume_task_session(&agent_id, session_id.clone(), cwd.clone(), bot)
                    .await
            } else if caps.load_session {
                self.manager
                    .load_task_session(&agent_id, session_id.clone(), cwd.clone(), bot)
                    .await
            } else {
                Err("agent cannot reopen a persisted task session".to_string())
            };
            match reopened {
                Err(error) => {
                    if recorded.is_some() {
                        let _ = self.manager.kill(&agent_id).await;
                        return Err(format!(
                            "recorded group session {} could not be reopened ({error}); refusing \
                             to fall back to another group session",
                            crate::logging::redact_session_id(&existing_id)
                        ));
                    }
                    log::warn!(
                        "[bot-dispatch] reopening task session {} failed; creating a fresh one",
                        crate::logging::redact_session_id(&existing_id)
                    );
                }
                Ok(reopen_outcome) => {
                    let snapshot = SessionLaunchSnapshot {
                        models: reopen_outcome.models,
                        config_options: reopen_outcome.config_options,
                    };
                    if let Err(error) = self
                        .manager
                        .apply_and_verify_launch_target(
                            &agent_id,
                            &session_id,
                            snapshot,
                            bot.engine_binding.model.as_deref(),
                            bot.engine_binding.thought_level.as_deref(),
                        )
                        .await
                    {
                        let _ = self.manager.kill(&agent_id).await;
                        return Err(error);
                    }
                    if let Err(error) = self
                        .apply_permission_bias(
                            &agent_id,
                            &session_id,
                            bot,
                            turn.origin_session_id.as_deref(),
                        )
                        .await
                    {
                        let _ = self.manager.kill(&agent_id).await;
                        return Err(error);
                    }
                    return Ok(TaskSession {
                        bot_slug: bot_slug.to_string(),
                        agent_id,
                        session_id,
                        cwd,
                        project_id: turn.project_id.clone(),
                        ref_id: turn.ref_id.clone(),
                        created_new: false,
                    });
                }
            }
        }
        let created = self
            .manager
            .new_session_with_context(
                &agent_id,
                cwd.clone(),
                Vec::new(),
                SessionCreationContext {
                    project_id: turn.project_id.clone(),
                    ephemeral: false,
                    bot: Some(bot.clone()),
                    bot_background: Self::uses_background_bot_channel(),
                    bot_home: turn.create_home,
                    bot_session_kind: Some(turn.kind),
                    ref_id: Some(turn.ref_id.clone()),
                    worktree_path: turn.worktree_path.clone(),
                    model_id: bot.engine_binding.model.clone(),
                    thinking_level: bot.engine_binding.thought_level.clone(),
                    ..SessionCreationContext::default()
                },
            )
            .await;
        match created {
            Ok(outcome) => {
                // The manager may route a bot session to its dedicated process;
                // every follow-up (title, permissions, prompt, release) must use
                // the agent that actually carries the session.
                let carrying_agent = outcome.agent_id.clone().unwrap_or_else(|| agent_id.clone());
                if carrying_agent != agent_id {
                    let _ = self.manager.kill(&agent_id).await;
                }
                if let Some(title) = turn
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    if let Some(persistence) = self.manager.persistence() {
                        if let Err(error) = crate::acp::manager::record_local_title(
                            &persistence,
                            self.manager.sinks(),
                            carrying_agent.clone(),
                            outcome.session_id.0.clone(),
                            title.to_string(),
                        )
                        .await
                        {
                            log::warn!(
                                "[bot-dispatch] could not title new chat session {}: {error}",
                                crate::logging::redact_session_id(&outcome.session_id.0)
                            );
                        }
                    }
                }
                if let Err(error) = self
                    .apply_permission_bias(
                        &carrying_agent,
                        &outcome.session_id,
                        bot,
                        turn.origin_session_id.as_deref(),
                    )
                    .await
                {
                    let _ = self.manager.kill(&carrying_agent).await;
                    return Err(error);
                }
                Ok(TaskSession {
                    bot_slug: bot_slug.to_string(),
                    agent_id: carrying_agent,
                    session_id: outcome.session_id,
                    cwd,
                    project_id: turn.project_id.clone(),
                    ref_id: turn.ref_id.clone(),
                    created_new: true,
                })
            }
            Err(error) => {
                let _ = self.manager.kill(&agent_id).await;
                Err(error)
            }
        }
    }

    async fn deliver(
        &self,
        session: &TaskSession,
        _bot: &SessionPackage,
        turn: &TurnRequest,
    ) -> TurnOutcome {
        let content = vec![ContentBlock::Text(TextContent::new(turn.prompt.clone()))];
        // Background wakes must behave like an ordinary user message on the
        // live timeline: record + broadcast one durable `user_prompt` when the
        // driver accepts it (before any chunk of this turn), so an open chat
        // sees the `[Orca:ITEMS]` wake boundary in real time.
        let turn_id = Some(format!("bot-wake-{}", uuid::Uuid::new_v4()));
        let relay_sink = self
            .manager
            .sinks()
            .iter()
            .find(|sink| sink.as_ws_relay().is_some())
            .cloned();
        let sinks = self.manager.sinks().to_vec();
        let on_accept: Option<PromptAcceptHook> = (!sinks.is_empty()).then(|| {
            let sinks = sinks.clone();
            let sid = session.session_id.0.clone();
            let payload = serde_json::json!({
                "agentId": session.agent_id.clone(),
                "sessionId": session.session_id.clone(),
                "turnId": turn_id.clone(),
                "content": content.clone(),
            });
            let accepted_turn_id = turn_id.clone();
            Box::new(move || {
                broadcast_user_prompt(&sinks, &sid, payload, accepted_turn_id.as_deref());
            }) as PromptAcceptHook
        });
        let started = match self
            .manager
            .start_prompt(
                &session.agent_id,
                session.session_id.clone(),
                content,
                turn_id,
                on_accept,
            )
            .await
        {
            Ok(started) => started,
            Err(error) => return classify_error(error),
        };
        if let Some(relay) = relay_sink.as_ref().and_then(|sink| sink.as_ws_relay()) {
            if let Err(error) = relay.flush_prompt_record(&session.session_id.0).await {
                log::warn!(
                    "[bot-dispatch] failed to flush wake user_prompt for session {}: {error}",
                    crate::logging::redact_session_id(&session.session_id.0)
                );
            }
        }
        // Background bot turns are the only ones eligible for automatic
        // restart recovery. The record is persisted until this turn reaches a
        // terminal outcome below.
        let metadata = self
            .manager
            .persistence()
            .and_then(|persistence| persistence.metadata(&session.session_id.0).ok());
        crate::acp::session_recovery::record_turn_started_global(
            crate::acp::session_recovery::InFlightTurnRecord {
                session_id: session.session_id.0.clone(),
                turn_id: crate::acp::session_recovery::derive_turn_id(
                    &session.session_id.0,
                    None,
                ),
                started_at_ms: crate::acp::session_recovery::now_ms(),
                prompt_preview: crate::acp::session_recovery::truncate_prompt_preview(
                    &turn.prompt,
                ),
                bot_slug: Some(session.bot_slug.clone()),
                is_bot_task: true,
                item_id: crate::acp::session_recovery::item_id_from_ref(&turn.ref_id),
                cwd: Some(turn.cwd.clone()),
                agent_config_id: metadata.as_ref().and_then(|value| {
                    crate::acp::session_recovery::agent_config_id_from_namespace(
                        value.stable_agent_namespace.as_deref(),
                    )
                }),
            },
        );
        // Background long-running tasks are never force-interrupted on a
        // wall-clock or permission-wait timer. A non-host permission request
        // stays parked until a human answers it (or the task/chat is
        // explicitly cancelled), so a legitimate long task cannot be killed
        // and turned into an Auto-NACK loop.
        let outcome = await_prompt_without_deadline(self.manager.wait_prompt(started)).await;
        // Terminal outcome (stop reason or error): the turn is no longer in
        // flight, so clear the recovery marker.
        crate::acp::session_recovery::clear_turn_global(&session.session_id.0);
        match outcome {
            Ok(stop) => {
                let outcome = stop_outcome(stop);
                if let TurnOutcome::Completed { stop_reason, .. } = outcome {
                    let reply = self.last_reply(&session.session_id.0).await;
                    TurnOutcome::Completed {
                        stop_reason,
                        reply,
                    }
                } else {
                    outcome
                }
            }
            Err(error) => classify_error(error),
        }
    }

    async fn release(&self, session: &TaskSession) {
        let _ = self
            .manager
            .close_session(&session.agent_id, session.session_id.clone())
            .await;
        let _ = self.manager.kill(&session.agent_id).await;
    }

    async fn rollback_created_task_session(&self, session: &TaskSession) {
        self.manager
            .rollback_created_session(&session.agent_id, session.session_id.clone(), false)
            .await;
    }

    async fn interrupt_task(&self, session: &TaskSession, notice: &str) -> Result<(), String> {
        self.manager
            .cancel_prompt(&session.agent_id, session.session_id.clone())
            .await?;
        let content = vec![ContentBlock::Text(TextContent::new(notice.to_string()))];
        let turn_id = format!("bot-interrupt-{}", uuid::Uuid::new_v4());
        let relay_sink = self
            .manager
            .sinks()
            .iter()
            .find(|sink| sink.as_ws_relay().is_some())
            .cloned();
        let sinks = self.manager.sinks().to_vec();
        let on_accept: Option<crate::acp::manager::PromptAcceptHook> =
            (!sinks.is_empty()).then(|| {
                let sinks = sinks.clone();
                let sid = session.session_id.0.clone();
                let payload = serde_json::json!({
                    "agentId": session.agent_id.clone(),
                    "sessionId": session.session_id.clone(),
                    "turnId": turn_id.clone(),
                    "content": content.clone(),
                    "system": true,
                });
                let accepted_turn_id = turn_id.clone();
                Box::new(move || {
                    broadcast_user_prompt(&sinks, &sid, payload, Some(&accepted_turn_id));
                }) as crate::acp::manager::PromptAcceptHook
            });
        let started = self
            .manager
            .start_prompt(
                &session.agent_id,
                session.session_id.clone(),
                content,
                Some(turn_id),
                on_accept,
            )
            .await;
        match started {
            Ok(started) => {
                let manager = Arc::clone(&self.manager);
                let flush_sink = relay_sink;
                let sid = session.session_id.0.clone();
                tokio::spawn(async move {
                    if let Some(sink) = flush_sink {
                        if let Some(relay) = sink.as_ws_relay() {
                            if let Err(error) = relay.flush_prompt_record(&sid).await {
                                log::debug!(
                                    "[bot-dispatch] interruption notice flush failed for {}: {error}",
                                    crate::logging::redact_session_id(&sid)
                                );
                            }
                        }
                    }
                    if let Err(error) = manager.wait_prompt(started).await {
                        log::debug!("[bot-dispatch] interruption notice turn ended: {error}");
                    }
                });
                Ok(())
            }
            Err(error) => {
                log::warn!(
                    "[bot-dispatch] interrupted session {} but could not deliver the notice: {error}",
                    crate::logging::redact_session_id(&session.session_id.0)
                );
                Ok(())
            }
        }
    }

    async fn archive_item_sessions(
        &self,
        bot_slug: &str,
        item_id: &str,
        now_ms: i64,
    ) -> Result<Vec<String>, String> {
        self.archive_item_sessions_excluding(bot_slug, item_id, None, now_ms)
            .await
    }

    async fn archive_item_sessions_excluding(
        &self,
        bot_slug: &str,
        item_id: &str,
        exclude_session_id: Option<&str>,
        now_ms: i64,
    ) -> Result<Vec<String>, String> {
        let persistence = self
            .manager
            .persistence()
            .ok_or_else(|| "session persistence unavailable".to_string())?;
        let archived = persistence
            .archive_task_sessions_excluding(
                bot_slug,
                item_id,
                now_ms.max(0) as u64,
                exclude_session_id,
            )
            .await
            .map_err(|error| error.to_string())?;
        if archived.is_empty() {
            return Ok(archived);
        }
        let summaries = self.manager.list_agent_summaries_with_ownership().await;
        for session_id in &archived {
            if let Some(summary) = summaries.iter().find(|summary| {
                summary
                    .owns_session
                    .iter()
                    .any(|owned| owned == session_id)
            }) {
                let session = SessionId::new(session_id.clone());
                let _ = self.manager.close_session(&summary.id, session).await;
                let _ = self.manager.kill(&summary.id).await;
            }
        }
        Ok(archived)
    }

    fn home_chat_session_id(&self, bot_slug: &str) -> Option<String> {
        let persistence = self.manager.persistence()?;
        persistence
            .list_sessions()
            .into_iter()
            .filter(|entry| {
                entry.bot_slug.as_deref() == Some(bot_slug)
                    && entry.bot_home == Some(true)
                    && entry.archived_at.is_none()
            })
            .max_by_key(|entry| entry.last_activity_at)
            .map(|entry| entry.session_id)
    }

    fn session_belongs_to_bot(&self, bot_slug: &str, session_id: &str) -> bool {
        let Some(persistence) = self.manager.persistence() else {
            return false;
        };
        persistence.list_sessions().into_iter().any(|entry| {
            entry.session_id == session_id
                && entry.bot_slug.as_deref() == Some(bot_slug)
                && entry.archived_at.is_none()
        })
    }

    fn linked_session_id(&self, bot_slug: &str, ref_id: &str) -> Option<String> {
        let persistence = self.manager.persistence()?;
        persistence
            .list_sessions()
            .into_iter()
            .filter(|entry| {
                entry.bot_slug.as_deref() == Some(bot_slug)
                    && entry.ref_id.as_deref() == Some(ref_id)
                    && entry.archived_at.is_none()
            })
            .max_by_key(|entry| entry.last_activity_at)
            .map(|entry| entry.session_id)
    }

    fn session_workspace(
        &self,
        bot_slug: &str,
        session_id: &str,
    ) -> Option<(String, Option<String>)> {
        let persistence = self.manager.persistence()?;
        persistence
            .list_sessions()
            .into_iter()
            .find(|entry| {
                entry.session_id == session_id
                    && entry.bot_slug.as_deref() == Some(bot_slug)
                    && entry.archived_at.is_none()
            })
            .map(|entry| (entry.cwd, entry.project_id))
    }

    fn existing_task_session_id(
        &self,
        bot_slug: &str,
        kind: BotSessionKind,
        ref_id: &str,
        cwd: &str,
        project_id: Option<&str>,
    ) -> Option<String> {
        let workspace = ResolvedWorkspace {
            project_id: project_id.map(str::to_string),
            cwd: cwd.to_string(),
            worktree_path: None,
        };
        self.existing_task_session(bot_slug, kind, ref_id, &workspace)
            .map(|(session_id, _)| session_id)
    }
}

fn stop_outcome(stop: StopReason) -> TurnOutcome {
    let label = format!("{stop:?}");
    if label.contains("MaxTurn") {
        TurnOutcome::Failed(format!("{MAX_TURNS_CODE}: {label}"))
    } else if label.contains("Cancel") {
        TurnOutcome::Failed("cancelled".to_string())
    } else if label.contains("Refusal") {
        TurnOutcome::Failed("refused".to_string())
    } else {
        TurnOutcome::Completed {
            stop_reason: Some(label),
            reply: None,
        }
    }
}

fn classify_error(error: String) -> TurnOutcome {
    if error.contains(BOT_PAUSED_CODE) {
        TurnOutcome::Paused(error)
    } else if error.to_ascii_lowercase().contains("timeout") {
        TurnOutcome::TimedOut(format!("{TIMEOUT_CODE}: {error}"))
    } else if error.to_ascii_lowercase().contains("max_turn") {
        TurnOutcome::Failed(format!("{MAX_TURNS_CODE}: {error}"))
    } else {
        TurnOutcome::Failed(error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bots::{
        EngineBinding, EngineKind, McpMode, MemoryMode, PermissionBias, SessionPackage,
    };

    fn package(binding: EngineBinding) -> SessionPackage {
        SessionPackage {
            slug: "dev".to_string(),
            name: "Dev".to_string(),
            instructions: String::new(),
            memory_mode: MemoryMode::Trellis,
            bot_dir: PathBuf::from("."),
            engine_binding: binding,
            mcp_mode: McpMode::Inherit,
            mcp_server_ids: Vec::new(),
            extra_args: Vec::new(),
            permission_bias: PermissionBias::SameAsChat,
            default_working_dir: None,
            fingerprint: String::new(),
            skills: Vec::new(),
        }
    }

    #[test]
    fn opencode_api_bot_uses_the_host_channel_not_an_acp_config() {
        let binding = EngineBinding {
            kind: EngineKind::OpenCodeApi,
            provider_id: Some("provider-1".to_string()),
            ..EngineBinding::default()
        };
        assert!(
            AcpBotDriver::launch_config(&package(binding))
                .unwrap()
                .is_none(),
            "OpenCode API bots must not require an ACP agent id"
        );
    }

    #[test]
    fn opencode_api_bot_without_a_provider_fails_before_any_turn_start() {
        let binding = EngineBinding {
            kind: EngineKind::OpenCodeApi,
            ..EngineBinding::default()
        };
        let error = AcpBotDriver::launch_config(&package(binding)).unwrap_err();
        assert!(error.contains("BOT_PROVIDER_MISSING"), "{error}");
    }

    #[test]
    fn permission_bias_maps_to_host_full_access_only_for_full_access() {
        assert!(AcpBotDriver::bias_requests_full_access(PermissionBias::FullAccess));
        assert!(!AcpBotDriver::bias_requests_full_access(PermissionBias::Ask));
        assert!(!AcpBotDriver::bias_requests_full_access(PermissionBias::AcceptEdits));
        assert!(!AcpBotDriver::bias_requests_full_access(PermissionBias::SameAsChat));
    }

    #[test]
    fn same_as_chat_dispatch_inherits_the_dispatching_chats_full_access() {
        let full = |id: &str| id == "origin-full";
        assert!(AcpBotDriver::effective_full_access_with(
            PermissionBias::SameAsChat,
            Some("origin-full"),
            full
        ));
        assert!(!AcpBotDriver::effective_full_access_with(
            PermissionBias::SameAsChat,
            Some("origin-ask"),
            full
        ));
        assert!(!AcpBotDriver::effective_full_access_with(
            PermissionBias::SameAsChat,
            None,
            full
        ));
        // An explicit Ask bot never inherits its caller's full access.
        assert!(!AcpBotDriver::effective_full_access_with(
            PermissionBias::Ask,
            Some("origin-full"),
            full
        ));
        // An explicit FullAccess bot always gets the host bypass.
        assert!(AcpBotDriver::effective_full_access_with(
            PermissionBias::FullAccess,
            None,
            full
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn background_long_task_has_no_wall_clock_or_permission_grace_kill() {
        let started = tokio::time::Instant::now();
        let result = await_prompt_without_deadline(async {
            tokio::time::sleep(Duration::from_secs(45)).await;
            Ok::<_, String>(StopReason::EndTurn)
        })
        .await;
        assert_eq!(result.unwrap(), StopReason::EndTurn);
        assert!(
            started.elapsed() >= Duration::from_secs(45),
            "the wait survives past the old 30s permission grace"
        );
    }

    #[test]
    fn background_dispatch_uses_the_dedicated_bot_channel() {
        assert!(AcpBotDriver::uses_background_bot_channel());
    }

    #[test]
    fn acp_bot_without_an_agent_id_is_refused() {
        let binding = EngineBinding {
            kind: EngineKind::Acp,
            ..EngineBinding::default()
        };
        let error = AcpBotDriver::launch_config(&package(binding)).unwrap_err();
        assert!(error.contains("no configured ACP agent"), "{error}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn deliver_broadcasts_one_item_wake_user_prompt_before_the_turn_streams() {
        use crate::acp::manager::FakeTurn;
        use crate::acp::session_persistence::{SessionPersistence, SessionRegistration};
        use crate::acp::{AcpManager, AgentId};
        use crate::web::sink::StreamItem;
        use crate::web::WsRelaySink;
        use tokio_util::sync::CancellationToken;

        #[derive(Default)]
        struct RecordingSink {
            events: parking_lot::Mutex<Vec<crate::web::sink::AcpEvent>>,
            accepted: parking_lot::Mutex<Vec<(String, Option<String>)>>,
        }
        impl crate::web::EventSink for RecordingSink {
            fn emit(&self, event: &crate::web::sink::AcpEvent) {
                self.events.lock().push(event.clone());
            }
            fn note_prompt_accepted(&self, session_id: &str, turn_id: Option<&str>) {
                self.accepted
                    .lock()
                    .push((session_id.to_string(), turn_id.map(str::to_string)));
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().to_string();
        let session_id = "sess-item-wake".to_string();
        let persistence = SessionPersistence::open(dir.path().join("sessions"))
            .await
            .unwrap();
        persistence
            .register_session(SessionRegistration {
                session_id: session_id.clone(),
                bot_slug: Some("dev".to_string()),
                ref_id: Some("item:7".to_string()),
                cwd: dir.path().to_path_buf(),
                ..Default::default()
            })
            .await
            .unwrap();
        let relay = Arc::new(WsRelaySink::with_persistence(64, persistence.clone()));
        let desktop_like_sink = Arc::new(RecordingSink::default());
        let manager = Arc::new(AcpManager::new(vec![
            relay.clone(),
            desktop_like_sink.clone(),
        ]));
        let agent_id = AgentId("agent-item-wake".to_string());
        let mut sessions = std::collections::HashSet::new();
        sessions.insert(session_id.clone());
        manager.install_test_agent_with_turns(
            agent_id.clone(),
            sessions,
            vec![FakeTurn::Stop(StopReason::EndTurn)],
            true,
        );
        let driver = AcpBotDriver::new(Arc::clone(&manager), dir.path().to_path_buf());
        let (_client, mut rx, _replay, _cancel) = relay
            .subscribe(&session_id, Some(0), None, &CancellationToken::new())
            .await;

        let prompt = "[Orca:ITEMS] Owner action on item\nitem: #7\ntitle: Ship\naction: comment\ndetail: Check this";
        let session = TaskSession {
            bot_slug: "dev".to_string(),
            agent_id: agent_id.clone(),
            session_id: SessionId::new(session_id.clone()),
            cwd: cwd.clone(),
            project_id: None,
            ref_id: "item:7".to_string(),
            created_new: false,
        };
        let turn = TurnRequest {
            job_id: "mail-item-7".to_string(),
            bot_slug: "dev".to_string(),
            ref_id: "item:7".to_string(),
            kind: BotSessionKind::Task,
            worktree_path: None,
            cwd,
            project_id: None,
            prompt: prompt.to_string(),
            session_ref: None,
            fresh_session: false,
            origin_session_id: None,
            target_session_id: None,
            title: None,
            create_home: false,
            allow_archived_target: true,
        };
        let outcome = driver
            .deliver(
                &session,
                &package(EngineBinding::default()),
                &turn,
            )
            .await;
        assert!(matches!(outcome, TurnOutcome::Completed { .. }), "{outcome:?}");

        let mut events = Vec::new();
        while let Ok(item) = rx.try_recv() {
            match item {
                StreamItem::Event(event) => events.push(event),
                StreamItem::Gap(sid) => panic!("unexpected gap for {sid}"),
            }
        }
        let user_prompts: Vec<_> = events
            .iter()
            .filter(|event| event.type_ == "user_prompt")
            .collect();
        assert_eq!(user_prompts.len(), 1, "exactly one wake user_prompt is broadcast");
        let event = user_prompts[0];
        assert!(event.seq > 0);
        assert_eq!(event.payload["sessionId"], session_id);
        assert_eq!(event.payload["agentId"], serde_json::json!(agent_id.0.clone()));
        let content = event.payload["content"].to_string();
        assert!(content.contains("[Orca:ITEMS]"), "{content}");
        let first_chunk = events
            .iter()
            .position(|event| event.type_ == "message_chunk");
        let user_prompt_pos = events
            .iter()
            .position(|event| event.type_ == "user_prompt")
            .unwrap();
        assert!(
            first_chunk.is_none_or(|chunk_pos| user_prompt_pos < chunk_pos),
            "the wake user_prompt precedes every chunk of its own turn"
        );

        // The desktop window's non-relay sink receives the exact same wake
        // prompt once, before any chunk, and the acceptance hook ran for it.
        let desktop_events = desktop_like_sink.events.lock().clone();
        let desktop_prompts: Vec<_> = desktop_events
            .iter()
            .filter(|event| event.type_ == crate::acp::events::EVENT_USER_PROMPT)
            .collect();
        assert_eq!(
            desktop_prompts.len(),
            1,
            "exactly one wake user_prompt reaches the desktop sink"
        );
        assert_eq!(desktop_prompts[0].sid.as_deref(), Some(session_id.as_str()));
        assert_eq!(
            desktop_prompts[0].payload["turnId"],
            event.payload["turnId"]
        );
        assert!(desktop_prompts[0].payload["content"]
            .to_string()
            .contains("[Orca:ITEMS]"));
        let accepted = desktop_like_sink.accepted.lock().clone();
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].0, session_id);
        assert!(accepted[0]
            .1
            .as_deref()
            .is_some_and(|turn| turn.starts_with("bot-wake-")));

        // Durable side: one user_prompt record, never duplicated.
        persistence.flush_session(&session_id).await.unwrap();
        let records = persistence
            .replay_after_async(session_id.clone(), 0)
            .await
            .unwrap();
        let persisted: Vec<_> = records
            .iter()
            .filter(|record| record.type_ == "user_prompt")
            .collect();
        assert_eq!(persisted.len(), 1, "one durable user_prompt record");
        assert_eq!(persisted[0].seq, event.seq);
        assert!(persisted[0].payload["content"]
            .to_string()
            .contains("[Orca:ITEMS]"));
    }
}
