//! Local and host-managed Codex ACP adapter (`codex-acp`) discovery.
//!
//! The Codex CLI (`codex.exe`, logged in with `codex login`) is not an ACP
//! adapter. The catalog therefore never marks `codex-acp` ready only because
//! `npx` (or the `codex` CLI) exists. A compatible local `codex-acp` on PATH
//! is reused; otherwise Trellis prepares the pinned catalog package in its own
//! host install root before a spawn reaches the agent's `initialize` handshake.

use std::path::PathBuf;

use crate::acp::config::{resolve_runtime_executable, runtime_resolution_path, AgentConfig};

/// Trusted registry id of the Codex ACP adapter.
pub const CODEX_ACP_AGENT_ID: &str = "codex-acp";
/// Official pinned package name.
pub const CODEX_ACP_PACKAGE: &str = "@agentclientprotocol/codex-acp";
/// Retired Zed package name still found in older persisted launch configs.
pub const RETIRED_CODEX_ACP_PACKAGE: &str = "@zed-industries/codex-acp";

/// A local `codex-acp` executable found on the refreshed runtime PATH.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExternalCodexAcpAdapter {
    pub path: PathBuf,
}

/// Resolve a local `codex-acp` against `runtime_path`.
///
/// Deliberately searches only the exact adapter name: a local `codex.exe` is
/// the Codex CLI used for authentication, not an ACP adapter, and `npx` is a
/// package runner, not an installed adapter.
pub(crate) fn probe_with_runtime_path(runtime_path: &str) -> Option<ExternalCodexAcpAdapter> {
    let path = resolve_runtime_executable("codex-acp", runtime_path)?;
    Some(ExternalCodexAcpAdapter { path })
}

/// Probe the refreshed host PATH for a local compatible `codex-acp`.
#[must_use]
pub(crate) fn probe_external_codex_adapter() -> Option<ExternalCodexAcpAdapter> {
    probe_with_runtime_path(&runtime_resolution_path())
}

/// Return the exact semantic version from the official pinned package spec.
/// Tags and version ranges are rejected so a host-managed install cannot drift.
pub(crate) fn parse_pinned_codex_package(package: &str) -> Option<String> {
    let prefix = format!("{CODEX_ACP_PACKAGE}@");
    let version = package.strip_prefix(&prefix)?;
    let mut parts = version.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some()
        || [major, minor, patch]
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    Some(version.to_string())
}

/// Validate the installed npm package manifest and return its executable
/// entrypoint relative to the package directory. Only the official package,
/// exact trusted version, and a regular relative path inside the package are
/// accepted.
pub(crate) fn parse_codex_package_entrypoint(
    manifest: &str,
    expected_version: &str,
) -> Option<PathBuf> {
    let value: serde_json::Value = serde_json::from_str(manifest).ok()?;
    if value.get("name")?.as_str()? != CODEX_ACP_PACKAGE
        || value.get("version")?.as_str()? != expected_version
    {
        return None;
    }
    let bin = value.get("bin")?;
    let entrypoint = match bin {
        serde_json::Value::Object(map) => map.get("codex-acp")?.as_str()?,
        serde_json::Value::String(value) => value.as_str(),
        _ => return None,
    };
    if entrypoint.is_empty()
        || entrypoint.starts_with('/')
        || entrypoint.starts_with('\\')
        || entrypoint
            .chars()
            .any(|character| matches!(character, ':' | '\\'))
    {
        return None;
    }
    let path = PathBuf::from(entrypoint);
    if path
        .components()
        .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return None;
    }
    Some(path)
}

/// Whether `config` asks for the Codex ACP adapter through `npx` (the trusted
/// catalog package, a retired Zed package, or an unpinned official package).
/// Such a launch must be resolved to a real local/host-managed adapter before
/// `initialize` so a cold npm download cannot consume the 30s initialize
/// budget.
pub(crate) fn uses_codex_acp_npx_launcher(config: &AgentConfig) -> bool {
    let command = command_stem(&config.command);
    if command != "npx" {
        return false;
    }
    config.args.iter().any(|arg| is_codex_acp_package_arg(arg))
}

/// Whether an argument names the official (pinned or unpinned) or retired
/// Codex ACP npx package. A bare `codex` argument is not an adapter.
pub(crate) fn is_codex_acp_package_arg(arg: &str) -> bool {
    let arg = arg.trim();
    arg == RETIRED_CODEX_ACP_PACKAGE
        || arg.starts_with(&format!("{RETIRED_CODEX_ACP_PACKAGE}@"))
        || arg == CODEX_ACP_PACKAGE
        || arg.starts_with(&format!("{CODEX_ACP_PACKAGE}@"))
}

/// Lower-case executable stem without Windows shim extension.
fn command_stem(command: &str) -> String {
    let value = command.trim().replace('\\', "/");
    let leaf = value.rsplit('/').next().unwrap_or(&value);
    leaf.strip_suffix(".cmd")
        .or_else(|| leaf.strip_suffix(".bat"))
        .or_else(|| leaf.strip_suffix(".exe"))
        .unwrap_or(leaf)
        .to_ascii_lowercase()
}

/// True when `config` references a local absolute or explicit `codex-acp`
/// executable that is not `npx`/`codex`.
#[cfg(test)]
pub(crate) fn is_explicit_local_codex_acp(config: &AgentConfig) -> bool {
    let stem = command_stem(&config.command);
    if stem != "codex-acp" {
        return false;
    }
    let value = config.command.trim().replace('\\', "/");
    !value.eq_ignore_ascii_case("npx") && !value.eq_ignore_ascii_case("codex")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_cli_is_not_an_adapter_and_npx_is_not_an_installed_adapter() {
        let root = std::env::temp_dir().join(format!(
            "troupe-codex-adapter-probe-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let codex = root.join(if cfg!(windows) { "codex.cmd" } else { "codex" });
        std::fs::write(&codex, "not an adapter").unwrap();
        let only_cli = root.to_string_lossy().into_owned();
        assert!(
            probe_with_runtime_path(&only_cli).is_none(),
            "a Codex CLI named codex must never satisfy codex-acp discovery"
        );

        let adapter = root.join(if cfg!(windows) {
            "codex-acp.cmd"
        } else {
            "codex-acp"
        });
        std::fs::write(&adapter, "adapter fixture").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&adapter, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let found = probe_with_runtime_path(&only_cli).expect("codex-acp is found");
        assert_eq!(found.path, adapter);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pinned_package_and_manifest_entrypoint_are_strictly_validated() {
        assert_eq!(
            parse_pinned_codex_package("@agentclientprotocol/codex-acp@1.12.0"),
            Some("1.12.0".to_string())
        );
        assert_eq!(
            parse_pinned_codex_package("@agentclientprotocol/codex-acp@latest"),
            None
        );
        assert_eq!(
            parse_pinned_codex_package("@zed-industries/codex-acp@1.12.0"),
            None
        );

        let manifest = r#"{
          "name":"@agentclientprotocol/codex-acp",
          "version":"1.12.0",
          "bin":{"codex-acp":"dist/index.js"}
        }"#;
        assert_eq!(
            parse_codex_package_entrypoint(manifest, "1.12.0"),
            Some(PathBuf::from("dist/index.js"))
        );
        assert_eq!(parse_codex_package_entrypoint(manifest, "1.11.0"), None);
        let traversal = manifest.replace("dist/index.js", "../escape.js");
        assert_eq!(parse_codex_package_entrypoint(&traversal, "1.12.0"), None);
        let wrong_name = manifest.replace("codex-acp", "other-acp");
        assert!(parse_codex_package_entrypoint(&wrong_name, "1.12.0").is_none());
    }

    #[test]
    fn launcher_detection_distinguishes_codex_cli_adapter_and_npx() {
        let config = |command: &str, args: &[&str]| AgentConfig {
            trusted_base_config_id: None,
            config_id: Some("acp-registry:codex-acp".to_string()),
            name: "Codex".to_string(),
            command: command.to_string(),
            args: args.iter().map(|arg| (*arg).to_string()).collect(),
            env: Default::default(),
            allow_terminal: false,
        };
        assert!(!uses_codex_acp_npx_launcher(&config("codex", &[])));
        assert!(is_explicit_local_codex_acp(&config("codex-acp", &[])));
        assert!(is_explicit_local_codex_acp(&config(
            r"C:\tools\codex-acp.cmd",
            &[]
        )));
        assert!(!is_explicit_local_codex_acp(&config("codex", &[])));
        assert!(uses_codex_acp_npx_launcher(&config(
            "npx",
            &["-y", "@agentclientprotocol/codex-acp@1.12.0"]
        )));
        assert!(uses_codex_acp_npx_launcher(&config(
            "npx",
            &["-y", "@zed-industries/codex-acp"]
        )));
        assert!(!uses_codex_acp_npx_launcher(&config(
            "npx",
            &["-y", "@google/gemini-cli", "--acp"]
        )));
    }
}
