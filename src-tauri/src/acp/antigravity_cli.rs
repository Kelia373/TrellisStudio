//! External Antigravity CLI (`agy`) detection for the ACP catalog.
//!
//! The `antigravity-acp` catalog row installs the separate ACP server archive.
//! A machine that already has the Antigravity CLI (`agy`) can instead run its
//! built-in `agy acp` server. `agy acp` was added in Antigravity CLI 1.5.0, so
//! an older `agy` must not be marked `ready`, and the catalog must report the
//! CLI's real version instead of the bundled archive's pin.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::Duration;

use crate::acp::config::{resolve_runtime_executable, runtime_resolution_path};

/// First Antigravity CLI release with the `agy acp` ACP server.
const MIN_ACP_VERSION: (u64, u64, u64) = (1, 5, 0);
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const VERSION_MAX_BYTES: usize = 256;

/// A resolved Antigravity CLI that can serve `agy acp`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExternalAntigravityCli {
    pub path: PathBuf,
    pub version: String,
}

/// Extract the first semantic version from `agy --version` output.
///
/// Accepts plain `1.5.31`, a leading `v`, or a line such as
/// `Antigravity CLI 1.5.31`, while rejecting outputs without an X.Y.Z version.
#[must_use]
pub(crate) fn parse_antigravity_cli_version(output: &str) -> Option<String> {
    static VERSION_RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = VERSION_RE.get_or_init(|| {
        regex::Regex::new(r"(?P<version>\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)").unwrap()
    });
    let captures = re.captures(output)?;
    let version = captures.name("version")?.as_str();
    semver::Version::parse(version).ok().map(|v| v.to_string())
}

/// Whether a parsed `agy` version has the built-in ACP server (`1.5.0+`).
#[must_use]
pub(crate) fn version_supports_acp(version: &str) -> bool {
    semver::Version::parse(version).is_ok_and(|v| {
        let min = semver::Version::new(MIN_ACP_VERSION.0, MIN_ACP_VERSION.1, MIN_ACP_VERSION.2);
        v >= min
    })
}

/// `<agy> --version`, bounded so a wedged CLI cannot stall catalog resolution.
/// Windows runs it through `cmd /c` because a CLI install may be a `.cmd` shim.
fn read_version(path: &Path) -> Option<String> {
    let mut command = Command::new(if cfg!(windows) {
        Path::new("cmd")
    } else {
        path
    });
    if cfg!(windows) {
        command.arg("/c").arg(path).arg("--version");
    } else {
        command.arg("--version");
    }
    crate::process_util::background_command_hygiene(&mut command);
    let mut child = command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stdout
            .take(VERSION_MAX_BYTES as u64)
            .read_to_end(&mut buffer);
        let _ = sender.send(buffer);
    });
    let bytes = match receiver.recv_timeout(VERSION_TIMEOUT) {
        Ok(bytes) => bytes,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    if !child.wait().ok()?.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) fn probe_with_runtime_path(runtime_path: &str) -> Option<ExternalAntigravityCli> {
    let path = resolve_runtime_executable("agy", runtime_path)?;
    let output = read_version(&path)?;
    let Some(version) = parse_antigravity_cli_version(&output) else {
        log::warn!("[acp-catalog] antigravity cli probe ignored unreadable version output");
        return None;
    };
    if !version_supports_acp(&version) {
        log::warn!(
            "[acp-catalog] antigravity cli probe skipped old version={version} (needs 1.5.0+)"
        );
        return None;
    }
    log::info!("[acp-catalog] antigravity cli probe hit version={version}");
    Some(ExternalAntigravityCli { path, version })
}

/// Resolve a runnable `agy` on the host's refreshed PATH whose version has
/// `agy acp`. Missing, unreadable, or pre-1.5 CLIs yield `None`.
#[must_use]
pub(crate) fn probe_external_antigravity_cli() -> Option<ExternalAntigravityCli> {
    probe_with_runtime_path(&runtime_resolution_path())
}

/// Whether `command` is the external Antigravity CLI (`agy`, `agy.exe`,
/// `agy.cmd`) rather than the separate bundled ACP server (`agy_acp_server`).
/// The two binaries use different config-directory layouts and credential
/// files: the external CLI takes `--gemini-dir`/`--app-data-dir` flags, while
/// the bundled server reads `GEMINI_HOME`. Only the external CLI receives the
/// extra flags; an explicit path to the bundled server is never rewritten.
#[must_use]
pub(crate) fn is_external_cli_command(command: &str) -> bool {
    let trimmed = command.trim().trim_matches('"');
    if trimmed.is_empty() {
        return false;
    }
    let leaf = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    let leaf = leaf.to_ascii_lowercase();
    let stem = leaf
        .strip_suffix(".exe")
        .or_else(|| leaf.strip_suffix(".cmd"))
        .or_else(|| leaf.strip_suffix(".bat"))
        .unwrap_or(&leaf);
    stem == "agy"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_version_shapes_and_rejects_unreadable_text() {
        assert_eq!(
            parse_antigravity_cli_version("1.5.31\r\n"),
            Some("1.5.31".to_string())
        );
        assert_eq!(
            parse_antigravity_cli_version("Antigravity CLI v1.5.0"),
            Some("1.5.0".to_string())
        );
        assert_eq!(
            parse_antigravity_cli_version("1.5.0-beta.1"),
            Some("1.5.0-beta.1".to_string())
        );
        assert_eq!(parse_antigravity_cli_version("no version here"), None);
        assert_eq!(parse_antigravity_cli_version("1.5"), None);
    }

    #[test]
    fn only_versions_from_1_5_0_support_agy_acp() {
        assert!(!version_supports_acp("1.4.9"));
        assert!(!version_supports_acp("1.4.99"));
        assert!(!version_supports_acp("1.5.0-beta.1"));
        assert!(version_supports_acp("1.5.0"));
        assert!(version_supports_acp("1.5.31"));
        assert!(version_supports_acp("2.0.0"));
        assert!(!version_supports_acp("not-a-version"));
    }

    #[test]
    fn external_cli_detection_separates_agy_from_the_bundled_server() {
        for command in [
            "agy",
            "agy.exe",
            "agy.cmd",
            r"C:\Users\me\AppData\Local\agy\bin\agy.exe",
            r"C:\Users\me\AppData\Roaming\npm\agy.CMD",
            "/usr/local/bin/agy",
        ] {
            assert!(is_external_cli_command(command), "{command}");
        }
        for command in [
            "agy_acp_server",
            "agy_acp_server.exe",
            r"C:\data\acp-registry-binaries\antigravity-acp\agy_acp_server.exe",
            "npx",
            "node",
            "",
        ] {
            assert!(!is_external_cli_command(command), "{command}");
        }
    }

    #[test]
    fn synthetic_agy_cli_old_version_is_rejected_and_new_version_reports_real_version() {
        let root = std::env::temp_dir().join(format!(
            "termul-antigravity-cli-probe-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let cli = if cfg!(windows) {
            root.join("agy.cmd")
        } else {
            root.join("agy")
        };
        let path = root.to_string_lossy().into_owned();

        std::fs::write(
            &cli,
            if cfg!(windows) {
                "@echo off\r\necho 1.4.9\r\n"
            } else {
                "#!/bin/sh\necho 1.4.9\n"
            },
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(probe_with_runtime_path(&path).is_none());

        std::fs::write(
            &cli,
            if cfg!(windows) {
                "@echo off\r\necho 1.5.31\r\n"
            } else {
                "#!/bin/sh\necho 1.5.31\n"
            },
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let found = probe_with_runtime_path(&path).expect("new agy is supported");
        assert_eq!(found.path, cli);
        assert_eq!(found.version, "1.5.31");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Windows end-to-end proof from the catalog overlay to the real host
    /// spawner: the synthetic `agy` CLI is a `.cmd` → PowerShell shim (no real
    /// Antigravity login/account). It reports 1.5.31 for `--version`, records
    /// its argv for every other invocation, then exits before ACP initialize.
    #[cfg(target_os = "windows")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn external_agy_catalog_entry_reaches_actual_spawn_with_acp_arg() {
        use std::collections::HashMap;
        use std::time::Duration;

        use crate::acp::catalog::{
            AcpCatalog, CatalogAgent, CatalogRuntimeAvailability, CatalogSource, HostCapability,
            SupportedAcpAgentStatus,
        };
        use crate::acp::config::AgentConfig;
        use crate::acp::AcpManager;

        let root = std::env::temp_dir().join(format!(
            "termul-antigravity-cli-spawn-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let log = root.join("argv.log");
        let script = root.join("agy.ps1");
        let shim = root.join("agy.cmd");
        let log_literal = log.to_string_lossy().replace('\'', "''");
        let script_text = format!(
            r#"
if ($args.Count -ge 1 -and $args[0] -eq '--version') {{
  Write-Output '1.5.31'
  exit 0
}}
[System.IO.File]::WriteAllText('{log_literal}', ($args -join "`n"))
[Console]::Error.WriteLine('synthetic agy invoked: ' + ($args -join ' '))
exit 1
"#
        );
        std::fs::write(&script, script_text).unwrap();
        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let ps = std::path::Path::new(&system_root)
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        let shim_text = format!(
            "@echo off\r\n{} -NoProfile -ExecutionPolicy Bypass -File \"{}\" %*\r\n",
            ps.display(),
            script.display()
        );
        std::fs::write(&shim, shim_text).unwrap();

        let path = root.to_string_lossy().into_owned();
        let found = probe_with_runtime_path(&path).expect("synthetic agy 1.5.31");
        assert_eq!(found.path, shim);
        assert_eq!(found.version, "1.5.31");

        let mut catalog = AcpCatalog {
            host: HostCapability {
                os: "windows".to_string(),
                arch: "x86_64".to_string(),
                runtimes: CatalogRuntimeAvailability {
                    npx: true,
                    uvx: false,
                    node: true,
                    bun: false,
                    python3: false,
                    npm: true,
                    node_major: Some(22),
                    claude_cli: false,
                    codex_cli: None,
                    unavailable_reason: None,
                },
            },
            agents: vec![CatalogAgent {
                id: "antigravity-acp".to_string(),
                name: "Google Antigravity".to_string(),
                version: "1.1.1".to_string(),
                description: "test".to_string(),
                source: CatalogSource::Bundled,
                distribution: serde_json::json!({}),
                runtime_requirements: Vec::new(),
                status: SupportedAcpAgentStatus::InstallRequired,
                platform_targets: Vec::new(),
                installed: None,
            }],
        };
        crate::acp::catalog::apply_external_antigravity_cli_binary(&mut catalog, Some(&found));
        let installed = catalog.agents[0]
            .installed
            .as_ref()
            .expect("catalog row becomes ready");
        assert_eq!(installed.command, shim.to_string_lossy());
        assert_eq!(installed.args, vec!["acp".to_string()]);
        assert_eq!(installed.version, "1.5.31");

        // Build the same spawn config the renderer derives from `installed`.
        let config = AgentConfig {
            trusted_base_config_id: None,
            config_id: Some(format!("acp-registry:{}", catalog.agents[0].id)),
            name: catalog.agents[0].name.clone(),
            command: installed.command.clone(),
            args: installed.args.clone(),
            env: HashMap::new(),
            allow_terminal: false,
        };
        let manager = AcpManager::new(Vec::new());
        let outcome = tokio::time::timeout(Duration::from_secs(20), manager.spawn(config)).await;
        let spawn_result = outcome.expect("spawn returns promptly after synthetic CLI exits");
        assert!(
            spawn_result.is_err(),
            "synthetic CLI exits before initialize"
        );
        let argv = std::fs::read_to_string(&log).unwrap_or_else(|error| {
            panic!("synthetic CLI recorded its argv ({error}); spawn result: {spawn_result:?}")
        });
        assert_eq!(argv.trim(), "acp", "actual spawn must pass the catalog arg");
        let _ = std::fs::remove_dir_all(&root);
    }
}
