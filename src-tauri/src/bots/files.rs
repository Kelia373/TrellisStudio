//! The four authored files a bot has, and the containment rule for reaching
//! them.
//!
//! Only these names are addressable: `SOUL.md`, `MEMORY.md`,
//! `memory/<topic>.md` and the shared `USER.md`. The target string comes from
//! a client, so it is parsed into an enum and the path is rebuilt from the
//! parsed parts — a target never reaches the filesystem as raw text, and no
//! parsed part can hold a separator or a `..`.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use parking_lot::Mutex;
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{BotError, MAX_FILE_BYTES, MEMORY_MD, SOUL_MD, USER_MD};

/// Revision returned when the addressed file does not exist yet.
pub const ABSENT_REVISION: &str = "absent";
/// Serializes a bot-file check + write with the memory tools' writes, so two
/// writers cannot both pass the same optimistic-lock check.
static FILE_WRITE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Lower-case hex SHA-256 of a file's bytes, or [`ABSENT_REVISION`] when the
/// file is missing. Used as the optimistic-lock fingerprint on bot files.
fn revision_of(bytes: Option<&[u8]>) -> String {
    let Some(bytes) = bytes else {
        return ABSENT_REVISION.to_string();
    };
    use std::fmt::Write as _;
    Sha256::digest(bytes)
        .iter()
        .fold(String::with_capacity(64), |mut out, byte| {
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// Topic names are one path component: lowercase, digits, `_` and `-`.
const MAX_TOPIC_LEN: usize = 64;

/// A file a client may read or write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileTarget {
    Soul,
    Memory,
    MemoryTopic(String),
    /// The shared profile, at the bot root rather than inside a bot.
    User,
}

impl FileTarget {
    /// Parse the wire name a client sends.
    pub fn parse(raw: &str) -> Result<Self, BotError> {
        let raw = raw.trim();
        match raw {
            SOUL_MD => return Ok(Self::Soul),
            MEMORY_MD => return Ok(Self::Memory),
            USER_MD => return Ok(Self::User),
            _ => {}
        }
        let topic = raw
            .strip_prefix("memory/")
            .and_then(|rest| rest.strip_suffix(".md"))
            .ok_or_else(|| BotError::FileNotAllowed(raw.to_string()))?;
        if topic.is_empty()
            || topic.len() > MAX_TOPIC_LEN
            || !topic
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-')
        {
            return Err(BotError::FileNotAllowed(raw.to_string()));
        }
        Ok(Self::MemoryTopic(topic.to_string()))
    }

    /// The name a reply echoes back.
    #[must_use]
    pub fn wire(&self) -> String {
        match self {
            Self::Soul => SOUL_MD.to_string(),
            Self::Memory => MEMORY_MD.to_string(),
            Self::MemoryTopic(topic) => format!("memory/{topic}.md"),
            Self::User => USER_MD.to_string(),
        }
    }

    /// `USER.md` lives beside the bot directories, not inside one.
    #[must_use]
    pub fn is_global(&self) -> bool {
        matches!(self, Self::User)
    }

    /// The path relative to the bot (or bot-root) directory.
    #[must_use]
    pub fn relative(&self) -> PathBuf {
        match self {
            Self::Soul => PathBuf::from(SOUL_MD),
            Self::Memory => PathBuf::from(MEMORY_MD),
            Self::MemoryTopic(topic) => PathBuf::from("memory").join(format!("{topic}.md")),
            Self::User => PathBuf::from(USER_MD),
        }
    }
}

/// A file as a reply carries it. A missing file is `exists: false` with empty
/// content, so the editor can start from a blank page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotFile {
    pub target: String,
    pub content: String,
    pub exists: bool,
    pub bytes: usize,
    /// Version fingerprint of the bytes on disk (`absent` when missing), for
    /// optimistic-lock writes (`expectedRevision`).
    pub revision: String,
}

/// `root` joined with `relative`, refused unless every component is a plain
/// name: an absolute path, a `..`, or a prefix has no business here even
/// though the parsed targets cannot produce one.
pub(super) fn contained(root: &Path, relative: &Path) -> Result<PathBuf, BotError> {
    if relative
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(BotError::FileNotAllowed(relative.display().to_string()));
    }
    let path = root.join(relative);
    if !path.starts_with(root) {
        return Err(BotError::FileNotAllowed(relative.display().to_string()));
    }
    Ok(path)
}

/// Read `target` from `root`; a missing file reads as empty.
pub(super) fn read(root: &Path, target: &FileTarget) -> Result<BotFile, BotError> {
    let path = contained(root, &target.relative())?;
    match fs::read(&path) {
        Ok(bytes) => {
            if bytes.len() > MAX_FILE_BYTES {
                return Err(BotError::TooLarge);
            }
            let content = String::from_utf8_lossy(&bytes).to_string();
            Ok(BotFile {
                target: target.wire(),
                bytes: bytes.len(),
                exists: true,
                content,
                revision: revision_of(Some(&bytes)),
            })
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BotFile {
            target: target.wire(),
            content: String::new(),
            exists: false,
            bytes: 0,
            revision: ABSENT_REVISION.to_string(),
        }),
        Err(error) => Err(BotError::Io(error.to_string())),
    }
}

/// Write `content` to `target` under `root`, atomically, creating its folder.
pub(super) fn write(root: &Path, target: &FileTarget, content: &str) -> Result<BotFile, BotError> {
    write_checked(root, target, content, None)
}

/// Optimistic-lock write: when `expected_revision` is given, the bytes on
/// disk must still hash to it (or the file must still be absent) or the write
/// is refused with [`BotError::Conflict`] without touching the file. The
/// check and write run under one lock shared by every bot-file write.
pub(super) fn write_checked(
    root: &Path,
    target: &FileTarget,
    content: &str,
    expected_revision: Option<&str>,
) -> Result<BotFile, BotError> {
    if content.len() > MAX_FILE_BYTES {
        return Err(BotError::TooLarge);
    }
    let path = contained(root, &target.relative())?;
    let _guard = FILE_WRITE_LOCK.lock();
    if let Some(expected) = expected_revision {
        let current = match fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(BotError::Io(error.to_string())),
        };
        let current_revision = revision_of(current.as_deref());
        if expected.trim() != current_revision {
            return Err(BotError::Conflict(
                "the file changed since it was read; reload it and try again".to_string(),
            ));
        }
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| BotError::Io(error.to_string()))?;
    }
    crate::acp::atomic_file::replace(&path, content.as_bytes())
        .map_err(|error| BotError::Io(error.to_string()))?;
    Ok(BotFile {
        target: target.wire(),
        content: content.to_string(),
        exists: true,
        bytes: content.len(),
        revision: revision_of(Some(content.as_bytes())),
    })
}

/// Create `target` with `content` only when it is absent, so a re-run never
/// overwrites what the user wrote.
pub(super) fn create_if_missing(
    root: &Path,
    target: &FileTarget,
    content: &str,
) -> Result<bool, BotError> {
    let path = contained(root, &target.relative())?;
    if path.exists() {
        return Ok(false);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| BotError::Io(error.to_string()))?;
    }
    match crate::acp::atomic_file::create_new(&path, content.as_bytes()) {
        Ok(()) => Ok(true),
        // Two saves raced: the other one's file is what the user has.
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(BotError::Io(error.to_string())),
    }
}

/// One `memory/<topic>.md` file, as the panel lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryTopic {
    pub name: String,
    pub bytes: usize,
}

/// One `skills/<name>/SKILL.md`, as the panel lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
    pub bytes: usize,
}

/// A skill's file, for the panel's editor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SkillFile {
    pub name: String,
    pub content: String,
}

/// The topic files under `memory/`. Daily logs (`YYYY-MM-DD.md`) come first in
/// descending date order so the newest day leads, then the named topics in
/// ascending order. A directory is not a topic, and a name the file route
/// would refuse is left out.
pub(super) fn memory_topics(bot_dir: &Path) -> Result<Vec<MemoryTopic>, BotError> {
    let entries = match fs::read_dir(bot_dir.join("memory")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    let mut topics = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| BotError::Io(error.to_string()))?;
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            continue;
        }
        let file = entry.file_name().to_string_lossy().to_string();
        let Some(topic) = file.strip_suffix(".md") else {
            continue;
        };
        if FileTarget::parse(&format!("memory/{topic}.md")).is_err() {
            continue;
        }
        let bytes = entry.metadata().map(|meta| meta.len() as usize).unwrap_or(0);
        topics.push(MemoryTopic {
            name: topic.to_string(),
            bytes,
        });
    }
    topics.sort_by(|left, right| match (is_daily_topic(&left.name), is_daily_topic(&right.name)) {
        (true, true) => right.name.cmp(&left.name),
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        (false, false) => left.name.cmp(&right.name),
    });
    Ok(topics)
}

/// `YYYY-MM-DD`, the daily memory log name (`memory/YYYY-MM-DD.md`).
fn is_daily_topic(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
}

/// A skill directory name is one path component with the same alphabet the
/// topic files use.
pub(super) fn check_skill_name(name: &str) -> Result<String, BotError> {
    let name = name.trim();
    if name.is_empty()
        || name.len() > MAX_TOPIC_LEN
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-')
    {
        return Err(BotError::FileNotAllowed(format!("skill {name:?}")));
    }
    Ok(name.to_string())
}

/// The skills a bot has: directories holding a `SKILL.md`.
pub(super) fn skills(bot_dir: &Path) -> Result<Vec<SkillEntry>, BotError> {
    let entries = match fs::read_dir(bot_dir.join("skills")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| BotError::Io(error.to_string()))?;
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let path = entry.path().join("SKILL.md");
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().to_string();
        found.push(SkillEntry {
            name,
            description: first_prose(&text),
            bytes: text.len(),
        });
    }
    found.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(found)
}

/// The first sentence a `SKILL.md` offers: its frontmatter description, or
/// the first prose line after any frontmatter block.
fn first_prose(text: &str) -> String {
    let mut in_frontmatter = false;
    let mut description: Option<String> = None;
    let mut fallback: Option<String> = None;
    for (index, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if index == 0 && line == "---" {
            in_frontmatter = true;
            continue;
        }
        if in_frontmatter {
            if line == "---" {
                in_frontmatter = false;
                continue;
            }
            if let Some(value) = line.strip_prefix("description:") {
                let value = value.trim().trim_matches('"').trim_matches('\'');
                if !value.is_empty() {
                    description = Some(value.to_string());
                }
            }
            continue;
        }
        if fallback.is_none() && !line.is_empty() && !line.starts_with('#') && line != "---" {
            fallback = Some(line.to_string());
        }
    }
    description
        .or(fallback)
        .unwrap_or_else(|| "No description yet.".to_string())
}

/// Read `skills/<name>/SKILL.md`; a missing file reads as empty.
pub(super) fn read_skill(bot_dir: &Path, name: &str) -> Result<SkillFile, BotError> {
    let name = check_skill_name(name)?;
    let path = contained(bot_dir, &Path::new("skills").join(&name).join("SKILL.md"))?;
    let content = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    if content.len() > MAX_FILE_BYTES {
        return Err(BotError::TooLarge);
    }
    Ok(SkillFile { name, content })
}

/// Write `skills/<name>/SKILL.md`, creating the folder.
pub(super) fn write_skill(
    bot_dir: &Path,
    name: &str,
    content: &str,
) -> Result<SkillFile, BotError> {
    let name = check_skill_name(name)?;
    if content.len() > MAX_FILE_BYTES {
        return Err(BotError::TooLarge);
    }
    let path = contained(bot_dir, &Path::new("skills").join(&name).join("SKILL.md"))?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| BotError::Io(error.to_string()))?;
    }
    crate::acp::atomic_file::replace(&path, content.as_bytes())
        .map_err(|error| BotError::Io(error.to_string()))?;
    Ok(SkillFile {
        name,
        content: content.to_string(),
    })
}
