//! Project secrets for `http` nodes. Values sit in the shared
//! [`crate::secrets`] vault under `automation:<project_id>:<NAME>`; only names
//! are stored in the automation database. Values are read only while an `http`
//! node renders and are never logged. Every vault failure fails closed.
//!
//! The account key, the vault choice and the file vault moved to
//! `crate::secrets` when MCP and provider keys started sharing them; this
//! module keeps the automation-facing names so callers and tests keep the same
//! surface, and stays the only place that knows which names a project
//! configured.

use std::collections::HashMap;
use std::sync::Arc;

use super::store::{AutomationStore, StoreError};
use crate::secrets::{self, SecretScope, SecretService};

pub use crate::secrets::{
    open_vault, SecretError, SecretVault, FILE_VAULT_NAME, MAX_NAME_LEN,
};
#[cfg(test)]
pub(crate) use crate::secrets::choose_vault;
#[cfg(all(test, not(windows)))]
pub(crate) use crate::secrets::lazy_vault;

pub fn validate_name(name: &str) -> Result<(), SecretError> {
    secrets::validate_name(name)
}

fn account(project_id: &str, name: &str) -> String {
    secrets::account(SecretScope::Automation, project_id, name)
}

pub struct Secrets {
    vault: Arc<dyn SecretVault>,
    store: Arc<AutomationStore>,
}

impl Secrets {
    pub fn new(vault: Arc<dyn SecretVault>, store: Arc<AutomationStore>) -> Self {
        Self { vault, store }
    }

    fn service(&self) -> SecretService {
        SecretService::new(Arc::clone(&self.vault))
    }

    pub fn set(&self, project_id: &str, name: &str, value: &str) -> Result<(), SecretError> {
        // The automation name charset is a subset of the shared one; validate
        // here first so an invalid name never reaches the vault.
        validate_name(name)?;
        self.service()
            .set(SecretScope::Automation, project_id, name, value)?;
        self.store.add_secret_name(project_id, name)?;
        log::info!("[Automation] secret {name} set for project {project_id}");
        Ok(())
    }

    pub fn delete(&self, project_id: &str, name: &str) -> Result<(), SecretError> {
        validate_name(name)?;
        self.service()
            .delete(SecretScope::Automation, project_id, name)?;
        self.store.remove_secret_name(project_id, name)?;
        log::info!("[Automation] secret {name} deleted for project {project_id}");
        Ok(())
    }

    pub fn list_names(&self, project_id: &str) -> Result<Vec<String>, SecretError> {
        Ok(self.store.secret_names(project_id)?)
    }

    /// Values for `names`, or the first one that cannot be read.
    pub fn resolve(
        &self,
        project_id: &str,
        names: &[String],
    ) -> Result<HashMap<String, String>, SecretError> {
        names
            .iter()
            .map(|name| match self.vault.get(&account(project_id, name))? {
                Some(value) => Ok((name.clone(), value)),
                None => Err(SecretError::Missing(name.clone())),
            })
            .collect()
    }
}

impl From<StoreError> for SecretError {
    fn from(error: StoreError) -> Self {
        Self::Store(error.to_string())
    }
}
