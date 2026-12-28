//! Host-managed Codex homes for the catalog Codex ACP agent
//! (`acp-registry:codex-acp`).
//!
//! A Project's Account chooses the `CODEX_HOME` of that spawn. An absolute
//! `CODEX_HOME` in the project env wins, then the linked Account directory,
//! then the host home with the variable unset. ChatGPT-login mode strips
//! `OPENAI_API_KEY` and `CODEX_ACCESS_TOKEN`. The Codex CLI must already see
//! the home as a directory, so the directory is created before `codex login
//! status` and before the agent process starts.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use usage::UsageCache;

use super::codex_accounts::{
    signed_out_error, AccountResolution, CodexAccountStore, BUILTIN_ACCOUNT_ID,
};
use super::commands::{codex_login_status, CodexLoginProbe as CodexLoginState};
use super::config::AgentConfig;

/// Catalog id of the managed Codex ACP agent.
pub const CODEX_ACP_CONFIG_ID: &str = "acp-registry:codex-acp";
/// Codex home override. Unset means the host default (`~/.codex`).
pub const CODEX_HOME_ENV: &str = "CODEX_HOME";
/// `codex-acp` reads this JSON object and merges it into the Codex session
/// config. Managed spawns preserve explicit agent/project keys, ignore any
/// ambient inherited value, and force the CLI credential store to `file`.
pub(crate) const CODEX_CONFIG_ENV: &str = "CODEX_CONFIG";
const OPENAI_API_KEY_ENV: &str = "OPENAI_API_KEY";
const CODEX_ACCESS_TOKEN_ENV: &str = "CODEX_ACCESS_TOKEN";
/// Set on the agent env only as a signal to the spawn path. The child
/// command removes this name and the two credential names from its own
/// environment, including values inherited from the host process.
pub(crate) const STRIP_CODEX_API_CREDENTIALS: &str = "TERMUL_STRIP_CODEX_API_CREDENTIALS";

/// The Codex Account a managed spawn runs on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexLaunchAuth {
    /// Not the host Codex agent.
    Unmanaged,
    /// A `CODEX_HOME` in the project env: switching the account would not
    /// change it.
    Fixed,
    Account(String),
}

impl CodexLaunchAuth {
    /// `true` when this service applied a Codex home.
    #[must_use]
    pub fn applied(&self) -> bool {
        !matches!(self, Self::Unmanaged)
    }
}

/// Which setting chose the Codex home of a managed agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HomeSource {
    /// The host's own Codex home. The spawn leaves `CODEX_HOME` unset.
    Host,
    /// The directory of the Project's linked Codex Account.
    Linked,
    /// An explicit absolute `CODEX_HOME` in the agent env.
    ProjectEnv,
}

impl HomeSource {
    fn label(self) -> &'static str {
        match self {
            Self::Host => "host",
            Self::Linked => "linked",
            Self::ProjectEnv => "project env",
        }
    }
}

/// The `CODEX_HOME` a managed Codex agent runs with. `None` is the host home
/// (the variable is removed). A blank env value counts as unset. A value that
/// is not absolute, after a leading `~` expands to `home`, is ignored.
fn effective_home(
    env: &HashMap<String, String>,
    linked_dir: Option<&Path>,
    home: Option<&Path>,
) -> (Option<PathBuf>, HomeSource) {
    if let Some(value) = env.get(CODEX_HOME_ENV).filter(|dir| !dir.trim().is_empty()) {
        match absolute_home(value, home) {
            Some(dir) => return (Some(dir), HomeSource::ProjectEnv),
            None => log::warn!(
                "[acp-codex] the project env CODEX_HOME is not an absolute path and was ignored"
            ),
        }
    }
    match linked_dir {
        Some(dir) => (Some(dir.to_path_buf()), HomeSource::Linked),
        None => (None, HomeSource::Host),
    }
}

/// Expand a leading `~` to `home`, then keep the result only when absolute.
fn absolute_home(value: &str, home: Option<&Path>) -> Option<PathBuf> {
    let is_separator = |c: char| c == '/' || (cfg!(windows) && c == '\\');
    let path = match value.strip_prefix('~') {
        Some("") => home?.to_path_buf(),
        Some(rest) if rest.starts_with(is_separator) => {
            home?.join(rest.trim_start_matches(is_separator))
        }
        _ => PathBuf::from(value),
    };
    path.is_absolute().then_some(path)
}

#[async_trait::async_trait]
pub(crate) trait CodexLoginStatus: Send + Sync {
    async fn login_status(
        &self,
        codex_home: Option<&Path>,
        codex_bin: Option<&str>,
        project_path: Option<&str>,
    ) -> Result<Option<bool>, String>;

    /// Best-effort `codex logout` for one home. The default does nothing so a
    /// test probe can ignore sign-out.
    async fn logout(&self, _codex_home: Option<&Path>) -> Result<(), String> {
        Ok(())
    }
}

struct SystemCodexLoginProbe;

#[async_trait::async_trait]
impl CodexLoginStatus for SystemCodexLoginProbe {
    async fn login_status(
        &self,
        codex_home: Option<&Path>,
        codex_bin: Option<&str>,
        project_path: Option<&str>,
    ) -> Result<Option<bool>, String> {
        let home = match codex_home {
            Some(dir) => Some(dir.to_str().ok_or_else(|| {
                log::warn!("[acp-codex] account home is not valid Unicode");
                "The Codex account folder path is not supported".to_string()
            })?),
            None => None,
        };
        Ok(
            match codex_login_status(home.map(str::to_string), codex_bin, project_path).await {
                CodexLoginState::SignedIn => Some(true),
                CodexLoginState::SignedOut => Some(false),
                CodexLoginState::Unavailable => None,
            },
        )
    }

    async fn logout(&self, codex_home: Option<&Path>) -> Result<(), String> {
        let home = match codex_home {
            Some(dir) => Some(dir.to_str().ok_or_else(|| {
                log::warn!("[acp-codex] account home is not valid Unicode");
                "The Codex account folder path is not supported".to_string()
            })?),
            None => None,
        };
        super::commands::codex_logout(home.map(str::to_string)).await
    }
}

/// Shared host-wide Codex Account service. Spawn preparation is active only
/// for a service built with [`CodexAgentService::system`]. Test managers use
/// [`CodexAgentService::without_host_state`] and leave Codex spawns unchanged.
pub struct CodexAgentService {
    active: bool,
    profile_store: Option<Arc<CodexAccountStore>>,
    login_probe: Arc<dyn CodexLoginStatus>,
    usage_cache: UsageCache,
    usage_probe: Arc<dyn usage::CodexUsageProbe>,
    usage_inflight: usage::UsageInflight,
    /// Last confirmed login state per Account, so a true -> false transition is
    /// recognized as a logout of the built-in Account.
    login_seen: parking_lot::Mutex<HashMap<String, bool>>,
}

impl CodexAgentService {
    /// Account store under the host state directory, linking Account
    /// directories to the host Codex home. The state directory is explicit so
    /// an ACP install-root override cannot move account state outside app data.
    #[must_use]
    pub fn system(state_dir: PathBuf) -> Self {
        crate::acp::cli_credential_lifecycle::cleanup_provider_state_dir(
            &state_dir,
            crate::acp::cli_credential_lifecycle::CliProvider::Codex,
        );
        // Every Account, including the built-in default, lives under the
        // Trellis state directory. When the host has no home directory the
        // non-secret shared links fall back inside that same state dir.
        let shared =
            CodexAccountStore::host_shared_dir().unwrap_or_else(|| state_dir.join("shared"));
        let store = Arc::new(CodexAccountStore::new(&state_dir, shared));
        Self::assemble(true, Some(store), Arc::new(SystemCodexLoginProbe))
    }

    /// A service that does not select a Codex home. Used by unit-test managers.
    #[must_use]
    pub fn without_host_state() -> Self {
        Self::assemble(false, None, Arc::new(SystemCodexLoginProbe))
    }

    fn assemble(
        active: bool,
        profile_store: Option<Arc<CodexAccountStore>>,
        login_probe: Arc<dyn CodexLoginStatus>,
    ) -> Self {
        Self {
            active,
            profile_store,
            login_probe,
            usage_cache: Arc::new(parking_lot::Mutex::new(HashMap::new())),
            usage_probe: Arc::new(usage::SystemCodexUsageProbe),
            usage_inflight: usage::UsageInflight::default(),
            login_seen: parking_lot::Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    fn with_probe(store: Arc<CodexAccountStore>, login_probe: Arc<dyn CodexLoginStatus>) -> Self {
        Self::assemble(true, Some(store), login_probe)
    }

    fn resolve_account(
        &self,
        project_id: Option<&str>,
        chat: &crate::acp::claude_agent::LaunchChat,
    ) -> AccountResolution {
        match (&self.profile_store, chat) {
            (Some(store), crate::acp::claude_agent::LaunchChat::None) => {
                store.resolve(project_id, None)
            }
            (Some(store), crate::acp::claude_agent::LaunchChat::Existing(chat_id)) => {
                store.resolve(project_id, Some(&chat_id.0))
            }
            (Some(store), crate::acp::claude_agent::LaunchChat::New { account_id }) => {
                store.resolve_id(account_id)
            }
            (None, _) => AccountResolution {
                account_id: BUILTIN_ACCOUNT_ID.to_string(),
                account_name: "Default".to_string(),
                config_dir: None,
            },
        }
    }

    /// Prepare `acp-registry:codex-acp` for the Project's Account. Returns
    /// `true` when this service applied a Codex home. A chat that follows
    /// its Project uses this. Every account, including the built-in default,
    /// uses its Trellis-owned directory and fails if not signed in.
    pub async fn prepare_managed_config_for_project(
        &self,
        config: &mut AgentConfig,
        project_id: Option<&str>,
    ) -> Result<bool, String> {
        self.prepare_managed_launch(
            config,
            project_id,
            &crate::acp::claude_agent::LaunchChat::None,
        )
        .await
        .map(|auth| auth.applied())
    }

    /// [`prepare_managed_config_for_project`](Self::prepare_managed_config_for_project)
    /// for a spawn that opens `chat` in `project_id`.
    pub async fn prepare_managed_launch(
        &self,
        config: &mut AgentConfig,
        project_id: Option<&str>,
        chat: &crate::acp::claude_agent::LaunchChat,
    ) -> Result<CodexLaunchAuth, String> {
        if !self.active || config.config_id.as_deref() != Some(CODEX_ACP_CONFIG_ID) {
            return Ok(CodexLaunchAuth::Unmanaged);
        }
        let account = self.resolve_account(project_id, chat);
        let (mut home, source) = effective_home(
            &config.env,
            account.config_dir.as_deref(),
            CodexAccountStore::host_home_dir().as_deref(),
        );
        if source == HomeSource::ProjectEnv && account.config_dir.is_some() {
            log::info!(
                "[acp-codex] the project env CODEX_HOME overrides the project's linked Codex profile"
            );
        }
        if source == HomeSource::Host {
            // A managed Codex spawn must never fall back to the host's global
            // home or keyring because no Trellis-owned folder could be chosen.
            log::warn!("[acp-codex] managed config rejected: no Trellis-owned Codex account home");
            return Err(
                "The Codex account has no Trellis-managed home. Choose a Codex account and retry."
                    .to_string(),
            );
        }
        // Trellis-owned Accounts prepare a managed `config.toml` that forces
        // Codex's file credential store before any CLI/ACP process starts.
        if source == HomeSource::Linked {
            if let Some(store) = self.profile_store.as_ref() {
                home = Some(store.prepare_config_dir(&account.account_id)?);
            }
        }
        if let Some(dir) = &home {
            let dir = dir.to_str().ok_or_else(|| {
                log::warn!("[acp-codex] account home is not valid Unicode");
                "The Codex account folder path is not supported".to_string()
            })?;
            if let Err(error) = std::fs::create_dir_all(dir) {
                log::warn!(
                    "[acp-codex] could not create Codex home before spawn: {:?}",
                    error.kind()
                );
                return Err("Could not create the Codex home folder".to_string());
            }
        }
        // Every managed Account, including the Trellis-owned built-in default,
        // runs on its own directory and requires a confirmed login. Project
        // env homes keep their own gate too.
        if source != HomeSource::Host {
            let codex_bin = config.env.get("CODEX_PATH").map(String::as_str);
            let project_path = project_path_override(&config.env);
            match self
                .login_probe
                .login_status(home.as_deref(), codex_bin, project_path)
                .await
            {
                Ok(Some(true)) => {}
                Ok(Some(false)) => {
                    log::warn!(
                        "[acp-codex] managed config rejected: {} profile is not signed in",
                        source.label()
                    );
                    let message = match source {
                    HomeSource::Linked => format!(
                        "The Codex account \"{}\" is not signed in. Run `codex login` for that account, then retry.",
                        account.account_name
                    ),
                    HomeSource::ProjectEnv => "The Codex profile set by CODEX_HOME in the project environment is not signed in. Run `codex login` with that CODEX_HOME, then retry."
                        .to_string(),
                    HomeSource::Host => unreachable!("the built-in account does not check login"),
                };
                    return Err(signed_out_error(message));
                }
                Ok(None) => {
                    log::warn!(
                        "[acp-codex] managed config rejected: {} profile login could not be checked",
                        source.label()
                    );
                    return Err(
                        "Codex CLI is not installed or is not on PATH. Install it, or set CODEX_PATH to the codex binary, then retry."
                            .to_string(),
                    );
                }
                Err(error) => {
                    log::warn!("[acp-codex] managed config rejected: {error}");
                    return Err(error);
                }
            }
            if source == HomeSource::Linked {
                if let Err(error) = apply_managed_codex_config(&mut config.env) {
                    log::warn!("[acp-codex] managed config rejected: {error}");
                    return Err(error);
                }
            }
            // Managed homes must not inherit the host API key. The marker tells
            // the spawn path to env_remove the same names from the child.
            strip_api_credentials(&mut config.env);
            config
                .env
                .insert(STRIP_CODEX_API_CREDENTIALS.to_string(), "1".to_string());
        }
        match &home {
            Some(dir) => {
                let dir = dir.to_str().ok_or_else(|| {
                    log::warn!("[acp-codex] account home is not valid Unicode");
                    "The Codex account folder path is not supported".to_string()
                })?;
                config
                    .env
                    .insert(CODEX_HOME_ENV.to_string(), dir.to_string());
            }
            None => {
                config.env.remove(CODEX_HOME_ENV);
            }
        }
        log::info!(
            "[acp-codex] managed config uses the {} Codex profile",
            source.label()
        );
        Ok(match source {
            HomeSource::ProjectEnv => CodexLaunchAuth::Fixed,
            HomeSource::Host | HomeSource::Linked => CodexLaunchAuth::Account(account.account_id),
        })
    }
}

fn strip_api_credentials(env: &mut HashMap<String, String>) {
    env.remove(OPENAI_API_KEY_ENV);
    env.remove(CODEX_ACCESS_TOKEN_ENV);
}

/// Merge the forced file credential store into the explicit agent/project
/// `CODEX_CONFIG` JSON object. Every other key is preserved; a conflicting
/// dotted store key or malformed JSON fails clearly instead of spawning a
/// Codex whose configuration cannot be guaranteed. Ambient/inherited host
/// `CODEX_CONFIG` is never read here.
fn merged_codex_config_env(env: &HashMap<String, String>) -> Result<String, String> {
    let raw = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(CODEX_CONFIG_ENV))
        .map(|(_, value)| value.trim())
        .filter(|value| !value.is_empty());
    let mut object = match raw {
        None => serde_json::Map::new(),
        Some(value) => match serde_json::from_str::<serde_json::Value>(value) {
            Ok(serde_json::Value::Object(object)) => object,
            Ok(_) => {
                return Err("The CODEX_CONFIG environment value must be a JSON object".to_string());
            }
            Err(_) => {
                return Err("The CODEX_CONFIG environment value is not valid JSON".to_string());
            }
        },
    };
    let store_key = crate::acp::commands::CODEX_FORCE_FILE_STORE_KEY;
    if object
        .keys()
        .any(|key| key.starts_with(&format!("{store_key}.")))
    {
        return Err(format!(
            "The CODEX_CONFIG environment value overrides {store_key} in an unsupported way"
        ));
    }
    object.insert(
        store_key.to_string(),
        serde_json::Value::String("file".to_string()),
    );
    serde_json::to_string(&serde_json::Value::Object(object))
        .map_err(|_| "Could not prepare the Codex configuration override".to_string())
}

/// Apply [`merged_codex_config_env`] to a managed spawn's env map. Always
/// inserts the canonical `CODEX_CONFIG`, which also overrides any ambient
/// value inherited from the host process. Case variants in the agent env are
/// removed so the exact canonical name is the one `codex-acp` reads.
fn apply_managed_codex_config(env: &mut HashMap<String, String>) -> Result<(), String> {
    let merged = merged_codex_config_env(env)?;
    env.retain(|key, _| !key.eq_ignore_ascii_case(CODEX_CONFIG_ENV));
    env.insert(CODEX_CONFIG_ENV.to_string(), merged);
    Ok(())
}

/// The project env `PATH`, when one is set. The login probe merges it the
/// same way the spawned adapter does.
fn project_path_override(env: &HashMap<String, String>) -> Option<&str> {
    env.iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("path"))
        .map(|(_, value)| value.as_str())
        .filter(|value| !value.trim().is_empty())
}

mod accounts;
mod usage;
pub use accounts::CodexSignInCheck;
#[cfg(test)]
pub(crate) use usage::CodexUsageProbe;

#[cfg(test)]
#[path = "codex_agent/tests.rs"]
mod tests;
