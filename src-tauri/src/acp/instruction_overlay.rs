//! Per-bot native system-prompt directories for agents that read their
//! standing instructions from a config/memory file instead of an ACP
//! `session/new` metadata field.
//!
//! The user's own global agent setup is never written:
//!
//! - **Command Code** reads user memory from `~/.commandcode/AGENTS.md`.
//!   The overlay gives the process a temporary `HOME` whose `.commandcode`
//!   carries the bot's compiled instructions as `AGENTS.md`, while the user's
//!   other `.commandcode` assets are linked/copied in so their settings and
//!   skills still apply. Authentication is the host-injected
//!   `COMMAND_CODE_API_KEY`, so no credential file is needed.
//! - **Pi** reads `<agent-dir>/APPEND_SYSTEM.md` and discovers the agent dir
//!   from `PI_CODING_AGENT_DIR`. The isolated agent dir carries the bot's
//!   instructions in `APPEND_SYSTEM.md` (appending to Pi's default prompt)
//!   beside links to the user's `~/.pi/agent` assets.
//! - **Gemini CLI** discovers its user memory (`~/.gemini/GEMINI.md`, rendered
//!   into the system instruction) under `GEMINI_CLI_HOME`. The isolated home
//!   carries `.gemini/GEMINI.md` beside links to the user's `.gemini` assets.
//!
//! Every overlay directory is unique per process start and removed on `Drop`,
//! so a finished bot session leaves no generated prompt file behind and never
//! touches the user's global config.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Environment variable Command Code's runtime reads the home directory from.
pub const COMMAND_CODE_HOME_ENV: &str = "HOME";
/// The user-memory filename Command Code injects into its system prompt.
#[cfg_attr(not(test), allow(dead_code))]
pub const COMMAND_CODE_AGENTS_FILE: &str = "AGENTS.md";
/// Environment variable selecting Pi's isolated agent config directory.
#[cfg_attr(not(test), allow(dead_code))]
pub const PI_AGENT_DIR_ENV: &str = "PI_CODING_AGENT_DIR";
/// Pi appends this file's content to its system prompt.
#[cfg_attr(not(test), allow(dead_code))]
pub const PI_APPEND_SYSTEM_FILE: &str = "APPEND_SYSTEM.md";
/// Environment variable isolating Gemini CLI's home/config directory.
#[cfg_attr(not(test), allow(dead_code))]
pub const GEMINI_CLI_HOME_ENV: &str = "GEMINI_CLI_HOME";
/// Gemini CLI's default user context/memory filename.
#[cfg_attr(not(test), allow(dead_code))]
pub const GEMINI_CONTEXT_FILE: &str = "GEMINI.md";

/// Engines whose standing instructions are delivered through a native
/// config/memory file in a per-bot isolated directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstructionEngine {
    CommandCode,
    Pi,
    Gemini,
}

impl InstructionEngine {
    /// Stable tag used in process reuse keys and diagnostics.
    #[must_use]
    pub fn tag(self) -> &'static str {
        match self {
            Self::CommandCode => "command-code-acp",
            Self::Pi => "pi-acp",
            Self::Gemini => "gemini",
        }
    }

    /// The environment variable the generated directory is passed through.
    #[must_use]
    pub fn env_var(self) -> &'static str {
        match self {
            Self::CommandCode => COMMAND_CODE_HOME_ENV,
            Self::Pi => PI_AGENT_DIR_ENV,
            Self::Gemini => GEMINI_CLI_HOME_ENV,
        }
    }

    /// The file the host writes inside the generated directory.
    #[must_use]
    pub fn prompt_file(self) -> &'static str {
        match self {
            Self::CommandCode => COMMAND_CODE_AGENTS_FILE,
            Self::Pi => PI_APPEND_SYSTEM_FILE,
            Self::Gemini => GEMINI_CONTEXT_FILE,
        }
    }

    /// Resolve a provider-bound body id (e.g. `pi-acp`) to its overlay engine.
    #[must_use]
    pub fn from_agent_id(agent_id: &str) -> Option<Self> {
        let id = agent_id.trim().to_ascii_lowercase();
        if id == "pi-acp" || id.ends_with(":pi-acp") {
            return Some(Self::Pi);
        }
        if id == "gemini" || id == "gemini-cli" || id.ends_with(":gemini") || id.ends_with(":gemini-cli") {
            return Some(Self::Gemini);
        }
        if id == "command-code-acp"
            || id == "commandcode"
            || id == "command-code"
            || id.ends_with(":command-code-acp")
        {
            return Some(Self::CommandCode);
        }
        None
    }
}

/// A throwaway per-bot instruction directory, removed when this value drops.
pub struct InstructionOverlay {
    root: PathBuf,
    env_name: String,
    env_value: String,
    #[allow(dead_code)]
    prompt_path: PathBuf,
}

impl InstructionOverlay {
    /// Build the overlay for `engine` using the host user's home directory as
    /// the source of non-managed assets.
    pub fn create(
        parent: &Path,
        engine: InstructionEngine,
        bot: &crate::bots::SessionPackage,
    ) -> Result<Self, io::Error> {
        Self::create_with_home(parent, engine, bot, host_home_dir().as_deref())
    }

    /// [`Self::create`] with an explicit user home (tests use a temp home).
    pub fn create_with_home(
        parent: &Path,
        engine: InstructionEngine,
        bot: &crate::bots::SessionPackage,
        user_home: Option<&Path>,
    ) -> Result<Self, io::Error> {
        let root = parent.join(format!(
            "trellis-bot-{}-{}",
            engine.tag(),
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root)?;
        // Hold the cleanup guard from the moment the directory exists, so any
        // error below (or an unwind) removes the temporary tree instead of
        // leaking it until the next reboot.
        let cleanup = TempRootGuard {
            path: root.clone(),
            armed: true,
        };
        let overlay = match engine {
            InstructionEngine::CommandCode => {
                let home = root.join("home");
                let config_dir = home.join(".commandcode");
                fs::create_dir_all(&config_dir)?;
                if let Some(user_home) = user_home {
                    link_entries(&user_home.join(".commandcode"), &config_dir)?;
                    // On Unix `HOME` also moves npm's cache; point npx (the
                    // fallback launcher) at the user's existing cache so a bot
                    // start never re-downloads Command Code. On Windows only
                    // HOME is overridden, while Node's own home resolution
                    // still uses USERPROFILE, so npm already sees the user's
                    // cache.
                    #[cfg(unix)]
                    {
                        link_optional(&user_home.join(".npm"), &home.join(".npm"))?;
                        link_optional(&user_home.join(".npmrc"), &home.join(".npmrc"))?;
                    }
                }
                let prompt_path = config_dir.join(engine.prompt_file());
                write_instructions(&prompt_path, &bot.instructions)?;
                Self {
                    root,
                    env_name: engine.env_var().to_string(),
                    env_value: home.display().to_string(),
                    prompt_path,
                }
            }
            InstructionEngine::Pi => {
                let agent_dir = root.join("agent");
                fs::create_dir_all(&agent_dir)?;
                if let Some(user_home) = user_home {
                    link_entries(&user_home.join(".pi").join("agent"), &agent_dir)?;
                }
                let prompt_path = agent_dir.join(engine.prompt_file());
                write_instructions(&prompt_path, &bot.instructions)?;
                Self {
                    root,
                    env_name: engine.env_var().to_string(),
                    env_value: agent_dir.display().to_string(),
                    prompt_path,
                }
            }
            InstructionEngine::Gemini => {
                let home = root.join("home");
                let gemini_dir = home.join(".gemini");
                fs::create_dir_all(&gemini_dir)?;
                if let Some(user_home) = user_home {
                    link_entries(&user_home.join(".gemini"), &gemini_dir)?;
                }
                let prompt_path = gemini_dir.join(engine.prompt_file());
                write_instructions(&prompt_path, &bot.instructions)?;
                Self {
                    root,
                    env_name: engine.env_var().to_string(),
                    env_value: home.display().to_string(),
                    prompt_path,
                }
            }
        };
        cleanup.disarm();
        Ok(overlay)
    }

    /// The temporary directory owned by this overlay.
    #[cfg(test)]
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The generated native instruction/memory file.
    #[cfg(test)]
    #[must_use]
    pub fn prompt_path(&self) -> &Path {
        &self.prompt_path
    }

    /// The one environment entry the process start adds.
    #[must_use]
    pub fn env(&self) -> (String, String) {
        (self.env_name.clone(), self.env_value.clone())
    }

    /// Apply the overlay's environment entry to an `AgentConfig`.
    pub fn apply_to_env(&self, env: &mut std::collections::HashMap<String, String>) {
        let (name, value) = self.env();
        env.insert(name, value);
    }
}

impl Drop for InstructionOverlay {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.root) {
            log::warn!(
                "[instruction-overlay] could not remove {}: {}",
                self.root.display(),
                error.kind()
            );
        }
    }
}

fn write_instructions(path: &Path, instructions: &str) -> Result<(), io::Error> {
    if instructions.trim().is_empty() {
        return Ok(());
    }
    crate::acp::atomic_file::replace(path, instructions.as_bytes())
}

fn host_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
    }
}

/// RAII cleanup for a freshly created temporary overlay root. It is disarmed
/// once `InstructionOverlay` (which owns the same cleanup on `Drop`) exists.
struct TempRootGuard {
    path: PathBuf,
    armed: bool,
}

impl TempRootGuard {
    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for TempRootGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Err(error) = fs::remove_dir_all(&self.path) {
            if error.kind() != io::ErrorKind::NotFound {
                log::warn!(
                    "[instruction-overlay] could not remove {}: {}",
                    self.path.display(),
                    error.kind()
                );
            }
        }
    }
}

/// Names that may carry authentication material. None of these are ever
/// copied or linked into an isolated overlay: credentials stay in the user's
/// real profile and the bot receives only host-injected keys.
fn is_auth_material_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    const EXACT: &[&str] = &[
        "auth",
        "auth.json",
        "accounts.json",
        "google_accounts.json",
        "oauth.json",
        "oauth_creds.json",
        "oauth-credentials.json",
        "credentials",
        "credentials.json",
        "credential.json",
        "tokens",
        "tokens.json",
        "token",
        "token.json",
        "secrets",
        "secrets.json",
        ".env",
    ];
    EXACT.contains(&lower.as_str())
        || lower.starts_with("auth.")
        || lower.starts_with("credentials.")
        || lower.starts_with("oauth_creds")
        || lower.contains("credential")
        || lower.contains("oauth")
        || lower.contains("token")
        || lower.contains("secret")
        || lower.ends_with(".key")
        || lower.ends_with(".pem")
        || lower.ends_with(".p12")
        || lower.ends_with(".pfx")
        || lower.starts_with(".env.")
}

/// Link/copy user assets from `source` into a fresh `target`, recursively
/// skipping every authentication/credential file or directory. Missing
/// sources are not an error: a host without that agent's global config still
/// gets a working isolated directory.
fn link_entries(source: &Path, target: &Path) -> Result<(), io::Error> {
    if !source.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(target)?;
    link_filtered_entries(source, target, 0)
}

fn link_filtered_entries(source: &Path, target: &Path, depth: usize) -> Result<(), io::Error> {
    if depth > 32 {
        return Ok(());
    }
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        if is_auth_material_name(&name.to_string_lossy()) {
            continue;
        }
        let destination = target.join(&name);
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            fs::create_dir_all(&destination)?;
            link_filtered_entries(&entry.path(), &destination, depth + 1)?;
        } else {
            link_file(&entry.path(), &destination)?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn link_optional(source: &Path, target: &Path) -> Result<(), io::Error> {
    if source.is_dir() {
        link_dir(source, target)
    } else if source.is_file() {
        link_file(source, target)
    } else {
        Ok(())
    }
}

#[cfg(unix)]
fn link_dir(source: &Path, target: &Path) -> Result<(), io::Error> {
    std::os::unix::fs::symlink(source, target)
}

fn link_file(source: &Path, target: &Path) -> Result<(), io::Error> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, target)
    }
    #[cfg(not(unix))]
    {
        fs::copy(source, target).map(|_| ())
    }
}

#[cfg(test)]
#[path = "instruction_overlay_tests.rs"]
mod tests;
