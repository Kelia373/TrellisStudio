//! The Antigravity login probe. Antigravity has no `login status` command, so
//! a home is signed in when one of its Google token files exists and is not
//! empty. Every Account, including the built-in default, has a Trellis-owned
//! home; the host's old global home and OS keychain entries are never read or
//! touched. Nothing here logs a path, a token or an account id.

use std::path::{Path, PathBuf};

use super::AntigravityLoginStatus;
use super::token;
use crate::acp::antigravity_accounts::links::AGENT_DIR;

/// The consumer Google login of the bundled ACP server.
pub(crate) const TOKEN_FILE: &str = "acp_token.json";
/// The Gemini Enterprise login of the bundled ACP server.
pub(crate) const BUSINESS_TOKEN_FILE: &str = "acp_business_token.json";
/// The installed CLI's file fallback token names (new/current and older).
pub(crate) const EXTERNAL_TOKEN_FILE: &str = "jetski-standalone-oauth-token";
pub(crate) const EXTERNAL_LEGACY_TOKEN_FILE: &str = "antigravity-oauth-token";
pub(crate) const EXTERNAL_UNIFIED_TOKEN_FILE: &str = "antigravity-oauth-token-unified";

/// Every token file a home can hold: bundled ACP server files under
/// `antigravity-acp/`, external CLI files under its app-data directory, and
/// legacy external tokens directly under the home. Kept in sync with
/// `cli_credential_lifecycle::CliProvider::Antigravity` path candidates.
pub(crate) fn token_files(home: &Path) -> Vec<PathBuf> {
    let dir = home.join(AGENT_DIR);
    vec![
        dir.join(TOKEN_FILE),
        dir.join(BUSINESS_TOKEN_FILE),
        dir.join(EXTERNAL_TOKEN_FILE),
        dir.join(EXTERNAL_LEGACY_TOKEN_FILE),
        dir.join(EXTERNAL_UNIFIED_TOKEN_FILE),
        home.join("antigravity-cli").join(EXTERNAL_TOKEN_FILE),
        home.join("antigravity-cli").join(EXTERNAL_LEGACY_TOKEN_FILE),
        home.join("antigravity-cli").join(EXTERNAL_UNIFIED_TOKEN_FILE),
        home.join(EXTERNAL_TOKEN_FILE),
        home.join(EXTERNAL_LEGACY_TOKEN_FILE),
        home.join(EXTERNAL_UNIFIED_TOKEN_FILE),
    ]
}

pub(crate) fn token_file_login(home: &Path) -> Option<bool> {
    let mut unreadable = false;
    for path in token_files(home) {
        match std::fs::metadata(&path) {
            Ok(meta) if meta.is_file() && meta.len() > 0 => return Some(true),
            Ok(meta) if meta.is_file() => {}
            Ok(_) => {
                log::warn!("[antigravity-accounts] a login file is not a file");
                unreadable = true;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                log::warn!(
                    "[antigravity-accounts] could not check a login file: {:?}",
                    error.kind()
                );
                unreadable = true;
            }
        }
    }
    if unreadable {
        None
    } else {
        Some(false)
    }
}

pub(super) struct SystemAntigravityLoginProbe;

impl SystemAntigravityLoginProbe {
    fn managed_account_id(home: &Path) -> Option<String> {
        crate::acp::cli_credential_lifecycle::account_id_from_dir(
            crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
            home,
        )
    }
}

#[async_trait::async_trait]
impl AntigravityLoginStatus for SystemAntigravityLoginProbe {
    async fn login_status(&self, home: Option<&Path>) -> Result<Option<bool>, String> {
        // Every managed Account passes its Trellis-owned home. A missing home
        // is unknown; never fall back to a host home or keychain entry.
        let Some(dir) = home else {
            return Ok(None);
        };
        if let Some(account_id) = Self::managed_account_id(dir) {
            if let Err(error) = crate::acp::cli_credential_lifecycle::refresh_active(
                crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
                &account_id,
                dir,
            ) {
                log::warn!("[antigravity-accounts] stored credential refresh failed: {error}");
            }
            let mut unreadable = false;
            for store_key in crate::acp::cli_credential_lifecycle::CliProvider::Antigravity
                .store_keys()
            {
                match crate::acp::cli_credential_lifecycle::load_file(
                    crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
                    &account_id,
                    store_key,
                ) {
                    Ok(Some(bytes)) if !bytes.is_empty() => return Ok(Some(true)),
                    Ok(Some(_)) | Ok(None) => {}
                    Err(_) => unreadable = true,
                }
            }
            return Ok(if unreadable { None } else { Some(false) });
        }
        Ok(token_file_login(dir))
    }

    async fn account_identity(&self, home: Option<&Path>) -> Option<String> {
        let dir = home?;
        let client = token::http_client().ok()?;
        if let Some(account_id) = Self::managed_account_id(dir) {
            for store_key in crate::acp::cli_credential_lifecycle::CliProvider::Antigravity
                .store_keys()
            {
                let Ok(Some(bytes)) = crate::acp::cli_credential_lifecycle::load_file(
                    crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
                    &account_id,
                    store_key,
                ) else {
                    continue;
                };
                let Ok(contents) = std::str::from_utf8(&bytes) else {
                    continue;
                };
                let Some(credential) = token::parse_credential(contents) else {
                    continue;
                };
                if let Some(identity) = token::resolve_identity(&client, &credential).await {
                    return Some(identity);
                }
            }
            return None;
        }
        for path in token_files(dir) {
            let Ok(metadata) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if !metadata.is_file() || metadata.len() == 0 || metadata.len() > 1024 * 1024 {
                continue;
            }
            let Ok(contents) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Some(credential) = token::parse_credential(&contents) else {
                continue;
            };
            if let Some(identity) = token::resolve_identity(&client, &credential).await {
                return Some(identity);
            }
        }
        None
    }

    /// Delete the stored login of one managed Account. An unmanaged config
    /// directory keeps the old file-only cleanup for non-Trellis paths.
    async fn logout(&self, home: Option<&Path>) -> Result<(), String> {
        let Some(dir) = home else {
            return Ok(());
        };
        if let Some(account_id) = Self::managed_account_id(dir) {
            return crate::acp::cli_credential_lifecycle::purge_credentials(
                crate::acp::cli_credential_lifecycle::CliProvider::Antigravity,
                &account_id,
                Some(dir),
            )
            .map_err(|error| {
                log::warn!("[antigravity-accounts] encrypted sign-out failed: {error}");
                "Antigravity sign-out did not finish".to_string()
            });
        }
        remove_token_files(dir)
    }
}

/// Delete `home`'s Antigravity login files. Other files of the agent directory
/// (settings, trusted workspaces) stay.
fn remove_token_files(home: &Path) -> Result<(), String> {
    let mut failed = false;
    for path in token_files(home) {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                log::warn!(
                    "[antigravity-accounts] could not delete a login file: {:?}",
                    error.kind()
                );
                failed = true;
            }
        }
    }
    if failed {
        Err("Antigravity sign-out did not finish".to_string())
    } else {
        log::info!("[antigravity-accounts] login files deleted");
        Ok(())
    }
}

#[cfg(test)]
#[path = "login_tests.rs"]
mod tests;
