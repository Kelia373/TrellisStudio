//! Closing-line archival: append one dated line to
//! `<bot_dir>/memory/YYYY-MM-DD.md` for every closed item, and keep the
//! historical monthly line in `<bot_dir>/memory/journal/YYYY-MM.md` for done
//! items. `MEMORY.md` is never touched here.

use std::fs;
use std::path::Path;

use super::types::{BotItem, ItemError, ItemStatus};

/// Append the closing line of `item` to the bot's daily memory file (and, for
/// done items, the monthly journal). `now_ms` is converted to a UTC date so
/// the file and line are deterministic.
pub(super) fn archive_closed(
    bots_root: &Path,
    slug: &str,
    item: &BotItem,
    status: ItemStatus,
    now_ms: i64,
) -> Result<(), ItemError> {
    let Some(now) = chrono::DateTime::from_timestamp_millis(now_ms) else {
        return Err(ItemError::InvalidInput(
            "the close timestamp is out of range".to_string(),
        ));
    };
    let date = now.format("%Y-%m-%d").to_string();
    let memory_dir = bots_root.join(slug).join("memory");
    fs::create_dir_all(&memory_dir)?;
    let title = single_line(&item.title);
    let daily_path = memory_dir.join(format!("{date}.md"));
    let daily_line = format!(
        "- {date} | item #{} | {} | {}",
        item.id,
        status.as_str(),
        title
    );
    append_atomic_line(&daily_path, &daily_line)?;

    if status != ItemStatus::Done {
        return Ok(());
    }
    let month = now.format("%Y-%m").to_string();
    let dir = memory_dir.join("journal");
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{month}.md"));
    let detail = item.done_means.trim();
    let line = if detail.is_empty() {
        format!("- {date}: done: {}", item.title.trim())
    } else {
        format!("- {date}: done: {} ({detail})", item.title.trim())
    };
    append_atomic_line(&path, &line)?;
    Ok(())
}

fn single_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn append_atomic_line(path: &Path, line: &str) -> Result<(), ItemError> {
    let existing = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(ItemError::Io(error.to_string())),
    };
    if existing.lines().any(|existing| existing.trim() == line.trim()) {
        return Ok(());
    }
    let mut body = existing;
    if !body.is_empty() && !body.ends_with('\n') {
        body.push('\n');
    }
    body.push_str(line.trim_end());
    body.push('\n');
    crate::acp::atomic_file::replace(path, body.as_bytes())
        .map_err(|error| ItemError::Io(error.to_string()))?;
    Ok(())
}
