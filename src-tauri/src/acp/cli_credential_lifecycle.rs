//! Ephemeral CLI credential files backed by the OS credential store.
//!
//! Third-party CLIs (Codex, Claude Code, Antigravity, Command Code) still read
//! login tokens from files. Trellis never keeps those files as persistent
//! state: the encrypted value lives in the host credential store (see
//! [`crate::host_credentials`]) and is materialized into an Account's own
//! Trellis directory only while a CLI uses it. Every materialized file is
//! created owner-only (Unix `0600`, Windows owner-only DACL at creation),
//! captured back encrypted before cleanup, and removed when the last
//! concurrent user releases the Account.
//!
//! Ownership is proven by a marker file carrying this app instance's
//! credential namespace, the provider and the Account, plus a held sidecar
//! lock. Startup cleanup only removes materialized files whose marker and lock
//! prove they belong to this instance and whose lock is free; links/reparse
//! points are never followed, and old/unmarked credential data is never read
//! or deleted. A revocation marker makes logout/remove win over a late
//! in-flight CLI refresh, so writing back cannot resurrect a deleted login.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read as _, Write as _};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::host_credentials::{
    self, CredentialError, DOMAIN_ANTIGRAVITY, DOMAIN_CLAUDE, DOMAIN_CODEX, DOMAIN_COMMANDCODE,
};

const MARKER_FILE: &str = ".trellis-cli-credential.marker";
const LOCK_FILE: &str = ".trellis-cli-credential.lock";
const REVOKED_FILE: &str = ".trellis-cli-credential.revoked";
const MARKER_MAGIC: &str = "trellis-cli-credential-lifecycle-v1";
const REVOKED_MAGIC: &str = "trellis-cli-credential-revoked-v1";
const MAX_META_BYTES: u64 = 512;
const MAX_CREDENTIAL_BYTES: usize = 1024 * 1024;
/// Windows Credential Manager blobs are small; keep chunks well below its
/// limit and store the manifest last so a partial write cannot be read.
const CHUNK_MAX_BYTES: usize = 800;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum CliProvider {
    Codex,
    Claude,
    Antigravity,
    CommandCode,
}

#[derive(Debug, Clone, Copy)]
struct CredentialFileSpec {
    relative_path: &'static str,
    store_key: &'static str,
}

const CODEX_FILES: &[CredentialFileSpec] = &[CredentialFileSpec {
    relative_path: "auth.json",
    store_key: "auth",
}];
const CLAUDE_FILES: &[CredentialFileSpec] = &[CredentialFileSpec {
    relative_path: ".credentials.json",
    store_key: "credentials",
}];
const ANTIGRAVITY_FILES: &[CredentialFileSpec] = &[
    CredentialFileSpec {
        relative_path: "antigravity-acp/acp_token.json",
        store_key: "token",
    },
    CredentialFileSpec {
        relative_path: "antigravity-acp/acp_business_token.json",
        store_key: "business_token",
    },
    // The installed Antigravity CLI (`agy acp`) with file token storage uses
    // these names instead of the bundled ACP server's `acp_token.json`.
    // Capture/materialize every layout in the account's private directory so
    // the external CLI's sign-in lands in the encrypted store and survives a
    // restart, while old bundled-server logins keep working.
    CredentialFileSpec {
        relative_path: "antigravity-acp/jetski-standalone-oauth-token",
        store_key: "external_token",
    },
    CredentialFileSpec {
        relative_path: "antigravity-acp/antigravity-oauth-token",
        store_key: "external_oauth_token",
    },
    CredentialFileSpec {
        relative_path: "jetski-standalone-oauth-token",
        store_key: "root_external_token",
    },
    CredentialFileSpec {
        relative_path: "antigravity-oauth-token",
        store_key: "root_external_oauth_token",
    },
    CredentialFileSpec {
        relative_path: "antigravity-cli/jetski-standalone-oauth-token",
        store_key: "cli_external_token",
    },
    CredentialFileSpec {
        relative_path: "antigravity-cli/antigravity-oauth-token",
        store_key: "cli_external_oauth_token",
    },
    CredentialFileSpec {
        relative_path: "antigravity-cli/antigravity-oauth-token-unified",
        store_key: "cli_unified_token",
    },
    CredentialFileSpec {
        relative_path: "antigravity-acp/antigravity-oauth-token-unified",
        store_key: "external_unified_token",
    },
    CredentialFileSpec {
        relative_path: "antigravity-oauth-token-unified",
        store_key: "root_unified_token",
    },
];
const COMMANDCODE_FILES: &[CredentialFileSpec] = &[CredentialFileSpec {
    relative_path: ".commandcode/auth.json",
    store_key: "auth",
}];

impl CliProvider {
    fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
            Self::CommandCode => "commandcode",
        }
    }

    fn domain(self) -> &'static str {
        match self {
            Self::Codex => DOMAIN_CODEX,
            Self::Claude => DOMAIN_CLAUDE,
            Self::Antigravity => DOMAIN_ANTIGRAVITY,
            Self::CommandCode => DOMAIN_COMMANDCODE,
        }
    }

    fn files(self) -> &'static [CredentialFileSpec] {
        match self {
            Self::Codex => CODEX_FILES,
            Self::Claude => CLAUDE_FILES,
            Self::Antigravity => ANTIGRAVITY_FILES,
            Self::CommandCode => COMMANDCODE_FILES,
        }
    }

    /// Every encrypted store key this provider owns, in file-spec order.
    pub(crate) fn store_keys(self) -> Vec<&'static str> {
        self.files().iter().map(|spec| spec.store_key).collect()
    }

    fn accounts_dir_name(self) -> &'static str {
        match self {
            Self::Codex => "codex-accounts",
            Self::Claude => "claude-accounts",
            Self::Antigravity => "antigravity-accounts",
            Self::CommandCode => "commandcode-accounts",
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct BlobManifest {
    generation: String,
    chunks: usize,
    len: usize,
}

fn meta_account(account_id: &str, store_key: &str) -> String {
    format!("{account_id}:{store_key}:meta")
}

fn chunk_account(account_id: &str, store_key: &str, generation: &str, index: usize) -> String {
    format!("{account_id}:{store_key}:{generation}:{index}")
}

fn provider_file_by_key(provider: CliProvider, store_key: &str) -> Option<CredentialFileSpec> {
    provider
        .files()
        .iter()
        .find(|spec| spec.store_key == store_key)
        .copied()
}

/************************** encrypted credential store **************************/

/// Store one CLI credential file encrypted in the OS credential store.
/// Large files are split into chunks and published by writing the manifest
/// last; after writing, the value is read back and compared before returning.
pub(crate) fn store_file(
    provider: CliProvider,
    account_id: &str,
    store_key: &str,
    bytes: &[u8],
) -> Result<(), String> {
    provider_file_by_key(provider, store_key)
        .ok_or_else(|| "Unknown CLI credential file".to_string())?;
    let domain = provider.domain();
    let text = std::str::from_utf8(bytes)
        .map_err(|_| "CLI credential file is not valid UTF-8".to_string())?;
    let old_raw =
        host_credentials::get(domain, &meta_account(account_id, store_key)).map_err(store_error)?;
    if let Some(raw) = &old_raw {
        let _: BlobManifest = serde_json::from_str(raw).map_err(|_| {
            log::warn!("[cli-credentials] existing credential manifest is invalid");
            "Stored CLI credential manifest is invalid".to_string()
        })?;
    }
    let chunks = split_chunks(text);
    let generation = uuid::Uuid::new_v4().simple().to_string();
    let mut written = Vec::with_capacity(chunks.len());
    for (index, chunk) in chunks.iter().enumerate() {
        if let Err(error) = host_credentials::set(
            domain,
            &chunk_account(account_id, store_key, &generation, index),
            chunk,
        ) {
            for index in written {
                let _ = host_credentials::delete(
                    domain,
                    &chunk_account(account_id, store_key, &generation, index),
                );
            }
            return Err(store_error(error));
        }
        written.push(index);
    }
    let manifest = BlobManifest {
        generation: generation.clone(),
        chunks: chunks.len(),
        len: bytes.len(),
    };
    let manifest_raw = serde_json::to_string(&manifest)
        .map_err(|_| "Could not encode CLI credential manifest".to_string())?;
    if let Err(error) =
        host_credentials::set(domain, &meta_account(account_id, store_key), &manifest_raw)
    {
        for index in written {
            let _ = host_credentials::delete(
                domain,
                &chunk_account(account_id, store_key, &generation, index),
            );
        }
        return Err(store_error(error));
    }
    let verified = match host_credentials::get(domain, &meta_account(account_id, store_key)) {
        Ok(Some(raw)) => serde_json::from_str::<BlobManifest>(&raw).is_ok_and(|saved| {
            saved.generation == generation
                && saved.chunks == manifest.chunks
                && saved.len == bytes.len()
        }),
        _ => false,
    };
    let readback = if verified {
        read_blob_manifest(domain, account_id, store_key, &manifest).map(|value| value == bytes)
    } else {
        Ok(false)
    };
    if !matches!(readback, Ok(true)) {
        // Remove only our generation, then restore the previous manifest (its
        // old chunk generation is still intact until the readback succeeds).
        for index in written {
            let _ = host_credentials::delete(
                domain,
                &chunk_account(account_id, store_key, &generation, index),
            );
        }
        if let Some(old) = old_raw {
            let _ = host_credentials::set(domain, &meta_account(account_id, store_key), &old);
        } else {
            let _ = host_credentials::delete(domain, &meta_account(account_id, store_key));
        }
        return Err("CLI credential did not read back from the OS credential store".to_string());
    }
    if let Some(old_raw) = old_raw {
        if let Ok(old) = serde_json::from_str::<BlobManifest>(&old_raw) {
            if old.generation != generation {
                for index in 0..old.chunks {
                    let _ = host_credentials::delete(
                        domain,
                        &chunk_account(account_id, store_key, &old.generation, index),
                    );
                }
            }
        }
    }
    Ok(())
}

fn store_error(error: CredentialError) -> String {
    log::warn!("[cli-credentials] OS credential store operation failed: {error}");
    "OS credential store operation failed".to_string()
}

fn split_chunks(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut chunks = Vec::new();
    let mut start = 0;
    while start < text.len() {
        let mut end = (start + CHUNK_MAX_BYTES).min(text.len());
        while end > start && !text.is_char_boundary(end) {
            end -= 1;
        }
        if end == start {
            // A single char cannot exceed CHUNK_MAX_BYTES (max UTF-8 is 4).
            end = (start + 4).min(text.len());
            while end > start && !text.is_char_boundary(end) {
                end -= 1;
            }
        }
        chunks.push(&text[start..end]);
        start = end;
    }
    chunks
}

fn read_blob_manifest(
    domain: &str,
    account_id: &str,
    store_key: &str,
    manifest: &BlobManifest,
) -> Result<Vec<u8>, String> {
    let mut value = Vec::with_capacity(manifest.len);
    for index in 0..manifest.chunks {
        let chunk = host_credentials::get(
            domain,
            &chunk_account(account_id, store_key, &manifest.generation, index),
        )
        .map_err(store_error)?
        .ok_or_else(|| "Stored CLI credential is incomplete".to_string())?;
        value.extend_from_slice(chunk.as_bytes());
    }
    if value.len() != manifest.len {
        return Err("Stored CLI credential length is invalid".to_string());
    }
    Ok(value)
}

/// Read one stored CLI credential file without touching any plaintext file.
/// `Ok(None)` means signed out / absent.
pub(crate) fn load_file(
    provider: CliProvider,
    account_id: &str,
    store_key: &str,
) -> Result<Option<Vec<u8>>, String> {
    provider_file_by_key(provider, store_key)
        .ok_or_else(|| "Unknown CLI credential file".to_string())?;
    let domain = provider.domain();
    let Some(raw) =
        host_credentials::get(domain, &meta_account(account_id, store_key)).map_err(store_error)?
    else {
        return Ok(None);
    };
    let manifest: BlobManifest = serde_json::from_str(&raw).map_err(|_| {
        log::warn!("[cli-credentials] stored credential manifest is invalid");
        "Stored CLI credential manifest is invalid".to_string()
    })?;
    read_blob_manifest(domain, account_id, store_key, &manifest).map(Some)
}

pub(crate) fn delete_file(
    provider: CliProvider,
    account_id: &str,
    store_key: &str,
) -> Result<(), String> {
    provider_file_by_key(provider, store_key)
        .ok_or_else(|| "Unknown CLI credential file".to_string())?;
    let domain = provider.domain();
    let Some(raw) =
        host_credentials::get(domain, &meta_account(account_id, store_key)).map_err(store_error)?
    else {
        return Ok(());
    };
    // Remove the manifest first: any remaining chunk is unreachable and never
    // read as a fallback.
    host_credentials::delete(domain, &meta_account(account_id, store_key)).map_err(store_error)?;
    if let Ok(manifest) = serde_json::from_str::<BlobManifest>(&raw) {
        let mut failed = false;
        for index in 0..manifest.chunks {
            if host_credentials::delete(
                domain,
                &chunk_account(account_id, store_key, &manifest.generation, index),
            )
            .is_err()
            {
                failed = true;
            }
        }
        if failed {
            log::warn!("[cli-credentials] could not delete every encrypted credential chunk");
            return Err("Could not delete CLI credential from the OS credential store".to_string());
        }
    }
    Ok(())
}

pub(crate) fn delete_provider_files(provider: CliProvider, account_id: &str) -> Result<(), String> {
    let mut error = None;
    for spec in provider.files() {
        if let Err(message) = delete_file(provider, account_id, spec.store_key) {
            error = Some(message);
        }
    }
    error.map_or(Ok(()), Err)
}

#[allow(dead_code)]
pub(crate) fn provider_has_credentials(
    provider: CliProvider,
    account_id: &str,
) -> Result<bool, String> {
    for spec in provider.files() {
        if load_file(provider, account_id, spec.store_key)?.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

/************************** filesystem ownership helpers **************************/

fn is_link_like(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        /// `FILE_ATTRIBUTE_REPARSE_POINT`.
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn is_plain_dir(path: &Path) -> bool {
    matches!(
        std::fs::symlink_metadata(path),
        Ok(meta) if !is_link_like(&meta) && meta.is_dir()
    )
}

fn owner_token(provider: CliProvider, account_id: &str) -> String {
    format!(
        "{MARKER_MAGIC}\n{}\n{}\n{account_id}\n",
        host_credentials::service_name(),
        provider.name()
    )
}

fn revoked_token(provider: CliProvider, account_id: &str) -> String {
    format!(
        "{REVOKED_MAGIC}\n{}\n{}\n{account_id}\n",
        host_credentials::service_name(),
        provider.name()
    )
}

fn marker_matches(path: &Path, expected: &str) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if is_link_like(&meta) || !meta.is_file() || meta.len() > MAX_META_BYTES {
        return false;
    }
    match std::fs::read(path) {
        Ok(bytes) => bytes == expected.as_bytes(),
        Err(_) => false,
    }
}

fn create_owner_only_file(path: &Path) -> std::io::Result<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt as _;
        use std::os::windows::io::FromRawHandle as _;

        use windows_sys::Win32::Foundation::{
            LocalFree, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE,
        };
        use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
        use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_DELETE, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };

        // Owner-only DACL, inheritance blocked (SDDL revision 1), applied at
        // creation time so the credential never exists with a wider ACL.
        let sddl: Vec<u16> = "D:P(A;;FA;;;OW)\0".encode_utf16().collect();
        let mut sd: *mut core::ffi::c_void = std::ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut sd,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let result = (|sd: *mut core::ffi::c_void| -> std::io::Result<File> {
            let attributes = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd,
                bInheritHandle: 0,
            };
            let path_wide: Vec<u16> = path
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let handle = unsafe {
                CreateFileW(
                    path_wide.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    &attributes,
                    CREATE_NEW,
                    FILE_ATTRIBUTE_NORMAL,
                    std::ptr::null_mut(),
                )
            };
            if handle == INVALID_HANDLE_VALUE {
                return Err(std::io::Error::last_os_error());
            }
            Ok(unsafe { File::from_raw_handle(handle) })
        })(sd);
        unsafe {
            LocalFree(sd);
        }
        result.map_err(|error| {
            std::io::Error::new(
                error.kind(),
                format!("cannot create a credential file with an owner-only DACL: {error}"),
            )
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(path)
    }
}

fn write_new_owner_only(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = create_owner_only_file(path)?;
    if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    Ok(())
}

fn open_read_no_follow(path: &Path) -> std::io::Result<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        File::open(path)
    }
}

/// Read a regular, non-link file with a hard size cap. A missing file is
/// `Ok(None)`; a link, directory, oversized or unreadable file is an error.
fn read_owned_regular(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if is_link_like(&meta) || !meta.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular non-link file",
        ));
    }
    if meta.len() > MAX_CREDENTIAL_BYTES as u64 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "credential file is too large",
        ));
    }
    let file = open_read_no_follow(path)?;
    let opened = file.metadata()?;
    if is_link_like(&opened) || !opened.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular non-link file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_CREDENTIAL_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_CREDENTIAL_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "credential file is too large",
        ));
    }
    Ok(Some(bytes))
}

fn remove_link_entry(path: &Path, metadata: &std::fs::Metadata) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        /// `FILE_ATTRIBUTE_DIRECTORY`.
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
        if metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0 {
            std::fs::remove_dir(path)
        } else {
            std::fs::remove_file(path)
        }
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        std::fs::remove_file(path)
    }
}

/// Remove one expected credential/metadata path. Links are removed as links
/// only and never followed. Unexpected directories are left alone.
fn remove_owned_path(path: &Path) -> std::io::Result<()> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if is_link_like(&meta) {
        remove_link_entry(path, &meta)
    } else if meta.is_file() {
        std::fs::remove_file(path)
    } else {
        Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "unexpected non-file at credential path",
        ))
    }
}

fn release_and_remove_file(lock: File, path: &Path) {
    let _ = std::fs::remove_file(path);
    drop(lock);
    if std::fs::symlink_metadata(path).is_ok() {
        let _ = std::fs::remove_file(path);
    }
}

fn ensure_safe_parent(base_dir: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let components: Vec<_> = Path::new(relative_path).components().collect();
    if components.is_empty() {
        return Err("Invalid CLI credential path".to_string());
    }
    let mut current = base_dir.to_path_buf();
    for (index, component) in components.iter().enumerate() {
        let Component::Normal(name) = component else {
            return Err("Invalid CLI credential path".to_string());
        };
        current.push(name);
        if index + 1 == components.len() {
            return Ok(current);
        }
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if !is_link_like(&meta) && meta.is_dir() => {}
            Ok(_) => return Err("CLI credential directory is not a plain directory".to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt as _;
                    std::fs::DirBuilder::new()
                        .mode(0o700)
                        .create(&current)
                        .map_err(|error| {
                            log::warn!("[cli-credentials] could not create parent folder: {error}");
                            "Could not create the CLI credential folder".to_string()
                        })?;
                }
                #[cfg(not(unix))]
                {
                    std::fs::create_dir(&current).map_err(|error| {
                        log::warn!("[cli-credentials] could not create parent folder: {error}");
                        "Could not create the CLI credential folder".to_string()
                    })?;
                }
            }
            Err(error) => {
                log::warn!("[cli-credentials] could not inspect parent folder: {error}");
                return Err("Could not inspect the CLI credential folder".to_string());
            }
        }
    }
    Err("Invalid CLI credential path".to_string())
}

fn write_revocation_marker(
    provider: CliProvider,
    account_id: &str,
    base_dir: &Path,
) -> Result<(), std::io::Error> {
    let expected = revoked_token(provider, account_id);
    let path = base_dir.join(REVOKED_FILE);
    if std::fs::symlink_metadata(&path).is_ok() {
        if marker_matches(&path, &expected) {
            return Ok(());
        }
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "unexpected revocation marker",
        ));
    }
    write_new_owner_only(&path, expected.as_bytes())
}

/************************** active leases **************************/

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct LeaseKey {
    provider: CliProvider,
    account_id: String,
    base_dir: PathBuf,
}

struct ActiveLease {
    refs: usize,
    revoked: bool,
    lock: File,
    lock_path: PathBuf,
    marker_path: PathBuf,
}

fn leases() -> &'static Mutex<HashMap<LeaseKey, ActiveLease>> {
    static LEASES: OnceLock<Mutex<HashMap<LeaseKey, ActiveLease>>> = OnceLock::new();
    LEASES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// One concurrent user of an Account's materialized CLI credentials. Dropping
/// the last lease captures refreshed files back encrypted and removes the
/// temporary plaintext files.
pub(crate) struct CredentialLease {
    key: LeaseKey,
}

impl CredentialLease {
    #[allow(dead_code)]
    pub(crate) fn base_dir(&self) -> &Path {
        &self.key.base_dir
    }
}

impl Drop for CredentialLease {
    fn drop(&mut self) {
        release_lease(&self.key);
    }
}

fn normalize_base_dir(base_dir: &Path) -> Result<PathBuf, String> {
    if base_dir.as_os_str().is_empty() {
        return Err("A CLI Account folder is required".to_string());
    }
    match std::fs::symlink_metadata(base_dir) {
        Ok(meta) if !is_link_like(&meta) && meta.is_dir() => {}
        Ok(_) => return Err("The CLI Account folder is not a plain directory".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(base_dir).map_err(|error| {
                log::warn!("[cli-credentials] could not create Account folder: {error}");
                "Could not create the CLI Account folder".to_string()
            })?;
            let meta = std::fs::symlink_metadata(base_dir).map_err(|error| {
                log::warn!("[cli-credentials] could not inspect Account folder: {error}");
                "Could not inspect the CLI Account folder".to_string()
            })?;
            if is_link_like(&meta) || !meta.is_dir() {
                return Err("The CLI Account folder is not a plain directory".to_string());
            }
        }
        Err(error) => {
            log::warn!("[cli-credentials] could not inspect Account folder: {error}");
            return Err("Could not inspect the CLI Account folder".to_string());
        }
    }
    std::path::absolute(base_dir).map_err(|error| {
        log::warn!("[cli-credentials] could not resolve Account folder: {error}");
        "Could not resolve the CLI Account folder".to_string()
    })
}

fn valid_account_id(account_id: &str) -> bool {
    !account_id.is_empty()
        && account_id.len() <= 128
        && account_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

/// Materialize the Account's stored encrypted credential files into `base_dir`
/// and hold a lease until the returned guard drops. Concurrent leases of the
/// same Account share one materialization; only the last release cleans up.
pub(crate) fn acquire(
    provider: CliProvider,
    account_id: &str,
    base_dir: &Path,
) -> Result<CredentialLease, String> {
    if !valid_account_id(account_id) {
        return Err("Invalid CLI Account id".to_string());
    }
    let base_dir = normalize_base_dir(base_dir)?;
    let key = LeaseKey {
        provider,
        account_id: account_id.to_string(),
        base_dir: base_dir.clone(),
    };
    let mut active = leases().lock();
    if let Some(state) = active.get_mut(&key) {
        state.refs += 1;
        return Ok(CredentialLease { key });
    }
    let expected = owner_token(provider, account_id);
    let marker_path = base_dir.join(MARKER_FILE);
    let lock_path = base_dir.join(LOCK_FILE);
    // A previous crash's owned lease is cleaned before new use. An active or
    // unproven lease, or any old/unmarked credential file, fails closed.
    match clean_owned_stale_lease(provider, account_id, &base_dir) {
        CleanupOutcome::Active => {
            return Err("The CLI credential is already in use".to_string());
        }
        CleanupOutcome::Unproven => {
            return Err("Could not prepare the CLI credential folder".to_string());
        }
        CleanupOutcome::Clean | CleanupOutcome::Skipped => {}
    }
    for spec in provider.files() {
        let path = ensure_safe_parent(&base_dir, spec.relative_path)?;
        if std::fs::symlink_metadata(&path).is_ok() {
            // Never overwrite old/unowned credential data.
            return Err("Could not prepare the CLI credential folder".to_string());
        }
    }
    if let Err(error) = write_new_owner_only(&marker_path, expected.as_bytes()) {
        log::warn!("[cli-credentials] could not mark the Account folder: {error}");
        return Err("Could not prepare the CLI credential folder".to_string());
    }
    let mut lock = match create_owner_only_file(&lock_path) {
        Ok(lock) => lock,
        Err(error) => {
            let _ = std::fs::remove_file(&marker_path);
            log::warn!("[cli-credentials] could not create the Account lock: {error}");
            return Err("Could not prepare the CLI credential folder".to_string());
        }
    };
    if let Err(error) = lock.try_lock() {
        drop(lock);
        let _ = std::fs::remove_file(&lock_path);
        let _ = std::fs::remove_file(&marker_path);
        log::warn!("[cli-credentials] could not lock the Account: {error}");
        return Err("Could not prepare the CLI credential folder".to_string());
    }
    if let Err(error) = lock
        .write_all(expected.as_bytes())
        .and_then(|()| lock.sync_all())
    {
        drop(lock);
        let _ = std::fs::remove_file(&lock_path);
        let _ = std::fs::remove_file(&marker_path);
        log::warn!("[cli-credentials] could not record the Account owner: {error}");
        return Err("Could not prepare the CLI credential folder".to_string());
    }
    let mut created: Vec<PathBuf> = Vec::new();
    let materialize = (|| -> Result<(), String> {
        for spec in provider.files() {
            let Some(bytes) = load_file(provider, account_id, spec.store_key)? else {
                continue;
            };
            let path = ensure_safe_parent(&base_dir, spec.relative_path)?;
            if std::fs::symlink_metadata(&path).is_ok() {
                return Err("Could not prepare the CLI credential folder".to_string());
            }
            write_new_owner_only(&path, &bytes).map_err(|error| {
                log::warn!("[cli-credentials] could not materialize a credential file: {error}");
                "Could not materialize the CLI credential".to_string()
            })?;
            created.push(path);
        }
        Ok(())
    })();
    if let Err(message) = materialize {
        for path in created {
            let _ = remove_owned_path(&path);
        }
        release_and_remove_file(lock, &lock_path);
        let _ = std::fs::remove_file(&marker_path);
        return Err(message);
    }
    active.insert(
        key.clone(),
        ActiveLease {
            refs: 1,
            revoked: false,
            lock,
            lock_path,
            marker_path,
        },
    );
    Ok(CredentialLease { key })
}

/************************** cleanup, refresh, revocation **************************/

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CleanupOutcome {
    Clean,
    Skipped,
    Active,
    Unproven,
}

/// Remove materialized files only when an owned marker plus a free (or absent)
/// owned lock prove the lease is ours and stale. Active locks and unproven
/// files are left untouched.
fn clean_owned_stale_lease(
    provider: CliProvider,
    account_id: &str,
    base_dir: &Path,
) -> CleanupOutcome {
    if !is_plain_dir(base_dir) {
        return CleanupOutcome::Skipped;
    }
    let expected = owner_token(provider, account_id);
    let marker_path = base_dir.join(MARKER_FILE);
    let lock_path = base_dir.join(LOCK_FILE);
    if !marker_matches(&marker_path, &expected) {
        if std::fs::symlink_metadata(&marker_path).is_ok() {
            return CleanupOutcome::Unproven;
        }
        // Old/unmarked files are never deleted; if neither our metadata nor a
        // credential file exists, the Account is fresh.
        if std::fs::symlink_metadata(&lock_path).is_ok() {
            return CleanupOutcome::Unproven;
        }
        for spec in provider.files() {
            if std::fs::symlink_metadata(base_dir.join(spec.relative_path)).is_ok() {
                return CleanupOutcome::Unproven;
            }
        }
        return CleanupOutcome::Clean;
    }
    let lock = if std::fs::symlink_metadata(&lock_path).is_ok() {
        if !marker_matches(&lock_path, &expected) {
            return CleanupOutcome::Unproven;
        }
        let file = match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
        {
            Ok(file) => file,
            Err(_) => return CleanupOutcome::Active,
        };
        match file.try_lock() {
            Ok(()) => Some(file),
            Err(_) => return CleanupOutcome::Active,
        }
    } else {
        None
    };
    remove_materialized_files(provider, base_dir);
    let _ = remove_owned_path(&base_dir.join(REVOKED_FILE));
    let _ = std::fs::remove_file(&marker_path);
    match lock {
        Some(lock) => release_and_remove_file(lock, &lock_path),
        None => {
            let _ = std::fs::remove_file(&lock_path);
        }
    }
    CleanupOutcome::Clean
}

fn remove_materialized_files(provider: CliProvider, base_dir: &Path) {
    for spec in provider.files() {
        if let Err(error) = remove_owned_path(&base_dir.join(spec.relative_path)) {
            log::warn!(
                "[cli-credentials] could not remove a materialized credential path: {:?}",
                error.kind()
            );
        }
    }
}

fn revocation_present(_provider: CliProvider, _account_id: &str, base_dir: &Path) -> bool {
    match std::fs::symlink_metadata(base_dir.join(REVOKED_FILE)) {
        Ok(_) => true,
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

fn release_lease(key: &LeaseKey) {
    let mut active = leases().lock();
    let Some(state) = active.get_mut(key) else {
        return;
    };
    if state.refs > 1 {
        state.refs -= 1;
        return;
    }
    let state = active.remove(key).expect("lease was present");
    let revoked = state.revoked || revocation_present(key.provider, &key.account_id, &key.base_dir);
    if !revoked {
        for spec in key.provider.files() {
            let path = key.base_dir.join(spec.relative_path);
            match read_owned_regular(&path) {
                Ok(Some(bytes)) => {
                    if let Err(error) =
                        store_file(key.provider, &key.account_id, spec.store_key, &bytes)
                    {
                        log::warn!("[cli-credentials] refresh capture failed: {error}");
                    }
                }
                Ok(None) => {
                    if let Err(error) = delete_file(key.provider, &key.account_id, spec.store_key) {
                        log::warn!(
                            "[cli-credentials] could not clear a removed credential: {error}"
                        );
                    }
                }
                Err(error) => {
                    log::warn!(
                        "[cli-credentials] could not read a materialized credential for capture: {:?}",
                        error.kind()
                    );
                }
            }
        }
    }
    remove_materialized_files(key.provider, &key.base_dir);
    let _ = remove_owned_path(&key.base_dir.join(REVOKED_FILE));
    let _ = std::fs::remove_file(&state.marker_path);
    release_and_remove_file(state.lock, &state.lock_path);
}

/// Capture files an active CLI already wrote/refreshed into the encrypted
/// store without ending the lease (for example while a sign-in agent stays
/// open after authenticating). Revoked leases never capture.
pub(crate) fn refresh_active(
    provider: CliProvider,
    account_id: &str,
    base_dir: &Path,
) -> Result<(), String> {
    let base_dir = std::path::absolute(base_dir).unwrap_or_else(|_| base_dir.to_path_buf());
    let key = LeaseKey {
        provider,
        account_id: account_id.to_string(),
        base_dir,
    };
    let mut active = leases().lock();
    let Some(state) = active.get_mut(&key) else {
        return Ok(());
    };
    if state.revoked || revocation_present(provider, account_id, &key.base_dir) {
        state.revoked = true;
        return Ok(());
    }
    let mut error = None;
    for spec in provider.files() {
        let path = key.base_dir.join(spec.relative_path);
        match read_owned_regular(&path) {
            Ok(Some(bytes)) => match load_file(provider, account_id, spec.store_key) {
                Ok(Some(existing)) if existing == bytes => {}
                Ok(_) => {
                    if let Err(message) = store_file(provider, account_id, spec.store_key, &bytes) {
                        error = Some(message);
                    }
                }
                Err(message) => error = Some(message),
            },
            Ok(None) => {}
            Err(error_kind) => {
                log::warn!(
                    "[cli-credentials] could not capture an active credential: {:?}",
                    error_kind.kind()
                );
            }
        }
    }
    error.map_or(Ok(()), Err)
}

/// Delete all encrypted credentials for an Account and revoke any active
/// materialized use so a late CLI refresh can never write them back. Unowned
/// or old credential files are never touched. `base_dir` is the Account's
/// Trellis directory when one exists.
pub(crate) fn purge_credentials(
    provider: CliProvider,
    account_id: &str,
    base_dir: Option<&Path>,
) -> Result<(), String> {
    delete_provider_files(provider, account_id)?;
    let normalized = base_dir.and_then(|dir| std::path::absolute(dir).ok());
    let mut active = leases().lock();
    let matching: Vec<LeaseKey> = active
        .keys()
        .filter(|key| {
            key.provider == provider
                && key.account_id == account_id
                && normalized.as_ref().is_none_or(|dir| key.base_dir == *dir)
        })
        .cloned()
        .collect();
    for key in &matching {
        if let Some(state) = active.get_mut(key) {
            state.revoked = true;
        }
        if let Err(error) = write_revocation_marker(provider, account_id, &key.base_dir) {
            log::warn!(
                "[cli-credentials] could not persist credential revocation: {:?}",
                error.kind()
            );
            return Err("Could not revoke the CLI credential".to_string());
        }
        remove_materialized_files(provider, &key.base_dir);
    }
    drop(active);
    if let Some(dir) = base_dir {
        let dir = normalized.as_deref().unwrap_or(dir);
        if is_plain_dir(dir)
            && marker_matches(&dir.join(MARKER_FILE), &owner_token(provider, account_id))
        {
            let _ = write_revocation_marker(provider, account_id, dir);
            let _ = clean_owned_stale_lease(provider, account_id, dir);
        }
    }
    Ok(())
}

/// The Account id when `base_dir` is one of this provider's Trellis-owned
/// Account directories (`<state_dir>/<provider>-accounts/<id>`). Project-env
/// or host config directories return `None` and stay outside this layer.
pub(crate) fn account_id_from_dir(provider: CliProvider, base_dir: &Path) -> Option<String> {
    let parent = base_dir.parent()?.file_name()?.to_str()?;
    if parent != provider.accounts_dir_name() {
        return None;
    }
    let id = base_dir.file_name()?.to_str()?;
    (valid_account_id(id) && id != "..").then(|| id.to_string())
}

/// Clean a stale owned materialization for one Account before it is used.
/// Active leases and unowned/old files are left untouched.
pub(crate) fn cleanup_account_dir(provider: CliProvider, account_id: &str, base_dir: &Path) {
    let _ = clean_owned_stale_lease(provider, account_id, base_dir);
}

/// Startup cleanup for one provider under `state_dir`: inspect only that
/// provider's Account directories and clean only owned, stale materializations.
pub(crate) fn cleanup_provider_state_dir(state_dir: &Path, provider: CliProvider) {
    let root = state_dir.join(provider.accounts_dir_name());
    if !is_plain_dir(&root) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(account_id) = name.to_str() else {
            continue;
        };
        if !valid_account_id(account_id) {
            continue;
        }
        let path = entry.path();
        if !is_plain_dir(&path) {
            continue;
        }
        if clean_owned_stale_lease(provider, account_id, &path) == CleanupOutcome::Clean {
            log::debug!("[cli-credentials] cleaned stale materialized credential files");
        }
    }
}

/// Startup cleanup for every provider under one host state directory.
#[allow(dead_code)]
pub(crate) fn cleanup_state_dir(state_dir: &Path) {
    for provider in [
        CliProvider::Codex,
        CliProvider::Claude,
        CliProvider::Antigravity,
    ] {
        cleanup_provider_state_dir(state_dir, provider);
    }
}

/// Test-only: simulate the host process disappearing without running Drop.
/// The held OS lock is released (as the OS would on process death), leaving
/// stale files/marker/lock for the restart cleanup to verify.
#[cfg(test)]
pub(crate) fn simulate_host_crash_for_test(
    provider: CliProvider,
    account_id: &str,
    base_dir: &Path,
) {
    let Ok(base_dir) = std::path::absolute(base_dir) else {
        return;
    };
    let key = LeaseKey {
        provider,
        account_id: account_id.to_string(),
        base_dir,
    };
    let state = leases().lock().remove(&key);
    drop(state);
}

#[cfg(test)]
#[path = "cli_credential_lifecycle_tests.rs"]
mod tests;
