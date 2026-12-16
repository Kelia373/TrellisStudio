//! Bots: the engine-agnostic assets one persona runs on.
//!
//! A bot is a directory under `<app_data>/bots/<slug>/` and nothing else. The
//! files split in two, and the split is the contract:
//!
//! - **The user owns** `SOUL.md` (the single source of how the bot works),
//!   `MEMORY.md` plus `memory/<topic>.md` (notes, one dated fact per line) and
//!   `skills/<name>/SKILL.md`. The host creates them once and never rewrites
//!   them.
//! - **The host owns** `bot.json` (the assembly manifest) and any bootstrap
//!   shell an engine needs, such as generated `AGENTS.md` and `CLAUDE.md`.
//!   These are rewritten whenever the bot is saved.
//!
//! `<app_data>/USER.md` is the shared profile, included by bots that ask for
//! it. Nothing here knows about engines: binding a bot to an engine, compiling
//! its instructions for one and injecting them at session start is the
//! delivery layer's job. This module only answers "what does this bot consist
//! of", which is what the panel, the preview and the delivery all read.

mod allow;
mod files;
mod instructions;
pub mod dispatch;
pub mod groups;
pub mod items;
pub mod mail;
pub mod mcp;
pub mod worktree_lifecycle;
pub mod memory;
mod slug;
mod types;

#[cfg(test)]
mod allow_tests;
#[cfg(test)]
mod files_tests;
#[cfg(test)]
mod legacy_tests;
#[cfg(test)]
mod instructions_tests;
#[cfg(test)]
mod memory_tests;
#[cfg(test)]
mod slug_tests;
#[cfg(test)]
mod tests;

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

pub use allow::is_within_a_bot_dir;
pub use files::{BotFile, FileTarget, MemoryTopic, SkillEntry, SkillFile};
pub use instructions::{InjectionPreview, PreviewSource, SkillRef};
pub use slug::BotSlug;
pub use types::{
    BotMeta, BotView, DeleteBotRequest, DuplicateBotRequest, EngineBinding, EngineKind,
    McpMode, MemoryMode, PermissionBias, SaveBotRequest, SkillMode,
};

/// The directory under the app data dir that holds every bot and `USER.md`.
pub const BOTS_DIR: &str = "bots";
pub const SOUL_MD: &str = "SOUL.md";
pub const MEMORY_MD: &str = "MEMORY.md";
pub const USER_MD: &str = "USER.md";
pub const BOT_JSON: &str = "bot.json";
pub const AGENTS_MD: &str = "AGENTS.md";
pub const CLAUDE_MD: &str = "CLAUDE.md";
/// The largest file the panel may write through `/bots`, in bytes.
pub const MAX_FILE_BYTES: usize = 256 * 1024;

/// What a session bound to a bot carries: its compiled standing instructions
/// and where its memory lives.
///
/// The delivery layer owns everything after this: an engine that accepts a
/// system prompt gets it at `session/new`, one that does not gets it ahead of
/// the first prompt, and the memory tools read and write [`SessionPackage::bot_dir`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionPackage {
    pub slug: String,
    pub name: String,
    /// The compiled package, as the preview shows it.
    pub instructions: String,
    pub memory_mode: MemoryMode,
    /// The bot's own directory; the memory tools resolve `MEMORY.md` under it.
    pub bot_dir: PathBuf,
    /// Where the bot's engine runs. An `opencode-api` binding is what makes the
    /// host start OpenCode 2.x itself, with an overlay instead of a prompt fence.
    pub engine_binding: EngineBinding,
    /// How the bot's MCP list is assembled: inherit the session's, or keep only
    /// `mcp_server_ids`.
    pub mcp_mode: McpMode,
    pub mcp_server_ids: Vec<String>,
    /// Flags the bot's engine starts with, when the host starts the process.
    pub extra_args: Vec<String>,
    /// The bot's default permission posture, applied to unattended runs.
    pub permission_bias: PermissionBias,
    /// The workspace a chat starts in when the caller names none.
    pub default_working_dir: Option<String>,
}

/// A refused bot request. The variant is the code a transport returns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotError {
    /// No bot has this slug.
    NotFound(String),
    /// A bot already has the slug a create derived.
    Exists(String),
    /// The slug (or the name it was derived from) cannot be a directory name.
    InvalidSlug(String),
    /// A target, a name or another field is unusable.
    InvalidInput(String),
    /// The file is not one of the four a bot has, or its path escapes.
    FileNotAllowed(String),
    /// The file is larger than [`MAX_FILE_BYTES`].
    TooLarge,
    /// A file write carried an expected revision that no longer matches disk.
    Conflict(String),
    /// Resolving the bot's effective skill list failed (for example a
    /// relative project root or an unreadable home directory).
    Skills(String),
    Io(String),
}

impl BotError {
    /// The stable wire code a transport returns.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "BOT_NOT_FOUND",
            Self::Exists(_) => "BOT_EXISTS",
            Self::InvalidSlug(_) => "BOT_INVALID_SLUG",
            Self::InvalidInput(_) => "BOT_INVALID_INPUT",
            Self::FileNotAllowed(_) => "BOT_FILE_NOT_ALLOWED",
            Self::TooLarge => "BOT_FILE_TOO_LARGE",
            Self::Conflict(_) => "BOT_FILE_CONFLICT",
            Self::Skills(_) => "BOT_SKILLS_FAILED",
            Self::Io(_) => "BOT_IO_FAILED",
        }
    }

    /// A message with no path outside the app data dir and no file contents.
    #[must_use]
    pub fn detail(&self) -> String {
        match self {
            Self::NotFound(slug) => format!("no bot named {slug}"),
            Self::Exists(slug) => format!("a bot named {slug} already exists"),
            Self::InvalidSlug(slug) => format!(
                "{slug:?} is not a usable bot slug: use lowercase letters, digits and single dashes"
            ),
            Self::InvalidInput(detail) => detail.clone(),
            Self::FileNotAllowed(target) => format!("{target} is not a file a bot has"),
            Self::TooLarge => format!("a bot file may hold at most {MAX_FILE_BYTES} bytes"),
            Self::Conflict(detail) | Self::Skills(detail) | Self::Io(detail) => detail.clone(),
        }
    }
}

impl fmt::Display for BotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(detail) | Self::Exists(detail) | Self::InvalidSlug(detail) => {
                write!(f, "{}: {detail}", self.code())
            }
            _ => write!(f, "{}: {}", self.code(), self.detail()),
        }
    }
}

impl std::error::Error for BotError {}

impl From<std::io::Error> for BotError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

/// The bot directories of one app data dir.
pub struct Bots {
    root: PathBuf,
}

impl Bots {
    /// `app_data` is the directory that also holds `store.json`.
    #[must_use]
    pub fn new(app_data: &Path) -> Self {
        Self {
            root: app_data.join(BOTS_DIR),
        }
    }

    /// The directory that holds the bot folders (`<app_data>/bots`).
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Every bot, by name. A directory without a readable `bot.json` is left
    /// out rather than failing the list: one damaged bot must not hide the
    /// rest.
    pub fn list(&self) -> Result<Vec<BotView>, BotError> {
        let entries = match fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(BotError::Io(error.to_string())),
        };
        let mut bots = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            let dir = entry.path();
            let Some(meta) = read_meta(&dir) else {
                continue;
            };
            bots.push(view(&dir, meta)?);
        }
        bots.sort_by(|left, right| {
            left.meta
                .name
                .to_lowercase()
                .cmp(&right.meta.name.to_lowercase())
        });
        Ok(bots)
    }

    /// One bot.
    pub fn get(&self, slug: &str) -> Result<BotView, BotError> {
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        let meta = read_meta(&dir).ok_or_else(|| BotError::NotFound(slug.to_string()))?;
        view(&dir, meta)
    }

    /// Create a bot, or rewrite the manifest of one that exists. Either way
    /// the authored files are only ever created, never replaced.
    pub fn save(&self, request: SaveBotRequest) -> Result<BotView, BotError> {
        let name = request.name.trim().to_string();
        if name.is_empty() {
            return Err(BotError::InvalidInput("a bot needs a name".into()));
        }
        if name.len() > 120 {
            return Err(BotError::InvalidInput("a bot name is at most 120 characters".into()));
        }
        let update = request.is_update();
        let slug = if update {
            BotSlug::parse(request.slug.as_deref().unwrap_or_default().trim())?
        } else {
            // A new bot picks the next free folder: the slug the name derives,
            // or its numbered sibling when another bot already owns it.
            BotSlug::unique_from_name(&name, |slug| self.dir(slug).exists())?
        };
        let dir = self.dir(&slug);
        if update && !dir.is_dir() {
            return Err(BotError::NotFound(slug.to_string()));
        }
        if !update && dir.exists() {
            return Err(BotError::Exists(slug.to_string()));
        }
        fs::create_dir_all(&dir)?;

        let mut meta = BotMeta::from(request);
        meta.slug = slug.to_string();
        meta.name = name.clone();
        write_meta(&dir, &meta)?;

        // A fresh bot starts with a page to edit, and its memory is empty. A
        // second save finds both and leaves them alone.
        let template = soul_template(&name);
        files::create_if_missing(&dir, &FileTarget::Soul, &template)?;
        files::create_if_missing(&dir, &FileTarget::Memory, MEMORY_TEMPLATE)?;
        write_entry_files(&dir, &name, true)?;

        log::info!("[bots] {} bot {slug}", if update { "saved" } else { "created" });
        view(&dir, meta)
    }

    /// Remove a bot and everything in its directory. A slug that names nothing
    /// settles quietly, so a retry is not an error.
    pub fn delete(&self, slug: &str) -> Result<bool, BotError> {
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        if !dir.is_dir() {
            return Ok(false);
        }
        fs::remove_dir_all(&dir)?;
        log::info!("[bots] deleted bot {slug}");
        Ok(true)
    }

    /// Copy a bot's authored files into a new bot. The copy's manifest is
    /// fresh: a new slug, a new name, the same binding and toggles.
    pub fn duplicate(&self, request: DuplicateBotRequest) -> Result<BotView, BotError> {
        let source_slug = BotSlug::parse(request.slug.trim())?;
        let source_dir = self.dir(&source_slug);
        let mut meta =
            read_meta(&source_dir).ok_or_else(|| BotError::NotFound(source_slug.to_string()))?;
        let name = request.name.trim();
        if name.is_empty() {
            return Err(BotError::InvalidInput("a bot needs a name".into()));
        }
        let slug = match BotSlug::from_name(name) {
            Ok(slug) => slug,
            Err(_) => BotSlug::free_numbered(|slug| self.dir(slug).exists())?,
        };
        let dir = self.dir(&slug);
        if dir.exists() {
            return Err(BotError::Exists(slug.to_string()));
        }
        fs::create_dir_all(&dir)?;
        for entry in [SOUL_MD, MEMORY_MD] {
            let from = source_dir.join(entry);
            if from.is_file() {
                fs::copy(&from, dir.join(entry))?;
            }
        }
        for directory in ["memory", "skills"] {
            let from = source_dir.join(directory);
            if from.is_dir() {
                copy_tree(&from, &dir.join(directory))?;
            }
        }
        meta.slug = slug.to_string();
        meta.name = name.to_string();
        write_meta(&dir, &meta)?;
        let template = soul_template(name);
        files::create_if_missing(&dir, &FileTarget::Soul, &template)?;
        files::create_if_missing(&dir, &FileTarget::Memory, MEMORY_TEMPLATE)?;
        write_entry_files(&dir, name, true)?;
        log::info!("[bots] duplicated {source_slug} as {slug}");
        view(&dir, meta)
    }

    /// Read one of a bot's files. `USER.md` ignores `slug`.
    pub fn read_file(&self, slug: &str, target: &str) -> Result<BotFile, BotError> {
        let target = FileTarget::parse(target)?;
        if target.is_global() {
            return files::read(&self.root, &target);
        }
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        if !dir.is_dir() {
            return Err(BotError::NotFound(slug.to_string()));
        }
        files::read(&dir, &target)
    }

    /// Write one of a bot's files, atomically. `USER.md` ignores `slug`.
    pub fn write_file(&self, slug: &str, target: &str, content: &str) -> Result<BotFile, BotError> {
        self.write_file_checked(slug, target, content, None)
    }

    /// Write one of a bot's files only when `expected_revision` is still the
    /// current revision fingerprint (`None` keeps the old unconditional write).
    /// A mismatch is [`BotError::Conflict`] and leaves the file unchanged.
    pub fn write_file_checked(
        &self,
        slug: &str,
        target: &str,
        content: &str,
        expected_revision: Option<&str>,
    ) -> Result<BotFile, BotError> {
        let target = FileTarget::parse(target)?;
        if target.is_global() {
            fs::create_dir_all(&self.root)?;
            return files::write_checked(&self.root, &target, content, expected_revision);
        }
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        if !dir.is_dir() {
            return Err(BotError::NotFound(slug.to_string()));
        }
        let written = files::write_checked(&dir, &target, content, expected_revision)?;
        log::info!(
            "[bots] wrote {} ({} bytes) for {slug}",
            written.target,
            written.bytes
        );
        Ok(written)
    }

    /// The shared profile, for a panel that has no bot selected.
    pub fn read_user_md(&self) -> Result<BotFile, BotError> {
        files::read(&self.root, &FileTarget::User)
    }

    pub fn write_user_md(&self, content: &str) -> Result<BotFile, BotError> {
        self.write_user_md_checked(content, None)
    }

    /// Write the shared profile only when `expected_revision` still matches
    /// disk (`None` keeps the old unconditional write).
    pub fn write_user_md_checked(
        &self,
        content: &str,
        expected_revision: Option<&str>,
    ) -> Result<BotFile, BotError> {
        fs::create_dir_all(&self.root)?;
        files::write_checked(&self.root, &FileTarget::User, content, expected_revision)
    }

    /// What a session bound to this bot would carry as standing instructions.
    pub fn preview(&self, slug: &str) -> Result<InjectionPreview, BotError> {
        self.preview_with_project(slug, None)
    }

    /// Preview with the mounted project whose skills take part in the bot's
    /// effective skill index.
    pub fn preview_with_project(
        &self,
        slug: &str,
        project_root: Option<&str>,
    ) -> Result<InjectionPreview, BotError> {
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        let meta = read_meta(&dir).ok_or_else(|| BotError::NotFound(slug.to_string()))?;
        let user_md = files::read(&self.root, &FileTarget::User)?.content;
        instructions::compile(&dir, &meta, Some(&user_md), project_root)
    }

    /// The bot's effective skills: private skills plus the shared pool the bot
    /// selects (`inherit` = all, `isolated` = the checked subset), with the
    /// mounted project overriding same-named global skills.
    pub fn effective_skills(
        &self,
        slug: &str,
        project_root: Option<&str>,
    ) -> Result<Vec<crate::skills::AgentSkillSummary>, BotError> {
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        let meta = read_meta(&dir).ok_or_else(|| BotError::NotFound(slug.to_string()))?;
        crate::skills::resolve_bot_skills(
            &dir,
            meta.skill_mode,
            &meta.skill_names,
            project_root,
        )
        .map_err(BotError::Skills)
    }

    /// The package a session bound to this bot runs with.
    ///
    /// A read of the files only: the session is created from whatever the user
    /// has saved now, and a later edit applies to the next session, never to a
    /// turn already in flight.
    /// The folder a bot lives in, for "open folder" and for a chat that
    /// starts in the bot's own workspace.
    pub fn folder_of(&self, slug: &str) -> Result<PathBuf, BotError> {
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        if !dir.is_dir() {
            return Err(BotError::NotFound(slug.to_string()));
        }
        Ok(dir)
    }

    /// The topic files under the bot's memory folder.
    pub fn memory_topics(&self, slug: &str) -> Result<Vec<MemoryTopic>, BotError> {
        files::memory_topics(&self.folder_of(slug)?)
    }

    /// The skills the bot owns.
    pub fn skills(&self, slug: &str) -> Result<Vec<SkillEntry>, BotError> {
        files::skills(&self.folder_of(slug)?)
    }

    /// Read one of the bot's skill files.
    pub fn read_skill(&self, slug: &str, name: &str) -> Result<SkillFile, BotError> {
        files::read_skill(&self.folder_of(slug)?, name)
    }

    /// Write one of the bot's skill files, creating its folder.
    pub fn write_skill(
        &self,
        slug: &str,
        name: &str,
        content: &str,
    ) -> Result<SkillFile, BotError> {
        let written = files::write_skill(&self.folder_of(slug)?, name, content)?;
        log::info!("[bots] wrote skills/{}/SKILL.md for {slug}", written.name);
        Ok(written)
    }

    /// The folder a chat with this bot starts in when the caller names none,
    /// or the bot's own folder when the manifest names none.
    pub fn default_working_dir(&self, slug: &str) -> Result<String, BotError> {
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        let meta = read_meta(&dir).ok_or_else(|| BotError::NotFound(slug.to_string()))?;
        Ok(meta
            .default_working_dir
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| dir.display().to_string()))
    }

    pub fn session_package(&self, slug: &str) -> Result<SessionPackage, BotError> {
        self.session_package_with_project(slug, None)
    }

    pub fn session_package_with_project(
        &self,
        slug: &str,
        project_root: Option<&str>,
    ) -> Result<SessionPackage, BotError> {
        let slug = BotSlug::parse(slug.trim())?;
        let dir = self.dir(&slug);
        let meta = read_meta(&dir).ok_or_else(|| BotError::NotFound(slug.to_string()))?;
        let user_md = files::read(&self.root, &FileTarget::User)?.content;
        let preview = instructions::compile(&dir, &meta, Some(&user_md), project_root)?;
        Ok(SessionPackage {
            slug: slug.to_string(),
            name: meta.name.clone(),
            instructions: preview.instructions,
            memory_mode: meta.memory_mode,
            bot_dir: dir,
            engine_binding: meta.engine_binding.clone(),
            mcp_mode: meta.mcp_mode,
            mcp_server_ids: meta.mcp_server_ids.clone(),
            extra_args: meta.extra_args.clone(),
            permission_bias: meta.permission_bias,
            default_working_dir: meta.default_working_dir.clone(),
        })
    }

    fn dir(&self, slug: &BotSlug) -> PathBuf {
        self.root.join(slug.as_str())
    }
}

/// Whether saving a bot changed the identity of its OpenCode runtime: the
/// engine binding (provider/model/thought level), the MCP posture/list, or the
/// extra CLI flags. Only these changes require stopping the old live process.
#[must_use]
pub fn runtime_identity_changed(before: &BotView, after: &BotView) -> bool {
    let left = &before.meta;
    let right = &after.meta;
    left.engine_binding != right.engine_binding
        || left.mcp_mode != right.mcp_mode
        || left.mcp_server_ids != right.mcp_server_ids
        || left.extra_args != right.extra_args
}

/// `bot.json` of one bot, or `None` when it is missing or unreadable.
fn read_meta(dir: &Path) -> Option<BotMeta> {
    let bytes = fs::read(dir.join(BOT_JSON)).ok()?;
    match serde_json::from_slice::<BotMeta>(&bytes) {
        Ok(meta) => Some(meta),
        Err(error) => {
            log::warn!(
                "[bots] {} is unreadable: {error}",
                dir.join(BOT_JSON).display()
            );
            None
        }
    }
}

/// Rewrite `bot.json`; the host owns this file.
fn write_meta(dir: &Path, meta: &BotMeta) -> Result<(), BotError> {
    let bytes = serde_json::to_vec_pretty(meta)
        .map_err(|error| BotError::Io(format!("could not encode bot.json: {error}")))?;
    crate::acp::atomic_file::replace(&dir.join(BOT_JSON), &bytes)?;
    Ok(())
}

/// A bot with the state of its files.
fn view(dir: &Path, meta: BotMeta) -> Result<BotView, BotError> {
    // Older bots may predate the two entry files: fill them in on read without
    // touching anything the user authored.
    write_entry_files(dir, &meta.name, false)?;
    let soul_bytes = fs::metadata(dir.join(SOUL_MD))
        .map(|metadata| usize::try_from(metadata.len()).unwrap_or(usize::MAX))
        .unwrap_or(0);
    let memory = fs::read_to_string(dir.join(MEMORY_MD)).unwrap_or_default();
    let mut skills = Vec::new();
    if let Ok(entries) = fs::read_dir(dir.join("skills")) {
        for entry in entries.flatten() {
            if entry.path().join("SKILL.md").is_file() {
                skills.push(entry.file_name().to_string_lossy().to_string());
            }
        }
    }
    skills.sort();
    Ok(BotView {
        meta,
        soul_bytes,
        folder_path: dir.display().to_string(),
        memory_lines: memory
            .lines()
            .filter(|line| {
                let line = line.trim();
                !line.is_empty() && !line.starts_with("<!--")
            })
            .count(),
        skills,
    })
}

fn copy_tree(from: &Path, to: &Path) -> Result<(), BotError> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// The starting `SOUL.md`: headings to fill in, not prose to keep.
fn soul_template(name: &str) -> String {
    format!(
        "<!-- You own this file. It is the only place that says how {name} works. -->\n\n\
         ## Role\n\nWhat this bot is for, in a sentence or two.\n\n\
         ## Working style\n\nHow it should approach a task: what it reads first, when it asks, what it says when done.\n\n\
         ## Boundaries\n\nWhat it should never do.\n"
    )
}

/// The two lightweight entry files every engine reads first. They only point
/// at the bot's files; the authored SOUL.md stays the single source of how
/// the bot works and is never copied into them.
fn entry_files(name: &str) -> (String, String) {
    let agents = format!(
        "# {name}\n\n\
         You are {name}. This directory is your home.\n\n\
         - `SOUL.md` defines your role and how you work.\n\
         - `MEMORY.md` and `memory/<topic>.md` hold your memory.\n\
         - `skills/` holds your skills.\n\
         - `AGENTS.md`, `CLAUDE.md`, and `bot.json` are maintained automatically by Trellis Studio; do not edit them by hand.\n"
    );
    (agents, "@AGENTS.md\n".to_string())
}

/// Write the entry files. `refresh` rewrites them (save / duplicate); false
/// only fills a missing file so reads and listings never clobber them.
fn write_entry_files(dir: &Path, name: &str, refresh: bool) -> Result<(), BotError> {
    let (agents, claude) = entry_files(name);
    for (file, content) in [(AGENTS_MD, agents), (CLAUDE_MD, claude)] {
        let path = dir.join(file);
        if refresh {
            crate::acp::atomic_file::replace(&path, content.as_bytes())
                .map_err(|error| BotError::Io(error.to_string()))?;
            continue;
        }
        if path.exists() {
            continue;
        }
        match crate::acp::atomic_file::create_new(&path, content.as_bytes()) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(BotError::Io(error.to_string())),
        }
    }
    Ok(())
}

/// The starting `MEMORY.md`: the format, spelled out.
const MEMORY_TEMPLATE: &str =
    "<!-- One fact per line, starting with the date. Longer notes go in memory/<topic>.md. -->\n";

/// Open `path` in this computer's file manager. The command is spawned, not
/// waited on: the file manager outlives this call.
pub fn reveal_in_file_manager(path: &Path) -> Result<(), BotError> {
    use std::process::Command;
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("explorer");
        command.arg(path);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.arg(path);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(path);
        command
    };
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| BotError::Io(error.to_string()))
}
