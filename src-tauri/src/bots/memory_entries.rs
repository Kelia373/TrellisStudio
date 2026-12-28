//! Structured view and single-entry edits over `MEMORY.md`.
//!
//! `MEMORY.md` stays the only text source of truth. The parser recognizes a
//! dated fact line with or without a leading `-` and an optional `HH:mm`
//! time, ignores comments/headings, and gives each line a deterministic id so
//! the panel can edit/delete one row without replacing the whole file.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::memory;
use super::memory_changelog::{self, MemoryActor, MemoryOp};
use super::{BotError, MEMORY_MD};

/// One structured `MEMORY.md` fact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotMemoryEntry {
    /// Deterministic line identifier, stable across reads.
    pub id: String,
    /// Zero-based line index in the full `MEMORY.md` file.
    pub line_index: usize,
    /// `YYYY-MM-DD`.
    pub date: String,
    /// `HH:mm` when the line carries a time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<String>,
    /// The fact text without its date/time prefix.
    pub content: String,
    /// The original file line, untouched.
    pub raw_line: String,
}

/// Result of deleting one structured memory entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotMemoryDeleted {
    pub deleted: bool,
}

/// The local absolute path of the bot's `MEMORY.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotMemoryFile {
    pub path: String,
}

#[derive(Debug, Clone)]
struct ParsedLine {
    date: String,
    time: Option<String>,
    content: String,
    dashed: bool,
}

/// Parse one line into a dated fact. Comments, headings and other prose yield
/// `None`.
fn parse_line(raw: &str) -> Option<ParsedLine> {
    let trimmed_start = raw.trim_start();
    let trimmed = trimmed_start.trim_end();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("<!--") {
        return None;
    }
    let (dashed, rest) = if let Some(rest) = trimmed.strip_prefix('-') {
        if rest.starts_with(char::is_whitespace) {
            (true, rest.trim_start())
        } else {
            (false, trimmed)
        }
    } else {
        (false, trimmed)
    };
    let (date, after_date) = split_date(rest)?;
    let (time, after_time) = split_time(after_date.trim_start());
    let content = after_time.trim();
    if content.is_empty() {
        return None;
    }
    Some(ParsedLine {
        date: date.to_string(),
        time,
        content: content.to_string(),
        dashed,
    })
}

fn split_date(text: &str) -> Option<(&str, &str)> {
    let date = text.get(..10)?;
    if !memory::is_date(date) {
        return None;
    }
    let rest = &text[10..];
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    Some((date, rest))
}

fn split_time(text: &str) -> (Option<String>, &str) {
    let Some(token) = text.get(..5) else {
        return (None, text);
    };
    let bytes = token.as_bytes();
    let is_time = bytes.len() == 5
        && bytes[0].is_ascii_digit()
        && bytes[1].is_ascii_digit()
        && bytes[2] == b':'
        && bytes[3].is_ascii_digit()
        && bytes[4].is_ascii_digit();
    if !is_time {
        return (None, text);
    }
    let rest = &text[5..];
    match rest.chars().next() {
        None => (Some(token.to_string()), ""),
        Some(ch) if ch.is_whitespace() => (Some(token.to_string()), rest),
        _ => (None, text),
    }
}

fn line_prefix(parsed: &ParsedLine) -> String {
    let mut prefix = String::new();
    if parsed.dashed {
        prefix.push_str("- ");
    }
    prefix.push_str(&parsed.date);
    if let Some(time) = &parsed.time {
        prefix.push(' ');
        prefix.push_str(time);
    }
    prefix.push(' ');
    prefix
}

/// Stable FNV-1a 64-bit fingerprint of a raw line.
fn line_hash(raw: &str) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in raw.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn parse_entries(body: &str) -> Vec<BotMemoryEntry> {
    let mut entries = Vec::new();
    let mut in_comment = false;
    let mut occurrences: std::collections::HashMap<u64, usize> = std::collections::HashMap::new();
    for (line_index, raw_line) in body.lines().enumerate() {
        let trimmed = raw_line.trim_start();
        if in_comment {
            if trimmed.contains("-->") {
                in_comment = false;
            }
            continue;
        }
        if trimmed.starts_with("<!--") {
            if !trimmed.contains("-->") {
                in_comment = true;
            }
            continue;
        }
        let Some(parsed) = parse_line(raw_line) else {
            continue;
        };
        let hash = line_hash(raw_line.trim_end());
        let occurrence = occurrences.entry(hash).or_insert(0);
        let id = format!("mem-{hash:016x}-{occurrence}");
        *occurrence += 1;
        entries.push(BotMemoryEntry {
            id,
            line_index,
            date: parsed.date,
            time: parsed.time,
            content: parsed.content,
            raw_line: raw_line.to_string(),
        });
    }
    entries
}

/// All structured facts currently in `MEMORY.md`.
pub fn list(bot_dir: &Path) -> Result<Vec<BotMemoryEntry>, BotError> {
    memory::guard(bot_dir);
    let body = read_memory(bot_dir)?;
    let entries = parse_entries(&body);
    log::debug!(
        "[bots::memory] entries listed bot={} count={}",
        bot_label(bot_dir),
        entries.len()
    );
    Ok(entries)
}

/// Add one fact to `MEMORY.md` (using the same guard/validation/snapshot path
/// as the bot's own `bot_memory_save`) and record an `add` (or `edit` when an
/// existing fact's line changed) in the changelog.
pub fn add(
    bot_dir: &Path,
    content: &str,
    actor: MemoryActor,
    date: &str,
    now_ms: i64,
) -> Result<BotMemoryEntry, BotError> {
    let saved = memory::save_for_actor(bot_dir, content, None, None, date, actor, now_ms)?;
    let body = read_memory(bot_dir)?;
    let entry = parse_entries(&body)
        .into_iter()
        .find(|entry| entry.raw_line.trim() == saved.line.trim())
        .ok_or_else(|| BotError::Io("the saved memory line could not be read back".to_string()))?;
    log::info!(
        "[bots::memory] entry added bot={} actor={actor:?} date={date} chars={}",
        bot_label(bot_dir),
        content.chars().count()
    );
    Ok(entry)
}

/// Edit one fact by its stable id. The line keeps its date/time prefix and
/// position; an `edit` entry is appended to the changelog.
pub fn update(
    bot_dir: &Path,
    id: &str,
    content: &str,
    actor: MemoryActor,
    date: &str,
    now_ms: i64,
) -> Result<BotMemoryEntry, BotError> {
    let _guard = memory::lock_write();
    let content = memory::validate_fact(content)?;
    memory::guard(bot_dir);
    let body = read_memory(bot_dir)?;
    let entries = parse_entries(&body);
    let entry = entries
        .iter()
        .find(|entry| entry.id == id)
        .ok_or_else(|| BotError::NotFound(format!("memory entry {id}")))?;
    let mut lines: Vec<String> = body.lines().map(str::to_string).collect();
    let parsed = parse_line(entry.raw_line.trim())
        .ok_or_else(|| BotError::InvalidInput("memory entry is no longer a dated fact".to_string()))?;
    let new_line = format!("{}{}", line_prefix(&parsed), content);
    if lines.get(entry.line_index).is_none() {
        return Err(BotError::NotFound(format!("memory entry {id}")));
    }
    lines[entry.line_index] = new_line;
    let next = join_lines(&lines);
    memory::write_body(&bot_dir.join(MEMORY_MD), &next)?;
    memory::sync_snapshot(bot_dir, &next)?;
    memory_changelog::append(
        bot_dir,
        MemoryOp::Edit,
        &content,
        Some(&entry.content),
        actor,
        now_ms,
        date,
    )?;
    let updated = parse_entries(&next)
        .into_iter()
        .find(|candidate| candidate.line_index == entry.line_index)
        .ok_or_else(|| BotError::Io("the edited memory line could not be read back".to_string()))?;
    log::info!(
        "[bots::memory] entry edited bot={} id={id} actor={actor:?} date={date} chars={}",
        bot_label(bot_dir),
        content.chars().count()
    );
    Ok(updated)
}

/// Delete one fact by its stable id. A missing id is `Ok(false)`; a real
/// deletion appends a `forget` entry and returns `Ok(true)`.
pub fn delete(
    bot_dir: &Path,
    id: &str,
    actor: MemoryActor,
    date: &str,
    now_ms: i64,
) -> Result<bool, BotError> {
    let _guard = memory::lock_write();
    memory::guard(bot_dir);
    let body = match fs::read_to_string(bot_dir.join(MEMORY_MD)) {
        Ok(body) => body,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    let entries = parse_entries(&body);
    let Some(entry) = entries.iter().find(|entry| entry.id == id) else {
        return Ok(false);
    };
    let mut lines: Vec<String> = body.lines().map(str::to_string).collect();
    if entry.line_index >= lines.len() {
        return Ok(false);
    }
    lines.remove(entry.line_index);
    let next = join_lines(&lines);
    memory::write_body(&bot_dir.join(MEMORY_MD), &next)?;
    memory::sync_snapshot(bot_dir, &next)?;
    memory_changelog::append(
        bot_dir,
        MemoryOp::Forget,
        &entry.content,
        None,
        actor,
        now_ms,
        date,
    )?;
    log::info!(
        "[bots::memory] entry forgotten bot={} id={id} actor={actor:?} date={date}",
        bot_label(bot_dir)
    );
    Ok(true)
}

/// Absolute path of `<bot_dir>/MEMORY.md`.
#[must_use]
pub fn file_path(bot_dir: &Path) -> std::path::PathBuf {
    let path = bot_dir.join(MEMORY_MD);
    if path.is_absolute() {
        path
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(&path))
            .unwrap_or(path)
    }
}

fn bot_label(bot_dir: &Path) -> String {
    bot_dir
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("unknown")
        .to_string()
}

fn read_memory(bot_dir: &Path) -> Result<String, BotError> {
    match fs::read_to_string(bot_dir.join(MEMORY_MD)) {
        Ok(body) => Ok(body),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => {
            log::warn!(
                "[bots::memory] read failed bot={} error={error}",
                bot_label(bot_dir)
            );
            Err(BotError::Io(error.to_string()))
        }
    }
}

fn join_lines(lines: &[String]) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let mut body = lines.join("\n");
    body.push('\n');
    body
}

#[cfg(test)]
#[path = "memory_entries_tests.rs"]
mod tests;
