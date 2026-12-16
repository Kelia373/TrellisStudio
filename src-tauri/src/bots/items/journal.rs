//! Closing-line archival: append one dated line to
//! `<app_data>/bots/<slug>/memory/journal/YYYY-MM.md` atomically, leaving
//! `MEMORY.md` untouched.

use std::fs;
use std::path::Path;

use super::types::{BotItem, ItemError};

/// Append the closing line of `item` to the bot's monthly journal. `now_ms`
/// is converted to a UTC date so the file and line are deterministic.
pub(super) fn archive_done(
    bots_root: &Path,
    slug: &str,
    item: &BotItem,
    now_ms: i64,
) -> Result<(), ItemError> {
    let Some(now) = chrono::DateTime::from_timestamp_millis(now_ms) else {
        return Err(ItemError::InvalidInput(
            "the close timestamp is out of range".to_string(),
        ));
    };
    let date = now.format("%Y-%m-%d").to_string();
    let month = now.format("%Y-%m").to_string();
    let dir = bots_root.join(slug).join("memory").join("journal");
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{month}.md"));
    let existing = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(ItemError::Io(error.to_string())),
    };
    let mut body = existing;
    if !body.is_empty() && !body.ends_with('\n') {
        body.push('\n');
    }
    let detail = item.done_means.trim();
    let line = if detail.is_empty() {
        format!("- {date}: done: {}", item.title.trim())
    } else {
        format!("- {date}: done: {} ({detail})", item.title.trim())
    };
    body.push_str(&line);
    body.push('\n');
    crate::acp::atomic_file::replace(&path, body.as_bytes())
        .map_err(|error| ItemError::Io(error.to_string()))?;
    Ok(())
}
