//! Antigravity Account operations on [`AntigravityAgentService`]: the store
//! calls, the per-home login probe, deleting the login on remove, and the
//! Google sign-in spawn that skips the signed-out gate.

use std::path::PathBuf;
use std::sync::Arc;

use super::{
    apply_managed_home_env, configure_external_cli, set_home_env, AntigravityAgentService,
    AntigravityLaunchAuth, ANTIGRAVITY_ACP_CONFIG_ID,
};
use crate::acp::antigravity_accounts::{
    signed_out_error, AntigravityAccount, AntigravityAccountStore, AntigravityAccountsSnapshot,
    RemovedAccount, BUILTIN_ACCOUNT_ID,
};
use crate::acp::config::AgentConfig;

/// What `troupe-server antigravity account login` prints: there is no
/// terminal sign-in for Antigravity.
pub const CLI_LOGIN_UNSUPPORTED: &str = "Antigravity has no terminal sign-in. Sign in to this account from Settings → Provider → Antigravity in the Trellis app or the Trellis web UI.";

/// Whether choosing an Account first checks that its login is confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AntigravitySignInCheck {
    /// A switch from the desktop or web UI. The renderer restarts the
    /// Project's open Antigravity chats right after it, and the spawn gate rejects
    /// an Account that is not signed in, so refuse it before anything changes.
    Required,
    /// Headless setup (`troupe-server antigravity account`), where an admin may
    /// choose an Account before it is signed in. Nothing restarts there.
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

impl AntigravityAgentService {
    /// The host state directory, when this service has an account store.
    #[must_use]
    pub fn state_dir(&self) -> Option<&std::path::Path> {
        self.profile_store.as_ref().map(|store| store.state_dir())
    }

    /// Materialize the Account's encrypted Antigravity token files for a
    /// managed launch, holding them only for the returned lease.
    pub(crate) fn acquire_launch_lease(
        &self,
        auth: &AntigravityLaunchAuth,
    ) -> Result<Option<crate::acp::cli_credential_lifecycle::CredentialLease>, String> {
        let AntigravityLaunchAuth::Account(id) = auth else {
            return Ok(None);
        };
        let dir = self
            .account_store()?
            .ensure_config_dir(id)
            .ok_or_else(|| "The Antigravity account folder path is not supported".to_string())?;
        crate::acp::cli_credential_lifecycle::acquire(
            crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
            id,
            &dir,
        )
        .map(Some)
        .map_err(|error| {
            log::warn!("[antigravity-accounts] could not prepare the credential folder: {error}");
            "Could not prepare the Antigravity account credential folder".to_string()
        })
    }

    /// Materialize credentials for an Antigravity sign-in agent; the lease
    /// captures tokens the agent writes and cleans up when the agent exits.
    pub(crate) fn acquire_sign_in_lease(
        &self,
        account_id: &str,
    ) -> Result<crate::acp::cli_credential_lifecycle::CredentialLease, String> {
        let dir = self
            .account_store()?
            .ensure_config_dir(account_id)
            .ok_or_else(|| "The Antigravity account folder path is not supported".to_string())?;
        crate::acp::cli_credential_lifecycle::acquire(
            crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
            account_id,
            &dir,
        )
        .map_err(|error| {
            log::warn!(
                "[antigravity-accounts] could not prepare the sign-in credential folder: {error}"
            );
            "Could not prepare the Antigravity account credential folder".to_string()
        })
    }

    pub(super) fn account_store(&self) -> Result<&Arc<AntigravityAccountStore>, String> {
        self.profile_store
            .as_ref()
            .ok_or_else(|| "Antigravity accounts are not available on this host".to_string())
    }

    /// The Account list with the login state of each home.
    pub async fn accounts_snapshot(&self) -> Result<AntigravityAccountsSnapshot, String> {
        self.profile_list().await
    }

    /// Same list as [`Self::accounts_snapshot`]. The CLI prints these ids, so
    /// this name stays free of the word "account".
    pub async fn profile_list(&self) -> Result<AntigravityAccountsSnapshot, String> {
        let store = self.account_store()?;
        let mut snapshot = store.snapshot()?;
        let dirs: Vec<Option<PathBuf>> = snapshot
            .profiles
            .iter()
            .map(|row| store.ensure_config_dir(&row.id))
            .collect();
        let probes = dirs
            .iter()
            .map(|dir| self.login_probe.login_status(dir.as_deref()));
        let states = futures::future::join_all(probes).await;
        let mut forced_builtin_reset = false;
        {
            let mut seen = self.login_seen.lock();
            for (row, state) in snapshot.profiles.iter_mut().zip(states) {
                let signed_in = state.unwrap_or_else(|_error| {
                    log::warn!("[antigravity-accounts] login probe failed");
                    None
                });
                if let Some(signed_in) = signed_in {
                    let previous = seen.insert(row.id.clone(), signed_in);
                    if row.id == BUILTIN_ACCOUNT_ID && previous == Some(true) && !signed_in {
                        forced_builtin_reset = true;
                    }
                }
                row.signed_in = signed_in;
                self.usage.observe_login(&row.id, row.signed_in);
            }
        }
        if forced_builtin_reset && store.reset_builtin_name().unwrap_or(false) {
            if let Some(row) = snapshot
                .profiles
                .iter_mut()
                .find(|row| row.id == BUILTIN_ACCOUNT_ID)
            {
                row.name = "Default".to_string();
            }
        }
        let wants: Vec<bool> = snapshot
            .profiles
            .iter()
            .map(|row| row.signed_in == Some(true) && store.wants_auto_name(&row.id))
            .collect();
        let probe = Arc::clone(&self.login_probe);
        let identity_futures = dirs.iter().zip(wants).map(|(dir, wants)| {
            let probe = Arc::clone(&probe);
            let dir = dir.clone();
            async move {
                if wants {
                    probe.account_identity(dir.as_deref()).await
                } else {
                    None
                }
            }
        });
        let lookups = futures::future::join_all(identity_futures).await;
        for (row, identity) in snapshot.profiles.iter_mut().zip(lookups) {
            if let Some(identity) = identity {
                match store.update_auto_name(&row.id, &identity) {
                    Ok(Some(name)) => row.name = name,
                    Ok(None) => {}
                    Err(_) => {
                        log::warn!("[antigravity-accounts] could not save the login identity name")
                    }
                }
            } else if row.signed_in == Some(false)
                && row.name != "Default"
                && store.reset_auto_name(&row.id).unwrap_or(false)
            {
                row.name = "Default".to_string();
            }
        }
        Ok(snapshot)
    }

    pub fn add_account(&self, name: &str) -> Result<AntigravityAccount, String> {
        self.insert_profile(name)
    }

    /// Same as [`Self::add_account`]. The CLI prints the new id, so this name
    /// stays free of the word "account".
    pub fn insert_profile(&self, name: &str) -> Result<AntigravityAccount, String> {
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
        check: AntigravitySignInCheck,
    ) -> Result<(), String> {
        let store = self.account_store()?;
        if check == AntigravitySignInCheck::Required {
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
        check: AntigravitySignInCheck,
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
                    "[antigravity-accounts] project profile unchanged: the project no longer uses the expected profile"
                );
                return Ok(false);
            }
        }
        if check == AntigravitySignInCheck::Required {
            match account_id {
                Some(id) => self.ensure_signed_in(store, id, Choice::Account).await?,
                None => {
                    let default_id = store.snapshot()?.default_account_id;
                    self.ensure_signed_in(store, &default_id, Choice::FollowDefault)
                        .await?;
                    let current = store.snapshot()?.default_account_id;
                    if current != default_id {
                        log::info!(
                            "[antigravity-accounts] project profile unchanged: the default account changed during the sign-in check"
                        );
                        return Err(
                            "The default Antigravity account changed while its sign-in was checked. Choose it again."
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
        check: AntigravitySignInCheck,
    ) -> Result<bool, String> {
        let store = self.account_store()?;
        if let Some(expected) = expected {
            if store
                .snapshot()?
                .account_for(Some(project_id), Some(chat_id))
                != expected
            {
                log::info!(
                    "[antigravity-accounts] chat profile unchanged: the chat no longer uses the expected profile"
                );
                return Ok(false);
            }
        }
        if check == AntigravitySignInCheck::Required {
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
                            "[antigravity-accounts] chat profile unchanged: the project account changed during the sign-in check"
                        );
                        return Err(
                            "The project's Antigravity account changed while its sign-in was checked. Choose it again."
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
            log::warn!("[antigravity-accounts] could not drop the chat profile: {error}");
        }
    }

    /// Only a confirmed login (a token file with a refresh token, or the
    /// built-in Account's keychain entry) may be chosen.
    /// An unknown id passes here; the store setter reports it.
    async fn ensure_signed_in(
        &self,
        store: &AntigravityAccountStore,
        id: &str,
        choice: Choice,
    ) -> Result<(), String> {
        let snapshot = store.snapshot()?;
        let Some(account) = snapshot.profiles.iter().find(|row| row.id == id) else {
            return Ok(());
        };
        let status = self
            .login_probe
            .login_status(store.config_dir(id).as_deref())
            .await;
        if matches!(status, Ok(Some(true))) {
            return Ok(());
        }
        log::warn!(
            "[antigravity-accounts] refused to choose an account that is not signed in (status={status:?})"
        );
        let subject = match choice {
            Choice::FollowDefault => {
                format!("The default Antigravity account \"{}\"", account.name)
            }
            Choice::FollowProject => {
                format!("The project's Antigravity account \"{}\"", account.name)
            }
            Choice::Account => format!("The Antigravity account \"{}\"", account.name),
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

    /// Delete the Account's login files, then remove it. The chosen default
    /// Account is only cleared — it signs out and stays in place — and the
    /// built-in Account is reset in place (its entry is the host's shared
    /// home). A failed sign-out is logged; the Account is still removed,
    /// cleared or reset. Returns the Projects and chats that moved.
    pub async fn remove_account(&self, id: &str) -> Result<RemovedAccount, String> {
        let store = self.account_store()?;
        if id == BUILTIN_ACCOUNT_ID {
            if !self.has_account(id)? {
                return Err("That Antigravity account does not exist".to_string());
            }
            // The built-in Account now has its own Trellis-owned directory:
            // delete only its login files, never a host home or keychain.
            if let Some(dir) = store.ensure_config_dir(id) {
                if let Err(error) = crate::acp::cli_credential_lifecycle::purge_credentials(
                    crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
                    id,
                    Some(&dir),
                ) {
                    log::warn!("[antigravity-accounts] encrypted revocation failed: {error}");
                    return Err("Could not clear that Antigravity account".to_string());
                }
                match self.login_probe.logout(Some(dir.as_path())).await {
                    Ok(()) => log::info!("[antigravity-accounts] built-in signed out before reset"),
                    Err(_error) => log::warn!("[antigravity-accounts] built-in sign-out failed"),
                }
            }
            return store.reset_builtin().inspect(|_| self.usage.forget(id));
        }
        let known = self.has_account(id)?;
        if known && store.snapshot()?.default_account_id == id {
            // The default Account can only be cleared: sign it out and keep the
            // entry, so the chosen default never disappears.
            if let Some(dir) = store.ensure_config_dir(id) {
                if let Err(error) = crate::acp::cli_credential_lifecycle::purge_credentials(
                    crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
                    id,
                    Some(&dir),
                ) {
                    log::warn!("[antigravity-accounts] encrypted revocation failed: {error}");
                    return Err("Could not clear that Antigravity account".to_string());
                }
                match self.login_probe.logout(Some(dir.as_path())).await {
                    Ok(()) => log::info!("[antigravity-accounts] default account cleared"),
                    Err(_error) => log::warn!("[antigravity-accounts] clear sign-out failed"),
                }
            }
            self.usage.forget(id);
            return Ok(RemovedAccount {
                moved_project_ids: Vec::new(),
                moved_chat_ids: Vec::new(),
            });
        }
        if let Some(dir) = store.ensure_config_dir(id).filter(|_| known) {
            if let Err(error) = crate::acp::cli_credential_lifecycle::purge_credentials(
                crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
                id,
                Some(&dir),
            ) {
                log::warn!("[antigravity-accounts] encrypted revocation failed: {error}");
                return Err("Could not remove that Antigravity account".to_string());
            }
            match self.login_probe.logout(Some(dir.as_path())).await {
                Ok(()) => log::info!("[antigravity-accounts] signed out before removal"),
                Err(_error) => log::warn!("[antigravity-accounts] sign-out failed"),
            }
        }
        store.remove(id).inspect(|_| self.usage.forget(id))
    }

    /// Headless `troupe-server antigravity account login`: Antigravity has no
    /// terminal sign-in, so this explains where the Google sign-in happens.
    pub fn run_account_cli_login(&self, id: &str) -> Result<(), String> {
        if !self.has_account(id)? {
            return Err("That Antigravity account does not exist".to_string());
        }
        log::info!("[antigravity-accounts] terminal login refused: sign-in runs in the Trellis UI");
        Err(CLI_LOGIN_UNSUPPORTED.to_string())
    }

    /// Point an Antigravity ACP config at one Account's home and do not require a
    /// login. Chat spawn still uses [`Self::prepare_managed_config_for_project`],
    /// which refuses a signed-out home. This path is only for the sign-in
    /// agent that then runs ACP `authenticate`.
    pub async fn prepare_sign_in_config(
        &self,
        config: &mut AgentConfig,
        account_id: &str,
    ) -> Result<(), String> {
        if !self.active || config.config_id.as_deref() != Some(ANTIGRAVITY_ACP_CONFIG_ID) {
            log::warn!("[antigravity-accounts] sign-in spawn refused: not the Antigravity agent");
            return Err("Sign-in is only available for the Antigravity agent".to_string());
        }
        let store = self.account_store()?;
        if !self.has_account(account_id)? {
            return Err("That Antigravity account does not exist".to_string());
        }
        let home = store.ensure_config_dir(account_id).ok_or_else(|| {
            log::warn!("[antigravity-accounts] account home is not supported");
            "The Antigravity account folder path is not supported".to_string()
        })?;
        if let Err(error) = std::fs::create_dir_all(&home) {
            log::warn!(
                "[antigravity-accounts] could not create Antigravity home before sign-in: {:?}",
                error.kind()
            );
            return Err("Could not create the Antigravity home folder".to_string());
        }
        // Every Account, including the built-in default, is a Trellis-owned
        // home: strip API keys and force both the ACP server and CLI into
        // file token storage, then export its GEMINI_HOME explicitly.
        apply_managed_home_env(&mut config.env);
        set_home_env(&mut config.env, Some(home.as_path()))?;
        configure_external_cli(config, &home)?;
        // A sign-in can change the Google login behind the Account, so the
        // tier and the last check no longer describe it.
        self.usage.forget(account_id);
        log::info!("[antigravity-accounts] sign-in spawn prepared");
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
impl super::AntigravityLoginStatus for FixedLogins {
    async fn login_status(
        &self,
        antigravity_home: Option<&std::path::Path>,
    ) -> Result<Option<bool>, String> {
        let id = antigravity_home
            .and_then(|dir| dir.file_name()?.to_str())
            .unwrap_or(BUILTIN_ACCOUNT_ID);
        Ok(Some(!self.signed_out.iter().any(|out| out == id)))
    }

    async fn logout(&self, antigravity_home: Option<&std::path::Path>) -> Result<(), String> {
        self.logouts
            .lock()
            .expect("logout record")
            .push(antigravity_home.map(std::path::Path::to_path_buf));
        Ok(())
    }
}

#[cfg(test)]
impl AntigravityAgentService {
    /// A host store under `state_dir` whose login probe reports the named
    /// homes signed out. `default` is the built-in Account.
    pub(crate) fn with_logins_for_test(state_dir: &std::path::Path, signed_out: &[&str]) -> Self {
        let store = Arc::new(AntigravityAccountStore::new(
            state_dir,
            state_dir.join("shared"),
        ));
        Self::with_probe(
            store,
            Arc::new(FixedLogins::new(signed_out)) as Arc<dyn super::AntigravityLoginStatus>,
        )
    }
}

#[cfg(test)]
#[path = "accounts_tests.rs"]
mod tests;
