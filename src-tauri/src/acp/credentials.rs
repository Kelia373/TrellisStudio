//! Shared OS-credential plumbing for ACP agent credentials (Factory key,
//! Claude auth state). Every helper goes through the host's unified Trellis
//! credential namespace (`host_credentials`, domain `acp`), rejects the
//! non-persisting mock backend, and verifies writes by reading back. Old
//! global entries are never read, migrated or deleted.
//!
//! NEVER log key material — callers log counts/mode names/generic errors only.

use crate::host_credentials::{self, CredentialError, DOMAIN_ACP};

/// Check that the credential backend can address one account without writing
/// it. Used before launching an expensive validation process.
pub(crate) fn check_available(account: &str) -> Result<(), String> {
    host_credentials::probe(DOMAIN_ACP, account).map_err(|_| "OS keychain unavailable".to_string())
}

/// Read a secret. `Ok(None)` when absent; `Err(empty_message)` when the stored
/// value is empty (a corrupt state no caller should treat as "configured");
/// `Err("OS keychain unavailable")` for any backend failure.
pub(crate) fn read_secret(account: &str, empty_message: &str) -> Result<Option<String>, String> {
    match host_credentials::get(DOMAIN_ACP, account) {
        Ok(Some(value)) if !value.is_empty() => Ok(Some(value)),
        Ok(Some(_)) => Err(empty_message.to_string()),
        Ok(None) => Ok(None),
        Err(_) => Err("OS keychain unavailable".to_string()),
    }
}

/// Write a secret and verify by reading the entry back. No success on a
/// write-only/locked backend; never falls back to a file or in-process copy.
pub(crate) fn write_secret(
    account: &str,
    value: &str,
    save_message: &str,
    verify_message: &str,
) -> Result<(), String> {
    match host_credentials::set(DOMAIN_ACP, account, value) {
        Ok(()) => {}
        Err(CredentialError::Entry(_)) => {
            return Err("OS keychain unavailable".to_string());
        }
        Err(CredentialError::Operation(_)) => {
            return Err(save_message.to_string());
        }
    }
    match read_secret(account, verify_message) {
        Ok(Some(stored)) if stored == value => Ok(()),
        Ok(_) => Err(verify_message.to_string()),
        Err(error) => Err(error),
    }
}

/// Delete a secret. Deleting an absent entry is already the desired end state,
/// so `NoEntry` succeeds (idempotent delete).
pub(crate) fn delete_secret(account: &str, delete_message: &str) -> Result<(), String> {
    host_credentials::delete(DOMAIN_ACP, account).map_err(|_| delete_message.to_string())
}
