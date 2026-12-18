//! The project origins a downloaded binary or archive may come from.

use anyhow::{bail, Result};

/// Allowed origins for downloaded server binaries. Mirrors the desktop's
/// `releaseUrlAssetName` validator: a manifest `url` outside the project's
/// GitHub repo is rejected so a compromised manifest can't redirect the server
/// at an attacker-controlled binary (the signature check would still catch a
/// forged binary, but rejecting the origin is defense-in-depth). The
/// TrellisStudio repo is the only origin; the legacy `termul`/`troupe` prefixes
/// are no longer accepted.
const ALLOWED_BINARY_URL_PREFIXES: [&str; 1] = ["https://github.com/Kelia373/TrellisStudio/"];

/// Reject a server-binary download URL outside the project's GitHub origin.
/// The prefix is matched against the parsed URL, whose path has `..` and
/// `%2e%2e` segments resolved, so a dot segment cannot climb out of the repo.
pub fn validate_binary_url(url: &str) -> Result<()> {
    let url = url.trim();
    let normalized = url::Url::parse(url).map(String::from).unwrap_or_default();
    if !ALLOWED_BINARY_URL_PREFIXES
        .iter()
        .any(|prefix| normalized.starts_with(prefix))
    {
        bail!(
            "server binary url {url} is outside the allowed origins {}",
            ALLOWED_BINARY_URL_PREFIXES.join(", ")
        );
    }
    Ok(())
}
