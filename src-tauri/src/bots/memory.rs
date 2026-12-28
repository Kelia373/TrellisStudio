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
//!
//! A small host-side guard keeps an agent's ordinary file tools from wiping
//! saved history: `.trellis/memory-snapshot.json` records the fact lines last
//! confirmed through the memory tools or an explicit panel save. Before a
//! read, injection or save, a recorded line that vanished without an
//! authorized `bot_memory_forget` is put back and a `log::info` names the
//! count. `bot_memory_forget` and an explicit UI save both move the snapshot,
//! so an intentional deletion is never undone.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::files::FileTarget;
use super::memory_changelog::{self, MemoryActor, MemoryOp};
use super::private_mcp::TRELLIS_DIR;
use super::{BotError, MEMORY_MD, MAX_FILE_BYTES};

/// Serializes every `MEMORY.md` mutation (bot tools, guard, and panel edits),
/// so the body, snapshot and changelog move together.
static MEMORY_MUTATION_LOCK: std::sync::LazyLock<parking_lot::Mutex<()>> =
    std::sync::LazyLock::new(|| parking_lot::Mutex::new(()));

pub(super) fn lock_write() -> parking_lot::MutexGuard<'static, ()> {
    MEMORY_MUTATION_LOCK.lock()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn today_local() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// The hidden snapshot file, relative to the bot directory.
pub const MEMORY_SNAPSHOT_PATH: &str = ".trellis/memory-snapshot.json";
/// The snapshot file's name under [`TRELLIS_DIR`].
const MEMORY_SNAPSHOT_FILE: &str = "memory-snapshot.json";

/// The recorded facts, as complete trimmed `MEMORY.md` lines in file order.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct MemorySnapshot {
    #[serde(default = "snapshot_version")]
    version: u32,
    #[serde(default)]
    lines: Vec<String>,
}

fn snapshot_version() -> u32 {
    1
}

fn snapshot_path(bot_dir: &Path) -> PathBuf {
    bot_dir.join(TRELLIS_DIR).join(MEMORY_SNAPSHOT_FILE)
}

/// The lines the guard treats as facts: trimmed, non-empty and not the
/// template's HTML comment. This matches what the panel counts as memory.
fn fact_lines(body: &str) -> Vec<String> {
    body.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("<!--"))
        .map(str::to_string)
        .collect()
}

/// A fact's identity independent of its date prefix and letter case, so
/// `bot_memory_save` refreshing a line's date does not look like a deletion.
fn fact_key(line: &str) -> String {
    line_payload(line).to_lowercase()
}

/// Read the snapshot; a missing or unreadable snapshot is `None` (the next
/// reconcile re-seeds it from what is on disk).
fn load_snapshot(bot_dir: &Path) -> Option<Vec<String>> {
    let path = snapshot_path(bot_dir);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => {
            log::warn!(
                "[bots] memory snapshot unreadable at {}: {}",
                path.display(),
                error.kind()
            );
            return None;
        }
    };
    match serde_json::from_slice::<MemorySnapshot>(&bytes) {
        Ok(snapshot) => Some(snapshot.lines),
        Err(error) => {
            log::warn!(
                "[bots] memory snapshot ignored at {}: {error}",
                path.display()
            );
            None
        }
    }
}

/// Write the snapshot atomically, creating `.trellis/` when needed.
fn write_snapshot(bot_dir: &Path, lines: &[String]) -> Result<(), BotError> {
    let snapshot = MemorySnapshot {
        version: snapshot_version(),
        lines: lines.to_vec(),
    };
    let bytes = serde_json::to_vec_pretty(&snapshot).map_err(|error| {
        BotError::InvalidInput(format!("could not encode {MEMORY_SNAPSHOT_PATH}: {error}"))
    })?;
    let path = snapshot_path(bot_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| BotError::Io(error.to_string()))?;
    }
    crate::acp::atomic_file::replace(&path, &bytes)
        .map_err(|error| BotError::Io(error.to_string()))?;
    Ok(())
}

/// Reconcile `MEMORY.md` with the snapshot. `restore` decides whether a
/// recorded line that is no longer in the file should be restored (`true`) or
/// was authorized to go (`false`, used by `forget` for lines it will remove).
/// On return both `MEMORY.md` and the snapshot reflect the effective facts.
fn reconcile(bot_dir: &Path, restore: impl Fn(&str) -> bool) -> Result<(), BotError> {
    let path = bot_dir.join(MEMORY_MD);
    let mut existing = match fs::read_to_string(&path) {
        Ok(text) => Some(text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    let snapshot = load_snapshot(bot_dir);
    let current = fact_lines(existing.as_deref().unwrap_or_default());

    if let Some(recorded) = &snapshot {
        let keys: std::collections::HashSet<String> =
            current.iter().map(|line| fact_key(line)).collect();
        let missing: Vec<String> = recorded
            .iter()
            .map(|line| line.trim())
            .filter(|line| !line.is_empty())
            .filter(|line| !keys.contains(&fact_key(line)))
            .filter(|line| restore(line))
            .map(str::to_string)
            .collect();
        if !missing.is_empty() {
            let mut body = existing.take().unwrap_or_default();
            if !body.is_empty() && !body.ends_with('\n') {
                body.push('\n');
            }
            let mut restored = 0usize;
            for line in &missing {
                if body.lines().any(|present| present.trim() == line) {
                    continue;
                }
                body.push_str(line);
                body.push('\n');
                restored += 1;
            }
            if restored > 0 {
                write_body(&path, &body)?;
                log::info!(
                    "[bots] restored {restored} removed MEMORY.md line(s) in {}",
                    bot_dir.display()
                );
            }
            existing = Some(body);
        }
    }

    let after = fact_lines(existing.as_deref().unwrap_or_default());
    let snapshot_differs = match &snapshot {
        Some(lines) => lines != &after,
        None => !after.is_empty(),
    };
    if snapshot_differs {
        write_snapshot(bot_dir, &after)?;
    }
    Ok(())
}

/// Best-effort guard before a `MEMORY.md` read or injection. Never fails the
/// caller: a snapshot that cannot be written logs a warning and the file on
/// disk is still read as usual.
pub fn guard(bot_dir: &Path) {
    if let Err(error) = reconcile(bot_dir, |_| true) {
        log::warn!(
            "[bots] memory guard skipped for {}: {}",
            bot_dir.display(),
            error.code()
        );
    }
}

/// Move the snapshot to `body`: an explicit panel save of `MEMORY.md` makes
/// the written lines the new truth, so anything the user removed is never
/// restored.
pub fn sync_snapshot(bot_dir: &Path, body: &str) -> Result<(), BotError> {
    write_snapshot(bot_dir, &fact_lines(body))
}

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

/// Trim and validate one fact line: non-empty, within the length cap, and
/// never something that looks like a provider credential.
pub(super) fn validate_fact(fact: &str) -> Result<String, BotError> {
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
    Ok(fact.to_string())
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
    save_for_actor(
        bot_dir,
        fact,
        topic,
        detail,
        date,
        MemoryActor::Bot,
        now_ms(),
    )
}

/// The shared save path for bot tools and owner edits. It writes the fact,
/// the snapshot, the daily log (when asked) and the matching changelog record
/// under one lock.
pub(super) fn save_for_actor(
    bot_dir: &Path,
    fact: &str,
    topic: Option<&str>,
    detail: Option<&str>,
    date: &str,
    actor: MemoryActor,
    created_at: i64,
) -> Result<MemorySave, BotError> {
    let _guard = lock_write();
    if !is_date(date) {
        return Err(BotError::InvalidInput(
            "a memory line needs a YYYY-MM-DD date".into(),
        ));
    }
    let fact = validate_fact(fact)?;

    guard(bot_dir);
    let path = bot_dir.join(MEMORY_MD);
    let existing = fs::read_to_string(&path).unwrap_or_default();
    let previous_content = existing
        .lines()
        .find(|line| line_payload(line).eq_ignore_ascii_case(&fact))
        .map(line_payload);
    let (body, appended) = upsert_line(&existing, &fact, date);
    write_body(&path, &body)?;
    sync_snapshot(bot_dir, &body)?;
    append_daily_fact(bot_dir, &fact, date)?;

    let line = body
        .lines()
        .find(|line| line_payload(line).eq_ignore_ascii_case(&fact))
        .unwrap_or("")
        .to_string();
    if appended {
        memory_changelog::append(
            bot_dir,
            MemoryOp::Add,
            &fact,
            None,
            actor,
            created_at,
            date,
        )?;
    } else if previous_content.is_some_and(|previous| previous != fact.as_str()) {
        memory_changelog::append(
            bot_dir,
            MemoryOp::Edit,
            &fact,
            previous_content,
            actor,
            created_at,
            date,
        )?;
    }

    let topic = match topic.map(str::trim).filter(|topic| !topic.is_empty()) {
        Some(topic) => {
            let target = FileTarget::parse(&format!("memory/{topic}.md"))?;
            append_topic(bot_dir, &target, date, detail.unwrap_or(&fact))?;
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
    forget_for_actor(
        bot_dir,
        needle,
        MemoryActor::Bot,
        &today_local(),
        now_ms(),
    )
}

/// Shared forget path for the bot tool and the owner's single-entry delete.
/// Every removed fact is recorded as a `forget` changelog entry.
pub(super) fn forget_for_actor(
    bot_dir: &Path,
    needle: &str,
    actor: MemoryActor,
    date: &str,
    created_at: i64,
) -> Result<usize, BotError> {
    let _guard = lock_write();
    let needle = needle.trim();
    if needle.chars().count() < MIN_FORGET_CHARS {
        return Err(BotError::InvalidInput(format!(
            "a memory search needs at least {MIN_FORGET_CHARS} characters"
        )));
    }
    let needle = needle.to_lowercase();
    // Forget is the authorized way to remove history: recorded lines matching
    // the needle are allowed to stay gone; any other vanished line is restored
    // first so a forget never silently blesses an accidental wipe.
    reconcile(bot_dir, |line| !line_payload(line).to_lowercase().contains(&needle))?;
    let path = bot_dir.join(MEMORY_MD);
    let existing = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            sync_snapshot(bot_dir, "")?;
            return Ok(0);
        }
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    let mut removed = 0usize;
    let mut removed_contents = Vec::new();
    let mut kept = String::with_capacity(existing.len());
    for line in existing.lines() {
        if line_payload(line).to_lowercase().contains(&needle) {
            removed += 1;
            removed_contents.push(line_payload(line).to_string());
            continue;
        }
        kept.push_str(line);
        kept.push('\n');
    }
    if removed > 0 {
        write_body(&path, &kept)?;
        sync_snapshot(bot_dir, &kept)?;
        for (index, content) in removed_contents.iter().enumerate() {
            memory_changelog::append(
                bot_dir,
                MemoryOp::Forget,
                content,
                None,
                actor,
                created_at + i64::try_from(index).unwrap_or(0),
                date,
            )?;
        }
    }
    Ok(removed)
}

/// The text of a line without its date prefix, or the whole line when it has
/// none (a heading, a comment).
pub(super) fn line_payload(line: &str) -> &str {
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

/// Keep the dated daily log in sync with the `MEMORY.md` index. Re-saving the
/// same fact on the same day is a no-op rather than a duplicate line.
fn append_daily_fact(bot_dir: &Path, fact: &str, date: &str) -> Result<(), BotError> {
    let dir = bot_dir.join("memory");
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{date}.md"));
    let existing = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    let line = format!("- {date} | {fact}");
    if existing.lines().any(|existing| existing.trim() == line) {
        return Ok(());
    }
    let mut body = existing;
    if !body.is_empty() && !body.ends_with('\n') {
        body.push('\n');
    }
    body.push_str(&line);
    body.push('\n');
    write_body(&path, &body)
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

pub(super) fn write_body(path: &Path, body: &str) -> Result<(), BotError> {
    if body.len() > MAX_FILE_BYTES {
        return Err(BotError::TooLarge);
    }
    crate::acp::atomic_file::replace(path, body.as_bytes())
        .map_err(|error| BotError::Io(error.to_string()))
}

/// `YYYY-MM-DD`, digits and dashes only.
pub(super) fn is_date(text: &str) -> bool {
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
