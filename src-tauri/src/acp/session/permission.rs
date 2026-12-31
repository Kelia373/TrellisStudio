//! Authoritative per-session permission state.
//!
//! `DriverState` owns one [`SessionPermission`] per chat session (native
//! subagents resolve through their root chat). It separates four concepts:
//! the user's desired tier, the engine's native working mode, the host-applied
//! override tier, and the confirmed effective permission that actually governs
//! host auto-approval. The effective tier is never an unconditional OR of host
//! and native full access: a host override takes precedence, otherwise the
//! native mode is classified by an explicit verified-id whitelist (unknown ids
//! stay conservative Ask). A failed downgrade marks the session `blocked`, so
//! host auto-approval stops and new prompt turns are rejected until a later
//! permission switch is confirmed.

use serde::{Deserialize, Serialize};

/// The unified three Trellis permission tiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PermissionTier {
    Ask,
    AcceptEdits,
    FullAccess,
}

/// Legacy name kept for existing call sites.
#[allow(dead_code)]
pub type HostPermissionTier = PermissionTier;

pub const HOST_ASK_MODE_ID: &str = "__host_permission_ask__";
pub const HOST_ACCEPT_EDITS_MODE_ID: &str = "__host_permission_accept_edits__";
pub const HOST_FULL_ACCESS_MODE_ID: &str = "__host_full_access__";

impl PermissionTier {
    /// Parse one of the synthetic host permission mode ids.
    #[must_use]
    pub fn from_mode_id(mode_id: &str) -> Option<Self> {
        match mode_id.trim() {
            HOST_ASK_MODE_ID => Some(Self::Ask),
            HOST_ACCEPT_EDITS_MODE_ID => Some(Self::AcceptEdits),
            HOST_FULL_ACCESS_MODE_ID => Some(Self::FullAccess),
            _ => None,
        }
    }

    /// The synthetic id this tier is selected by.
    #[must_use]
    pub fn as_mode_id(self) -> &'static str {
        match self {
            Self::Ask => HOST_ASK_MODE_ID,
            Self::AcceptEdits => HOST_ACCEPT_EDITS_MODE_ID,
            Self::FullAccess => HOST_FULL_ACCESS_MODE_ID,
        }
    }

    /// Whether this tier auto-approves file-edit tool requests.
    #[must_use]
    #[allow(dead_code)]
    pub fn allows_edits(self) -> bool {
        matches!(self, Self::AcceptEdits | Self::FullAccess)
    }

    /// Whether this tier auto-approves every permission request.
    #[must_use]
    pub fn is_full_access(self) -> bool {
        matches!(self, Self::FullAccess)
    }
}

fn normalize_mode_id(mode_id: &str) -> String {
    mode_id
        .trim()
        .chars()
        .filter(|c| *c != '-' && *c != '_' && !c.is_whitespace())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// Verified unrestricted mode ids in deterministic preference order.
const FULL_ACCESS_MODE_IDS: [&str; 21] = [
    "bypasspermissions",
    "bypass",
    "bypasspermission",
    "dontask",
    "fullaccess",
    "yolo",
    "agentfullaccess",
    "dangerfullaccess",
    "fullauto",
    "unrestricted",
    "autoapproveall",
    "approveall",
    "acceptall",
    "allowall",
    "alldangerous",
    "skipall",
    "skippermissions",
    "neverask",
    "dangerouslyskippermissions",
    "dangerouslybypasspermissions",
    "skipapprovals",
];

/// True when an engine-native mode id is a verified unrestricted mode.
///
/// Only explicitly verified bypass/dont-ask ids qualify. Unverified aliases
/// such as `auto`, `turbo` or vendor working-mode names are never promoted to
/// full access.
#[must_use]
pub fn is_full_access_mode(mode_id: &str) -> bool {
    let id = normalize_mode_id(mode_id);
    FULL_ACCESS_MODE_IDS.contains(&id.as_str())
}

const ASK_MODE_IDS: [&str; 14] = [
    "default",
    "ask",
    "standard",
    "manual",
    "prompt",
    "askfirst",
    "askforapproval",
    "permissionprompt",
    "askpermission",
    "askbefore",
    "confirm",
    "readonly",
    "review",
    "build",
];

const ACCEPT_EDITS_MODE_IDS: [&str; 8] = [
    "acceptedits",
    "acceptedit",
    "autoedit",
    "autoedits",
    "edit",
    "workspacewrite",
    "agent",
    "code",
];

const PLAN_MODE_IDS: [&str; 4] = ["plan", "planmode", "planning", "architect"];

/// Conservative tier of a native engine mode id. Unknown modes (and `plan`)
/// resolve to `Ask`, never to full access.
#[must_use]
pub fn native_mode_tier(mode_id: &str) -> PermissionTier {
    let id = normalize_mode_id(mode_id);
    if is_full_access_mode(mode_id) {
        PermissionTier::FullAccess
    } else if ACCEPT_EDITS_MODE_IDS.contains(&id.as_str()) {
        PermissionTier::AcceptEdits
    } else {
        PermissionTier::Ask
    }
}

/// Pick a verified conservative native mode for a synthetic host-tier
/// downgrade. Selection is a fixed priority lookup (never array order), so a
/// reordered `availableModes` list resolves identically.
#[must_use]
pub fn conservative_native_mode(
    advertised_modes: &[String],
    target: PermissionTier,
) -> Option<&str> {
    let priority: &[&str] = match target {
        PermissionTier::Ask => &ASK_MODE_IDS,
        PermissionTier::AcceptEdits => &ACCEPT_EDITS_MODE_IDS,
        PermissionTier::FullAccess => return None,
    };
    let mut advertised: Vec<(String, &str)> = advertised_modes
        .iter()
        .map(|id| (normalize_mode_id(id), id.as_str()))
        .filter(|(normalized, _)| {
            !is_full_access_mode(normalized)
                && !PLAN_MODE_IDS.contains(&normalized.as_str())
                && !normalized.starts_with('_')
        })
        .collect();
    advertised.sort_by(|a, b| a.1.cmp(b.1));
    priority.iter().find_map(|wanted| {
        advertised
            .iter()
            .find(|(normalized, _)| normalized == wanted)
            .map(|(_, raw)| *raw)
    })
}

/// Pick the verified native engine mode that expresses `tier`, matching the
/// renderer's unified permission-tier table: Ask/AcceptEdits use the
/// conservative priority lookup; FullAccess only matches the verified
/// unrestricted whitelist. `None` means the host-managed tier must carry it.
#[must_use]
pub fn native_mode_for_tier(
    advertised_modes: &[String],
    tier: PermissionTier,
) -> Option<&str> {
    match tier {
        PermissionTier::Ask | PermissionTier::AcceptEdits => {
            conservative_native_mode(advertised_modes, tier)
        }
        PermissionTier::FullAccess => {
            let mut advertised: Vec<(String, &str)> = advertised_modes
                .iter()
                .map(|id| (normalize_mode_id(id), id.as_str()))
                .filter(|(normalized, _)| is_full_access_mode(normalized))
                .collect();
            advertised.sort_by(|a, b| a.1.cmp(b.1));
            FULL_ACCESS_MODE_IDS.iter().find_map(|wanted| {
                advertised
                    .iter()
                    .find(|(normalized, _)| normalized == wanted)
                    .map(|(_, raw)| *raw)
            })
        }
    }
}

/// Pure JSON-safe projection of a session's permission state for the renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPermissionDto {
    pub desired_tier: Option<PermissionTier>,
    pub native_mode: Option<String>,
    pub effective_tier: PermissionTier,
    pub host_override: Option<PermissionTier>,
    pub confirmed: bool,
    pub scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

impl Default for SessionPermissionDto {
    fn default() -> Self {
        SessionPermission::default().dto()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionPermission {
    desired_tier: Option<PermissionTier>,
    native_mode: Option<String>,
    host_override: Option<PermissionTier>,
    advertised_modes: Vec<String>,
    blocked_reason: Option<String>,
}

impl SessionPermission {
    fn native_effective(&self) -> PermissionTier {
        self.native_mode
            .as_deref()
            .map(native_mode_tier)
            .unwrap_or(PermissionTier::Ask)
    }

    /// The tier that governs host approval decisions if the session is not
    /// blocked: the host override when present, otherwise the conservative
    /// classification of the current native mode.
    #[must_use]
    pub fn effective_tier(&self) -> PermissionTier {
        self.host_override
            .unwrap_or_else(|| self.native_effective())
    }

    #[must_use]
    pub fn is_blocked(&self) -> bool {
        self.blocked_reason.is_some()
    }

    #[must_use]
    pub fn is_full_access(&self) -> bool {
        !self.is_blocked() && self.effective_tier().is_full_access()
    }

    #[must_use]
    pub fn host_allows_edits(&self) -> bool {
        !self.is_blocked() && self.host_override == Some(PermissionTier::AcceptEdits)
    }

    #[must_use]
    pub fn blocked_reason(&self) -> Option<&str> {
        self.blocked_reason.as_deref()
    }

    #[must_use]
    pub fn native_mode(&self) -> Option<&str> {
        self.native_mode.as_deref()
    }

    #[must_use]
    pub fn advertised_modes(&self) -> &[String] {
        &self.advertised_modes
    }

    /// The selected mode id an ACP `mode_update` should carry for this state:
    /// the synthetic host override id when one is active, else the native
    /// mode, else the synthetic Ask id.
    #[must_use]
    pub fn selected_mode_id(&self) -> String {
        if let Some(tier) = self.host_override {
            return tier.as_mode_id().to_string();
        }
        self.native_mode
            .clone()
            .unwrap_or_else(|| HOST_ASK_MODE_ID.to_string())
    }

    #[must_use]
    pub fn dto(&self) -> SessionPermissionDto {
        SessionPermissionDto {
            desired_tier: self.desired_tier,
            native_mode: self.native_mode.clone(),
            effective_tier: self.effective_tier(),
            host_override: self.host_override,
            confirmed: !self.is_blocked(),
            scope: "session".to_string(),
            blocked_reason: self.blocked_reason.clone(),
        }
    }

    /// Record the modes the engine advertised at session creation / reopen.
    pub fn set_advertised_modes(&mut self, modes: Vec<String>) {
        self.advertised_modes = modes;
    }

    /// Apply a host-tier choice the host itself executes (synthetic tier id or
    /// the legacy full-access switch). A host choice is confirmed by the host.
    pub fn apply_host_tier(&mut self, tier: PermissionTier) {
        self.desired_tier = Some(tier);
        self.host_override = Some(tier);
        self.blocked_reason = None;
    }

    /// Clear a host full-access override (legacy switch off). The effective
    /// tier then follows the native mode again; it does not pretend to be Ask
    /// while the native executor is still in a verified full-access mode.
    pub fn clear_host_full_access(&mut self) {
        if self.host_override == Some(PermissionTier::FullAccess) {
            self.host_override = None;
            self.desired_tier = Some(self.effective_tier());
        }
        if !self.effective_tier().is_full_access() {
            self.blocked_reason = None;
        }
    }

    /// A native mode notification: track the engine's current mode without
    /// discarding an explicit host override.
    pub fn observe_native_mode(&mut self, mode_id: &str) {
        self.native_mode = Some(mode_id.to_string());
    }

    /// A native `session/set_mode` request was accepted by the agent: the host
    /// override yields to the confirmed native mode.
    pub fn confirm_native_mode(&mut self, mode_id: &str) {
        self.native_mode = Some(mode_id.to_string());
        self.host_override = None;
        self.desired_tier = Some(native_mode_tier(mode_id));
        self.blocked_reason = None;
    }

    /// A permission downgrade could not be confirmed by the executor: keep the
    /// last known effective truth but block host auto-approval and prompt
    /// execution until a later permission switch is confirmed.
    pub fn mark_downgrade_failed(&mut self, reason: String) {
        self.blocked_reason = Some(reason);
    }

    /// Explicitly blocked because no conservative native downgrade mode exists.
    pub fn block(&mut self, reason: String) {
        self.blocked_reason = Some(reason);
    }
}

#[cfg(test)]
#[path = "permission_tests.rs"]
mod tests;
