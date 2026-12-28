//! Codex Account operations on [`CodexAgentService`]: the store calls, the
//! per-home login probe, `codex logout` on remove, and the ChatGPT sign-in
//! spawn that skips the signed-out gate.

use std::path::PathBuf;
use std::sync::Arc;

use super::{strip_api_credentials, CodexAgentService, CODEX_ACP_CONFIG_ID, CODEX_HOME_ENV};
use crate::acp::codex_accounts::{
    signed_out_error, CodexAccount, CodexAccountStore, CodexAccountsSnapshot, RemovedAccount,
    BUILTIN_ACCOUNT_ID,
};
use crate::acp::config::AgentConfig;
use crate::acp::login_claims::{identity_from_jwt, identity_from_value};

const CODE_ACCOUNT_NAME_DEFAULT: &str = "Default";
const MAX_AUTH_BYTES: usize = 1024 * 1024;

/// Public login identity from a Codex `auth.json` (`tokens.id_token` JWT
/// claims, or an account email/name field). No token value is logged.
pub(super) fn codex_identity_from_auth_json(contents: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(contents).ok()?;
    if let Some(tokens) = value.get("tokens").and_then(serde_json::Value::as_object) {
        if let Some(id_token) = tokens.get("id_token").and_then(serde_json::Value::as_str) {
            if let Some(identity) = identity_from_jwt(id_token) {
                return Some(identity);
            }
        }
        if let Some(identity) = identity_from_value(&serde_json::Value::Object(tokens.clone())) {
            return Some(identity);
        }
    }
    identity_from_value(&value)
}

/// Read one Account's `auth.json` text without materializing credentials.
/// The encrypted lifecycle store is primary; an already-present plain file is
/// only a read-only fallback for external/test homes.
fn codex_auth_contents(store: &CodexAccountStore, id: &str) -> Option<String> {
    if let Ok(Some(bytes)) = crate::acp::cli_credential_lifecycle::load_file(
        crate::acp::cli_credential_lifecycle::CliProvider::Codex,
        id,
        "auth",
    ) {
        if let Ok(contents) = String::from_utf8(bytes) {
            return Some(contents);
        }
    }
    let path = store.config_dir(id)?.join("auth.json");
    let metadata = std::fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_AUTH_BYTES as u64 {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

/// Whether choosing an Account first checks that its login is confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexSignInCheck {
    /// A switch from the desktop or web UI. The renderer restarts the
    /// Project's open Codex chats right after it, and the spawn gate rejects
    /// an Account that is not signed in, so refuse it before anything changes.
    Required,
    /// Headless setup (`troupe-server codex account`), where an admin may
    /// choose an Account before running `login`. Nothing restarts there.
    Skip,
}

/// Which Account a choice names: the one picked, or the Default Account a
/// Project follows.
#[derive(Debug, Clone, Copy)]
enum Choice {
    Account,
    FollowDefault,
    FollowProject,
}

impl CodexAgentService {
    /// The host state directory, when this service has an account store.
    #[must_use]
    pub fn state_dir(&self) -> Option<&std::path::Path> {
        self.profile_store.as_ref().map(|store| store.state_dir())
    }

    /// Materialize the Account's encrypted Codex credential for a managed
    /// launch, holding it only for the returned lease. Unmanaged/project-env
    /// configs stay outside this layer.
    pub(crate) fn acquire_launch_lease(
        &self,
        auth: &super::CodexLaunchAuth,
    ) -> Result<Option<crate::acp::cli_credential_lifecycle::CredentialLease>, String> {
        let super::CodexLaunchAuth::Account(id) = auth else {
            return Ok(None);
        };
        let dir = self.account_store()?.prepare_config_dir(id)?;
        crate::acp::cli_credential_lifecycle::acquire(
            crate::acp::cli_credential_lifecycle::CliProvider::Codex,
            id,
            &dir,
        )
        .map(Some)
        .map_err(|error| {
            log::warn!("[codex-accounts] could not prepare the credential folder: {error}");
            "Could not prepare the Codex account credential folder".to_string()
        })
    }

    /// Materialize credentials for a Codex sign-in agent; the lease captures
    /// any login the CLI writes and cleans up when that agent exits.
    pub(crate) fn acquire_sign_in_lease(
        &self,
        account_id: &str,
    ) -> Result<crate::acp::cli_credential_lifecycle::CredentialLease, String> {
        let dir = self.account_store()?.prepare_config_dir(account_id)?;
        crate::acp::cli_credential_lifecycle::acquire(
            crate::acp::cli_credential_lifecycle::CliProvider::Codex,
            account_id,
            &dir,
        )
        .map_err(|error| {
            log::warn!("[codex-accounts] could not prepare the sign-in credential folder: {error}");
            "Could not prepare the Codex account credential folder".to_string()
        })
    }

    pub(super) fn account_store(&self) -> Result<&Arc<CodexAccountStore>, String> {
        self.profile_store
            .as_ref()
            .ok_or_else(|| "Codex accounts are not available on this host".to_string())
    }

    /// The Account list with the Codex CLI login state of each home.
    pub async fn accounts_snapshot(&self) -> Result<CodexAccountsSnapshot, String> {
        self.profile_list().await
    }

    /// Same list as [`Self::accounts_snapshot`]. The CLI prints these ids, so
    /// this name stays free of the word "account".
    pub async fn profile_list(&self) -> Result<CodexAccountsSnapshot, String> {
        let store = self.account_store()?;
        let mut snapshot = store.snapshot()?;
        let dirs: Vec<Option<PathBuf>> = snapshot
            .profiles
            .iter()
            .map(|row| match store.prepare_config_dir(&row.id) {
                Ok(dir) => Some(dir),
                Err(error) => {
                    log::warn!(
                        "[codex-accounts] account config unavailable for login probe: {error}"
                    );
                    None
                }
            })
            .collect();
        let probes = dirs
            .iter()
            .map(|dir| self.login_probe.login_status(dir.as_deref(), None, None));
        let states = futures::future::join_all(probes).await;
        let mut forced_builtin_reset = false;
        {
            let mut seen = self.login_seen.lock();
            for (row, state) in snapshot.profiles.iter_mut().zip(states) {
                let signed_in = state.unwrap_or_else(|_error| {
                    log::warn!("[codex-accounts] login probe failed");
                    None
                });
                if let Some(signed_in) = signed_in {
                    let previous = seen.insert(row.id.clone(), signed_in);
                    if row.id == BUILTIN_ACCOUNT_ID && previous == Some(true) && !signed_in {
                        forced_builtin_reset = true;
                    }
                }
                row.signed_in = signed_in;
            }
        }
        if forced_builtin_reset && store.reset_builtin_name().unwrap_or(false) {
            if let Some(row) = snapshot
                .profiles
                .iter_mut()
                .find(|row| row.id == BUILTIN_ACCOUNT_ID)
            {
                row.name = CODE_ACCOUNT_NAME_DEFAULT.to_string();
            }
        }
        let mut filled = Vec::new();
        for row in &snapshot.profiles {
            if row.signed_in != Some(true) || !store.wants_auto_name(&row.id) {
                continue;
            }
            let Some(contents) = codex_auth_contents(store, &row.id) else {
                continue;
            };
            let Some(identity) = codex_identity_from_auth_json(&contents) else {
                continue;
            };
            match store.update_auto_name(&row.id, &identity) {
                Ok(Some(name)) => filled.push((row.id.clone(), name)),
                Ok(None) => {}
                Err(_) => log::warn!("[codex-accounts] could not save the login identity name"),
            }
        }
        for row in snapshot.profiles.iter_mut() {
            if let Some((_, name)) = filled.iter().find(|(id, _)| id == &row.id) {
                row.name = name.clone();
            } else if row.signed_in == Some(false)
                && row.name != CODE_ACCOUNT_NAME_DEFAULT
                && store.reset_auto_name(&row.id).unwrap_or(false)
            {
                row.name = CODE_ACCOUNT_NAME_DEFAULT.to_string();
            }
        }
        for row in snapshot
            .profiles
            .iter()
            .filter(|row| row.signed_in == Some(true))
        {
            self.forget_signed_out_usage(&row.id);
        }
        Ok(snapshot)
    }

    /// Fill placeholder Account names from a signed-in Codex home's public
    /// identity before a usage read. A user-chosen name stays untouched.
    pub(super) fn refresh_codex_auto_names(&self, store: &CodexAccountStore) {
        let Ok(snapshot) = store.snapshot() else {
            return;
        };
        for row in snapshot.profiles {
            if !store.wants_auto_name(&row.id) {
                continue;
            }
            let Some(contents) = codex_auth_contents(store, &row.id) else {
                continue;
            };
            let Some(identity) = codex_identity_from_auth_json(&contents) else {
                continue;
            };
            if store.update_auto_name(&row.id, &identity).is_err() {
                log::warn!("[codex-accounts] could not save the login identity name");
            }
        }
    }

    pub fn add_account(&self, name: &str) -> Result<CodexAccount, String> {
        self.insert_profile(name)
    }

    /// Same as [`Self::add_account`]. The CLI prints the new id, so this name
    /// stays free of the word "account".
    pub fn insert_profile(&self, name: &str) -> Result<CodexAccount, String> {
        self.account_store()?.add(name)
    }

    pub fn has_account(&self, id: &str) -> Result<bool, String> {
        Ok(self
            .account_store()?
            .snapshot()?
            .profiles
            .iter()
            .any(|row| row.id == id))
    }

    pub fn rename_account(&self, id: &str, name: &str) -> Result<(), String> {
        self.account_store()?.rename(id, name)
    }

    pub async fn set_default_account(
        &self,
        id: &str,
        check: CodexSignInCheck,
    ) -> Result<(), String> {
        let store = self.account_store()?;
        if check == CodexSignInCheck::Required {
            self.ensure_signed_in(store, id, Choice::Account).await?;
        }
        store.set_default(id)
    }

    pub fn set_auto_switch(&self, enabled: bool) -> Result<(), String> {
        self.account_store()?.set_auto_switch(enabled)
    }

    /// `account_id: None` returns the Project to the Default Account, so the
    /// check probes the Default Account. `expected` makes the choice a
    /// compare-and-set. Returns whether the choice applied.
    pub async fn set_project_account(
        &self,
        project_id: &str,
        account_id: Option<&str>,
        expected: Option<&str>,
        check: CodexSignInCheck,
    ) -> Result<bool, String> {
        let store = self.account_store()?;
        if let Some(expected) = expected {
            let snapshot = store.snapshot()?;
            let current = snapshot
                .project_profiles
                .get(project_id.trim())
                .unwrap_or(&snapshot.default_account_id);
            if current != expected {
                log::info!(
                    "[codex-accounts] project profile unchanged: the project no longer uses the expected profile"
                );
                return Ok(false);
            }
        }
        if check == CodexSignInCheck::Required {
            match account_id {
                Some(id) => self.ensure_signed_in(store, id, Choice::Account).await?,
                None => {
                    let default_id = store.snapshot()?.default_account_id;
                    self.ensure_signed_in(store, &default_id, Choice::FollowDefault)
                        .await?;
                    let current = store.snapshot()?.default_account_id;
                    if current != default_id {
                        log::info!(
                            "[codex-accounts] project profile unchanged: the default account changed during the sign-in check"
                        );
                        return Err(
                            "The default Codex account changed while its sign-in was checked. Choose it again."
                                .to_string(),
                        );
                    }
                }
            }
        }
        store.set_project_account(project_id, account_id, expected)
    }

    /// Choose the Account of one chat; `None` makes it follow its Project
    /// again, so the check probes the Account the Project resolves to.
    /// `expected` makes the choice a compare-and-set on the Account the chat
    /// runs on now; returns whether the choice applied.
    pub async fn set_chat_account(
        &self,
        project_id: &str,
        chat_id: &str,
        account_id: Option<&str>,
        expected: Option<&str>,
        check: CodexSignInCheck,
    ) -> Result<bool, String> {
        let store = self.account_store()?;
        if let Some(expected) = expected {
            if store
                .snapshot()?
                .account_for(Some(project_id), Some(chat_id))
                != expected
            {
                log::info!(
                    "[codex-accounts] chat profile unchanged: the chat no longer uses the expected profile"
                );
                return Ok(false);
            }
        }
        if check == CodexSignInCheck::Required {
            match account_id {
                Some(id) => self.ensure_signed_in(store, id, Choice::Account).await?,
                None => {
                    let project_account = store
                        .snapshot()?
                        .account_for(Some(project_id), None)
                        .to_string();
                    self.ensure_signed_in(store, &project_account, Choice::FollowProject)
                        .await?;
                    let current = store
                        .snapshot()?
                        .account_for(Some(project_id), None)
                        .to_string();
                    if current != project_account {
                        log::info!(
                            "[codex-accounts] chat profile unchanged: the project account changed during the sign-in check"
                        );
                        return Err(
                            "The project's Codex account changed while its sign-in was checked. Choose it again."
                                .to_string(),
                        );
                    }
                }
            }
        }
        store.set_chat_account(project_id, chat_id, account_id, expected)
    }

    /// Drop the Account choice of a deleted chat. A host without Accounts
    /// has none.
    pub fn forget_chat_account(&self, chat_id: &str) {
        let Some(store) = &self.profile_store else {
            return;
        };
        if let Err(error) = store.forget_chat(chat_id) {
            log::warn!("[codex-accounts] could not drop the chat profile: {error}");
        }
    }

    /// Only a confirmed login (`codex login status` exits 0) may be chosen.
    /// An unknown id passes here; the store setter reports it.
    async fn ensure_signed_in(
        &self,
        store: &CodexAccountStore,
        id: &str,
        choice: Choice,
    ) -> Result<(), String> {
        let snapshot = store.snapshot()?;
        let Some(account) = snapshot.profiles.iter().find(|row| row.id == id) else {
            return Ok(());
        };
        let status = self
            .login_probe
            .login_status(store.config_dir(id).as_deref(), None, None)
            .await;
        if matches!(status, Ok(Some(true))) {
            return Ok(());
        }
        log::warn!(
            "[codex-accounts] refused to choose an account that is not signed in (status={status:?})"
        );
        let subject = match choice {
            Choice::FollowDefault => format!("The default Codex account \"{}\"", account.name),
            Choice::FollowProject => format!("The project's Codex account \"{}\"", account.name),
            Choice::Account => format!("The Codex account \"{}\"", account.name),
        };
        let state = if matches!(status, Ok(Some(false))) {
            "is not signed in"
        } else {
            "could not be checked for a sign-in"
        };
        Err(signed_out_error(format!(
            "{subject} {state}. Sign in to it in Settings → Provider, then choose it again."
        )))
    }

    /// Run `codex logout` with the Account's home, then remove it. A failed
    /// sign-out is logged; the Account is still removed. Returns the Projects
    /// and chats that moved.
    pub async fn remove_account(&self, id: &str) -> Result<RemovedAccount, String> {
        let store = self.account_store()?;
        if id == BUILTIN_ACCOUNT_ID {
            return store.remove(id);
        }
        let known = self.has_account(id)?;
        if let Some(dir) = store.config_dir(id).filter(|_| known) {
            if let Err(error) = crate::acp::cli_credential_lifecycle::purge_credentials(
                crate::acp::cli_credential_lifecycle::CliProvider::Codex,
                id,
                Some(&dir),
            ) {
                log::warn!("[codex-accounts] encrypted credential revocation failed: {error}");
                return Err("Could not remove that Codex account".to_string());
            }
            match self.login_probe.logout(Some(dir.as_path())).await {
                Ok(()) => log::info!("[codex-accounts] signed out before removal"),
                Err(_error) => log::warn!("[codex-accounts] sign-out failed"),
            }
        }
        store.remove(id)
    }

    /// Run `codex login --device-auth` for one Account in the caller's
    /// terminal (headless `troupe-server codex account login`).
    pub fn run_account_cli_login(&self, id: &str) -> Result<(), String> {
        if !self.has_account(id)? {
            return Err("That Codex account does not exist".to_string());
        }
        let dir = self.account_store()?.prepare_config_dir(id)?;
        log::info!("[codex-accounts] terminal login started");
        crate::acp::commands::run_codex_device_login(Some(dir.as_path()))
    }

    /// Point a Codex ACP config at one Account's Trellis-owned home and do
    /// not require a login. Chat spawn still uses
    /// [`Self::prepare_managed_config_for_project`], which refuses a
    /// signed-out home. This path is only for the sign-in agent that then runs
    /// ACP `authenticate`.
    pub async fn prepare_sign_in_config(
        &self,
        config: &mut AgentConfig,
        account_id: &str,
    ) -> Result<(), String> {
        if !self.active || config.config_id.as_deref() != Some(CODEX_ACP_CONFIG_ID) {
            log::warn!("[codex-accounts] sign-in spawn refused: not the Codex agent");
            return Err("Sign-in is only available for the Codex agent".to_string());
        }
        let store = self.account_store()?;
        if !self.has_account(account_id)? {
            return Err("That Codex account does not exist".to_string());
        }
        let home = store.prepare_config_dir(account_id)?;
        if let Err(error) = std::fs::create_dir_all(&home) {
            log::warn!(
                "[codex-accounts] could not create Codex home before sign-in: {:?}",
                error.kind()
            );
            return Err("Could not create the Codex home folder".to_string());
        }
        super::apply_managed_codex_config(&mut config.env)?;
        self.forget_usage(account_id);
        strip_api_credentials(&mut config.env);
        config.env.insert(
            super::STRIP_CODEX_API_CREDENTIALS.to_string(),
            "1".to_string(),
        );
        let dir = home.to_str().ok_or_else(|| {
            log::warn!("[acp-codex] account home is not valid Unicode");
            "The Codex account folder path is not supported".to_string()
        })?;
        config
            .env
            .insert(CODEX_HOME_ENV.to_string(), dir.to_string());
        log::info!("[codex-accounts] sign-in spawn prepared");
        Ok(())
    }
}

/// Login probe for tests: a home directory whose file name is in the list is
/// signed out. The built-in Account (`None`) is signed out when the list
/// contains `default`. Logout calls are recorded and succeed.
#[cfg(test)]
pub(crate) struct FixedLogins {
    signed_out: Vec<String>,
    pub logouts: std::sync::Mutex<Vec<Option<PathBuf>>>,
}

#[cfg(test)]
impl FixedLogins {
    pub(crate) fn new(signed_out: &[&str]) -> Self {
        Self {
            signed_out: signed_out.iter().map(ToString::to_string).collect(),
            logouts: std::sync::Mutex::new(Vec::new()),
        }
    }
}

#[cfg(test)]
#[async_trait::async_trait]
impl super::CodexLoginStatus for FixedLogins {
    async fn login_status(
        &self,
        codex_home: Option<&std::path::Path>,
        _codex_bin: Option<&str>,
        _project_path: Option<&str>,
    ) -> Result<Option<bool>, String> {
        let id = codex_home
            .and_then(|dir| dir.file_name()?.to_str())
            .unwrap_or(BUILTIN_ACCOUNT_ID);
        Ok(Some(!self.signed_out.iter().any(|out| out == id)))
    }

    async fn logout(&self, codex_home: Option<&std::path::Path>) -> Result<(), String> {
        self.logouts
            .lock()
            .expect("logout record")
            .push(codex_home.map(std::path::Path::to_path_buf));
        Ok(())
    }
}

#[cfg(test)]
impl CodexAgentService {
    /// A host store under `state_dir` whose login probe reports the named
    /// homes signed out. `default` is the built-in Account.
    pub(crate) fn with_logins_for_test(state_dir: &std::path::Path, signed_out: &[&str]) -> Self {
        let store = Arc::new(CodexAccountStore::new(state_dir, state_dir.join("shared")));
        Self::with_probe(
            store,
            Arc::new(FixedLogins::new(signed_out)) as Arc<dyn super::CodexLoginStatus>,
        )
    }
}

#[cfg(test)]
#[path = "accounts_tests.rs"]
mod tests;
