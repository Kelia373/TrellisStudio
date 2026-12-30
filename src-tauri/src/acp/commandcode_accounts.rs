//! Command Code Accounts: several Command Code logins for the CLI on one host.
//!
//! Command Code's CLI keeps one global login in `~/.commandcode/auth.json`.
//! Trellis instead owns every Account (including the built-in `default`) in
//! its explicit host state directory: metadata under
//! `<state_dir>/commandcode-accounts/`, and each Account's captured login JSON
//! encrypted in the Windows system credential store (the unified Trellis
//! credential namespace, domain `commandcode`). No auth JSON is persisted as a
//! plaintext static file. A login runs the CLI against a temporary `HOME`
//! under that state directory; `snapshot` reads the finished auth JSON, stores
//! it encrypted, verifies the stored value, and deletes the temporary home
//! (also on encryption failure, so plaintext is never kept as a fallback).
//! Only temporary login homes carrying the host's ownership marker and no
//! live login lock are cleaned up at startup; links are never followed, and
//! older account data is left untouched and never read or migrated.
//! The host injects the selected Account's key as `COMMAND_CODE_API_KEY`
//! (the CLI reads that variable before its auth file). The original CLI global
//! login and process environment key are never read or modified. No key
//! reaches a client.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Id of the built-in Account: the Trellis-owned default login.
pub const BUILTIN_ACCOUNT_ID: &str = "default";
/// Name shown when the auth file does not carry a user name.
pub const ACCOUNT_NAME_FALLBACK: &str = "Command Code";
const AUTH_DIR_NAME: &str = ".commandcode";
const AUTH_FILE_NAME: &str = "auth.json";
const ACCOUNTS_DIR_NAME: &str = "commandcode-accounts";
const STORE_FILE_NAME: &str = "accounts.json";
const LOGIN_DIR_SUFFIX: &str = "-login";
const LOGIN_OWNER_FILE_NAME: &str = ".trellis-commandcode-login";
const LOGIN_REVOKED_FILE_NAME: &str = ".trellis-commandcode-login-revoked";
const LOGIN_LOCK_FILE_SUFFIX: &str = ".lock";
const LOGIN_OWNER_MARKER: &str = "trellis-commandcode-login-v1";
const LOGIN_REVOKED_MARKER: &str = "trellis-commandcode-login-revoked-v1";
const MAX_NAME_CHARS: usize = 40;
const API_KEY_ENV: &str = "COMMAND_CODE_API_KEY";
const API_BASE: &str = "https://api.commandcode.ai";

/// The process-wide host state directory installed at boot. The first install
/// wins so a later boot path cannot silently move the Account store.
static STATE_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);
/// In-process lock paired with `<store>.lock` for load-modify-save operations.
static STORE_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Point the Command Code Account store at the host's locked state directory.
/// Desktop passes its app-data directory; `troupe-server` passes its account
/// state directory.
pub fn install_state_dir(state_dir: PathBuf) {
    let mut slot = STATE_DIR.write().unwrap_or_else(|error| error.into_inner());
    if slot.is_some() {
        log::debug!("[commandcode-accounts] state directory is already installed; keeping it");
        return;
    }
    *slot = Some(state_dir);
    drop(slot);
    // No login console from this process is active at boot: remove any
    // owned temporary login home left by a crashed/interrupted CLI login,
    // without touching legacy account data or following links.
    cleanup_stale_login_homes();
}

#[cfg(test)]
pub(crate) struct StateDirTestGuard {
    _gate: std::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
impl Drop for StateDirTestGuard {
    fn drop(&mut self) {
        *STATE_DIR.write().unwrap_or_else(|error| error.into_inner()) = None;
    }
}

#[cfg(test)]
pub(crate) fn set_state_dir_for_test(dir: &Path) -> StateDirTestGuard {
    static GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let gate = GATE.lock().unwrap_or_else(|error| error.into_inner());
    *STATE_DIR.write().unwrap_or_else(|error| error.into_inner()) = Some(dir.to_path_buf());
    cleanup_stale_login_homes();
    StateDirTestGuard { _gate: gate }
}

fn state_dir() -> Option<PathBuf> {
    STATE_DIR
        .read()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

struct StoreLock {
    _memory: parking_lot::MutexGuard<'static, ()>,
    _file: std::fs::File,
}

/// A secret-free view of one Command Code login.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandCodeAccountView {
    pub id: String,
    pub name: String,
    /// `true` for the Trellis-owned default Account (`default`).
    pub builtin: bool,
    /// `true` when a key is present, `false` when it is signed out, `null`
    /// when the host could not read the file.
    pub signed_in: Option<bool>,
}

/// The account snapshot every transport returns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandCodeAccountsSnapshot {
    // JSON key stays `accounts`; these are display names, never secrets.
    #[serde(rename = "accounts")]
    pub accounts: Vec<CommandCodeAccountView>,
    pub default_account_id: String,
    // JSON key stays `projectAccounts`; unused for Command Code.
    #[serde(rename = "projectAccounts")]
    pub project_accounts: BTreeMap<String, String>,
    // JSON key stays `chatAccounts`; unused for Command Code.
    #[serde(rename = "chatAccounts")]
    pub chat_accounts: BTreeMap<String, String>,
    /// Always `false`: one Account at a time, chosen by `default_account_id`.
    pub auto_switch: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAccount {
    id: String,
    name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoreFile {
    #[serde(default)]
    accounts: Vec<StoredAccount>,
    #[serde(default)]
    default_account_id: Option<String>,
    /// Trellis's display name for the built-in Account.
    #[serde(default)]
    builtin_name: Option<String>,
}

/// The Account list as the settings group shows it.
#[must_use]
pub fn snapshot() -> CommandCodeAccountsSnapshot {
    // The lock is held while `capture_login` may read a finished CLI login,
    // encrypt it into the OS credential store and delete its temporary home,
    // so a concurrent add/remove cannot race it. A missing state dir or an
    // unusable lock never falls back to a global login or the process
    // environment: the snapshot simply sees no Account.
    let guard = lock_store();
    let locked = guard.is_ok();
    if let Err(error) = &guard {
        log::warn!("[commandcode-accounts] snapshot without lock: {error}");
    }
    let store = load_store();
    // A finished `cmdc login` in any Account's temporary home is captured into
    // that Account's encrypted credential-store entry here, so a client polling
    // the list captures it. The default Account uses the same isolated flow and
    // never reads the CLI global file.
    if locked {
        capture_login(BUILTIN_ACCOUNT_ID);
        for account in &store.accounts {
            capture_login(&account.id);
        }
    }
    let builtin_auth = read_auth(BUILTIN_ACCOUNT_ID);
    let builtin_auth_ref = builtin_auth.as_ref().ok().and_then(Option::as_ref);
    let builtin_signed_in = match &builtin_auth {
        Ok(value) => Some(auth_key(value.as_ref()).is_some()),
        Err(()) => None,
    };
    let builtin_name = store
        .builtin_name
        .clone()
        .or_else(|| auth_user_name(builtin_auth_ref))
        .unwrap_or_else(|| ACCOUNT_NAME_FALLBACK.to_string());
    let mut accounts = vec![CommandCodeAccountView {
        id: BUILTIN_ACCOUNT_ID.to_string(),
        name: builtin_name,
        builtin: true,
        signed_in: builtin_signed_in,
    }];
    for stored in &store.accounts {
        let auth = read_auth(&stored.id);
        let signed_in = match &auth {
            Ok(value) => Some(auth_key(value.as_ref()).is_some()),
            Err(()) => None,
        };
        accounts.push(CommandCodeAccountView {
            id: stored.id.clone(),
            name: stored.name.clone(),
            builtin: false,
            signed_in,
        });
    }
    let default_account_id = store
        .default_account_id
        .filter(|id| accounts.iter().any(|account| &account.id == id))
        .unwrap_or_else(|| BUILTIN_ACCOUNT_ID.to_string());
    CommandCodeAccountsSnapshot {
        accounts,
        default_account_id,
        project_accounts: BTreeMap::new(),
        chat_accounts: BTreeMap::new(),
        auto_switch: false,
    }
}

/// Add an Account, signed out until its `cmdc login` lands.
pub fn add(name: &str) -> Result<CommandCodeAccountView, String> {
    let name = validate_name(name)?;
    let _guard = lock_store()?;
    let mut store = load_store();
    let builtin_name = store
        .builtin_name
        .as_deref()
        .unwrap_or(ACCOUNT_NAME_FALLBACK);
    if store
        .accounts
        .iter()
        .any(|account| account.name.eq_ignore_ascii_case(&name))
        || builtin_name.eq_ignore_ascii_case(&name)
    {
        return Err(format!("An account named \"{name}\" already exists"));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let dir = account_dir(&id).ok_or_else(|| "Could not create the account folder".to_string())?;
    let dir_existed = std::fs::symlink_metadata(&dir).is_ok();
    std::fs::create_dir_all(&dir).map_err(|error| {
        log::warn!("[commandcode-accounts] could not create the account folder: {error}");
        "Could not create the account folder".to_string()
    })?;
    store.accounts.push(StoredAccount {
        id: id.clone(),
        name: name.clone(),
    });
    if let Err(error) = save_store(&store) {
        if !dir_existed {
            remove_empty_dir(&dir);
        }
        return Err(error);
    }
    log::info!("[commandcode-accounts] account added");
    Ok(CommandCodeAccountView {
        id,
        name,
        builtin: false,
        signed_in: Some(false),
    })
}

/// Rename the built-in Account or an added one. Display only.
pub fn rename(account_id: &str, name: &str) -> Result<(), String> {
    let name = validate_name(name)?;
    let _guard = lock_store()?;
    let mut store = load_store();
    if account_id == BUILTIN_ACCOUNT_ID {
        if store
            .accounts
            .iter()
            .any(|account| account.name.eq_ignore_ascii_case(&name))
        {
            return Err(format!("An account named \"{name}\" already exists"));
        }
        store.builtin_name = Some(name);
    } else {
        let builtin_name = store
            .builtin_name
            .as_deref()
            .unwrap_or(ACCOUNT_NAME_FALLBACK);
        if store
            .accounts
            .iter()
            .any(|account| account.id != account_id && account.name.eq_ignore_ascii_case(&name))
            || builtin_name.eq_ignore_ascii_case(&name)
        {
            return Err(format!("An account named \"{name}\" already exists"));
        }
        let account = store
            .accounts
            .iter_mut()
            .find(|account| account.id == account_id)
            .ok_or_else(|| "That Command Code account does not exist".to_string())?;
        account.name = name;
    }
    save_store(&store)?;
    log::info!("[commandcode-accounts] account renamed");
    Ok(())
}

/// Choose the Account the Command Code agent runs on.
pub fn set_default(account_id: &str) -> Result<(), String> {
    let _guard = lock_store()?;
    let mut store = load_store();
    if account_id != BUILTIN_ACCOUNT_ID
        && !store
            .accounts
            .iter()
            .any(|account| account.id == account_id)
    {
        return Err("That Command Code account does not exist".to_string());
    }
    if key(account_id).is_none() {
        return Err("That Command Code account is not signed in. Sign in to it first.".to_string());
    }
    store.default_account_id = Some(account_id.to_string());
    save_store(&store)?;
    log::info!("[commandcode-accounts] default account updated");
    Ok(())
}

/// Remove an added Account and revoke its stored login. Unowned/legacy login
/// directories and non-empty account folders are preserved.
pub fn remove(account_id: &str) -> Result<(), String> {
    if account_id == BUILTIN_ACCOUNT_ID {
        return Err("The built-in account cannot be removed".to_string());
    }
    let _guard = lock_store()?;
    let mut store = load_store();
    if !store
        .accounts
        .iter()
        .any(|account| account.id == account_id)
    {
        return Err("That Command Code account does not exist".to_string());
    }
    if crate::acp::cli_credential_lifecycle::delete_file(
        crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
        account_id,
        "auth",
    )
    .is_err()
    {
        log::warn!("[commandcode-accounts] could not revoke the encrypted login");
        return Err("Could not remove that Command Code account".to_string());
    }
    if invalidate_owned_login_home(account_id).is_err() {
        log::warn!("[commandcode-accounts] could not invalidate the temporary login home");
        return Err("Could not remove that Command Code account".to_string());
    }
    store.accounts.retain(|account| account.id != account_id);
    if store.default_account_id.as_deref() == Some(account_id) {
        store.default_account_id = None;
    }
    save_store(&store)?;
    if let Some(dir) = account_dir(account_id) {
        remove_empty_dir(&dir);
    }
    log::info!("[commandcode-accounts] account removed");
    Ok(())
}

/// Sign an Account out. Every Account (including the built-in one) only loses
/// its Trellis-owned stored auth; the original CLI global login is untouched.
/// A still-running login for the Account is revoked so it cannot capture and
/// sign the Account back in later.
pub fn logout(account_id: &str) -> Result<(), String> {
    let _guard = lock_store()?;
    if account_id != BUILTIN_ACCOUNT_ID
        && !load_store()
            .accounts
            .iter()
            .any(|account| account.id == account_id)
    {
        return Err("That Command Code account does not exist".to_string());
    }
    if let Err(_error) = crate::acp::cli_credential_lifecycle::delete_file(
        crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
        account_id,
        "auth",
    ) {
        log::warn!("[commandcode-accounts] could not remove the encrypted login");
        return Err("Could not sign out of that account".to_string());
    }
    if invalidate_owned_login_home(account_id).is_err() {
        log::warn!("[commandcode-accounts] could not invalidate the temporary login home");
        return Err("Could not sign out of that account".to_string());
    }
    log::info!("[commandcode-accounts] account signed out");
    Ok(())
}

/// Open the CLI's login for one Account in a new console.
///
/// The CLI is an Ink TUI that needs a real terminal, so the host starts a
/// console. Every Account, including the built-in default, logs in against a
/// temporary home under the host state directory; [`snapshot`] captures the
/// finished auth JSON encrypted into the OS credential store and deletes the
/// temporary home. The original CLI global login is never read or modified.
pub fn start_login(account_id: &str) -> Result<(), String> {
    let _guard = lock_store()?;
    if account_id != BUILTIN_ACCOUNT_ID
        && !load_store()
            .accounts
            .iter()
            .any(|account| account.id == account_id)
    {
        return Err("That Command Code account does not exist".to_string());
    }
    start_login_console(account_id)
}

/// Sign an Account in with an explicitly submitted API key.
///
/// This is the key-only fallback branch: it validates the key against the
/// Command Code API for the chosen Account and stores the resulting auth JSON
/// in the existing encrypted credential store. It never opens a browser or a
/// login console. A rejected or unstorable key leaves the previous encrypted
/// binding untouched, and a successful replacement revokes any in-flight CLI
/// OAuth login home so its late auth file can never overwrite the new key.
pub async fn start_login_with_api_key(account_id: &str, api_key: &str) -> Result<(), String> {
    start_login_with_api_key_at(api_base(), account_id, api_key).await
}

/// The production wrapper above always passes [`api_base()`]; tests pass a
/// local synthetic base explicitly to this shared implementation.
async fn start_login_with_api_key_at(
    base: &str,
    account_id: &str,
    api_key: &str,
) -> Result<(), String> {
    let key = normalize_api_key(api_key)?;
    {
        let _guard = lock_store()?;
        ensure_account_exists(account_id, &load_store())?;
    }
    validate_api_key_at(base, &key).await?;
    let _guard = lock_store()?;
    ensure_account_exists(account_id, &load_store())?;
    let previous = store_api_key_binding(account_id, &key)?;
    if invalidate_owned_login_home(account_id).is_err() {
        log::warn!(
            "[commandcode-accounts] could not revoke the in-flight login after API key sign-in"
        );
        if restore_auth_binding(account_id, previous.as_deref()).is_err() {
            log::warn!("[commandcode-accounts] could not restore the previous credential binding");
        }
        return Err("Could not finish Command Code API key sign-in".to_string());
    }
    log::info!("[commandcode-accounts] API key credential stored encrypted");
    Ok(())
}

fn ensure_account_exists(account_id: &str, store: &StoreFile) -> Result<(), String> {
    if account_id == BUILTIN_ACCOUNT_ID
        || store
            .accounts
            .iter()
            .any(|account| account.id == account_id)
    {
        Ok(())
    } else {
        Err("That Command Code account does not exist".to_string())
    }
}

fn normalize_api_key(api_key: &str) -> Result<String, String> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err("Enter a Command Code API key.".to_string());
    }
    if key.chars().any(char::is_control) {
        return Err("That Command Code API key is not valid.".to_string());
    }
    Ok(key.to_string())
}

/// The trusted official Command Code API base. This is a compile-time
/// constant: no inherited environment variable (including
/// `COMMANDCODE_API_URL`) is ever consulted for validation or usage.
fn api_base() -> &'static str {
    API_BASE
}

fn api_url(base: &str, path: &str, query: &[(String, String)]) -> String {
    let mut url = format!("{base}{path}");
    if !query.is_empty() {
        let pairs: Vec<String> = query
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect();
        url.push('?');
        url.push_str(&pairs.join("&"));
    }
    url
}

/// Ask the Command Code API who the key belongs to. Only a 2xx JSON answer
/// proves the key is accepted; failures never echo, log, or return the key.
async fn validate_api_key_at(base: &str, api_key: &str) -> Result<(), String> {
    let url = api_url(
        base,
        "/alpha/whoami",
        &[("limits".to_string(), "1".to_string())],
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "Could not check that Command Code API key".to_string())?;
    let response = client
        .get(url)
        .bearer_auth(api_key)
        .send()
        .await
        .map_err(|_| {
            log::warn!("[commandcode-accounts] API key validation request failed");
            "Could not reach the Command Code API to check that key".to_string()
        })?;
    if !response.status().is_success() {
        log::warn!(
            "[commandcode-accounts] API key validation rejected with status {}",
            response.status().as_u16()
        );
        return Err("That Command Code API key was not accepted".to_string());
    }
    response.json::<Value>().await.map_err(|_| {
        log::warn!("[commandcode-accounts] API key validation answer was unreadable");
        "The Command Code API sent an unreadable answer".to_string()
    })?;
    Ok(())
}

/// Store the API-key auth JSON in the existing encrypted credential store and
/// verify it reads back. On failure, restore the previous binding (or remove
/// the new one when there was none). Returns the previous raw auth bytes so a
/// later step can roll back too.
fn store_api_key_binding(account_id: &str, api_key: &str) -> Result<Option<Vec<u8>>, String> {
    let previous = crate::acp::cli_credential_lifecycle::load_file(
        crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
        account_id,
        "auth",
    )
    .map_err(|_| "Could not read the stored Command Code credential".to_string())?;
    let auth = serde_json::json!({ "apiKey": api_key });
    let bytes = serde_json::to_vec(&auth)
        .map_err(|_| "Could not prepare the Command Code login".to_string())?;
    let stored = crate::acp::cli_credential_lifecycle::store_file(
        crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
        account_id,
        "auth",
        &bytes,
    )
    .and_then(|()| {
        match crate::acp::cli_credential_lifecycle::load_file(
            crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
            account_id,
            "auth",
        ) {
            Ok(Some(saved)) if saved == bytes => Ok(()),
            _ => Err("stored login did not read back".to_string()),
        }
    });
    if let Err(_error) = stored {
        if restore_auth_binding(account_id, previous.as_deref()).is_err() {
            log::warn!("[commandcode-accounts] could not restore the previous credential binding");
        }
        log::warn!(
            "[commandcode-accounts] could not store the API key credential encrypted; previous binding kept"
        );
        return Err("Could not store the Command Code API key securely".to_string());
    }
    Ok(previous)
}

fn restore_auth_binding(account_id: &str, previous: Option<&[u8]>) -> Result<(), String> {
    match previous {
        Some(bytes) => crate::acp::cli_credential_lifecycle::store_file(
            crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
            account_id,
            "auth",
            bytes,
        ),
        None => crate::acp::cli_credential_lifecycle::delete_file(
            crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
            account_id,
            "auth",
        ),
    }
}

/// The key the CLI should use for an Account.
#[must_use]
pub fn key(account_id: &str) -> Option<String> {
    auth_key(read_auth(account_id).as_ref().ok().and_then(Option::as_ref))
}

/// Inject the selected Account into a Command Code agent spawn.
///
/// Only a Command Code agent is touched. An explicit key in the agent env wins.
pub fn prepare_config(config: &mut crate::acp::config::AgentConfig) -> Result<(), String> {
    prepare_config_for(config, None)
}

/// [`prepare_config`] for an explicit routing-slot account id. `None` uses the
/// host's selected default Account; `Some(id)` pins the spawn to that real
/// account and refuses a missing or signed-out one instead of silently falling
/// back to another account.
pub fn prepare_config_for(
    config: &mut crate::acp::config::AgentConfig,
    account_id: Option<&str>,
) -> Result<(), String> {
    if !is_command_code(config) {
        return Ok(());
    }
    if config
        .env
        .get(API_KEY_ENV)
        .is_some_and(|value| !value.is_empty())
    {
        return Ok(());
    }
    let snapshot = snapshot();
    let requested = account_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .or(Some(snapshot.default_account_id.as_str()))
        .ok_or_else(|| "Command Code has no account selected".to_string())?;
    let account = snapshot
        .accounts
        .iter()
        .find(|account| account.id == requested)
        .cloned()
        .ok_or_else(|| {
            format!("The Command Code account \"{requested}\" does not exist on this host")
        })?;
    let Some(api_key) = key(&account.id) else {
        return Err(format!(
            "The Command Code account \"{}\" is not signed in. Sign in to it in Settings → Agents → Accounts, then retry.",
            account.name
        ));
    };
    config.env.insert(API_KEY_ENV.to_string(), api_key);
    Ok(())
}

/// The selected Account's usage: plan and credit windows from the CLI API.
pub async fn usage() -> Result<Value, String> {
    usage_with_base(api_base()).await
}

/// Production usage always passes [`api_base()`]; tests pass a local synthetic
/// base explicitly to this shared implementation.
async fn usage_with_base(base: &str) -> Result<Value, String> {
    let snapshot = snapshot();
    let account_id = snapshot.default_account_id.clone();
    let account_name = snapshot
        .accounts
        .iter()
        .find(|account| account.id == account_id)
        .map_or_else(
            || ACCOUNT_NAME_FALLBACK.to_string(),
            |account| account.name.clone(),
        );
    let api_key = key(&account_id)
        .ok_or_else(|| format!("The Command Code account \"{account_name}\" is not signed in"))?;
    let client = reqwest::Client::new();
    let checked_at = chrono::Utc::now().timestamp_millis();
    let get = |path: &str, query: Vec<(String, String)>| {
        let url = api_url(base, path, &query);
        let request = client.get(url).bearer_auth(&api_key);
        async move {
            let response = request.send().await.map_err(|error| {
                log::warn!("[commandcode-accounts] usage request failed: {error}");
                "Could not reach the Command Code API".to_string()
            })?;
            if !response.status().is_success() {
                return Err(format!(
                    "The Command Code API answered {}",
                    response.status()
                ));
            }
            response
                .json::<Value>()
                .await
                .map_err(|_| "The Command Code API sent an unreadable answer".to_string())
        }
    };
    let whoami = match get(
        "/alpha/whoami",
        vec![("limits".to_string(), "1".to_string())],
    )
    .await
    {
        Ok(value) => value,
        Err(message) => {
            return Ok(usage_error_entry(&account_id, &message, checked_at));
        }
    };
    let org_id = whoami["org"]["id"].as_str().unwrap_or_default().to_string();
    let org = if org_id.is_empty() {
        Vec::new()
    } else {
        vec![("orgId".to_string(), org_id)]
    };
    let credits = match get("/alpha/billing/credits", org.clone()).await {
        Ok(value) => value,
        Err(message) => {
            return Ok(usage_error_entry(&account_id, &message, checked_at));
        }
    };
    let subscription = match get("/alpha/billing/subscriptions", org.clone()).await {
        Ok(value) => value,
        Err(message) => {
            return Ok(usage_error_entry(&account_id, &message, checked_at));
        }
    };
    let (Some(period_start), Some(_period_end)) = (
        subscription
            .pointer("/data/currentPeriodStart")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty()),
        subscription
            .pointer("/data/currentPeriodEnd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty()),
    ) else {
        // Without a billing period the usage summary cannot be scoped to the
        // same cycle as the credit limits. Report unavailable instead of a
        // success with an unscoped total or a guessed reset time.
        return Ok(usage_unavailable_entry(
            &account_id,
            "The Command Code API did not report an active billing period",
            checked_at,
        ));
    };
    let mut summary_query = org;
    summary_query.push(("since".to_string(), period_start.to_string()));
    let summary = match get("/alpha/usage/summary", summary_query).await {
        Ok(value) => value,
        Err(message) => {
            return Ok(usage_error_entry(&account_id, &message, checked_at));
        }
    };
    Ok(usage_entry(
        &account_id,
        Some(&credits),
        Some(&subscription),
        Some(&summary),
    ))
}

/// An error read: the request failed, so there is no trustworthy usage value.
fn usage_error_entry(account_id: &str, message: &str, checked_at: i64) -> Value {
    usage_status_entry(account_id, "error", message, checked_at)
}

/// A non-error read that still cannot determine plan usage (no active period,
/// no credit limits, or no usage total for the period).
fn usage_unavailable_entry(account_id: &str, message: &str, checked_at: i64) -> Value {
    usage_status_entry(account_id, "unavailable", message, checked_at)
}

fn usage_status_entry(account_id: &str, status: &str, message: &str, checked_at: i64) -> Value {
    serde_json::json!({
        "accountId": account_id,
        "status": status,
        "planType": null,
        "windows": [],
        "checkedAt": checked_at,
        "message": message,
    })
}

/// Command Code CLI's own plan allowance table (`getPlanInfo`). Plan ids are
/// lowercased, `_` becomes `-`, and the longest matching prefix wins.
fn commandcode_plan_monthly_credits(plan_id: &str) -> Option<f64> {
    const PLANS: [(&str, f64); 9] = [
        ("individual-provider", 15.0),
        ("individual-pro-v1", 80.0),
        ("individual-go-v1", 10.0),
        ("individual-ultra", 300.0),
        ("individual-goat", 70.0),
        ("individual-max", 150.0),
        ("individual-pro", 30.0),
        ("individual-go", 10.0),
        ("teams-pro", 40.0),
    ];
    let normalized = plan_id.to_ascii_lowercase().replace('_', "-");
    PLANS
        .iter()
        .find(|(prefix, _)| normalized.starts_with(prefix))
        .map(|(_, credits)| *credits)
}

fn usage_entry(
    account_id: &str,
    credits: Option<&Value>,
    subscription: Option<&Value>,
    summary: Option<&Value>,
) -> Value {
    let checked_at = chrono::Utc::now().timestamp_millis();
    let (Some(credits), Some(subscription), Some(summary)) = (credits, subscription, summary)
    else {
        return usage_unavailable_entry(
            account_id,
            "The Command Code API did not report complete usage data",
            checked_at,
        );
    };
    let period_end = subscription
        .pointer("/data/currentPeriodEnd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let period_start = subscription
        .pointer("/data/currentPeriodStart")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let (Some(_period_start), Some(period_end)) = (period_start, period_end) else {
        return usage_unavailable_entry(
            account_id,
            "The Command Code API did not report an active billing period",
            checked_at,
        );
    };
    let credits_number = |key: &str| {
        credits
            .get("credits")
            .and_then(|value| value.get(key))
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0)
    };
    let (Some(monthly), Some(purchased), Some(free)) = (
        credits_number("monthlyCredits"),
        credits_number("purchasedCredits"),
        credits_number("freeCredits"),
    ) else {
        return usage_unavailable_entry(
            account_id,
            "The Command Code API did not report complete credit limits",
            checked_at,
        );
    };
    let total_remaining = monthly + purchased + free;
    let Some(total_spent) = summary
        .get("totalCost")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
    else {
        return usage_unavailable_entry(
            account_id,
            "The Command Code API did not report usage for the current billing period",
            checked_at,
        );
    };
    let plan = subscription
        .pointer("/data/planId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            credits
                .pointer("/credits/planId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        });
    let plan_monthly =
        if subscription.pointer("/data/status").and_then(Value::as_str) == Some("active") {
            subscription
                .pointer("/data/planId")
                .and_then(Value::as_str)
                .and_then(commandcode_plan_monthly_credits)
        } else {
            None
        };
    // Official CLI projectUsageView:
    // active known plan -> max(plan allowance, monthly remaining) + extras;
    // unknown/inactive plan -> spent + remaining. `totalRemaining` stays the
    // sum of all remaining credits, so used = totalPool - totalRemaining.
    let total_pool = match plan_monthly {
        Some(allowance) => allowance.max(monthly) + purchased + free,
        None => total_spent + total_remaining,
    };
    if !(total_pool.is_finite() && total_pool > 0.0) {
        return usage_unavailable_entry(
            account_id,
            "Command Code did not report enough plan or usage data for this account",
            checked_at,
        );
    }
    let percent = ((total_pool - total_remaining) / total_pool * 100.0).clamp(0.0, 100.0);
    serde_json::json!({
        "accountId": account_id,
        "status": "ok",
        "planType": plan,
        "windows": [{
            "kind": "credits",
            "percent": percent,
            "resetsAt": period_end,
            "windowDurationMins": null,
        }],
        "checkedAt": checked_at,
        "message": null,
    })
}

/// The CLI's own shim names.
const CLI_STEMS: [&str; 4] = ["cmdc", "command-code", "commandcode", "command_code"];

fn stem_of(value: &str) -> String {
    Path::new(value)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// Whether a spawn config is Command Code's CLI, so its Account's key is
/// injected. Accepts the catalog's resolved shim (`cmdc`, `cmdc.cmd`, an
/// absolute path to it), the npm `cmd.cmd` shim (never `cmd.exe`), an old
/// hand-written `cmd /c cmdc acp`, and the catalog's `npx -y command-code acp`
/// fallback.
fn is_command_code(config: &crate::acp::config::AgentConfig) -> bool {
    let stem = stem_of(&config.command);
    let args: Vec<String> = config
        .args
        .iter()
        .map(|arg| arg.to_ascii_lowercase())
        .collect();
    let has_acp = args.iter().any(|arg| arg == "acp");
    // npm also installs a `cmd` shim. Only its `.cmd`/`.bat` batch shim is
    // Command Code; `cmd.exe` and a bare `cmd` are Windows' command shell.
    let cmd_shim = stem == "cmd"
        && Path::new(&config.command)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    let direct = CLI_STEMS.contains(&stem.as_str()) || cmd_shim;
    // `cmd /c cmdc acp`: the wrapped name is what identifies the CLI.
    let wrapped = stem == "cmd"
        && args
            .iter()
            .any(|arg| CLI_STEMS.contains(&stem_of(arg).as_str()));
    // `npx -y command-code@<version> acp`.
    let via_npx = stem == "npx"
        && args.iter().any(|arg| {
            arg == "command-code"
                || arg.starts_with("command-code@")
                || arg.starts_with("@command-code/")
        });
    (direct || wrapped || via_npx) && has_acp
}

fn validate_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("An account name is required".to_string());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!(
            "An account name can have at most {MAX_NAME_CHARS} characters"
        ));
    }
    if name.chars().any(char::is_control) {
        return Err("An account name cannot contain control characters".to_string());
    }
    Ok(name.to_string())
}

fn accounts_root() -> Option<PathBuf> {
    Some(state_dir()?.join(ACCOUNTS_DIR_NAME))
}

fn store_path() -> Option<PathBuf> {
    Some(accounts_root()?.join(STORE_FILE_NAME))
}

fn account_dir(account_id: &str) -> Option<PathBuf> {
    if account_id.is_empty()
        || (account_id != BUILTIN_ACCOUNT_ID && !account_id.chars().all(|c| c.is_ascii_hexdigit()))
    {
        return None;
    }
    Some(accounts_root()?.join(account_id))
}

fn login_home(account_id: &str) -> Option<PathBuf> {
    let dir = account_dir(account_id)?;
    let name = dir.file_name()?.to_str()?;
    Some(dir.with_file_name(format!("{name}{LOGIN_DIR_SUFFIX}")))
}

fn login_lock_path(home: &Path) -> Option<PathBuf> {
    let mut name = home.file_name()?.to_os_string();
    name.push(LOGIN_LOCK_FILE_SUFFIX);
    Some(home.with_file_name(name))
}

fn login_account_id<'a>(name: &'a str, suffix: &str) -> Option<&'a str> {
    let id = name.strip_suffix(suffix)?;
    if id == BUILTIN_ACCOUNT_ID || (!id.is_empty() && id.chars().all(|c| c.is_ascii_hexdigit())) {
        Some(id)
    } else {
        None
    }
}

fn login_account_from_dir_name(name: &str) -> Option<&str> {
    login_account_id(name, LOGIN_DIR_SUFFIX)
}

fn login_account_from_lock_name(name: &str) -> Option<&str> {
    let stem = name.strip_suffix(LOGIN_LOCK_FILE_SUFFIX)?;
    login_account_id(stem, LOGIN_DIR_SUFFIX)
}

fn login_owner_content(account_id: &str) -> String {
    format!("{LOGIN_OWNER_MARKER}\n{account_id}\n")
}

fn login_revoked_content(account_id: &str) -> String {
    format!("{LOGIN_REVOKED_MARKER}\n{account_id}\n")
}

/// A reparse point (junction/symlink), which cleanup must never follow.
fn is_link_like(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        /// `FILE_ATTRIBUTE_REPARSE_POINT`.
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn is_plain_dir(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => !is_link_like(&metadata) && metadata.is_dir(),
        Err(_) => false,
    }
}

fn marker_matches(path: &Path, expected: &str) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if is_link_like(&metadata) || !metadata.is_file() || metadata.len() > 256 {
        return false;
    }
    match std::fs::read(path) {
        Ok(bytes) => bytes == expected.as_bytes(),
        Err(_) => false,
    }
}

fn owned_marker_matches(path: &Path, account_id: &str) -> bool {
    marker_matches(path, &login_owner_content(account_id))
}

/// A temporary login home is ours only when it is a real directory under the
/// Account root and carries the host's ownership marker for this Account.
fn is_owned_login_home(home: &Path, account_id: &str) -> bool {
    is_plain_dir(home) && owned_marker_matches(&home.join(LOGIN_OWNER_FILE_NAME), account_id)
}

fn is_login_revoked(home: &Path, _account_id: &str) -> bool {
    // The reserved revocation name only exists inside an owned temporary home;
    // fail closed on its presence (including malformed or linked entries)
    // without ever following a link.
    match std::fs::symlink_metadata(home.join(LOGIN_REVOKED_FILE_NAME)) {
        Ok(_) => true,
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

#[cfg(any(windows, test))]
fn write_login_owner_marker(home: &Path, account_id: &str) -> std::io::Result<()> {
    use std::io::Write;
    let path = home.join(LOGIN_OWNER_FILE_NAME);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(login_owner_content(account_id).as_bytes())?;
    file.sync_all()
}

fn write_login_revoked_marker(home: &Path, account_id: &str) -> std::io::Result<()> {
    use std::io::Write;
    let path = home.join(LOGIN_REVOKED_FILE_NAME);
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(mut file) => {
            let written = file
                .write_all(login_revoked_content(account_id).as_bytes())
                .and_then(|()| file.sync_all());
            if written.is_err() {
                drop(file);
                let _ = std::fs::remove_file(&path);
            }
            written
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            if marker_matches(&path, &login_revoked_content(account_id)) {
                Ok(())
            } else {
                Err(error)
            }
        }
        Err(error) => Err(error),
    }
}

/// Revoke or remove only a temporary login home proven to be this app's.
/// Legacy/unowned/symlinked `*-login` entries are left untouched. An active
/// login keeps its home (whose lock sidecar is held elsewhere) but gets a
/// persistent revocation marker so it can never be captured later; a stale
/// owned home is deleted outright.
fn invalidate_owned_login_home(account_id: &str) -> Result<(), std::io::Error> {
    let Some(home) = login_home(account_id) else {
        return Ok(());
    };
    match std::fs::symlink_metadata(&home) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    if !is_owned_login_home(&home, account_id) {
        return Ok(());
    }
    // Mark revoked first so even an active/failed-cleanup login cannot be
    // captured later. Removing an inactive home also removes this marker.
    let revoked = write_login_revoked_marker(&home, account_id);
    let Some(lock_path) = login_lock_path(&home) else {
        remove_dir_no_follow(&home)?;
        return Ok(());
    };
    let lock_present = !matches!(
        std::fs::symlink_metadata(&lock_path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    );
    if !lock_present {
        remove_dir_no_follow(&home)?;
        return Ok(());
    }
    if let Some(lock) = claim_owned_stale_login_lock(account_id, &lock_path) {
        let removed = remove_dir_no_follow(&home);
        release_login_lock(lock, &lock_path);
        removed?;
        return Ok(());
    }
    // A held lock (or an unproven sidecar) means the login is still active.
    // Keep its home, but require the revocation marker; if writing it failed,
    // remove the owned home as a fail-safe so it has no owner marker left to
    // capture with.
    if let Err(error) = revoked {
        log::warn!(
            "[commandcode-accounts] could not mark active login revoked: {:?}",
            error.kind()
        );
        remove_dir_no_follow(&home)?;
    }
    Ok(())
}

/// A lock sidecar is proven to be this app's only when its regular, non-link
/// file carries the same marker for the matching Account.
fn claim_owned_stale_login_lock(account_id: &str, lock_path: &Path) -> Option<std::fs::File> {
    if !owned_marker_matches(lock_path, account_id) {
        return None;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(lock_path)
        .ok()?;
    match file.try_lock() {
        Ok(()) => Some(file),
        Err(_) => None,
    }
}

#[cfg(any(windows, test))]
fn prepare_login_lock(account_id: &str, lock_path: &Path) -> Result<std::fs::File, String> {
    if std::fs::symlink_metadata(lock_path).is_ok() {
        let Some(existing) = claim_owned_stale_login_lock(account_id, lock_path) else {
            return Err("Could not prepare the login folder".to_string());
        };
        release_login_lock(existing, lock_path);
    }
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(lock_path)
        .map_err(|error| {
            log::warn!(
                "[commandcode-accounts] could not create the login lock: {:?}",
                error.kind()
            );
            "Could not prepare the login folder".to_string()
        })?;
    if let Err(error) = file.try_lock() {
        log::warn!(
            "[commandcode-accounts] could not lock the login folder: {:?}",
            error
        );
        drop(file);
        let _ = std::fs::remove_file(lock_path);
        return Err("Could not prepare the login folder".to_string());
    }
    use std::io::Write;
    if let Err(error) = file
        .write_all(login_owner_content(account_id).as_bytes())
        .and_then(|()| file.sync_all())
    {
        log::warn!(
            "[commandcode-accounts] could not record the login owner: {:?}",
            error.kind()
        );
        drop(file);
        let _ = std::fs::remove_file(lock_path);
        return Err("Could not prepare the login folder".to_string());
    }
    Ok(file)
}

/// Remove an activity lock sidecar while its lock is still held, then release
/// it; retry after release only if the platform refused the held delete.
fn release_login_lock(lock: std::fs::File, lock_path: &Path) {
    let held_delete = std::fs::remove_file(lock_path);
    drop(lock);
    if held_delete.is_err() && std::fs::symlink_metadata(lock_path).is_ok() {
        if let Err(error) = std::fs::remove_file(lock_path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!(
                    "[commandcode-accounts] could not remove the login lock: {:?}",
                    error.kind()
                );
            }
        }
    }
}

/// Remove a temporary login home proven to be this app's and no longer active
/// (no lock sidecar, or the sidecar's lock is free). Unrelated `*-login`
/// entries, legacy Account data, and links are left untouched. `snapshot` and
/// credential capture never read legacy account auth files, and startup never
/// migrates or deletes them.
fn cleanup_stale_login_homes() {
    let Some(root) = accounts_root() else {
        return;
    };
    let Ok(root_metadata) = std::fs::symlink_metadata(&root) else {
        return;
    };
    if is_link_like(&root_metadata) || !root_metadata.is_dir() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    let mut candidate_dirs = Vec::new();
    let mut candidate_locks = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if let Some(account_id) = login_account_from_dir_name(name) {
            candidate_dirs.push((account_id.to_string(), entry.path()));
        } else if let Some(account_id) = login_account_from_lock_name(name) {
            candidate_locks.push((account_id.to_string(), entry.path()));
        }
    }
    for (account_id, home) in candidate_dirs {
        if !is_owned_login_home(&home, &account_id) {
            continue;
        }
        let Some(lock_path) = login_lock_path(&home) else {
            continue;
        };
        if std::fs::symlink_metadata(&lock_path).is_ok() {
            // An active lock, or an unproven/odd sidecar, keeps the home.
            let Some(lock) = claim_owned_stale_login_lock(&account_id, &lock_path) else {
                continue;
            };
            remove_dir(&home);
            release_login_lock(lock, &lock_path);
        } else {
            remove_dir(&home);
        }
    }
    for (account_id, lock_path) in candidate_locks {
        let Some(lock) = claim_owned_stale_login_lock(&account_id, &lock_path) else {
            continue;
        };
        release_login_lock(lock, &lock_path);
    }
}

fn store_lock_path(store_path: &Path) -> PathBuf {
    let mut name = store_path.file_name().unwrap_or_default().to_os_string();
    name.push(".lock");
    store_path.with_file_name(name)
}

/// Exclusive lock for one load-modify-save. The OS lock is a sibling of the
/// store file inside the host state directory, so every process using the same
/// state directory waits on the same file. No user home directory is used.
fn lock_store() -> Result<StoreLock, String> {
    let memory = STORE_LOCK.lock();
    let store = store_path()
        .ok_or_else(|| "Could not access the Command Code account store".to_string())?;
    let root = store
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "Could not access the Command Code account store".to_string())?;
    if let Err(error) = std::fs::create_dir_all(&root) {
        log::warn!(
            "[commandcode-accounts] could not create the store directory before locking: {:?}",
            error.kind()
        );
        return Err("Could not create the Command Code account folder".to_string());
    }
    let path = store_lock_path(&store);
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
    {
        Ok(file) => file,
        Err(error) => {
            log::warn!(
                "[commandcode-accounts] could not open the store lock: {:?}",
                error.kind()
            );
            return Err("Could not lock the Command Code account list".to_string());
        }
    };
    if let Err(error) = file.lock() {
        log::warn!(
            "[commandcode-accounts] could not lock the store: {:?}",
            error.kind()
        );
        return Err("Could not lock the Command Code account list".to_string());
    }
    Ok(StoreLock {
        _memory: memory,
        _file: file,
    })
}

fn capture_login(account_id: &str) {
    let Some(home) = login_home(account_id) else {
        return;
    };
    if !is_owned_login_home(&home, account_id) || is_login_revoked(&home, account_id) {
        // Never read or delete a directory that is not proven to be this app's
        // temporary login home; a revoked in-flight login must never capture.
        return;
    }
    let source = home.join(AUTH_DIR_NAME).join(AUTH_FILE_NAME);
    let Ok(bytes) = std::fs::read(&source) else {
        return;
    };
    // A CLI may still be writing `auth.json`; keep an incomplete/non-JSON file
    // for the next poll. Once a complete login JSON with an apiKey is present,
    // it is either persisted encrypted or discarded, never kept plaintext.
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return;
    };
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return;
    };
    if auth_key(Some(&value)).is_none() {
        return;
    }
    let stored = crate::acp::cli_credential_lifecycle::store_file(
        crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
        account_id,
        "auth",
        text.as_bytes(),
    )
    .and_then(|()| {
        match crate::acp::cli_credential_lifecycle::load_file(
            crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
            account_id,
            "auth",
        ) {
            Ok(Some(saved)) if saved == text.as_bytes() => Ok(()),
            Ok(_) => {
                let _ = crate::acp::cli_credential_lifecycle::delete_file(
                    crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
                    account_id,
                    "auth",
                );
                Err("stored login did not read back".to_string())
            }
            Err(error) => {
                let _ = crate::acp::cli_credential_lifecycle::delete_file(
                    crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
                    account_id,
                    "auth",
                );
                Err(error)
            }
        }
    });
    match stored {
        Ok(()) => {
            remove_dir(&home);
            log::info!("[commandcode-accounts] login captured encrypted");
        }
        Err(_error) => {
            // Encryption/store failure must not fall back to the plaintext temp
            // auth.json: discard the temporary home and stay signed out.
            remove_dir(&home);
            log::warn!(
                "[commandcode-accounts] could not store the login encrypted; temporary login discarded"
            );
        }
    }
}

fn load_store() -> StoreFile {
    let Some(path) = store_path() else {
        return StoreFile::default();
    };
    let Ok(bytes) = std::fs::read(path) else {
        return StoreFile::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|error| {
        log::warn!("[commandcode-accounts] the account list is not valid JSON: {error}");
        StoreFile::default()
    })
}

fn save_store(store: &StoreFile) -> Result<(), String> {
    let path = store_path().ok_or_else(|| "Could not save the account list".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            log::warn!("[commandcode-accounts] could not create the account folder: {error}");
            "Could not save the account list".to_string()
        })?;
    }
    let bytes = serde_json::to_vec_pretty(store)
        .map_err(|_| "Could not save the account list".to_string())?;
    crate::acp::atomic_file::replace(&path, &bytes).map_err(|error| {
        log::warn!("[commandcode-accounts] could not save the account list: {error}");
        "Could not save the account list".to_string()
    })
}

/// Read one Account's captured auth JSON from the OS encrypted credential
/// store. No plaintext auth file is ever read: legal account files from an
/// older layout are ignored (no fallback). `Ok(None)` when absent, `Err(())`
/// when the credential store cannot answer or the encrypted value is corrupt.
fn read_auth(account_id: &str) -> Result<Option<Value>, ()> {
    match crate::acp::cli_credential_lifecycle::load_file(
        crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
        account_id,
        "auth",
    ) {
        Ok(Some(bytes)) => std::str::from_utf8(&bytes)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
            .map(Some)
            .ok_or_else(|| {
                log::warn!("[commandcode-accounts] stored login is not valid JSON");
            }),
        Ok(None) => Ok(None),
        Err(_) => Err(()),
    }
}

fn auth_key(auth: Option<&Value>) -> Option<String> {
    auth.and_then(|value| value.get("apiKey"))
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
}

fn auth_user_name(auth: Option<&Value>) -> Option<String> {
    auth.and_then(|value| value.get("userName"))
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .map(str::to_owned)
}

fn remove_dir(path: &Path) {
    if path.as_os_str().is_empty() {
        return;
    }
    if let Err(error) = remove_dir_no_follow(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            log::warn!("[commandcode-accounts] could not remove a folder: {error}");
        }
    }
}

/// Remove a newly-created or empty Account metadata folder only when it holds
/// no files; legacy/unknown data inside it is preserved and never recursively
/// deleted.
fn remove_empty_dir(path: &Path) {
    if path.as_os_str().is_empty() {
        return;
    }
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if !is_link_like(&metadata) && metadata.is_dir() => {
            match std::fs::remove_dir(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => log::debug!(
                    "[commandcode-accounts] kept a non-empty account folder: {:?}",
                    error.kind()
                ),
            }
        }
        Ok(_) => {}
        Err(_) => {}
    }
}

/// Recursive removal that never follows a link. A link/reparse point inside an
/// owned temporary folder removes only the link entry itself; a link at the
/// root is refused outright.
fn remove_dir_no_follow(path: &Path) -> std::io::Result<()> {
    let metadata = std::fs::symlink_metadata(path)?;
    if is_link_like(&metadata) {
        return Err(std::io::Error::other(
            "refusing to remove a link or reparse point",
        ));
    }
    if !metadata.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            "not a directory",
        ));
    }
    remove_dir_contents(path)?;
    std::fs::remove_dir(path)
}

fn remove_dir_contents(path: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let child = entry.path();
        let metadata = std::fs::symlink_metadata(&child)?;
        if is_link_like(&metadata) {
            remove_link_entry(&child, &metadata)?;
        } else if metadata.is_dir() {
            remove_dir_contents(&child)?;
            std::fs::remove_dir(&child)?;
        } else {
            std::fs::remove_file(&child)?;
        }
    }
    Ok(())
}

fn remove_link_entry(path: &Path, metadata: &std::fs::Metadata) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        /// `FILE_ATTRIBUTE_DIRECTORY`.
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
        if metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0 {
            std::fs::remove_dir(path)
        } else {
            std::fs::remove_file(path)
        }
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        std::fs::remove_file(path)
    }
}

#[cfg(windows)]
fn login_console_command(cli: &Path, home: &Path) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    /// `CREATE_NEW_CONSOLE`.
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    let mut command = std::process::Command::new("cmd");
    command
        .arg("/c")
        .arg(cli)
        .arg("login")
        .creation_flags(CREATE_NEW_CONSOLE)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env_remove(API_KEY_ENV);
    // The login console is a CLI child: it keeps its isolated home and never
    // receives the launcher's real-profile source variables. Only the direct
    // host browser opener restores the normal browser profile.
    crate::process_util::strip_profile_env_from_command(&mut command);
    command
}

/// Removes a temporary login home if the login console could not be started,
/// including on an early error return or unwind.
#[cfg(windows)]
struct LoginHomeGuard {
    home: PathBuf,
    armed: bool,
}

#[cfg(windows)]
impl LoginHomeGuard {
    fn disarm(mut self) {
        self.armed = false;
    }
}

#[cfg(windows)]
impl Drop for LoginHomeGuard {
    fn drop(&mut self) {
        if self.armed {
            remove_dir(&self.home);
        }
    }
}

#[cfg(windows)]
fn start_login_console(account_id: &str) -> Result<(), String> {
    let cli = crate::acp::commandcode_agent::installed_command()
        .ok_or_else(|| "The Command Code CLI (cmdc) is not installed or not on PATH".to_string())?;
    let home =
        login_home(account_id).ok_or_else(|| "Could not prepare the login folder".to_string())?;
    let lock_path =
        login_lock_path(&home).ok_or_else(|| "Could not prepare the login folder".to_string())?;
    // Claim the activity lock first: an active or unproven same-name folder is
    // left untouched instead of being overwritten by a new login.
    let lock = prepare_login_lock(account_id, &lock_path)?;
    if std::fs::symlink_metadata(&home).is_ok() {
        if !is_owned_login_home(&home, account_id) {
            release_login_lock(lock, &lock_path);
            return Err("Could not prepare the login folder".to_string());
        }
        remove_dir(&home);
    }
    if let Err(error) = std::fs::create_dir_all(&home) {
        release_login_lock(lock, &lock_path);
        log::warn!(
            "[commandcode-accounts] could not create the login folder: {:?}",
            error.kind()
        );
        return Err("Could not prepare the login folder".to_string());
    }
    // Hold cleanup from the moment the directory exists; disarm only after the
    // login console is running and legitimately owns this temporary home.
    let home_guard = LoginHomeGuard {
        home: home.clone(),
        armed: true,
    };
    if let Err(error) = write_login_owner_marker(&home, account_id) {
        release_login_lock(lock, &lock_path);
        log::warn!(
            "[commandcode-accounts] could not mark the login folder: {:?}",
            error.kind()
        );
        return Err("Could not prepare the login folder".to_string());
    }
    let mut child = match login_console_command(&cli, &home).spawn() {
        Ok(child) => child,
        Err(error) => {
            release_login_lock(lock, &lock_path);
            log::warn!("[commandcode-accounts] could not open the login console: {error}");
            return Err("Could not open the Command Code login window".to_string());
        }
    };
    home_guard.disarm();
    // Keep the activity lock for the lifetime of the login console so a later
    // startup cleanup never deletes an active login folder. If the Account was
    // logged out/removed while the console ran, discard the revoked home once
    // the console exits.
    let home_for_thread = home.clone();
    let account_for_thread = account_id.to_string();
    std::thread::spawn(move || {
        let _ = child.wait();
        if is_owned_login_home(&home_for_thread, &account_for_thread)
            && is_login_revoked(&home_for_thread, &account_for_thread)
        {
            remove_dir(&home_for_thread);
        }
        release_login_lock(lock, &lock_path);
    });
    log::info!("[commandcode-accounts] login console started");
    Ok(())
}

#[cfg(not(windows))]
fn start_login_console(_account_id: &str) -> Result<(), String> {
    Err("Sign in from the desktop app, or run `cmdc login` in a terminal on the host".to_string())
}

#[cfg(test)]
#[path = "commandcode_accounts_tests.rs"]
mod tests;
