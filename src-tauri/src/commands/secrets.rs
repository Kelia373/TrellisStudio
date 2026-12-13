//! Tauri transports for the shared secret vault.
//!
//! The capability of record is the `troupe-server` route (`web::secrets_api`);
//! these commands exist so the desktop renderer reaches the same
//! [`crate::secrets::SecretService`] without a server round-trip. They add no
//! behavior the route does not have, and they never return a value: a name and a
//! yes/no is the whole reply.

use std::collections::BTreeMap;

use crate::secrets::{SecretScope, SecretService};

fn scope_of(text: &str) -> Result<SecretScope, String> {
    SecretScope::parse(text).ok_or_else(|| format!("Unknown secret scope '{text}'"))
}

/// Whether each of `names` is configured for `scope`/`owner`. Never a value.
#[tauri::command]
pub async fn secret_configured(
    scope: String,
    owner: String,
    names: Vec<String>,
) -> Result<BTreeMap<String, bool>, String> {
    let scope = scope_of(&scope)?;
    let service = SecretService::global();
    let mut configured = BTreeMap::new();
    for name in names {
        let present = service
            .contains(scope, &owner, &name)
            .map_err(|error| error.to_string())?;
        configured.insert(name, present);
    }
    Ok(configured)
}

/// Save one value. The reply says only that it was stored.
#[tauri::command]
pub async fn secret_set(
    scope: String,
    owner: String,
    name: String,
    value: String,
) -> Result<(), String> {
    SecretService::global()
        .set(scope_of(&scope)?, &owner, &name, &value)
        .map_err(|error| error.to_string())
}

/// Delete one value.
#[tauri::command]
pub async fn secret_delete(scope: String, owner: String, name: String) -> Result<(), String> {
    SecretService::global()
        .delete(scope_of(&scope)?, &owner, &name)
        .map_err(|error| error.to_string())
}
