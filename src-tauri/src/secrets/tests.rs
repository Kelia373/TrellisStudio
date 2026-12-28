//! The shared vault's guarantees: the three domain prefixes stay apart, an
//! empty value never lands, a write that does not read back is not reported as
//! saved, and a host without a keychain still round-trips through its file.

use std::collections::HashMap;
#[cfg(not(windows))]
use std::path::Path;
use std::sync::Arc;

use parking_lot::Mutex;
#[cfg(not(windows))]
use serde_json::json;

use super::{
    account, choose_vault, SecretError, SecretScope, SecretService, SecretVault,
    FILE_VAULT_NAME,
};

#[derive(Default)]
struct MemoryVault {
    entries: Mutex<HashMap<String, String>>,
}

impl SecretVault for MemoryVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        Ok(self.entries.lock().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        self.entries
            .lock()
            .insert(account.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        self.entries.lock().remove(account);
        Ok(())
    }
}

/// A vault that accepts a write but keeps a truncated copy, the shape of a
/// backend that silently mangles long values.
#[derive(Default)]
struct TruncatingVault {
    entries: Mutex<HashMap<String, String>>,
}

impl SecretVault for TruncatingVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        Ok(self.entries.lock().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        let kept: String = value.chars().take(3).collect();
        self.entries.lock().insert(account.to_string(), kept);
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        self.entries.lock().remove(account);
        Ok(())
    }
}

fn service() -> (SecretService, Arc<MemoryVault>) {
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>);
    (service, vault)
}

#[cfg(not(windows))]
fn vault_file(dir: &Path) -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(dir.join(FILE_VAULT_NAME)).unwrap()).unwrap()
}

#[test]
fn the_account_key_names_the_scope_the_owner_and_the_value() {
    assert_eq!(
        account(SecretScope::Automation, "p1", "API_KEY"),
        "automation:p1:API_KEY"
    );
    assert_eq!(
        account(SecretScope::Mcp, "srv-1", "TOKEN"),
        "mcp:srv-1:TOKEN"
    );
    assert_eq!(
        account(SecretScope::Provider, "opencode", "api_key"),
        "provider:opencode:api_key"
    );
}

#[test]
fn the_three_prefixes_are_isolated_even_for_one_owner_and_name() {
    let (service, vault) = service();
    service
        .set(
            SecretScope::Automation,
            "shared",
            "TOKEN",
            "automation-value",
        )
        .unwrap();
    service
        .set(SecretScope::Mcp, "shared", "TOKEN", "mcp-value")
        .unwrap();
    service
        .set(SecretScope::Provider, "shared", "TOKEN", "provider-value")
        .unwrap();

    assert_eq!(
        service
            .resolve(SecretScope::Automation, "shared", "TOKEN")
            .unwrap()
            .as_deref(),
        Some("automation-value")
    );
    assert_eq!(
        service
            .resolve(SecretScope::Mcp, "shared", "TOKEN")
            .unwrap()
            .as_deref(),
        Some("mcp-value")
    );
    assert_eq!(
        service
            .resolve(SecretScope::Provider, "shared", "TOKEN")
            .unwrap()
            .as_deref(),
        Some("provider-value")
    );
    assert_eq!(vault.entries.lock().len(), 3);

    service.delete(SecretScope::Mcp, "shared", "TOKEN").unwrap();
    assert!(!service
        .contains(SecretScope::Mcp, "shared", "TOKEN")
        .unwrap());
    assert!(service
        .contains(SecretScope::Automation, "shared", "TOKEN")
        .unwrap());
}

#[test]
fn an_empty_value_is_refused_and_nothing_is_stored() {
    let (service, vault) = service();
    assert_eq!(
        service
            .set(SecretScope::Mcp, "srv-1", "TOKEN", "")
            .unwrap_err(),
        SecretError::EmptyValue
    );
    assert!(vault.entries.lock().is_empty());
    assert!(!service
        .contains(SecretScope::Mcp, "srv-1", "TOKEN")
        .unwrap());
}

#[test]
fn a_name_or_owner_outside_the_template_charset_is_refused() {
    let (service, vault) = service();
    assert_eq!(
        service
            .set(SecretScope::Mcp, "srv-1", "TO KEN", "v")
            .unwrap_err(),
        SecretError::InvalidName("TO KEN".to_string())
    );
    assert_eq!(
        service
            .set(SecretScope::Mcp, "srv:1", "TOKEN", "v")
            .unwrap_err(),
        SecretError::InvalidName("srv:1".to_string())
    );
    assert!(vault.entries.lock().is_empty());
}

#[test]
fn a_write_that_does_not_read_back_fails_instead_of_claiming_success() {
    let service = SecretService::new(Arc::new(TruncatingVault::default()) as Arc<dyn SecretVault>);
    assert_eq!(
        service
            .set(SecretScope::Mcp, "srv-1", "TOKEN", "a-long-secret")
            .unwrap_err(),
        SecretError::VerifyFailed("TOKEN".to_string())
    );
}

#[test]
fn an_mcp_value_falls_back_from_the_server_to_the_global_owner() {
    let (service, _vault) = service();
    service
        .set(SecretScope::Mcp, "global", "SHARED_TOKEN", "global-value")
        .unwrap();
    assert_eq!(
        service.resolve_mcp("srv-1", "SHARED_TOKEN").as_deref(),
        Some("global-value")
    );

    service
        .set(SecretScope::Mcp, "srv-1", "SHARED_TOKEN", "server-value")
        .unwrap();
    assert_eq!(
        service.resolve_mcp("srv-1", "SHARED_TOKEN").as_deref(),
        Some("server-value")
    );
    assert_eq!(service.resolve_mcp("srv-1", "ABSENT"), None);
}

#[cfg(not(target_os = "windows"))]
#[test]
fn without_a_keychain_values_round_trip_through_an_owner_only_file() {
    let dir = tempfile::tempdir().unwrap();
    let vault = choose_vault(dir.path(), || false);
    let service = SecretService::new(vault);

    service
        .set(SecretScope::Mcp, "srv-1", "TOKEN", "sk-mcp-1")
        .unwrap();
    assert_eq!(
        vault_file(dir.path()),
        json!({ "mcp:srv-1:TOKEN": "sk-mcp-1" })
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.path().join(FILE_VAULT_NAME))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // A second open of the same data dir reads what the first wrote, so a
    // reboot does not lose the value.
    let reopened = SecretService::new(choose_vault(dir.path(), || {
        panic!("an existing secrets file is used without probing the keychain")
    }));
    assert_eq!(
        reopened
            .resolve(SecretScope::Mcp, "srv-1", "TOKEN")
            .unwrap()
            .as_deref(),
        Some("sk-mcp-1")
    );

    reopened.delete(SecretScope::Mcp, "srv-1", "TOKEN").unwrap();
    assert_eq!(vault_file(dir.path()), json!({}));
}

#[cfg(target_os = "windows")]
#[test]
fn windows_vault_fails_closed_without_a_plaintext_fallback() {
    use crate::host_credentials::{
        install_test_backend, CredentialBackend, MockBackend, DOMAIN_VAULT,
    };

    let mock = Arc::new(MockBackend::failing());
    let _guard = install_test_backend(
        "com.trellis-studio.app.windows-vault-test",
        Arc::clone(&mock) as Arc<dyn CredentialBackend>,
    );
    let dir = tempfile::tempdir().unwrap();
    let vault = choose_vault(dir.path(), || false);
    let service = SecretService::new(vault);
    let error = service
        .set(SecretScope::Mcp, "srv-1", "TOKEN", "sk-do-not-write")
        .unwrap_err();
    assert_eq!(error, SecretError::KeychainUnavailable);
    assert!(!dir.path().join(FILE_VAULT_NAME).exists());

    // Even when an old plaintext vault file exists, Windows never reads or
    // writes it; the OS credential store is the only path.
    std::fs::write(dir.path().join(FILE_VAULT_NAME), b"{}").unwrap();
    let reopened = SecretService::new(super::open_vault(dir.path()));
    let error = reopened
        .set(SecretScope::Mcp, "srv-1", "TOKEN", "sk-do-not-write")
        .unwrap_err();
    assert_eq!(error, SecretError::KeychainUnavailable);
    assert_eq!(
        std::fs::read(dir.path().join(FILE_VAULT_NAME)).unwrap(),
        b"{}"
    );
    let calls = mock.calls();
    assert!(
        calls.iter().all(|call| {
            call.service == "com.trellis-studio.app.windows-vault-test.credentials"
                && call.account.starts_with("trellis:vault:")
        }),
        "{calls:?}"
    );
    assert!(
        calls.iter().any(|call| {
            call.op == "get" && call.account == format!("trellis:{DOMAIN_VAULT}:automation:probe")
        }),
        "the vault probe uses the unified Trellis namespace: {calls:?}"
    );
}

#[test]
fn a_host_with_a_keychain_keeps_no_secrets_file() {
    let dir = tempfile::tempdir().unwrap();
    let _vault = choose_vault(dir.path(), || true);
    assert!(!dir.path().join(FILE_VAULT_NAME).exists());
}

#[test]
fn a_value_never_appears_in_an_error() {
    let service = SecretService::new(Arc::new(MemoryVault::default()) as Arc<dyn SecretVault>);
    let error = service
        .set(SecretScope::Mcp, "srv-1", "BAD NAME", "sk-do-not-print")
        .unwrap_err();
    assert!(error.to_string().find("sk-do-not-print").is_none());
    assert!(service
        .resolve(SecretScope::Mcp, "srv-1", "ABSENT")
        .unwrap()
        .is_none());
}
