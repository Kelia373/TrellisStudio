//! Wire and storage types for collaborative bot groups.

use std::fmt;

use serde::{Deserialize, Serialize};

/// Who authored one group message.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum GroupSenderKind {
    #[default]
    Owner,
    Bot,
    System,
}

impl GroupSenderKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Bot => "bot",
            Self::System => "system",
        }
    }

    pub fn parse(value: &str) -> Result<Self, GroupError> {
        match value {
            "owner" => Ok(Self::Owner),
            "bot" => Ok(Self::Bot),
            "system" => Ok(Self::System),
            other => Err(GroupError::InvalidInput(format!(
                "unknown group sender kind {other:?}"
            ))),
        }
    }
}

/// One member of a group and its incremental feed cursor.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotGroupMember {
    pub group_id: String,
    pub bot_slug: String,
    pub joined_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_message_id: Option<String>,
}

/// One collaborative group with its members.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotGroup {
    pub id: String,
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub project_ids: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub members: Vec<BotGroupMember>,
}

/// One durable group message.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotGroupMessage {
    pub id: String,
    pub group_id: String,
    pub sender_kind: GroupSenderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_slug: Option<String>,
    pub body: String,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub created_at: i64,
}

/// Still-failed member deliveries for one original group message, as read
/// from the persistent dispatch queue.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotGroupFailedDelivery {
    pub source_message_id: String,
    #[serde(default)]
    pub target_bot_slugs: Vec<String>,
}

/// Aggregated group Home payload.
#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct BotGroupHome {
    pub group: BotGroup,
    pub items: Vec<crate::bots::items::BotItem>,
    pub messages: Vec<BotGroupMessage>,
    /// Persistent failed queue targets grouped by original message id.
    #[serde(default)]
    pub failed_deliveries: Vec<BotGroupFailedDelivery>,
}

/// Body for creating a group.
#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateGroupRequest {
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub bot_slugs: Vec<String>,
    #[serde(default)]
    pub project_ids: Vec<String>,
}

/// Body for updating a group.
#[derive(Debug, Clone, Default, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateGroupRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub bot_slugs: Option<Vec<String>>,
    #[serde(default)]
    pub project_ids: Option<Vec<String>>,
}

/// Body for posting a message to a group.
#[derive(Debug, Clone, Default, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SendGroupMessageRequest {
    pub body: String,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default)]
    pub item_id: Option<String>,
}

/// Body for manually retrying one original group message with the exact
/// still-failed member scope the user saw in the panel.
#[derive(Debug, Clone, Default, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RetryGroupMessageRequest {
    pub expected_failed_targets: Vec<String>,
}

/// Something wrong with a group request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupError {
    NotFound(String),
    InvalidInput(String),
    Exists(String),
    Io(String),
    Db(String),
}

impl GroupError {
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "BOT_GROUP_NOT_FOUND",
            Self::InvalidInput(_) => "BOT_GROUP_INVALID_INPUT",
            Self::Exists(_) => "BOT_GROUP_EXISTS",
            Self::Io(_) => "BOT_GROUP_IO_FAILED",
            Self::Db(_) => "BOT_GROUP_DB_FAILED",
        }
    }

    #[must_use]
    pub fn detail(&self) -> String {
        match self {
            Self::NotFound(detail)
            | Self::InvalidInput(detail)
            | Self::Exists(detail)
            | Self::Io(detail)
            | Self::Db(detail) => detail.clone(),
        }
    }
}

impl fmt::Display for GroupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code(), self.detail())
    }
}

impl std::error::Error for GroupError {}

impl From<crate::bots::items::ItemError> for GroupError {
    fn from(error: crate::bots::items::ItemError) -> Self {
        Self::Db(error.detail())
    }
}

impl From<rusqlite::Error> for GroupError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(error.to_string())
    }
}

impl From<std::io::Error> for GroupError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

impl From<serde_json::Error> for GroupError {
    fn from(error: serde_json::Error) -> Self {
        Self::Db(error.to_string())
    }
}
