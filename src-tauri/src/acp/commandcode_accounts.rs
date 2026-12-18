//! Command Code Accounts: several Command Code logins for the CLI on one host.
//!
//! The CLI keeps one global login in `~/.commandcode/auth.json` and has no
//! home/config-dir override. Trellis therefore stores each added Account's own
//! `auth.json` under `~/.commandcode/troupe-accounts/<id>/` and, when it spawns
//! the Command Code agent, injects that Account's key as
//! `COMMAND_CODE_API_KEY` (the CLI reads that variable before its auth file).
//! The built-in Account is the CLI's own global login. No key reaches a client.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Id of the built-in Account: the CLI's global login.
pub const BUILTIN_ACCOUNT_ID: &str = "default";
/// Name shown when the auth file does not carry a user name.
pub const ACCOUNT_NAME_FALLBACK: &str = "Command Code";
const AUTH_DIR_NAME: &str = ".commandcode";
const AUTH_FILE_NAME: &str = "auth.json";
const ACCOUNTS_DIR_NAME: &str = "troupe-accounts";
const STORE_FILE_NAME: &str = "accounts.json";
const LOGIN_DIR_SUFFIX: &str = "-login";
const MAX_NAME_CHARS: usize = 40;
const API_KEY_ENV: &str = "COMMAND_CODE_API_KEY";
const API_BASE_ENV: &str = "COMMANDCODE_API_URL";
const API_BASE: &str = "https://api.commandcode.ai";

/// A secret-free view of one Command Code login.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandCodeAccountView {
    pub id: String,
    pub name: String,
    /// `true` for the CLI's global login.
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
    let store = load_store();
    // A finished `cmdc login` in an added Account's temporary home is moved
    // into that Account here, so a client polling the list captures it.
    for account in &store.accounts {
        capture_login(&account.id);
    }
    let global = read_auth(global_auth_path());
    let global_auth = global.as_ref().ok().and_then(Option::as_ref);
    let global_key = auth_key(global_auth);
    let builtin_name = store
        .builtin_name
        .clone()
        .or_else(|| auth_user_name(global_auth))
        .unwrap_or_else(|| ACCOUNT_NAME_FALLBACK.to_string());
    let mut accounts = vec![CommandCodeAccountView {
        id: BUILTIN_ACCOUNT_ID.to_string(),
        name: builtin_name,
        builtin: true,
        signed_in: Some(global_key.is_some() || env_api_key().is_some()),
    }];
    for stored in &store.accounts {
        let auth = read_auth(account_auth_path(&stored.id));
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
    let mut store = load_store();
    if store
        .accounts
        .iter()
        .any(|account| account.name.eq_ignore_ascii_case(&name))
    {
        return Err(format!("An account named \"{name}\" already exists"));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    if let Some(dir) = account_dir(&id) {
        std::fs::create_dir_all(&dir).map_err(|error| {
            log::warn!("[commandcode-accounts] could not create the account folder: {error}");
            "Could not create the account folder".to_string()
        })?;
    }
    store.accounts.push(StoredAccount {
        id: id.clone(),
        name: name.clone(),
    });
    save_store(&store)?;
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
    let mut store = load_store();
    if account_id == BUILTIN_ACCOUNT_ID {
        store.builtin_name = Some(name);
    } else {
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
    let mut store = load_store();
    if account_id != BUILTIN_ACCOUNT_ID
        && !store.accounts.iter().any(|account| account.id == account_id)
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

/// Remove an added Account and its stored login.
pub fn remove(account_id: &str) -> Result<(), String> {
    if account_id == BUILTIN_ACCOUNT_ID {
        return Err("The built-in account cannot be removed".to_string());
    }
    let mut store = load_store();
    if !store.accounts.iter().any(|account| account.id == account_id) {
        return Err("That Command Code account does not exist".to_string());
    }
    store.accounts.retain(|account| account.id != account_id);
    if store.default_account_id.as_deref() == Some(account_id) {
        store.default_account_id = None;
    }
    save_store(&store)?;
    if let Some(home) = login_home(account_id) {
        remove_dir(&home);
    }
    if let Some(dir) = account_dir(account_id) {
        remove_dir(&dir);
    }
    log::info!("[commandcode-accounts] account removed");
    Ok(())
}

/// Sign an Account out. The built-in Account signs out through the CLI; an
/// added Account just loses its stored auth file.
pub fn logout(account_id: &str) -> Result<(), String> {
    if account_id == BUILTIN_ACCOUNT_ID {
        return global_logout();
    }
    if !load_store()
        .accounts
        .iter()
        .any(|account| account.id == account_id)
    {
        return Err("That Command Code account does not exist".to_string());
    }
    if let Some(path) = account_auth_path(account_id) {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                log::warn!("[commandcode-accounts] could not remove the auth file: {error}");
                return Err("Could not sign out of that account".to_string());
            }
        }
    }
    if let Some(home) = login_home(account_id) {
        remove_dir(&home);
    }
    log::info!("[commandcode-accounts] account signed out");
    Ok(())
}

/// Open the CLI's login for one Account in a new console.
///
/// The CLI is an Ink TUI that needs a real terminal, so the host starts a
/// console. An added Account logs in against a temporary home; [`snapshot`]
/// moves the finished auth file into the Account.
pub fn start_login(account_id: &str) -> Result<(), String> {
    let builtin = account_id == BUILTIN_ACCOUNT_ID;
    if !builtin
        && !load_store()
            .accounts
            .iter()
            .any(|account| account.id == account_id)
    {
        return Err("That Command Code account does not exist".to_string());
    }
    start_login_console(if builtin { None } else { Some(account_id) })
}

/// The key the CLI should use for an Account.
#[must_use]
pub fn key(account_id: &str) -> Option<String> {
    if account_id == BUILTIN_ACCOUNT_ID {
        return env_api_key().or_else(|| {
            auth_key(read_auth(global_auth_path()).as_ref().ok().and_then(Option::as_ref))
        });
    }
    auth_key(read_auth(account_auth_path(account_id)).as_ref().ok().and_then(Option::as_ref))
}

/// Inject the selected Account into a Command Code agent spawn.
///
/// Only a Command Code agent is touched. An explicit key in the agent env wins.
pub fn prepare_config(config: &mut crate::acp::config::AgentConfig) -> Result<(), String> {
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
    let account = snapshot
        .accounts
        .iter()
        .find(|account| account.id == snapshot.default_account_id)
        .cloned();
    let Some(account) = account else {
        return Err("Command Code has no account selected".to_string());
    };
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
    let snapshot = snapshot();
    let account_id = snapshot.default_account_id.clone();
    let account_name = snapshot
        .accounts
        .iter()
        .find(|account| account.id == account_id)
        .map_or_else(|| ACCOUNT_NAME_FALLBACK.to_string(), |account| account.name.clone());
    let api_key = key(&account_id)
        .ok_or_else(|| format!("The Command Code account \"{account_name}\" is not signed in"))?;
    let base = std::env::var(API_BASE_ENV)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| API_BASE.to_string());
    let client = reqwest::Client::new();
    let get = |path: &str, query: Vec<(String, String)>| {
        let mut url = format!("{base}{path}");
        if !query.is_empty() {
            let pairs: Vec<String> = query
                .iter()
                .map(|(key, value)| format!("{key}={value}"))
                .collect();
            url.push('?');
            url.push_str(&pairs.join("&"));
        }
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
    let whoami = get(
        "/alpha/whoami",
        vec![("limits".to_string(), "1".to_string())],
    )
    .await?;
    let org_id = whoami["org"]["id"].as_str().unwrap_or_default().to_string();
    let org = if org_id.is_empty() {
        Vec::new()
    } else {
        vec![("orgId".to_string(), org_id)]
    };
    let credits = get("/alpha/billing/credits", org.clone()).await.ok();
    let subscription = get("/alpha/billing/subscriptions", org.clone()).await.ok();
    let mut summary_query = org;
    if let Some(start) = subscription
        .as_ref()
        .and_then(|value| value["data"]["currentPeriodStart"].as_str())
    {
        summary_query.push(("since".to_string(), start.to_string()));
    }
    let summary = get("/alpha/usage/summary", summary_query).await.ok();
    Ok(usage_entry(
        &account_id,
        credits.as_ref(),
        subscription.as_ref(),
        summary.as_ref(),
    ))
}

fn usage_entry(
    account_id: &str,
    credits: Option<&Value>,
    subscription: Option<&Value>,
    summary: Option<&Value>,
) -> Value {
    let plan = subscription
        .and_then(|value| value["data"]["planId"].as_str())
        .or_else(|| credits.and_then(|value| value["credits"]["planId"].as_str()));
    let money = |key: &str| {
        credits
            .and_then(|value| value["credits"][key].as_f64())
            .unwrap_or(0.0)
            .max(0.0)
    };
    let total = money("monthlyCredits") + money("purchasedCredits") + money("freeCredits");
    let used = summary
        .and_then(|value| value["totalCost"].as_f64())
        .unwrap_or(0.0)
        .max(0.0);
    let percent = if total > 0.0 {
        (used / total * 100.0).clamp(0.0, 100.0)
    } else {
        0.0
    };
    let resets_at = subscription
        .and_then(|value| value["data"]["currentPeriodEnd"].as_str())
        .map(str::to_owned);
    serde_json::json!({
        "accountId": account_id,
        "status": "ok",
        "planType": plan,
        "windows": [{
            "kind": "credits",
            "percent": percent,
            "resetsAt": resets_at,
            "windowDurationMins": null,
        }],
        "checkedAt": chrono::Utc::now().timestamp_millis(),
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
/// absolute path to it), an old hand-written `cmd /c cmdc acp`, and the
/// catalog's `npx -y command-code acp` fallback.
fn is_command_code(config: &crate::acp::config::AgentConfig) -> bool {
    let stem = stem_of(&config.command);
    let args: Vec<String> = config.args.iter().map(|arg| arg.to_ascii_lowercase()).collect();
    let has_acp = args.iter().any(|arg| arg == "acp");
    let direct = CLI_STEMS.contains(&stem.as_str());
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

fn home_dir() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn auth_dir() -> Option<PathBuf> {
    Some(home_dir()?.join(AUTH_DIR_NAME))
}

fn global_auth_path() -> Option<PathBuf> {
    Some(auth_dir()?.join(AUTH_FILE_NAME))
}

fn accounts_root() -> Option<PathBuf> {
    Some(auth_dir()?.join(ACCOUNTS_DIR_NAME))
}

fn store_path() -> Option<PathBuf> {
    Some(accounts_root()?.join(STORE_FILE_NAME))
}

fn account_dir(account_id: &str) -> Option<PathBuf> {
    if account_id == BUILTIN_ACCOUNT_ID
        || account_id.is_empty()
        || !account_id.chars().all(|c| c.is_ascii_hexdigit())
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

fn account_auth_path(account_id: &str) -> Option<PathBuf> {
    if account_id == BUILTIN_ACCOUNT_ID {
        global_auth_path()
    } else {
        Some(account_dir(account_id)?.join(AUTH_FILE_NAME))
    }
}

fn capture_login(account_id: &str) {
    let Some(home) = login_home(account_id) else {
        return;
    };
    let source = home.join(AUTH_DIR_NAME).join(AUTH_FILE_NAME);
    let Some(target) = account_auth_path(account_id) else {
        return;
    };
    if target.exists() {
        remove_dir(&home);
        return;
    }
    let Ok(bytes) = std::fs::read(&source) else {
        return;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    if auth_key(Some(&value)).is_none() {
        return;
    }
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(error) = crate::acp::atomic_file::replace(&target, &bytes) {
        log::warn!("[commandcode-accounts] could not store the login: {error}");
        return;
    }
    remove_dir(&home);
    log::info!("[commandcode-accounts] login captured");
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

/// `Ok(None)` when there is no auth file, `Err(())` when one exists but cannot
/// be read or parsed, `Ok(Some(value))` otherwise.
fn read_auth(path: Option<PathBuf>) -> Result<Option<Value>, ()> {
    let Some(path) = path else {
        return Ok(None);
    };
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            log::warn!("[commandcode-accounts] could not read the auth file: {:?}", error.kind());
            return Err(());
        }
    };
    serde_json::from_slice(&bytes).map(Some).map_err(|error| {
        log::warn!("[commandcode-accounts] auth file is not valid JSON: {error}");
    })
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

fn env_api_key() -> Option<String> {
    std::env::var(API_KEY_ENV)
        .ok()
        .filter(|key| !key.is_empty())
}

fn remove_dir(path: &Path) {
    if path.as_os_str().is_empty() {
        return;
    }
    if let Err(error) = std::fs::remove_dir_all(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            log::warn!("[commandcode-accounts] could not remove a folder: {error}");
        }
    }
}

#[cfg(windows)]
fn start_login_console(account_id: Option<&str>) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    /// `CREATE_NEW_CONSOLE`.
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    let installed = std::process::Command::new("where")
        .arg("cmdc")
        .output()
        .is_ok_and(|out| out.status.success());
    if !installed {
        return Err("The Command Code CLI (cmdc) is not installed or not on PATH".to_string());
    }
    let mut command = std::process::Command::new("cmd");
    command
        .args(["/c", "cmdc", "login"])
        .creation_flags(CREATE_NEW_CONSOLE);
    if let Some(account_id) = account_id {
        let home = login_home(account_id)
            .ok_or_else(|| "Could not prepare the login folder".to_string())?;
        remove_dir(&home);
        std::fs::create_dir_all(&home).map_err(|error| {
            log::warn!("[commandcode-accounts] could not create the login folder: {error}");
            "Could not prepare the login folder".to_string()
        })?;
        let home = home
            .to_str()
            .ok_or_else(|| "The login folder path is not supported".to_string())?
            .to_owned();
        command.env("HOME", &home).env("USERPROFILE", &home);
    }
    command.spawn().map_err(|error| {
        log::warn!("[commandcode-accounts] could not open the login console: {error}");
        "Could not open the Command Code login window".to_string()
    })?;
    log::info!("[commandcode-accounts] login console started");
    Ok(())
}

#[cfg(not(windows))]
fn start_login_console(_account_id: Option<&str>) -> Result<(), String> {
    Err("Sign in from the desktop app, or run `cmdc login` in a terminal on the host".to_string())
}

#[cfg(windows)]
fn global_logout() -> Result<(), String> {
    let output = std::process::Command::new("cmd")
        .args(["/c", "cmdc", "logout"])
        .output()
        .map_err(|error| {
            log::warn!("[commandcode-accounts] could not run cmdc logout: {error}");
            "The Command Code CLI (cmdc) is not installed or is not on PATH".to_string()
        })?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if message.is_empty() {
            "Could not sign out of Command Code".to_string()
        } else {
            message
        });
    }
    log::info!("[commandcode-accounts] signed out");
    Ok(())
}

#[cfg(not(windows))]
fn global_logout() -> Result<(), String> {
    Err("Run `cmdc logout` in a terminal on the host".to_string())
}

#[cfg(test)]
#[path = "commandcode_accounts_tests.rs"]
mod tests;
