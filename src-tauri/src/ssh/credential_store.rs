//! Secure Credential Store
//!
//! Uses the host's unified Trellis credential namespace (domain `ssh`) in the
//! OS encrypted credential store (Windows Credential Manager, macOS Keychain,
//! Linux Secret Service) to store and retrieve SSH passwords and passphrases
//! instead of persisting them in plain text. Old global entries are never
//! read, migrated or deleted; an unavailable backend fails closed.

use crate::host_credentials::{self, CredentialError, DOMAIN_SSH};

/// Key suffix for password credentials
const PASSWORD_SUFFIX: &str = "password";
/// Key suffix for passphrase credentials
const PASSPHRASE_SUFFIX: &str = "passphrase";

fn store_key(key: &str, value: &str, label: &str) -> Result<(), String> {
    host_credentials::set(DOMAIN_SSH, key, value)
        .map_err(|error| format!("Failed to store {label} in keychain: {error}"))
}

fn load_key(key: &str, label: &str) -> Result<Option<String>, String> {
    host_credentials::get(DOMAIN_SSH, key)
        .map_err(|error| format!("Failed to retrieve {label} from keychain: {error}"))
}

fn delete_key(key: &str, label: &str) -> Result<(), String> {
    host_credentials::delete(DOMAIN_SSH, key)
        .map_err(|error| format!("Failed to delete {label} from keychain: {error}"))
}

/// Store a password for the given profile ID in the OS keychain.
pub fn store_password(profile_id: &str, password: &str) -> Result<(), String> {
    let key = format!("{profile_id}-{PASSWORD_SUFFIX}");
    store_key(&key, password, "password")
}

/// Retrieve a stored password for the given profile ID from the OS keychain.
pub fn get_password(profile_id: &str) -> Result<Option<String>, String> {
    let key = format!("{profile_id}-{PASSWORD_SUFFIX}");
    load_key(&key, "password")
}

/// Store a passphrase for the given profile ID in the OS keychain.
pub fn store_passphrase(profile_id: &str, passphrase: &str) -> Result<(), String> {
    let key = format!("{profile_id}-{PASSPHRASE_SUFFIX}");
    store_key(&key, passphrase, "passphrase")
}

/// Retrieve a stored passphrase for the given profile ID from the OS keychain.
pub fn get_passphrase(profile_id: &str) -> Result<Option<String>, String> {
    let key = format!("{profile_id}-{PASSPHRASE_SUFFIX}");
    load_key(&key, "passphrase")
}

/// Delete all stored credentials for a profile (both password and passphrase).
pub fn delete_credentials(profile_id: &str) -> Result<(), String> {
    let mut errors = Vec::new();

    if let Err(e) = delete_password(profile_id) {
        errors.push(format!("password: {e}"));
    }
    if let Err(e) = delete_passphrase(profile_id) {
        errors.push(format!("passphrase: {e}"));
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "Failed to delete credentials: {}",
            errors.join("; ")
        ))
    }
}

/// Delete the stored password for a profile.
pub fn delete_password(profile_id: &str) -> Result<(), String> {
    let key = format!("{profile_id}-{PASSWORD_SUFFIX}");
    delete_key(&key, "password")
}

/// Delete the stored key passphrase for a profile.
pub fn delete_passphrase(profile_id: &str) -> Result<(), String> {
    let key = format!("{profile_id}-{PASSPHRASE_SUFFIX}");
    delete_key(&key, "passphrase")
}

/// Verify that the configured credential backend actually persists secrets.
///
/// This round-trips a throwaway entry in the host's Trellis namespace and
/// returns an error if the store is non-functional, so misconfiguration is
/// caught at startup instead of silently losing every credential.
pub fn self_test() -> Result<(), String> {
    let key = format!("__selftest-{}", uuid::Uuid::new_v4());
    let probe = "ok";
    host_credentials::set(DOMAIN_SSH, &key, probe).map_err(|error| match error {
        CredentialError::Entry(message) => format!("keyring unavailable: {message}"),
        CredentialError::Operation(message) => format!("keyring write failed: {message}"),
    })?;
    let read_back = match host_credentials::get(DOMAIN_SSH, &key) {
        Ok(Some(value)) => value,
        Ok(None) => {
            let _ = host_credentials::delete(DOMAIN_SSH, &key);
            return Err("keyring read-back failed (likely no OS backend compiled in)".to_string());
        }
        Err(error) => {
            if let Err(del_err) = host_credentials::delete(DOMAIN_SSH, &key) {
                return Err(format!(
                    "keyring read-back failed ({error}) and probe cleanup also failed: {del_err}"
                ));
            }
            return Err(format!("keyring read-back failed ({error})"));
        }
    };
    let delete_result = host_credentials::delete(DOMAIN_SSH, &key);
    if read_back != probe {
        return Err("keyring read-back mismatch (mock/in-memory store active)".to_string());
    }
    if let Err(del_err) = delete_result {
        return Err(format!("keyring probe cleanup failed: {del_err}"));
    }
    Ok(())
}
