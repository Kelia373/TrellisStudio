//! The shapes a Bot is stored and shown as.
//!
//! `BotMeta` is `bot.json`: the system-managed assembly manifest (the host
//! rewrites it). Everything a user authors lives in files next to it —
//! `SOUL.md`, `MEMORY.md`, `memory/*.md`, `skills/` — and is never rewritten
//! by the host.

use serde::{Deserialize, Serialize};

/// Where the bot's model channel runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum EngineKind {
    /// The engine is an ACP agent CLI (Claude Code, Codex, Antigravity, …).
    #[default]
    Acp,
    /// The engine is OpenCode 2.x, running an API provider from
    /// `/api-providers` instead of an agent CLI.
    #[serde(rename = "opencode-api")]
    OpenCodeApi,
}

/// The engine a bot is bound to.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EngineBinding {
    #[serde(default)]
    pub kind: EngineKind,
    /// The ACP agent's config id, for `kind: "acp"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// The API provider id from `/api-providers`, for `kind: "opencode-api"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    /// The model the provider should run, when it serves several.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The reasoning effort (`thought_level` config value, e.g. `high`) a chat
    /// with this bot starts on. Optional: older manifests load as `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_level: Option<String>,
    /// Routing pool id. Absent or `auto` means the built-in `自动路由` pool;
    /// a custom id points at a user-authored pool. Older `bot.json` files load
    /// as `None`, which keeps their existing single-model binding intact as the
    /// auto pool's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool_id: Option<String>,
    /// Account id of the default channel (optional; older manifests have none).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

impl EngineBinding {
    /// Effective routing pool id: absent or blank means the built-in `auto`.
    #[must_use]
    pub fn effective_pool_id(&self) -> &str {
        self.pool_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(crate::routing::AUTO_POOL_ID)
    }

    /// Whether this bot uses the built-in `auto` pool.
    #[must_use]
    pub fn is_auto_pool(&self) -> bool {
        self.effective_pool_id() == crate::routing::AUTO_POOL_ID
    }
}

/// Who owns the bot's memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum MemoryMode {
    /// Trellis keeps `MEMORY.md` and the `host_mcp` tools edit it.
    #[default]
    Trellis,
    /// The engine's own memory files stay authoritative; Trellis only reads
    /// them for the injection preview.
    Native,
    /// No memory is injected and no memory tool is offered.
    Off,
}

/// How the bot's MCP list is assembled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum McpMode {
    /// Every server the session would get, plus `mcp_server_ids`.
    #[default]
    Inherit,
    /// Only `mcp_server_ids`.
    Isolated,
}

/// How the bot's skill list is assembled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum SkillMode {
    /// Every skill the session would get, plus the bot's own directory.
    #[default]
    Inherit,
    /// Only the bot's own `skills/` directory.
    Isolated,
}

/// The default permission posture the bot asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum PermissionBias {
    /// Keep the chat's own permission mode (do not override it).
    #[default]
    #[serde(alias = "workspace-write", alias = "auto-worktree")]
    SameAsChat,
    /// Pick the agent's ask-for-approval mode when the chat starts.
    #[serde(alias = "read-only")]
    Ask,
    /// Auto-accept file edits while commands and risky actions still ask.
    AcceptEdits,
    /// Pick the agent's full-access (auto-approve) mode when the chat starts.
    FullAccess,
}

impl PermissionBias {
    /// The unified host permission tier this explicit policy maps to.
    /// `SameAsChat` has no fixed tier: callers inherit the dispatching chat's
    /// confirmed effective tier instead.
    #[must_use]
    pub fn explicit_tier(self) -> Option<crate::acp::session::PermissionTier> {
        use crate::acp::session::PermissionTier;
        match self {
            Self::SameAsChat => None,
            Self::Ask => Some(PermissionTier::Ask),
            Self::AcceptEdits => Some(PermissionTier::AcceptEdits),
            Self::FullAccess => Some(PermissionTier::FullAccess),
        }
    }
}

/// `bot.json`. The host owns this file: it is rewritten on every save.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotMeta {
    pub slug: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(default)]
    pub engine_binding: EngineBinding,
    #[serde(default)]
    pub memory_mode: MemoryMode,
    /// Whether the bot's standing instructions include the shared `USER.md`.
    #[serde(default = "yes")]
    pub include_user_md: bool,
    #[serde(default)]
    pub mcp_mode: McpMode,
    #[serde(default)]
    pub mcp_server_ids: Vec<String>,
    #[serde(default)]
    pub skill_mode: SkillMode,
    #[serde(default)]
    pub skill_names: Vec<String>,
    #[serde(default)]
    pub permission_bias: PermissionBias,
    /// Whether the bot is offered in the Rail and its lists. Defaults to on.
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Flags passed to the bot's engine when it starts (one per entry, never
    /// re-split), for CLIs that take options the host does not model.
    #[serde(default)]
    pub extra_args: Vec<String>,
    /// The built-in template this bot was created from, when any. Lets the
    /// empty chat show that template's starter prompt without copying it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_id: Option<String>,
    /// The folder a chat in this bot starts in when the caller names none: the
    /// bot's own folder by default, so its notes and skills are the workspace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_working_dir: Option<String>,
}

fn yes() -> bool {
    true
}

/// A bot with the state of its files, as a list or save reply shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotView {
    #[serde(flatten)]
    pub meta: BotMeta,
    /// Bytes of `SOUL.md` on disk.
    pub soul_bytes: usize,
    /// Lines in `MEMORY.md`.
    pub memory_lines: usize,
    /// Directories under `skills/` that hold a `SKILL.md`.
    pub skills: Vec<String>,
    /// Servers in the bot's own `.trellis/bot-tools.json`, if any. Older
    /// clients ignore the extra field.
    #[serde(default)]
    pub private_mcp_count: usize,
    /// The bot's own folder on this host, for "open folder" and for a chat
    /// that starts in the bot's workspace.
    pub folder_path: String,
}

/// Create a bot (no `slug`) or update the manifest of one that exists.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveBotRequest {
    /// Absent creates a bot whose slug is derived from `name`.
    #[serde(default)]
    pub slug: Option<String>,
    pub name: String,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub engine_binding: EngineBinding,
    #[serde(default)]
    pub memory_mode: MemoryMode,
    #[serde(default = "yes")]
    pub include_user_md: bool,
    #[serde(default)]
    pub mcp_mode: McpMode,
    #[serde(default)]
    pub mcp_server_ids: Vec<String>,
    #[serde(default)]
    pub skill_mode: SkillMode,
    #[serde(default)]
    pub skill_names: Vec<String>,
    /// `None` means the caller omitted the field (apply the template default
    /// on create). An explicit `Some(SameAsChat)` is a real user choice and
    /// must never be overwritten by the template default.
    #[serde(default)]
    pub permission_bias: Option<PermissionBias>,
    #[serde(default)]
    pub extra_args: Vec<String>,
    /// The built-in template to create this bot from. On create it seeds the
    /// default permission tier and `SOUL.md`; unknown ids are refused.
    #[serde(default)]
    pub template_id: Option<String>,
    #[serde(default)]
    pub default_working_dir: Option<String>,
    #[serde(default = "yes")]
    pub enabled: bool,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBotRequest {
    pub slug: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateBotRequest {
    pub slug: String,
    /// The copy's display name; the slug is derived from it.
    pub name: String,
}

impl SaveBotRequest {
    /// Whether this request updates a bot rather than creating one.
    #[must_use]
    pub fn is_update(&self) -> bool {
        self.slug.as_deref().is_some_and(|slug| !slug.trim().is_empty())
    }
}

impl From<SaveBotRequest> for BotMeta {
    fn from(request: SaveBotRequest) -> Self {
        Self {
            slug: request.slug.unwrap_or_default(),
            name: request.name,
            avatar: request.avatar,
            engine_binding: request.engine_binding,
            memory_mode: request.memory_mode,
            include_user_md: request.include_user_md,
            mcp_mode: request.mcp_mode,
            mcp_server_ids: request.mcp_server_ids,
            skill_mode: request.skill_mode,
            skill_names: request.skill_names,
            permission_bias: request.permission_bias.unwrap_or_default(),
            extra_args: request.extra_args,
            template_id: request.template_id,
            default_working_dir: request.default_working_dir,
            enabled: request.enabled,
        }
    }
}
