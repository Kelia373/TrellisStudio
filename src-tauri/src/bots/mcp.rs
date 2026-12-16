//! The bot MCP posture shared by every session transport.
//!
//! A bot either inherits the servers a normal chat gets (`inherit`) or keeps
//! exactly the servers it selected (`isolated`). An isolated bot with an empty
//! selection gets zero external MCP servers — never the host default list. The
//! same pure selection is used for the ACP `session/new` payload and for the
//! OpenCode overlay's generated config, so all engines (Antigravity, Claude,
//! Codex, OpenCode) obey the same manifest.

use std::collections::HashSet;

use serde_json::Value;

use super::McpMode;

/// Filter `entries` through a bot's MCP posture.
///
/// `Inherit` returns `None`: the caller keeps whatever the session would get.
/// `Isolated` returns `Some(selected)` — possibly empty — in input order, so
/// an empty selection means no external servers at all.
#[must_use]
pub fn select_entries<'a, T: ?Sized>(
    mode: McpMode,
    server_ids: &[String],
    entries: impl IntoIterator<Item = &'a T>,
    id_of: impl Fn(&'a T) -> Option<&'a str>,
) -> Option<Vec<&'a T>> {
    match mode {
        McpMode::Inherit => None,
        McpMode::Isolated => Some(
            entries
                .into_iter()
                .filter(|entry| {
                    id_of(entry).is_some_and(|id| server_ids.iter().any(|wanted| wanted.trim() == id.trim()))
                })
                .collect(),
        ),
    }
}

/// Filter the host's stored MCP registry entries (`{ id, name, ... }`) through
/// the bot's posture. Unknown ids are skipped: a deleted server never fails a
/// bot chat.
#[must_use]
pub fn select_stored_entries<'a>(
    mode: McpMode,
    server_ids: &[String],
    entries: &'a [Value],
) -> Option<Vec<&'a Value>> {
    select_entries(mode, server_ids, entries.iter(), |entry| {
        entry.get("id").and_then(Value::as_str)
    })
}

/// The wire-server names allowed for an isolated bot, or `None` when the bot
/// inherits everything. Selected ids themselves are included as names so a
/// host without a stored registry (or a server whose wire name equals the id)
/// still filters correctly, and registry entries map ids to display names.
#[must_use]
pub fn allowed_wire_names(
    mode: McpMode,
    server_ids: &[String],
    entries: &[Value],
) -> Option<HashSet<String>> {
    select_stored_entries(mode, server_ids, entries).map(|selected| {
        let mut allowed: HashSet<String> = server_ids
            .iter()
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .collect();
        for entry in selected {
            if let Some(id) = entry.get("id").and_then(Value::as_str) {
                allowed.insert(id.trim().to_string());
            }
            if let Some(name) = entry.get("name").and_then(Value::as_str) {
                allowed.insert(name.trim().to_string());
            }
        }
        allowed
    })
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;
