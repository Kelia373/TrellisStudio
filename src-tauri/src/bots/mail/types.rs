//! Wire and storage types for peer-to-peer bot mail.

use std::fmt;

use serde::{Deserialize, Serialize};

/// Hard upper bound on a mail or reply body, in Unicode scalar values.
pub const MAX_MAIL_BODY_CHARS: usize = 2000;
/// Default hop ceiling for a thread before the host escalates to the owner.
pub const DEFAULT_MAX_HOPS: u32 = 6;

/// The kind of peer message. `handoff`, `question` and `status` are authored
/// by a bot; `reply` and `nack` are host/bookkeeping replies.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum MailMessageType {
    #[default]
    Handoff,
    Question,
    Status,
    Reply,
    Nack,
}

impl MailMessageType {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Handoff => "handoff",
            Self::Question => "question",
            Self::Status => "status",
            Self::Reply => "reply",
            Self::Nack => "nack",
        }
    }

    pub fn parse(value: &str) -> Result<Self, MailError> {
        match value {
            "handoff" => Ok(Self::Handoff),
            "question" => Ok(Self::Question),
            "status" => Ok(Self::Status),
            "reply" => Ok(Self::Reply),
            "nack" => Ok(Self::Nack),
            other => Err(MailError::InvalidInput(format!(
                "unknown mail message type {other:?}"
            ))),
        }
    }

    /// Message types a bot may send on its own initiative.
    #[must_use]
    pub fn is_bot_initiated(self) -> bool {
        matches!(self, Self::Handoff | Self::Question | Self::Status)
    }
}

/// Lifecycle state of one mail row.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum MailStatus {
    #[default]
    Queued,
    Delivered,
    Replied,
    Nacked,
    Cancelled,
}

impl MailStatus {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Delivered => "delivered",
            Self::Replied => "replied",
            Self::Nacked => "nacked",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Result<Self, MailError> {
        match value {
            "queued" => Ok(Self::Queued),
            "delivered" => Ok(Self::Delivered),
            "replied" => Ok(Self::Replied),
            "nacked" => Ok(Self::Nacked),
            "cancelled" => Ok(Self::Cancelled),
            other => Err(MailError::InvalidInput(format!(
                "unknown mail status {other:?}"
            ))),
        }
    }
}

/// One durable peer mail message.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotMail {
    pub id: String,
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub from_bot_slug: String,
    pub to_bot_slug: String,
    pub msg_type: MailMessageType,
    pub subject: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_id: Option<String>,
    pub hop_count: u32,
    pub status: MailStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Session that initiated this thread (the original sender's calling
    /// session, or its home chat). Replies/NACKs are delivered back there
    /// when that session still exists and belongs to the waking bot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_session_id: Option<String>,
    /// Requested chat routing mode (`home`, `new`, or `session`), persisted so
    /// dispatch can route the mail after restart. Absent keeps the legacy
    /// default routing (main chat).
    #[serde(
        default,
        alias = "targetChatMode",
        skip_serializing_if = "Option::is_none"
    )]
    pub target_chat_mode: Option<String>,
    /// Explicit target session id when `target_chat_mode == "session"`.
    #[serde(
        default,
        alias = "targetSessionId",
        skip_serializing_if = "Option::is_none"
    )]
    pub target_session_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub diff_only: bool,
    /// Optional stable id supplied by the caller. Same sender + same id is one
    /// idempotent submission; omitted/blank keeps the legacy always-new path.
    #[serde(
        default,
        alias = "requestId",
        alias = "idempotency_key",
        alias = "idempotencyKey",
        skip_serializing_if = "Option::is_none"
    )]
    pub request_id: Option<String>,
    /// Why the dispatching bot cancelled or interrupted this mail.
    #[serde(
        default,
        alias = "cancelReason",
        skip_serializing_if = "Option::is_none"
    )]
    pub cancel_reason: Option<String>,
}

/// The input shape for a bot-authored peer mail.
#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub struct SendMailRequest {
    #[serde(alias = "toBotSlug")]
    pub to_bot_slug: String,
    #[serde(alias = "msgType")]
    pub msg_type: MailMessageType,
    #[serde(default)]
    pub subject: String,
    pub body: String,
    #[serde(default, alias = "itemId")]
    pub item_id: Option<String>,
    #[serde(default, alias = "threadId")]
    pub thread_id: Option<String>,
    #[serde(default, alias = "worktreePath")]
    pub worktree_path: Option<String>,
    #[serde(default, alias = "diffOnly")]
    pub diff_only: bool,
    /// Optional target chat route: `"home"`, `"new"`, or an existing session
    /// id belonging to the target bot that should receive the mail.
    #[serde(default)]
    pub chat: Option<String>,
    /// Optional stable id supplied by the caller. Same sender + same id is one
    /// idempotent submission; omitted/blank keeps the legacy always-new path.
    #[serde(
        default,
        alias = "requestId",
        alias = "idempotency_key",
        alias = "idempotencyKey",
        skip_serializing_if = "Option::is_none"
    )]
    pub request_id: Option<String>,
}

/// A list view of a full thread.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotMailThread {
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub messages: Vec<BotMail>,
}

/// Optional filters for `GET /bots/{slug}/mail`.
#[derive(Debug, Clone, Default)]
pub struct MailFilter {
    pub thread_id: Option<String>,
    pub item_id: Option<String>,
    pub status: Option<MailStatus>,
    pub limit: Option<usize>,
}

/// Something wrong with a mail request or database operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MailError {
    NotFound(String),
    InvalidInput(String),
    Forbidden(String),
    Io(String),
    Db(String),
}

impl MailError {
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "BOT_MAIL_NOT_FOUND",
            Self::InvalidInput(_) => "BOT_MAIL_INVALID_INPUT",
            Self::Forbidden(_) => "BOT_MAIL_FORBIDDEN",
            Self::Io(_) => "BOT_MAIL_IO_FAILED",
            Self::Db(_) => "BOT_MAIL_DB_FAILED",
        }
    }

    #[must_use]
    pub fn detail(&self) -> String {
        match self {
            Self::NotFound(detail)
            | Self::InvalidInput(detail)
            | Self::Forbidden(detail)
            | Self::Io(detail)
            | Self::Db(detail) => detail.clone(),
        }
    }
}

impl fmt::Display for MailError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code(), self.detail())
    }
}

impl std::error::Error for MailError {}

impl From<crate::bots::items::ItemError> for MailError {
    fn from(error: crate::bots::items::ItemError) -> Self {
        Self::Db(error.detail())
    }
}

impl From<rusqlite::Error> for MailError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(error.to_string())
    }
}

impl From<std::io::Error> for MailError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

impl From<serde_json::Error> for MailError {
    fn from(error: serde_json::Error) -> Self {
        Self::Db(error.to_string())
    }
}
