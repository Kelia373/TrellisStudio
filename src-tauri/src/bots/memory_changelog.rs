//! Durable change log for a bot's `MEMORY.md` edits.
//!
//! One JSON object per line under `<bot_dir>/memory/.changelog.jsonl`. The
//! file is append-only; reads return the entries newest-first by `createdAt`
//! so the owner can see what changed without parsing `MEMORY.md` itself.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::BotError;

pub const CHANGELOG_DIR: &str = "memory";
pub const CHANGELOG_FILE: &str = ".changelog.jsonl";

/// What a memory change did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum MemoryOp {
    Add,
    Forget,
    Edit,
}

/// Who made the change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum MemoryActor {
    Bot,
    Owner,
}

/// One persisted change-log record, in the renderer's camelCase shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotMemoryChangelogEntry {
    pub id: String,
    pub op: MemoryOp,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_content: Option<String>,
    pub actor: MemoryActor,
    pub created_at: i64,
    pub date: String,
}

/// `<bot_dir>/memory/.changelog.jsonl`.
#[must_use]
pub fn path(bot_dir: &Path) -> PathBuf {
    bot_dir.join(CHANGELOG_DIR).join(CHANGELOG_FILE)
}

/// Append one change record. Creates `<bot_dir>/memory/` on first use.
pub fn append(
    bot_dir: &Path,
    op: MemoryOp,
    content: &str,
    previous_content: Option<&str>,
    actor: MemoryActor,
    created_at: i64,
    date: &str,
) -> Result<BotMemoryChangelogEntry, BotError> {
    let entry = BotMemoryChangelogEntry {
        id: format!("chg-{}", uuid::Uuid::new_v4()),
        op,
        content: content.to_string(),
        previous_content: previous_content.map(str::to_string),
        actor,
        created_at,
        date: date.to_string(),
    };
    let path = path(bot_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| BotError::Io(error.to_string()))?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| BotError::Io(error.to_string()))?;
    let line = serde_json::to_vec(&entry).map_err(|error| {
        BotError::InvalidInput(format!("could not encode memory changelog: {error}"))
    })?;
    file.write_all(&line)
        .and_then(|_| file.write_all(b"\n"))
        .map_err(|error| BotError::Io(error.to_string()))?;
    log::info!(
        "[bots::memory] changelog appended bot={} op={op:?} actor={actor:?} chars={} previous={}",
        bot_dir
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("unknown"),
        content.chars().count(),
        previous_content.is_some()
    );
    Ok(entry)
}

/// Read the change log newest-first. A missing file is empty; malformed
/// historical lines are skipped so one bad line never hides the rest.
pub fn list(bot_dir: &Path) -> Result<Vec<BotMemoryChangelogEntry>, BotError> {
    let path = path(bot_dir);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    let mut indexed: Vec<(usize, BotMemoryChangelogEntry)> = text
        .lines()
        .enumerate()
        .filter_map(|(index, line)| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            match serde_json::from_str::<BotMemoryChangelogEntry>(trimmed) {
                Ok(entry) => Some((index, entry)),
                Err(error) => {
                    log::warn!(
                        "[bots::memory] ignored malformed changelog line {}: {error}",
                        index + 1
                    );
                    None
                }
            }
        })
        .collect();
    indexed.sort_by(|(left_index, left), (right_index, right)| {
        right
            .created_at
            .cmp(&left.created_at)
            .then_with(|| right_index.cmp(left_index))
    });
    Ok(indexed.into_iter().map(|(_, entry)| entry).collect())
}
