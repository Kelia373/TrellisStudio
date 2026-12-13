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

use serde::Serialize;

use super::{BotError, MAX_FILE_BYTES, MEMORY_MD, SOUL_MD, USER_MD};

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
            })
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BotFile {
            target: target.wire(),
            content: String::new(),
            exists: false,
            bytes: 0,
        }),
        Err(error) => Err(BotError::Io(error.to_string())),
    }
}

/// Write `content` to `target` under `root`, atomically, creating its folder.
pub(super) fn write(root: &Path, target: &FileTarget, content: &str) -> Result<BotFile, BotError> {
    if content.len() > MAX_FILE_BYTES {
        return Err(BotError::TooLarge);
    }
    let path = contained(root, &target.relative())?;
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
