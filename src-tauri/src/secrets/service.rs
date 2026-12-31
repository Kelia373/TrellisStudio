//! The one place Trellis reads, writes and deletes secrets, whatever the
//! domain. Callers name a [`SecretScope`], an owner (`project_id`,
//! `server_id`, `provider_id`) and a value name; the account key is
//! `{scope}:{owner}:{name}`, so a domain can never read another domain's
//! entry even though one vault holds them all.
//!
//! Rules every caller inherits:
//!
//! - A value never leaves the host: [`SecretService::contains`] answers
//!   whether a name is configured, and [`SecretService::resolve`] is for the
//!   host path that needs the value (an HTTP node, an MCP server spawn).
//!   Transports must never serialize a value back to a client.
//! - A write is read back and compared; a mismatch fails the write instead of
//!   claiming success.
//! - Logs carry the scope, the owner and the name — never a value.

use std::path::Path;
use std::sync::Arc;

use parking_lot::RwLock;

use super::vault::{self, SecretError, SecretVault, MAX_NAME_LEN};

/// The business domain a secret belongs to. The prefix keeps domains apart
/// inside one vault.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SecretScope {
    /// `automation:<project_id>:<NAME>` — `http` node credentials.
    Automation,
    /// `mcp:<server_id>:<NAME>` — an MCP server's `env` / `headers` values.
    Mcp,
    /// `provider:<provider_id>:api_key` — an OpenCode API provider key.
    Provider,
    /// `composio:global:api_key` — the host's Composio API key.
    Composio,
}

/// The MCP owner that every server can read, after its own id.
pub const MCP_GLOBAL_OWNER: &str = "global";

/// The only value name a provider key uses.
pub const PROVIDER_KEY_NAME: &str = "api_key";

impl SecretScope {
    #[must_use]
    pub fn prefix(self) -> &'static str {
        match self {
            Self::Automation => "automation",
            Self::Mcp => "mcp",
            Self::Provider => "provider",
            Self::Composio => "composio",
        }
    }

    /// The scope a wire value names, or `None` for an unknown one.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "automation" => Some(Self::Automation),
            "mcp" => Some(Self::Mcp),
            "provider" => Some(Self::Provider),
            "composio" => Some(Self::Composio),
            _ => None,
        }
    }
}

/// The vault account key for one secret.
#[must_use]
pub fn account(scope: SecretScope, owner: &str, name: &str) -> String {
    format!("{}:{owner}:{name}", scope.prefix())
}

/// Template-segment compatible, so `{{ secrets.NAME }}` can reach every name.
pub fn validate_name(name: &str) -> Result<(), SecretError> {
    let ok = !name.is_empty()
        && name.len() <= MAX_NAME_LEN
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok {
        Ok(())
    } else {
        Err(SecretError::InvalidName(name.to_string()))
    }
}

/// An owner is a stored id (or the global marker): ids, dots, dashes and
/// underscores only, so it can never smuggle a separator into the key.
pub fn validate_owner(owner: &str) -> Result<(), SecretError> {
    let ok = !owner.is_empty()
        && owner.len() <= MAX_NAME_LEN
        && owner
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.');
    if ok {
        Ok(())
    } else {
        Err(SecretError::InvalidName(owner.to_string()))
    }
}

/// The process's vault. Set once at boot by the desktop app and by
/// `troupe-server`; a host that never set it fails closed.
static VAULT: RwLock<Option<Arc<dyn SecretVault>>> = RwLock::new(None);

/// Point the process at `vault`. The first install wins, so a later boot path
/// cannot silently swap the vault under live callers.
pub fn install(vault: Arc<dyn SecretVault>) {
    let mut slot = VAULT.write();
    if slot.is_some() {
        log::debug!("[Secrets] a vault is already installed; keeping it");
        return;
    }
    *slot = Some(vault);
}

/// Open, install and return the vault for `data_dir`.
pub fn install_in(data_dir: &Path) -> Arc<dyn SecretVault> {
    let opened = vault::open_vault(data_dir);
    install(Arc::clone(&opened));
    opened
}

/// The installed vault, or a vault that holds nothing and refuses writes.
#[must_use]
pub fn global_vault() -> Arc<dyn SecretVault> {
    match VAULT.read().as_ref() {
        Some(vault) => Arc::clone(vault),
        None => {
            log::warn!("[Secrets] no vault installed; secrets are unavailable on this host");
            vault::no_vault()
        }
    }
}

/// The shared service over one vault. Production code uses
/// [`SecretService::global`]; tests pass their own vault.
#[derive(Clone)]
pub struct SecretService {
    vault: Arc<dyn SecretVault>,
}

impl SecretService {
    #[must_use]
    pub fn new(vault: Arc<dyn SecretVault>) -> Self {
        Self { vault }
    }

    /// The service over the process vault.
    #[must_use]
    pub fn global() -> Self {
        Self::new(global_vault())
    }

    /// Store `value` under the scope's account, then read it back. A value the
    /// vault does not return is not reported as saved.
    pub fn set(
        &self,
        scope: SecretScope,
        owner: &str,
        name: &str,
        value: &str,
    ) -> Result<(), SecretError> {
        validate_owner(owner)?;
        validate_name(name)?;
        if value.is_empty() {
            return Err(SecretError::EmptyValue);
        }
        let account = account(scope, owner, name);
        self.vault.set(&account, value)?;
        match self.vault.get(&account)? {
            Some(read_back) if read_back == value => {
                log::info!(
                    "[Secrets] {:?} secret {name} saved for {owner}",
                    scope
                );
                Ok(())
            }
            _ => {
                log::error!(
                    "[Secrets] {:?} secret {name} for {owner} did not read back",
                    scope
                );
                Err(SecretError::VerifyFailed(name.to_string()))
            }
        }
    }

    pub fn delete(&self, scope: SecretScope, owner: &str, name: &str) -> Result<(), SecretError> {
        validate_owner(owner)?;
        validate_name(name)?;
        self.vault.delete(&account(scope, owner, name))?;
        log::info!("[Secrets] {:?} secret {name} deleted for {owner}", scope);
        Ok(())
    }

    /// Whether `name` is configured. Never returns the value.
    pub fn contains(
        &self,
        scope: SecretScope,
        owner: &str,
        name: &str,
    ) -> Result<bool, SecretError> {
        validate_owner(owner)?;
        validate_name(name)?;
        Ok(self.vault.get(&account(scope, owner, name))?.is_some())
    }

    /// The value, for a host path that needs it. Never log or serialize it.
    pub fn resolve(
        &self,
        scope: SecretScope,
        owner: &str,
        name: &str,
    ) -> Result<Option<String>, SecretError> {
        validate_owner(owner)?;
        validate_name(name)?;
        self.vault.get(&account(scope, owner, name))
    }

    /// An MCP value: the server's own entry first, then the shared `global`
    /// owner. A vault failure is reported as "no value" so a broken keychain
    /// does not stop a server that only needs host env vars; the failure is
    /// logged without the value.
    #[must_use]
    pub fn resolve_mcp(&self, server_id: &str, name: &str) -> Option<String> {
        for owner in [server_id, MCP_GLOBAL_OWNER] {
            match self.resolve(SecretScope::Mcp, owner, name) {
                Ok(Some(value)) => return Some(value),
                Ok(None) => {}
                Err(error) => {
                    log::warn!("[Secrets] MCP secret {name} unreadable: {error}");
                    return None;
                }
            }
        }
        None
    }
}
