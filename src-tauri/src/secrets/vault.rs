//! Where secret values live: the OS encrypted credential store through the
//! host's unified Trellis namespace, or an owner-only file on a non-Windows
//! host that has no keychain (headless Linux). The vault is a flat
//! `account -> value` map; the account key carries the domain prefix (see
//! [`super::SecretScope`]), so one vault serves automation, MCP and provider
//! secrets without ever reading another domain's entry.
//!
//! On Windows there is never a plaintext file fallback: if the credential
//! store is unavailable, every operation fails closed. Old global entries are
//! never read, migrated or deleted.
//!
//! Values are read only at the moment a caller needs them, never logged, and
//! every failure fails closed.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;

use crate::acp::atomic_file;
use crate::host_credentials::{self, DOMAIN_VAULT};

/// The file vault in the host data dir. The name predates the shared vault
/// (it was `automation`'s only file); it is kept so an existing host keeps
/// reading its secrets instead of starting over with an empty vault.
pub const FILE_VAULT_NAME: &str = "automation-secrets.json";

/// A keychain account no secret uses: reading it tells whether the keychain
/// answers at all.
const PROBE_ACCOUNT: &str = "automation:probe";

/// Longest accepted secret name. Names are also template segments
/// (`{{ secrets.NAME }}`), so the charset is limited to them.
pub const MAX_NAME_LEN: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretError {
    /// No vault entry for `name`. Carries the name, never a value.
    Missing(String),
    /// The OS keychain is locked, missing, or refused the operation.
    KeychainUnavailable,
    /// The name is empty, too long, or has a character a template segment
    /// cannot hold.
    InvalidName(String),
    EmptyValue,
    /// A write did not read back as written, so the value is not trusted.
    VerifyFailed(String),
    Store(String),
}

impl fmt::Display for SecretError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing(name) => write!(f, "secret_missing:{name}"),
            Self::KeychainUnavailable => f.write_str("keychain_unavailable"),
            Self::InvalidName(name) => write!(
                f,
                "invalid secret name {name:?}: use 1-{MAX_NAME_LEN} letters, digits, _ or -"
            ),
            Self::EmptyValue => f.write_str("a secret value cannot be empty"),
            Self::VerifyFailed(name) => {
                write!(f, "secret {name:?} did not read back after it was written")
            }
            Self::Store(detail) => write!(f, "secret store: {detail}"),
        }
    }
}

impl std::error::Error for SecretError {}

/// Where secret values live. The keychain in production, a map in tests.
pub trait SecretVault: Send + Sync {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError>;
    fn set(&self, account: &str, value: &str) -> Result<(), SecretError>;
    fn delete(&self, account: &str) -> Result<(), SecretError>;
}

pub struct KeychainVault;

impl SecretVault for KeychainVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        match host_credentials::get(DOMAIN_VAULT, account) {
            Ok(Some(value)) if !value.is_empty() => Ok(Some(value)),
            Ok(Some(_)) => Err(SecretError::KeychainUnavailable),
            Ok(None) => Ok(None),
            Err(_) => Err(SecretError::KeychainUnavailable),
        }
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        host_credentials::set(DOMAIN_VAULT, account, value)
            .map_err(|_| SecretError::KeychainUnavailable)
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        host_credentials::delete(DOMAIN_VAULT, account)
            .map_err(|_| SecretError::KeychainUnavailable)
    }
}

/// Secrets in an owner-only JSON object `{account: value}` in the host data
/// dir, for hosts without an OS keychain (headless Linux, `troupe-server`).
/// One process owns a data dir (AD-14), so the map is read once and written
/// through on every change.
#[allow(dead_code)]
struct FileVault {
    path: PathBuf,
    entries: Mutex<BTreeMap<String, String>>,
}

#[allow(dead_code)]
impl FileVault {
    /// Reads `path`; a missing file is an empty vault.
    fn open(path: PathBuf) -> io::Result<Self> {
        let entries = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(io::Error::other)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(error),
        };
        Ok(Self {
            path,
            entries: Mutex::new(entries),
        })
    }

    fn write(&self, entries: &BTreeMap<String, String>) -> Result<(), SecretError> {
        let bytes = serde_json::to_vec(entries).map_err(|_| SecretError::KeychainUnavailable)?;
        atomic_file::replace_private(&self.path, &bytes).map_err(|error| {
            log::error!("[Secrets] secrets file not written: {}", error.kind());
            SecretError::KeychainUnavailable
        })
    }
}

impl SecretVault for FileVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        Ok(self.entries.lock().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        let mut entries = self.entries.lock();
        let mut next = entries.clone();
        next.insert(account.to_string(), value.to_string());
        self.write(&next)?;
        *entries = next;
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        let mut entries = self.entries.lock();
        if !entries.contains_key(account) {
            return Ok(());
        }
        let mut next = entries.clone();
        next.remove(account);
        self.write(&next)?;
        *entries = next;
        Ok(())
    }
}

/// A vault that holds nothing and accepts nothing: what a host that never
/// opened a data dir falls back to, so a missing wiring fails closed and is
/// visible in the log instead of silently keeping plaintext.
struct NoVault;

impl SecretVault for NoVault {
    fn get(&self, _account: &str) -> Result<Option<String>, SecretError> {
        Ok(None)
    }

    fn set(&self, _account: &str, _value: &str) -> Result<(), SecretError> {
        Err(SecretError::KeychainUnavailable)
    }

    fn delete(&self, _account: &str) -> Result<(), SecretError> {
        Err(SecretError::KeychainUnavailable)
    }
}

/// The vault this host keeps secrets in. On Windows this is always the
/// system encrypted credential store under the Trellis namespace; a missing
/// store fails closed and never downgrades to a plaintext file. On other
/// hosts a file vault is used when `data_dir` already holds one or the OS
/// keychain does not answer. Choosing lazily keeps a locked Linux keyring from
/// prompting when the app starts.
pub fn open_vault(data_dir: &Path) -> Arc<dyn SecretVault> {
    lazy_vault(data_dir, || {
        host_credentials::get(DOMAIN_VAULT, PROBE_ACCOUNT).is_ok()
    })
}

pub(crate) fn lazy_vault(
    data_dir: &Path,
    keychain_answers: impl Fn() -> bool + Send + Sync + 'static,
) -> Arc<dyn SecretVault> {
    Arc::new(LazyVault {
        data_dir: data_dir.to_path_buf(),
        keychain_answers: Box::new(keychain_answers),
        chosen: OnceLock::new(),
    })
}

struct LazyVault {
    data_dir: PathBuf,
    keychain_answers: Box<dyn Fn() -> bool + Send + Sync>,
    chosen: OnceLock<Arc<dyn SecretVault>>,
}

impl LazyVault {
    fn vault(&self) -> &dyn SecretVault {
        self.chosen
            .get_or_init(|| choose_vault(&self.data_dir, &self.keychain_answers))
            .as_ref()
    }
}

impl SecretVault for LazyVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        self.vault().get(account)
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        self.vault().set(account, value)
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        self.vault().delete(account)
    }
}

pub(crate) fn choose_vault(
    data_dir: &Path,
    keychain_answers: impl FnOnce() -> bool,
) -> Arc<dyn SecretVault> {
    #[cfg(target_os = "windows")]
    {
        let _ = data_dir;
        let available = keychain_answers();
        log::info!(
            "[Secrets] secrets are kept in the Windows credential store (available={available})"
        );
        // Never read or write a plaintext `automation-secrets.json` here: an
        // unavailable store fails closed instead of downgrading.
        Arc::new(KeychainVault)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let path = data_dir.join(FILE_VAULT_NAME);
        if !path.exists() && keychain_answers() {
            log::info!("[Secrets] secrets are kept in the OS keychain");
            return Arc::new(KeychainVault);
        }
        match FileVault::open(path.clone()) {
            Ok(vault) => {
                log::info!("[Secrets] secrets are kept in {}", path.display());
                Arc::new(vault)
            }
            Err(error) => {
                log::error!(
                    "[Secrets] secrets file {} unreadable ({}); using the OS keychain",
                    path.display(),
                    error.kind()
                );
                Arc::new(KeychainVault)
            }
        }
    }
}

/// A vault for a host that has no data dir yet (tests, early boot): reads find
/// nothing and writes fail closed.
pub(crate) fn no_vault() -> Arc<dyn SecretVault> {
    Arc::new(NoVault)
}
