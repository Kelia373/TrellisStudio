//! The project origins a downloaded binary or archive may come from.

use anyhow::{bail, Result};

/// Allowed origins for downloaded server binaries. Mirrors the desktop's
/// `releaseUrlAssetName` validator: a manifest `url` outside the project's
/// origins is rejected so a compromised manifest can't redirect the server at
/// an attacker-controlled binary (the signature check would still catch a
/// forged binary, but rejecting the origin is defense-in-depth).
///
/// - `dl.marginworks.org/trellis/` is the Cloudflare R2 primary mirror.
/// - `github.com/Kelia373/TrellisStudio/` is the public archive and fallback.
/// - `release-assets.githubusercontent.com/` is GitHub's release-asset CDN.
///
/// The legacy `termul`/`troupe` repo prefixes are no longer accepted.
const ALLOWED_BINARY_URL_PREFIXES: [&str; 3] = [
    "https://dl.marginworks.org/trellis/",
    "https://github.com/Kelia373/TrellisStudio/",
    "https://release-assets.githubusercontent.com/",
];

/// Reject a server-binary download URL outside the project's allowed origins.
/// The prefix is matched against the parsed URL, whose path has `..` and
/// `%2e%2e` segments resolved, so a dot segment cannot climb out of the
/// allowed prefix. Plain HTTP and lookalike hosts are rejected because the
/// normalized URL must keep the exact `https://` origin prefix.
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
