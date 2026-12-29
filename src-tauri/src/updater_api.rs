//! Desktop-side channel manifest fetch for the nightly updater path.
//!
//! The renderer's `fetchChannelManifest` previously did a `fetch()` to
//! `https://github.com/.../releases/download/...`, which is blocked by CSP
//! (`connect-src` allows only `https://api.github.com`) AND CORS (GitHub
//! release-download assets return no `Access-Control-Allow-Origin`). This
//! module performs the same fetch server-side via reqwest — where CSP/CORS do
//! not apply — and returns the parsed manifest JSON as `IpcResult<Value>`.
//!
//! URL source of truth: [`server_update::UpdateChannel::manifest_url`] —
//! reused (not duplicated) so the desktop command, the standalone server, and
//! the renderer error messages never drift.

use std::collections::BTreeMap;
#[cfg(any(windows, test))]
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use crate::commands::IpcResult;
use crate::server_update::UpdateChannel;

/// Desktop-specific User-Agent so GitHub's anonymous request gate doesn't 403.
/// Distinct from `server_update.rs`'s `termul-server-updater` so access logs
/// can attribute requests to the desktop manager vs. the standalone server.
const USER_AGENT: &str = "termul-manager-updater";

/// Total request timeout — caps a hung manifest endpoint so the periodic
/// check cannot stall indefinitely. Mirrors `server_update.rs`'s 120s cap.
const REQUEST_TIMEOUT_SECS: u64 = 120;

/// Shared reqwest client (constructed once): sets a `User-Agent` so GitHub's
/// anonymous request gate doesn't 403, and a total request timeout so a hung
/// manifest endpoint can't stall the check indefinitely. Mirrors the
/// `embedded_public_key()` `OnceLock<Result<T>>` pattern in `server_update.rs`.
///
/// Returns `Result` so a `ClientBuilder::build()` failure (TLS init, resolver
/// config) propagates as an `Err` that `fetch_channel_manifest` maps to
/// `NETWORK_ERROR` — NOT a panic. (`reqwest::Client::new()` internally
/// `expect`s the build result, so the previous `unwrap_or_else` fallback could
/// unwind the periodic check on a TLS-init failure instead of surfacing an
/// error.)
fn http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent(USER_AGENT)
                .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
                .build()
                .map_err(|e| format!("network error: failed to build updater HTTP client: {e}"))
        })
        .as_ref()
        .map_err(|e| e.to_string())
}

async fn fetch_manifest_url(url: &'static str) -> Result<serde_json::Value, String> {
    let response = http_client()?
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("network error fetching channel manifest from {url}: {e}"))?;

    let status = response.status();
    if !status.is_success() {
        log::warn!(
            "[updater] channel manifest fetch failed url={} status={}",
            url,
            status
        );
        return Err(format!("channel manifest {url} returned HTTP {status}"));
    }

    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("failed to decode channel manifest from {url}: {e}"))?;

    Ok(body)
}

/// Try each manifest source in order until one returns a JSON object. Network
/// failures, non-2xx responses, decode errors, and non-object bodies all fall
/// through to the next source (stable: R2 mirror → GitHub Releases fallback).
async fn fetch_first_manifest_object<F, Fut>(
    channel: &str,
    urls: &'static [&'static str],
    mut fetch: F,
) -> Result<serde_json::Value, String>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<serde_json::Value, String>>,
{
    let mut last_error = None;
    for (index, url) in urls.iter().enumerate() {
        match fetch(url).await {
            Ok(body) if body.is_object() => {
                if index > 0 {
                    log::info!(
                        "[updater] channel manifest fetched from fallback channel={} url={}",
                        channel,
                        url
                    );
                }
                return Ok(body);
            }
            Ok(_) => {
                log::warn!(
                    "[updater] channel manifest is not a JSON object channel={} url={}",
                    channel,
                    url
                );
                last_error = Some(format!("channel manifest {url} is not a JSON object"));
            }
            Err(error) => {
                if index + 1 < urls.len() {
                    log::warn!(
                        "[updater] channel manifest source failed channel={} url={} error={}; trying fallback",
                        channel,
                        url,
                        error
                    );
                }
                last_error = Some(error);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| format!("unknown update channel: {channel}")))
}

/// Fetch + parse the per-channel manifest.
///
/// Validates `channel` via [`UpdateChannel::parse`] (the single source of
/// truth for the accepted values + URLs), then tries each manifest source in
/// order with a `User-Agent` + 120s timeout. Stable prefers the R2 mirror at
/// `dl.marginworks.org` and falls back to GitHub Releases on network failure or
/// non-2xx. Returns the parsed manifest JSON, or an `Err(String)` describing
/// the final failure (unknown channel, network error, non-2xx, or non-object
/// body).
///
/// No live network is exercised for an unknown channel — the parse fails first.
pub async fn fetch_channel_manifest(channel: &str) -> Result<serde_json::Value, String> {
    let parsed = UpdateChannel::parse(channel)
        .ok_or_else(|| format!("unknown update channel: {channel}"))?;
    let urls = parsed.manifest_urls();
    log::info!(
        "[updater] fetching channel manifest channel={} urls={:?}",
        channel,
        urls
    );

    fetch_first_manifest_object(channel, urls, fetch_manifest_url).await
}

/// Desktop command: fetch the per-channel update manifest server-side (where
/// CSP/CORS do not apply) and return it as `IpcResult<Value>`. The renderer
/// facade `fetchChannelManifest` invokes this instead of a raw `fetch()` to
/// `github.com`.
///
/// Error codes:
/// - `INVALID_UPDATE_CHANNEL` — `channel` is not `stable`/`nightly`
///   (no network call made).
/// - `NETWORK_ERROR` — reqwest failed to send or receive (DNS, TLS, timeout,
///   connection reset).
/// - `UPDATE_CHECK_FAILED` — the manifest endpoint returned a non-2xx status
///   (e.g. 404 before the channel's first release).
/// - `INVALID_UPDATE_INFO` — the response body is not a JSON object.
#[tauri::command]
pub async fn updater_fetch_channel_manifest(
    channel: String,
) -> Result<IpcResult<serde_json::Value>, String> {
    match fetch_channel_manifest(&channel).await {
        Ok(value) => Ok(IpcResult::success(value)),
        Err(message) => {
            let code = if message.starts_with("unknown update channel") {
                "INVALID_UPDATE_CHANNEL"
            } else if message.contains("network error") {
                "NETWORK_ERROR"
            } else if message.contains("returned HTTP") {
                "UPDATE_CHECK_FAILED"
            } else {
                "INVALID_UPDATE_INFO"
            };
            Ok(IpcResult::error(message, code))
        }
    }
}

/// Manifest URL for channels that update in-app through the signed updater
/// flow. Only Nightly: Stable keeps the build-time `plugins.updater.endpoints`
/// (JS `check()`). The renderer's `checkForUpdates` routes only Nightly here.
pub fn signed_channel_endpoint(channel: UpdateChannel) -> Option<&'static str> {
    match channel {
        UpdateChannel::Nightly => Some(channel.manifest_url()),
        UpdateChannel::Stable => None,
    }
}

/// Validate a renderer-supplied channel for the signed check. No network.
pub fn resolve_signed_channel(channel: &str) -> Result<UpdateChannel, String> {
    let parsed = UpdateChannel::parse(channel)
        .ok_or_else(|| format!("unknown update channel: {channel}"))?;
    if signed_channel_endpoint(parsed).is_none() {
        return Err(format!(
            "update channel {channel} does not support in-app updates through updater_check_channel"
        ));
    }
    Ok(parsed)
}

/// Version gate for the signed channel check.
///
/// Nightly builds are plain `X.Y.N`, where `X.Y.0` is the stable release they
/// follow and N counts the dev commits since it, so SemVer order is build
/// order. A stable install switching to Nightly is offered the next nightly
/// of its own minor, and a nightly install is offered the next stable minor
/// once it ships.
pub fn accepts_channel_update(
    channel: UpdateChannel,
    current: &semver::Version,
    remote: &semver::Version,
) -> bool {
    match channel {
        UpdateChannel::Nightly => remote > current,
        UpdateChannel::Stable => false,
    }
}

/// Extract the optional localized release notes (`notes_i18n`) map from a
/// manifest or the plugin's raw JSON. Old manifests without the field return
/// `None` so callers can fall back to the standard `notes`/`body` text.
pub fn parse_notes_i18n(value: &serde_json::Value) -> Option<BTreeMap<String, String>> {
    let object = value.get("notes_i18n")?.as_object()?;
    let mut notes = BTreeMap::new();
    for (locale, text) in object {
        let Some(text) = text.as_str() else {
            continue;
        };
        let trimmed = text.trim();
        if locale.trim().is_empty() || trimmed.is_empty() {
            continue;
        }
        notes.insert(locale.clone(), trimmed.to_owned());
    }
    (!notes.is_empty()).then_some(notes)
}

/// Mirrors the updater plugin's `check` command response so the renderer can
/// wrap it in the plugin's JS `Update` class (`new Update(metadata)`).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedUpdateMetadata {
    rid: tauri::ResourceId,
    current_version: String,
    version: String,
    date: Option<String>,
    body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    notes_i18n: Option<BTreeMap<String, String>>,
    raw_json: serde_json::Value,
}

/// Desktop command: signed in-app update check for a non-stable channel.
///
/// Runs the updater plugin against the channel manifest from
/// [`signed_channel_endpoint`], inheriting the configured pubkey, so the
/// download is signature-verified exactly like Stable. Returns `None` when no
/// acceptable newer build exists. Errors (unsupported channel, unreachable or
/// invalid manifest, no entry for this platform) make the renderer fall back
/// to the manual release-page flow.
#[tauri::command]
pub async fn updater_check_channel<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    channel: String,
) -> Result<Option<SignedUpdateMetadata>, String> {
    let result = check_signed_channel(&webview, &channel).await;
    if let Err(message) = &result {
        log::warn!(
            "[updater] signed channel check failed channel={channel}, renderer falls back to manual download: {message}"
        );
    }
    result
}

async fn check_signed_channel<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    channel: &str,
) -> Result<Option<SignedUpdateMetadata>, String> {
    use tauri::Manager;
    use tauri_plugin_updater::UpdaterExt;

    let parsed = resolve_signed_channel(channel)?;
    let url = signed_channel_endpoint(parsed)
        .ok_or_else(|| format!("no signed endpoint for update channel {channel}"))?;
    let endpoint = url::Url::parse(url).map_err(|e| format!("invalid manifest url {url}: {e}"))?;
    log::info!("[updater] signed channel check channel={channel} url={url}");

    let update = webview
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| format!("failed to configure updater endpoint {url}: {e}"))?
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .version_comparator(move |current, remote| {
            accepts_channel_update(parsed, &current, &remote.version)
        })
        .build()
        .map_err(|e| format!("failed to build updater for {url}: {e}"))?
        .check()
        .await
        .map_err(|e| format!("signed update check failed for {url}: {e}"))?;

    let Some(update) = update else {
        log::info!("[updater] signed channel check channel={channel}: up to date");
        return Ok(None);
    };
    log::info!(
        "[updater] signed channel check channel={channel}: {} -> {}",
        update.current_version,
        update.version
    );
    let date = update
        .raw_json
        .get("pub_date")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let notes_i18n = parse_notes_i18n(&update.raw_json);
    Ok(Some(SignedUpdateMetadata {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        date,
        body: update.body.clone(),
        notes_i18n,
        raw_json: update.raw_json.clone(),
        rid: webview.resources_table().add(update),
    }))
}

// ---------------------------------------------------------------------------
// Windows portable (green) build detection.
// ---------------------------------------------------------------------------

/// Marker written inside the portable archive's `Trellis/` folder. Its
/// presence next to the executable identifies a portable build directly.
#[cfg(any(windows, test))]
pub const PORTABLE_MARKER_FILE_NAME: &str = ".trellis-portable";

/// Normalize an uninstall registry `InstallLocation` (already a directory).
/// A dotted directory name is kept intact rather than being mistaken for an
/// executable filename and truncated to its parent.
#[cfg(any(windows, test))]
pub fn install_dir_from_install_location(raw: &str) -> Option<PathBuf> {
    let mut text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if let Some(rest) = text.strip_prefix('"') {
        let end = rest.find('"').unwrap_or(rest.len());
        text = &rest[..end];
    }
    let text = text.trim().trim_end_matches(['\\', '/']);
    if text.is_empty() {
        return None;
    }
    Some(PathBuf::from(text))
}

/// Normalize a `DisplayIcon` or `UninstallString` registry value into the
/// directory that contains its executable. Quoted paths and trailing icon
/// indices/command arguments such as `"C:\App\app.exe",0` or
/// `"C:\App\uninstall.exe" /S` are handled.
#[cfg(any(windows, test))]
pub fn install_dir_from_uninstall_value(raw: &str) -> Option<PathBuf> {
    let mut text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if let Some(rest) = text.strip_prefix('"') {
        let end = rest.find('"').unwrap_or(rest.len());
        text = &rest[..end];
    } else {
        if let Some((head, tail)) = text.rsplit_once(',') {
            let tail = tail.trim();
            let digits = tail
                .strip_prefix('-')
                .unwrap_or(tail)
                .chars()
                .all(|c| c.is_ascii_digit())
                && !tail
                    .strip_prefix('-')
                    .unwrap_or(tail)
                    .is_empty();
            if !tail.is_empty() && digits {
                text = head.trim();
            }
        }
        text = strip_unquoted_command_arguments(text);
    }
    let text = text.trim().trim_end_matches(['\\', '/']);
    if text.is_empty() {
        return None;
    }
    let file_name = text.rsplit(['\\', '/']).next().unwrap_or(text);
    let looks_like_file = file_name.contains('.') || Path::new(text).is_file();
    let dir_text = if looks_like_file {
        let idx = text.rfind(['\\', '/'])?;
        &text[..idx]
    } else {
        text
    };
    if dir_text.is_empty() {
        return None;
    }
    Some(PathBuf::from(dir_text))
}

#[cfg(any(windows, test))]
fn strip_unquoted_command_arguments(text: &str) -> &str {
    let lower = text.to_ascii_lowercase();
    let bytes = text.as_bytes();
    for extension in [".exe", ".com"] {
        if let Some(position) = lower.rfind(extension) {
            let end = position + extension.len();
            if end == text.len()
                || bytes
                    .get(end)
                    .is_some_and(|byte| byte.is_ascii_whitespace() || matches!(byte, b'"' | b','))
            {
                return &text[..end];
            }
        }
    }
    text
}

/// Whether an uninstall registry entry belongs to Trellis. Any other
/// application's uninstaller (even one named `uninstall.exe`) must never mark
/// this executable as an installed build.
#[cfg(any(windows, test))]
pub fn is_trellis_uninstall_identity(uninstall_key: &str, display_name: Option<&str>) -> bool {
    let matches = |value: &str| {
        let lower = value.to_ascii_lowercase();
        lower.contains("trellis") || lower.contains("com.trellis-studio.app")
    };
    matches(uninstall_key) || display_name.is_some_and(matches)
}

#[cfg(any(windows, test))]
fn normalized_dir_key(path: &Path) -> String {
    let resolved = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy().replace('/', "\\");
    text.trim_end_matches('\\').to_lowercase()
}

/// Pure detection rule: a release build is portable when its executable
/// directory has no co-located NSIS `uninstall.exe` and does not match any
/// registered uninstall entry's install directory.
#[cfg(any(windows, test))]
pub fn detect_portable_install(
    exe_dir: &Path,
    uninstaller_present: bool,
    registered_install_dirs: &[PathBuf],
) -> bool {
    if uninstaller_present {
        return false;
    }
    let own = normalized_dir_key(exe_dir);
    !registered_install_dirs
        .iter()
        .any(|dir| normalized_dir_key(dir) == own)
}

#[cfg(target_os = "windows")]
fn registered_install_dirs() -> Vec<PathBuf> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;

    const UNINSTALL_ROOT: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    let mut dirs = Vec::new();
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let Ok(root) = RegKey::predef(hive).open_subkey_with_flags(UNINSTALL_ROOT, KEY_READ)
        else {
            continue;
        };
        for name in root.enum_keys().flatten() {
            let Ok(key) = root.open_subkey_with_flags(&name, KEY_READ) else {
                continue;
            };
            let display_name = key.get_value::<String, _>("DisplayName").ok();
            if !is_trellis_uninstall_identity(&name, display_name.as_deref()) {
                continue;
            }
            if let Ok(raw) = key.get_value::<String, _>("InstallLocation") {
                if let Some(dir) = install_dir_from_install_location(&raw) {
                    dirs.push(dir);
                }
            }
            for value_name in ["DisplayIcon", "UninstallString"] {
                if let Ok(raw) = key.get_value::<String, _>(value_name) {
                    if let Some(dir) = install_dir_from_uninstall_value(&raw) {
                        dirs.push(dir);
                    }
                }
            }
        }
    }
    dirs
}

/// Read-only detection of a Windows portable `.zip` build. Debug/test builds
/// and non-Windows platforms always return `false`; release Windows builds
/// first honor the portable marker, then check for a co-located uninstaller
/// and Trellis's own uninstall registry entries.
pub fn is_portable_install() -> bool {
    if crate::identity::is_dev_build() {
        return false;
    }

    #[cfg(target_os = "windows")]
    {
        let Ok(exe) = std::env::current_exe() else {
            return false;
        };
        let Some(dir) = exe.parent() else {
            return false;
        };
        if dir.join(PORTABLE_MARKER_FILE_NAME).is_file() {
            return true;
        }
        let uninstaller_present = dir.join("uninstall.exe").is_file();
        let registered = registered_install_dirs();
        detect_portable_install(dir, uninstaller_present, &registered)
    }

    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// Desktop command: report whether this process runs from a Windows portable
/// zip so the renderer can switch to safe manual update mode.
#[tauri::command]
pub fn updater_is_portable_install() -> IpcResult<bool> {
    IpcResult::success(is_portable_install())
}

// ---------------------------------------------------------------------------
// Portable update download URL (R2 mirror first, GitHub Releases fallback).
// ---------------------------------------------------------------------------

const PORTABLE_DOWNLOAD_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableDownloadUrls {
    pub primary: String,
    pub fallback: String,
}

fn normalized_portable_version(version: &str) -> Option<String> {
    let trimmed = version.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty()
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Build the R2 primary and GitHub Releases fallback URLs for the portable
/// Windows zip of `version`.
pub fn portable_download_urls(version: &str) -> Option<PortableDownloadUrls> {
    let version = normalized_portable_version(version)?;
    Some(PortableDownloadUrls {
        primary: format!(
            "https://dl.marginworks.org/trellis/releases/{version}/Trellis_{version}_x64-portable.zip"
        ),
        fallback: format!(
            "https://github.com/Kelia373/TrellisStudio/releases/download/v{version}/Trellis_{version}_x64-portable.zip"
        ),
    })
}

pub fn select_portable_download_url(urls: &PortableDownloadUrls, primary_available: bool) -> String {
    if primary_available {
        urls.primary.clone()
    } else {
        urls.fallback.clone()
    }
}

/// Desktop command: probe the R2 portable zip with a short HEAD request and
/// return the R2 URL when available, otherwise the GitHub Releases fallback.
#[tauri::command]
pub async fn updater_resolve_portable_download_url(version: String) -> IpcResult<String> {
    let Some(urls) = portable_download_urls(&version) else {
        return IpcResult::error(
            format!("invalid update version: {version}"),
            "INVALID_UPDATE_INFO",
        );
    };
    let primary_available = match http_client() {
        Ok(client) => client
            .head(&urls.primary)
            .timeout(PORTABLE_DOWNLOAD_PROBE_TIMEOUT)
            .send()
            .await
            .map(|response| response.status().is_success())
            .unwrap_or(false),
        Err(_) => false,
    };
    IpcResult::success(select_portable_download_url(&urls, primary_available))
}

#[cfg(test)]
mod tests;
