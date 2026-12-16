//! Production driver for peer-mail dispatch backed by the ACP manager and the
//! durable session store.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::schema::v1::{ContentBlock, StopReason, TextContent};
use async_trait::async_trait;

use super::{BotDriver, TaskSession, TurnOutcome, BOT_PAUSED_CODE, MAX_TURNS_CODE, TIMEOUT_CODE};
use crate::acp::config::{AgentConfig, SessionId};
use crate::acp::manager::{AcpManager, SessionCreationContext};
use crate::acp::session_persistence::BotSessionKind;
use crate::bots::mail::BotMail;
use crate::bots::SessionPackage;

pub struct AcpBotDriver {
    manager: Arc<AcpManager>,
    turn_timeout: Duration,
}

impl AcpBotDriver {
    pub fn new(manager: Arc<AcpManager>, _data_dir: PathBuf) -> Self {
        Self {
            manager,
            turn_timeout: Duration::from_secs(10 * 60),
        }
    }

    fn launch_config(&self, bot: &SessionPackage) -> Result<AgentConfig, String> {
        let key = bot
            .engine_binding
            .agent_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "bot has no configured ACP agent".to_string())?;
        let engine = crate::acp::orchestrator::installed()
            .ok_or_else(|| "the orchestrator agent registry is unavailable".to_string())?;
        let mut config = engine
            .launch_config(key)
            .ok_or_else(|| format!("agent {key} is not configured"))?;
        config.args.extend(bot.extra_args.iter().cloned());
        Ok(config)
    }

    fn existing_task_session(
        &self,
        bot_slug: &str,
        ref_id: &str,
    ) -> Option<(String, String)> {
        let persistence = self.manager.persistence()?;
        let entries = persistence.list_sessions();
        entries
            .into_iter()
            .filter(|entry| {
                entry.bot_slug.as_deref() == Some(bot_slug)
                    && entry.bot_session_kind == Some(BotSessionKind::Task)
                    && entry.ref_id.as_deref() == Some(ref_id)
                    && entry.archived_at.is_none()
            })
            .max_by_key(|entry| entry.last_activity_at)
            .map(|entry| (entry.session_id, entry.cwd))
    }

    fn task_cwd(&self, bot: &SessionPackage, mail: &BotMail) -> String {
        if let Some(path) = mail.worktree_path.as_deref() {
            return path.to_string();
        }
        bot.default_working_dir
            .clone()
            .filter(|dir| !dir.trim().is_empty())
            .unwrap_or_else(|| bot.bot_dir.display().to_string())
    }
}

#[async_trait]
impl BotDriver for AcpBotDriver {
    async fn open_task_session(
        &self,
        bot_slug: &str,
        bot: &SessionPackage,
        ref_id: &str,
        mail: &BotMail,
    ) -> Result<TaskSession, String> {
        let config = self.launch_config(bot)?;
        let spawned = self.manager.spawn(config).await?;
        let agent_id = spawned.agent_id;
        let existing = self.existing_task_session(bot_slug, ref_id);
        let cwd = existing
            .as_ref()
            .map(|(_, cwd)| cwd.clone())
            .unwrap_or_else(|| self.task_cwd(bot, mail));
        if let Some((existing_id, _)) = existing {
            let session_id = SessionId::new(existing_id.clone());
            let caps = self.manager.capabilities(&agent_id)?;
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
            if reopened.is_ok() {
                return Ok(TaskSession {
                    bot_slug: bot_slug.to_string(),
                    agent_id,
                    session_id,
                    cwd,
                    ref_id: ref_id.to_string(),
                });
            }
            log::warn!(
                "[bot-dispatch] reopening task session {} failed; creating a fresh one",
                crate::logging::redact_session_id(&existing_id)
            );
        }
        let created = self
            .manager
            .new_session_with_context(
                &agent_id,
                cwd.clone(),
                Vec::new(),
                SessionCreationContext {
                    project_id: None,
                    ephemeral: false,
                    bot: Some(bot.clone()),
                    bot_home: false,
                    bot_session_kind: Some(BotSessionKind::Task),
                    ref_id: Some(ref_id.to_string()),
                    worktree_path: mail.worktree_path.clone(),
                    ..SessionCreationContext::default()
                },
            )
            .await;
        match created {
            Ok(outcome) => Ok(TaskSession {
                bot_slug: bot_slug.to_string(),
                agent_id,
                session_id: outcome.session_id,
                cwd,
                ref_id: ref_id.to_string(),
            }),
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
        mail: &BotMail,
    ) -> TurnOutcome {
        let prompt = mail_prompt(mail);
        let content = vec![ContentBlock::Text(TextContent::new(prompt))];
        let started = match self
            .manager
            .start_prompt(
                &session.agent_id,
                session.session_id.clone(),
                content,
                None,
                None,
            )
            .await
        {
            Ok(started) => started,
            Err(error) => return classify_error(error),
        };
        match tokio::time::timeout(self.turn_timeout, self.manager.wait_prompt(started)).await {
            Ok(Ok(stop)) => stop_outcome(stop),
            Ok(Err(error)) => classify_error(error),
            Err(_) => {
                let _ = self
                    .manager
                    .cancel_prompt(&session.agent_id, session.session_id.clone())
                    .await;
                TurnOutcome::TimedOut(format!(
                    "{TIMEOUT_CODE}: target turn exceeded {:?}",
                    self.turn_timeout
                ))
            }
        }
    }

    async fn release(&self, session: &TaskSession) {
        let _ = self
            .manager
            .close_session(&session.agent_id, session.session_id.clone())
            .await;
        let _ = self.manager.kill(&session.agent_id).await;
    }

    async fn archive_item_sessions(
        &self,
        bot_slug: &str,
        item_id: &str,
        now_ms: i64,
    ) -> Result<Vec<String>, String> {
        let persistence = self
            .manager
            .persistence()
            .ok_or_else(|| "session persistence unavailable".to_string())?;
        let archived = persistence
            .archive_task_sessions(bot_slug, item_id, now_ms.max(0) as u64)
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
}

fn mail_prompt(mail: &BotMail) -> String {
    let mut prompt = format!(
        "Peer mail received. Type: {}. From bot: {}. To bot: {}. Thread: {}. Subject: {}.\n\n{}",
        mail.msg_type.as_str(),
        mail.from_bot_slug,
        mail.to_bot_slug,
        mail.thread_id,
        mail.subject,
        mail.body
    );
    if let Some(item_id) = &mail.item_id {
        prompt.push_str(&format!("\n\nRelated item id: {item_id}"));
    }
    if let Some(path) = &mail.worktree_path {
        prompt.push_str(&format!(
            "\n\nInspect the target worktree diff at {path}. Focus on the acceptance criteria and only the diff."
        ));
    }
    if mail.diff_only {
        prompt.push_str(
            "\n\nReview the diff only: do not edit files, and report findings against the acceptance criteria.",
        );
    }
    prompt.push_str(&format!(
        "\n\nReply to the sender with the `bot_reply` tool using mail_id `{}` when done. Use `bot_send` for new handoffs, questions or status updates.",
        mail.id
    ));
    prompt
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

