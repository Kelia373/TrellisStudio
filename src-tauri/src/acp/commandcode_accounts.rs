//! Command Code Accounts: the one local login the Command Code CLI (`cmdc`)
//! keeps on this host, read from its own auth file (`~/.commandcode/auth.json`)
//! or the `COMMAND_CODE_API_KEY` environment variable.
//!
//! There is no account store, because Command Code does not support several
//! logins on one host: the CLI owns the single login. The snapshot keeps the
//! same shape as the other providers' snapshots so clients can share the row
//! layout, but every project and chat follows the one built-in Account and
//! automatic switching is always off. Nothing here reads or logs the key.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Id of the built-in Account: the CLI's local login.
pub const BUILTIN_ACCOUNT_ID: &str = "default";
/// Name shown when the auth file does not carry a user name.
pub const ACCOUNT_NAME_FALLBACK: &str = "Command Code";
const AUTH_DIR_NAME: &str = ".commandcode";
const AUTH_FILE_NAME: &str = "auth.json";
/// Troupe's display-name override, beside the CLI's own auth file. The CLI
/// ignores it; it never holds a credential.
const OVERRIDE_FILE_NAME: &str = "troupe-account.json";
const MAX_NAME_CHARS: usize = 40;
const API_KEY_ENV: &str = "COMMAND_CODE_API_KEY";

/// A secret-free view of the local Command Code login.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandCodeAccountView {
    pub id: String,
    pub name: String,
    /// `true` for the single Account the CLI owns.
    pub builtin: bool,
    /// `true` when a key is present, `false` when the auth file says signed
    /// out, `null` when the host could not read the file.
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
    // JSON key stays `projectAccounts`; always empty for Command Code.
    #[serde(rename = "projectAccounts")]
    pub project_accounts: BTreeMap<String, String>,
    // JSON key stays `chatAccounts`; always empty for Command Code.
    #[serde(rename = "chatAccounts")]
    pub chat_accounts: BTreeMap<String, String>,
    /// Always `false`: one login, nothing to switch between.
    pub auto_switch: bool,
}

/// The local login as the account group shows it.
#[must_use]
pub fn snapshot() -> CommandCodeAccountsSnapshot {
    let auth = read_auth();
    let user_id = auth
        .as_ref()
        .ok()
        .and_then(Option::as_ref)
        .and_then(|value| value.get("userId"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut snapshot = snapshot_from(auth, env_api_key().as_deref());
    if let Some(name) = read_override_name(user_id.as_deref()) {
        for account in &mut snapshot.accounts {
            account.name = name.clone();
        }
    }
    snapshot
}

/// Rename the one local login for Troupe's display. The name lives in
/// [`OVERRIDE_FILE_NAME`] and never touches the CLI's auth file.
pub fn rename(name: &str) -> Result<(), String> {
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
    let dir = auth_dir().ok_or_else(|| "Could not find the Command Code folder".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|error| {
        log::warn!("[commandcode-accounts] could not create the auth folder: {error}");
        "Could not save the account name".to_string()
    })?;
    // Tie the name to this login so a different account does not inherit it.
    let user_id = read_auth()
        .ok()
        .flatten()
        .and_then(|value| value.get("userId").and_then(Value::as_str).map(str::to_owned));
    let bytes = serde_json::to_vec_pretty(&serde_json::json!({
        "name": name,
        "userId": user_id,
    }))
    .map_err(|_| "Could not save the account name".to_string())?;
    crate::acp::atomic_file::replace(&dir.join(OVERRIDE_FILE_NAME), &bytes).map_err(|error| {
        log::warn!("[commandcode-accounts] could not save the account name: {error}");
        "Could not save the account name".to_string()
    })?;
    log::info!("[commandcode-accounts] account renamed");
    Ok(())
}

/// Sign the one local login out through the CLI (`cmdc logout`).
pub fn logout() -> Result<(), String> {
    #[cfg(windows)]
    let output = std::process::Command::new("cmd")
        .args(["/c", "cmdc", "logout"])
        .output();
    #[cfg(not(windows))]
    let output = std::process::Command::new("cmdc").arg("logout").output();
    let output = output.map_err(|error| {
        log::warn!("[commandcode-accounts] could not run cmdc logout: {error}");
        "The Command Code CLI (cmdc) is not installed or is not on PATH".to_string()
    })?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
        log::warn!("[commandcode-accounts] cmdc logout failed: {message}");
        return Err(if message.is_empty() {
            "Could not sign out of Command Code".to_string()
        } else {
            message
        });
    }
    log::info!("[commandcode-accounts] signed out");
    Ok(())
}

fn read_override_name(current_user_id: Option<&str>) -> Option<String> {
    let path = auth_dir()?.join(OVERRIDE_FILE_NAME);
    let bytes = std::fs::read(path).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    // A name saved for another login does not apply to this one.
    if let Some(saved) = value.get("userId").and_then(Value::as_str) {
        if current_user_id != Some(saved) {
            return None;
        }
    }
    value
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

fn snapshot_from(
    auth: Result<Option<Value>, ()>,
    env_key: Option<&str>,
) -> CommandCodeAccountsSnapshot {
    let auth = match auth {
        Ok(auth) => auth,
        // The file exists but could not be read: report the login as unknown.
        Err(()) => {
            return CommandCodeAccountsSnapshot {
                accounts: vec![CommandCodeAccountView {
                    id: BUILTIN_ACCOUNT_ID.to_string(),
                    name: ACCOUNT_NAME_FALLBACK.to_string(),
                    builtin: true,
                    signed_in: None,
                }],
                default_account_id: BUILTIN_ACCOUNT_ID.to_string(),
                project_accounts: BTreeMap::new(),
                chat_accounts: BTreeMap::new(),
                auto_switch: false,
            };
        }
    };
    let name = auth
        .as_ref()
        .and_then(|value| value.get("userName"))
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .map_or_else(|| ACCOUNT_NAME_FALLBACK.to_string(), str::to_owned);
    let file_key = auth
        .as_ref()
        .and_then(|value| value.get("apiKey"))
        .and_then(Value::as_str)
        .is_some_and(|key| !key.is_empty());
    let signed_in = Some(file_key || env_key.is_some());
    CommandCodeAccountsSnapshot {
        accounts: vec![CommandCodeAccountView {
            id: BUILTIN_ACCOUNT_ID.to_string(),
            name,
            builtin: true,
            signed_in,
        }],
        default_account_id: BUILTIN_ACCOUNT_ID.to_string(),
        project_accounts: BTreeMap::new(),
        chat_accounts: BTreeMap::new(),
        auto_switch: false,
    }
}

/// `<home>/.commandcode`, or `None` when the host has no home directory.
fn auth_dir() -> Option<PathBuf> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|value| !value.is_empty())?;
    Some(PathBuf::from(home).join(AUTH_DIR_NAME))
}

/// `~/.commandcode/auth.json`.
fn auth_path() -> Option<PathBuf> {
    Some(auth_dir()?.join(AUTH_FILE_NAME))
}

fn env_api_key() -> Option<String> {
    std::env::var(API_KEY_ENV).ok().filter(|key| !key.is_empty())
}

/// Open the Command Code CLI's own login (`cmdc login`) in a new console.
///
/// The CLI is an Ink TUI that needs a real terminal (it opens the browser and
/// waits there), so the host starts a console instead of piping stdio. The
/// login lands in the CLI's auth file; callers read it back with [`snapshot`].
#[cfg(windows)]
pub fn start_login() -> Result<(), String> {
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
    std::process::Command::new("cmd")
        .args(["/c", "cmdc login"])
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map_err(|error| {
            log::warn!("[commandcode-accounts] could not open the login console: {error}");
            "Could not open the Command Code login window".to_string()
        })?;
    log::info!("[commandcode-accounts] login console started");
    Ok(())
}

#[cfg(not(windows))]
pub fn start_login() -> Result<(), String> {
    Err("Sign in from the desktop app, or run `cmdc login` in a terminal on the host".to_string())
}

/// `Ok(None)` when there is no auth file, `Err(())` when one exists but cannot
/// be read or parsed, `Ok(Some(value))` otherwise.
fn read_auth() -> Result<Option<Value>, ()> {
    let Some(path) = auth_path() else {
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
    match serde_json::from_slice(&bytes) {
        Ok(value) => Ok(Some(value)),
        Err(error) => {
            log::warn!("[commandcode-accounts] auth file is not valid JSON: {error}");
            Err(())
        }
    }
}

#[cfg(test)]
#[path = "commandcode_accounts_tests.rs"]
mod tests;
