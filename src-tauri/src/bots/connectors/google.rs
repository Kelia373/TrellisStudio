//! Google / Gmail connector probe.
//!
//! The host honestly reports `not_connected` unless it finds a valid local
//! login: the `gog` Google CLI with a signed-in account, or a Trellis Google
//! OAuth credential file holding a usable token (a refresh token, or an
//! unexpired access token). No token value is ever logged or returned over the
//! wire; only the account email and which source matched.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::{ConnectorId, ConnectorState, ConnectorStatus};

/// Longest a `gog` probe may run before it is killed.
const GOG_TIMEOUT: Duration = Duration::from_secs(10);
const GOG_POLL_INTERVAL: Duration = Duration::from_millis(40);
/// A valid OAuth credential found on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GoogleCredential {
    pub email: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct GogProbe {
    pub installed: bool,
    pub account: Option<String>,
    /// Redacted error reason when the CLI exited non-zero. Never carries the
    /// raw output (which might include an email or a token).
    pub error: Option<String>,
}

fn string_field(value: &Value, keys: &[&str]) -> Option<String> {
    let object = value.as_object()?;
    for key in keys {
        if let Some(found) = object.get(*key).and_then(Value::as_str) {
            let trimmed = found.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn email_like(value: &str) -> bool {
    let trimmed = value.trim();
    let Some((local, domain)) = trimmed.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && domain.contains('.')
        && !domain.contains('@')
        && !trimmed.chars().any(char::is_whitespace)
}

fn direct_email(value: &Value) -> Option<String> {
    let candidate = string_field(
        value,
        &[
            "email",
            "account",
            "user",
            "account_email",
            "accountEmail",
            "username",
        ],
    )?;
    email_like(&candidate).then_some(candidate)
}

fn find_email(value: &Value) -> Option<String> {
    match value {
        Value::Object(object) => {
            if let Some(email) = direct_email(value) {
                return Some(email);
            }
            for child in object.values() {
                if let Some(email) = find_email(child) {
                    return Some(email);
                }
            }
            None
        }
        Value::Array(items) => items.iter().find_map(find_email),
        Value::String(text) => email_like(text).then(|| text.trim().to_string()),
        _ => None,
    }
}

fn expiry_unix(object: &serde_json::Map<String, Value>) -> Option<i64> {
    for key in [
        "expiry",
        "expires_at",
        "expiresAt",
        "expires",
        "expiry_date",
        "expiration",
    ] {
        let Some(raw) = object.get(key) else {
            continue;
        };
        if let Some(number) = raw.as_i64() {
            // Milliseconds are normalized to seconds.
            return Some(if number > 100_000_000_000 {
                number / 1000
            } else {
                number
            });
        }
        if let Some(text) = raw.as_str() {
            let trimmed = text.trim();
            if let Ok(number) = trimmed.parse::<i64>() {
                return Some(if number > 100_000_000_000 {
                    number / 1000
                } else {
                    number
                });
            }
            if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(trimmed) {
                return Some(parsed.timestamp());
            }
        }
    }
    None
}

fn token_field(object: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    keys.iter().any(|key| {
        object
            .get(*key)
            .and_then(Value::as_str)
            .is_some_and(|token| !token.trim().is_empty())
    })
}

fn credential_in_value(value: &Value, now_unix: i64) -> Option<GoogleCredential> {
    match value {
        Value::Object(object) => {
            let refresh = token_field(object, &["refresh_token", "refreshToken"]);
            let access = token_field(
                object,
                &["access_token", "accessToken", "id_token", "idToken"],
            );
            if refresh || access {
                let expired = if refresh {
                    false
                } else {
                    expiry_unix(object).is_some_and(|expiry| expiry <= now_unix)
                };
                if !expired {
                    return Some(GoogleCredential {
                        email: direct_email(value).or_else(|| find_email(value)),
                    });
                }
            }
            let owner_email = direct_email(value);
            for child in object.values() {
                if let Some(mut found) = credential_in_value(child, now_unix) {
                    if found.email.is_none() {
                        found.email = owner_email.clone();
                    }
                    return Some(found);
                }
            }
            None
        }
        Value::Array(items) => items
            .iter()
            .find_map(|item| credential_in_value(item, now_unix)),
        _ => None,
    }
}

/// Parse a Google OAuth credential file. Returns `None` for a client-secret
/// file (no token), an expired access-only token, or malformed JSON.
#[must_use]
pub(crate) fn parse_google_credentials(raw: &str, now_unix: i64) -> Option<GoogleCredential> {
    let value: Value = serde_json::from_str(raw).ok()?;
    credential_in_value(&value, now_unix)
}

/// Parse `gog auth status` / `gog auth list` output (text or JSON) into the
/// signed-in account email. Honest `None` when no account is signed in.
#[must_use]
pub(crate) fn parse_gog_auth_output(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            return find_email(&value);
        }
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("not logged in")
        || lower.contains("no account")
        || lower.contains("not authenticated")
        || lower.contains("no token")
    {
        return None;
    }
    trimmed
        .split(|character: char| {
            character.is_whitespace()
                || matches!(
                    character,
                    ',' | ';' | '(' | ')' | '[' | ']' | '{' | '}' | '"' | '\''
                )
        })
        .map(|token| {
            token.trim_matches(|character: char| matches!(character, ':' | '<' | '>' | '.'))
        })
        .find_map(|token| email_like(token).then(|| token.to_string()))
}

fn drain_pipe<R: Read + Send + 'static>(reader: Option<R>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        if let Some(mut reader) = reader {
            let _ = reader.read_to_end(&mut buffer);
        }
        buffer
    })
}

fn run_with_timeout(program: &Path, args: &[&str]) -> std::io::Result<std::process::Output> {
    let mut command = Command::new(program);
    crate::process_util::background_command_hygiene(&mut command);
    let mut child = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout_reader = drain_pipe(child.stdout.take());
    let stderr_reader = drain_pipe(child.stderr.take());
    let deadline = Instant::now() + GOG_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(GOG_POLL_INTERVAL),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "gog did not exit in time",
                ));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        }
    };
    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn resolve_gog() -> Option<PathBuf> {
    let path = crate::acp::config::runtime_resolution_path();
    if path.trim().is_empty() {
        return None;
    }
    crate::acp::config::resolve_runtime_executable("gog", &path)
}

/// Interpret one `gog` invocation. A failed exit never yields an account —
/// even if its output happens to contain an email-like string — and instead
/// returns a redacted failure reason. Only a successful exit parses stdout.
pub(crate) fn parse_gog_result(
    success: bool,
    stdout: &str,
    stderr: &str,
) -> Result<Option<String>, String> {
    if success {
        return Ok(parse_gog_auth_output(stdout));
    }
    // Never echo arbitrary CLI output (including JSON, short tokens or account names).
    let reason = if stderr.contains("invalid_grant") {
        "Google 授权无效或已撤销"
    } else if stderr.contains("permission denied") {
        "gog 无权访问本地凭据"
    } else {
        "gog 命令以非零状态退出"
    };
    Err(reason.to_owned())
}

fn probe_gog() -> GogProbe {
    let Some(gog) = resolve_gog() else {
        return GogProbe::default();
    };
    let mut account = None;
    let mut failure = None;
    for args in [["auth", "status"], ["auth", "list"]] {
        match run_with_timeout(&gog, &args) {
            Ok(output) => {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                match parse_gog_result(output.status.success(), &stdout, &stderr) {
                    Ok(Some(email)) => {
                        account = Some(email);
                        failure = None;
                        break;
                    }
                    Ok(None) => {}
                    Err(reason) => {
                        failure = Some(reason);
                    }
                }
            }
            Err(error) => {
                failure = Some(format!("gog 无法完成探测 ({:?})", error.kind()));
            }
        }
    }
    GogProbe {
        installed: true,
        error: if account.is_some() { None } else { failure },
        account,
    }
}

fn credential_candidates(app_data: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(dir) = app_data {
        paths.push(dir.join("google-oauth.json"));
        paths.push(dir.join("google_credentials.json"));
        paths.push(dir.join("connectors").join("google.json"));
        paths.push(dir.join("secrets").join("google-oauth.json"));
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    if let Some(home) = home {
        paths.push(
            home.join(".config")
                .join("trellis")
                .join("google-oauth.json"),
        );
        paths.push(home.join(".config").join("gog").join("auth.json"));
        paths.push(home.join(".config").join("gogcli").join("credentials.json"));
        paths.push(home.join(".gog").join("auth.json"));
        paths.push(home.join(".gog").join("credentials.json"));
    }
    paths
}

#[derive(Debug, Default)]
struct CredentialProbe {
    valid: Option<GoogleCredential>,
    invalid_file_seen: bool,
}

fn probe_credentials(app_data: Option<&Path>, now_unix: i64) -> CredentialProbe {
    let mut probe = CredentialProbe::default();
    for path in credential_candidates(app_data) {
        if !path.is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            probe.invalid_file_seen = true;
            continue;
        };
        match parse_google_credentials(&raw, now_unix) {
            Some(credential) => {
                probe.valid = Some(credential);
                return probe;
            }
            None => probe.invalid_file_seen = true,
        }
    }
    probe
}

/// Probe the host's Google / Gmail login honestly.
#[must_use]
pub(crate) fn probe(app_data: Option<&Path>) -> ConnectorStatus {
    let now_unix = chrono::Utc::now().timestamp();
    let gog = probe_gog();
    let credentials = probe_credentials(app_data, now_unix);
    let connected = gog.account.is_some() || credentials.valid.is_some();
    let account = gog.account.clone().or_else(|| {
        credentials
            .valid
            .as_ref()
            .and_then(|item| item.email.clone())
    });
    let detail = if gog.account.is_some() {
        Some("Google CLI (gog)".to_string())
    } else if credentials.valid.is_some() {
        Some("Trellis Google OAuth 凭据".to_string())
    } else {
        None
    };
    let guidance = if connected {
        None
    } else if let Some(reason) = gog.error.as_deref() {
        Some(format!(
            "gog CLI 校验失败：{reason}。请检查登录态或运行 `gog auth login` 后点击刷新探测。"
        ))
    } else if gog.installed && credentials.invalid_file_seen {
        Some(
            "检测到 gog CLI 与无效的 Google OAuth 凭据；请重新运行 `gog auth login` 后点击刷新探测。"
                .to_string(),
        )
    } else if gog.installed {
        Some(
            "已检测到 gog CLI，但尚未登录 Google 账号；运行 `gog auth login` 后点击刷新探测。"
                .to_string(),
        )
    } else if credentials.invalid_file_seen {
        Some(
            "检测到 Google OAuth 凭据文件，但登录态无效或已过期；请重新授权后点击刷新探测。"
                .to_string(),
        )
    } else {
        Some(
            "尚未配置 Google / Gmail 登录：安装 Google CLI（gog）并运行 `gog auth login`，或在 Trellis 数据目录写入有效的 Google OAuth 凭据文件（google-oauth.json / google_credentials.json）后点击刷新探测。"
                .to_string(),
        )
    };
    ConnectorStatus {
        id: ConnectorId::Google,
        name: ConnectorId::Google.display_name().to_string(),
        description:
            "通过本机 Google CLI（gog）或 Trellis Google OAuth 凭据访问 Gmail 与 Google 服务。"
                .to_string(),
        state: if connected {
            ConnectorState::Connected
        } else {
            ConnectorState::NotConnected
        },
        connected,
        available: true,
        account,
        host: None,
        detail,
        login_command: if connected {
            None
        } else {
            Some("gog auth login".to_string())
        },
        guidance,
    }
}
