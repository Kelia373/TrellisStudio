//! Async peer-mail and group-chat dispatch: durable FIFO wake queue,
//! idle-only LRU capacity, Auto-NACK receipts, hop-ceiling escalation and
//! task/group session lifecycle.

mod driver;
pub(crate) mod store;
mod turn_delegation;
mod workspace;
#[cfg(test)]
mod tests;

pub use driver::AcpBotDriver;
pub use store::{
    DispatchKind, DispatchQueueEntry, DispatchStatus, DispatchStore, GroupRetryRecord,
    RecoveryReport, RequeueGroupOutcome,
};
use workspace::{resolve_execution_workspace, workspace_matches_session, ResolvedWorkspace};

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use chrono::TimeZone;
use serde_json::json;

use crate::acp::config::{AgentId, SessionId};
use crate::acp::session_persistence::BotSessionKind;
use crate::bots::groups::{
    prompt as group_prompt, validate_explicit_mentions, BotGroup, BotGroupMessage, GroupError,
    GroupSenderKind, Groups, SendGroupMessageRequest,
};
use crate::bots::items::{
    BotItems, CreateItemRequest, ItemAsk, ItemAuthorKind, ItemStatus, SetStatusRequest,
};
use crate::bots::mail::{
    BotMail, MailError, MailMessageType, MailStatus, MailStore, NewSystemMail, SendMailRequest,
    DEFAULT_MAX_HOPS, MAX_MAIL_BODY_CHARS,
};
use crate::bots::{Bots, SessionPackage};
use crate::web::project_registry::ProjectRegistry;
use crate::web::WsRelaySink;
use turn_delegation::GroupDelegation;

pub const BOT_PAUSED_CODE: &str = "BOT_PAUSED";
pub const MAX_TURNS_CODE: &str = "max_turns_exceeded";
pub const TIMEOUT_CODE: &str = "timeout_exceeded";
/// A background task parked on a non-host permission request until the
/// unattended grace expired; the linked item is escalated to `needs_you`.
pub const PERMISSION_REQUIRED_CODE: &str = "permission_required";
/// Default consecutive-bot-reply ceiling for a group chat before the host asks
/// the owner to Keep going or Stop. Kept separate from the peer-mail hop limit
/// so changing one never changes the other.
pub const DEFAULT_GROUP_MAX_HOPS: u32 = 6;

#[derive(Debug, Clone)]
pub struct DispatchConfig {
    pub max_slots: usize,
    /// Peer-mail thread hop ceiling. Zero means unlimited.
    pub max_hops: u32,
    /// Group-chat consecutive bot reply ceiling. Always a positive integer.
    pub group_max_hops: u32,
    pub turn_timeout: Duration,
}

impl Default for DispatchConfig {
    fn default() -> Self {
        Self {
            max_slots: 4,
            max_hops: DEFAULT_MAX_HOPS,
            group_max_hops: DEFAULT_GROUP_MAX_HOPS,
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
    pub project_id: Option<String>,
    pub ref_id: String,
    /// Whether this open call created a brand-new persisted session. Reopening
    /// an existing session returns `false`; only `true` may persist a fresh
    /// routing binding or roll back session history on later failure.
    pub created_new: bool,
}

/// The peer-dispatch origin of one running bot session, derived from the
/// active slot's claimed mail. Host item tools use this to refuse a delegated
/// child bot escalating `needs_you` past its dispatching bot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerDispatchContext {
    pub from_bot_slug: String,
    pub mail_id: String,
    /// Parent item number carried by the dispatching mail, when resolvable.
    pub parent_item_id: Option<i64>,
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
    /// Validated explicit worktree chosen for this turn, when any.
    pub worktree_path: Option<String>,
    /// Unified execution directory resolved from the project registry and
    /// real worktree ownership (or the legacy bot directory when project-less).
    pub cwd: String,
    /// Registered project id for project-scoped execution, `None` for a
    /// project-less ordinary bot.
    pub project_id: Option<String>,
    pub prompt: String,
    /// Exact persisted session id recorded for a failed group delivery. The
    /// driver resumes/loads only this id and never substitutes the newest
    /// group session when it is missing.
    pub session_ref: Option<String>,
    /// The failed attempt never created a session: open a fresh one instead
    /// of hijacking an older group session.
    pub fresh_session: bool,
    /// The dispatching/origin chat used as the permission source for
    /// `same-as-chat` bots. It is never reopened implicitly: an explicit route
    /// names its target in [`Self::target_session_id`].
    pub origin_session_id: Option<String>,
    /// Exact session id the mail must be delivered into (explicit `chat`
    /// session route or a resolved item/thread/home chat). The driver validates
    /// ownership and never substitutes another session when it is missing.
    pub target_session_id: Option<String>,
    /// Title assigned to a freshly created session (the mail subject for an
    /// explicit `chat: "new"` independent chat).
    pub title: Option<String>,
    /// Create a fresh session marked `bot_home: true` when the bot has no main
    /// chat yet.
    pub create_home: bool,
    /// Host item-action stop notices may target a session already archived by
    /// item closure; ordinary chat routes stay strict.
    pub allow_archived_target: bool,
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

    /// Roll back a task session that this turn newly created and whose binding
    /// persistence failed: close it, delete its persisted history and reclaim
    /// the now-idle process. Reopened existing sessions must never call this;
    /// they use `release` so their history is preserved.
    async fn rollback_created_task_session(&self, session: &TaskSession) {
        self.release(session).await;
    }

    /// Cancel the active turn of `session` and write the host interruption
    /// notice into that same chat. Drivers without a live agent (tests) accept
    /// it as a no-op so the dispatcher can still release its slot.
    async fn interrupt_task(&self, _session: &TaskSession, _notice: &str) -> Result<(), String> {
        Ok(())
    }

    async fn archive_item_sessions(
        &self,
        bot_slug: &str,
        item_id: &str,
        now_ms: i64,
    ) -> Result<Vec<String>, String>;

    /// Archive item task sessions while keeping `exclude_session_id` live and
    /// unarchived. A bot closing/cancelling its own item from inside the active
    /// turn uses this so the tool call can return and the bot can reply.
    async fn archive_item_sessions_excluding(
        &self,
        bot_slug: &str,
        item_id: &str,
        exclude_session_id: Option<&str>,
        now_ms: i64,
    ) -> Result<Vec<String>, String> {
        let _ = exclude_session_id;
        self.archive_item_sessions(bot_slug, item_id, now_ms).await
    }

    /// The current account availability snapshot, when the driver owns the
    /// real account sources (Item 234). Routing decisions use it to skip
    /// signed-out / missing-key / disabled accounts.
    async fn account_availability(
        &self,
    ) -> Option<crate::acp::account_availability::AccountAvailabilitySnapshot> {
        None
    }

    /// The bot's current home-chat session, used as the fallback origin when a
    /// `bot_send` call arrives without a bound calling session.
    fn home_chat_session_id(&self, _bot_slug: &str) -> Option<String> {
        None
    }

    /// Whether `session_id` exists, is not archived, and belongs to `bot_slug`.
    fn session_belongs_to_bot(&self, _bot_slug: &str, _session_id: &str) -> bool {
        false
    }

    /// The newest non-archived session of `bot_slug` linked to `ref_id`
    /// (`item:<id>` or `thread:<id>`), for routing follow-up mail.
    fn linked_session_id(&self, _bot_slug: &str, _ref_id: &str) -> Option<String> {
        None
    }

    /// Persisted `(cwd, project_id)` of a bot session, when known. Used to keep
    /// default main-chat reuse inside the same execution workspace.
    fn session_workspace(
        &self,
        _bot_slug: &str,
        _session_id: &str,
    ) -> Option<(String, Option<String>)> {
        None
    }

    /// The existing persisted task session id this turn would reopen, so the
    /// dispatcher can read its persisted routing binding BEFORE launching a
    /// process (cold restart replay).
    #[allow(clippy::too_many_arguments)]
    fn existing_task_session_id(
        &self,
        _bot_slug: &str,
        _kind: BotSessionKind,
        _ref_id: &str,
        _cwd: &str,
        _project_id: Option<&str>,
    ) -> Option<String> {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailSubmission {
    pub mail: BotMail,
    pub queued: bool,
    pub escalated_item_id: Option<String>,
    /// True when an idempotent request_id replay returned an existing result
    /// without writing a new mail or queue row. Such a replay must not count as
    /// fresh delegation in a later group turn.
    pub replayed: bool,
}

/// Result of one `bot_control_dispatch` cancellation or interruption.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlDispatchOutcome {
    pub mail_id: String,
    pub action: String,
    pub status: MailStatus,
    pub interrupted: bool,
    pub queue_removed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    pub reason: String,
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
    // Present only while a group prompt is in flight.
    group_delegation: Option<Arc<GroupDelegation>>,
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
    Group {
        group_id: String,
        source_message_id: String,
        retry: bool,
    },
}

pub struct BotDispatch {
    app_data: PathBuf,
    config: DispatchConfig,
    group_max_hops: AtomicU32,
    driver: Arc<dyn BotDriver>,
    relay: Option<Arc<WsRelaySink>>,
    registry: Option<Arc<ProjectRegistry>>,
    mail: MailStore,
    queue: DispatchStore,
    groups: Groups,
    state: Mutex<DispatchState>,
    tick_lock: tokio::sync::Mutex<()>,
    delay_wake_at: AtomicI64,
    #[cfg(test)]
    prepare_latch: Mutex<Option<PrepareLatch>>,
    #[cfg(test)]
    finalized_tx: Mutex<Option<tokio::sync::mpsc::UnboundedSender<String>>>,
}

struct PreparedJob {
    bot: SessionPackage,
    workspace: ResolvedWorkspace,
}

#[cfg(test)]
struct PrepareLatch {
    bot_slug: String,
    started: tokio::sync::mpsc::UnboundedSender<String>,
    release: Arc<tokio::sync::Notify>,
}

fn task_ref(item_id: Option<&str>, thread_id: &str) -> String {
    match item_id {
        Some(id) => format!("item:{id}"),
        None => format!("thread:{thread_id}"),
    }
}

/// Scheduler slot key for a peer-mail job. Explicit routes get their own
/// per-target key so FIFO ordering and reuse line up with the actual chat.
fn mail_ref_id(mail: &BotMail) -> String {
    if is_item_notice(mail) {
        // Item notices serialize on the item's own target so back-to-back
        // owner comments reuse the same item session instead of racing two.
        return task_ref(mail.item_id.as_deref(), &mail.thread_id);
    }
    if matches!(mail.msg_type, MailMessageType::Reply | MailMessageType::Nack) {
        // Receipts route back to the origin/home chat, which shares the
        // main-chat slot key so a receipt and a home-chat turn never run
        // concurrently on the same session.
        return "bot_home".to_string();
    }
    match mail.target_chat_mode.as_deref() {
        Some("new") => format!("mail:{}", mail.id),
        Some("session") => match mail.target_session_id.as_deref() {
            Some(id) if !id.is_empty() => format!("session:{id}"),
            _ => task_ref(mail.item_id.as_deref(), &mail.thread_id),
        },
        Some("home") => "bot_home".to_string(),
        _ => task_ref(mail.item_id.as_deref(), &mail.thread_id),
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

/// Whether a dispatch failure means the target ACP session is gone from the
/// peer's old process/session map (`Invalid params: session not found`).
fn is_session_not_found_reason(reason: &str) -> bool {
    let lower = reason.to_ascii_lowercase();
    lower.contains("session not found") || lower.contains("session_not_found")
}

/// A fresh-session variant of a mail turn used once to recover from a stale
/// target session that the peer process no longer knows. The invalid target
/// is skipped, but `origin_session_id` stays as the permission source so a
/// `same-as-chat` bot keeps the dispatching chat's full-access state.
fn fresh_session_retry_turn(
    driver: &dyn BotDriver,
    turn: &TurnRequest,
    mail: &BotMail,
) -> TurnRequest {
    let mut retry = turn.clone();
    retry.target_session_id = None;
    retry.session_ref = None;
    retry.fresh_session = true;
    if matches!(mail.msg_type, MailMessageType::Reply | MailMessageType::Nack) {
        // A receipt is never allowed to start an independent task chat when
        // its target went stale: fall back to the receiving bot's home chat.
        retry.ref_id = "bot_home".to_string();
        retry.title = None;
        if let Some(home) = driver.home_chat_session_id(&mail.to_bot_slug) {
            if Some(home.as_str()) != turn.target_session_id.as_deref() {
                retry.target_session_id = Some(home);
                retry.fresh_session = false;
                retry.create_home = false;
                return retry;
            }
        }
        retry.create_home = true;
    }
    retry
}

impl BotDispatch {
    pub fn new(
        app_data: &std::path::Path,
        config: DispatchConfig,
        driver: Arc<dyn BotDriver>,
        relay: Option<Arc<WsRelaySink>>,
    ) -> Result<Arc<Self>, MailError> {
        let store = crate::web::store::global();
        Self::with_registry_store(
            app_data,
            config,
            driver,
            relay,
            crate::web::project_registry::installed(),
            store,
        )
    }

    /// Headless test-harness constructor: explicit stores/driver with no
    /// process-global relay or project registry dependency.
    #[cfg(any(test, feature = "test-harness"))]
    pub(crate) fn new_for_harness(
        app_data: &std::path::Path,
        config: DispatchConfig,
        driver: Arc<dyn BotDriver>,
    ) -> Result<Arc<Self>, MailError> {
        Self::with_registry_store(app_data, config, driver, None, None, None)
    }

    #[allow(dead_code)]
    fn with_registry(
        app_data: &std::path::Path,
        config: DispatchConfig,
        driver: Arc<dyn BotDriver>,
        relay: Option<Arc<WsRelaySink>>,
        registry: Option<Arc<ProjectRegistry>>,
    ) -> Result<Arc<Self>, MailError> {
        Self::with_registry_store(app_data, config, driver, relay, registry, None)
    }

    #[cfg(test)]
    fn with_registry_and_store(
        app_data: &std::path::Path,
        config: DispatchConfig,
        driver: Arc<dyn BotDriver>,
        relay: Option<Arc<WsRelaySink>>,
        registry: Option<Arc<ProjectRegistry>>,
        store: Arc<crate::web::store::WebStore>,
    ) -> Result<Arc<Self>, MailError> {
        Self::with_registry_store(app_data, config, driver, relay, registry, Some(store))
    }

    fn with_registry_store(
        app_data: &std::path::Path,
        mut config: DispatchConfig,
        driver: Arc<dyn BotDriver>,
        relay: Option<Arc<WsRelaySink>>,
        registry: Option<Arc<ProjectRegistry>>,
        store: Option<Arc<crate::web::store::WebStore>>,
    ) -> Result<Arc<Self>, MailError> {
        let mail = MailStore::open(app_data)?;
        let queue = DispatchStore::open(app_data)?;
        let groups = Groups::open(app_data).map_err(|error| MailError::Db(error.detail()))?;
        let persisted_group_max_hops = store
            .as_deref()
            .and_then(persisted_group_max_hops);
        let group_max_hops = persisted_group_max_hops.unwrap_or_else(|| config.group_max_hops.max(1));
        config.group_max_hops = group_max_hops;
        if persisted_group_max_hops.is_some() {
            log::info!(
                "[bot-dispatch] cold-start group chat limit from saved settings: {group_max_hops}"
            );
        }
        let recovery = queue.reconcile_after_restart(now_ms())?;
        if recovery.terminal_closed > 0 {
            log::info!(
                "[bot-dispatch] restart recovery closed {} terminal mail job(s)",
                recovery.terminal_closed
            );
        }
        if recovery.uncertain_failed > 0 {
            log::warn!(
                "[bot-dispatch] restart recovery parked {} delivered mail job(s) as failed; \
                 delivery outcome is uncertain and they will not be resent automatically",
                recovery.uncertain_failed
            );
        }
        if recovery.uncertain_group_failed > 0 {
            log::warn!(
                "[bot-dispatch] restart recovery parked {} claimed group job(s) as failed; \
                 execution outcome is uncertain and they will not be replayed automatically",
                recovery.uncertain_group_failed
            );
        }
        if recovery.missing_mail_failed > 0 {
            log::warn!(
                "[bot-dispatch] restart recovery failed {} orphaned mail job(s) with no mail row",
                recovery.missing_mail_failed
            );
        }
        if recovery.requeued_claimed > 0 {
            log::info!(
                "[bot-dispatch] restart recovery requeued {} safely claimed job(s)",
                recovery.requeued_claimed
            );
        }
        Ok(Arc::new(Self {
            app_data: app_data.to_path_buf(),
            config,
            group_max_hops: AtomicU32::new(group_max_hops),
            driver,
            relay,
            registry,
            mail,
            queue,
            groups,
            state: Mutex::new(DispatchState {
                slots: Vec::new(),
                next_id: 1,
            }),
            tick_lock: tokio::sync::Mutex::new(()),
            delay_wake_at: AtomicI64::new(0),
            #[cfg(test)]
            prepare_latch: Mutex::new(None),
            #[cfg(test)]
            finalized_tx: Mutex::new(None),
        }))
    }

    pub fn config(&self) -> &DispatchConfig {
        &self.config
    }

    /// Live consecutive bot-reply ceiling for group chats. The owner setting
    /// updates this atomic without touching the peer-mail hop ceiling.
    pub fn group_max_hops(&self) -> u32 {
        self.group_max_hops.load(Ordering::Relaxed).max(1)
    }

    /// Change the live group ceiling. Zero and other invalid values are
    /// refused before the dispatcher state can change.
    pub fn set_group_max_hops(&self, limit: u32) -> Result<(), String> {
        if limit == 0 {
            return Err("group chat limit must be a positive integer".to_string());
        }
        self.group_max_hops.store(limit, Ordering::Relaxed);
        log::info!("[bot-dispatch] group chat limit updated: {limit}");
        Ok(())
    }

    /// Resume safely pending jobs after startup reconciliation (`new`). Host
    /// install sites call this in a runtime task so the queue recovers without
    /// waiting for any new message to kick it.
    pub async fn resume_pending(self: &Arc<Self>) {
        self.clone().run_scheduler().await;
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

    /// Human-readable display name for a bot slug, falling back to the slug
    /// when the bot manifest cannot be read.
    fn bot_display_name(&self, slug: &str) -> String {
        Bots::new(&self.app_data)
            .get(slug)
            .ok()
            .map(|view| view.meta.name.trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| slug.to_string())
    }

    /// Submit a new bot-authored mail. Returns as soon as the mail and queue
    /// rows are durable; delivery happens on the async dispatcher. The mail
    /// row and its queue wake commit in one transaction, and a caller-supplied
    /// request_id makes retries return the original submission.
    pub fn submit_mail(
        self: &Arc<Self>,
        from_slug: &str,
        request: SendMailRequest,
        now: i64,
    ) -> Result<MailSubmission, MailError> {
        let origin = self.driver.home_chat_session_id(from_slug);
        self.submit_mail_with_origin(from_slug, request, origin.as_deref(), now)
    }

    fn submit_mail_with_origin(
        self: &Arc<Self>,
        from_slug: &str,
        request: SendMailRequest,
        origin_session_id: Option<&str>,
        now: i64,
    ) -> Result<MailSubmission, MailError> {
        if let Some(chat) = request
            .chat
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            if chat != "home" && chat != "new" {
                let target_bot = request.to_bot_slug.trim();
                if !self.driver.session_belongs_to_bot(target_bot, chat) {
                    return Err(MailError::InvalidInput(format!(
                        "bot_send chat session {chat} does not exist or does not belong to bot {target_bot}"
                    )));
                }
            }
        }
        let max_hops = if self.config.max_hops == 0 {
            u32::MAX
        } else {
            self.config.max_hops
        };
        let outcome = self.mail.submit_from_bot_atomic(
            from_slug,
            request,
            now,
            max_hops,
            origin_session_id,
        )?;
        if outcome.replayed {
            return Ok(MailSubmission {
                mail: outcome.mail,
                queued: outcome.queued,
                escalated_item_id: outcome.escalated_item_id,
                replayed: true,
            });
        }
        self.bind_mail_worktree(&outcome.mail, now);
        if !outcome.queued {
            let item_id = self.fuse_mail(&outcome.mail, now)?;
            self.mail
                .set_submission_escalated_item_id(&outcome.mail.id, &item_id)?;
            if let Err(error) = self.notify_hop_limit(&outcome.mail, &item_id, now) {
                log::warn!("[bot-dispatch] hop-limit notice write failed: {error}");
            }
            return Ok(MailSubmission {
                mail: outcome.mail,
                queued: false,
                escalated_item_id: Some(item_id),
                replayed: false,
            });
        }
        self.publish_slugs(&[&outcome.mail.from_bot_slug, &outcome.mail.to_bot_slug]);
        self.kick_background();
        Ok(MailSubmission {
            mail: outcome.mail,
            queued: true,
            escalated_item_id: None,
            replayed: false,
        })
    }

    /// Reply to a received mail, queueing the reply back to its sender.
    /// `source_session` is the calling bot's own session (the chat where the
    /// reply was authored); it becomes this reply's origin so a later reply to
    /// it routes back to that session rather than a fresh task chat.
    pub fn submit_reply(
        self: &Arc<Self>,
        from_slug: &str,
        mail_id: &str,
        body: &str,
        source_session: Option<&str>,
        now: i64,
    ) -> Result<MailSubmission, MailError> {
        let original = self
            .mail
            .get(mail_id)?
            .ok_or_else(|| MailError::NotFound(format!("no mail {mail_id}")))?;
        if original.msg_type == MailMessageType::Nack {
            return Err(MailError::InvalidInput(
                "a NACK is a terminal one-way receipt and cannot be replied to".to_string(),
            ));
        }
        let origin = source_session
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .or_else(|| self.driver.home_chat_session_id(from_slug));
        let reply = self.mail.insert_system_mail(
            NewSystemMail {
                from_bot_slug: from_slug,
                original_id: mail_id,
                msg_type: MailMessageType::Reply,
                body,
                status: MailStatus::Queued,
                origin_session_id: origin.as_deref(),
            },
            now,
        )?;
        if let Some(item_id) = reply.item_id.as_deref() {
            if let Ok(items) = BotItems::open(&self.app_data) {
                match items.record_bot_reply(item_id, from_slug, body, now) {
                    Ok(Some(detail)) => {
                        self.publish_slugs(&[detail.item.bot_slug.as_str()]);
                    }
                    Ok(None) => {}
                    Err(error) => {
                        log::warn!(
                            "[bot-dispatch] could not record reply receipt on item {item_id}: {error}"
                        );
                    }
                }
            }
        }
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
        validate_explicit_mentions(&group, &request.mentions)?;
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

    /// Manually requeue only the still-failed, still-member deliveries for one
    /// original group message whose target set the caller expected (the list
    /// displayed in the panel). If the persistent failed set changed, nothing
    /// is requeued and the caller is told to refresh and retry again. Returns
    /// the original message without appending a new group message or touching
    /// any member's read cursor.
    pub fn retry_group_message(
        self: &Arc<Self>,
        group_id_or_slug: &str,
        message_id: &str,
        expected_targets: &[String],
        now: i64,
    ) -> Result<BotGroupMessage, GroupError> {
        let group = self
            .groups
            .get(group_id_or_slug)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {group_id_or_slug}")))?;
        let message = self
            .groups
            .message(message_id)?
            .ok_or_else(|| GroupError::NotFound(format!("no group message {message_id}")))?;
        if message.group_id != group.id {
            return Err(GroupError::InvalidInput(format!(
                "group message {message_id} does not belong to group {}",
                group.id
            )));
        }
        let outcome = self
            .queue
            .requeue_failed_group(&group.id, message_id, expected_targets, now)
            .map_err(|error| GroupError::Db(error.to_string()))?;
        let requeued = match outcome {
            RequeueGroupOutcome::Requeued(targets) if !targets.is_empty() => targets,
            RequeueGroupOutcome::Empty => {
                return Err(GroupError::InvalidInput(
                    "no failed group deliveries to retry".to_string(),
                ));
            }
            RequeueGroupOutcome::TargetsChanged(actual) => {
                let current = actual
                    .iter()
                    .map(|target| format!("@{target}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(GroupError::InvalidInput(format!(
                    "failed group members for message {message_id} changed since this retry \
                     was requested (current: {current}); refresh and click Retry again"
                )));
            }
            RequeueGroupOutcome::StaleMember(stale) => {
                return Err(GroupError::InvalidInput(format!(
                    "failed group target @{stale} is no longer a member"
                )));
            }
            RequeueGroupOutcome::MissingRetryRecord(target) => {
                return Err(GroupError::InvalidInput(format!(
                    "cannot safely retry @{target}: the retry record with the original \
                     session reference is missing; refusing to reuse the most recent \
                     group session"
                )));
            }
            RequeueGroupOutcome::Requeued(_) => {
                return Err(GroupError::InvalidInput(
                    "no failed group deliveries to retry".to_string(),
                ));
            }
        };
        debug_assert!(!requeued.is_empty());
        self.kick_background();
        Ok(message)
    }

    fn bind_mail_worktree(&self, mail: &BotMail, now: i64) {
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
    }

    fn route_mail(self: &Arc<Self>, mut mail: BotMail, now: i64) -> Result<MailSubmission, MailError> {
        self.bind_mail_worktree(&mail, now);
        let max_hops = if self.config.max_hops == 0 {
            u32::MAX
        } else {
            self.config.max_hops
        };
        // Automatic NACK receipts and host item notices are terminal/one-way
        // notifications, not collaboration turns: they never consume hop
        // budget and must never be fused into a hop-limit escalation.
        let terminal_system_notice =
            mail.msg_type == MailMessageType::Nack || is_item_notice(&mail);
        if !terminal_system_notice && mail.hop_count > max_hops {
            self.mail.mark_status(&mail.id, MailStatus::Nacked, now)?;
            mail.status = MailStatus::Nacked;
            let item_id = self.fuse_mail(&mail, now)?;
            if let Err(error) = self.notify_hop_limit(&mail, &item_id, now) {
                log::warn!("[bot-dispatch] hop-limit notice write failed: {error}");
            }
            return Ok(MailSubmission {
                mail,
                queued: false,
                escalated_item_id: Some(item_id),
                replayed: false,
            });
        }
        self.queue.enqueue(&mail.id, &mail.to_bot_slug, 0, now)?;
        self.publish_slugs(&[&mail.from_bot_slug, &mail.to_bot_slug]);
        self.kick_background();
        Ok(MailSubmission {
            mail,
            queued: true,
            escalated_item_id: None,
            replayed: false,
        })
    }

    /// Tell every watcher that `slug` started a collaboration turn in
    /// `session_id`: the chat index may have gained a new task/group session,
    /// the bot tree should show it, and `chat_activity` drives the spinner.
    fn publish_session_started(&self, slug: &str, session_id: &str) {
        let Some(relay) = &self.relay else {
            return;
        };
        crate::web::watch::publish_chat_history(relay.as_ref(), &[session_id]);
        crate::web::watch::publish_bots_changed(relay.as_ref(), Some(slug));
        crate::web::watch::publish_chat_activity(relay.as_ref(), session_id);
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

    /// Schedule the queue driver from any caller context. A multi-thread caller
    /// runtime (desktop / standalone / tests) is used directly; a current-thread
    /// caller such as the dedicated host-MCP listener thread, or a caller with
    /// no runtime at all, uses a dedicated multi-thread dispatch runtime so a
    /// durable `queued` row is never left without a live scheduler.
    fn kick_background(self: &Arc<Self>) {
        let dispatch = Arc::clone(self);
        let task = async move {
            dispatch.run_scheduler().await;
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                handle.spawn(task);
                return;
            }
        } else {
            #[cfg(test)]
            return;
        }
        static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
        let runtime = RUNTIME.get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .thread_name("bot-dispatch")
                .build()
                .expect("bot dispatch runtime")
        });
        runtime.spawn(task);
    }

    /// Arm one background wake for the earliest delayed quota-recovery row.
    /// Starting a new dispatcher after a restart calls the scheduler, which
    /// re-arms this from the durable SQLite `not_before_ms`.
    fn arm_delay_timer(self: &Arc<Self>) {
        let now = now_ms();
        let due = match self.queue.next_delayed_due(now) {
            Ok(Some(due)) => due,
            _ => return,
        };
        let armed = self.delay_wake_at.load(Ordering::Relaxed);
        if armed > 0 && armed <= due {
            return;
        }
        self.delay_wake_at.store(due, Ordering::Relaxed);
        let dispatch = Arc::clone(self);
        let wait = Duration::from_millis((due - now).max(0) as u64);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                tokio::time::sleep(wait).await;
                if dispatch.delay_wake_at.load(Ordering::Relaxed) == due {
                    dispatch.delay_wake_at.store(0, Ordering::Relaxed);
                }
                dispatch.kick_background();
            });
            return;
        }
        static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
        let runtime = RUNTIME.get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .thread_name("bot-dispatch-delay")
                .build()
                .expect("bot dispatch delay runtime")
        });
        runtime.spawn(async move {
            tokio::time::sleep(wait).await;
            if dispatch.delay_wake_at.load(Ordering::Relaxed) == due {
                dispatch.delay_wake_at.store(0, Ordering::Relaxed);
            }
            dispatch.kick_background();
        });
    }

    fn emit_nack(self: &Arc<Self>, original: &BotMail, reason: &str, now: i64) -> Result<(), MailError> {
        // System item notices, existing NACK receipts and self-addressed mail
        // must never bounce an Auto-NACK back into the bot's own main chat as
        // a raw peer prompt (no `NACK: Re: NACK` chains).
        if is_item_notice(original)
            || original.msg_type == MailMessageType::Nack
            || original.from_bot_slug == original.to_bot_slug
        {
            log::debug!(
                "[bot-dispatch] suppressing auto-nack for notice/nack/self mail {}",
                original.id
            );
            return Ok(());
        }
        let current = self
            .mail
            .get(&original.id)?
            .ok_or_else(|| MailError::NotFound(format!("no mail {}", original.id)))?;
        if current.status == MailStatus::Replied
            || current.status == MailStatus::Nacked
            || current.status == MailStatus::Cancelled
            || current.msg_type == MailMessageType::Nack
            || is_item_notice(&current)
            || current.from_bot_slug == current.to_bot_slug
        {
            return Ok(());
        }
        let reason = reason.trim();
        let reason = if reason.is_empty() { "target turn failed" } else { reason };
        let body = nack_body(reason);
        let origin = current
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .or_else(|| self.driver.home_chat_session_id(&current.to_bot_slug));
        let nack = self.mail.insert_system_mail(
            NewSystemMail {
                from_bot_slug: &current.to_bot_slug,
                original_id: &current.id,
                msg_type: MailMessageType::Nack,
                body: &body,
                status: MailStatus::Queued,
                origin_session_id: origin.as_deref(),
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
        let summary = hop_summary(&thread).replace('\n', "; ");
        let question = format!(
            "Peer mail thread {} reached {} hops (limit {}). Recent messages: {}",
            mail.thread_id, mail.hop_count, self.config.max_hops, summary
        );
        let question = truncate_chars(&question, 140);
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
                        cancel_reason: None,
                        comment: None,
                        snoozed_until: None,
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
                        parent_item_id: None,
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
                        session_id: None,
                        session_title: None,
                        snoozed_until: None,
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

    /// Queue the hop-limit summary as a host item notice on the sending bot's
    /// original session (recorded `origin_session_id` when it still belongs
    /// to that bot, else its home chat; `"home"` creates the main home chat
    /// when none exists yet). Never starts a standalone receipt chat.
    fn notify_hop_limit(
        self: &Arc<Self>,
        mail: &BotMail,
        item_id: &str,
        now: i64,
    ) -> Result<(), MailError> {
        let thread = self.mail.thread_messages(&mail.thread_id)?;
        let summary = hop_summary(&thread).replace('\n', "; ");
        let subject = truncate_chars(&format!("超跳数汇总：{}", mail.subject), 200);
        let body = format!(
            "Peer mail thread {} reached {} hops (limit {}). The owner decision was escalated in item #{item_id}. Recent messages: {}",
            mail.thread_id, mail.hop_count, self.config.max_hops, summary
        );
        // The summary belongs to the Item that initiated this tracked work:
        // wake its owner in the originating session (item.session_id) or its
        // home chat. Only when the Item cannot be read fall back to the mail
        // sender's recorded origin / home. Never open a dedicated chat.
        let item_owner = crate::bots::items::BotItems::open(&self.app_data)
            .ok()
            .and_then(|items| items.find_item(item_id).ok().flatten());
        let (target_slug, item_session) = match item_owner {
            Some(item) => (item.bot_slug, item.session_id),
            None => (mail.from_bot_slug.clone(), None),
        };
        let origin = item_session
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .filter(|id| self.driver.session_belongs_to_bot(&target_slug, id))
            .map(str::to_string)
            .or_else(|| {
                mail.origin_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .filter(|id| self.driver.session_belongs_to_bot(&target_slug, id))
                    .map(str::to_string)
            });
        let chat = origin
            .clone()
            .or_else(|| self.driver.home_chat_session_id(&target_slug))
            .unwrap_or_else(|| "home".to_string());
        let request = SendMailRequest {
            to_bot_slug: target_slug.clone(),
            msg_type: MailMessageType::Status,
            subject,
            body: truncate_chars(&body, 4000),
            item_id: Some(item_id.to_string()),
            thread_id: None,
            worktree_path: None,
            diff_only: false,
            chat: Some(chat),
            request_id: Some(format!(
                "{ITEM_NOTICE_REQUEST_PREFIX}{}",
                uuid::Uuid::new_v4()
            )),
        };
        self.submit_mail_with_origin(&target_slug, request, origin.as_deref(), now)?;
        Ok(())
    }

    /// A background task whose custom routing pool only has a `requireConfirm`
    /// fallback after a quota failure: surface the pending route switch on the
    /// linked Item as `needs_you` so the owner can confirm it.
    fn escalate_route_confirm_needs_you(
        &self,
        mail: &BotMail,
        reason: &str,
        slot: &crate::routing::ModelPoolSlot,
        now: i64,
    ) {
        let Some(item_id) = mail.item_id.as_deref() else {
            return;
        };
        let Ok(items) = BotItems::open(&self.app_data) else {
            log::warn!("[bot-dispatch] cannot open bot items to escalate {item_id}");
            return;
        };
        let item = match items.find_item(item_id) {
            Ok(Some(item)) if !item.status.is_closed() => item,
            Ok(_) => return,
            Err(error) => {
                log::warn!("[bot-dispatch] cannot read item {item_id} for route confirm: {error}");
                return;
            }
        };
        let question = truncate_question(
            &format!(
                "Background task \"{}\" hit a limit; switching route to {} · {} requires confirmation",
                mail.subject, slot.account_id, slot.model_id
            ),
            140,
        );
        let ask = ItemAsk {
            question,
            options: vec!["Confirm switch".to_string(), "Stop task".to_string()],
            recommended: Some(0),
        };
        let waiting_note = truncate_chars(
            &format!(
                "Route switch pending confirmation: {} · {} ({reason})",
                slot.account_id, slot.model_id
            ),
            1000,
        );
        let comment = truncate_chars(
            &format!(
                "Background task \"{}\" hit a limit; switching route to {} · {} requires confirmation.\nReason: {reason}",
                mail.subject, slot.account_id, slot.model_id
            ),
            4000,
        );
        match items.set_status(
            &item.bot_slug,
            &item.id,
            SetStatusRequest {
                status: ItemStatus::NeedsYou,
                waiting_note: Some(waiting_note),
                pending_ask: Some(ask),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: None,
                comment: Some(comment),
                snoozed_until: None,
            },
            ItemAuthorKind::System,
            now,
        ) {
            Ok(detail) => {
                log::info!(
                    "[bot-dispatch] escalated item {} to needs_you for route confirmation",
                    detail.item.id
                );
                self.publish_slugs(&[detail.item.bot_slug.as_str()]);
            }
            Err(error) => log::warn!(
                "[bot-dispatch] could not escalate item {item_id} for route confirm: {error}"
            ),
        }
    }

    /// A background task parked on a permission nobody can answer within the
    /// unattended grace: surface the stall on the linked Item as `needs_you`
    /// with an ask so the owner sees it and can retry or stop the task.
    fn escalate_permission_needs_you(&self, mail: &BotMail, reason: &str, now: i64) {
        let Some(item_id) = mail.item_id.as_deref() else {
            return;
        };
        let Ok(items) = BotItems::open(&self.app_data) else {
            log::warn!("[bot-dispatch] cannot open bot items to escalate {item_id}");
            return;
        };
        let item = match items.find_item(item_id) {
            Ok(Some(item)) if !item.status.is_closed() => item,
            Ok(_) => return,
            Err(error) => {
                log::warn!("[bot-dispatch] cannot read item {item_id} for escalation: {error}");
                return;
            }
        };
        let question = truncate_chars(
            &format!(
                "Background task \"{}\" is waiting for permission it cannot get: {reason}",
                mail.subject
            ),
            500,
        );
        let ask = ItemAsk {
            question,
            options: vec!["Retry task".to_string(), "Stop task".to_string()],
            recommended: Some(0),
        };
        let waiting_note = truncate_chars(
            &format!("Background task blocked on a permission request: {reason}"),
            1000,
        );
        match items.set_status(
            &item.bot_slug,
            &item.id,
            SetStatusRequest {
                status: ItemStatus::NeedsYou,
                waiting_note: Some(waiting_note),
                pending_ask: Some(ask),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: None,
                comment: None,
                snoozed_until: None,
            },
            ItemAuthorKind::System,
            now,
        ) {
            Ok(detail) => {
                log::info!(
                    "[bot-dispatch] escalated item {} to needs_you after a background permission stall",
                    detail.item.id
                );
                self.publish_slugs(&[detail.item.bot_slug.as_str()]);
            }
            Err(error) => log::warn!(
                "[bot-dispatch] could not escalate item {item_id} to needs_you: {error}"
            ),
        }
    }

    async fn run_scheduler(self: Arc<Self>) {
        let _tick = self.tick_lock.lock().await;
        self.arm_delay_timer();
        let queued = match self.queue.queued() {
            Ok(queued) => queued,
            Err(error) => {
                log::warn!("[bot-dispatch] queue read failed: {error}");
                return;
            }
        };
        let capacity = self.config.max_slots.max(1);
        let mut deferred_targets: HashSet<(String, String)> = HashSet::new();
        for entry in queued {
            let now = now_ms();
            if entry.not_before_ms > now {
                // Quota-exhaustion recovery: durable row waits for its reset.
                continue;
            }
            let full = match self.state.lock() {
                Ok(state) => slots_are_full(&state, capacity),
                Err(_) => return,
            };
            if full {
                // Every slot is running; nothing in this snapshot can dispatch.
                // Stop without reading payloads or re-running workspace probes.
                return;
            }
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
                            return;
                        }
                    };
                    match mail.status {
                        MailStatus::Queued => {}
                        MailStatus::Replied | MailStatus::Nacked | MailStatus::Cancelled => {
                            let _ = self.queue.mark_done(&entry.id, now);
                            continue;
                        }
                        MailStatus::Delivered => {
                            log::warn!(
                                "[bot-dispatch] mail {} is delivered with uncertain completion; \
                                 refusing to redeliver",
                                mail.id
                            );
                            let _ = self.queue.mark_failed(&entry.id, now);
                            continue;
                        }
                    }
                    let target = mail.to_bot_slug.clone();
                    let ref_id = mail_ref_id(&mail);
                    (JobPayload::Mail(Box::new(mail)), target, ref_id)
                }
                DispatchKind::Group | DispatchKind::GroupRetry => {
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
                            source_message_id: message.id.clone(),
                            retry: matches!(entry.kind, DispatchKind::GroupRetry),
                        },
                        entry.target_bot_slug.clone(),
                        ref_id,
                    )
                }
            };
            let target_key = (target_bot.clone(), ref_id.clone());
            if deferred_targets.contains(&target_key) {
                // A previous entry for this same bot+task target was blocked
                // (or saw its claim fail) during this snapshot. Leave all
                // later entries for that key to the next scheduler pass even
                // if the running slot has since gone Idle, while independent
                // targets continue to be considered.
                continue;
            }
            let eligibility = match self.state.lock() {
                Ok(state) => {
                    queued_entry_eligibility(&state, &target_bot, &ref_id, capacity)
                }
                Err(_) => return,
            };
            match eligibility {
                QueuedEntryEligibility::Full => {
                    // Filled while this pass was reading; no later entry can
                    // dispatch either, so stop cleanly.
                    return;
                }
                QueuedEntryEligibility::BlockedTarget => {
                    // Preserve FIFO for this bot/task target while allowing
                    // independent targets behind the blocked head to run. Do
                    // this before workspace resolution so skipped entries never
                    // trigger repeated Git probes.
                    deferred_targets.insert(target_key);
                    continue;
                }
                QueuedEntryEligibility::Dispatchable => {}
            }
            let prepared = self.prepare_job(&payload, &target_bot).await;
            let action = {
                let mut state = match self.state.lock() {
                    Ok(state) => state,
                    Err(_) => return,
                };
                let previous_slots = state.slots.clone();
                let previous_next_id = state.next_id;
                let expected = prepared.as_ref().ok().map(|prepared| &prepared.workspace);
                let mut action = select_action(
                    &mut state,
                    &target_bot,
                    &ref_id,
                    &entry.mail_id,
                    expected,
                    self.config.max_slots,
                    now,
                );
                // Claim while the rolled-back state is still protected by the
                // state lock. Zero-row or error claims restore the exact prior
                // slots/next-id so no Running slot leaks and no evicted/stale
                // old session is dropped on the floor.
                if !matches!(&action, StartAction::Wait) {
                    match self.queue.claim(&entry.id, now) {
                        Ok(true) => {}
                        Ok(false) => {
                            state.slots = previous_slots;
                            state.next_id = previous_next_id;
                            log::warn!(
                                "[bot-dispatch] queue claim changed zero rows for {}; rolling back slot selection",
                                entry.id
                            );
                            action = StartAction::Wait;
                        }
                        Err(error) => {
                            state.slots = previous_slots;
                            state.next_id = previous_next_id;
                            log::warn!(
                                "[bot-dispatch] queue claim failed for {}: {error}; rolling back slot selection",
                                entry.id
                            );
                            action = StartAction::Wait;
                        }
                    }
                }
                action
            };
            match action {
                StartAction::Wait => {
                    // Record this target for the rest of this snapshot whether
                    // wait came from selection or a failed claim. The snapshot
                    // advances to other targets; the next pass handles this key.
                    deferred_targets.insert(target_key);
                    continue;
                }
                StartAction::Reuse { slot_id, session } => {
                    deferred_targets.insert(target_key);
                    let dispatch = Arc::clone(&self);
                    tokio::spawn(async move {
                        dispatch
                            .run_job(slot_id, entry, payload, Some(session), None, prepared)
                            .await;
                    });
                }
                StartAction::Start {
                    slot_id,
                    old_session,
                } => {
                    deferred_targets.insert(target_key);
                    let dispatch = Arc::clone(&self);
                    tokio::spawn(async move {
                        dispatch
                            .run_job(slot_id, entry, payload, None, old_session, prepared)
                            .await;
                    });
                }
            }
        }
    }

    async fn prepare_job(
        &self,
        payload: &JobPayload,
        target_bot: &str,
    ) -> Result<PreparedJob, String> {
        let app_data = self.app_data.clone();
        let slug = target_bot.to_owned();
        let bot = tokio::task::spawn_blocking(move || Self::bot_package(&app_data, &slug))
            .await
            .map_err(|error| format!("bot package task failed: {error}"))??;
        #[cfg(test)]
        {
            let latch = self
                .prepare_latch
                .lock()
                .ok()
                .and_then(|guard| {
                    guard
                        .as_ref()
                        .filter(|latch| latch.bot_slug == target_bot)
                        .map(|latch| (latch.started.clone(), Arc::clone(&latch.release)))
                });
            if let Some((started, release)) = latch {
                let _ = started.send(target_bot.to_string());
                release.notified().await;
            }
        }
        let explicit_worktree = match payload {
            JobPayload::Mail(mail) => mail.worktree_path.clone(),
            JobPayload::Group { .. } => None,
        };
        let mounted_projects = match payload {
            JobPayload::Mail(_) => Vec::new(),
            JobPayload::Group { group_id, .. } => {
                let group = self
                    .groups
                    .get(group_id)
                    .map_err(|error| error.detail())?
                    .ok_or_else(|| format!("no group {group_id}"))?;
                group.project_ids.clone()
            }
        };
        let registry = self.registry.clone();
        let resolve_bot = bot.clone();
        let workspace = tokio::task::spawn_blocking(move || {
            resolve_execution_workspace(
                registry.as_deref(),
                &resolve_bot,
                explicit_worktree.as_deref(),
                &mounted_projects,
            )
        })
        .await
        .map_err(|error| format!("workspace resolution task failed: {error}"))??;
        Ok(PreparedJob { bot, workspace })
    }

    async fn run_job(
        self: Arc<Self>,
        slot_id: u64,
        entry: DispatchQueueEntry,
        payload: JobPayload,
        reuse_session: Option<TaskSession>,
        old_session: Option<TaskSession>,
        prepared: Result<PreparedJob, String>,
    ) {
        let now = now_ms();
        if let Some(old) = old_session {
            self.driver.release(&old).await;
        }
        let target_bot = match &payload {
            JobPayload::Mail(mail) => mail.to_bot_slug.clone(),
            JobPayload::Group { .. } => entry.target_bot_slug.clone(),
        };
        let group_job = matches!(&payload, JobPayload::Group { .. });
        let PreparedJob { bot, workspace } = match prepared {
            Ok(prepared) => prepared,
            Err(reason) => {
                self.handle_job_failure(&payload, &target_bot, &reason, now);
                self.finalize_job(slot_id, &entry.id, None, false, group_job, now);
                self.kick_background();
                return;
            }
        };
        let mail_job = matches!(&payload, JobPayload::Mail(_));
        let mut turn = match self.build_turn(&payload, &entry, &target_bot, &workspace) {
            Ok(Some(turn)) => turn,
            Ok(None) => {
                // Nothing new since this member's cursor: finish quietly.
                self.finalize_job(slot_id, &entry.id, None, false, false, now);
                self.kick_background();
                return;
            }
            Err(reason) => {
                self.handle_job_failure(&payload, &target_bot, &reason, now);
                self.finalize_job(slot_id, &entry.id, None, false, group_job, now);
                self.kick_background();
                return;
            }
        };
        let account_availability = self.driver.account_availability().await;
        let mut route_override: Option<crate::routing::InitialRouteDecision> = None;
        let mut route_attempts = 0usize;
        let mut session = reuse_session;
        let mut session_not_found_retried = false;
        loop {
            route_attempts += 1;
            if route_attempts > 8 {
                let reason = "route switch attempts exhausted".to_string();
                if let Some(active) = session.take() {
                    self.driver.release(&active).await;
                }
                self.handle_job_failure(&payload, &target_bot, &reason, now);
                self.finalize_job(slot_id, &entry.id, None, false, group_job, now);
                self.kick_background();
                return;
            }
            // Reject an unusable cached slot session BEFORE deriving the route
            // target from it. A stale/unrelated cached session must never leak
            // its old route into the real target resolved below.
            let reuse_matches = match (&session, &turn.target_session_id) {
                (Some(active), Some(target)) => active.session_id.0.as_str() == target.as_str(),
                (Some(active), None) => match turn.session_ref.as_deref() {
                    Some(recorded) => active.session_id.0.as_str() == recorded,
                    None => !turn.fresh_session,
                },
                (None, _) => false,
            } && session
                .as_ref()
                .is_some_and(|active| workspace_matches_session(&workspace, active));
            if !reuse_matches {
                if let Some(old) = session.take() {
                    self.driver.release(&old).await;
                }
            }
            let explicit_target = turn
                .target_session_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_string);
            let target_session_id = explicit_target
                .or_else(|| session.as_ref().map(|active| active.session_id.0.clone()))
                .or_else(|| {
                    if turn.fresh_session {
                        return None;
                    }
                    turn.session_ref
                        .as_deref()
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .map(str::to_string)
                        .or_else(|| {
                            self.driver.existing_task_session_id(
                                &target_bot,
                                turn.kind,
                                &turn.ref_id,
                                &turn.cwd,
                                turn.project_id.as_deref(),
                            )
                        })
                });
            let decision = match self.dispatch_route_decision(
                &bot,
                target_session_id.as_deref(),
                route_override.take(),
                account_availability.as_ref(),
                now,
            ) {
                Ok(decision) => decision,
                Err(error) => {
                    let reason = error.to_string();
                    if let Some(active) = session.take() {
                        self.driver.release(&active).await;
                    }
                    self.handle_job_failure(&payload, &target_bot, &reason, now);
                    self.finalize_job(slot_id, &entry.id, None, false, group_job, now);
                    self.kick_background();
                    return;
                }
            };
            let mut attempt_bot = bot.clone();
            decision.apply_to_bot_package(&mut attempt_bot);
            if session.is_none() {
                let opened = match self
                    .driver
                    .open_task_session(&target_bot, &attempt_bot, &turn)
                    .await
                {
                    Ok(opened) => Ok(opened),
                    Err(reason)
                        if mail_job
                            && !session_not_found_retried
                            && is_session_not_found_reason(&reason) =>
                    {
                        log::warn!(
                            "[bot-dispatch] target session for {} is stale ({reason}); resolving the replacement target and retrying once",
                            entry.id
                        );
                        session_not_found_retried = true;
                        if let JobPayload::Mail(mail) = &payload {
                            turn = fresh_session_retry_turn(self.driver.as_ref(), &turn, mail);
                        }
                        // Re-resolve the final target session and its route on
                        // the next iteration; never reuse the stale decision.
                        continue;
                    }
                    Err(reason) => Err(reason),
                };
                match opened {
                    Ok(opened) => {
                        // Only a session explicitly reported as newly created
                        // adopts the resolved route binding. Reopening an
                        // existing target session keeps its persisted binding.
                        let binding = decision.to_session_binding();
                        if opened.created_new && !binding.agent_id.trim().is_empty() {
                            if let Err(error) =
                                crate::routing::SessionBindings::new(&self.app_data)
                                    .set(&opened.session_id.0, binding)
                            {
                                let reason = format!(
                                    "could not persist the routing binding for session {}: {error}",
                                    crate::logging::redact_session_id(&opened.session_id.0)
                                );
                                log::warn!("[bot-dispatch] {reason}");
                                self.driver.rollback_created_task_session(&opened).await;
                                self.handle_job_failure(&payload, &target_bot, &reason, now);
                                self.finalize_job(
                                    slot_id,
                                    &entry.id,
                                    None,
                                    false,
                                    group_job,
                                    now,
                                );
                                self.kick_background();
                                return;
                            }
                        }
                        session = Some(opened);
                    }
                    Err(reason) => {
                        self.handle_job_failure(&payload, &target_bot, &reason, now);
                        self.finalize_job(slot_id, &entry.id, None, false, group_job, now);
                        self.kick_background();
                        return;
                    }
                }
            }
            let active = session.clone().expect("session checked");
            if mail_job || group_job {
                self.publish_session_started(&target_bot, &active.session_id.0);
            }
            if let JobPayload::Mail(mail) = &payload {
                if entry.not_before_ms > 0 {
                    self.resume_quota_item(mail, &active.ref_id, now);
                }
            }
            let group_delegation = matches!(&payload, JobPayload::Group { .. })
                .then(|| Arc::new(GroupDelegation::new()));
            if let Ok(mut state) = self.state.lock() {
                if let Some(slot) = state.slots.iter_mut().find(|slot| slot.id == slot_id) {
                    slot.session = Some(active.clone());
                    slot.group_delegation = group_delegation.clone();
                }
            }
            if let JobPayload::Mail(mail) = &payload {
                // A stale-target retry re-resolves the target before delivery,
                // so a later route attempt can still be the first to mark a
                // queued mail delivered. Only an already-delivered row gets
                // its session pointer updated.
                let still_queued = matches!(
                    self.mail.get(&mail.id),
                    Ok(Some(current)) if current.status == MailStatus::Queued
                );
                let transition = if route_attempts == 1 || still_queued {
                    match self.mail.mark_delivered(&mail.id, &active.session_id.0, now) {
                        Ok(true) => Ok(()),
                        Ok(false) => Err(
                            "mail was no longer queued (zero-row conditional mark); refusing to deliver"
                                .to_string(),
                        ),
                        Err(error) => Err(format!(
                            "mail could not be marked delivered; refusing to deliver: {error}"
                        )),
                    }
                } else {
                    // A Switch retry continues the already-delivered mail on a new
                    // session: point the delivered record at the replacement.
                    match self.mail.get(&mail.id) {
                        Ok(Some(current)) if current.status == MailStatus::Cancelled => {
                            Err("mail was cancelled before the route switch delivered".to_string())
                        }
                        Ok(Some(_)) => {
                            if let Err(error) = self.mail.update_delivered_session(
                                &mail.id,
                                &active.session_id.0,
                                now_ms(),
                            ) {
                                log::warn!(
                                    "[bot-dispatch] could not point switched mail {} at its new session: {error}",
                                    mail.id
                                );
                            }
                            Ok(())
                        }
                        Ok(None) => {
                            Err("mail disappeared before the route switch delivered".to_string())
                        }
                        Err(error) => Err(format!(
                            "mail could not be re-read after route switch: {error}"
                        )),
                    }
                };
                if let Err(reason) = transition {
                    log::warn!("[bot-dispatch] mail {} {reason}", mail.id);
                    let terminal = matches!(
                        self.mail.get(&mail.id),
                        Ok(Some(current))
                            if matches!(
                                current.status,
                                MailStatus::Replied | MailStatus::Nacked | MailStatus::Cancelled
                            )
                    );
                    self.driver.release(&active).await;
                    self.finalize_job(slot_id, &entry.id, None, false, !terminal, now);
                    self.publish_slugs(&[&mail.from_bot_slug, &mail.to_bot_slug]);
                    self.kick_background();
                    return;
                }
            }
            let outcome = self.driver.deliver(&active, &attempt_bot, &turn).await;
            let cancelled_externally = match &payload {
                JobPayload::Mail(mail) => matches!(
                    self.mail.get(&mail.id),
                    Ok(Some(current)) if current.status == MailStatus::Cancelled
                ),
                JobPayload::Group { .. } => false,
            };
            if !cancelled_externally
                && mail_job
                && !session_not_found_retried
                && is_session_not_found_reason(failure_reason(&outcome))
            {
                let reason = failure_reason(&outcome).to_string();
                log::warn!(
                    "[bot-dispatch] delivering {} failed because its session is stale ({reason}); resolving the replacement target and retrying once",
                    entry.id
                );
                session_not_found_retried = true;
                self.driver.release(&active).await;
                if let Ok(mut state) = self.state.lock() {
                    if let Some(slot) = state.slots.iter_mut().find(|slot| slot.id == slot_id) {
                        slot.session = None;
                    }
                }
                session = None;
                if let JobPayload::Mail(mail) = &payload {
                    turn = fresh_session_retry_turn(self.driver.as_ref(), &turn, mail);
                }
                // Re-resolve the final target session, routing decision and
                // attempt bot on the next iteration; never reuse the stale
                // attempt bot or write the old decision onto the new target.
                continue;
            }
        // Close the delegation window even on failure; a reused session starts
        // with a fresh target set for its next prompt.
        let delegated_targets = group_delegation
            .map(|delegation| delegation.close())
            .unwrap_or_default();
        let completed = matches!(outcome, TurnOutcome::Completed { .. }) && !cancelled_externally;
        if !completed && !cancelled_externally {
            let reason = failure_reason(&outcome);
            if let JobPayload::Mail(mail) = &payload {
                // Item 222/238: an unattended task bound to a custom routing
                // pool consults the shared circuit breaker first. A slot gated
                // by `requireConfirm` parks the task as `needs_you`; an
                // ordinary `Switch` plan is executed by actually re-routing
                // the task onto the target slot with the real executed
                // account tracked from the attempt, never a guessed default.
                let pool_id = decision.pool_id.as_str();
                if pool_id != crate::routing::AUTO_POOL_ID
                    && crate::routing::classify_failure(reason, None)
                        == crate::routing::FailureClass::QuotaExhausted
                {
                    let current_key = decision.account_key.clone();
                    if let Ok(cooldowns) =
                        crate::routing::ProviderCooldownStore::open(&self.app_data)
                    {
                        let pools = crate::routing::ModelPools::new(&self.app_data);
                        match crate::routing::failure::record_and_plan_with_accounts(
                            &pools,
                            &cooldowns,
                            pool_id,
                            current_key.as_deref(),
                            crate::routing::FailureClass::QuotaExhausted,
                            now,
                            false,
                            account_availability.as_ref(),
                        ) {
                            Ok(crate::routing::FailurePlan::ConfirmSwitch { slot, .. }) => {
                                if let Some(relay) = self.relay.as_deref() {
                                    crate::web::watch::publish_provider_cooldown_changed(relay);
                                }
                                self.driver.release(&active).await;
                                self.escalate_route_confirm_needs_you(mail, reason, &slot, now);
                                self.free_slot(slot_id);
                                self.publish_slugs(&[&mail.from_bot_slug, &mail.to_bot_slug]);
                                self.kick_background();
                                return;
                            }
                            Ok(crate::routing::FailurePlan::Switch { slot, .. }) => {
                                if let Some(relay) = self.relay.as_deref() {
                                    crate::web::watch::publish_provider_cooldown_changed(relay);
                                }
                                log::info!(
                                    "[bot-dispatch] quota exhausted on the active account for mail {}; switching to slot {}",
                                    mail.id,
                                    slot.id
                                );
                                self.driver.release(&active).await;
                                if let Ok(mut state) = self.state.lock() {
                                    if let Some(slot_state) =
                                        state.slots.iter_mut().find(|item| item.id == slot_id)
                                    {
                                        slot_state.session = None;
                                    }
                                }
                                session = None;
                                turn.target_session_id = None;
                                turn.session_ref = None;
                                turn.fresh_session = true;
                                route_override = Some(
                                    crate::routing::InitialRouteDecision::from_slot(pool_id, &slot),
                                );
                                continue;
                            }
                            Ok(_) => {
                                if let Some(relay) = self.relay.as_deref() {
                                    crate::web::watch::publish_provider_cooldown_changed(relay);
                                }
                            }
                            Err(error) => log::warn!(
                                "[bot-dispatch] routing plan failed for mail {}: {error}",
                                mail.id
                            ),
                        }
                    }
                }
                if let Some(not_before) = quota_resume_at_ms(reason, now) {
                    self.driver.release(&active).await;
                    if self.schedule_quota_resume(&entry, mail, &active.ref_id, not_before, now) {
                        self.free_slot(slot_id);
                        self.publish_slugs(&[&mail.from_bot_slug, &mail.to_bot_slug]);
                        self.kick_background();
                        return;
                    }
                    session = None;
                }
            }
        }
        if !completed && !cancelled_externally && failure_reason(&outcome).contains(PERMISSION_REQUIRED_CODE) {
            if let JobPayload::Mail(mail) = &payload {
                self.escalate_permission_needs_you(mail, failure_reason(&outcome), now);
            }
        }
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
                JobPayload::Group {
                    group_id,
                    source_message_id,
                    ..
                },
                TurnOutcome::Completed { reply, .. },
            ) => {
                self.finish_group_turn(
                    group_id,
                    source_message_id,
                    &target_bot,
                    reply.clone(),
                    &delegated_targets,
                    now,
                );
            }
            (JobPayload::Group { group_id, source_message_id, .. }, _) => {
                let reason = failure_reason(&outcome).to_string();
                self.record_group_failure(
                    group_id,
                    source_message_id,
                    &target_bot,
                    &reason,
                    now,
                    Some(active.session_id.0.as_str()),
                );
            }
        }
        if !completed && !cancelled_externally {
            self.driver.release(&active).await;
            session = None;
        }
        self.finalize_job(
            slot_id,
            &entry.id,
            session,
            completed,
            !completed && group_job,
            now,
        );
        match &payload {
            JobPayload::Mail(mail) => self.publish_slugs(&[&mail.from_bot_slug, &mail.to_bot_slug]),
            JobPayload::Group { group_id, .. } => self.publish_group_changed(group_id),
        }
        self.kick_background();
        return;
        }
    }

    /// Resolve the routing decision consumed by one background dispatch
    /// attempt: an explicit switch target wins; an existing target session
    /// (cold replay, explicit session/home route, or in-memory reuse) keeps its
    /// own persisted binding; only a fresh/unbound session consults the Bot's
    /// current default routing.
    fn dispatch_route_decision(
        &self,
        bot: &SessionPackage,
        target_session_id: Option<&str>,
        route_override: Option<crate::routing::InitialRouteDecision>,
        accounts: Option<&crate::acp::account_availability::AccountAvailabilitySnapshot>,
        now: i64,
    ) -> Result<crate::routing::InitialRouteDecision, crate::routing::RoutingError> {
        if let Some(mut decision) = route_override {
            // A 429 switch target is built from a pool slot, which may still
            // carry a legacy `agent:<config>` alias. Canonicalize it against
            // the live account snapshot before it reaches launch/binding; never
            // return an unnormalized override directly.
            if let Some(snapshot) = accounts {
                decision.canonicalize_account_key(snapshot);
            }
            if decision
                .account_key
                .as_deref()
                .map(str::trim)
                .is_some_and(|key| key.starts_with("agent:"))
            {
                return Err(crate::routing::RoutingError::invalid_input(format!(
                    "route override account {} could not be canonicalized",
                    decision.account_key.as_deref().unwrap_or_default()
                )));
            }
            return Ok(decision);
        }
        if let Some(target_session_id) = target_session_id {
            if let Some(binding) = crate::routing::SessionBindings::new(&self.app_data)
                .get(target_session_id)?
            {
                let mut decision = crate::routing::InitialRouteDecision {
                    pool_id: binding.effective_pool_id().to_string(),
                    slot_id: None,
                    provider_id: binding
                        .account_id
                        .as_deref()
                        .and_then(|key| key.strip_prefix("provider:"))
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .map(str::to_string),
                    account_key: binding.account_id.clone(),
                    agent_id: (!binding.agent_id.trim().is_empty())
                        .then(|| binding.agent_id.trim().to_string()),
                    model_id: binding.model_id.clone(),
                    thinking_level: binding.thinking_level.clone(),
                };
                if let Some(snapshot) = accounts {
                    decision.canonicalize_account_key(snapshot);
                }
                return Ok(decision);
            }
        }
        let pools = crate::routing::ModelPools::new(&self.app_data);
        let cooldowns = crate::routing::ProviderCooldownStore::open(&self.app_data)?
            .snapshot()?;
        crate::routing::decide_initial_route(
            &bot.engine_binding,
            &pools,
            &cooldowns,
            now,
            accounts,
        )
    }

    /// Test seam for the exact route-resolution function consumed by every
    /// background dispatch attempt (including 429 `route_override` switches).
    #[cfg(test)]
    pub(crate) fn dispatch_route_decision_for_test(
        &self,
        bot: &crate::bots::SessionPackage,
        target_session_id: Option<&str>,
        route_override: Option<crate::routing::InitialRouteDecision>,
        accounts: Option<&crate::acp::account_availability::AccountAvailabilitySnapshot>,
        now: i64,
    ) -> Result<crate::routing::InitialRouteDecision, crate::routing::RoutingError> {
        self.dispatch_route_decision(bot, target_session_id, route_override, accounts, now)
    }

    fn session_workspace_matches(
        &self,
        bot_slug: &str,
        session_id: &str,
        workspace: &ResolvedWorkspace,
    ) -> bool {
        self.driver
            .session_workspace(bot_slug, session_id)
            .is_none_or(|(cwd, project_id)| {
                workspace.matches_metadata(&cwd, project_id.as_deref())
            })
    }

    fn build_turn(
        &self,
        payload: &JobPayload,
        entry: &DispatchQueueEntry,
        target_bot: &str,
        workspace: &ResolvedWorkspace,
    ) -> Result<Option<TurnRequest>, String> {
        match payload {
            JobPayload::Mail(mail) => {
                let mut target_session_id: Option<String> = None;
                let mut fresh_session = false;
                let mut create_home = false;
                let mut title: Option<String> = None;
                let kind = BotSessionKind::Task;
                let mut ref_id = task_ref(mail.item_id.as_deref(), &mail.thread_id);
                let notice = is_item_notice(mail);
                let receipt = matches!(
                    mail.msg_type,
                    MailMessageType::Reply | MailMessageType::Nack
                );
                // A reply/NACK receipt is never allowed to start a fresh
                // independent chat: it always routes to the origin session or
                // the waking bot's home chat.
                let mode = if receipt {
                    None
                } else {
                    mail.target_chat_mode.as_deref()
                };
                let explicit_session = match mode {
                    Some("new" | "home") | None => None,
                    Some("session") => Some(
                        mail.target_session_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|id| !id.is_empty())
                            .ok_or_else(|| {
                                "bot_send chat session route is missing target_session_id"
                                    .to_string()
                            })?,
                    ),
                    Some(other) => Some(
                        mail.target_session_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|id| !id.is_empty())
                            .unwrap_or(other),
                    ),
                };
                match mode {
                    Some("new") => {
                        // A queued item notice may find the item's dedicated
                        // session already created by an earlier wake: reuse it
                        // instead of opening a second chat for the same item.
                        let linked_item = notice
                            .then(|| {
                                mail.item_id.as_deref().and_then(|item_id| {
                                    self.driver.linked_session_id(
                                        &mail.to_bot_slug,
                                        &format!("item:{item_id}"),
                                    )
                                })
                            })
                            .flatten();
                        if let Some(id) = linked_item {
                            target_session_id = Some(id);
                        } else {
                            fresh_session = true;
                            title = Some(mail.subject.clone());
                        }
                    }
                    Some("session") => {
                        let id = explicit_session.expect("session route checked");
                        if !self
                            .driver
                            .session_belongs_to_bot(&mail.to_bot_slug, id)
                        {
                            return Err(format!(
                                "bot_send chat session {id} does not exist or does not belong to bot {}",
                                mail.to_bot_slug
                            ));
                        }
                        target_session_id = Some(id.to_string());
                    }
                    Some("home") => {
                        if let Some(home) = self.driver.home_chat_session_id(&mail.to_bot_slug) {
                            target_session_id = Some(home);
                        } else {
                            create_home = true;
                            fresh_session = true;
                            ref_id = "bot_home".to_string();
                        }
                    }
                    None if receipt => {
                        // Strict receipt route: the session where the thread
                        // was initiated (carried by the parent mail; legacy
                        // rows fall back to this row's origin), else the
                        // receiving bot's home chat. Never a fresh task chat.
                        let origin = mail
                            .reply_to_id
                            .as_deref()
                            .and_then(|id| self.mail.get(id).ok().flatten())
                            .and_then(|parent| parent.origin_session_id)
                            .or_else(|| mail.origin_session_id.clone())
                            .map(|id| id.trim().to_string())
                            .filter(|id| !id.is_empty());
                        let origin = origin.filter(|id| {
                            self.driver
                                .session_belongs_to_bot(&mail.to_bot_slug, id)
                        });
                        if let Some(id) = origin
                            .or_else(|| self.driver.home_chat_session_id(&mail.to_bot_slug))
                        {
                            target_session_id = Some(id);
                        } else {
                            // No recorded origin and no home chat yet: create
                            // the bot's main home chat (never a dedicated
                            // receipt/notification chat).
                            create_home = true;
                            fresh_session = true;
                            ref_id = "bot_home".to_string();
                        }
                    }
                    None => {
                        // Item follow-ups prefer the item's linked session; the
                        // default route also honours an existing thread session.
                        let linked = match mail.item_id.as_deref() {
                            Some(item_id) => self
                                .driver
                                .linked_session_id(&mail.to_bot_slug, &format!("item:{item_id}")),
                            None => self.driver.linked_session_id(
                                &mail.to_bot_slug,
                                &format!("thread:{}", mail.thread_id),
                            ),
                        }
                        .filter(|id| {
                            self.session_workspace_matches(&mail.to_bot_slug, id, workspace)
                        });
                        if let Some(id) = linked {
                            target_session_id = Some(id);
                        } else if let Some(home) =
                            self.driver.home_chat_session_id(&mail.to_bot_slug)
                        {
                            if self.session_workspace_matches(&mail.to_bot_slug, &home, workspace)
                            {
                                target_session_id = Some(home);
                            }
                            // A main chat bound to another project/worktree is
                            // not hijacked; the normal task-session key applies.
                        } else {
                            create_home = true;
                            fresh_session = true;
                            ref_id = "bot_home".to_string();
                        }
                    }
                    Some(other) => {
                        let id = explicit_session.unwrap_or(other);
                        if !self
                            .driver
                            .session_belongs_to_bot(&mail.to_bot_slug, id)
                        {
                            return Err(format!(
                                "bot_send chat session {id} does not exist or does not belong to bot {}",
                                mail.to_bot_slug
                            ));
                        }
                        target_session_id = Some(id.to_string());
                    }
                }
                let prompt = if notice {
                    item_notice_prompt(mail)
                } else if mail.msg_type == MailMessageType::Nack {
                    receipt_prompt(mail)
                } else {
                    mail_prompt(mail, &self.bot_display_name(&mail.from_bot_slug))
                };
                let origin_session_id = if receipt {
                    target_session_id.clone().or_else(|| {
                        mail.reply_to_id
                            .as_deref()
                            .and_then(|id| self.mail.get(id).ok().flatten())
                            .and_then(|parent| parent.origin_session_id)
                    })
                } else {
                    mail.origin_session_id.clone()
                }
                .map(|id| id.trim().to_string())
                .filter(|id| !id.is_empty());
                Ok(Some(TurnRequest {
                    job_id: mail.id.clone(),
                    bot_slug: mail.to_bot_slug.clone(),
                    ref_id,
                    kind,
                    worktree_path: workspace.worktree_path.clone(),
                    cwd: workspace.cwd.clone(),
                    project_id: workspace.project_id.clone(),
                    prompt,
                    session_ref: None,
                    fresh_session,
                    origin_session_id,
                    target_session_id,
                    title,
                    create_home,
                    allow_archived_target: notice,
                }))
            }
            JobPayload::Group {
                group_id,
                source_message_id,
                retry,
            } => {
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
                let prompt = if *retry {
                    let original = self
                        .groups
                        .message(source_message_id)
                        .map_err(|error| error.detail())?
                        .ok_or_else(|| format!("no group message {source_message_id}"))?;
                    if original.group_id != *group_id {
                        return Err(format!(
                            "group message {source_message_id} does not belong to group {group_id}"
                        ));
                    }
                    group_prompt::retry_prompt(&group, target_bot, &original, &self.app_data)
                } else {
                    let feed = self
                        .groups
                        .incremental_feed(group_id, target_bot)
                        .map_err(|error| error.detail())?;
                    if feed.is_empty() {
                        return Ok(None);
                    }
                    group_prompt::turn_prompt(&group, target_bot, &feed, &self.app_data)
                };
                let (session_ref, fresh_session) = if *retry {
                    let record = self
                        .queue
                        .group_retry(group_id, source_message_id, target_bot)
                        .map_err(|error| error.to_string())?
                        .ok_or_else(|| {
                            format!(
                                "retry record for group {group_id} message {source_message_id} \
                                 @{target_bot} is missing; refusing to reuse the most recent \
                                 group session"
                            )
                        })?;
                    if record.session_created {
                        let session_id = record
                            .session_id
                            .filter(|id| !id.trim().is_empty())
                            .ok_or_else(|| {
                                format!(
                                    "retry record for group {group_id} message \
                                     {source_message_id} @{target_bot} has no recorded session; \
                                     refusing to reuse the most recent group session"
                                )
                            })?;
                        (Some(session_id), false)
                    } else {
                        // The failed attempt explicitly recorded that no
                        // session was created, so retry starts fresh instead
                        // of borrowing any existing group session.
                        (None, true)
                    }
                } else {
                    (None, false)
                };
                Ok(Some(TurnRequest {
                    job_id: entry.mail_id.clone(),
                    bot_slug: target_bot.to_string(),
                    ref_id: format!("group:{group_id}"),
                    kind: BotSessionKind::Group,
                    worktree_path: workspace.worktree_path.clone(),
                    cwd: workspace.cwd.clone(),
                    project_id: workspace.project_id.clone(),
                    prompt,
                    session_ref,
                    fresh_session,
                    origin_session_id: None,
                    target_session_id: None,
                    title: None,
                    create_home: false,
                    allow_archived_target: false,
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
            JobPayload::Group {
                group_id,
                source_message_id,
                retry,
            } => {
                if *retry {
                    // A retry must keep using only its persisted exact session
                    // context. Never create a fake pre-session record here:
                    // a missing record keeps the delivery failed with an
                    // explicit note and is rejected on the next retry.
                    self.preserve_group_retry_failure(
                        group_id,
                        source_message_id,
                        target_bot,
                        reason,
                        now,
                    );
                } else {
                    self.record_group_failure(
                        group_id,
                        source_message_id,
                        target_bot,
                        reason,
                        now,
                        None,
                    );
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn record_group_failure(
        &self,
        group_id: &str,
        source_message_id: &str,
        bot_slug: &str,
        reason: &str,
        now: i64,
        session_ref: Option<&str>,
    ) {
        let session_created = session_ref.is_some();
        if let Err(error) = self.queue.upsert_group_retry(
            group_id,
            source_message_id,
            bot_slug,
            session_ref,
            reason,
            now,
        ) {
            log::warn!("[bot-dispatch] group retry record write failed: {error}");
        }
        self.append_group_failure_note(
            group_id,
            source_message_id,
            bot_slug,
            reason,
            now,
            Some(session_created),
        );
    }

    /// Keep an existing retry record's exact session reference when a retry
    /// fails before delivery (for example while the bot is paused or while the
    /// recorded session cannot be reopened). If no record exists, append the
    /// explicit failure note without creating a record that would later allow
    /// a fresh/nearest session fallback.
    fn preserve_group_retry_failure(
        &self,
        group_id: &str,
        source_message_id: &str,
        bot_slug: &str,
        reason: &str,
        now: i64,
    ) {
        match self
            .queue
            .group_retry(group_id, source_message_id, bot_slug)
        {
            Ok(Some(record)) => {
                if let Err(error) = self.queue.upsert_group_retry(
                    group_id,
                    source_message_id,
                    bot_slug,
                    record.session_id.as_deref(),
                    reason,
                    now,
                ) {
                    log::warn!("[bot-dispatch] group retry record update failed: {error}");
                }
                self.append_group_failure_note(
                    group_id,
                    source_message_id,
                    bot_slug,
                    reason,
                    now,
                    Some(record.session_created),
                );
                return;
            }
            Ok(None) => {
                log::warn!(
                    "[bot-dispatch] retry failed without an exact retry record for \
                     group {group_id} message {source_message_id} @{bot_slug}"
                );
            }
            Err(error) => {
                log::warn!("[bot-dispatch] group retry record read failed: {error}");
                self.append_group_failure_note(
                    group_id,
                    source_message_id,
                    bot_slug,
                    &format!("{reason} (retry record read failed: {error})"),
                    now,
                    None,
                );
                return;
            }
        }
        self.append_group_failure_note(
            group_id,
            source_message_id,
            bot_slug,
            reason,
            now,
            None,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn append_group_failure_note(
        &self,
        group_id: &str,
        source_message_id: &str,
        bot_slug: &str,
        reason: &str,
        now: i64,
        session_created: Option<bool>,
    ) {
        let suffix = if session_created == Some(false) {
            " (session not created)"
        } else {
            ""
        };
        let body = format!(
            "Bot @{bot_slug} could not reply to message {source_message_id}: {reason}{suffix}"
        );
        if matches!(self.groups.get(group_id), Ok(Some(_))) {
            if let Ok(message) = self.groups.append_message(
                group_id,
                GroupSenderKind::System,
                None,
                &body,
                &[bot_slug.to_string()],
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
        source_message_id: &str,
        bot_slug: &str,
        reply: Option<String>,
        delegated_targets: &HashSet<String>,
        now: i64,
    ) {
        if let Err(error) =
            self.queue
                .clear_group_retry(group_id, source_message_id, bot_slug)
        {
            log::warn!("[bot-dispatch] group retry record cleanup failed: {error}");
        }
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
                    let mention_count = mentions.len();
                    let wake_targets: Vec<String> = mentions
                        .into_iter()
                        .filter(|mention| !delegated_targets.contains(mention))
                        .collect();
                    if wake_targets.len() != mention_count {
                        log::info!(
                            "[bot-dispatch] skipped {} duplicate group mention wake(s)",
                            mention_count - wake_targets.len()
                        );
                    }
                    self.wake_group_mentions(&group, &message, &wake_targets, now);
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
        let max_hops = self.group_max_hops();
        let messages = self.groups.messages(&group.id, None).unwrap_or_default();
        let streak = consecutive_bot_messages(&messages);
        let actual_targets: Vec<String> = targets.into_iter().cloned().collect();
        if streak >= max_hops {
            self.escalate_group(group, &messages, message, streak, &actual_targets, now);
            return;
        }
        for target in &actual_targets {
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
        targets: &[String],
        now: i64,
    ) {
        let limit = self.group_max_hops();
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
                    "Group {} reached {streak} consecutive bot replies (limit {limit}). Continue the group or stop?",
                    truncate_chars(&group.name.split_whitespace().collect::<Vec<_>>().join(" "), 48)
                ),
                140,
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
        let actual_targets: Vec<&str> = targets.iter().map(String::as_str).collect();
        match items.create(
            &owner_bot,
            CreateItemRequest {
                parent_item_id: None,
                title: truncate_chars(&format!("Group {} needs you", group.name), 200),
                done_means: String::new(),
                description: truncate_chars(
                    &format!(
                        "Group chat reached {streak} bot hops (limit {limit}). Recent messages:\n{summary}"
                    ),
                    20_000,
                ),
                status: Some(ItemStatus::NeedsYou),
                waiting_note: Some(format!(
                    "Group chat reached {streak} bot hops (limit {limit}); owner decision needed"
                )),
                pending_ask: Some(ask),
                links: vec![json!({
                    "kind": "bot_group",
                    "escalation": "group_round_limit",
                    "group_id": group.id,
                    "name": group.name,
                    "source_message_id": last_message.id,
                    "targets": actual_targets,
                })],
                group_id: Some(group.id.clone()),
                worktree_path: None,
                worktree_branch: None,
                session_id: None,
                session_title: None,
                snoozed_until: None,
            },
            ItemAuthorKind::System,
            now,
        ) {
            Ok(item) => {
                let body = format!(
                    "Group reached {streak} bot hops (limit {limit}); escalated to owner as needs_you item {}.",
                    item.id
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

    fn bot_package(app_data: &std::path::Path, slug: &str) -> Result<SessionPackage, String> {
        let bots = Bots::new(app_data);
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
        mark_failed: bool,
        now: i64,
    ) {
        if let Ok(mut state) = self.state.lock() {
            if let Some(slot) = state.slots.iter_mut().find(|slot| slot.id == slot_id) {
                slot.current_mail = None;
                slot.group_delegation = None;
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
        if mark_failed {
            let _ = self.queue.mark_failed(queue_id, now);
        } else {
            let _ = self.queue.mark_done(queue_id, now);
        }
        #[cfg(test)]
        if let Ok(guard) = self.finalized_tx.lock() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.send(queue_id.to_string());
            }
        }
    }

    /// Queue and wake the item's bot on the owner's action. The notice prefers
    /// the item's linked task session, then the chat that created the item
    /// (when recorded), then — for an active item — the bot's main chat
    /// (`home_chat_session_id` / `"home"`). It never creates a fresh dedicated
    /// item chat; a closed item with no associated session is not woken.
    /// Returns `Ok(None)` when the notice was intentionally skipped.
    #[allow(clippy::too_many_arguments)]
    pub fn submit_item_notice(
        self: &Arc<Self>,
        slug: &str,
        item_id: &str,
        title: &str,
        action: &str,
        detail: Option<&str>,
        continue_work: bool,
        now: i64,
    ) -> Result<Option<MailSubmission>, MailError> {
        let ref_id = format!("item:{item_id}");
        let chat = match self.driver.linked_session_id(slug, &ref_id) {
            Some(session_id) => session_id,
            None => match self.item_source_session_id(slug, item_id) {
                Some(session_id) => session_id,
                None if continue_work => self
                    .driver
                    .home_chat_session_id(slug)
                    .unwrap_or_else(|| "home".to_string()),
                // Closed item with no existing item/source session: there is
                // nothing to tell to stop, and creating a fresh chat for it
                // would be noise.
                None => return Ok(None),
            },
        };
        let title = title.trim();
        let subject = truncate_chars(&format!("Item #{item_id}: {title}"), 200);
        let mut lines = vec![
            "[Orca:ITEMS] Owner action on item".to_string(),
            format!("item: #{item_id}"),
            format!("title: {}", truncate_chars(title, 300)),
            format!("action: {action}"),
        ];
        if let Some(detail) = detail.map(str::trim).filter(|value| !value.is_empty()) {
            lines.push(format!("detail: {}", truncate_chars(detail, 1500)));
        }
        if continue_work {
            lines.push(
                "instruction: Continue working on this item now and keep its status current."
                    .to_string(),
            );
        } else {
            lines.push(
                "instruction: This item is closed. Stop related in-flight work and do not continue this item."
                    .to_string(),
            );
        }
        let request = SendMailRequest {
            to_bot_slug: slug.to_string(),
            msg_type: MailMessageType::Status,
            subject,
            body: lines.join("\n"),
            item_id: Some(item_id.to_string()),
            thread_id: None,
            worktree_path: None,
            diff_only: false,
            chat: Some(chat),
            request_id: Some(format!(
                "{ITEM_NOTICE_REQUEST_PREFIX}{}",
                uuid::Uuid::new_v4()
            )),
        };
        self.submit_mail(slug, request, now).map(Some)
    }

    /// The live chat recorded as the item's creator (`bot_item.session_id`),
    /// when it still belongs to `slug` and is not archived.
    fn item_source_session_id(&self, slug: &str, item_id: &str) -> Option<String> {
        let items = crate::bots::items::BotItems::open(&self.app_data).ok()?;
        let detail = items.get(slug, item_id).ok()??;
        let session_id = detail.item.session_id?;
        self.driver
            .session_belongs_to_bot(slug, &session_id)
            .then_some(session_id)
    }

    /// Archive every dedicated task session linked to `item:<item_id>` for
    /// `slug` and release any live worker session. Main chats and ordinary
    /// chats are never archived. Called when an item is done/cancelled.
    pub async fn archive_item_sessions(
        &self,
        bot_slug: &str,
        item_id: &str,
        now: i64,
    ) -> Result<Vec<String>, MailError> {
        self.archive_item_sessions_keeping(bot_slug, item_id, now, None)
            .await
    }

    /// Same as [`Self::archive_item_sessions`], but keeps `keep_session_id`
    /// alive. When a bot calls `bot_item_done` / `bot_item_cancel` from its own
    /// active turn, that session is the live worker: archiving or releasing it
    /// would kill the tool call and turn before the bot can reply.
    pub async fn archive_item_sessions_keeping(
        &self,
        bot_slug: &str,
        item_id: &str,
        now: i64,
        keep_session_id: Option<&str>,
    ) -> Result<Vec<String>, MailError> {
        let keep_session_id = keep_session_id
            .map(str::trim)
            .filter(|session_id| !session_id.is_empty());
        let archived = self
            .driver
            .archive_item_sessions_excluding(bot_slug, item_id, keep_session_id, now)
            .await
            .map_err(MailError::Db)?;
        let ref_id = format!("item:{item_id}");
        let mut release = Vec::new();
        if let Ok(mut state) = self.state.lock() {
            let mut kept = Vec::new();
            for slot in state.slots.drain(..) {
                if slot.ref_id == ref_id {
                    let protected = keep_session_id.is_some_and(|keep| {
                        slot.status == SlotStatus::Running
                            && slot
                                .session
                                .as_ref()
                                .is_some_and(|session| session.session_id.0 == keep)
                    });
                    if protected {
                        kept.push(slot);
                        continue;
                    }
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

    /// The peer-mail origin of `session_id` while it is running a task
    /// dispatched by another bot. Owner chats and group turns return `None`.
    ///
    /// A matched active slot whose mail row cannot be read returns `Err`
    /// instead of degrading to `Ok(None)` (which would look like an owner
    /// chat and allow a dispatched child to escalate `needs_you`).
    pub fn active_peer_dispatch(
        &self,
        bot_slug: &str,
        session_id: &str,
    ) -> Result<Option<PeerDispatchContext>, String> {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return Ok(None);
        }
        let mail_id = {
            let state = self
                .state
                .lock()
                .map_err(|_| "读取派单状态失败（锁已损坏），请稍后重试".to_string())?;
            state
                .slots
                .iter()
                .find_map(|slot| {
                    if slot.status != SlotStatus::Running || slot.bot_slug != bot_slug {
                        return None;
                    }
                    let session = slot.session.as_ref()?;
                    if session.session_id.0 != session_id {
                        return None;
                    }
                    slot.current_mail.clone()
                })
        };
        let Some(mail_id) = mail_id else {
            return Ok(None);
        };
        let mail = self
            .mail
            .get(&mail_id)
            .map_err(|error| format!("读取派单邮件 `{mail_id}` 失败：{error}"))?
            .ok_or_else(|| format!("派单邮件 `{mail_id}` 不存在或已被删除"))?;
        // Only a task this bot received from a peer makes the current turn a
        // delegated child turn. A reply/status/NACK arriving in the original
        // dispatcher's own session belongs to the dispatching bot, so the
        // anti-escalation guard must never classify it as a subtask.
        if is_item_notice(&mail)
            || mail.from_bot_slug == bot_slug
            || !matches!(
                mail.msg_type,
                MailMessageType::Handoff | MailMessageType::Question
            )
        {
            return Ok(None);
        }
        let parent_item_id = match mail.item_id.as_deref() {
            Some(item_id) => {
                let items = BotItems::open(&self.app_data)
                    .map_err(|error| format!("读取父事项存储失败：{error}"))?;
                items
                    .find_item(item_id)
                    .map_err(|error| format!("读取父事项 `{item_id}` 失败：{error}"))?
                    .map(|item| item.number)
            }
            None => None,
        };
        Ok(Some(PeerDispatchContext {
            from_bot_slug: mail.from_bot_slug,
            mail_id: mail.id,
            parent_item_id,
        }))
    }

    /// Cancel one of the caller's own not-yet-started dispatched tasks, or
    /// interrupt one currently running. The host re-checks that the caller is
    /// the original `from_bot_slug`; no prompt can bypass that check.
    #[allow(clippy::too_many_arguments)]
    pub async fn control_dispatch(
        self: &Arc<Self>,
        caller_slug: &str,
        action: &str,
        mail_id: Option<&str>,
        item_id: Option<&str>,
        reason: Option<&str>,
        now: i64,
    ) -> Result<ControlDispatchOutcome, MailError> {
        let caller_slug = caller_slug.trim();
        if caller_slug.is_empty() {
            return Err(MailError::InvalidInput(
                "caller bot slug is required".to_string(),
            ));
        }
        let action = action.trim().to_ascii_lowercase();
        if !matches!(action.as_str(), "cancel" | "interrupt") {
            return Err(MailError::InvalidInput(
                "action must be \"cancel\" or \"interrupt\"".to_string(),
            ));
        }
        let explicit_mail_id = mail_id.map(str::trim).filter(|id| !id.is_empty());
        let explicit_item_id = item_id.map(str::trim).filter(|id| !id.is_empty());
        let mail = if let Some(mail_id) = explicit_mail_id {
            self.mail
                .get(mail_id)?
                .ok_or_else(|| MailError::NotFound(format!("no mail {mail_id}")))?
        } else if let Some(item_id) = explicit_item_id {
            let mails = self.mail.list_by_item(item_id)?;
            let active: Vec<&BotMail> = mails
                .iter()
                .filter(|mail| matches!(mail.status, MailStatus::Queued | MailStatus::Delivered))
                .collect();
            if active.is_empty() {
                return Err(MailError::NotFound(format!(
                    "no queued or running mail for item {item_id}"
                )));
            }
            if let Some(own) = active
                .iter()
                .filter(|mail| mail.from_bot_slug == caller_slug)
                .max_by_key(|mail| mail.updated_at)
            {
                (*own).clone()
            } else {
                (*active
                    .iter()
                    .max_by_key(|mail| mail.updated_at)
                    .expect("active checked"))
                .clone()
            }
        } else {
            return Err(MailError::InvalidInput(
                "bot_control_dispatch needs a mail_id or item_id".to_string(),
            ));
        };
        if mail.from_bot_slug != caller_slug {
            return Err(MailError::Forbidden(format!(
                "FORBIDDEN: only the dispatching bot ({}) can cancel or interrupt this task",
                mail.from_bot_slug
            )));
        }
        if matches!(
            mail.status,
            MailStatus::Replied | MailStatus::Nacked | MailStatus::Cancelled
        ) {
            return Err(MailError::InvalidInput(format!(
                "mail {} is already {}",
                mail.id,
                mail.status.as_str()
            )));
        }
        let reason_text = reason
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or("未说明原因")
            .to_string();
        let running = {
            let state = self
                .state
                .lock()
                .map_err(|_| MailError::Db("dispatch state lock poisoned".to_string()))?;
            state
                .slots
                .iter()
                .find(|slot| {
                    slot.status == SlotStatus::Running
                        && slot.current_mail.as_deref() == Some(mail.id.as_str())
                })
                .map(|slot| (slot.id, slot.session.clone()))
        };
        if let Some((slot_id, Some(session))) = running.clone() {
            let notice = format!("已被派活方 `{caller_slug}` 打断：{reason_text}");
            self.driver
                .interrupt_task(&session, &notice)
                .await
                .map_err(|error| {
                    MailError::Db(format!("failed to interrupt the running task: {error}"))
                })?;
            let _ = self.queue.finish_mail_rows(&mail.id, now);
            let updated = self
                .mail
                .mark_cancelled_with_reason(&mail.id, Some(&reason_text), now)?;
            if let Ok(mut state) = self.state.lock() {
                state.slots.retain(|slot| slot.id != slot_id);
            }
            self.record_control_item_cancellation(
                &mail,
                explicit_item_id,
                caller_slug,
                &reason_text,
                now,
            );
            self.publish_slugs(&[&updated.from_bot_slug, &updated.to_bot_slug]);
            self.kick_background();
            return Ok(ControlDispatchOutcome {
                mail_id: updated.id,
                action,
                status: updated.status,
                interrupted: true,
                queue_removed: false,
                target_session_id: Some(session.session_id.0),
                reason: reason_text,
            });
        }
        let removed = self.queue.cancel_pending_mail(&mail.id)? > 0;
        let _ = self.queue.finish_mail_rows(&mail.id, now);
        let updated = self
            .mail
            .mark_cancelled_with_reason(&mail.id, Some(&reason_text), now)?;
        if let Some((slot_id, None)) = running {
            if let Ok(mut state) = self.state.lock() {
                state.slots.retain(|slot| slot.id != slot_id);
            }
        }
        self.record_control_item_cancellation(
            &mail,
            explicit_item_id,
            caller_slug,
            &reason_text,
            now,
        );
        self.publish_slugs(&[&updated.from_bot_slug, &updated.to_bot_slug]);
        self.kick_background();
        Ok(ControlDispatchOutcome {
            mail_id: updated.id,
            action,
            status: updated.status,
            interrupted: false,
            queue_removed: removed,
            target_session_id: updated.session_id.clone(),
            reason: reason_text,
        })
    }

    fn free_slot(&self, slot_id: u64) {
        if let Ok(mut state) = self.state.lock() {
            state.slots.retain(|slot| slot.id != slot_id);
        }
    }

    fn schedule_quota_resume(
        &self,
        entry: &DispatchQueueEntry,
        mail: &BotMail,
        ref_id: &str,
        not_before_ms: i64,
        now: i64,
    ) -> bool {
        // Move the linked Item to waiting first so any observer that sees the
        // durable delayed queue row also sees the Item already waiting.
        let item_marked = self.mark_item_waiting_for_quota(mail, ref_id, not_before_ms, now);
        match self
            .queue
            .reschedule_mail_for_retry(&entry.id, &mail.id, not_before_ms, now)
        {
            Ok(true) => {
                log::info!(
                    "[bot-dispatch] mail {} quota exhausted; scheduled auto-resume at {}",
                    mail.id,
                    not_before_ms
                );
                true
            }
            Ok(false) => {
                if item_marked {
                    self.resume_quota_item(mail, ref_id, now);
                }
                log::warn!(
                    "[bot-dispatch] mail {} quota recovery could not requeue row {}",
                    mail.id,
                    entry.id
                );
                false
            }
            Err(error) => {
                if item_marked {
                    self.resume_quota_item(mail, ref_id, now);
                }
                log::warn!(
                    "[bot-dispatch] mail {} quota recovery write failed: {error}",
                    mail.id
                );
                false
            }
        }
    }

    fn mark_item_waiting_for_quota(
        &self,
        mail: &BotMail,
        ref_id: &str,
        not_before_ms: i64,
        now: i64,
    ) -> bool {
        let Some(item_id) = linked_item_id(mail, ref_id) else {
            return false;
        };
        let Ok(items) = BotItems::open(&self.app_data) else {
            log::warn!("[bot-dispatch] cannot open bot items for quota item {item_id}");
            return false;
        };
        let item = match items.find_item(&item_id) {
            Ok(Some(item)) if !item.status.is_closed() => item,
            Ok(_) => return false,
            Err(error) => {
                log::warn!("[bot-dispatch] cannot read item {item_id} for quota wait: {error}");
                return false;
            }
        };
        if item.status != ItemStatus::InProgress {
            return false;
        }
        let hhmm = chrono::Local
            .timestamp_millis_opt(not_before_ms)
            .single()
            .map(|at| at.format("%H:%M").to_string())
            .or_else(|| {
                chrono::DateTime::<chrono::Utc>::from_timestamp_millis(not_before_ms)
                    .map(|at| at.format("%H:%M").to_string())
            })
            .unwrap_or_else(|| "--:--".to_string());
        let note = format!("等待额度于 {hhmm} 恢复后自动重启");
        match items.set_status(
            &item.bot_slug,
            &item.id,
            SetStatusRequest {
                status: ItemStatus::Waiting,
                waiting_note: Some(note),
                pending_ask: None,
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: None,
                comment: None,
                snoozed_until: None,
            },
            ItemAuthorKind::System,
            now,
        ) {
            Ok(detail) => {
                self.publish_slugs(&[detail.item.bot_slug.as_str()]);
                true
            }
            Err(error) => {
                log::warn!(
                    "[bot-dispatch] could not move item {item_id} to waiting for quota reset: {error}"
                );
                false
            }
        }
    }

    fn resume_quota_item(&self, mail: &BotMail, ref_id: &str, now: i64) {
        let Some(item_id) = linked_item_id(mail, ref_id) else {
            return;
        };
        let Ok(items) = BotItems::open(&self.app_data) else {
            return;
        };
        let item = match items.find_item(&item_id) {
            Ok(Some(item)) if item.status == ItemStatus::Waiting => item,
            _ => return,
        };
        match items.set_status(
            &item.bot_slug,
            &item.id,
            SetStatusRequest {
                status: ItemStatus::InProgress,
                waiting_note: None,
                pending_ask: None,
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: None,
                comment: None,
                snoozed_until: None,
            },
            ItemAuthorKind::System,
            now,
        ) {
            Ok(detail) => {
                log::info!(
                    "[bot-dispatch] quota reset reached; resumed item {} to in_progress",
                    detail.item.id
                );
                self.publish_slugs(&[detail.item.bot_slug.as_str()]);
            }
            Err(error) => log::warn!(
                "[bot-dispatch] could not resume item {item_id} to in_progress: {error}"
            ),
        }
    }

    fn record_control_item_cancellation(
        &self,
        mail: &BotMail,
        explicit_item_id: Option<&str>,
        caller_slug: &str,
        reason: &str,
        now: i64,
    ) {
        let Some(item_id) = mail
            .item_id
            .clone()
            .filter(|id| !id.trim().is_empty())
            .or_else(|| explicit_item_id.map(str::to_string))
        else {
            return;
        };
        let Ok(items) = BotItems::open(&self.app_data) else {
            return;
        };
        let item = match items.find_item(&item_id) {
            Ok(Some(item)) if !item.status.is_closed() => item,
            _ => return,
        };
        let other_active = self
            .mail
            .list_by_item(&item_id)
            .map(|mails| {
                mails.iter().any(|other| {
                    other.id != mail.id
                        && matches!(other.status, MailStatus::Queued | MailStatus::Delivered)
                })
            })
            .unwrap_or(false);
        if other_active {
            return;
        }
        let body = format!(
            "派活方 `{}` 已{}任务：{reason}",
            caller_slug,
            if mail.status == MailStatus::Delivered {
                "打断"
            } else {
                "取消"
            }
        );
        if let Ok(detail) = items.comment(
            &item.bot_slug,
            &item.id,
            &body,
            ItemAuthorKind::System,
            now,
        ) {
            self.publish_slugs(&[detail.item.bot_slug.as_str()]);
        }
    }

    /// Drain the scheduler until the queue is empty and every active job has
    /// completed. Primarily useful for deterministic tests; production code
    /// uses background kicks from `submit_mail` and completion.
    pub async fn drain(self: &Arc<Self>) {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            Arc::clone(self).run_scheduler().await;
            let now = now_ms();
            let running = {
                let state = self.state.lock().expect("dispatch state lock");
                state
                    .slots
                    .iter()
                    .any(|slot| slot.status == SlotStatus::Running)
            };
            if !running {
                let pending = self.queue.pending_count().unwrap_or(0);
                let future_only = self
                    .queue
                    .queued()
                    .map(|queued| {
                        !queued.is_empty()
                            && queued.iter().all(|entry| entry.not_before_ms > now)
                    })
                    .unwrap_or(false);
                if pending == 0 || future_only {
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

/// The item this dispatch mail is linked to: its explicit `item_id`, else an
/// item reference carried by the task session (`item:<id>`).
fn linked_item_id(mail: &BotMail, ref_id: &str) -> Option<String> {
    mail.item_id
        .clone()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .or_else(|| {
            ref_id
                .strip_prefix("item:")
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_string)
        })
}

/// When a failed turn is a provider quota/usage limit, the epoch-ms timestamp
/// at which the background task should be attempted again. Uses the existing
/// provider-error quota classification and `SHORTEST_WINDOW` fallback; a
/// `resets_at` / `resetsAt` embedded in the error wins when parseable.
fn quota_resume_at_ms(reason: &str, now_ms: i64) -> Option<i64> {
    let quota = matches!(
        crate::acp::provider_errors::split_provider_tag(reason),
        Some((crate::acp::provider_errors::ProviderErrorKind::QuotaExceeded, _))
    ) || reason_is_quota_wording(&reason.to_ascii_lowercase());
    if !quota {
        return None;
    }
    let default_at = now_ms + crate::acp::antigravity_limit::SHORTEST_WINDOW.as_millis() as i64;
    let parsed = parse_reset_at_ms(reason, now_ms);
    Some(parsed.filter(|at| *at > now_ms).unwrap_or(default_at))
}

fn reason_is_quota_wording(lower: &str) -> bool {
    [
        "acp_provider_quota_exceeded",
        "usage limit",
        "quota_exhausted",
        "quota exhausted",
        "rate_limited",
        "rate limited",
        "rate_limit",
        "rate limit",
        "rate-limit",
        "too many requests",
        "insufficient credit",
        "insufficient balance",
        "credit balance",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn parse_reset_at_ms(text: &str, now_ms: i64) -> Option<i64> {
    let lower = text.to_ascii_lowercase();
    for key in [
        "resets_at",
        "resetsat",
        "reset_at",
        "resetat",
        "resets at ",
        "reset at ",
    ] {
        let mut from = 0;
        while let Some(found) = lower[from..].find(key) {
            let after = from + found + key.len();
            let rest = text[after..].trim_start();
            let rest = rest
                .strip_prefix(':')
                .or_else(|| rest.strip_prefix('='))
                .unwrap_or(rest)
                .trim_start();
            if let Some(value) = parse_reset_value(rest) {
                return Some(value);
            }
            from = after;
        }
    }
    parse_relative_reset(&lower, text).map(|delay| now_ms + delay)
}

fn parse_reset_value(rest: &str) -> Option<i64> {
    if rest.is_empty() {
        return None;
    }
    let first = rest.chars().next()?;
    let token: String = if matches!(first, '"' | '\'' | '`') {
        rest[first.len_utf8()..]
            .chars()
            .take_while(|ch| *ch != first)
            .collect()
    } else {
        rest.chars()
            .take_while(|ch| !matches!(ch, ',' | '}' | ']' | ';' | '\n' | '\r' | ' '))
            .collect()
    };
    let token = token.trim().trim_matches('"').trim_matches('\'');
    if token.is_empty() {
        return None;
    }
    if let Ok(number) = token.parse::<i64>() {
        return Some(if number > 10_000_000_000 {
            number
        } else {
            number.saturating_mul(1000)
        });
    }
    if let Ok(at) = chrono::DateTime::parse_from_rfc3339(token) {
        return Some(at.timestamp_millis());
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"] {
        if let Ok(at) = chrono::NaiveDateTime::parse_from_str(token, format) {
            return Some(at.and_utc().timestamp_millis());
        }
    }
    None
}

fn parse_relative_reset(lower: &str, original: &str) -> Option<i64> {
    let patterns = [
        "resets in ",
        "reset in ",
        "try again in ",
        "retry in ",
        "available in ",
        "wait ",
    ];
    for pattern in patterns {
        let Some(index) = lower.find(pattern) else {
            continue;
        };
        let after = index + pattern.len();
        let rest = original[after..].trim_start();
        let mut words = rest.split_whitespace();
        let Some(count) = words
            .next()
            .and_then(|token| token.trim_matches(',').parse::<i64>().ok())
        else {
            continue;
        };
        let Some(unit) = words.next() else {
            continue;
        };
        let unit = unit.to_ascii_lowercase();
        let unit = unit.trim_matches(|ch: char| !ch.is_alphabetic());
        let multiplier = match unit.trim_end_matches('s') {
            "second" | "sec" => 1_000,
            "minute" | "min" => 60_000,
            "hour" | "hr" => 3_600_000,
            "day" => 86_400_000,
            _ => continue,
        };
        return Some(count * multiplier);
    }
    None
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

/// Stable request-id prefix marking host-authored item-action wake notices.
pub const ITEM_NOTICE_REQUEST_PREFIX: &str = "__item_notice__:";

fn is_item_notice(mail: &BotMail) -> bool {
    mail.request_id
        .as_deref()
        .is_some_and(|id| id.starts_with(ITEM_NOTICE_REQUEST_PREFIX))
}

/// Prompt for an Auto-NACK receipt. It is a one-way terminal notice: unlike
/// ordinary peer mail it carries no `bot_reply` instruction, so the waking bot
/// reports/handles the failure in its own chat instead of bouncing another
/// reply/NACK into the thread.
fn receipt_prompt(mail: &BotMail) -> String {
    let mut prompt = format!(
        "Peer mail receipt received. Type: {}. From bot: {}. To bot: {}. Thread: {}. Subject: {}.\n\n{}",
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
    prompt.push_str(
        "\n\n这是系统自动生成的一次性 NACK 终结回执，不是新的协作请求。处理它时必须：\n\
         - 不要调用 `bot_reply` 回复这封 NACK，也不要调用 `bot_send` 再发回执或追问；\n\
         - 直接在当前聊天里向主人说明失败原因、影响与下一步建议，或根据情况调整后续安排。",
    );
    prompt
}

fn mail_prompt(mail: &BotMail, from_display_name: &str) -> String {
    let from_name = from_display_name.trim();
    let from_name = if from_name.is_empty() {
        mail.from_bot_slug.as_str()
    } else {
        from_name
    };
    let mut prompt = format!(
        "Peer mail received. Type: {}. From bot: {} (@{}). To bot: {}. Thread: {}. Subject: {}.\n\n{}",
        mail.msg_type.as_str(),
        from_name,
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
    match mail.msg_type {
        MailMessageType::Handoff | MailMessageType::Question => {
            prompt.push_str(&format!(
                "\n\n协作约束：本任务由 @{from_name} 通过 bot_send 派发给你，你作为子任务执行方由派单方统一对接主人。不要使用 bot_item_add / bot_item_set 将事项设为 needs_you 或附带 pendingAsk 向主人提问；待确认问题、进度和最终结果请通过 bot_reply 回传给 @{from_name}（mail_id `{}`），由其统一决策或汇总到父事项向主人确认。",
                mail.id
            ));
        }
        MailMessageType::Reply | MailMessageType::Status => {
            prompt.push_str(
                "\n\n这是对端 Bot 回传给你的回复或进度更新，你是原派单方：可以正常汇总结果、更新事项，必要时用 bot_item_set 将事项设为 needs_you 或附带 pendingAsk 向主人确认。",
            );
        }
        MailMessageType::Nack => {}
    }
    prompt
}

fn item_notice_prompt(mail: &BotMail) -> String {
    let item_id = mail
        .item_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or("unknown");
    format!(
        "[Orca:ITEMS] Host system notification, not peer mail.\nItem: #{item_id}\nSubject: {}\n\n{}\n\nUse the `bot_item_*` tools to keep the item's status accurate; do not write task progress into MEMORY.md.",
        mail.subject, mail.body
    )
}

enum QueuedEntryEligibility {
    Dispatchable,
    BlockedTarget,
    Full,
}

fn slots_are_full(state: &DispatchState, capacity: usize) -> bool {
    state.slots.len() >= capacity
        && !state.slots.iter().any(|slot| slot.status == SlotStatus::Idle)
}

fn queued_entry_eligibility(
    state: &DispatchState,
    bot_slug: &str,
    ref_id: &str,
    max_slots: usize,
) -> QueuedEntryEligibility {
    let capacity = max_slots.max(1);
    if slots_are_full(state, capacity) {
        return QueuedEntryEligibility::Full;
    }
    if state.slots.iter().any(|slot| {
        slot.bot_slug == bot_slug
            && slot.ref_id == ref_id
            && slot.status == SlotStatus::Running
    }) {
        return QueuedEntryEligibility::BlockedTarget;
    }
    QueuedEntryEligibility::Dispatchable
}

fn select_action(
    state: &mut DispatchState,
    bot_slug: &str,
    ref_id: &str,
    mail_id: &str,
    expected_workspace: Option<&ResolvedWorkspace>,
    max_slots: usize,
    now: i64,
) -> StartAction {
    let mut stale_session: Option<TaskSession> = None;
    if let Some(index) = state
        .slots
        .iter()
        .position(|slot| slot.bot_slug == bot_slug && slot.ref_id == ref_id)
    {
        let slot = &mut state.slots[index];
        if slot.status == SlotStatus::Running {
            return StartAction::Wait;
        }
        let reusable = expected_workspace.is_some_and(|workspace| {
            slot.session
                .as_ref()
                .is_some_and(|session| workspace_matches_session(workspace, session))
        });
        if reusable {
            let slot_id = slot.id;
            let session = slot.session.clone().expect("reusable slot has a session");
            slot.status = SlotStatus::Running;
            slot.current_mail = Some(mail_id.to_string());
            slot.last_used_ms = now;
            return StartAction::Reuse { slot_id, session };
        }
        // Same task reference but a different (or unresolved) execution
        // directory: never reuse the old slot/session. Drop the slot and
        // release its session via `old_session` before opening a fresh one.
        let stale = state.slots.remove(index);
        stale_session = stale.session;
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
            group_delegation: None,
            last_used_ms: now,
        });
        return StartAction::Start {
            slot_id: id,
            old_session: stale_session,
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
    let old_session = state.slots[index].session.take().or(stale_session);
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

/// Collapse an ask into a single line that fits `max` characters and always
/// ends with a question mark. Truncation is character-based so multibyte
/// UTF-8 text never splits inside a code point.
fn truncate_question(text: &str, max: usize) -> String {
    let max = max.max(1);
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let body = normalized.trim_end_matches(['?', '？']);
    if body.chars().count() < max {
        format!("{body}?")
    } else {
        let cut = truncate_chars(body, max - 1);
        format!("{}?", cut.trim_end())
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

pub(crate) fn persisted_group_max_hops(store: &crate::web::store::WebStore) -> Option<u32> {
    let value = match store.peek("shared/lww/settings/app") {
        Ok(Some(value)) => value,
        Ok(None) => return None,
        Err(error) => {
            log::warn!("[bot-dispatch] saved app settings unreadable: {error}");
            return None;
        }
    };
    let data = value.get("data").unwrap_or(&value);
    let raw = data.get("groupMaxHops")?;
    let limit = raw
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0);
    if limit.is_none() {
        log::warn!("[bot-dispatch] ignoring invalid saved groupMaxHops value: {raw}");
    }
    limit
}

static INSTALLED: OnceLock<Arc<BotDispatch>> = OnceLock::new();

pub fn install(dispatch: Arc<BotDispatch>) -> Arc<BotDispatch> {
    let _ = INSTALLED.set(dispatch);
    installed().unwrap_or_else(|| panic!("bot dispatch was installed above"))
}

pub fn installed() -> Option<Arc<BotDispatch>> {
    INSTALLED.get().cloned()
}

/// Notify the installed dispatcher that a group escalation answer committed.
/// The group message and any queued wakes were written in the item store's
/// transaction; this only publishes the change and kicks the scheduler. A
/// restart recovers the queued rows even if the process exits before the kick.
pub fn notify_group_escalation_answered(group_id: &str, _now: i64) {
    let Some(dispatch) = installed() else {
        return;
    };
    dispatch.publish_group_changed(group_id);
    dispatch.kick_background();
}

/// Notify the installed dispatcher that the owner acted on an item. The wake
/// notice prefers the item's linked session, then the chat that created it,
/// then the bot's main chat (creating one when absent) for active items; a
/// closed item with no associated session is skipped. Best-effort: a host
/// without a dispatcher or with a dispatcher for another data dir is a no-op.
#[allow(clippy::too_many_arguments)]
pub fn notify_item_action(
    bots_root: &std::path::Path,
    slug: &str,
    item_id: &str,
    title: &str,
    action: &str,
    detail: Option<&str>,
    continue_work: bool,
    now: i64,
) {
    let Some(dispatch) = installed() else {
        return;
    };
    if dispatch.app_data.join(crate::bots::BOTS_DIR) != bots_root {
        return;
    }
    match dispatch.submit_item_notice(
        slug,
        item_id,
        title,
        action,
        detail,
        continue_work,
        now,
    ) {
        Ok(Some(_)) | Ok(None) => {}
        Err(error) => {
            log::warn!("[bot-dispatch] item {item_id} {action} wake notice failed: {error}");
        }
    }
}

/// Notify the installed dispatcher that an item closed; archives its task
/// sessions and releases their worker sessions in the background. When the bot
/// closed the item itself from `closing_session_id`, that active turn is kept
/// alive so the tool result returns and the bot can finish its reply.
pub fn notify_item_closed_from(
    slug: &str,
    item_id: &str,
    now: i64,
    closing_session_id: Option<String>,
) {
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
            .archive_item_sessions_keeping(
                &slug,
                &item_id,
                now,
                closing_session_id.as_deref(),
            )
            .await
        {
            log::warn!("[bot-dispatch] archive item {item_id} sessions failed: {error}");
        }
    });
}

/// Notify the installed dispatcher that an item closed externally; archives its
/// task sessions and releases their worker sessions in the background.
pub fn notify_item_closed(slug: &str, item_id: &str, now: i64) {
    notify_item_closed_from(slug, item_id, now, None);
}
