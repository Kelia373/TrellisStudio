//! Async peer-mail and group-chat dispatch: durable FIFO wake queue,
//! idle-only LRU capacity, Auto-NACK receipts, hop-ceiling escalation and
//! task/group session lifecycle.

mod driver;
mod store;
#[cfg(test)]
mod tests;

pub use driver::AcpBotDriver;
pub use store::{DispatchKind, DispatchQueueEntry, DispatchStatus, DispatchStore};

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::json;

use crate::acp::config::{AgentId, SessionId};
use crate::acp::session_persistence::BotSessionKind;
use crate::bots::groups::{
    prompt as group_prompt, BotGroup, BotGroupMessage, GroupError, GroupSenderKind, Groups,
    SendGroupMessageRequest,
};
use crate::bots::items::{
    BotItems, CreateItemRequest, ItemAsk, ItemAuthorKind, ItemStatus, SetStatusRequest,
};
use crate::bots::mail::{
    BotMail, MailError, MailMessageType, MailStatus, MailStore, NewSystemMail, SendMailRequest,
    DEFAULT_MAX_HOPS, MAX_MAIL_BODY_CHARS,
};
use crate::bots::{Bots, SessionPackage};
use crate::web::WsRelaySink;

pub const BOT_PAUSED_CODE: &str = "BOT_PAUSED";
pub const MAX_TURNS_CODE: &str = "max_turns_exceeded";
pub const TIMEOUT_CODE: &str = "timeout_exceeded";

#[derive(Debug, Clone)]
pub struct DispatchConfig {
    pub max_slots: usize,
    pub max_hops: u32,
    pub turn_timeout: Duration,
}

impl Default for DispatchConfig {
    fn default() -> Self {
        Self {
            max_slots: 4,
            max_hops: DEFAULT_MAX_HOPS,
            turn_timeout: Duration::from_secs(10 * 60),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskSession {
    pub bot_slug: String,
    pub agent_id: AgentId,
    pub session_id: SessionId,
    pub cwd: String,
    pub ref_id: String,
}

/// One dispatch turn handed to a driver: a peer-mail delivery or a group-chat
/// incremental feed. The driver owns the ACP prompt mechanics; the dispatcher
/// owns queueing, session reuse and escalation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnRequest {
    pub job_id: String,
    pub bot_slug: String,
    pub ref_id: String,
    pub kind: BotSessionKind,
    pub worktree_path: Option<String>,
    pub prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOutcome {
    Completed {
        stop_reason: Option<String>,
        reply: Option<String>,
    },
    Paused(String),
    Failed(String),
    TimedOut(String),
}

#[async_trait]
pub trait BotDriver: Send + Sync {
    async fn open_task_session(
        &self,
        bot_slug: &str,
        bot: &SessionPackage,
        turn: &TurnRequest,
    ) -> Result<TaskSession, String>;

    async fn deliver(
        &self,
        session: &TaskSession,
        bot: &SessionPackage,
        turn: &TurnRequest,
    ) -> TurnOutcome;

    async fn release(&self, session: &TaskSession);

    async fn archive_item_sessions(
        &self,
        bot_slug: &str,
        item_id: &str,
        now_ms: i64,
    ) -> Result<Vec<String>, String>;
}

pub struct MailSubmission {
    pub mail: BotMail,
    pub queued: bool,
    pub escalated_item_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SlotStatus {
    Running,
    Idle,
}

#[derive(Debug, Clone)]
struct Slot {
    id: u64,
    bot_slug: String,
    ref_id: String,
    status: SlotStatus,
    session: Option<TaskSession>,
    current_mail: Option<String>,
    last_used_ms: i64,
}

struct DispatchState {
    slots: Vec<Slot>,
    next_id: u64,
}

enum StartAction {
    Reuse { slot_id: u64, session: TaskSession },
    Start { slot_id: u64, old_session: Option<TaskSession> },
    Wait,
}

enum JobPayload {
    Mail(Box<BotMail>),
    Group { group_id: String },
}

pub struct BotDispatch {
    app_data: PathBuf,
    config: DispatchConfig,
    driver: Arc<dyn BotDriver>,
    relay: Option<Arc<WsRelaySink>>,
    mail: MailStore,
    queue: DispatchStore,
    groups: Groups,
    state: Mutex<DispatchState>,
    tick_lock: tokio::sync::Mutex<()>,
}

fn task_ref(item_id: Option<&str>, thread_id: &str) -> String {
    match item_id {
        Some(id) => format!("item:{id}"),
        None => format!("thread:{thread_id}"),
    }
}

fn failure_reason(outcome: &TurnOutcome) -> &str {
    match outcome {
        TurnOutcome::Paused(reason)
        | TurnOutcome::Failed(reason)
        | TurnOutcome::TimedOut(reason) => reason.as_str(),
        TurnOutcome::Completed { .. } => "",
    }
}

impl BotDispatch {
    pub fn new(
        app_data: &std::path::Path,
        config: DispatchConfig,
        driver: Arc<dyn BotDriver>,
        relay: Option<Arc<WsRelaySink>>,
    ) -> Result<Arc<Self>, MailError> {
        let mail = MailStore::open(app_data)?;
        let queue = DispatchStore::open(app_data)?;
        let groups = Groups::open(app_data).map_err(|error| MailError::Db(error.detail()))?;
        queue.reset_claimed(now_ms())?;
        Ok(Arc::new(Self {
            app_data: app_data.to_path_buf(),
            config,
            driver,
            relay,
            mail,
            queue,
            groups,
            state: Mutex::new(DispatchState {
                slots: Vec::new(),
                next_id: 1,
            }),
            tick_lock: tokio::sync::Mutex::new(()),
        }))
    }

    pub fn config(&self) -> &DispatchConfig {
        &self.config
    }

    pub fn mail_store(&self) -> &MailStore {
        &self.mail
    }

    pub fn queue_store(&self) -> &DispatchStore {
        &self.queue
    }

    pub fn groups_store(&self) -> &Groups {
        &self.groups
    }

    /// Submit a new bot-authored mail. Returns as soon as the mail and queue
    /// rows are durable; delivery happens on the async dispatcher.
    pub fn submit_mail(
        self: &Arc<Self>,
        from_slug: &str,
        request: SendMailRequest,
        now: i64,
    ) -> Result<MailSubmission, MailError> {
        let mail = self.mail.create_from_bot(from_slug, request, now)?;
        self.route_mail(mail, now)
    }

    /// Reply to a received mail, queueing the reply back to its sender.
    pub fn submit_reply(
        self: &Arc<Self>,
        from_slug: &str,
        mail_id: &str,
        body: &str,
        now: i64,
    ) -> Result<MailSubmission, MailError> {
        let reply = self.mail.insert_system_mail(
            NewSystemMail {
                from_bot_slug: from_slug,
                original_id: mail_id,
                msg_type: MailMessageType::Reply,
                body,
                status: MailStatus::Queued,
            },
            now,
        )?;
        let submission = self.route_mail(reply, now)?;
        self.publish_slugs(&[&submission.mail.from_bot_slug, &submission.mail.to_bot_slug]);
        Ok(submission)
    }

    /// Post an owner group message and lazily wake only its mentioned members.
    pub fn submit_group_message(
        self: &Arc<Self>,
        group_id_or_slug: &str,
        request: SendGroupMessageRequest,
        now: i64,
    ) -> Result<BotGroupMessage, GroupError> {
        let group = self
            .groups
            .get(group_id_or_slug)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {group_id_or_slug}")))?;
        let mentions = self
            .groups
            .resolve_mentions(&group, &request.body, &request.mentions);
        let message = self.groups.append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            &request.body,
            &mentions,
            request.item_id.as_deref(),
            now,
        )?;
        self.publish_group_changed(&group.id);
        for target in &mentions {
            if let Err(error) =
                self.queue
                    .enqueue_job(DispatchKind::Group, &message.id, target, 0, now)
            {
                log::warn!("[bot-dispatch] group enqueue failed for {target}: {error}");
            }
        }
        self.kick_background();
        Ok(message)
    }

    fn route_mail(self: &Arc<Self>, mut mail: BotMail, now: i64) -> Result<MailSubmission, MailError> {
        // A review handoff carrying a worktree path binds that worktree to its
        // linked item so the item Home shows the active worktree and cleanup
        // knows what to remove after closure.
        if let (Some(item_id), Some(path)) = (mail.item_id.as_deref(), mail.worktree_path.as_deref()) {
            if let Ok(items) = BotItems::open(&self.app_data) {
                if let Ok(Some(item)) = items.find_item(item_id) {
                    if !item.status.is_closed() && item.worktree_path.as_deref() != Some(path) {
                        let branch = item.worktree_branch.as_deref();
                        if items
                            .bind_worktree(&item.bot_slug, &item.id, Some(path), branch, now)
                            .is_ok()
                        {
                            self.publish_slugs(&[&item.bot_slug]);
                        }
                    }
                }
            }
        }
        let max_hops = if self.config.max_hops == 0 {
            u32::MAX
        } else {
            self.config.max_hops
        };
        if mail.hop_count > max_hops {
            self.mail.mark_status(&mail.id, MailStatus::Nacked, now)?;
            mail.status = MailStatus::Nacked;
            let item_id = self.fuse_mail(&mail, now)?;
            return Ok(MailSubmission {
                mail,
                queued: false,
                escalated_item_id: Some(item_id),
            });
        }
        self.queue.enqueue(&mail.id, &mail.to_bot_slug, 0, now)?;
        self.publish_slugs(&[&mail.from_bot_slug, &mail.to_bot_slug]);
        self.kick_background();
        Ok(MailSubmission {
            mail,
            queued: true,
            escalated_item_id: None,
        })
    }

    fn publish_slugs(&self, slugs: &[&str]) {
        let Some(relay) = &self.relay else {
            return;
        };
        let mut seen = Vec::new();
        for slug in slugs {
            if slug.is_empty() || seen.contains(slug) {
                continue;
            }
            seen.push(*slug);
            crate::web::watch::publish_bot_items_changed(relay.as_ref(), slug);
        }
    }

    fn publish_group_changed(&self, group_id: &str) {
        let Some(relay) = &self.relay else {
            return;
        };
        if !group_id.is_empty() {
            crate::web::watch::publish_bot_group_changed(relay.as_ref(), group_id);
        }
    }

    fn kick_background(self: &Arc<Self>) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let dispatch = Arc::clone(self);
        handle.spawn(async move {
            dispatch.run_scheduler().await;
        });
    }

    fn emit_nack(self: &Arc<Self>, original: &BotMail, reason: &str, now: i64) -> Result<(), MailError> {
        let current = self
            .mail
            .get(&original.id)?
            .ok_or_else(|| MailError::NotFound(format!("no mail {}", original.id)))?;
        if current.status == MailStatus::Replied
            || current.status == MailStatus::Nacked
            || current.msg_type == MailMessageType::Nack
        {
            return Ok(());
        }
        let reason = reason.trim();
        let reason = if reason.is_empty() { "target turn failed" } else { reason };
        let body = nack_body(reason);
        let nack = self.mail.insert_system_mail(
            NewSystemMail {
                from_bot_slug: &current.to_bot_slug,
                original_id: &current.id,
                msg_type: MailMessageType::Nack,
                body: &body,
                status: MailStatus::Queued,
            },
            now,
        )?;
        self.publish_slugs(&[&nack.from_bot_slug, &nack.to_bot_slug]);
        self.route_mail(nack, now)?;
        Ok(())
    }

    fn fuse_mail(&self, mail: &BotMail, now: i64) -> Result<String, MailError> {
        let items = BotItems::open(&self.app_data)?;
        let thread = self.mail.thread_messages(&mail.thread_id)?;
        let summary = hop_summary(&thread);
        let question = format!(
            "Peer mail thread {} reached {} hops (limit {}). Recent messages:\n{}",
            mail.thread_id, mail.hop_count, self.config.max_hops, summary
        );
        let question = truncate_chars(&question, 2000);
        let ask = ItemAsk {
            question,
            options: vec!["Keep thread open".to_string(), "Stop thread".to_string()],
            recommended: Some(1),
        };
        let existing = match &mail.item_id {
            Some(id) => items.find_item(id)?,
            None => None,
        };
        let (owner_slug, item_id) = match existing {
            Some(item) if !item.status.is_closed() => {
                let detail = items.set_status(
                    &item.bot_slug,
                    &item.id,
                    SetStatusRequest {
                        status: ItemStatus::NeedsYou,
                        waiting_note: Some(format!(
                            "Peer mail thread {} hit {} hops; owner decision needed",
                            mail.thread_id, mail.hop_count
                        )),
                        pending_ask: Some(ask),
                        group_id: None,
                        worktree_path: None,
                        worktree_branch: None,
                    },
                    ItemAuthorKind::System,
                    now,
                )?;
                (detail.item.bot_slug, detail.item.id)
            }
            _ => {
                let created = items.create(
                    &mail.from_bot_slug,
                    CreateItemRequest {
                        title: truncate_chars(
                            &format!("Peer mail needs you: {}", mail.subject),
                            200,
                        ),
                        done_means: String::new(),
                        description: truncate_chars(&format!("Recent messages:\n{summary}"), 20_000),
                        status: Some(ItemStatus::NeedsYou),
                        waiting_note: Some(format!(
                            "Peer mail thread {} hit {} hops; owner decision needed",
                            mail.thread_id, mail.hop_count
                        )),
                        pending_ask: Some(ask),
                        links: vec![json!({
                            "kind": "bot_mail_thread",
                            "thread_id": mail.thread_id,
                            "subject": mail.subject,
                        })],
                        group_id: None,
                        worktree_path: None,
                        worktree_branch: None,
                    },
                    ItemAuthorKind::System,
                    now,
                )?;
                (mail.from_bot_slug.clone(), created.id)
            }
        };
        self.publish_slugs(&[&owner_slug]);
        Ok(item_id)
    }

    async fn run_scheduler(self: Arc<Self>) {
        let _tick = self.tick_lock.lock().await;
        loop {
            let entry = match self.queue.queued_head() {
                Ok(Some(entry)) => entry,
                Ok(None) => break,
                Err(error) => {
                    log::warn!("[bot-dispatch] queue read failed: {error}");
                    break;
                }
            };
            let now = now_ms();
            let (payload, target_bot, ref_id) = match entry.kind {
                DispatchKind::Mail => {
                    let mail = match self.mail.get(&entry.mail_id) {
                        Ok(Some(mail)) => mail,
                        Ok(None) => {
                            let _ = self.queue.mark_failed(&entry.id, now);
                            continue;
                        }
                        Err(error) => {
                            log::warn!("[bot-dispatch] mail read failed: {error}");
                            break;
                        }
                    };
                    let target = mail.to_bot_slug.clone();
                    let ref_id = task_ref(mail.item_id.as_deref(), &mail.thread_id);
                    (JobPayload::Mail(Box::new(mail)), target, ref_id)
                }
                DispatchKind::Group => {
                    let message = match self.groups.message(&entry.mail_id) {
                        Ok(Some(message)) => message,
                        Ok(None) => {
                            let _ = self.queue.mark_failed(&entry.id, now);
                            continue;
                        }
                        Err(error) => {
                            log::warn!("[bot-dispatch] group message read failed: {error}");
                            let _ = self.queue.mark_failed(&entry.id, now);
                            continue;
                        }
                    };
                    let ref_id = format!("group:{}", message.group_id);
                    (
                        JobPayload::Group {
                            group_id: message.group_id.clone(),
                        },
                        entry.target_bot_slug.clone(),
                        ref_id,
                    )
                }
            };
            let action = {
                let mut state = match self.state.lock() {
                    Ok(state) => state,
                    Err(_) => break,
                };
                select_action(
                    &mut state,
                    &target_bot,
                    &ref_id,
                    &entry.mail_id,
                    self.config.max_slots,
                    now,
                )
            };
            match action {
                StartAction::Wait => break,
                StartAction::Reuse { slot_id, session } => {
                    if !matches!(self.queue.claim(&entry.id, now), Ok(true)) {
                        break;
                    }
                    let dispatch = Arc::clone(&self);
                    tokio::spawn(async move {
                        dispatch
                            .run_job(slot_id, entry, payload, Some(session), None)
                            .await;
                    });
                }
                StartAction::Start {
                    slot_id,
                    old_session,
                } => {
                    if !matches!(self.queue.claim(&entry.id, now), Ok(true)) {
                        break;
                    }
                    let dispatch = Arc::clone(&self);
                    tokio::spawn(async move {
                        dispatch
                            .run_job(slot_id, entry, payload, None, old_session)
                            .await;
                    });
                }
            }
        }
    }

    async fn run_job(
        self: Arc<Self>,
        slot_id: u64,
        entry: DispatchQueueEntry,
        payload: JobPayload,
        reuse_session: Option<TaskSession>,
        old_session: Option<TaskSession>,
    ) {
        let now = now_ms();
        if let Some(old) = old_session {
            self.driver.release(&old).await;
        }
        let target_bot = match &payload {
            JobPayload::Mail(mail) => mail.to_bot_slug.clone(),
            JobPayload::Group { .. } => entry.target_bot_slug.clone(),
        };
        let bot = match self.bot_package(&target_bot) {
            Ok(bot) => bot,
            Err(reason) => {
                self.handle_job_failure(&payload, &target_bot, &reason, now);
                self.finalize_job(slot_id, &entry.id, None, false, now);
                self.kick_background();
                return;
            }
        };
        let turn = match self.build_turn(&payload, &entry, &target_bot) {
            Ok(Some(turn)) => turn,
            Ok(None) => {
                // Nothing new since this member's cursor: finish quietly.
                self.finalize_job(slot_id, &entry.id, None, false, now);
                self.kick_background();
                return;
            }
            Err(reason) => {
                self.handle_job_failure(&payload, &target_bot, &reason, now);
                self.finalize_job(slot_id, &entry.id, None, false, now);
                self.kick_background();
                return;
            }
        };
        let mut session = reuse_session;
        if session.is_none() {
            match self.driver.open_task_session(&target_bot, &bot, &turn).await {
                Ok(opened) => session = Some(opened),
                Err(reason) => {
                    self.handle_job_failure(&payload, &target_bot, &reason, now);
                    self.finalize_job(slot_id, &entry.id, None, false, now);
                    self.kick_background();
                    return;
                }
            }
        }
        let active = session.clone().expect("session checked");
        if let Ok(mut state) = self.state.lock() {
            if let Some(slot) = state.slots.iter_mut().find(|slot| slot.id == slot_id) {
                slot.session = Some(active.clone());
            }
        }
        if let JobPayload::Mail(mail) = &payload {
            let _ = self.mail.mark_delivered(&mail.id, &active.session_id.0, now);
        }
        let outcome = self.driver.deliver(&active, &bot, &turn).await;
        let completed = matches!(outcome, TurnOutcome::Completed { .. });
        match (&payload, &outcome) {
            (JobPayload::Mail(mail), _) => {
                if !completed && mail.msg_type != MailMessageType::Nack {
                    let reason = failure_reason(&outcome);
                    if let Err(error) = self.emit_nack(mail, reason, now) {
                        log::warn!("[bot-dispatch] nack write failed: {error}");
                    }
                }
            }
            (
                JobPayload::Group { group_id },
                TurnOutcome::Completed { reply, .. },
            ) => {
                self.finish_group_turn(group_id, &target_bot, reply.clone(), now);
            }
            (JobPayload::Group { group_id }, _) => {
                let reason = failure_reason(&outcome).to_string();
                self.record_group_failure(group_id, &target_bot, &reason, now);
            }
        }
        if !completed {
            self.driver.release(&active).await;
            session = None;
        }
        self.finalize_job(slot_id, &entry.id, session, completed, now);
        match &payload {
            JobPayload::Mail(mail) => self.publish_slugs(&[&mail.from_bot_slug, &mail.to_bot_slug]),
            JobPayload::Group { group_id } => self.publish_group_changed(group_id),
        }
        self.kick_background();
    }

    fn build_turn(
        &self,
        payload: &JobPayload,
        entry: &DispatchQueueEntry,
        target_bot: &str,
    ) -> Result<Option<TurnRequest>, String> {
        match payload {
            JobPayload::Mail(mail) => Ok(Some(TurnRequest {
                job_id: mail.id.clone(),
                bot_slug: mail.to_bot_slug.clone(),
                ref_id: task_ref(mail.item_id.as_deref(), &mail.thread_id),
                kind: BotSessionKind::Task,
                worktree_path: mail.worktree_path.clone(),
                prompt: mail_prompt(mail),
            })),
            JobPayload::Group { group_id } => {
                let group = self
                    .groups
                    .get(group_id)
                    .map_err(|error| error.detail())?
                    .ok_or_else(|| format!("no group {group_id}"))?;
                if !group
                    .members
                    .iter()
                    .any(|member| member.bot_slug == target_bot)
                {
                    return Ok(None);
                }
                let feed = self
                    .groups
                    .incremental_feed(group_id, target_bot)
                    .map_err(|error| error.detail())?;
                if feed.is_empty() {
                    return Ok(None);
                }
                let prompt = group_prompt::turn_prompt(&group, target_bot, &feed, &self.app_data);
                Ok(Some(TurnRequest {
                    job_id: entry.mail_id.clone(),
                    bot_slug: target_bot.to_string(),
                    ref_id: format!("group:{group_id}"),
                    kind: BotSessionKind::Group,
                    worktree_path: None,
                    prompt,
                }))
            }
        }
    }

    fn handle_job_failure(self: &Arc<Self>, payload: &JobPayload, target_bot: &str, reason: &str, now: i64) {
        match payload {
            JobPayload::Mail(mail) => {
                if mail.msg_type != MailMessageType::Nack {
                    if let Err(error) = self.emit_nack(mail, reason, now) {
                        log::warn!("[bot-dispatch] nack write failed: {error}");
                    }
                }
            }
            JobPayload::Group { group_id } => {
                self.record_group_failure(group_id, target_bot, reason, now);
            }
        }
    }

    fn record_group_failure(&self, group_id: &str, bot_slug: &str, reason: &str, now: i64) {
        let body = format!("Bot @{bot_slug} could not reply: {reason}");
        if matches!(self.groups.get(group_id), Ok(Some(_))) {
            if let Ok(message) = self.groups.append_message(
                group_id,
                GroupSenderKind::System,
                None,
                &body,
                &[],
                None,
                now,
            ) {
                let _ = self.groups.mark_seen(group_id, bot_slug, &message.id);
            }
        }
        self.publish_group_changed(group_id);
    }

    fn finish_group_turn(
        &self,
        group_id: &str,
        bot_slug: &str,
        reply: Option<String>,
        now: i64,
    ) {
        let Ok(Some(group)) = self.groups.get(group_id) else {
            return;
        };
        let body = reply.unwrap_or_default();
        let body = body.trim();
        if body.is_empty() {
            if let Ok(messages) = self.groups.messages(group_id, None) {
                if let Some(last) = messages.last() {
                    let _ = self.groups.mark_seen(group_id, bot_slug, &last.id);
                }
            }
        } else {
            let resolved = self.groups.resolve_mentions(&group, body, &[]);
            let mentions: Vec<String> = resolved
                .into_iter()
                .filter(|mention| mention != bot_slug)
                .collect();
            match self.groups.append_message(
                group_id,
                GroupSenderKind::Bot,
                Some(bot_slug),
                body,
                &mentions,
                None,
                now,
            ) {
                Ok(message) => {
                    // Advance this member's cursor before waking the next
                    // member; escalation may later move every cursor forward.
                    let _ = self.groups.mark_seen(group_id, bot_slug, &message.id);
                    self.wake_group_mentions(&group, &message, &mentions, now);
                }
                Err(error) => {
                    log::warn!("[bot-dispatch] could not persist group reply: {error}");
                    if let Ok(messages) = self.groups.messages(group_id, None) {
                        if let Some(last) = messages.last() {
                            let _ = self.groups.mark_seen(group_id, bot_slug, &last.id);
                        }
                    }
                }
            }
        }
        self.publish_group_changed(group_id);
    }

    fn wake_group_mentions(
        &self,
        group: &BotGroup,
        message: &BotGroupMessage,
        mentions: &[String],
        now: i64,
    ) {
        let targets: Vec<&String> = mentions
            .iter()
            .filter(|mention| {
                group
                    .members
                    .iter()
                    .any(|member| &member.bot_slug == *mention)
            })
            .collect();
        if targets.is_empty() {
            return;
        }
        let max_hops = if self.config.max_hops == 0 {
            u32::MAX
        } else {
            self.config.max_hops
        };
        let messages = self.groups.messages(&group.id, None).unwrap_or_default();
        let streak = consecutive_bot_messages(&messages);
        if streak >= max_hops {
            self.escalate_group(group, &messages, message, streak, now);
            return;
        }
        for target in targets {
            if let Err(error) =
                self.queue
                    .enqueue_job(DispatchKind::Group, &message.id, target, 0, now)
            {
                log::warn!("[bot-dispatch] group enqueue failed for {target}: {error}");
            }
        }
    }

    fn escalate_group(
        &self,
        group: &BotGroup,
        messages: &[BotGroupMessage],
        last_message: &BotGroupMessage,
        streak: u32,
        now: i64,
    ) {
        let start = messages.len().saturating_sub(5);
        let summary = messages[start..]
            .iter()
            .map(|message| {
                let sender = match message.sender_kind {
                    GroupSenderKind::Owner => "owner".to_string(),
                    GroupSenderKind::Bot => format!(
                        "bot:{}",
                        message.sender_slug.as_deref().unwrap_or("bot")
                    ),
                    GroupSenderKind::System => "system".to_string(),
                };
                format!("- {sender}: {}", truncate_chars(&message.body, 500))
            })
            .collect::<Vec<_>>()
            .join("\n");
        let ask = ItemAsk {
            question: truncate_chars(
                &format!(
                    "Group {} reached {streak} consecutive bot replies (limit {}). Continue the group or stop?",
                    group.name, self.config.max_hops
                ),
                2000,
            ),
            options: vec!["Keep going".to_string(), "Stop".to_string()],
            recommended: Some(1),
        };
        let owner_bot = last_message
            .sender_slug
            .clone()
            .or_else(|| group.members.first().map(|member| member.bot_slug.clone()))
            .unwrap_or_default();
        if owner_bot.is_empty() {
            return;
        }
        let Ok(items) = BotItems::open(&self.app_data) else {
            return;
        };
        match items.create(
            &owner_bot,
            CreateItemRequest {
                title: truncate_chars(&format!("Group {} needs you", group.name), 200),
                done_means: String::new(),
                description: truncate_chars(
                    &format!(
                        "Group chat reached {streak} bot hops (limit {}). Recent messages:\n{summary}",
                        self.config.max_hops
                    ),
                    20_000,
                ),
                status: Some(ItemStatus::NeedsYou),
                waiting_note: Some(format!(
                    "Group chat reached {streak} bot hops; owner decision needed"
                )),
                pending_ask: Some(ask),
                links: vec![json!({
                    "kind": "bot_group",
                    "group_id": group.id,
                    "name": group.name,
                })],
                group_id: Some(group.id.clone()),
                worktree_path: None,
                worktree_branch: None,
            },
            ItemAuthorKind::System,
            now,
        ) {
            Ok(item) => {
                let body = format!(
                    "Group reached {streak} bot hops (limit {}); escalated to owner as needs_you item {}.",
                    self.config.max_hops, item.id
                );
                if let Ok(message) = self.groups.append_message(
                    &group.id,
                    GroupSenderKind::System,
                    None,
                    &body,
                    &[],
                    Some(&item.id),
                    now,
                ) {
                    for member in &group.members {
                        let _ = self
                            .groups
                            .mark_seen(&group.id, &member.bot_slug, &message.id);
                    }
                }
                self.publish_slugs(&[&owner_bot]);
            }
            Err(error) => {
                log::warn!("[bot-dispatch] group escalation item failed: {error}");
            }
        }
    }

    fn bot_package(&self, slug: &str) -> Result<SessionPackage, String> {
        let bots = Bots::new(&self.app_data);
        let view = bots.get(slug).map_err(|error| error.to_string())?;
        if !view.meta.enabled {
            return Err(format!("{BOT_PAUSED_CODE}: bot {slug} is paused"));
        }
        bots.session_package(slug).map_err(|error| error.to_string())
    }

    fn finalize_job(
        &self,
        slot_id: u64,
        queue_id: &str,
        session: Option<TaskSession>,
        keep_session: bool,
        now: i64,
    ) {
        if let Ok(mut state) = self.state.lock() {
            if let Some(slot) = state.slots.iter_mut().find(|slot| slot.id == slot_id) {
                slot.current_mail = None;
                slot.last_used_ms = now;
                if keep_session && session.is_some() {
                    slot.session = session;
                    slot.status = SlotStatus::Idle;
                } else {
                    slot.session = None;
                    slot.status = SlotStatus::Idle;
                    if session.is_none() {
                        let id = slot_id;
                        state.slots.retain(|slot| slot.id != id);
                    }
                }
            }
        }
        let _ = self.queue.mark_done(queue_id, now);
    }

    /// Archive every task session linked to `item:<item_id>` for `slug` and
    /// release any live worker session. Called when an item is done/cancelled.
    pub async fn archive_item_sessions(
        &self,
        bot_slug: &str,
        item_id: &str,
        now: i64,
    ) -> Result<Vec<String>, MailError> {
        let archived = self
            .driver
            .archive_item_sessions(bot_slug, item_id, now)
            .await
            .map_err(MailError::Db)?;
        let ref_id = format!("item:{item_id}");
        let mut release = Vec::new();
        if let Ok(mut state) = self.state.lock() {
            let mut kept = Vec::new();
            for slot in state.slots.drain(..) {
                if slot.ref_id == ref_id {
                    if let Some(session) = slot.session {
                        release.push(session);
                    }
                } else {
                    kept.push(slot);
                }
            }
            state.slots = kept;
        }
        for session in &release {
            self.driver.release(session).await;
        }
        Ok(archived)
    }

    /// Drain the scheduler until the queue is empty and every active job has
    /// completed. Primarily useful for deterministic tests; production code
    /// uses background kicks from `submit_mail` and completion.
    pub async fn drain(self: &Arc<Self>) {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            Arc::clone(self).run_scheduler().await;
            let running = {
                let state = self.state.lock().expect("dispatch state lock");
                state
                    .slots
                    .iter()
                    .any(|slot| slot.status == SlotStatus::Running)
            };
            if !running {
                let queue_empty = match self.queue.pending_count() {
                    Ok(count) => count == 0,
                    Err(_) => true,
                };
                if queue_empty {
                    break;
                }
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            tokio::task::yield_now().await;
        }
    }
}

fn consecutive_bot_messages(messages: &[BotGroupMessage]) -> u32 {
    let mut count = 0;
    for message in messages.iter().rev() {
        if message.sender_kind == GroupSenderKind::Bot {
            count += 1;
        } else {
            break;
        }
    }
    count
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

fn select_action(
    state: &mut DispatchState,
    bot_slug: &str,
    ref_id: &str,
    mail_id: &str,
    max_slots: usize,
    now: i64,
) -> StartAction {
    if let Some(index) = state
        .slots
        .iter()
        .position(|slot| slot.bot_slug == bot_slug && slot.ref_id == ref_id)
    {
        let slot = &mut state.slots[index];
        if slot.status == SlotStatus::Running {
            return StartAction::Wait;
        }
        let slot_id = slot.id;
        if let Some(session) = slot.session.clone() {
            slot.status = SlotStatus::Running;
            slot.current_mail = Some(mail_id.to_string());
            slot.last_used_ms = now;
            return StartAction::Reuse { slot_id, session };
        }
    }
    let capacity = max_slots.max(1);
    if state.slots.len() < capacity {
        let id = state.next_id;
        state.next_id += 1;
        state.slots.push(Slot {
            id,
            bot_slug: bot_slug.to_string(),
            ref_id: ref_id.to_string(),
            status: SlotStatus::Running,
            session: None,
            current_mail: Some(mail_id.to_string()),
            last_used_ms: now,
        });
        return StartAction::Start {
            slot_id: id,
            old_session: None,
        };
    }
    let idle = state
        .slots
        .iter()
        .enumerate()
        .filter(|(_, slot)| slot.status == SlotStatus::Idle)
        .min_by_key(|(_, slot)| (slot.last_used_ms, slot.id))
        .map(|(index, _)| index);
    let Some(index) = idle else {
        return StartAction::Wait;
    };
    let old_session = state.slots[index].session.take();
    let slot_id = state.slots[index].id;
    let slot = &mut state.slots[index];
    slot.bot_slug = bot_slug.to_string();
    slot.ref_id = ref_id.to_string();
    slot.status = SlotStatus::Running;
    slot.current_mail = Some(mail_id.to_string());
    slot.last_used_ms = now;
    StartAction::Start {
        slot_id,
        old_session,
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        text.chars().take(max).collect()
    }
}

fn nack_body(reason: &str) -> String {
    let prefix = "Auto-NACK: ";
    let budget = MAX_MAIL_BODY_CHARS.saturating_sub(prefix.chars().count());
    let reason = truncate_chars(reason, budget);
    format!("{prefix}{reason}")
}

fn hop_summary(thread: &[BotMail]) -> String {
    let start = thread.len().saturating_sub(3);
    let lines: Vec<String> = thread[start..]
        .iter()
        .map(|mail| {
            format!(
                "- {} -> {} [{}]: {}",
                mail.from_bot_slug,
                mail.to_bot_slug,
                mail.msg_type.as_str(),
                mail.subject
            )
        })
        .collect();
    truncate_chars(&lines.join("\n"), 1400)
}

static INSTALLED: OnceLock<Arc<BotDispatch>> = OnceLock::new();

pub fn install(dispatch: Arc<BotDispatch>) -> Arc<BotDispatch> {
    let _ = INSTALLED.set(dispatch);
    installed().unwrap_or_else(|| panic!("bot dispatch was installed above"))
}

pub fn installed() -> Option<Arc<BotDispatch>> {
    INSTALLED.get().cloned()
}

/// Notify the installed dispatcher that an item closed; archives its task
/// sessions and releases their worker sessions in the background.
pub fn notify_item_closed(slug: &str, item_id: &str, now: i64) {
    let Some(dispatch) = installed() else {
        return;
    };
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let slug = slug.to_string();
    let item_id = item_id.to_string();
    handle.spawn(async move {
        if let Err(error) = dispatch
            .archive_item_sessions(&slug, &item_id, now)
            .await
        {
            log::warn!("[bot-dispatch] archive item {item_id} sessions failed: {error}");
        }
    });
}
