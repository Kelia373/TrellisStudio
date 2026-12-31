//! Host answers to a headless session's permission requests.
//!
//! A headless session (an automation's agent node) has nobody to ask, so the
//! host answers each `session/request_permission` from the session's
//! [`ToolAllowlist`]: a listed tool kind gets the agent's allow-once option,
//! anything else its reject-once option. The host never picks an
//! allow-always option (it writes a lasting rule into the agent's settings)
//! and never allows a mode switch, so the session cannot leave the mode the
//! host checked at start.
//!
//! A file tool (read, search, edit, delete, move) is allowed only when every
//! path it names is inside the session's working directory and none is a
//! protected path: version control, agent or editor config, or an env file.
//! Writing those runs code later, and reading an env file reads secrets.
//!
//! Claude Code itself reads inside its cwd without asking, so a Claude
//! session also gets only the built-in tools its allowlist names, and deny
//! rules for the protected paths (`manager::gates::with_headless_options`).
//!
//! Claude's adapter sends the kind and the paths only on the `tool_call`
//! update that precedes the request, so both are kept here per tool call. A
//! request whose kind the host never saw is refused.
//!
//! An orchestrated child whose sub-agent profile allows every tool is
//! answered here too: its requests get their allow-once option before they
//! would reach the chat. A mode switch (Claude asks `ExitPlanMode` as a
//! `switch_mode` request), a request whose kind the host never saw, and a
//! request without an allow-once option still go to the chat, so the
//! profile's mode holds.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use agent_client_protocol::schema::v1::{
    PermissionOption, PermissionOptionKind, RequestPermissionOutcome, SelectedPermissionOutcome,
    ToolCallUpdate, ToolKind,
};

/// The tool kinds a headless session may use without asking anyone.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToolAllowlist {
    kinds: Vec<ToolKind>,
}

impl ToolAllowlist {
    /// `SwitchMode` is dropped: a session never changes its own mode.
    pub fn new(kinds: impl IntoIterator<Item = ToolKind>) -> Self {
        let mut allowed = Vec::new();
        for kind in kinds {
            if kind != ToolKind::SwitchMode && !allowed.contains(&kind) {
                allowed.push(kind);
            }
        }
        Self { kinds: allowed }
    }

    pub fn allows(&self, kind: ToolKind) -> bool {
        self.kinds.contains(&kind)
    }
}

/// Directory names a headless agent may not touch at any depth: version
/// control, agent, editor and git-hook config. Compared lowercase.
pub(crate) const PROTECTED_DIRS: [&str; 11] = [
    ".git", ".github", ".husky", ".claude", ".codex", ".gemini", ".cursor", ".agents", ".vscode",
    ".idea", ".termul",
];
/// File names a headless agent may not touch, besides `.env*`. Compared
/// lowercase.
pub(crate) const PROTECTED_FILES: [&str; 3] = [".mcp.json", ".npmrc", ".netrc"];

/// The host's answer to one permission request.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ToolDecision {
    /// `None` when neither the request nor an earlier update named it.
    pub kind: Option<ToolKind>,
    pub allowed: bool,
    pub outcome: RequestPermissionOutcome,
}

#[derive(Default)]
pub(super) struct ToolPolicies {
    sessions: HashMap<String, SessionPolicy>,
    /// Orchestrated child sessions whose sub-agent profile allows every
    /// tool, keyed by the child's own session id, with the kind each of
    /// their tool calls reported.
    auto_approved: HashMap<String, HashMap<String, ToolKind>>,
    /// Tool-call titles/raw inputs seen per chat session, kept for every
    /// session (not only headless allowlisted ones) so a permission request
    /// can recognize a host-injected collaboration tool by the name its
    /// earlier `tool_call` update carried.
    named_calls: HashMap<String, HashMap<String, SeenIdentity>>,
}

struct SessionPolicy {
    allowlist: ToolAllowlist,
    calls: HashMap<String, SeenCall>,
}

#[derive(Default, Clone)]
struct SeenIdentity {
    title: Option<String>,
    raw_input: Option<serde_json::Value>,
    kind: Option<ToolKind>,
}

#[derive(Default)]
struct SeenCall {
    kind: Option<ToolKind>,
    paths: Vec<PathBuf>,
}

impl ToolPolicies {
    pub(super) fn set(&mut self, session_id: String, allowlist: ToolAllowlist) {
        self.sessions.insert(
            session_id,
            SessionPolicy {
                allowlist,
                calls: HashMap::new(),
            },
        );
    }

    pub(super) fn forget(&mut self, session_id: &str) {
        self.sessions.remove(session_id);
        self.auto_approved.remove(session_id);
        self.named_calls.remove(session_id);
    }

    pub(super) fn auto_approve(&mut self, session_id: String) {
        self.auto_approved.entry(session_id).or_default();
    }

    /// Record the kind an auto-approved session's tool call reported.
    pub(super) fn note_auto_call(
        &mut self,
        session_id: &str,
        tool_call_id: &str,
        kind: Option<ToolKind>,
    ) {
        if let (Some(calls), Some(kind)) = (self.auto_approved.get_mut(session_id), kind) {
            calls.insert(tool_call_id.to_string(), kind);
        }
    }

    /// The allow-once answer to a permission request of an auto-approved
    /// session. `None` when the session is not auto-approved, the request is
    /// a mode switch or of a kind the host never saw, or it offers no
    /// allow-once option: it then goes to the user as usual.
    pub(super) fn auto_approval(
        &self,
        session_id: &str,
        tool_call: &ToolCallUpdate,
        options: &[PermissionOption],
    ) -> Option<RequestPermissionOutcome> {
        let calls = self.auto_approved.get(session_id)?;
        let kind = tool_call
            .fields
            .kind
            .or_else(|| calls.get(tool_call.tool_call_id.0.as_ref()).copied())?;
        if kind == ToolKind::SwitchMode {
            return None;
        }
        let allow_once = options
            .iter()
            .find(|o| o.kind == PermissionOptionKind::AllowOnce)?;
        Some(RequestPermissionOutcome::Selected(
            SelectedPermissionOutcome::new(allow_once.option_id.clone()),
        ))
    }

    /// Record what a `tool_call` or `tool_call_update` said about a call.
    /// Fields an update leaves out keep their earlier value.
    pub(super) fn note_call(
        &mut self,
        session_id: &str,
        tool_call_id: &str,
        kind: Option<ToolKind>,
        paths: Option<Vec<PathBuf>>,
        title: Option<String>,
        raw_input: Option<serde_json::Value>,
    ) {
        if title.is_some() || raw_input.is_some() || kind.is_some() {
            let seen = self
                .named_calls
                .entry(session_id.to_string())
                .or_default()
                .entry(tool_call_id.to_string())
                .or_default();
            if title.is_some() {
                seen.title = title;
            }
            if raw_input.is_some() {
                seen.raw_input = raw_input;
            }
            if kind.is_some() {
                seen.kind = kind;
            }
        }
        let Some(policy) = self.sessions.get_mut(session_id) else {
            return;
        };
        let seen = policy.calls.entry(tool_call_id.to_string()).or_default();
        if kind.is_some() {
            seen.kind = kind;
        }
        if let Some(paths) = paths {
            seen.paths = paths;
        }
    }

    /// The tool kind a permission request names, falling back to the kind the
    /// preceding `tool_call` update reported for this chat session.
    pub(super) fn permission_tool_kind(
        &self,
        session_id: &str,
        tool_call: &ToolCallUpdate,
    ) -> Option<ToolKind> {
        tool_call.fields.kind.or_else(|| {
            self.named_calls
                .get(session_id)
                .and_then(|calls| calls.get(tool_call.tool_call_id.0.as_ref()))
                .and_then(|seen| seen.kind)
        })
    }

    /// Whether a permission request for a bot session names one of the
    /// host-injected collaboration tools (`bot_reply`, `bot_send`, `bot_list`,
    /// `bot_item_*`, `bot_memory_*`, `bot_group_*`). The tool name may arrive
    /// on the request itself or only on the earlier `tool_call` update.
    pub(super) fn is_host_collab_tool(
        &self,
        session_id: &str,
        tool_call: &ToolCallUpdate,
    ) -> bool {
        let seen = self
            .named_calls
            .get(session_id)
            .and_then(|calls| calls.get(tool_call.tool_call_id.0.as_ref()));
        is_host_collab_tool_call(
            tool_call,
            seen.and_then(|s| s.title.as_deref()),
            seen.and_then(|s| s.raw_input.as_ref()),
        )
    }

    /// `None` when the session has no allowlist. `root` is the session's
    /// canonical working directory.
    pub(super) fn answer(
        &self,
        session_id: &str,
        root: Option<&Path>,
        tool_call: &ToolCallUpdate,
        options: &[PermissionOption],
    ) -> Option<ToolDecision> {
        let policy = self.sessions.get(session_id)?;
        let seen = policy.calls.get(tool_call.tool_call_id.0.as_ref());
        let kind = tool_call.fields.kind.or_else(|| seen.and_then(|s| s.kind));
        let paths: Vec<&Path> = match &tool_call.fields.locations {
            Some(locations) if !locations.is_empty() => {
                locations.iter().map(|l| l.path.as_path()).collect()
            }
            _ => seen
                .map(|s| s.paths.iter().map(PathBuf::as_path).collect())
                .unwrap_or_default(),
        };
        let permitted = kind.is_some_and(|kind| {
            policy.allowlist.allows(kind) && (!is_file_kind(kind) || paths_permitted(root, &paths))
        });
        let allow_once = options
            .iter()
            .find(|o| o.kind == PermissionOptionKind::AllowOnce);
        let reject_once = options
            .iter()
            .find(|o| o.kind == PermissionOptionKind::RejectOnce);
        let (allowed, option) = match (permitted, allow_once) {
            (true, Some(option)) => (true, Some(option)),
            _ => (false, reject_once),
        };
        let outcome = option.map_or(RequestPermissionOutcome::Cancelled, |o| {
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(o.option_id.clone()))
        });
        Some(ToolDecision {
            kind,
            allowed,
            outcome,
        })
    }
}

/// The exact host-injected bot collaboration tool names.
const HOST_COLLAB_TOOL_NAMES: [&str; 6] = [
    "bot_reply",
    "bot_send",
    "bot_list",
    "bot_item_update",
    "bot_item_link",
    "bot_control_dispatch",
];
/// The host-injected bot collaboration tool name prefixes.
const HOST_COLLAB_TOOL_PREFIXES: [&str; 3] = ["bot_item_", "bot_memory_", "bot_group_"];

/// Whether `text` names a host-injected bot collaboration tool. Matches the
/// bare name and the common MCP spellings (`mcp__trellis__bot_reply`,
/// `troupe__bot_send`, `mcp_trellis_bot_reply`); an agent's own tool whose
/// name merely contains the words does not match.
fn text_names_host_collab_tool(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    for token in lower.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        if token.is_empty() {
            continue;
        }
        let mut candidates = vec![token];
        if let Some(tail) = token.rsplit("__").next() {
            if tail != token {
                candidates.push(tail);
            }
        }
        // Flattened MCP spelling used by some adapters:
        // `mcp_trellis_bot_reply` / `mcp_troupe_bot_item_add`.
        if token.starts_with("mcp_") || token.starts_with("troupe_") || token.starts_with("trellis_") {
            for (index, _) in token.match_indices('_') {
                let tail = &token[index + 1..];
                if !tail.is_empty() {
                    candidates.push(tail);
                }
            }
        }
        for candidate in candidates {
            if HOST_COLLAB_TOOL_NAMES.contains(&candidate)
                || HOST_COLLAB_TOOL_PREFIXES
                    .iter()
                    .any(|prefix| candidate.starts_with(prefix))
            {
                return true;
            }
        }
    }
    false
}

fn value_names_host_collab_tool(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::String(text) => text_names_host_collab_tool(text),
        serde_json::Value::Array(items) => items.iter().any(value_names_host_collab_tool),
        _ => false,
    }
}

/// The tool-name-bearing fields of a raw input or meta object. Other fields
/// (a message body, a shell command) are never inspected so ordinary content
/// mentioning a bot tool cannot trigger auto-approval.
fn identity_map_names_host_collab_tool(map: &serde_json::Map<String, serde_json::Value>) -> bool {
    map.iter().any(|(key, value)| {
        let key = key.to_ascii_lowercase();
        let names_tool = key == "name"
            || key == "tool"
            || key == "toolname"
            || key == "tool_name"
            || key == "function"
            || key == "mcp"
            || key.contains("tool");
        names_tool && value_names_host_collab_tool(value)
    })
}

fn raw_input_names_host_collab_tool(raw_input: &serde_json::Value) -> bool {
    match raw_input {
        serde_json::Value::String(text) => text_names_host_collab_tool(text),
        serde_json::Value::Object(map) => identity_map_names_host_collab_tool(map),
        _ => false,
    }
}

fn is_host_collab_tool_call(
    tool_call: &ToolCallUpdate,
    seen_title: Option<&str>,
    seen_raw_input: Option<&serde_json::Value>,
) -> bool {
    if tool_call
        .fields
        .title
        .as_deref()
        .is_some_and(text_names_host_collab_tool)
        || seen_title.is_some_and(text_names_host_collab_tool)
    {
        return true;
    }
    if tool_call
        .fields
        .raw_input
        .as_ref()
        .is_some_and(raw_input_names_host_collab_tool)
        || seen_raw_input.is_some_and(raw_input_names_host_collab_tool)
    {
        return true;
    }
    tool_call
        .meta
        .as_ref()
        .is_some_and(identity_map_names_host_collab_tool)
}

/// The host's allow answer to a request that is approved automatically: the
/// agent's allow-once option first, never a mode switch. `allow_always_fallback`
/// is true only for the explicit host full-access tier (an unrestricted bypass
/// the user chose); single-call policies (host accept-edits, host bot tools)
/// must pass false so a request that offers only `allow_always` is never
/// silently escalated into a persistent/broad grant — it falls back to an
/// explicit human approval card instead.
pub(crate) fn auto_allow_outcome(
    options: &[PermissionOption],
    allow_always_fallback: bool,
) -> Option<RequestPermissionOutcome> {
    let allow_always = if allow_always_fallback {
        options
            .iter()
            .find(|o| o.kind == PermissionOptionKind::AllowAlways)
    } else {
        None
    };
    options
        .iter()
        .find(|o| o.kind == PermissionOptionKind::AllowOnce)
        .or(allow_always)
        .map(|option| {
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                option.option_id.clone(),
            ))
        })
}

fn is_file_kind(kind: ToolKind) -> bool {
    matches!(
        kind,
        ToolKind::Read | ToolKind::Search | ToolKind::Edit | ToolKind::Delete | ToolKind::Move
    )
}

/// At least one path, and every one inside `root` and not protected.
fn paths_permitted(root: Option<&Path>, paths: &[&Path]) -> bool {
    let Some(root) = root else {
        return false;
    };
    !paths.is_empty() && paths.iter().all(|path| path_permitted(root, path))
}

fn path_permitted(root: &Path, path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Some(resolved) = resolve(root, path) else {
        return false;
    };
    let Ok(inside) = resolved.strip_prefix(root) else {
        return false;
    };
    inside.components().all(|component| {
        let Component::Normal(name) = component else {
            return true;
        };
        // Case-insensitive file systems (macOS, Windows) open `.Claude` as
        // `.claude`, and Windows drops trailing dots and spaces.
        let name = name
            .to_string_lossy()
            .trim_end_matches(['.', ' '])
            .to_ascii_lowercase();
        !PROTECTED_DIRS.contains(&name.as_str())
            && !PROTECTED_FILES.contains(&name.as_str())
            && !name.starts_with(".env")
    })
}

/// `path` made absolute against `root`, with `.` and `..` folded the way the
/// OS folds them and the deepest existing ancestor canonicalized, so a
/// symlink cannot lead out.
fn resolve(root: &Path, path: &Path) -> Option<PathBuf> {
    let mut resolved = PathBuf::new();
    // After a canonicalize + pop, further consecutive `..` can just pop —
    // the parent of a canonical path stays canonical. Re-canonicalize only
    // after a new component that might be a symlink, so a long `a/../b/../…`
    // chain is linear instead of quadratic in filesystem calls.
    let mut is_canonical = false;
    for component in root.join(path).components() {
        match component {
            Component::ParentDir => {
                // The OS follows a symlink before `..` leaves it.
                if !is_canonical {
                    resolved = canonical_prefix(&resolved)?;
                    is_canonical = true;
                }
                if !resolved.pop() {
                    return None;
                }
            }
            Component::CurDir => {}
            other => {
                resolved.push(other);
                is_canonical = false;
            }
        }
    }
    if is_canonical {
        Some(resolved)
    } else {
        canonical_prefix(&resolved)
    }
}

/// `path` with its deepest existing ancestor canonicalized.
fn canonical_prefix(path: &Path) -> Option<PathBuf> {
    let mut existing = path;
    let mut rest = Vec::new();
    loop {
        if let Ok(canonical) = existing.canonicalize() {
            return Some(rest.iter().rev().fold(canonical, |p, c| p.join(c)));
        }
        rest.push(existing.file_name()?.to_owned());
        existing = existing.parent()?;
    }
}

#[cfg(test)]
#[path = "tool_policy_tests.rs"]
mod tests;
