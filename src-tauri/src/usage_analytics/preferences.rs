//! Per-account usage analytics preferences.
//!
//! The only preference today is `includedInOverview`: whether an account's
//! usage counts toward the overview KPIs. It lives in a small JSON file under
//! the host's data directory and is written atomically.
//!
//! All reads and read-modify-write updates are serialized through one process
//! lock so concurrent toggles (or a "restore all" fan-out) can never overwrite
//! each other's account bindings between load and atomic replace.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

pub(crate) const PREFERENCES_FILE_NAME: &str = "usage-analytics.json";

fn store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Persisted preferences file. `accounts` maps `accountId` to
/// `includedInOverview`; a missing entry defaults to `true`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreferencesFile {
    #[serde(default)]
    pub accounts: BTreeMap<String, bool>,
}

/// Reads and writes the preferences file. `path: None` behaves like an empty
/// in-memory file for reads, and refuses writes.
#[derive(Debug, Clone)]
pub(crate) struct PreferencesStore {
    path: Option<PathBuf>,
}

impl PreferencesStore {
    pub(crate) fn new(path: Option<PathBuf>) -> Self {
        Self { path }
    }

    /// Load the preference map, tolerating a missing or corrupt file (logged
    /// and treated as empty — never lets one bad file break the dashboard).
    pub(crate) fn load_map(&self) -> BTreeMap<String, bool> {
        let _guard = store_lock().lock();
        self.load_map_unlocked()
    }

    fn load_map_unlocked(&self) -> BTreeMap<String, bool> {
        let Some(path) = self.path.as_deref() else {
            return BTreeMap::new();
        };
        match fs::read(path) {
            Ok(bytes) => match serde_json::from_slice::<PreferencesFile>(&bytes) {
                Ok(file) => file.accounts,
                Err(error) => {
                    log::debug!(
                        "[usage-analytics] ignoring unreadable preferences file {}: {error}",
                        path.display()
                    );
                    BTreeMap::new()
                }
            },
            Err(error) if error.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => {
                log::debug!(
                    "[usage-analytics] could not read preferences file {}: {error}",
                    path.display()
                );
                BTreeMap::new()
            }
        }
    }

    /// Whether an account is included in the overview. Unknown accounts
    /// default to included.
    #[cfg(test)]
    pub(crate) fn is_included(&self, account_id: &str) -> bool {
        self.load_map().get(account_id).copied().unwrap_or(true)
    }

    fn write_map_unlocked(&self, accounts: BTreeMap<String, bool>) -> io::Result<()> {
        let Some(path) = self.path.as_deref() else {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "usage analytics preferences path is unavailable",
            ));
        };
        let file = PreferencesFile { accounts };
        let bytes = serde_json::to_vec_pretty(&file).map_err(io::Error::other)?;
        crate::acp::atomic_file::replace(path, &bytes)
    }

    /// Persist one account's `includedInOverview` flag. Returns an error when
    /// the host has no data directory to write into.
    pub(crate) fn set(&self, account_id: &str, included: bool) -> io::Result<()> {
        self.set_many(&[(account_id.to_string(), included)])
    }

    /// Persist several accounts' flags in one serialized read-modify-write, so
    /// a batch restore never races another toggle and loses its binding.
    pub(crate) fn set_many(&self, updates: &[(String, bool)]) -> io::Result<()> {
        let _guard = store_lock().lock();
        let mut accounts = self.load_map_unlocked();
        for (account_id, included) in updates {
            accounts.insert(account_id.clone(), *included);
        }
        self.write_map_unlocked(accounts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "trellis-usage-prefs-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn preferences_round_trip_and_default_to_included() {
        let dir = temp_dir("round-trip");
        let path = dir.join(PREFERENCES_FILE_NAME);
        let store = PreferencesStore::new(Some(path.clone()));

        assert!(store.is_included("claude"));
        assert!(store.load_map().is_empty());

        store.set("claude", false).unwrap();
        assert!(!store.is_included("claude"));
        assert!(store.is_included("codex"));
        assert_eq!(store.load_map().get("claude"), Some(&false));

        let reopened = PreferencesStore::new(Some(path));
        assert_eq!(reopened.load_map().get("claude"), Some(&false));

        reopened.set("claude", true).unwrap();
        assert!(reopened.is_included("claude"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_preferences_degrade_to_defaults() {
        let dir = temp_dir("corrupt");
        let path = dir.join(PREFERENCES_FILE_NAME);
        fs::write(&path, b"{not json").unwrap();
        let store = PreferencesStore::new(Some(path));
        assert!(store.is_included("claude"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn batch_updates_keep_every_account_and_merge_with_prior_values() {
        let dir = temp_dir("batch");
        let path = dir.join(PREFERENCES_FILE_NAME);
        let store = PreferencesStore::new(Some(path));
        store.set("codex", false).unwrap();
        store
            .set_many(&[
                ("claude".to_string(), true),
                ("codex".to_string(), true),
                ("gemini".to_string(), false),
            ])
            .unwrap();
        let map = store.load_map();
        assert_eq!(map.get("claude"), Some(&true));
        assert_eq!(map.get("codex"), Some(&true));
        assert_eq!(map.get("gemini"), Some(&false));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn concurrent_updates_do_not_lose_each_others_bindings() {
        let dir = temp_dir("concurrent");
        let path = dir.join(PREFERENCES_FILE_NAME);
        let accounts: Vec<String> = (0..16).map(|index| format!("account-{index}")).collect();
        let handles: Vec<_> = accounts
            .iter()
            .cloned()
            .map(|account| {
                let path = path.clone();
                std::thread::spawn(move || {
                    PreferencesStore::new(Some(path))
                        .set(&account, false)
                        .unwrap();
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        let map = PreferencesStore::new(Some(path)).load_map();
        for account in accounts {
            assert_eq!(map.get(&account), Some(&false), "{account} was overwritten");
        }
        let _ = fs::remove_dir_all(dir);
    }
}
