//! Opt-in self-update subsystem for the standalone `troupe-server` binary.
//!
//! The desktop app updates via the signed `@tauri-apps/plugin-updater` flow; the
//! standalone server has no Tauri runtime, so it ships its own bespoke updater
//! that reuses the **same** minisign keypair the desktop updater trusts.
//!
//! Flow (opt-in, default off — `server_main.rs` only wires it when
//! `TERMUL_SERVER_UPDATE_ENABLED=true` + `TERMUL_SERVER_UPDATE_CHANNEL` are set):
//!
//! 1. Fetch the per-channel manifest (see [`UpdateChannel::manifest_urls`]) from
//!    the primary `dl.marginworks.org` mirror, falling back to GitHub Releases.
//! 2. Compare the manifest `version` against `CARGO_PKG_VERSION` with full
//!    SemVer 2.0 precedence. Stable is `X.Y.0` and Nightly is `X.Y.N`.
//! 3. Download the binary for this build's arch (`linux-x86_64-server` or
//!    `linux-aarch64-server`, see `SERVER_PLATFORM_KEY`) + its minisign `.sig`.
//! 4. **Verify the signature before any filesystem mutation** — on failure the
//!    running binary is untouched (no brick).
//! 5. Atomic swap: write `<bin>.new` → `fsync` → rename current → `<bin>.old`
//!    → rename `.new` → current (executable on Unix). The `.old` file is kept
//!    so a failed new-binary start can be rolled back with one `mv`.
//! 6. Restart: self-reexec into the new binary (`CommandExt::exec`), which
//!    preserves the PID (works standalone AND under systemd `Restart=`).
//!
//! The verify-before-swap ordering is the invariant that lets a bad signature
//! leave the old binary running — see `apply_verified_update` + its tests.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use futures::StreamExt;
use minisign_verify::PublicKey;
use serde::Deserialize;

// The version compare, minisign verify, origin check and atomic swap live in the shared
// `troupe-update` crate, which the Rune desktop updater uses too.
pub use troupe_update::{
    atomic_swap, compare_versions, is_newer, normalize_version, resolve_public_key,
    restore_previous, validate_binary_url, verify_signature,
};

/// GitHub release channel the server tracks. Mirrors the desktop renderer's
/// `UpdateChannel` so both targets share one channel model + manifest scheme.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    #[serde(alias = "insider")]
    Stable,
    Nightly,
}

impl UpdateChannel {
    /// Parse the `TERMUL_SERVER_UPDATE_CHANNEL` env value. `None` for anything
    /// unrecognized — the caller treats an absent/invalid channel as "no checks".
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "stable" | "insider" => Some(Self::Stable),
            "nightly" => Some(Self::Nightly),
            _ => None,
        }
    }

    /// Ordered per-channel manifest URLs. Matches the desktop facade's
    /// `CHANNEL_MANIFEST_URLS` / fallback pair so both targets consult the same
    /// assets in the same order.
    ///
    /// Stable prefers the Cloudflare R2 mirror (`dl.marginworks.org`) for fast
    /// downloads in mainland China and falls back to GitHub Releases on network
    /// failure or non-2xx responses.
    pub fn manifest_urls(self) -> &'static [&'static str] {
        match self {
            Self::Stable => &[
                "https://dl.marginworks.org/trellis/latest-stable.json",
                "https://github.com/Kelia373/TrellisStudio/releases/latest/download/latest-stable.json",
            ],
            // latest-nightly.json is kept for builds released before the
            // X.Y.N nightly scheme; it advertises the same build under a
            // `-nightly.<date>.<run>.<sha>` version those builds accept.
            Self::Nightly => &[
                "https://github.com/Kelia373/TrellisStudio/releases/download/nightly/nightly.json",
            ],
        }
    }

    /// Primary manifest URL for this channel (the first entry of
    /// [`Self::manifest_urls`]).
    pub fn manifest_url(self) -> &'static str {
        self.manifest_urls()[0]
    }
}

/// The manifest platform key the server downloads, picked by the arch this
/// binary was built for so each arch self-updates to its own binary. The
/// `linux-*-server` keys are additive to the desktop keys (`windows-x86_64`,
/// `darwin-*`, …) so one manifest covers every target.
#[cfg(target_arch = "aarch64")]
pub const SERVER_PLATFORM_KEY: &str = "linux-aarch64-server";

/// See the aarch64 variant above; every non-aarch64 build keeps the original
/// x86_64 key so deployed updaters are unaffected.
#[cfg(not(target_arch = "aarch64"))]
pub const SERVER_PLATFORM_KEY: &str = "linux-x86_64-server";

/// Per-channel updater manifest (Tauri updater format).
#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    /// Optional per-language release notes; absent in older manifests.
    #[serde(rename = "notes_i18n", default)]
    pub notes_i18n: Option<std::collections::HashMap<String, String>>,
    #[serde(rename = "pub_date", default)]
    pub pub_date: Option<String>,
    #[serde(default)]
    pub platforms: std::collections::HashMap<String, PlatformRecord>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlatformRecord {
    pub url: String,
    pub signature: String,
}

/// True only when the operator explicitly opts in via
/// `TROUPE_SERVER_UPDATE_ENABLED=true` (case-insensitive; the `TERMUL_` name
/// still works). Absent → off.
pub fn is_update_enabled() -> bool {
    crate::brand_env::value("SERVER_UPDATE_ENABLED")
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

/// The compile-time-embedded minisign public key, reused from the desktop
/// updater's `TAURI_SIGNING_PUBLIC_KEY` secret (the same base64-wrapped
/// `minisign.pub` text that lives in `tauri.conf.json`'s `pubkey` field).
/// `None` when the secret was absent at build time — self-update is then
/// disabled because signatures cannot be verified (safe default).
pub fn embedded_public_key_outer() -> Option<&'static str> {
    option_env!("TAURI_SIGNING_PUBLIC_KEY")
}

/// Lazily-resolved embedded public key. Repeated periodic checks reuse the
/// single parse; a parse failure is sticky (the key won't change at runtime).
pub fn embedded_public_key() -> Result<&'static PublicKey> {
    static KEY: OnceLock<Result<PublicKey>> = OnceLock::new();
    KEY.get_or_init(|| {
        let outer = embedded_public_key_outer().ok_or_else(|| {
            anyhow!(
                "TAURI_SIGNING_PUBLIC_KEY is not baked into this build; \
                     server self-update is disabled (cannot verify signatures)"
            )
        })?;
        resolve_public_key(outer)
    })
    .as_ref()
    .map_err(|e| anyhow!("{e}"))
}

/// The running crate version (`CARGO_PKG_VERSION`), stamped to the channel
/// version at build time (nightly stamps its `X.Y.N` version).
pub fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Select the server's platform record from a channel manifest.
pub fn select_platform_record<'a>(
    manifest: &'a Manifest,
    platform_key: &str,
) -> Option<&'a PlatformRecord> {
    manifest.platforms.get(platform_key)
}

// ---------------------------------------------------------------------------
// Network I/O seams (not unit-tested — exercised by the manual checks).
// ---------------------------------------------------------------------------

/// Cap on a downloaded server binary so a manifest endpoint that lies about
/// Content-Length (or omits it) can't exhaust memory. 200 MiB is generous for
/// the standalone `troupe-server` binary (a stripped release build is tens of
/// MiB) while bounding the exposure.
const MAX_BINARY_BYTES: usize = 200 * 1024 * 1024;

/// Shared reqwest client (constructed once): sets a `User-Agent` so GitHub's
/// anonymous request gate doesn't 403, and a total request timeout so a hung
/// manifest/binary endpoint can't stall the periodic loop indefinitely.
fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent("troupe-server-updater")
            .timeout(Duration::from_secs(120))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// Fetch + parse the per-channel manifest, trying each configured source in
/// order (primary mirror, then GitHub Releases fallback) until one succeeds.
pub async fn fetch_manifest(channel: UpdateChannel) -> Result<Manifest> {
    let urls = channel.manifest_urls();
    let mut last_error = None;
    for (index, url) in urls.iter().enumerate() {
        match fetch_manifest_from(url).await {
            Ok(manifest) => {
                if index > 0 {
                    log::info!(
                        "[server-update] channel={:?} manifest fetched from fallback url={}",
                        channel,
                        url
                    );
                }
                return Ok(manifest);
            }
            Err(error) => {
                if index + 1 < urls.len() {
                    log::warn!(
                        "[server-update] channel={:?} manifest source failed url={}: {:#}; trying fallback",
                        channel,
                        url,
                        error
                    );
                }
                last_error = Some(error);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow!("no manifest source configured for channel {channel:?}")))
}

/// Shared source-ordered update loop. For each manifest source in order: fetch
/// and parse it (a non-JSON/unreadable primary falls through to the next
/// source), check the platform record and version, then download its binary.
/// A download failure from one source also falls through to the next source
/// (GitHub Releases), whose own manifest record supplies the URL and signature.
/// Signature verification is always performed via `apply` before returning.
async fn update_from_manifest_sources<Fetch, FetchFut, Download, DownloadFut, Apply>(
    urls: &[&'static str],
    channel: UpdateChannel,
    current_version: &str,
    platform_key: &str,
    mut fetch: Fetch,
    mut download: Download,
    mut apply: Apply,
) -> Result<UpdateOutcome>
where
    Fetch: FnMut(&'static str) -> FetchFut,
    FetchFut: std::future::Future<Output = Result<Manifest>>,
    Download: FnMut(String) -> DownloadFut,
    DownloadFut: std::future::Future<Output = Result<Vec<u8>>>,
    Apply: FnMut(&[u8], &str) -> Result<PathBuf>,
{
    let mut last_error = None;
    for (index, url) in urls.iter().enumerate() {
        let manifest = match fetch(url).await {
            Ok(manifest) => manifest,
            Err(error) => {
                if index + 1 < urls.len() {
                    log::warn!(
                        "[server-update] channel={:?} manifest source failed url={}: {:#}; trying fallback",
                        channel,
                        url,
                        error
                    );
                }
                last_error = Some(error);
                continue;
            }
        };
        let Some(record) = select_platform_record(&manifest, platform_key) else {
            // Manifest has no server entry for this platform key — nothing to do.
            return Ok(UpdateOutcome::NoUpdate);
        };
        if !is_newer(&manifest.version, current_version) {
            return Ok(UpdateOutcome::NoUpdate);
        }
        let new_bytes = match download(record.url.clone()).await {
            Ok(bytes) => bytes,
            Err(error) => {
                if index + 1 < urls.len() {
                    log::warn!(
                        "[server-update] binary download from manifest source url={} failed: {:#}; trying fallback manifest",
                        url,
                        error
                    );
                }
                last_error = Some(error);
                continue;
            }
        };
        // verify-before-swap guarantees a bad signature never bricks the server.
        // A bad signature is a hard failure, never a reason to try another source.
        let old_path = apply(&new_bytes, &record.signature)?;
        return Ok(UpdateOutcome::Updated {
            new_version: manifest.version,
            old_path,
        });
    }
    Err(last_error
        .unwrap_or_else(|| anyhow!("no manifest source configured for channel {channel:?}")))
}

async fn fetch_manifest_from(url: &str) -> Result<Manifest> {
    let response = http_client()
        .get(url)
        .send()
        .await
        .with_context(|| format!("failed to fetch channel manifest from {url}"))?;
    if !response.status().is_success() {
        bail!("channel manifest {url} returned HTTP {}", response.status());
    }
    let manifest: Manifest = response
        .json()
        .await
        .with_context(|| format!("failed to decode channel manifest from {url}"))?;
    Ok(manifest)
}

/// Download the signed server binary bytes for a platform record. Rejects URLs
/// outside the project's allowed origins, and caps the body at [`MAX_BINARY_BYTES`]
/// (checked against Content-Length up front AND enforced mid-stream so a server
/// that lies about the length can't exhaust memory).
pub async fn download_binary(url: &str) -> Result<Vec<u8>> {
    validate_binary_url(url)?;
    let response = http_client()
        .get(url)
        .send()
        .await
        .with_context(|| format!("failed to download server binary from {url}"))?;
    if !response.status().is_success() {
        bail!("server binary {url} returned HTTP {}", response.status());
    }
    if let Some(len) = response.content_length() {
        if len > MAX_BINARY_BYTES as u64 {
            bail!(
                "server binary {url} content-length {len} exceeds the {MAX_BINARY_BYTES}-byte cap"
            );
        }
    }
    // Stream + cap so a server that omits/under-reports Content-Length still
    // can't push an unbounded body.
    let mut buf = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk =
            chunk.with_context(|| format!("failed to read server binary body from {url}"))?;
        if buf.len() + chunk.len() > MAX_BINARY_BYTES {
            bail!("server binary {url} exceeded the {MAX_BINARY_BYTES}-byte cap mid-stream");
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

// ---------------------------------------------------------------------------
// Orchestrator: verify-before-swap (the no-brick-on-bad-sig invariant).
// ---------------------------------------------------------------------------

/// Apply a downloaded update: **verify the signature first**, then atomically
/// swap. Returns the `.old` path on success. On signature failure this returns
/// `Err` without touching the running binary — see the
/// `apply_verified_update_*` tests.
pub fn apply_verified_update(
    binary_path: &Path,
    new_bytes: &[u8],
    signature_text: &str,
    public_key: &PublicKey,
) -> Result<PathBuf> {
    // Verify BEFORE any filesystem mutation — a bad signature leaves the old
    // binary running (no `.new`/`.old` artifacts created).
    verify_signature(new_bytes, signature_text, public_key)?;
    atomic_swap(binary_path, new_bytes)
}

/// Outcome of a periodic / one-shot update check.
#[derive(Debug)]
pub enum UpdateOutcome {
    /// Manifest fetched but no newer server binary is available.
    NoUpdate,
    /// Verified, swapped, and ready to restart into this new version. Carries
    /// the `.old` path so the caller can roll back if the reexec fails.
    Updated {
        new_version: String,
        old_path: PathBuf,
    },
}

/// Options for a full check-and-apply cycle.
pub struct UpdateOptions {
    pub channel: UpdateChannel,
    pub current_version: String,
    pub binary_path: PathBuf,
    pub platform_key: &'static str,
    // `&'static` — the key is resolved once from a `OnceLock` and lives for the
    // process lifetime, so a spawned periodic task can hold the ref directly
    // without cloning.
    pub public_key: &'static PublicKey,
}

/// Full cycle: fetch manifest → decide → download → verify → atomic swap.
/// Does **not** restart — the caller logs + reexecs on `Updated` so the
/// orchestrator stays unit-testable (no process replacement in the hot path).
pub async fn check_and_apply_update(opts: &UpdateOptions) -> Result<UpdateOutcome> {
    update_from_manifest_sources(
        opts.channel.manifest_urls(),
        opts.channel,
        &opts.current_version,
        opts.platform_key,
        fetch_manifest_from,
        |url| async move { download_binary(&url).await },
        |bytes, signature| {
            apply_verified_update(
                &opts.binary_path,
                bytes,
                signature,
                opts.public_key,
            )
        },
    )
    .await
}

/// Restart into the (just-swapped) new binary via self-reexec. `exec` replaces
/// the process image in place, preserving the PID — so this works standalone
/// AND under a systemd unit with `Restart=` (the supervisor sees continuity,
/// not a crash-restart). The `--check-update` one-shot flag is stripped so the
/// reexec'd binary starts the server normally instead of re-looping the check.
///
/// `binary_path` is the canonical install path (NOT `current_exe()`): on Linux
/// `/proc/self/exe` follows the inode, so after `atomic_swap` renames the
/// running binary to `<bin>.old`, `current_exe()` would resolve to `<bin>.old`
/// and re-exec the OLD binary. Exec the install path directly — it now points
/// at the freshly-promoted new binary.
///
/// Only meaningful on Unix (the server targets are linux x64 and arm64); returns an error
/// on other platforms without touching the process.
pub fn restart_binary(binary_path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Drop `--check-update` so the new binary runs the server / periodic
        // loop rather than re-entering the one-shot check (which would loop).
        let args: Vec<String> = std::env::args()
            .skip(1)
            .filter(|arg| arg != "--check-update")
            .collect();
        let error = std::process::Command::new(binary_path).args(&args).exec();
        // `exec` only returns on failure.
        Err(anyhow!(
            "re-exec of {} failed: {error}",
            binary_path.display()
        ))
    }

    #[cfg(not(unix))]
    {
        // The server targets are linux x64/arm64; reexec is unsupported elsewhere so the
        // build still compiles on Windows/macOS dev hosts + under `cargo test`.
        let _ = binary_path;
        Err(anyhow!("self-reexec is not supported on this platform"))
    }
}

#[cfg(test)]
mod tests;
