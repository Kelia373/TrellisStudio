//! One OS-credential namespace for every host secret Trellis owns.
//!
//! Windows keeps these values in the system encrypted credential store
//! (Windows Credential Manager). The service name is derived from the app
//! instance identifier, never from a version: the official app keeps the
//! stable `com.trellis-studio.app` namespace across upgrades, while an
//! isolated/hand-test instance (built with its own identifier) has its own
//! namespace and cannot read or overwrite the official credentials.
//!
//! Every account carries the same Trellis-owned prefix and a domain prefix,
//! so `secure_storage`, ACP credentials, the shared vault probe and SSH
//! credentials never collide with each other or with the old global
//! `com.termul.manager` / `termul-ssh` entries. Old entries are never read,
//! migrated or deleted. When the system store is unavailable, operations fail
//! closed: no plaintext file or in-memory copy is used as a fallback.

use std::fmt;
#[cfg(test)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(test)]
use std::cell::RefCell;
use std::sync::Arc;
#[cfg(not(test))]
use std::sync::RwLock;

/// The official app's stable credential namespace. Do not derive this from a
/// release version: upgrades must keep reading the same production entries.
pub const PRODUCTION_NAMESPACE: &str = "com.trellis-studio.app";

pub(crate) const DOMAIN_SECURE_STORAGE: &str = "secure_storage";
pub(crate) const DOMAIN_ACP: &str = "acp";
pub(crate) const DOMAIN_VAULT: &str = "vault";
pub(crate) const DOMAIN_SSH: &str = "ssh";
/// Command Code's captured CLI auth JSON, encrypted by the OS credential
/// store under `trellis:commandcode:<account id>` instead of a plaintext file.
pub(crate) const DOMAIN_COMMANDCODE: &str = "commandcode";
/// Third-party CLI credential files materialized only while a CLI runs.
pub(crate) const DOMAIN_CODEX: &str = "codex";
pub(crate) const DOMAIN_CLAUDE: &str = "claude";
pub(crate) const DOMAIN_ANTIGRAVITY: &str = "antigravity";

#[cfg(not(test))]
static NAMESPACE: RwLock<Option<String>> = RwLock::new(None);

// Tests run in parallel on separate OS threads. Keeping the test namespace
// and backend thread-local isolates each test's installed credentials from
// every other test, including tests that use the default empty backend and
// background driver threads.
#[cfg(test)]
thread_local! {
    static NAMESPACE: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Why a host credential operation failed. `Entry` is an unusable system
/// credential-store entry/backend (for example the mock backend); `Operation`
/// is a failed read/write/delete on an otherwise usable entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CredentialError {
    Entry(String),
    Operation(String),
}

impl fmt::Display for CredentialError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Entry(message) | Self::Operation(message) => f.write_str(message),
        }
    }
}

pub(crate) trait CredentialBackend: Send + Sync {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, CredentialError>;
    fn set(&self, service: &str, account: &str, value: &str) -> Result<(), CredentialError>;
    fn delete(&self, service: &str, account: &str) -> Result<(), CredentialError>;
}

/// Validate and install the credential namespace for this process. The
/// desktop app passes its Tauri identifier (`com.trellis-studio.app` for the
/// official app; the isolated build's identifier for a hand-test package).
/// First install wins; an invalid identifier fails closed.
pub fn install_namespace(identifier: &str) -> Result<(), String> {
    let namespace = identifier.trim();
    if namespace.is_empty()
        || namespace.len() > 128
        || !namespace
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err("invalid credential namespace".to_string());
    }
    fn apply(slot: &mut Option<String>, namespace: &str) {
        if let Some(existing) = slot.as_deref() {
            if existing != namespace {
                log::warn!("[credentials] namespace is already installed; keeping the first one");
            }
            return;
        }
        *slot = Some(namespace.to_string());
    }

    #[cfg(not(test))]
    {
        let mut slot = NAMESPACE.write().unwrap_or_else(|error| error.into_inner());
        apply(&mut slot, namespace);
    }
    #[cfg(test)]
    NAMESPACE.with(|cell| apply(&mut cell.borrow_mut(), namespace));
    Ok(())
}

fn namespace() -> String {
    #[cfg(not(test))]
    let stored = NAMESPACE
        .read()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    #[cfg(test)]
    let stored = NAMESPACE.with(|cell| cell.borrow().clone());
    stored.unwrap_or_else(|| PRODUCTION_NAMESPACE.to_string())
}

/// The single service name shared by all host credential domains.
pub(crate) fn service_name() -> String {
    format!("{}.credentials", namespace())
}

/// One Trellis-owned account inside the shared service.
pub(crate) fn account_name(domain: &str, key: &str) -> String {
    format!("trellis:{domain}:{key}")
}

fn coordinates(domain: &str, key: &str) -> (String, String) {
    (service_name(), account_name(domain, key))
}

fn backend() -> Arc<dyn CredentialBackend> {
    #[cfg(test)]
    {
        if let Some(backend) = TEST_BACKEND.with(|cell| cell.borrow().clone()) {
            return backend;
        }
        // Tests never touch the real Windows Credential Manager (or another
        // host keychain) by accident: without an explicitly installed test
        // backend they get an isolated empty in-memory backend per thread.
        // Production always uses the OS credential store.
        DEFAULT_TEST_BACKEND.with(|cell| {
            let mut slot = cell.borrow_mut();
            if let Some(backend) = slot.as_ref() {
                return Arc::clone(backend);
            }
            let backend: Arc<dyn CredentialBackend> = Arc::new(MockBackend::new());
            *slot = Some(Arc::clone(&backend));
            backend
        })
    }
    #[cfg(not(test))]
    {
        Arc::new(KeyringBackend)
    }
}

#[cfg(test)]
thread_local! {
    static TEST_BACKEND: RefCell<Option<Arc<dyn CredentialBackend>>> =
        const { RefCell::new(None) };
    static DEFAULT_TEST_BACKEND: RefCell<Option<Arc<dyn CredentialBackend>>> =
        const { RefCell::new(None) };
}

pub(crate) fn get(domain: &str, key: &str) -> Result<Option<String>, CredentialError> {
    let (service, account) = coordinates(domain, key);
    backend().get(&service, &account)
}

pub(crate) fn set(domain: &str, key: &str, value: &str) -> Result<(), CredentialError> {
    let (service, account) = coordinates(domain, key);
    backend().set(&service, &account, value)
}

pub(crate) fn delete(domain: &str, key: &str) -> Result<(), CredentialError> {
    let (service, account) = coordinates(domain, key);
    backend().delete(&service, &account)
}

/// Ask whether the backend can address one account without writing it.
pub(crate) fn probe(domain: &str, key: &str) -> Result<(), CredentialError> {
    get(domain, key).map(|_| ())
}

#[cfg(not(test))]
struct KeyringBackend;

#[cfg(not(test))]
impl KeyringBackend {
    fn open(service: &str, account: &str) -> Result<keyring::Entry, CredentialError> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|error| CredentialError::Entry(error.to_string()))?;
        // keyring's mock backend accepts writes but never persists them; it
        // must never masquerade as the Windows credential store.
        if entry.get_credential().is::<keyring::mock::MockCredential>() {
            return Err(CredentialError::Entry(
                "OS keychain unavailable".to_string(),
            ));
        }
        Ok(entry)
    }
}

#[cfg(not(test))]
impl CredentialBackend for KeyringBackend {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, CredentialError> {
        let entry = Self::open(service, account)?;
        match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(CredentialError::Operation(error.to_string())),
        }
    }

    fn set(&self, service: &str, account: &str, value: &str) -> Result<(), CredentialError> {
        Self::open(service, account)?
            .set_password(value)
            .map_err(|error| CredentialError::Operation(error.to_string()))
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), CredentialError> {
        match Self::open(service, account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(CredentialError::Operation(error.to_string())),
        }
    }
}

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RecordedCall {
    pub op: &'static str,
    pub service: String,
    pub account: String,
}

#[cfg(test)]
#[cfg(test)]
struct MockState {
    entries: std::collections::BTreeMap<(String, String), String>,
    calls: Vec<RecordedCall>,
}

#[cfg(test)]
pub(crate) struct MockBackend {
    state: parking_lot::Mutex<MockState>,
    fail_flag: AtomicBool,
}

#[cfg(test)]
impl MockBackend {
    pub(crate) fn new() -> Self {
        Self {
            state: parking_lot::Mutex::new(MockState {
                entries: std::collections::BTreeMap::new(),
                calls: Vec::new(),
            }),
            fail_flag: AtomicBool::new(false),
        }
    }

    pub(crate) fn failing() -> Self {
        let backend = Self::new();
        backend.fail_flag.store(true, Ordering::SeqCst);
        backend
    }

    pub(crate) fn set_failing(&self, fail: bool) {
        self.fail_flag.store(fail, Ordering::SeqCst);
    }

    pub(crate) fn calls(&self) -> Vec<RecordedCall> {
        self.state.lock().calls.clone()
    }

    pub(crate) fn entries(&self) -> std::collections::BTreeMap<(String, String), String> {
        self.state.lock().entries.clone()
    }

    fn record(
        &self,
        op: &'static str,
        service: &str,
        account: &str,
    ) -> Result<(), CredentialError> {
        let mut state = self.state.lock();
        state.calls.push(RecordedCall {
            op,
            service: service.to_string(),
            account: account.to_string(),
        });
        if self.fail_flag.load(Ordering::SeqCst) {
            return Err(CredentialError::Operation(
                "mock keychain unavailable".to_string(),
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
impl CredentialBackend for MockBackend {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, CredentialError> {
        self.record("get", service, account)?;
        Ok(self
            .state
            .lock()
            .entries
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn set(&self, service: &str, account: &str, value: &str) -> Result<(), CredentialError> {
        self.record("set", service, account)?;
        self.state.lock().entries.insert(
            (service.to_string(), account.to_string()),
            value.to_string(),
        );
        Ok(())
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), CredentialError> {
        self.record("delete", service, account)?;
        self.state
            .lock()
            .entries
            .remove(&(service.to_string(), account.to_string()));
        Ok(())
    }
}

#[cfg(test)]
pub(crate) struct TestGuard {
    _gate: std::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
impl Drop for TestGuard {
    fn drop(&mut self) {
        NAMESPACE.with(|cell| *cell.borrow_mut() = None);
        TEST_BACKEND.with(|cell| *cell.borrow_mut() = None);
    }
}

#[cfg(test)]
pub(crate) fn install_test_backend(
    namespace: &str,
    backend: Arc<dyn CredentialBackend>,
) -> TestGuard {
    // All tests installing an explicit backend still share one process-wide
    // gate so their credential setup/verification is never interleaved on the
    // same test thread (and Tokio's default current-thread runtime).
    static GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let gate = GATE.lock().unwrap_or_else(|error| error.into_inner());
    NAMESPACE.with(|cell| *cell.borrow_mut() = Some(namespace.to_string()));
    TEST_BACKEND.with(|cell| *cell.borrow_mut() = Some(backend));
    TestGuard { _gate: gate }
}

#[cfg(test)]
#[path = "host_credentials_tests.rs"]
mod tests;
