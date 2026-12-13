//! The `MEMORY.md` index the bot edits through the host's memory tools.
//!
//! One fact per line, prefixed with the date it was written. The tools are
//! deliberately additive: `bot_memory_save` appends a line (or refreshes the
//! date of one that already says the same thing), and `bot_memory_forget`
//! removes matching lines. Neither rewrites the file from a model-supplied
//! body, so an agent cannot drop history it did not mean to.
//!
//! Two refusals keep the index useful: an empty fact is rejected, and a line
//! that looks like a credential is rejected with a pointer at the vault — a
//! memory file is not a secret store and must not become one by accident.

use std::fs;
use std::path::Path;

use serde::Serialize;

use super::files::FileTarget;
use super::{BotError, MEMORY_MD, MAX_FILE_BYTES};

/// The longest fact one line may hold, in characters.
pub const MAX_FACT_CHARS: usize = 500;

/// The shortest `needle` `forget` accepts: one letter would remove history a
/// caller did not name.
pub const MIN_FORGET_CHARS: usize = 3;

/// What a save did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemorySave {
    /// The line as it now reads, date included.
    pub line: String,
    /// `false` when the same fact was already there and only its date moved.
    pub appended: bool,
    /// The `memory/<topic>.md` file the detail went to, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
}

/// Append `fact` to the bot's `MEMORY.md`, or refresh the date of the line
/// that already says it. `date` is `YYYY-MM-DD`; the caller passes the day.
pub fn save(
    bot_dir: &Path,
    fact: &str,
    topic: Option<&str>,
    detail: Option<&str>,
    date: &str,
) -> Result<MemorySave, BotError> {
    if !is_date(date) {
        return Err(BotError::InvalidInput(
            "a memory line needs a YYYY-MM-DD date".into(),
        ));
    }
    let fact = fact.trim();
    if fact.is_empty() {
        return Err(BotError::InvalidInput("a memory line needs a fact".into()));
    }
    if fact.chars().count() > MAX_FACT_CHARS {
        return Err(BotError::InvalidInput(format!(
            "a memory line holds at most {MAX_FACT_CHARS} characters"
        )));
    }
    if looks_like_secret(fact) {
        return Err(BotError::InvalidInput(
            "that looks like a credential: store it in the host vault, not in memory".into(),
        ));
    }

    let path = bot_dir.join(MEMORY_MD);
    let existing = fs::read_to_string(&path).unwrap_or_default();
    let (body, appended) = upsert_line(&existing, fact, date);
    write_body(&path, &body)?;

    let line = body
        .lines()
        .find(|line| line_payload(line).eq_ignore_ascii_case(fact))
        .unwrap_or("")
        .to_string();

    let topic = match topic.map(str::trim).filter(|topic| !topic.is_empty()) {
        Some(topic) => {
            let target = FileTarget::parse(&format!("memory/{topic}.md"))?;
            append_topic(bot_dir, &target, date, detail.unwrap_or(fact))?;
            Some(target.wire())
        }
        None => None,
    };

    Ok(MemorySave {
        line,
        appended,
        topic,
    })
}

/// Remove every `MEMORY.md` line whose text contains `needle`, and report how
/// many went. A needle that matches nothing changes nothing.
pub fn forget(bot_dir: &Path, needle: &str) -> Result<usize, BotError> {
    let needle = needle.trim();
    if needle.chars().count() < MIN_FORGET_CHARS {
        return Err(BotError::InvalidInput(format!(
            "a memory search needs at least {MIN_FORGET_CHARS} characters"
        )));
    }
    let path = bot_dir.join(MEMORY_MD);
    let existing = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    let needle = needle.to_lowercase();
    let mut removed = 0;
    let mut kept = String::with_capacity(existing.len());
    for line in existing.lines() {
        if line_payload(line).to_lowercase().contains(&needle) {
            removed += 1;
            continue;
        }
        kept.push_str(line);
        kept.push('\n');
    }
    if removed > 0 {
        write_body(&path, &kept)?;
    }
    Ok(removed)
}

/// The text of a line without its date prefix, or the whole line when it has
/// none (a heading, a comment).
fn line_payload(line: &str) -> &str {
    match line.split_once(' ') {
        Some((prefix, rest)) if is_date(prefix) => rest.trim(),
        _ => line.trim(),
    }
}

/// The file with `fact` present once: the existing line's date moves forward,
/// otherwise the fact is appended after the last non-empty line.
fn upsert_line(existing: &str, fact: &str, date: &str) -> (String, bool) {
    let mut body = String::with_capacity(existing.len() + fact.len() + 12);
    let mut appended = true;
    for line in existing.lines() {
        if line_payload(line).eq_ignore_ascii_case(fact) {
            appended = false;
            body.push_str(&format!("{date} {fact}\n"));
            continue;
        }
        body.push_str(line);
        body.push('\n');
    }
    if appended {
        if !body.is_empty() && !body.ends_with('\n') {
            body.push('\n');
        }
        body.push_str(&format!("{date} {fact}\n"));
    }
    (body, appended)
}

fn append_topic(
    bot_dir: &Path,
    target: &FileTarget,
    date: &str,
    detail: &str,
) -> Result<(), BotError> {
    let current = super::files::read(bot_dir, target)?.content;
    let mut body = current;
    if !body.is_empty() && !body.ends_with('\n') {
        body.push('\n');
    }
    if !body.is_empty() {
        body.push('\n');
    }
    body.push_str(&format!("## {date}\n\n{}\n", detail.trim()));
    if body.len() > MAX_FILE_BYTES {
        return Err(BotError::TooLarge);
    }
    super::files::write(bot_dir, target, &body)?;
    Ok(())
}

fn write_body(path: &Path, body: &str) -> Result<(), BotError> {
    if body.len() > MAX_FILE_BYTES {
        return Err(BotError::TooLarge);
    }
    crate::acp::atomic_file::replace(path, body.as_bytes())
        .map_err(|error| BotError::Io(error.to_string()))
}

/// `YYYY-MM-DD`, digits and dashes only.
fn is_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
}

/// A line that carries what looks like a provider credential. Conservative:
/// a known prefix at length, or a long unbroken alphanumeric run, which in
/// practice is a token rather than prose.
fn looks_like_secret(text: &str) -> bool {
    const PREFIXES: [&str; 8] = [
        "sk-",
        "sk_",
        "ghp_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "akia",
        "aiza",
    ];
    text.split_whitespace().any(|token| {
        let token = token
            .trim_matches(|character: char| !character.is_ascii_alphanumeric() && character != '-' && character != '_')
            .to_lowercase();
        if token.len() < 20 {
            return false;
        }
        PREFIXES.iter().any(|prefix| token.starts_with(prefix))
            || (token.len() >= 32 && token.bytes().all(|byte| byte.is_ascii_alphanumeric()))
    })
}
