use super::{
    claude_status, node_major_is_supported, parse_claude_package_entrypoint, parse_node_major,
    parse_pinned_claude_package, probe_command_stdout, ClaudeAgentService, ClaudeAuthMode,
    ClaudeCredentialStore, ClaudeRuntimeProbe, InMemoryClaudeCredentialStore, API_KEY_ACCOUNT,
    AUTH_MODE_ACCOUNT,
};
use crate::acp::config::AgentConfig;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

struct SupportedRuntime;

#[async_trait::async_trait]
impl ClaudeRuntimeProbe for SupportedRuntime {
    async fn ensure_supported(&self) -> Result<(), String> {
        Ok(())
    }

    async fn cli_authentication_status(
        &self,
        _config_dir: Option<&Path>,
    ) -> Result<Option<bool>, String> {
        Ok(Some(true))
    }
}

struct UnsupportedRuntime;

#[async_trait::async_trait]
impl ClaudeRuntimeProbe for UnsupportedRuntime {
    async fn ensure_supported(&self) -> Result<(), String> {
        Err("Claude Agent ACP requires Node.js 22 or newer.".to_string())
    }

    async fn cli_authentication_status(
        &self,
        _config_dir: Option<&Path>,
    ) -> Result<Option<bool>, String> {
        Ok(None)
    }
}

struct SignedOutRuntime;

#[async_trait::async_trait]
impl ClaudeRuntimeProbe for SignedOutRuntime {
    async fn ensure_supported(&self) -> Result<(), String> {
        Ok(())
    }

    async fn cli_authentication_status(
        &self,
        _config_dir: Option<&Path>,
    ) -> Result<Option<bool>, String> {
        Ok(Some(false))
    }
}

/// Every operation reports the keychain unavailable — simulates a host with
/// no working Secret Service provider.
struct FailingClaudeCredentialStore;

impl ClaudeCredentialStore for FailingClaudeCredentialStore {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Err("OS keychain unavailable".to_string())
    }
    fn set(&self, _account: &str, _value: &str) -> Result<(), String> {
        Err("OS keychain unavailable".to_string())
    }
    fn delete(&self, _account: &str) -> Result<(), String> {
        Err("OS keychain unavailable".to_string())
    }
}

/// Unique host state dir holding `acp-registry-binaries/` and the
/// `claude-auth-mode` file, mirroring the production layout where the mode
/// file is a sibling of the install root.
struct TempState {
    state_dir: PathBuf,
}

impl TempState {
    fn new() -> Self {
        let state_dir =
            std::env::temp_dir().join(format!("termul-claude-auth-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&state_dir).unwrap();
        Self { state_dir }
    }

    fn install_root(&self) -> PathBuf {
        self.state_dir.join("acp-registry-binaries")
    }

    fn mode_file(&self) -> PathBuf {
        self.state_dir.join("claude-auth-mode")
    }

    /// Write a valid managed claude-acp package under the install root and
    /// return its verified entrypoint path.
    fn managed_entrypoint(&self) -> PathBuf {
        let package_dir = self
            .install_root()
            .join("claude-acp")
            .join("node_modules")
            .join("@agentclientprotocol")
            .join("claude-agent-acp");
        std::fs::create_dir_all(package_dir.join("dist")).unwrap();
        std::fs::write(
            package_dir.join("package.json"),
            r#"{
              "name":"@agentclientprotocol/claude-agent-acp",
              "version":"0.78.0",
              "bin":{"claude-agent-acp":"dist/index.js"}
            }"#,
        )
        .unwrap();
        let entrypoint = package_dir.join("dist/index.js");
        std::fs::write(&entrypoint, "mock ACP entrypoint").unwrap();
        entrypoint
    }
}

impl Drop for TempState {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.state_dir);
    }
}

fn managed_config(entrypoint: &Path) -> AgentConfig {
    AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("acp-registry:claude-acp".to_string()),
        name: "Claude Agent".to_string(),
        command: "node".to_string(),
        args: vec![entrypoint.to_string_lossy().to_string()],
        env: HashMap::new(),
        allow_terminal: false,
    }
}

#[test]
fn parses_supported_node_version_output() {
    assert_eq!(parse_node_major("v22.23.1"), Some(22));
    assert_eq!(parse_node_major("v24.1.0\n"), Some(24));
    assert_eq!(parse_node_major("v20.19.0"), Some(20));
}

fn shell(script: &str) -> std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new("cmd");
        command
            .args(["/d", "/s", "/c"])
            .raw_arg(format!("\"{script}\""));
        command
    }
    #[cfg(not(windows))]
    {
        let mut command = std::process::Command::new("sh");
        command.args(["-c", script]);
        command
    }
}

#[test]
fn a_probe_returns_the_runtimes_stdout() {
    let output = probe_command_stdout(shell("echo 10.0.100"), Duration::from_secs(5));
    assert_eq!(output.as_deref().map(str::trim), Some("10.0.100"));
}

#[test]
fn a_probe_returns_by_its_deadline_and_kills_a_descendant_holding_stdout_open() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("descendant.pid");
    #[cfg(windows)]
    let script = format!(
        "echo 10.0.100& start /b powershell -NoProfile -Command \
         Set-Content -LiteralPath '{}' -Value $PID; Start-Sleep -Seconds 20",
        pid_file.display()
    );
    #[cfg(not(windows))]
    let script = format!(
        "echo 10.0.100; sleep 20 & echo $! > '{}'",
        pid_file.display()
    );
    let started = Instant::now();
    assert_eq!(
        probe_command_stdout(shell(&script), Duration::from_secs(5)),
        None
    );
    assert!(
        started.elapsed() < Duration::from_secs(15),
        "probe waited {:?}",
        started.elapsed()
    );
    let descendant = descendant_pid(&pid_file);
    assert!(
        descendant_exits(descendant),
        "descendant {descendant} outlived the probe"
    );
}

fn descendant_pid(pid_file: &Path) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(pid) = std::fs::read_to_string(pid_file)
            .ok()
            .and_then(|text| text.trim().parse().ok())
        {
            return pid;
        }
        assert!(Instant::now() < deadline, "descendant never wrote its pid");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(windows)]
fn descendant_exits(pid: u32) -> bool {
    crate::process_util::test_support::wait_for_exit(pid, Duration::from_secs(10))
}

#[cfg(unix)]
fn descendant_exits(pid: u32) -> bool {
    let deadline = Instant::now() + Duration::from_secs(10);
    while is_running(pid) {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    true
}

/// The killed descendant was reparented when `sh` exited, and it stays a
/// zombie until its new parent reaps it, so a zombie counts as exited.
#[cfg(unix)]
fn is_running(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the pid exists.
    let exists = unsafe { libc::kill(pid as libc::pid_t, 0) } == 0;
    exists
        && !std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .is_ok_and(|output| {
                String::from_utf8_lossy(&output.stdout)
                    .trim_start()
                    .starts_with('Z')
            })
}

fn policy_runtimes(
    node_major: Option<u64>,
    npm: bool,
    claude_cli: bool,
) -> crate::acp::catalog::CatalogRuntimeAvailability {
    crate::acp::catalog::CatalogRuntimeAvailability {
        npx: true,
        uvx: true,
        node: true,
        bun: false,
        python3: true,
        npm,
        node_major,
        claude_cli,
        codex_cli: None,
        unavailable_reason: None,
    }
}

/// `claude_status` is the single policy source: Node 22+ + npm + the
/// external CLI, in that evaluation order, with the renderer's copy as
/// the unavailable reason.
#[test]
fn claude_status_is_the_single_policy_source() {
    use crate::acp::catalog::SupportedAcpAgentStatus;
    let (status, reason) = claude_status(
        &policy_runtimes(Some(20), true, true),
        SupportedAcpAgentStatus::InstallRequired,
    );
    assert_eq!(status, SupportedAcpAgentStatus::NeedsRuntime);
    assert_eq!(
            reason,
            Some("Claude Agent ACP requires Node.js 22 or newer. Install or upgrade Node.js, then restart Trellis.")
        );

    let (status, reason) = claude_status(
        &policy_runtimes(Some(22), false, true),
        SupportedAcpAgentStatus::InstallRequired,
    );
    assert_eq!(status, SupportedAcpAgentStatus::NeedsRuntime);
    assert_eq!(
            reason,
            Some("Claude Agent ACP requires npm. Install npm alongside Node.js 22 or newer, then restart Trellis.")
        );

    let (status, reason) = claude_status(
        &policy_runtimes(Some(22), true, false),
        SupportedAcpAgentStatus::InstallRequired,
    );
    assert_eq!(status, SupportedAcpAgentStatus::ManualInstall);
    assert_eq!(
        reason,
        Some("Install Claude Code CLI from Anthropic, then run `claude auth login` in a terminal.")
    );

    // Clear runtime → the caller's clear-status (catalog: install-required,
    // installed overlay: ready) and no reason.
    let (status, reason) = claude_status(
        &policy_runtimes(Some(22), true, true),
        SupportedAcpAgentStatus::InstallRequired,
    );
    assert_eq!(status, SupportedAcpAgentStatus::InstallRequired);
    assert_eq!(reason, None);
    let (status, reason) = claude_status(
        &policy_runtimes(Some(22), true, true),
        SupportedAcpAgentStatus::Ready,
    );
    assert_eq!(status, SupportedAcpAgentStatus::Ready);
    assert_eq!(reason, None);
}

#[test]
fn rejects_missing_or_malformed_node_version_output() {
    for output in ["", "node 22", "v22", "not found", "v-1.2.3"] {
        assert_eq!(parse_node_major(output), None, "output: {output:?}");
    }
}

#[test]
fn claude_acp_requires_node_22_or_newer() {
    assert!(!node_major_is_supported(Some(20)));
    assert!(!node_major_is_supported(None));
    assert!(node_major_is_supported(Some(22)));
    assert!(node_major_is_supported(Some(24)));
}

#[test]
fn managed_install_accepts_only_the_exact_claude_package_version() {
    assert_eq!(
        parse_pinned_claude_package("@agentclientprotocol/claude-agent-acp@0.78.0"),
        Some("0.78.0".to_string())
    );
    for package in [
        "@agentclientprotocol/claude-agent-acp",
        "@agentclientprotocol/claude-agent-acp@latest",
        "@agentclientprotocol/claude-agent-acp@^0.78.0",
        "@other/agent@0.78.0",
    ] {
        assert_eq!(parse_pinned_claude_package(package), None, "{package}");
    }
}

#[test]
fn package_entrypoint_must_match_package_version_and_remain_relative() {
    let manifest = r#"{
          "name":"@agentclientprotocol/claude-agent-acp",
          "version":"0.78.0",
          "bin":{"claude-agent-acp":"dist/index.js"}
        }"#;
    assert_eq!(
        parse_claude_package_entrypoint(manifest, "0.78.0"),
        Some(std::path::PathBuf::from("dist/index.js"))
    );
    assert_eq!(parse_claude_package_entrypoint(manifest, "0.79.0"), None);
    for unsafe_path in ["../outside.js", "/tmp/agent.js", r"..\outside.js"] {
        let malicious = manifest.replace("dist/index.js", unsafe_path);
        assert_eq!(
            parse_claude_package_entrypoint(&malicious, "0.78.0"),
            None,
            "entrypoint: {unsafe_path}"
        );
    }
}

#[test]
fn auth_mode_defaults_to_claude_code_and_status_never_contains_the_key() {
    let state = TempState::new();
    let store: Arc<dyn ClaudeCredentialStore> = Arc::new(InMemoryClaudeCredentialStore::default());
    let service = ClaudeAgentService::with_adapters(
        Arc::clone(&store),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    assert_eq!(service.auth_mode().unwrap(), ClaudeAuthMode::ClaudeCode);
    service.save_api_key("test-key".to_string()).unwrap();
    service.set_auth_mode(ClaudeAuthMode::ApiKey).unwrap();
    let status = service.status().unwrap();
    assert_eq!(status.auth_mode, ClaudeAuthMode::ApiKey);
    assert!(status.api_key_configured);
    assert!(status.keychain_available);
    assert!(!serde_json::to_string(&status).unwrap().contains("test-key"));
}

/// `without_host_state()` services hold no state dir: no mode file is read
/// or written and the mode is always the default.
#[test]
fn without_host_state_uses_default_mode() {
    let store: Arc<dyn ClaudeCredentialStore> = Arc::new(InMemoryClaudeCredentialStore::default());
    store.set(AUTH_MODE_ACCOUNT, "api-key").unwrap();
    let service = ClaudeAgentService::with_adapters(store, None, Arc::new(SupportedRuntime));
    assert_eq!(service.auth_mode().unwrap(), ClaudeAuthMode::ClaudeCode);
    assert!(service.set_auth_mode(ClaudeAuthMode::ApiKey).is_err());
}

/// A host with no working keychain still launches the default `claude-code`
/// mode: the mode file is absent, the legacy keychain probe degrades to
/// "unset" (and must NOT persist that default so a recovered keychain can
/// still migrate the true preference), and no key enters the environment.
#[tokio::test]
async fn keychain_unavailable_launches_default_claude_code_mode() {
    let state = TempState::new();
    let entrypoint = state.managed_entrypoint();
    let service = ClaudeAgentService::with_adapters(
        Arc::new(FailingClaudeCredentialStore),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    assert_eq!(service.auth_mode().unwrap(), ClaudeAuthMode::ClaudeCode);
    assert!(
        !state.mode_file().exists(),
        "a failed keychain probe must not persist a default mode"
    );

    let mut managed = managed_config(&entrypoint);
    managed
        .env
        .insert("ANTHROPIC_API_KEY".to_string(), "leaked-value".to_string());
    assert!(
        service.prepare_managed_config(&mut managed).await.unwrap(),
        "claude-code mode must launch when the keychain is unavailable"
    );
    assert!(
        !managed.env.contains_key("ANTHROPIC_API_KEY"),
        "claude-code mode strips ANTHROPIC_API_KEY from the environment"
    );
}

/// `api-key` mode with an unreachable keychain fails closed — no plaintext
/// or in-memory fallback for the key.
#[tokio::test]
async fn api_key_mode_fails_closed_when_keychain_unavailable() {
    let state = TempState::new();
    let entrypoint = state.managed_entrypoint();
    let service = ClaudeAgentService::with_adapters(
        Arc::new(FailingClaudeCredentialStore),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    // The preference write itself needs no keychain (file-backed).
    service.set_auth_mode(ClaudeAuthMode::ApiKey).unwrap();
    let mut managed = managed_config(&entrypoint);
    let error = service
        .prepare_managed_config(&mut managed)
        .await
        .unwrap_err();
    assert!(
        error.contains("OS keychain unavailable"),
        "error must name the unavailable key state: {error}"
    );
    assert!(!managed.env.contains_key("ANTHROPIC_API_KEY"));
}

/// Old global keychain auth-mode entries are ignored: never read, migrated,
/// or deleted. The mode file is the only source once it exists.
#[test]
fn legacy_keychain_mode_is_ignored_and_left_untouched() {
    let state = TempState::new();
    let store: Arc<dyn ClaudeCredentialStore> = Arc::new(InMemoryClaudeCredentialStore::default());
    store.set(AUTH_MODE_ACCOUNT, "api-key").unwrap();
    let service = ClaudeAgentService::with_adapters(
        Arc::clone(&store),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    assert_eq!(service.auth_mode().unwrap(), ClaudeAuthMode::ClaudeCode);
    assert!(
        !state.mode_file().exists(),
        "an old keychain entry is not migrated into the mode file"
    );
    assert_eq!(
        store.get(AUTH_MODE_ACCOUNT).unwrap(),
        Some("api-key".to_string()),
        "the old global entry is never read or deleted"
    );

    // The file is authoritative: a later keychain change or outage cannot
    // move the resolved mode.
    std::fs::write(state.mode_file(), "api-key").unwrap();
    store.set(AUTH_MODE_ACCOUNT, "claude-code").unwrap();
    assert_eq!(service.auth_mode().unwrap(), ClaudeAuthMode::ApiKey);
    let offline = ClaudeAgentService::with_adapters(
        Arc::new(FailingClaudeCredentialStore),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    assert_eq!(offline.auth_mode().unwrap(), ClaudeAuthMode::ApiKey);
}

/// An invalid old keychain value is ignored too; it neither errors nor leaks
/// into the mode file.
#[test]
fn invalid_legacy_keychain_mode_is_ignored_without_reading_it() {
    let state = TempState::new();
    let store: Arc<dyn ClaudeCredentialStore> = Arc::new(InMemoryClaudeCredentialStore::default());
    store.set(AUTH_MODE_ACCOUNT, "bogus").unwrap();
    let service = ClaudeAgentService::with_adapters(
        Arc::clone(&store),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    assert_eq!(service.auth_mode().unwrap(), ClaudeAuthMode::ClaudeCode);
    assert!(!state.mode_file().exists());
    assert_eq!(
        store.get(AUTH_MODE_ACCOUNT).unwrap(),
        Some("bogus".to_string())
    );
}

/// File contents are whitespace-tolerant: a trailing newline still parses.
#[test]
fn mode_file_trims_surrounding_whitespace() {
    let state = TempState::new();
    let service = ClaudeAgentService::with_adapters(
        Arc::new(InMemoryClaudeCredentialStore::default()),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    std::fs::write(state.mode_file(), "api-key\n").unwrap();
    assert_eq!(service.auth_mode().unwrap(), ClaudeAuthMode::ApiKey);
}

/// A non-UTF-8 (corrupt) mode file is the same invalid-preference error.
#[test]
fn non_utf8_mode_file_is_an_invalid_preference_error() {
    let state = TempState::new();
    let service = ClaudeAgentService::with_adapters(
        Arc::new(InMemoryClaudeCredentialStore::default()),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    std::fs::write(state.mode_file(), [0xFF, 0xFE]).unwrap();
    assert_eq!(
        service.auth_mode().unwrap_err(),
        "Claude auth preference is invalid"
    );
}

/// `set_auth_mode` persists the file atomically and never touches the old
/// global keychain auth-mode account.
#[test]
fn set_auth_mode_writes_file_and_never_touches_the_old_keychain_account() {
    let state = TempState::new();
    let store: Arc<dyn ClaudeCredentialStore> = Arc::new(InMemoryClaudeCredentialStore::default());
    store.set(AUTH_MODE_ACCOUNT, "claude-code").unwrap();
    let service = ClaudeAgentService::with_adapters(
        Arc::clone(&store),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    service.set_auth_mode(ClaudeAuthMode::ApiKey).unwrap();
    assert_eq!(
        std::fs::read_to_string(state.mode_file()).unwrap(),
        "api-key"
    );
    assert_eq!(
        store.get(AUTH_MODE_ACCOUNT).unwrap(),
        Some("claude-code".to_string()),
        "the old global keychain account is left untouched"
    );
    assert_eq!(service.auth_mode().unwrap(), ClaudeAuthMode::ApiKey);
}

/// A corrupt mode file is the same invalid-preference error as today's
/// invalid keychain value, across every entry point.
#[tokio::test]
async fn corrupt_mode_file_is_an_invalid_preference_error() {
    let state = TempState::new();
    let entrypoint = state.managed_entrypoint();
    let service = ClaudeAgentService::with_adapters(
        Arc::new(InMemoryClaudeCredentialStore::default()),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    std::fs::write(state.mode_file(), "bogus-mode").unwrap();
    assert_eq!(
        service.auth_mode().unwrap_err(),
        "Claude auth preference is invalid"
    );
    assert_eq!(
        service.status().unwrap_err(),
        "Claude auth preference is invalid"
    );
    let mut managed = managed_config(&entrypoint);
    assert_eq!(
        service
            .prepare_managed_config(&mut managed)
            .await
            .unwrap_err(),
        "Claude auth preference is invalid"
    );
}

/// `auth status` keeps working on a keychain-less host: mode and CLI fields
/// still report, keychain-derived fields degrade to "unavailable".
#[test]
fn status_reports_keychain_fields_unavailable_when_keychain_is_down() {
    let state = TempState::new();
    let service = ClaudeAgentService::with_adapters(
        Arc::new(FailingClaudeCredentialStore),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    let status = service.status().unwrap();
    assert_eq!(status.auth_mode, ClaudeAuthMode::ClaudeCode);
    assert!(!status.api_key_configured);
    assert!(!status.keychain_available);

    // A file-backed mode still reports correctly with no keychain.
    service.set_auth_mode(ClaudeAuthMode::ApiKey).unwrap();
    let status = service.status().unwrap();
    assert_eq!(status.auth_mode, ClaudeAuthMode::ApiKey);
    assert!(!status.api_key_configured);
    assert!(!status.keychain_available);
}

#[tokio::test]
async fn api_key_is_injected_only_for_the_managed_claude_install() {
    let state = TempState::new();
    let entrypoint = state.managed_entrypoint();
    let store: Arc<dyn ClaudeCredentialStore> = Arc::new(InMemoryClaudeCredentialStore::default());
    let service = ClaudeAgentService::with_adapters(
        Arc::clone(&store),
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    service.save_api_key("test-key".to_string()).unwrap();
    service.set_auth_mode(ClaudeAuthMode::ApiKey).unwrap();
    let mut managed = managed_config(&entrypoint);

    assert!(
        service.prepare_managed_config(&mut managed).await.unwrap(),
        "a managed API-key config is host-auth-ready after key injection"
    );

    assert_eq!(
        managed.env.get("ANTHROPIC_API_KEY").map(String::as_str),
        Some("test-key")
    );
    service.delete_api_key().unwrap();
    managed.env.clear();
    assert!(
        service.prepare_managed_config(&mut managed).await.is_err(),
        "API-key mode must fail closed when keychain state is empty"
    );
    // An empty stored key is also fail-closed.
    store.set(API_KEY_ACCOUNT, "  ").unwrap();
    assert!(
        service.prepare_managed_config(&mut managed).await.is_err(),
        "API-key mode must fail closed when the stored key is empty"
    );
    store.delete(API_KEY_ACCOUNT).unwrap();
    let unsupported_service = ClaudeAgentService::with_adapters(
        Arc::clone(&store),
        Some(state.install_root()),
        Arc::new(UnsupportedRuntime),
    );
    assert_eq!(
        unsupported_service
            .prepare_managed_config(&mut managed)
            .await
            .unwrap_err(),
        "ACP_AGENT_UNAVAILABLE: Claude Agent ACP requires Node.js 22 or newer."
    );
    let cli_service = ClaudeAgentService::with_adapters(
        Arc::clone(&store),
        Some(state.install_root()),
        Arc::new(SignedOutRuntime),
    );
    cli_service
        .set_auth_mode(ClaudeAuthMode::ClaudeCode)
        .unwrap();
    assert_eq!(
        cli_service
            .prepare_managed_config(&mut managed)
            .await
            .unwrap_err(),
        "ACP_CLAUDE_ACCOUNT_SIGNED_OUT: Claude Code CLI is not signed in. Run `claude auth login`, then retry."
    );
    let cli_store: Arc<dyn ClaudeCredentialStore> =
        Arc::new(InMemoryClaudeCredentialStore::default());
    let cli_service = ClaudeAgentService::with_adapters(
        cli_store,
        Some(state.install_root()),
        Arc::new(SupportedRuntime),
    );
    assert!(
        cli_service
            .prepare_managed_config(&mut managed)
            .await
            .unwrap(),
        "verified Claude Code CLI auth marks the managed config host-auth-ready"
    );

    let mut custom = AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("acp-registry:claude-acp".to_string()),
        name: "Custom wrapper".to_string(),
        command: "node".to_string(),
        args: vec!["/tmp/custom.js".to_string()],
        env: HashMap::new(),
        allow_terminal: false,
    };
    assert!(
        !service.prepare_managed_config(&mut custom).await.unwrap(),
        "custom configs must not claim host-managed authentication"
    );
    assert!(!custom.env.contains_key("ANTHROPIC_API_KEY"));
}

#[test]
fn system_state_dir_is_independent_of_the_acp_install_root_override() {
    let state = TempState::new();
    let override_install = state.state_dir.join("custom").join("acp-registry-binaries");
    let service = ClaudeAgentService::system(state.state_dir.clone(), override_install);
    assert_eq!(service.state_dir(), Some(state.state_dir.as_path()));
    assert_eq!(service.mode_file_path(), Some(state.mode_file()));
    let _ = std::fs::remove_dir_all(&state.state_dir);
}

#[tokio::test]
async fn system_profiles_and_removal_use_encrypted_lifecycle_store() {
    use crate::acp::cli_credential_lifecycle::{load_file, store_file, CliProvider};
    use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
    let state = TempState::new();
    let backend = Arc::new(MockBackend::new());
    let namespace = format!(
        "com.trellis-studio.app.claude-system-{}",
        uuid::Uuid::new_v4().simple()
    );
    let _guard = install_test_backend(
        &namespace,
        Arc::clone(&backend) as Arc<dyn CredentialBackend>,
    );
    let token = "SYNTHETIC_CLAUDE_SYSTEM_TOKEN_b2f7";
    store_file(
        CliProvider::Claude,
        "default",
        "credentials",
        format!(r#"{{"claudeAiOauth":{{"accessToken":"{token}"}}}}"#).as_bytes(),
    )
    .unwrap();
    let service = ClaudeAgentService::system(state.state_dir.clone(), state.install_root());
    let snapshot = service.profile_list().await.unwrap();
    let default = snapshot
        .profiles
        .iter()
        .find(|row| row.id == "default")
        .unwrap();
    assert_eq!(default.signed_in, Some(true));
    let default_dir = state.state_dir.join("claude-accounts").join("default");
    assert!(
        std::fs::symlink_metadata(default_dir.join(".credentials.json")).is_err(),
        "listing must not materialize a plaintext credential file"
    );

    let work = service.add_account("Work").unwrap();
    store_file(
        CliProvider::Claude,
        &work.id,
        "credentials",
        format!(r#"{{"claudeAiOauth":{{"accessToken":"{token}"}}}}"#).as_bytes(),
    )
    .unwrap();
    let snapshot = service.profile_list().await.unwrap();
    assert_eq!(
        snapshot
            .profiles
            .iter()
            .find(|row| row.id == work.id)
            .unwrap()
            .signed_in,
        Some(true)
    );
    service.remove_account(&work.id).await.unwrap();
    assert_eq!(
        load_file(CliProvider::Claude, &work.id, "credentials").unwrap(),
        None
    );
    assert!(!service.has_account(&work.id).unwrap());
    let _ = std::fs::remove_dir_all(&state.state_dir);
}
