//! Automatic fallback to the Windows system proxy for child processes.
//!
//! Go-based ACP agents (notably `agy.exe acp`) do not read the per-user
//! WinINet proxy settings from the registry; they only honour the standard
//! proxy environment variables. When the user enables a system proxy (for
//! example a local Clash/mihomo listener at `127.0.0.1:7890`) but no
//! `HTTP_PROXY`/`HTTPS_PROXY` is present in the host process environment,
//! those agents try to reach the network directly and time out after OAuth.
//!
//! This module reads the per-user Windows proxy configuration and applies it
//! as a *fallback* to a child `Command`:
//!
//! - An explicit proxy variable in the caller's env list, or a non-empty
//!   proxy variable already present in the host process environment, always
//!   wins; the fallback then does not touch any proxy variable.
//! - Otherwise the registry proxy is mapped onto `HTTP_PROXY`/`HTTPS_PROXY`
//!   (plus lowercase variants, and `ALL_PROXY`/`all_proxy` for SOCKS).
//! - Whenever a proxy is injected, `NO_PROXY`/`no_proxy` is merged with all
//!   existing bypass entries and forced to include loopback addresses, so the
//!   localhost OAuth callback can never be hijacked by the proxy.

use agent_client_protocol::schema::v1::EnvVariable;

/// Loopback entries every injected `NO_PROXY` must contain.
const REQUIRED_NO_PROXY: [&str; 4] = ["localhost", "127.0.0.1", "::1", "[::1]"];
/// Environment variables whose presence (case-insensitive, non-empty) means
/// the caller already configured a proxy explicitly.
const PROXY_ENV_NAMES: [&str; 3] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

/// Minimal `env` surface shared by the child command builders that may receive
/// the system-proxy fallback.
pub(crate) trait SystemProxyCommand {
    fn set_system_proxy_env(&mut self, name: &str, value: &str);
}

impl SystemProxyCommand for std::process::Command {
    fn set_system_proxy_env(&mut self, name: &str, value: &str) {
        self.env(name, value);
    }
}

impl SystemProxyCommand for tokio::process::Command {
    fn set_system_proxy_env(&mut self, name: &str, value: &str) {
        self.env(name, value);
    }
}

/// Parsed Windows system proxy settings, already normalised to environment
/// variable URL values.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct WindowsSystemProxy {
    pub http: Option<String>,
    pub https: Option<String>,
    pub all: Option<String>,
    /// Entries from the registry `ProxyOverride` value.
    pub bypass: Vec<String>,
}

impl WindowsSystemProxy {
    fn has_any_proxy(&self) -> bool {
        self.http.is_some() || self.https.is_some() || self.all.is_some()
    }
}

/// Pure parser for the registry `ProxyServer` string.
///
/// Accepts the common WinINet shapes:
/// - `host:port` (applies to HTTP and HTTPS, normalised to `http://host:port`)
/// - `http://host:port` (standalone URL, applies to HTTP and HTTPS)
/// - `http=host:port;https=host:port` (per-protocol map)
/// - `socks=host:port` / `socks5://host:port` (normalised to `socks5://`)
///
/// Empty entries and clearly invalid values are ignored. Returns `None` when
/// no usable proxy remains.
#[cfg(any(windows, test))]
pub(crate) fn parse_proxy_server(raw: &str) -> Option<WindowsSystemProxy> {
    let mut proxy = WindowsSystemProxy::default();
    for part in raw.split(';') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if let Some((key, value)) = part.split_once('=') {
            let key = key.trim().to_ascii_lowercase();
            let value = value.trim();
            match key.as_str() {
                "http" => {
                    if let Some(value) = normalize_proxy_url(value, "http") {
                        proxy.http = Some(value);
                    }
                }
                "https" => {
                    // WinINet's `https=` entry names the proxy used for HTTPS
                    // requests, which is normally a plain HTTP proxy.
                    if let Some(value) = normalize_proxy_url(value, "http") {
                        proxy.https = Some(value);
                    }
                }
                "socks" | "socks5" => {
                    if let Some(value) = normalize_proxy_url(value, "socks5") {
                        proxy.all = Some(value);
                    }
                }
                // Unrelated protocols (ftp, etc.) have no standard child env.
                _ => {}
            }
        } else {
            // Standalone host or URL: detect a SOCKS prefix, otherwise treat
            // it as an HTTP proxy for both HTTP and HTTPS.
            let lower = part.to_ascii_lowercase();
            if lower.starts_with("socks://")
                || lower.starts_with("socks5://")
                || lower.starts_with("socks4://")
            {
                if let Some(value) = normalize_proxy_url(part, "socks5") {
                    proxy.all = Some(value);
                }
            } else if let Some(value) = normalize_proxy_url(part, "http") {
                proxy.http = Some(value.clone());
                proxy.https = Some(value);
            }
        }
    }
    proxy.has_any_proxy().then_some(proxy)
}

/// Parse a registry `ProxyOverride` list (`;`-separated, occasionally `,`).
#[cfg(any(windows, test))]
fn parse_proxy_override(raw: &str) -> Vec<String> {
    let mut entries = Vec::new();
    for part in raw.split([';', ',']) {
        let entry = part.trim();
        if !entry.is_empty() && !entries.iter().any(|existing: &String| existing == entry) {
            entries.push(entry.to_string());
        }
    }
    entries
}

/// Validate and normalise one proxy endpoint to `scheme://host:port`.
#[cfg(any(windows, test))]
fn normalize_proxy_url(raw: &str, default_scheme: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty()
        || raw
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return None;
    }

    let (scheme, rest) = if let Some(index) = raw.find("://") {
        let scheme = raw[..index].to_ascii_lowercase();
        if !matches!(
            scheme.as_str(),
            "http" | "https" | "socks" | "socks5" | "socks4"
        ) {
            return None;
        }
        (scheme, &raw[index + 3..])
    } else {
        (default_scheme.to_string(), raw)
    };

    if rest.is_empty() || !valid_host_port(rest) {
        return None;
    }

    // Go's proxy environment handling understands socks5://, not socks://.
    let scheme = if scheme == "socks" { "socks5" } else { &scheme };
    Some(format!("{scheme}://{rest}"))
}

/// Check `host:port` (with optional bracketed IPv6 host) for obvious garbage.
#[cfg(any(windows, test))]
fn valid_host_port(value: &str) -> bool {
    if value.contains(['/', '?', '#', '@', ';']) {
        return false;
    }
    let (host, port) = if let Some(rest) = value.strip_prefix('[') {
        let Some(close) = rest.find(']') else {
            return false;
        };
        let host = &rest[..close];
        let after = &rest[close + 1..];
        let Some(port) = after.strip_prefix(':') else {
            return false;
        };
        let host_ok = !host.is_empty()
            && host
                .chars()
                .all(|ch| ch.is_ascii_hexdigit() || matches!(ch, ':' | '.' | '%'));
        (host_ok, port)
    } else {
        let Some((host, port)) = value.rsplit_once(':') else {
            return false;
        };
        let host_ok = !host.is_empty()
            && !host.contains([':', '[', ']'])
            && host
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'));
        (host_ok, port)
    };
    if !host {
        return false;
    }
    !port.is_empty()
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port
            .parse::<u16>()
            .ok()
            .is_some_and(|port| port != 0)
}

/// Pure mapping of the three registry values to parsed proxy settings.
#[cfg(any(windows, test))]
fn parse_registry_values(
    proxy_enable: u32,
    proxy_server: Option<&str>,
    proxy_override: Option<&str>,
) -> Option<WindowsSystemProxy> {
    if proxy_enable == 0 {
        return None;
    }
    let mut proxy = parse_proxy_server(proxy_server?)?;
    proxy.bypass = parse_proxy_override(proxy_override.unwrap_or_default());
    Some(proxy)
}

/// Read the current user's Windows system proxy settings.
///
/// Returns `None` when the platform is not Windows, `ProxyEnable` is off, or
/// no valid `ProxyServer` value is configured.
#[cfg(target_os = "windows")]
pub(crate) fn read_windows_system_proxy() -> Option<WindowsSystemProxy> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    let enabled = key.get_value::<u32, _>("ProxyEnable").unwrap_or(0);
    let server = key.get_value::<String, _>("ProxyServer").ok();
    let override_list = key.get_value::<String, _>("ProxyOverride").ok();
    parse_registry_values(enabled, server.as_deref(), override_list.as_deref())
}

/// Non-Windows platforms have no registry system proxy to mirror.
#[cfg(not(target_os = "windows"))]
pub(crate) fn read_windows_system_proxy() -> Option<WindowsSystemProxy> {
    None
}

/// Apply the Windows system proxy as a fallback for an ACP/CLI child command.
///
/// `explicit_env` is the env list the caller is attaching to the command.
/// Existing non-empty proxy variables (in that list or the host process
/// environment, case-insensitive) disable the fallback completely.
pub(crate) fn apply_system_proxy_fallback<C: SystemProxyCommand + ?Sized>(
    command: &mut C,
    explicit_env: &[EnvVariable],
) {
    let process_env: Vec<(String, String)> = std::env::vars_os()
        .filter_map(|(key, value)| {
            Some((key.into_string().ok()?, value.into_string().ok()?))
        })
        .collect();
    apply_system_proxy_fallback_with(
        command,
        explicit_env,
        &process_env,
        read_windows_system_proxy(),
    );
}

/// Testable core of [`apply_system_proxy_fallback`] taking the host env
/// snapshot and parsed proxy explicitly.
///
/// Returns whether a proxy was injected.
pub(crate) fn apply_system_proxy_fallback_with<C: SystemProxyCommand + ?Sized>(
    command: &mut C,
    explicit_env: &[EnvVariable],
    process_env: &[(String, String)],
    proxy: Option<WindowsSystemProxy>,
) -> bool {
    if explicit_env_has_proxy(explicit_env) || process_env_has_proxy(process_env) {
        return false;
    }
    let Some(proxy) = proxy.filter(WindowsSystemProxy::has_any_proxy) else {
        return false;
    };

    if let Some(http) = &proxy.http {
        command.set_system_proxy_env("HTTP_PROXY", http);
        command.set_system_proxy_env("http_proxy", http);
    }
    if let Some(https) = &proxy.https {
        command.set_system_proxy_env("HTTPS_PROXY", https);
        command.set_system_proxy_env("https_proxy", https);
    }
    if let Some(all) = &proxy.all {
        command.set_system_proxy_env("ALL_PROXY", all);
        command.set_system_proxy_env("all_proxy", all);
    }

    let no_proxy = merged_no_proxy(explicit_env, process_env, &proxy.bypass);
    command.set_system_proxy_env("NO_PROXY", &no_proxy);
    command.set_system_proxy_env("no_proxy", &no_proxy);
    true
}

fn is_proxy_env_name(name: &str) -> bool {
    PROXY_ENV_NAMES
        .iter()
        .any(|candidate| name.eq_ignore_ascii_case(candidate))
}

fn explicit_env_has_proxy(explicit_env: &[EnvVariable]) -> bool {
    explicit_env
        .iter()
        .any(|var| is_proxy_env_name(&var.name) && !var.value.trim().is_empty())
}

fn process_env_has_proxy(process_env: &[(String, String)]) -> bool {
    process_env
        .iter()
        .any(|(name, value)| is_proxy_env_name(name) && !value.trim().is_empty())
}

fn push_no_proxy_entries(entries: &mut Vec<String>, raw: &str) {
    for part in raw.split([',', ';']) {
        let entry = part.trim();
        if !entry.is_empty() && !entries.iter().any(|existing| existing == entry) {
            entries.push(entry.to_string());
        }
    }
}

/// Merge every existing `NO_PROXY`/`no_proxy` source with the registry
/// `ProxyOverride` entries and force the loopback entries in.
fn merged_no_proxy(
    explicit_env: &[EnvVariable],
    process_env: &[(String, String)],
    bypass: &[String],
) -> String {
    let mut entries = Vec::new();
    for (name, value) in process_env {
        if name.eq_ignore_ascii_case("NO_PROXY") || name.eq_ignore_ascii_case("no_proxy") {
            push_no_proxy_entries(&mut entries, value);
        }
    }
    for var in explicit_env {
        if var.name.eq_ignore_ascii_case("NO_PROXY") || var.name.eq_ignore_ascii_case("no_proxy") {
            push_no_proxy_entries(&mut entries, &var.value);
        }
    }
    for entry in bypass {
        push_no_proxy_entries(&mut entries, entry);
    }
    for required in REQUIRED_NO_PROXY {
        if !entries.iter().any(|entry| entry == required) {
            entries.push(required.to_string());
        }
    }
    entries.join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command_env_entries(command: &std::process::Command) -> Vec<(String, String)> {
        command
            .get_envs()
            .filter_map(|(key, value)| {
                Some((
                    key.to_string_lossy().into_owned(),
                    value?.to_string_lossy().into_owned(),
                ))
            })
            .collect()
    }

    fn matching_env_values(command: &std::process::Command, name: &str) -> Vec<String> {
        command_env_entries(command)
            .into_iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value)
            .collect()
    }

    fn keys(command: &std::process::Command) -> Vec<String> {
        command_env_entries(command)
            .into_iter()
            .map(|(key, _)| key.to_ascii_lowercase())
            .collect()
    }

    fn test_proxy() -> WindowsSystemProxy {
        parse_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891").unwrap()
    }

    fn assert_env_equals(command: &std::process::Command, name: &str, expected: &str) {
        let entries: Vec<(String, String)> = command_env_entries(command)
            .into_iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name))
            .collect();
        assert!(!entries.is_empty(), "{name} was not set");
        for (key, value) in &entries {
            assert_eq!(value, expected, "{key} has the wrong value");
        }
        if !cfg!(target_os = "windows") {
            // Case-sensitive platforms keep both spellings side by side.
            assert!(entries.iter().any(|(key, _)| key == name));
            assert!(entries
                .iter()
                .any(|(key, _)| key == &name.to_ascii_lowercase()));
        }
    }

    #[test]
    fn parses_bare_host_port_as_http_for_http_and_https() {
        let proxy = parse_proxy_server("127.0.0.1:7890").unwrap();
        assert_eq!(proxy.http.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(proxy.https.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(proxy.all, None);
    }

    #[test]
    fn parses_standalone_http_url_as_http_for_http_and_https() {
        let proxy = parse_proxy_server("http://127.0.0.1:7890").unwrap();
        assert_eq!(proxy.http.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(proxy.https.as_deref(), Some("http://127.0.0.1:7890"));
    }

    #[test]
    fn parses_per_protocol_http_https_map() {
        let proxy = parse_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891").unwrap();
        assert_eq!(proxy.http.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(proxy.https.as_deref(), Some("http://127.0.0.1:7891"));
        assert_eq!(proxy.all, None);
    }

    #[test]
    fn parses_socks_only_as_all_proxy_with_socks5_scheme() {
        let proxy = parse_proxy_server("socks=127.0.0.1:7891").unwrap();
        assert_eq!(proxy.http, None);
        assert_eq!(proxy.https, None);
        assert_eq!(proxy.all.as_deref(), Some("socks5://127.0.0.1:7891"));
    }

    #[test]
    fn ignored_disabled_registry_proxy() {
        assert!(parse_registry_values(
            0,
            Some("127.0.0.1:7890"),
            Some("*.local")
        )
        .is_none());
        let enabled = parse_registry_values(
            1,
            Some("127.0.0.1:7890"),
            Some("*.local;<local>"),
        )
        .unwrap();
        assert_eq!(enabled.bypass, vec!["*.local", "<local>"]);
    }

    #[test]
    fn ignores_empty_and_dirty_proxy_values() {
        assert!(parse_proxy_server("").is_none());
        assert!(parse_proxy_server("   ").is_none());
        assert!(parse_proxy_server("http=;https=").is_none());
        assert!(parse_proxy_server("not a proxy").is_none());
        assert!(parse_proxy_server("http=127.0.0.1:notaport").is_none());
        assert!(parse_proxy_server("http=127.0.0.1:99999").is_none());
        assert!(parse_proxy_server("ftp=127.0.0.1:21").is_none());
        assert!(parse_proxy_server("javascript://evil:80").is_none());
        // A dirty sibling does not poison the valid entry.
        let mixed = parse_proxy_server("http=127.0.0.1:7890;https=bad value").unwrap();
        assert_eq!(mixed.http.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(mixed.https, None);
    }

    #[test]
    fn explicit_https_proxy_is_never_overridden() {
        let mut command = std::process::Command::new("fake-agent");
        let explicit = [EnvVariable::new("HTTPS_PROXY", "http://corp-proxy:8080")];
        let injected = apply_system_proxy_fallback_with(
            &mut command,
            &explicit,
            &[],
            Some(test_proxy()),
        );
        assert!(!injected);
        assert!(command_env_entries(&command).is_empty());
    }

    #[test]
    fn inherited_proxy_variables_block_the_fallback_case_insensitively() {
        for name in ["http_proxy", "Https_Proxy", "ALL_PROXY"] {
            let mut command = std::process::Command::new("fake-agent");
            let process_env = vec![(name.to_string(), "http://existing:1234".to_string())];
            let injected = apply_system_proxy_fallback_with(
                &mut command,
                &[],
                &process_env,
                Some(test_proxy()),
            );
            assert!(!injected, "{name} should block fallback");
            assert!(command_env_entries(&command).is_empty());
        }
    }

    #[test]
    fn empty_explicit_proxy_does_not_block_the_fallback() {
        let mut command = std::process::Command::new("fake-agent");
        let explicit = [EnvVariable::new("HTTP_PROXY", "")];
        let injected = apply_system_proxy_fallback_with(
            &mut command,
            &explicit,
            &[],
            Some(test_proxy()),
        );
        assert!(injected);
        assert_env_equals(&command, "HTTP_PROXY", "http://127.0.0.1:7890");
    }

    #[test]
    fn injection_writes_upper_and_lower_proxy_variables() {
        let mut command = std::process::Command::new("fake-agent");
        let injected = apply_system_proxy_fallback_with(
            &mut command,
            &[],
            &[],
            Some(test_proxy()),
        );
        assert!(injected);
        assert_env_equals(&command, "HTTP_PROXY", "http://127.0.0.1:7890");
        assert_env_equals(&command, "HTTPS_PROXY", "http://127.0.0.1:7891");
        let keys = keys(&command);
        for expected in ["http_proxy", "https_proxy", "no_proxy"] {
            assert!(keys.iter().any(|key| key == expected), "{expected} missing");
        }
        assert_req_loopback(&matching_env_values(&command, "NO_PROXY"));
    }

    #[test]
    fn socks_only_injection_writes_all_proxy() {
        let proxy = parse_proxy_server("socks=127.0.0.1:7891").unwrap();
        let mut command = std::process::Command::new("fake-agent");
        assert!(apply_system_proxy_fallback_with(
            &mut command,
            &[],
            &[],
            Some(proxy)
        ));
        assert_env_equals(&command, "ALL_PROXY", "socks5://127.0.0.1:7891");
        assert!(matching_env_values(&command, "HTTP_PROXY").is_empty());
        assert!(matching_env_values(&command, "HTTPS_PROXY").is_empty());
        assert_req_loopback(&matching_env_values(&command, "NO_PROXY"));
    }

    fn assert_req_loopback(values: &[String]) {
        assert!(!values.is_empty(), "NO_PROXY was not set");
        for value in values {
            let entries: Vec<&str> = value.split(',').collect();
            for required in REQUIRED_NO_PROXY {
                assert!(
                    entries.contains(&required),
                    "NO_PROXY {value:?} missing {required}"
                );
            }
        }
    }

    #[test]
    fn injection_merges_existing_no_proxy_and_bypass_entries() {
        let mut proxy = test_proxy();
        proxy.bypass = vec!["*.corp.local".to_string(), "<local>".to_string()];
        let process_env = vec![
            (
                "NO_PROXY".to_string(),
                "corp.internal, .example.com".to_string(),
            ),
            ("no_proxy".to_string(), "localhost".to_string()),
        ];
        let explicit = [EnvVariable::new("NO_PROXY", "explicit.local")];

        let mut command = std::process::Command::new("fake-agent");
        assert!(apply_system_proxy_fallback_with(
            &mut command,
            &explicit,
            &process_env,
            Some(proxy)
        ));

        let no_proxy_values = matching_env_values(&command, "NO_PROXY");
        assert_req_loopback(&no_proxy_values);
        for value in no_proxy_values {
            let entries: Vec<&str> = value.split(',').collect();
            for kept in [
                "corp.internal",
                ".example.com",
                "explicit.local",
                "*.corp.local",
                "<local>",
            ] {
                assert!(entries.contains(&kept), "NO_PROXY {value:?} dropped {kept}");
            }
        }
    }

    #[test]
    fn no_proxy_is_not_written_when_system_proxy_is_disabled() {
        let mut command = std::process::Command::new("fake-agent");
        let injected =
            apply_system_proxy_fallback_with(&mut command, &[], &[], None);
        assert!(!injected);
        assert!(command_env_entries(&command).is_empty());
    }
}
