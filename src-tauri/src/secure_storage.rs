//! Project environment secrets, stored in the host's unified Trellis
//! credential namespace (domain `secure_storage`) in the OS encrypted
//! credential store. Old global entries are never read, migrated or deleted,
//! and an unavailable backend fails closed with no plaintext fallback.

use crate::host_credentials::{self, CredentialError, DOMAIN_SECURE_STORAGE};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
pub struct SecureStorageRequest {
    pub key: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SecureStorageSetRequest {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SecureStorageResponse<T> {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

impl<T> SecureStorageResponse<T> {
    pub fn success(data: T) -> Self {
        Self {
            success: true,
            data: Some(data),
            error: None,
            code: None,
        }
    }

    pub fn error(error: String, code: String) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(error),
            code: Some(code),
        }
    }
}

impl SecureStorageResponse<()> {
    pub fn success_void() -> Self {
        Self {
            success: true,
            data: None,
            error: None,
            code: None,
        }
    }
}

#[tauri::command]
pub fn secure_storage_set(request: SecureStorageSetRequest) -> SecureStorageResponse<()> {
    match host_credentials::set(DOMAIN_SECURE_STORAGE, &request.key, &request.value) {
        Ok(()) => SecureStorageResponse::success_void(),
        Err(CredentialError::Entry(error)) => {
            SecureStorageResponse::error(error, "KEYRING_ERROR".to_string())
        }
        Err(error) => SecureStorageResponse::error(
            format!("Failed to store secret: {error}"),
            "STORAGE_ERROR".to_string(),
        ),
    }
}

#[tauri::command]
pub fn secure_storage_get(request: SecureStorageRequest) -> SecureStorageResponse<String> {
    match host_credentials::get(DOMAIN_SECURE_STORAGE, &request.key) {
        Ok(Some(value)) => SecureStorageResponse::success(value),
        Ok(None) => SecureStorageResponse::error(
            format!("Secret not found for key: {}", request.key),
            "KEY_NOT_FOUND".to_string(),
        ),
        Err(CredentialError::Entry(error)) => {
            SecureStorageResponse::error(error, "KEYRING_ERROR".to_string())
        }
        Err(error) => SecureStorageResponse::error(
            format!("Failed to retrieve secret: {error}"),
            "RETRIEVAL_ERROR".to_string(),
        ),
    }
}

#[tauri::command]
pub fn secure_storage_delete(request: SecureStorageRequest) -> SecureStorageResponse<()> {
    match host_credentials::delete(DOMAIN_SECURE_STORAGE, &request.key) {
        Ok(()) => SecureStorageResponse::success_void(),
        Err(CredentialError::Entry(error)) => {
            SecureStorageResponse::error(error, "KEYRING_ERROR".to_string())
        }
        Err(error) => SecureStorageResponse::error(
            format!("Failed to delete secret: {error}"),
            "DELETE_ERROR".to_string(),
        ),
    }
}
