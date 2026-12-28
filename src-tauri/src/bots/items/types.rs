use std::fmt;

use serde::{Deserialize, Serialize};

/// Lifecycle status of one bot item.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum ItemStatus {
    Planned,
    InProgress,
    Waiting,
    Snoozed,
    NeedsYou,
    Done,
    Cancelled,
}

impl ItemStatus {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::InProgress => "in_progress",
            Self::Waiting => "waiting",
            Self::Snoozed => "snoozed",
            Self::NeedsYou => "needs_you",
            Self::Done => "done",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Result<Self, ItemError> {
        match value {
            "planned" => Ok(Self::Planned),
            "in_progress" => Ok(Self::InProgress),
            "waiting" => Ok(Self::Waiting),
            "snoozed" => Ok(Self::Snoozed),
            "needs_you" => Ok(Self::NeedsYou),
            "done" => Ok(Self::Done),
            "cancelled" => Ok(Self::Cancelled),
            other => Err(ItemError::InvalidInput(format!(
                "unknown item status {other:?}"
            ))),
        }
    }

    #[must_use]
    pub fn is_closed(self) -> bool {
        matches!(self, Self::Done | Self::Cancelled)
    }
}

/// Who authored an event or mutation.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum ItemAuthorKind {
    Owner,
    Bot,
    System,
}

impl ItemAuthorKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Bot => "bot",
            Self::System => "system",
        }
    }

    pub fn parse(value: &str) -> Result<Self, ItemError> {
        match value {
            "owner" => Ok(Self::Owner),
            "bot" => Ok(Self::Bot),
            "system" => Ok(Self::System),
            other => Err(ItemError::InvalidInput(format!(
                "unknown author_kind {other:?}"
            ))),
        }
    }
}

/// Kind of audit event recorded against an item.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum ItemEventKind {
    Created,
    Comment,
    Status,
    Linked,
    Ask,
    Answer,
}

impl ItemEventKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Comment => "comment",
            Self::Status => "status",
            Self::Linked => "linked",
            Self::Ask => "ask",
            Self::Answer => "answer",
        }
    }

    pub fn parse(value: &str) -> Result<Self, ItemError> {
        match value {
            "created" => Ok(Self::Created),
            "comment" => Ok(Self::Comment),
            "status" => Ok(Self::Status),
            "linked" => Ok(Self::Linked),
            "ask" => Ok(Self::Ask),
            "answer" => Ok(Self::Answer),
            other => Err(ItemError::InvalidInput(format!(
                "unknown event kind {other:?}"
            ))),
        }
    }
}

/// A structured question waiting on the owner.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct ItemAsk {
    pub question: String,
    #[serde(default)]
    pub options: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<u32>,
}

impl ItemAsk {
    pub fn validate(&self) -> Result<(), ItemError> {
        let question = self.question.trim();
        if question.is_empty() {
            return Err(ItemError::InvalidInput(
                "an ask needs a question".to_string(),
            ));
        }
        if question.contains(['\n', '\r']) {
            return Err(ItemError::InvalidInput(
                "an ask question must be a single line".to_string(),
            ));
        }
        if question.chars().count() > 140 {
            return Err(ItemError::InvalidInput(
                "an ask question is at most 140 characters".to_string(),
            ));
        }
        if self.options.len() > 20 {
            return Err(ItemError::InvalidInput(
                "an ask has at most 20 options".to_string(),
            ));
        }
        for option in &self.options {
            if option.trim().is_empty() || option.chars().count() > 200 {
                return Err(ItemError::InvalidInput(
                    "each ask option is 1-200 characters".to_string(),
                ));
            }
        }
        if let Some(index) = self.recommended {
            if self.options.is_empty() || index as usize >= self.options.len() {
                return Err(ItemError::InvalidInput(
                    "recommended must name one of the ask options".to_string(),
                ));
            }
        }
        Ok(())
    }
}

/// One link attached to an item (schema column `links_json`).
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct ItemLink {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub url: String,
}

/// An item as listed or shown.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotItem {
    pub id: String,
    /// Global short number, backfilled for existing items and incremented on create.
    pub number: i64,
    pub bot_slug: String,
    pub title: String,
    pub done_means: String,
    pub description: String,
    pub status: ItemStatus,
    /// Future timestamp until which a `snoozed` item waits before auto-resume.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_ask: Option<ItemAsk>,
    #[serde(default)]
    pub links: Vec<serde_json::Value>,
    /// Session that created the item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    /// Required reason recorded when the item is cancelled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<i64>,
    /// Reserved for PR-9 multi-bot collaboration; PR-8 keeps these NULL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_item_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked_bot_slug: Option<String>,
    /// Upstream bot that owns reply/handoff for this delegated child item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_to_bot_slug: Option<String>,
    /// Managed worktree bound to this item when a bot executes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
}

impl BotItem {
    /// True when this item was handed back to an upstream dispatching bot.
    #[must_use]
    pub fn is_handed_off(&self) -> bool {
        self.handoff_to_bot_slug
            .as_deref()
            .is_some_and(|slug| !slug.trim().is_empty())
    }

    /// True when this item belongs in the owner's needs-you main list.
    #[must_use]
    pub fn is_owner_needs_you(&self) -> bool {
        self.status == ItemStatus::NeedsYou && !self.is_handed_off()
    }
}

/// One immutable audit event against an item.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotItemEvent {
    pub id: String,
    pub item_id: String,
    pub author_kind: ItemAuthorKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_slug: Option<String>,
    pub kind: ItemEventKind,
    pub body: String,
    pub created_at: i64,
}

/// An item with its event stream.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotItemDetail {
    pub item: BotItem,
    pub events: Vec<BotItemEvent>,
}

/// Body for creating an item.
#[derive(
    Debug, Clone, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct CreateItemRequest {
    pub title: String,
    #[serde(default)]
    pub done_means: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub status: Option<ItemStatus>,
    /// Required when creating a `snoozed` item: future epoch milliseconds.
    #[serde(default)]
    pub snoozed_until: Option<i64>,
    #[serde(default)]
    pub waiting_note: Option<String>,
    #[serde(default)]
    pub pending_ask: Option<ItemAsk>,
    #[serde(default)]
    pub links: Vec<serde_json::Value>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub session_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    /// Parent item number when this item is a delegated child task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_item_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
}

/// Body for changing status. `cancelReason` is required for `cancelled`;
/// `comment` appends a comment event alongside the transition.
#[derive(
    Debug, Clone, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct SetStatusRequest {
    pub status: ItemStatus,
    /// Future epoch milliseconds; required when moving to `snoozed`.
    #[serde(default)]
    pub snoozed_until: Option<i64>,
    #[serde(default)]
    pub waiting_note: Option<String>,
    #[serde(default)]
    pub pending_ask: Option<ItemAsk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub cancel_reason: Option<String>,
    #[serde(default)]
    pub comment: Option<String>,
}

/// Body for editing an open item's title, description or completion criteria.
#[derive(Debug, Clone, Default, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateItemRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub done_means: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

/// Body for answering a structured ask. When `optionIndex` is present the
/// chosen option text is the answer.
#[derive(
    Debug, Clone, Default, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct AnswerRequest {
    #[serde(default)]
    pub answer: String,
    #[serde(default)]
    pub option_index: Option<u32>,
}

/// Something wrong with an item request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ItemError {
    NotFound(String),
    InvalidInput(String),
    Closed(String),
    Io(String),
    Db(String),
}

impl ItemError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "BOT_ITEM_NOT_FOUND",
            Self::InvalidInput(_) => "BOT_ITEM_INVALID_INPUT",
            Self::Closed(_) => "BOT_ITEM_CLOSED",
            Self::Io(_) => "BOT_ITEM_IO_FAILED",
            Self::Db(_) => "BOT_ITEM_DB_FAILED",
        }
    }

    pub fn detail(&self) -> String {
        match self {
            Self::NotFound(detail)
            | Self::InvalidInput(detail)
            | Self::Closed(detail)
            | Self::Io(detail)
            | Self::Db(detail) => detail.clone(),
        }
    }
}

impl fmt::Display for ItemError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(detail) => write!(f, "{}: {detail}", self.code()),
            _ => write!(f, "{}: {}", self.code(), self.detail()),
        }
    }
}

impl std::error::Error for ItemError {}

impl From<rusqlite::Error> for ItemError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(error.to_string())
    }
}

impl From<serde_json::Error> for ItemError {
    fn from(error: serde_json::Error) -> Self {
        Self::Db(error.to_string())
    }
}

impl From<std::io::Error> for ItemError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}
