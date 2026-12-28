//! GitHub connector probe: real host status from the user's `gh` CLI.
//!
//! The host's shared [`GithubService`] already owns `gh` executable resolution,
//! `gh auth status` parsing and its short inventory cache; this module maps
//! that auth status into the connector wire shape and never logs tokens.

use crate::github::{GithubAuthStatus, GithubError, GithubService};

use super::{ConnectorId, ConnectorState, ConnectorStatus};

/// The GitHub host the connector reports on.
pub(crate) const GITHUB_HOST: &str = "github.com";

/// Map the shared GitHub auth status to the connector status, without
/// touching the network or spawning a process. Pure so tests cover each state.
#[must_use]
pub(crate) fn status_from_auth(auth: &GithubAuthStatus) -> ConnectorStatus {
    let base = |state: ConnectorState| ConnectorStatus {
        id: ConnectorId::Github,
        name: ConnectorId::Github.display_name().to_string(),
        description: "通过本机 GitHub CLI（gh）读取与评审 Issue、PR、CI 与 Diff。".to_string(),
        state,
        connected: false,
        available: true,
        account: None,
        host: None,
        detail: None,
        login_command: None,
        guidance: None,
    };
    match auth {
        GithubAuthStatus::CliMissing => {
            let mut status = base(ConnectorState::NotInstalled);
            status.login_command = Some("gh auth login".to_string());
            status.guidance = Some(
                "未检测到 GitHub CLI（gh）。安装 gh 后运行 `gh auth login`，再点击刷新探测。"
                    .to_string(),
            );
            status
        }
        GithubAuthStatus::Unauthenticated {
            host,
            login_command,
        } => {
            let mut status = base(ConnectorState::NotConnected);
            status.host = Some(host.clone());
            status.login_command = Some(login_command.clone());
            status.guidance = Some(format!(
                "尚未登录 GitHub。运行 `{login_command}` 后点击刷新探测。"
            ));
            status
        }
        GithubAuthStatus::Connected {
            host,
            account,
            scopes,
            missing_scopes,
            fix_commands,
            ..
        } => {
            let mut status = base(ConnectorState::Connected);
            status.connected = true;
            status.host = Some(host.clone());
            status.account = Some(account.clone());
            if !scopes.is_empty() {
                status.detail = Some(format!("scopes: {}", scopes.join(", ")));
            }
            if !missing_scopes.is_empty() {
                let fix = fix_commands.first().cloned().unwrap_or_else(|| {
                    format!("gh auth refresh -h {host} -s {}", missing_scopes.join(","))
                });
                status.guidance = Some(format!(
                    "缺少 GitHub 权限：{}。可运行 `{fix}` 补齐后刷新探测。",
                    missing_scopes.join(", ")
                ));
                status.login_command = Some(fix);
            }
            status
        }
    }
}

fn status_from_error(error: &GithubError) -> ConnectorStatus {
    let mut status = ConnectorStatus {
        id: ConnectorId::Github,
        name: ConnectorId::Github.display_name().to_string(),
        description: "通过本机 GitHub CLI（gh）读取与评审 Issue、PR、CI 与 Diff。".to_string(),
        state: ConnectorState::NotConnected,
        connected: false,
        available: true,
        account: None,
        host: Some(GITHUB_HOST.to_string()),
        detail: None,
        login_command: Some("gh auth login".to_string()),
        guidance: Some("无法确认 GitHub 登录状态。请检查 gh CLI 后点击刷新探测。".to_string()),
    };
    if matches!(error, GithubError::CliMissing) {
        status.state = ConnectorState::NotInstalled;
        status.guidance = Some(
            "未检测到 GitHub CLI（gh）。安装 gh 后运行 `gh auth login`，再点击刷新探测。"
                .to_string(),
        );
    }
    status
}

/// Probe the host's GitHub CLI login through the shared service cache.
#[must_use]
pub(crate) fn probe(refresh: bool) -> ConnectorStatus {
    match GithubService::shared().connector_auth_status(GITHUB_HOST, refresh) {
        Ok(auth) => status_from_auth(&auth),
        Err(error) => {
            log::warn!("[connectors] github probe failed code={}", error.code());
            status_from_error(&error)
        }
    }
}
