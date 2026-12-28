//! Connector probes, persisted bot bindings and runtime prompt injection.

use std::fs;

use crate::github::{parse_auth_json, parse_auth_text, GithubAuthStatus, GithubTokenSource};

use super::github::status_from_auth;
use super::google::{parse_gog_auth_output, parse_gog_result, parse_google_credentials};
use super::{cached_probe, ProbeCache};
use super::{
    config_path, load, load_for_session, prompt_section_with_statuses, render_prompt_section, save,
    BotConnectorBinding, BotConnectorsConfig, ConnectorId, ConnectorState, ConnectorStatus,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::Duration;

fn google_status(connected: bool, account: Option<&str>) -> ConnectorStatus {
    ConnectorStatus {
        id: ConnectorId::Google,
        name: ConnectorId::Google.display_name().to_string(),
        description: String::new(),
        state: if connected {
            ConnectorState::Connected
        } else {
            ConnectorState::NotConnected
        },
        connected,
        available: true,
        account: account.map(str::to_string),
        host: None,
        detail: None,
        login_command: None,
        guidance: None,
    }
}

#[test]
fn github_auth_json_parses_the_active_account_for_connector_status() {
    let stdout = br#"{
      "hosts": {
        "github.com": [
          {
            "state": "success",
            "active": true,
            "login": "octo",
            "tokenSource": "keyring",
            "scopes": "repo,read:org"
          }
        ]
      }
    }"#;
    let inventory = parse_auth_json(stdout).expect("auth json");
    let status = status_from_auth(&inventory.status_for("github.com"));
    assert_eq!(status.state, ConnectorState::Connected);
    assert!(status.connected);
    assert!(status.available);
    assert_eq!(status.account.as_deref(), Some("octo"));
    assert_eq!(status.host.as_deref(), Some("github.com"));
    assert!(status.login_command.is_none());
    assert!(status.guidance.is_none());
}

#[test]
fn github_auth_text_parses_and_maps_unauthenticated_and_missing_cli() {
    let report = "\
github.com
  ✓ Logged in to github.com account octo (keyring)
  - Active account: true
  - Token scopes: 'repo', 'read:org'
";
    let inventory = parse_auth_text(report);
    match inventory.status_for("github.com") {
        GithubAuthStatus::Connected {
            host,
            account,
            scopes,
            token_source,
            missing_scopes,
            ..
        } => {
            assert_eq!(host, "github.com");
            assert_eq!(account, "octo");
            assert_eq!(scopes, vec!["repo", "read:org"]);
            assert_eq!(token_source, GithubTokenSource::Keyring);
            assert!(missing_scopes.is_empty());
        }
        other => panic!("expected connected, got {other:?}"),
    }

    let signed_out = status_from_auth(&GithubAuthStatus::Unauthenticated {
        host: "github.com".into(),
        login_command: "gh auth login --hostname github.com".into(),
    });
    assert_eq!(signed_out.state, ConnectorState::NotConnected);
    assert!(!signed_out.connected);
    assert_eq!(
        signed_out.login_command.as_deref(),
        Some("gh auth login --hostname github.com")
    );
    assert!(signed_out.guidance.is_some());

    let missing = status_from_auth(&GithubAuthStatus::CliMissing);
    assert_eq!(missing.state, ConnectorState::NotInstalled);
    assert!(!missing.connected);
    assert_eq!(missing.login_command.as_deref(), Some("gh auth login"));
}

#[test]
fn github_connected_with_missing_scopes_carries_the_refresh_fix() {
    let status = status_from_auth(&GithubAuthStatus::Connected {
        host: "github.com".into(),
        account: "octo".into(),
        scopes: vec!["repo".into()],
        token_source: GithubTokenSource::Keyring,
        missing_scopes: vec!["read:org".into()],
        fix_commands: vec!["gh auth refresh -h github.com -s read:org".into()],
    });
    assert!(status.connected);
    assert_eq!(
        status.login_command.as_deref(),
        Some("gh auth refresh -h github.com -s read:org")
    );
    assert!(status.guidance.unwrap_or_default().contains("read:org"));
}

#[test]
fn google_credentials_parse_refresh_tokens_emails_and_reject_expired_or_client_files() {
    let now = 1_800_000_000;
    let valid = r#"{
      "email": "owner@gmail.com",
      "refresh_token": "refresh-value",
      "access_token": "access-value",
      "expiry": 1700000000
    }"#;
    let parsed = parse_google_credentials(valid, now).expect("refresh token keeps login valid");
    assert_eq!(parsed.email.as_deref(), Some("owner@gmail.com"));

    let unexpired_access = r#"{
      "tokens": { "accessToken": "access-value", "expiresAt": 1800000600 },
      "account": "owner@gmail.com"
    }"#;
    let parsed = parse_google_credentials(unexpired_access, now).expect("unexpired access");
    assert_eq!(parsed.email.as_deref(), Some("owner@gmail.com"));

    let expired_access = r#"{
      "access_token": "access-value",
      "expires_at": 1700000000,
      "email": "owner@gmail.com"
    }"#;
    assert!(parse_google_credentials(expired_access, now).is_none());
    assert!(parse_google_credentials(r#"{"installed": {"client_id": "x"}}"#, now).is_none());
    assert!(parse_google_credentials("not json", now).is_none());
}

#[test]
fn gog_auth_output_parses_text_and_json_and_reports_signed_out() {
    assert_eq!(
        parse_gog_auth_output("Logged in as owner@gmail.com\n").as_deref(),
        Some("owner@gmail.com")
    );
    assert_eq!(
        parse_gog_auth_output(r#"{"accounts":[{"email":"owner@gmail.com"}]}"#).as_deref(),
        Some("owner@gmail.com")
    );
    assert!(parse_gog_auth_output("Not logged in. Run `gog auth login`.").is_none());
    assert!(parse_gog_auth_output("").is_none());
}

#[test]
fn gog_nonzero_exit_never_yields_an_account_and_redacts_error_reason() {
    let failed = parse_gog_result(
        false,
        "Logged in as owner@gmail.com\n",
        "Error: token eyJhbGciOiJIUzI1NiJ9_abcdefghijklmnopqrstuvwxyz0123456789 rejected for owner@gmail.com",
    )
    .expect_err("nonzero exit is not a login");
    assert!(!failed.contains("owner@gmail.com"), "{failed}");
    assert!(!failed.contains("eyJhbGciOiJIUzI1NiJ9"), "{failed}");
    assert!(failed.contains("非零"), "{failed}");
    let reason = parse_gog_result(false, "", r#"{"token":"abc","error":"invalid_grant"}"#)
        .unwrap_err();
    assert_eq!(reason, "Google 授权无效或已撤销");

    let succeeded = parse_gog_result(true, "owner@gmail.com\n", "warning only")
        .expect("zero exit parses stdout");
    assert_eq!(succeeded.as_deref(), Some("owner@gmail.com"));
    assert!(parse_gog_result(false, "owner@gmail.com", "").is_err());
}

#[test]
fn connector_bindings_round_trip_and_normalize() {
    let dir = tempfile::tempdir().unwrap();
    let missing = load(dir.path()).unwrap();
    assert_eq!(missing, BotConnectorsConfig::default());
    assert!(!config_path(dir.path()).exists());

    let config = BotConnectorsConfig {
        github: BotConnectorBinding {
            enabled: true,
            repos: vec![
                " owner/repo ".into(),
                "".into(),
                "OWNER/REPO".into(),
                "other/project".into(),
            ],
            account: None,
        },
        google: BotConnectorBinding {
            enabled: true,
            repos: Vec::new(),
            account: Some(" owner@gmail.com ".into()),
        },
        composio: Default::default(),
    };
    let saved = save(dir.path(), config).unwrap();
    assert_eq!(saved.github.repos, vec!["owner/repo", "other/project"]);
    assert_eq!(saved.google.account.as_deref(), Some("owner@gmail.com"));
    assert!(config_path(dir.path()).is_file());
    assert_eq!(load(dir.path()).unwrap(), saved);
    assert!(saved.any_enabled());

    let raw: serde_json::Value =
        serde_json::from_slice(&fs::read(config_path(dir.path())).unwrap()).unwrap();
    assert_eq!(raw["github"]["enabled"], true);
    assert_eq!(raw["github"]["repos"][0], "owner/repo");
    assert_eq!(raw["google"]["account"], "owner@gmail.com");

    let bad = BotConnectorsConfig {
        github: BotConnectorBinding {
            enabled: true,
            repos: vec!["bad\nname".into()],
            account: None,
        },
        google: Default::default(),
        composio: Default::default(),
    };
    assert_eq!(
        save(dir.path(), bad).unwrap_err().code(),
        "BOT_INVALID_INPUT"
    );
}

#[test]
fn runtime_prompt_section_injects_enabled_connectors_status_and_rules() {
    let dir = tempfile::tempdir().unwrap();
    let config = BotConnectorsConfig {
        github: BotConnectorBinding {
            enabled: true,
            repos: vec!["Kelia373/TrellisStudio".into()],
            account: None,
        },
        google: BotConnectorBinding {
            enabled: true,
            repos: Vec::new(),
            account: Some("owner@gmail.com".into()),
        },
        composio: Default::default(),
    };
    save(dir.path(), config.clone()).unwrap();
    let github = status_from_auth(&GithubAuthStatus::Connected {
        host: "github.com".into(),
        account: "octo".into(),
        scopes: vec!["repo".into()],
        token_source: GithubTokenSource::Keyring,
        missing_scopes: Vec::new(),
        fix_commands: Vec::new(),
    });
    let statuses = vec![github, google_status(true, Some("owner@gmail.com"))];
    let rendered = prompt_section_with_statuses(dir.path(), &statuses).expect("prompt section");
    assert!(rendered.starts_with("# Connectors"));
    assert!(rendered.contains("## GitHub"));
    assert!(rendered.contains("connected as octo on github.com"));
    assert!(rendered.contains("Kelia373/TrellisStudio"));
    assert!(rendered.contains("gh pr diff"));
    assert!(rendered.contains("gh run view --log"));
    assert!(rendered.contains("## Google / Gmail"));
    assert!(rendered.contains("connected as owner@gmail.com"));
    assert!(rendered.contains("Gmail messages"));
    assert!(!rendered.contains("refresh-value"));

    let disabled = BotConnectorsConfig::default();
    assert!(render_prompt_section(&disabled, &statuses).is_none());
    let cleared = save(dir.path(), disabled).unwrap();
    assert!(!cleared.any_enabled());
    assert!(prompt_section_with_statuses(dir.path(), &statuses).is_none());
    assert!(!load_for_session(dir.path()).any_enabled());
}

#[test]
fn bot_connector_config_read_write_and_runtime_injection_through_bots_service() {
    let app = tempfile::tempdir().unwrap();
    let bot_dir = app.path().join("bots").join("dev");
    fs::create_dir_all(&bot_dir).unwrap();
    fs::write(bot_dir.join("bot.json"), r#"{"slug":"dev","name":"Dev"}"#).unwrap();
    fs::write(bot_dir.join("SOUL.md"), "# Soul\nBe helpful.\n").unwrap();
    let bots = crate::bots::Bots::new(app.path());

    let initial = bots.read_connectors("dev").unwrap();
    assert_eq!(initial, BotConnectorsConfig::default());

    let config = BotConnectorsConfig {
        github: BotConnectorBinding {
            enabled: true,
            repos: vec!["owner/repo".into()],
            account: None,
        },
        google: BotConnectorBinding {
            enabled: true,
            repos: Vec::new(),
            account: Some("owner@gmail.com".into()),
        },
        composio: Default::default(),
    };
    let saved = bots.save_connectors("dev", config).unwrap();
    assert_eq!(bots.read_connectors("dev").unwrap(), saved);
    assert_eq!(saved.github.repos, vec!["owner/repo".to_string()]);

    let package = bots.session_package("dev").unwrap();
    assert!(package.instructions.contains("# Connectors"));
    assert!(package.instructions.contains("## GitHub"));
    assert!(package.instructions.contains("gh pr diff"));
    assert!(package.instructions.contains("## Google / Gmail"));
    assert!(package.instructions.contains("owner@gmail.com"));
}

#[test]
fn runtime_prompt_section_is_honest_about_a_disconnected_connector() {
    let config = BotConnectorsConfig {
        github: BotConnectorBinding {
            enabled: true,
            repos: Vec::new(),
            account: None,
        },
        google: BotConnectorBinding {
            enabled: true,
            ..Default::default()
        },
        composio: Default::default(),
    };
    let statuses = vec![
        status_from_auth(&GithubAuthStatus::CliMissing),
        google_status(false, None),
    ];
    let rendered = render_prompt_section(&config, &statuses).expect("section");
    assert!(rendered.contains("not installed on this host"));
    assert!(rendered.contains("not connected on this host"));
    assert!(rendered.contains("any repository the owner asks you to work on"));
}

#[test]
fn concurrent_probes_coalesce_and_run_without_holding_the_cache_lock() {
    let slot = (
        parking_lot::Mutex::new(ProbeCache::default()),
        parking_lot::Condvar::new(),
    );
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let calls = AtomicUsize::new(0);
    let slot_ref = &slot;
    let calls_ref = &calls;
    std::thread::scope(|scope| {
        let first = scope.spawn(move || {
            cached_probe(slot_ref, false, Duration::from_secs(30), || {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                started_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                vec![google_status(true, Some("owner@gmail.com"))]
            })
        });
        started_rx.recv().unwrap();
        assert!(
            slot.0.try_lock().is_some(),
            "the probe must not run while holding the cache lock"
        );
        let second = scope.spawn(move || {
            cached_probe(slot_ref, false, Duration::from_secs(30), || {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                Vec::new()
            })
        });
        std::thread::sleep(Duration::from_millis(50));
        release_tx.send(()).unwrap();
        let first = first.join().unwrap();
        let second = second.join().unwrap();
        assert_eq!(first, second);
        assert_eq!(first.len(), 1);
    });
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "concurrent callers share one in-flight probe"
    );
}
