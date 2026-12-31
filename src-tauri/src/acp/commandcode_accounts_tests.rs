use super::*;
use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
use serde_json::json;
use std::sync::Arc;

#[test]
fn names_are_trimmed_and_bounded() {
    assert_eq!(validate_name(" Work ").unwrap(), "Work");
    assert!(validate_name("   ").is_err());
    assert!(validate_name(&"x".repeat(MAX_NAME_CHARS + 1)).is_err());
    assert!(validate_name("bad\nname").is_err());
}

#[test]
fn active_known_plan_uses_its_monthly_allowance_and_remaining_credits() {
    let credits = json!({
        "credits": {
            "monthlyCredits": 5.0,
            "purchasedCredits": 0.0,
            "freeCredits": 0.0,
            "planId": "individual-goat"
        }
    });
    let subscription = json!({
        "data": {
            "planId": "individual-goat",
            "status": "active",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let summary = json!({ "totalCost": 65.0 });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&summary),
    );
    assert_eq!(entry["accountId"], "default");
    assert_eq!(entry["status"], "ok");
    assert_eq!(entry["planType"], "individual-goat");
    assert!(entry["checkedAt"].as_i64().is_some());
    assert_eq!(entry["message"], Value::Null);
    assert_eq!(entry["windows"][0]["kind"], "credits");
    assert_eq!(entry["windows"][0]["windowDurationMins"], Value::Null);
    let percent = entry["windows"][0]["percent"].as_f64().unwrap();
    assert!((percent - (65.0 / 70.0 * 100.0)).abs() < 1e-9);
    assert_eq!(entry["windows"][0]["resetsAt"], "2026-01-01T00:00:00Z");
}

#[test]
fn exhausted_active_plan_with_nonzero_pool_is_full_usage() {
    let credits = json!({
        "credits": {
            "monthlyCredits": 0.0,
            "purchasedCredits": 0.0,
            "freeCredits": 0.0,
            "planId": "individual-goat"
        }
    });
    let subscription = json!({
        "data": {
            "planId": "individual-goat",
            "status": "active",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let summary = json!({ "totalCost": 70.0 });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&summary),
    );
    assert_eq!(entry["status"], "ok");
    let percent = entry["windows"][0]["percent"].as_f64().unwrap();
    assert!((percent - 100.0).abs() < f64::EPSILON);
}

#[test]
fn purchased_and_free_credits_join_the_active_plan_pool() {
    let credits = json!({
        "credits": {
            "monthlyCredits": 50.0,
            "purchasedCredits": 20.0,
            "freeCredits": 5.0,
            "planId": "individual-goat"
        }
    });
    let subscription = json!({
        "data": {
            "planId": "individual-goat",
            "status": "active",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let summary = json!({ "totalCost": 20.0 });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&summary),
    );
    assert_eq!(entry["status"], "ok");
    let percent = entry["windows"][0]["percent"].as_f64().unwrap();
    // Pool: max(70, 50) + 20 + 5 = 95; remaining: 50 + 20 + 5 = 75; used 20.
    assert!((percent - (20.0 / 95.0 * 100.0)).abs() < 1e-9);
}

#[test]
fn unknown_or_inactive_plans_fall_back_to_spent_plus_remaining_pool() {
    let cases = [
        (
            "active",
            "individual-future",
            50.0,
            0.0,
            0.0,
            20.0,
            20.0 / 70.0 * 100.0,
        ),
        (
            "inactive",
            "individual-goat",
            0.0,
            10.0,
            0.0,
            80.0,
            80.0 / 90.0 * 100.0,
        ),
        (
            "",
            "individual-goat",
            0.0,
            10.0,
            0.0,
            80.0,
            80.0 / 90.0 * 100.0,
        ),
    ];
    for (status, plan_id, monthly, purchased, free, spent, expected) in cases {
        let credits = json!({
            "credits": {
                "monthlyCredits": monthly,
                "purchasedCredits": purchased,
                "freeCredits": free,
                "planId": plan_id
            }
        });
        let subscription = json!({
            "data": {
                "planId": plan_id,
                "status": status,
                "currentPeriodStart": "2025-12-01T00:00:00Z",
                "currentPeriodEnd": "2026-01-01T00:00:00Z"
            }
        });
        let entry = usage_entry(
            "default",
            Some(&credits),
            Some(&subscription),
            Some(&json!({ "totalCost": spent })),
        );
        assert_eq!(entry["status"], "ok", "status={status} plan={plan_id}");
        let percent = entry["windows"][0]["percent"].as_f64().unwrap();
        assert!(
            (percent - expected).abs() < 1e-9,
            "status={status} plan={plan_id}"
        );
    }
}

#[test]
fn plan_lookup_normalizes_and_prefers_longer_prefixes() {
    let credits = json!({
        "credits": {
            "monthlyCredits": 10.0,
            "purchasedCredits": 0.0,
            "freeCredits": 0.0,
            "planId": "individual-pro-v1"
        }
    });
    let subscription = json!({
        "data": {
            "planId": "individual_pro_v1",
            "status": "active",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&json!({ "totalCost": 40.0 })),
    );
    assert_eq!(entry["status"], "ok");
    let percent = entry["windows"][0]["percent"].as_f64().unwrap();
    // individual-pro-v1 (80), not individual-pro (30): max(80, 10) = 80, used 70.
    assert!((percent - (70.0 / 80.0 * 100.0)).abs() < 1e-9);

    let credits = json!({
        "credits": {
            "monthlyCredits": 3.0,
            "purchasedCredits": 0.0,
            "freeCredits": 0.0,
            "planId": "individual-provider"
        }
    });
    let subscription = json!({
        "data": {
            "planId": "Individual-Provider",
            "status": "active",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&json!({ "totalCost": 12.0 })),
    );
    assert_eq!(entry["status"], "ok");
    let percent = entry["windows"][0]["percent"].as_f64().unwrap();
    // individual-provider (15), not individual-pro (30): max(15, 3) = 15, used 12.
    assert!((percent - (12.0 / 15.0 * 100.0)).abs() < 1e-9);
}

#[test]
fn zero_pool_and_no_credits_or_usage_is_unavailable_not_full() {
    let credits = json!({
        "credits": {
            "monthlyCredits": 0.0,
            "purchasedCredits": 0.0,
            "freeCredits": 0.0,
            "planId": "free"
        }
    });
    let subscription = json!({
        "data": {
            "planId": "free",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&json!({ "totalCost": 0.0 })),
    );
    assert_ne!(entry["status"], "ok");
    assert_eq!(entry["windows"], json!([]));
}

#[test]
fn missing_billing_period_is_not_reported_as_ok() {
    let credits = json!({
        "credits": {
            "monthlyCredits": 80.0,
            "purchasedCredits": 20.0,
            "freeCredits": 0.0,
            "planId": "goat"
        }
    });
    let subscription = json!({ "data": { "planId": "goat" } });
    let summary = json!({ "totalCost": 50.0 });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&summary),
    );
    assert_ne!(entry["status"], "ok");
    assert_eq!(entry["windows"], json!([]));
}

#[test]
fn request_failures_or_missing_usage_are_not_reported_as_ok() {
    let credits = json!({
        "credits": {
            "monthlyCredits": 80.0,
            "purchasedCredits": 20.0,
            "freeCredits": 0.0,
            "planId": "goat"
        }
    });
    let subscription = json!({
        "data": {
            "planId": "goat",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let summary = json!({ "totalCost": 50.0 });
    let cases = [
        usage_entry("default", None, Some(&subscription), Some(&summary)),
        usage_entry("default", Some(&credits), None, Some(&summary)),
        usage_entry("default", Some(&credits), Some(&subscription), None),
        usage_entry(
            "default",
            Some(&credits),
            Some(&subscription),
            Some(&json!({})),
        ),
    ];
    for entry in cases {
        assert_ne!(entry["status"], "ok");
        assert_eq!(entry["windows"], json!([]));
    }
}

#[test]
fn request_failure_is_an_error_entry_not_an_ok_zero() {
    let entry = usage_error_entry("default", "Could not reach the Command Code API", 1234);
    assert_eq!(entry["accountId"], "default");
    assert_eq!(entry["status"], "error");
    assert_eq!(entry["planType"], Value::Null);
    assert_eq!(entry["windows"], json!([]));
    assert_eq!(entry["checkedAt"], 1234);
    assert_eq!(entry["message"], "Could not reach the Command Code API");
    assert!(entry.get("periodStart").is_none());
}

#[test]
fn incomplete_credits_are_unavailable_not_assumed_zero() {
    let credits = json!({ "credits": { "monthlyCredits": 80.0 } });
    let subscription = json!({
        "data": {
            "planId": "goat",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let summary = json!({ "totalCost": 50.0 });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&summary),
    );
    assert_eq!(entry["status"], "unavailable");
    assert_eq!(entry["windows"], json!([]));
    assert!(entry.get("periodStart").is_none());
}

static ACCOUNT_TEST_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn account_test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    ACCOUNT_TEST_ENV_LOCK.blocking_lock()
}

struct AccountTestEnv {
    saved: Vec<(&'static str, Option<std::ffi::OsString>)>,
}

impl AccountTestEnv {
    fn set(pairs: &[(&'static str, Option<std::ffi::OsString>)]) -> Self {
        let mut saved = Vec::new();
        for (key, value) in pairs {
            saved.push((*key, std::env::var_os(key)));
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
        Self { saved }
    }
}

impl Drop for AccountTestEnv {
    fn drop(&mut self) {
        for (key, value) in self.saved.drain(..).rev() {
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
    }
}

fn command_code_config() -> crate::acp::config::AgentConfig {
    command_code_config_with("cmdc.cmd", &["acp"])
}

fn command_code_config_with(command: &str, args: &[&str]) -> crate::acp::config::AgentConfig {
    crate::acp::config::AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("command-code-acp".to_string()),
        name: "Command Code".to_string(),
        command: command.to_string(),
        args: args.iter().map(|arg| arg.to_string()).collect(),
        env: std::collections::HashMap::new(),
        allow_terminal: false,
    }
}

fn write_auth(path: &std::path::Path, api_key: &str, user_name: &str) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(
        path,
        serde_json::json!({ "apiKey": api_key, "userName": user_name }).to_string(),
    )
    .unwrap();
}

fn write_login_auth(account_id: &str, api_key: &str, user_name: &str) {
    let home = login_home(account_id).expect("login home under the installed state dir");
    std::fs::create_dir_all(&home).unwrap();
    write_login_owner_marker(&home, account_id).unwrap();
    write_auth(
        &home.join(".commandcode").join("auth.json"),
        api_key,
        user_name,
    );
}

const TEST_CREDENTIAL_NAMESPACE: &str = "com.trellis-studio.app.commandcode-tests";

fn test_credential_store() -> (Arc<MockBackend>, crate::host_credentials::TestGuard) {
    let backend = Arc::new(MockBackend::new());
    let guard = install_test_backend(
        TEST_CREDENTIAL_NAMESPACE,
        Arc::clone(&backend) as Arc<dyn CredentialBackend>,
    );
    (backend, guard)
}

fn failing_credential_store() -> (Arc<MockBackend>, crate::host_credentials::TestGuard) {
    let backend = Arc::new(MockBackend::failing());
    let guard = install_test_backend(
        TEST_CREDENTIAL_NAMESPACE,
        Arc::clone(&backend) as Arc<dyn CredentialBackend>,
    );
    (backend, guard)
}

fn assert_no_marker_in_tree(root: &std::path::Path, marker: &str) {
    if !root.exists() {
        return;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                stack.push(path);
            } else if kind.is_file() {
                let bytes = std::fs::read(&path).unwrap_or_default();
                assert!(
                    !String::from_utf8_lossy(&bytes).contains(marker),
                    "plaintext marker leaked into static file {}",
                    path.display()
                );
            }
        }
    }
}

fn assert_no_plaintext_auth_files(root: &std::path::Path) {
    if !root.exists() {
        return;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                assert!(
                    !entry.file_name().to_string_lossy().ends_with("-login"),
                    "temporary login home remained at {}",
                    path.display()
                );
                stack.push(path);
            } else if path.file_name().is_some_and(|name| name == "auth.json") {
                panic!("plaintext auth.json persisted at {}", path.display());
            }
        }
    }
}

#[test]
fn default_does_not_inherit_global_login_or_env_key() {
    let _lock = account_test_lock();
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let global_auth = home.join(".commandcode").join("auth.json");
    write_auth(&global_auth, "global-synthetic-key", "Global Synthetic");
    let global_before = std::fs::read(&global_auth).unwrap();
    let (_backend, _creds) = test_credential_store();
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        (
            "COMMAND_CODE_API_KEY",
            Some(std::ffi::OsString::from("env-synthetic-key")),
        ),
    ]);

    let snap = snapshot();
    let default = snap
        .accounts
        .iter()
        .find(|account| account.id == BUILTIN_ACCOUNT_ID)
        .unwrap();
    assert_eq!(default.signed_in, Some(false));
    assert_ne!(default.name, "Global Synthetic");
    assert_eq!(default.name, ACCOUNT_NAME_FALLBACK);
    assert_eq!(key(BUILTIN_ACCOUNT_ID), None);
    let mut config = command_code_config();
    let error = prepare_config(&mut config).unwrap_err();
    assert!(error.contains("not signed in"), "{error}");
    assert!(!config.env.contains_key(API_KEY_ENV));
    assert_eq!(std::fs::read(&global_auth).unwrap(), global_before);
    assert!(!home.join(".commandcode").join(ACCOUNTS_DIR_NAME).exists());
}

#[test]
fn missing_state_root_fails_closed_and_never_falls_back_to_global_login() {
    let _lock = account_test_lock();
    let (_backend, _creds) = test_credential_store();
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let global_auth = home.join(".commandcode").join("auth.json");
    write_auth(&global_auth, "global-synthetic-key", "Global Synthetic");
    let global_before = std::fs::read(&global_auth).unwrap();
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        (
            "COMMAND_CODE_API_KEY",
            Some(std::ffi::OsString::from("env-synthetic-key")),
        ),
    ]);

    let snap = snapshot();
    let default = snap
        .accounts
        .iter()
        .find(|account| account.id == BUILTIN_ACCOUNT_ID)
        .unwrap();
    assert_eq!(default.signed_in, Some(false));
    assert_ne!(default.name, "Global Synthetic");
    assert_eq!(key(BUILTIN_ACCOUNT_ID), None);
    assert!(add("No State Root").is_err());
    assert!(start_login(BUILTIN_ACCOUNT_ID).is_err());
    assert!(set_default(BUILTIN_ACCOUNT_ID).is_err());
    assert!(logout(BUILTIN_ACCOUNT_ID).is_err());
    let mut config = command_code_config();
    assert!(prepare_config(&mut config).is_err());
    assert!(!config.env.contains_key(API_KEY_ENV));
    assert_eq!(std::fs::read(&global_auth).unwrap(), global_before);
    assert!(!home.join(".commandcode").join(ACCOUNTS_DIR_NAME).exists());
}

#[test]
fn unreadable_store_lock_fails_closed_without_global_fallback() {
    let _lock = account_test_lock();
    let (_backend, _creds) = test_credential_store();
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let accounts = state.path().join(ACCOUNTS_DIR_NAME);
    std::fs::create_dir_all(&accounts).unwrap();
    // A directory where the OS lock file belongs makes the lock unusable.
    std::fs::create_dir(accounts.join("accounts.json.lock")).unwrap();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let global_auth = home.join(".commandcode").join("auth.json");
    write_auth(&global_auth, "global-synthetic-key", "Global Synthetic");
    let global_before = std::fs::read(&global_auth).unwrap();
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        (
            "COMMAND_CODE_API_KEY",
            Some(std::ffi::OsString::from("env-synthetic-key")),
        ),
    ]);

    assert!(add("Blocked").is_err());
    assert!(start_login(BUILTIN_ACCOUNT_ID).is_err());
    assert!(logout(BUILTIN_ACCOUNT_ID).is_err());
    assert!(set_default(BUILTIN_ACCOUNT_ID).is_err());
    let snap = snapshot();
    let default = snap
        .accounts
        .iter()
        .find(|account| account.id == BUILTIN_ACCOUNT_ID)
        .unwrap();
    assert_ne!(default.signed_in, Some(true));
    assert_ne!(default.name, "Global Synthetic");
    assert_eq!(key(BUILTIN_ACCOUNT_ID), None);
    let mut config = command_code_config();
    assert!(prepare_config(&mut config).is_err());
    assert!(!config.env.contains_key(API_KEY_ENV));
    assert_eq!(std::fs::read(&global_auth).unwrap(), global_before);
    assert!(!home.join(".commandcode").join(ACCOUNTS_DIR_NAME).exists());
}

#[test]
fn added_accounts_use_explicit_state_dir_and_two_names_coexist_without_home() {
    let _lock = account_test_lock();
    let (_backend, _creds) = test_credential_store();
    let root = tempfile::tempdir().unwrap();
    let unrelated_home = root.path().join("home");
    let state = tempfile::tempdir().unwrap();
    let _state = set_state_dir_for_test(state.path());
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(unrelated_home.clone().into_os_string())),
        ("HOME", Some(unrelated_home.clone().into_os_string())),
        ("COMMAND_CODE_API_KEY", Some(std::ffi::OsString::from(""))),
    ]);

    let first = add("Orchard Notes").expect("first account add");
    let second = add("Release Ledger").expect("second account add");
    assert_ne!(first.id, second.id);
    assert!(add("orchard notes").is_err());
    assert!(store_path().unwrap().is_file());
    let snap = snapshot();
    let names: Vec<&str> = snap
        .accounts
        .iter()
        .map(|account| account.name.as_str())
        .collect();
    assert_eq!(
        names,
        vec!["Command Code", "Orchard Notes", "Release Ledger"]
    );
    assert_eq!(snap.default_account_id, BUILTIN_ACCOUNT_ID);
    assert_eq!(snap.accounts[1].signed_in, Some(false));
    assert_eq!(snap.accounts[2].signed_in, Some(false));
    assert!(set_default(&first.id).is_err());
    assert!(!unrelated_home.exists());

    drop(_state);
    let _state = set_state_dir_for_test(state.path());
    let reopened = snapshot();
    let reopened_names: Vec<&str> = reopened
        .accounts
        .iter()
        .map(|account| account.name.as_str())
        .collect();
    assert_eq!(
        reopened_names,
        vec!["Command Code", "Orchard Notes", "Release Ledger"]
    );
    let reopened_ids: Vec<&str> = reopened
        .accounts
        .iter()
        .map(|account| account.id.as_str())
        .collect();
    assert_eq!(
        reopened_ids,
        vec!["default", first.id.as_str(), second.id.as_str()]
    );
}

#[test]
fn login_capture_switch_reopen_and_logout_stay_in_trellis_state() {
    let _lock = account_test_lock();
    let (_backend, _creds) = test_credential_store();
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let global_auth = home.join(".commandcode").join("auth.json");
    write_auth(&global_auth, "global-synthetic-key", "Global Synthetic");
    let global_before = std::fs::read(&global_auth).unwrap();
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        (
            "COMMAND_CODE_API_KEY",
            Some(std::ffi::OsString::from("env-synthetic-key")),
        ),
    ]);

    let work = add("Work").unwrap();
    write_login_auth(
        BUILTIN_ACCOUNT_ID,
        "default-synthetic-key",
        "Default Person",
    );
    let snap = snapshot();
    assert_eq!(snap.accounts[0].signed_in, Some(true));
    assert_eq!(snap.accounts[0].name, "Default Person");
    assert_eq!(
        key(BUILTIN_ACCOUNT_ID).as_deref(),
        Some("default-synthetic-key")
    );
    assert!(!login_home(BUILTIN_ACCOUNT_ID).unwrap().exists());

    write_login_auth(&work.id, "work-key-1", "Work Person");
    let snap = snapshot();
    assert_eq!(snap.accounts[1].signed_in, Some(true));
    assert_eq!(key(&work.id).as_deref(), Some("work-key-1"));

    let mut config = command_code_config();
    prepare_config(&mut config).unwrap();
    assert_eq!(
        config.env.get(API_KEY_ENV).map(String::as_str),
        Some("default-synthetic-key")
    );
    set_default(&work.id).unwrap();
    let mut config = command_code_config();
    prepare_config(&mut config).unwrap();
    assert_eq!(
        config.env.get(API_KEY_ENV).map(String::as_str),
        Some("work-key-1")
    );

    write_login_auth(&work.id, "work-key-2", "Work Person");
    let _ = snapshot();
    assert_eq!(key(&work.id).as_deref(), Some("work-key-2"));
    assert_eq!(snapshot().default_account_id, work.id);

    drop(_state);
    let _state = set_state_dir_for_test(state.path());
    let snap = snapshot();
    assert_eq!(snap.default_account_id, work.id);
    assert_eq!(snap.accounts[1].signed_in, Some(true));
    let mut config = command_code_config();
    prepare_config(&mut config).unwrap();
    assert_eq!(
        config.env.get(API_KEY_ENV).map(String::as_str),
        Some("work-key-2")
    );

    logout(&work.id).unwrap();
    assert_eq!(key(&work.id), None);
    assert_eq!(snapshot().accounts[1].signed_in, Some(false));
    set_default(BUILTIN_ACCOUNT_ID).unwrap();
    let mut config = command_code_config();
    prepare_config(&mut config).unwrap();
    assert_eq!(
        config.env.get(API_KEY_ENV).map(String::as_str),
        Some("default-synthetic-key")
    );

    logout(BUILTIN_ACCOUNT_ID).unwrap();
    assert_eq!(key(BUILTIN_ACCOUNT_ID), None);
    let snap = snapshot();
    assert_eq!(snap.accounts[0].signed_in, Some(false));
    assert_ne!(snap.accounts[0].name, "Global Synthetic");
    let mut config = command_code_config();
    let error = prepare_config(&mut config).unwrap_err();
    assert!(error.contains("not signed in"), "{error}");
    assert!(set_default(BUILTIN_ACCOUNT_ID).is_err());
    assert_eq!(std::fs::read(&global_auth).unwrap(), global_before);
    assert_eq!(
        std::env::var(API_KEY_ENV).as_deref(),
        Ok("env-synthetic-key")
    );
}

#[test]
fn captured_login_is_encrypted_and_leaves_no_plaintext_static_or_temp() {
    let _lock = account_test_lock();
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let (_backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let global_auth = home.join(".commandcode").join("auth.json");
    write_auth(&global_auth, "global-synthetic-key", "Global Synthetic");
    let global_before = std::fs::read(&global_auth).unwrap();
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        ("COMMAND_CODE_API_KEY", None),
    ]);

    let work = add("Work").unwrap();
    let work_marker = "CMDCODE_SECRET_MARKER_8f3c2d";
    write_login_auth(&work.id, work_marker, "Work Person");
    let logs_before = crate::web::log_capture::logged_lines();
    let snap = snapshot();
    let new_logs = crate::web::log_capture::logged_lines()[logs_before.len()..].join("\n");
    assert!(
        !new_logs.contains(work_marker),
        "login secret leaked into logs: {new_logs}"
    );
    assert_eq!(snap.accounts[1].signed_in, Some(true));
    assert_eq!(key(&work.id).as_deref(), Some(work_marker));
    assert!(!login_home(&work.id).unwrap().exists());

    let default_marker = "CMDCODE_DEFAULT_MARKER_41a9";
    write_login_auth(BUILTIN_ACCOUNT_ID, default_marker, "Default Person");
    let logs_before = crate::web::log_capture::logged_lines();
    let snap = snapshot();
    let new_logs = crate::web::log_capture::logged_lines()[logs_before.len()..].join("\n");
    assert!(
        !new_logs.contains(default_marker),
        "login secret leaked into logs: {new_logs}"
    );
    assert_eq!(snap.accounts[0].signed_in, Some(true));
    assert_eq!(snap.accounts[0].name, "Default Person");
    assert_eq!(key(BUILTIN_ACCOUNT_ID).as_deref(), Some(default_marker));
    assert!(!login_home(BUILTIN_ACCOUNT_ID).unwrap().exists());

    for marker in [work_marker, default_marker] {
        assert!(
            !crate::web::log_capture::logged_lines()
                .join("\n")
                .contains(marker),
            "login secret leaked into logs"
        );
        assert_no_marker_in_tree(state.path(), marker);
        assert_no_marker_in_tree(root.path(), marker);
    }
    assert_no_plaintext_auth_files(state.path());
    assert_eq!(std::fs::read(&global_auth).unwrap(), global_before);

    // The test mock is an in-memory stand-in for the OS credential store; the
    // encrypted value is held there, never as a static plaintext file.
    let stored = crate::acp::cli_credential_lifecycle::load_file(
        crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
        &work.id,
        "auth",
    )
    .unwrap()
    .unwrap();
    assert!(String::from_utf8(stored).unwrap().contains(work_marker));
}

#[test]
fn encryption_failure_discards_temporary_login_and_never_keeps_plaintext() {
    let _lock = account_test_lock();
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = failing_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let global_auth = home.join(".commandcode").join("auth.json");
    write_auth(&global_auth, "global-synthetic-key", "Global Synthetic");
    let global_before = std::fs::read(&global_auth).unwrap();
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        ("COMMAND_CODE_API_KEY", None),
    ]);

    let work = add("Work").unwrap();
    let marker = "CMDCODE_ENCRYPTION_FAILURE_MARKER_5bce";
    write_login_auth(&work.id, marker, "Work Person");
    write_login_auth(BUILTIN_ACCOUNT_ID, marker, "Default Person");
    let logs_before = crate::web::log_capture::logged_lines();
    let snap = snapshot();
    let new_logs = crate::web::log_capture::logged_lines()[logs_before.len()..].join("\n");
    assert!(
        !new_logs.contains(marker),
        "login secret leaked into logs: {new_logs}"
    );
    assert!(snap
        .accounts
        .iter()
        .all(|account| account.signed_in != Some(true)));
    assert_eq!(key(&work.id), None);
    assert_eq!(key(BUILTIN_ACCOUNT_ID), None);
    assert!(!login_home(&work.id).unwrap().exists());
    assert!(!login_home(BUILTIN_ACCOUNT_ID).unwrap().exists());
    assert_no_marker_in_tree(state.path(), marker);
    assert_no_marker_in_tree(root.path(), marker);
    assert!(
        !crate::web::log_capture::logged_lines()
            .join("\n")
            .contains(marker),
        "login secret leaked into logs"
    );
    assert_no_plaintext_auth_files(state.path());
    assert!(backend.entries().is_empty());
    let mut config = command_code_config();
    assert!(prepare_config(&mut config).is_err());
    assert!(!config.env.contains_key(API_KEY_ENV));
    assert_eq!(std::fs::read(&global_auth).unwrap(), global_before);
}

#[test]
fn installing_state_dir_cleans_only_owned_stale_login_homes_and_preserves_old_data() {
    let _lock = account_test_lock();
    let (_backend, _creds) = test_credential_store();
    let state = tempfile::tempdir().unwrap();
    let accounts = state.path().join(ACCOUNTS_DIR_NAME);
    let marker = "CMDCODE_STALE_MARKER_c73f";

    // Older account data and unowned/unrelated `-login` folders must stay
    // byte-for-byte untouched.
    let legacy_default = accounts.join(BUILTIN_ACCOUNT_ID).join(AUTH_FILE_NAME);
    write_auth(&legacy_default, marker, "Legacy Default");
    let legacy_default_before = std::fs::read(&legacy_default).unwrap();
    let legacy_work = accounts.join("deadbeef").join(AUTH_FILE_NAME);
    write_auth(&legacy_work, marker, "Legacy Work");
    let legacy_work_before = std::fs::read(&legacy_work).unwrap();

    let unowned = accounts.join("deadbeef-login");
    write_auth(
        &unowned.join(".commandcode").join(AUTH_FILE_NAME),
        marker,
        "Unowned",
    );
    let unowned_before = std::fs::read(unowned.join(".commandcode").join(AUTH_FILE_NAME)).unwrap();
    let unrelated = accounts.join("notes-login");
    std::fs::create_dir_all(&unrelated).unwrap();
    std::fs::write(unrelated.join("keep.txt"), b"keep").unwrap();

    // An owned temporary home with a free sidecar lock is stale.
    let stale_default = accounts.join("default-login");
    std::fs::create_dir_all(&stale_default).unwrap();
    write_login_owner_marker(&stale_default, BUILTIN_ACCOUNT_ID).unwrap();
    write_auth(
        &stale_default.join(".commandcode").join(AUTH_FILE_NAME),
        marker,
        "Stale Default",
    );
    let stale_lock = login_lock_path(&stale_default).unwrap();
    let lock = prepare_login_lock(BUILTIN_ACCOUNT_ID, &stale_lock).unwrap();
    drop(lock);

    // An owned temporary home without a sidecar lock is stale too.
    let stale_work = accounts.join("feedface-login");
    std::fs::create_dir_all(&stale_work).unwrap();
    write_login_owner_marker(&stale_work, "feedface").unwrap();
    write_auth(
        &stale_work.join(".commandcode").join(AUTH_FILE_NAME),
        marker,
        "Stale Work",
    );

    // An owned temporary home whose sidecar lock is held is active.
    let active = accounts.join("cafebabe-login");
    std::fs::create_dir_all(&active).unwrap();
    write_login_owner_marker(&active, "cafebabe").unwrap();
    let active_auth = active.join(".commandcode").join(AUTH_FILE_NAME);
    write_auth(&active_auth, marker, "Active");
    let active_auth_before = std::fs::read(&active_auth).unwrap();
    let active_lock_path = login_lock_path(&active).unwrap();
    let active_lock = prepare_login_lock("cafebabe", &active_lock_path).unwrap();

    let _state = set_state_dir_for_test(state.path());

    assert!(!stale_default.exists());
    assert!(std::fs::symlink_metadata(&stale_lock).is_err());
    assert!(!stale_work.exists());
    assert!(active.exists(), "an active login folder is preserved");
    assert!(active_lock_path.exists());
    assert_eq!(std::fs::read(&active_auth).unwrap(), active_auth_before);

    assert_eq!(
        std::fs::read(&legacy_default).unwrap(),
        legacy_default_before
    );
    assert_eq!(std::fs::read(&legacy_work).unwrap(), legacy_work_before);
    assert_eq!(
        std::fs::read(unowned.join(".commandcode").join(AUTH_FILE_NAME)).unwrap(),
        unowned_before
    );
    assert_eq!(std::fs::read(unrelated.join("keep.txt")).unwrap(), b"keep");
    drop(_state);
    drop(active_lock);
}

#[test]
fn legacy_plaintext_account_auth_file_is_never_read_or_deleted() {
    let _lock = account_test_lock();
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        ("COMMAND_CODE_API_KEY", None),
    ]);
    let work = add("Work").unwrap();
    let marker = "CMDCODE_PLAINTEXT_FALLBACK_MARKER_91aa";
    let legacy = state
        .path()
        .join(ACCOUNTS_DIR_NAME)
        .join(&work.id)
        .join(AUTH_FILE_NAME);
    write_auth(&legacy, marker, "Legacy");
    let legacy_before = std::fs::read(&legacy).unwrap();
    let snap = snapshot();
    assert_eq!(snap.accounts[1].signed_in, Some(false));
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert_eq!(
        std::fs::read(&legacy).unwrap(),
        legacy_before,
        "older account data is preserved untouched"
    );
}

#[test]
fn unowned_login_folder_is_never_captured_or_deleted() {
    let _lock = account_test_lock();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let work = add("Work").unwrap();
    let home = login_home(&work.id).unwrap();
    let auth = home.join(".commandcode").join(AUTH_FILE_NAME);
    let marker = "CMDCODE_UNOWNED_MARKER_6e1f";
    write_auth(&auth, marker, "Unowned");
    let before = std::fs::read(&auth).unwrap();

    let snap = snapshot();
    assert_eq!(snap.accounts[1].signed_in, Some(false));
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert!(home.exists());
    assert_eq!(std::fs::read(&auth).unwrap(), before);
}

#[cfg(windows)]
#[test]
fn startup_cleanup_never_follows_links_or_junctions() {
    let _lock = account_test_lock();
    let state = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let accounts = state.path().join(ACCOUNTS_DIR_NAME);
    std::fs::create_dir_all(&accounts).unwrap();
    let link_marker = "CMDCODE_LINK_KEEP_MARKER_54ac";

    // A junction at an owned-looking login path must not be read or removed.
    let linked_target = outside.path().join("linked-home");
    std::fs::create_dir_all(&linked_target).unwrap();
    write_login_owner_marker(&linked_target, BUILTIN_ACCOUNT_ID).unwrap();
    let linked_auth = linked_target.join(".commandcode").join(AUTH_FILE_NAME);
    write_auth(&linked_auth, link_marker, "Outside");
    let linked_before = std::fs::read(&linked_auth).unwrap();
    let linked_home = accounts.join("default-login");
    crate::junction::create_junction(&linked_target, &linked_home).unwrap();

    // A junction nested inside a stale owned folder removes only the link.
    let nested_target = outside.path().join("nested-target");
    std::fs::create_dir_all(&nested_target).unwrap();
    std::fs::write(nested_target.join("keep.txt"), b"keep").unwrap();
    let stale = accounts.join("deadbeef-login");
    std::fs::create_dir_all(&stale).unwrap();
    write_login_owner_marker(&stale, "deadbeef").unwrap();
    crate::junction::create_junction(&nested_target, &stale.join("linked")).unwrap();

    let _state = set_state_dir_for_test(state.path());
    assert!(
        std::fs::symlink_metadata(&linked_home).is_ok(),
        "a link at a login path is left untouched"
    );
    assert_eq!(std::fs::read(&linked_auth).unwrap(), linked_before);
    assert!(!stale.exists(), "the owned stale home itself is removed");
    assert_eq!(
        std::fs::read(nested_target.join("keep.txt")).unwrap(),
        b"keep"
    );
}

#[test]
fn removing_account_revokes_credential_and_preserves_legacy_home_and_data() {
    let _lock = account_test_lock();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let work = add("Work").unwrap();
    write_login_auth(&work.id, "remove-account-key", "Work Person");
    let snap = snapshot();
    assert_eq!(snap.accounts[1].signed_in, Some(true));

    let legacy_home = login_home(&work.id).unwrap();
    let legacy_home_auth = legacy_home.join(".commandcode").join(AUTH_FILE_NAME);
    write_auth(&legacy_home_auth, "legacy-home-marker", "Legacy Home");
    let legacy_home_before = std::fs::read(&legacy_home_auth).unwrap();
    let legacy_account_auth = account_dir(&work.id).unwrap().join(AUTH_FILE_NAME);
    write_auth(&legacy_account_auth, "legacy-account-marker", "Legacy");
    let legacy_account_before = std::fs::read(&legacy_account_auth).unwrap();

    remove(&work.id).unwrap();
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert_eq!(
        snapshot()
            .accounts
            .iter()
            .map(|account| account.id.as_str())
            .collect::<Vec<_>>(),
        vec![BUILTIN_ACCOUNT_ID]
    );
    assert_eq!(
        std::fs::read(&legacy_home_auth).unwrap(),
        legacy_home_before
    );
    assert_eq!(
        std::fs::read(&legacy_account_auth).unwrap(),
        legacy_account_before
    );
    assert!(
        legacy_account_auth.exists(),
        "legacy data inside the account folder is never deleted"
    );
}

#[test]
fn removing_account_failure_does_not_report_success_or_drop_the_account() {
    let _lock = account_test_lock();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let work = add("Work").unwrap();
    write_login_auth(&work.id, "remove-failure-key", "Work Person");
    let _ = snapshot();
    let late_home = login_home(&work.id).unwrap();
    let late_auth = late_home.join(".commandcode").join(AUTH_FILE_NAME);
    write_login_auth(&work.id, "remove-failure-late", "Work Person");
    // Incomplete JSON is left alone by capture, so the next snapshot does not
    // replace the original credential while checking the retained Account.
    std::fs::write(&late_auth, b"{partial").unwrap();
    let late_before = std::fs::read(&late_auth).unwrap();

    backend.set_failing(true);
    let error = remove(&work.id).unwrap_err();
    assert!(error.contains("Could not remove"), "{error}");
    assert!(!backend.entries().is_empty());
    assert_eq!(std::fs::read(&late_auth).unwrap(), late_before);
    assert!(late_home.exists());

    backend.set_failing(false);
    let snap = snapshot();
    assert_eq!(snap.accounts.len(), 2);
    assert_eq!(snap.accounts[1].id, work.id);
    assert_eq!(key(&work.id).as_deref(), Some("remove-failure-key"));

    // The owned temporary home is stale, so the retry cleans it with the
    // credential and removes the Account.
    remove(&work.id).unwrap();
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert_eq!(snapshot().accounts.len(), 1);
    assert!(!late_home.exists());
}

#[test]
fn logout_failure_does_not_report_success_or_touch_login_home() {
    let _lock = account_test_lock();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let work = add("Work").unwrap();
    write_login_auth(&work.id, "logout-failure-key", "Work Person");
    let _ = snapshot();
    write_login_auth(&work.id, "logout-failure-late", "Work Person");
    let late_home = login_home(&work.id).unwrap();
    let late_auth = late_home.join(".commandcode").join(AUTH_FILE_NAME);
    let late_before = std::fs::read(&late_auth).unwrap();

    backend.set_failing(true);
    let error = logout(&work.id).unwrap_err();
    assert!(error.contains("Could not sign out"), "{error}");
    assert!(!backend.entries().is_empty());
    assert_eq!(std::fs::read(&late_auth).unwrap(), late_before);
    assert!(late_home.exists());

    backend.set_failing(false);
    assert_eq!(key(&work.id).as_deref(), Some("logout-failure-key"));
    logout(&work.id).unwrap();
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert!(!late_home.exists());
    assert_eq!(snapshot().accounts[1].signed_in, Some(false));
}

#[test]
fn logout_never_deletes_unowned_login_directories_or_old_auth() {
    let _lock = account_test_lock();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let work = add("Work").unwrap();
    write_login_auth(&work.id, "logout-unowned-key", "Work Person");
    let _ = snapshot();

    let unowned = login_home(&work.id).unwrap();
    let unowned_auth = unowned.join(".commandcode").join(AUTH_FILE_NAME);
    write_auth(&unowned_auth, "unowned-logout-marker", "Unowned");
    let before = std::fs::read(&unowned_auth).unwrap();

    logout(&work.id).unwrap();
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert_eq!(std::fs::read(&unowned_auth).unwrap(), before);
    assert!(unowned.exists());
}

#[test]
fn in_flight_login_cannot_resurrect_after_logout() {
    let _lock = account_test_lock();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let work = add("Work").unwrap();
    write_login_auth(&work.id, "before-logout-key", "Work Person");
    let _ = snapshot();

    let home = login_home(&work.id).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    write_login_owner_marker(&home, &work.id).unwrap();
    let lock_path = login_lock_path(&home).unwrap();
    let lock = prepare_login_lock(&work.id, &lock_path).unwrap();

    logout(&work.id).unwrap();
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert!(home.exists(), "an active login home is not deleted");
    assert!(is_login_revoked(&home, &work.id));

    // The still-running CLI finishes and writes its auth file.
    let late_auth = home.join(".commandcode").join(AUTH_FILE_NAME);
    write_auth(&late_auth, "resurrect-after-logout", "Work Person");
    let snap = snapshot();
    assert_eq!(snap.accounts[1].signed_in, Some(false));
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert!(late_auth.exists());

    // Once the console exits, the next startup cleanup removes the revoked
    // owned home and its sidecar without touching anything else.
    drop(lock);
    drop(_state);
    let _state = set_state_dir_for_test(state.path());
    assert!(!home.exists());
    assert!(!lock_path.exists());
    assert_no_marker_in_tree(state.path(), "resurrect-after-logout");
}

#[test]
fn in_flight_login_cannot_resurrect_a_removed_account() {
    let _lock = account_test_lock();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let work = add("Work").unwrap();
    write_login_auth(&work.id, "before-remove-key", "Work Person");
    let _ = snapshot();

    let home = login_home(&work.id).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    write_login_owner_marker(&home, &work.id).unwrap();
    let lock_path = login_lock_path(&home).unwrap();
    let lock = prepare_login_lock(&work.id, &lock_path).unwrap();

    remove(&work.id).unwrap();
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert!(home.exists());
    assert!(is_login_revoked(&home, &work.id));
    assert_eq!(snapshot().accounts.len(), 1);

    let late_auth = home.join(".commandcode").join(AUTH_FILE_NAME);
    write_auth(&late_auth, "resurrect-removed-account", "Work Person");
    assert_eq!(snapshot().accounts.len(), 1);
    assert_eq!(key(&work.id), None);
    assert!(backend.entries().is_empty());
    assert!(late_auth.exists());

    drop(lock);
    drop(_state);
    let _state = set_state_dir_for_test(state.path());
    assert!(!home.exists());
    assert!(!lock_path.exists());
    assert_no_marker_in_tree(state.path(), "resurrect-removed-account");
}

#[tokio::test]
async fn usage_sends_the_selected_trellis_account_key_and_not_a_global_one() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _lock = ACCOUNT_TEST_ENV_LOCK.lock().await;
    let (_backend, _creds) = test_credential_store();
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let global_auth = home.join(".commandcode").join("auth.json");
    write_auth(&global_auth, "global-synthetic-key", "Global Synthetic");
    let global_before = std::fs::read(&global_auth).unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let base = format!("http://{address}");
    // Test-only explicit synthetic base; an inherited COMMANDCODE_API_URL is a
    // decoy and must never redirect the API key.
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        (
            "COMMAND_CODE_API_KEY",
            Some(std::ffi::OsString::from("env-synthetic-key")),
        ),
        (
            "COMMANDCODE_API_URL",
            Some(std::ffi::OsString::from("http://127.0.0.1:9")),
        ),
    ]);

    let work = add("Work").unwrap();
    write_login_auth(&work.id, "usage-selected-key", "Work Person");
    let _ = snapshot();
    set_default(&work.id).unwrap();

    let server = tokio::spawn(async move {
        let bodies = [
            r#"{"org":{"id":"org-synthetic"}}"#,
            r#"{"credits":{"monthlyCredits":5.0,"purchasedCredits":0.0,"freeCredits":0.0,"planId":"individual-goat"}}"#,
            r#"{"data":{"planId":"individual-goat","status":"active","currentPeriodStart":"2025-12-01T00:00:00Z","currentPeriodEnd":"2026-01-01T00:00:00Z"}}"#,
            r#"{"totalCost":65.0}"#,
        ];
        for body in bodies {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let read = socket.read(&mut chunk).await.unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..read]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&request).to_ascii_lowercase();
            assert!(
                text.contains("authorization: bearer usage-selected-key"),
                "unexpected request: {text}"
            );
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            let _ = socket.shutdown().await;
        }
    });

    let entry = usage_with_base(&base).await.expect("usage response");
    server.await.unwrap();
    assert_eq!(entry["accountId"], work.id);
    assert_eq!(entry["status"], "ok");
    let percent = entry["windows"][0]["percent"].as_f64().unwrap();
    assert!((percent - (65.0 / 70.0 * 100.0)).abs() < 1e-9);
    assert_eq!(std::fs::read(&global_auth).unwrap(), global_before);
}

#[test]
fn only_command_code_cli_configs_are_recognized_never_plain_cmd_exe() {
    let cases = [
        ("cmd.exe", vec!["acp"], false),
        (r"C:\Windows\System32\cmd.exe", vec!["acp"], false),
        ("cmd", vec!["acp"], false),
        ("cmd.cmd", vec!["acp"], true),
        ("cmdc.cmd", vec!["acp"], true),
        ("cmdc", vec!["acp"], true),
        ("npx", vec!["-y", "command-code@1.2.3", "acp"], true),
        ("cmd.exe", vec!["/c", "cmdc", "acp"], true),
        ("cmd.exe", vec!["/c", "other-tool", "acp"], false),
        ("cmdc", vec!["run"], false),
    ];
    for (command, args, expected) in cases {
        let config = command_code_config_with(command, &args);
        assert_eq!(
            is_command_code(&config),
            expected,
            "command={command} args={args:?}"
        );
    }
}

#[cfg(windows)]
#[test]
fn login_launch_uses_isolated_home_and_clears_inherited_key() {
    let root = tempfile::tempdir().unwrap();
    let cli = root.path().join("cmdc.cmd");
    std::fs::write(&cli, b"@echo off\r\n").unwrap();
    let home = root.path().join("default-login");
    let command = login_console_command(&cli, &home);
    let args: Vec<String> = command
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    assert_eq!(args[0], "/c");
    assert_eq!(std::path::Path::new(&args[1]), cli);
    assert_eq!(args[2], "login");
    let envs: Vec<(String, Option<String>)> = command
        .get_envs()
        .map(|(key, value)| {
            (
                key.to_string_lossy().into_owned(),
                value.map(|value| value.to_string_lossy().into_owned()),
            )
        })
        .collect();
    let env = |name: &str| {
        envs.iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone())
    };
    assert_eq!(env("HOME"), Some(Some(home.to_string_lossy().into_owned())));
    assert_eq!(
        env("USERPROFILE"),
        Some(Some(home.to_string_lossy().into_owned()))
    );
    assert_eq!(env(API_KEY_ENV), Some(None));
}

#[cfg(windows)]
#[test]
fn login_launch_does_not_restore_real_profile_env_on_the_cli_process() {
    let _lock = account_test_lock();
    let _env = AccountTestEnv::set(&[
        (
            "TRELLIS_REAL_APPDATA",
            Some(std::ffi::OsString::from(r"C:\Users\real\AppData\Roaming")),
        ),
        (
            "TRELLIS_REAL_LOCALAPPDATA",
            Some(std::ffi::OsString::from(r"C:\Users\real\AppData\Local")),
        ),
        (
            "TRELLIS_REAL_USERPROFILE",
            Some(std::ffi::OsString::from(r"C:\Users\real")),
        ),
        (
            "TRELLIS_REAL_HOME",
            Some(std::ffi::OsString::from(r"C:\Users\real")),
        ),
    ]);
    let root = tempfile::tempdir().unwrap();
    let cli = root.path().join("cmdc.cmd");
    std::fs::write(&cli, b"@echo off\r\n").unwrap();
    let home = root.path().join("default-login");
    let command = login_console_command(&cli, &home);
    let envs: Vec<(String, Option<String>)> = command
        .get_envs()
        .map(|(key, value)| {
            (
                key.to_string_lossy().into_owned(),
                value.map(|value| value.to_string_lossy().into_owned()),
            )
        })
        .collect();
    let env = |name: &str| {
        envs.iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone())
    };
    assert_eq!(env("HOME"), Some(Some(home.to_string_lossy().into_owned())));
    assert_eq!(
        env("USERPROFILE"),
        Some(Some(home.to_string_lossy().into_owned()))
    );
    // The CLI keeps its inherited sandbox profile env; only a dedicated
    // browser launcher may restore the real user profile for the browser.
    assert_eq!(env("APPDATA"), None);
    assert_eq!(env("LOCALAPPDATA"), None);
    for source in [
        "TRELLIS_REAL_USERPROFILE",
        "TRELLIS_REAL_HOME",
        "TRELLIS_REAL_APPDATA",
        "TRELLIS_REAL_LOCALAPPDATA",
    ] {
        assert_eq!(
            env(source),
            Some(None),
            "the launcher real-profile source {source} leaked to the CLI"
        );
    }
}

async fn validation_server(
    status_line: &'static str,
    body: &'static str,
    expected_key: String,
) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let read = socket.read(&mut chunk).await.unwrap();
            if read == 0 {
                break;
            }
            request.extend_from_slice(&chunk[..read]);
            if request.windows(4).any(|window| window == b"\r\n\r\n") {
                break;
            }
        }
        let text = String::from_utf8_lossy(&request).to_ascii_lowercase();
        assert!(
            text.contains("/alpha/whoami?limits=1"),
            "unexpected validation path: {text}"
        );
        assert!(
            text.contains(&format!(
                "authorization: bearer {}",
                expected_key.to_ascii_lowercase()
            )),
            "unexpected validation request: {text}"
        );
        let response = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        socket.write_all(response.as_bytes()).await.unwrap();
        let _ = socket.shutdown().await;
    });
    (format!("http://{address}"), server)
}

struct FailWritesBackend {
    inner: Arc<MockBackend>,
    fail_writes: std::sync::atomic::AtomicBool,
}

impl CredentialBackend for FailWritesBackend {
    fn get(
        &self,
        service: &str,
        account: &str,
    ) -> Result<Option<String>, crate::host_credentials::CredentialError> {
        self.inner.get(service, account)
    }

    fn set(
        &self,
        service: &str,
        account: &str,
        value: &str,
    ) -> Result<(), crate::host_credentials::CredentialError> {
        if self
            .fail_writes
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(crate::host_credentials::CredentialError::Operation(
                "mock write unavailable".to_string(),
            ));
        }
        self.inner.set(service, account, value)
    }

    fn delete(
        &self,
        service: &str,
        account: &str,
    ) -> Result<(), crate::host_credentials::CredentialError> {
        self.inner.delete(service, account)
    }
}

#[tokio::test]
async fn api_key_sign_in_validates_stores_encrypted_and_leaks_no_marker() {
    let _lock = ACCOUNT_TEST_ENV_LOCK.lock().await;
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let global_auth = home.join(".commandcode").join("auth.json");
    write_auth(&global_auth, "global-synthetic-key", "Global Synthetic");
    let global_before = std::fs::read(&global_auth).unwrap();

    let marker = "CMDCODE_API_KEY_MARKER_4d8a";
    let (base, server) =
        validation_server("200 OK", r#"{"org":{"id":"org-synthetic"}}"#, marker.to_string())
            .await;
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        (
            "COMMAND_CODE_API_KEY",
            Some(std::ffi::OsString::from("env-synthetic-key")),
        ),
        (
            "COMMANDCODE_API_URL",
            Some(std::ffi::OsString::from("http://127.0.0.1:9")),
        ),
    ]);

    let work = add("Work").unwrap();
    let logs_before = crate::web::log_capture::logged_lines();
    start_login_with_api_key_at(&base, &work.id, &format!("  {marker}  "))
        .await
        .unwrap();
    server.await.unwrap();
    let new_logs = crate::web::log_capture::logged_lines()[logs_before.len()..].join("\n");
    assert!(
        !new_logs.contains(marker),
        "API key leaked into logs: {new_logs}"
    );

    let snap = snapshot();
    assert_eq!(snap.accounts[1].signed_in, Some(true));
    assert_eq!(key(&work.id).as_deref(), Some(marker));
    assert!(!login_home(&work.id).unwrap().exists());
    set_default(&work.id).unwrap();
    let mut config = command_code_config();
    prepare_config(&mut config).unwrap();
    assert_eq!(
        config.env.get(API_KEY_ENV).map(String::as_str),
        Some(marker),
        "the validated key is used for the account instead of the env key"
    );
    assert_no_marker_in_tree(state.path(), marker);
    assert_no_marker_in_tree(root.path(), marker);
    assert_no_plaintext_auth_files(state.path());
    assert_eq!(std::fs::read(&global_auth).unwrap(), global_before);
    assert!(!backend.entries().is_empty());
    assert!(
        !crate::web::log_capture::logged_lines()
            .join("\n")
            .contains(marker),
        "API key remained in logs after snapshot/usage paths"
    );
    let stored = crate::acp::cli_credential_lifecycle::load_file(
        crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
        &work.id,
        "auth",
    )
    .unwrap()
    .unwrap();
    let stored: Value = serde_json::from_slice(&stored).unwrap();
    assert_eq!(stored["apiKey"], marker);
}

#[test]
fn api_base_is_the_trusted_constant_and_ignores_inherited_env() {
    let _lock = account_test_lock();
    let _env = AccountTestEnv::set(&[(
        "COMMANDCODE_API_URL",
        Some(std::ffi::OsString::from("http://127.0.0.1:9")),
    )]);
    assert_eq!(API_BASE, "https://api.commandcode.ai");
    assert_eq!(
        api_base(),
        API_BASE,
        "an inherited COMMANDCODE_API_URL must never redirect validation or usage"
    );
    assert_eq!(
        api_url(
            api_base(),
            "/alpha/whoami",
            &[("limits".to_string(), "1".to_string())],
        ),
        "https://api.commandcode.ai/alpha/whoami?limits=1"
    );
    assert_eq!(
        api_url(api_base(), "/alpha/usage/summary", &[]),
        "https://api.commandcode.ai/alpha/usage/summary",
        "the same production target builder protects the subsequent usage query"
    );
}

#[tokio::test]
async fn api_key_empty_or_malformed_is_refused_without_oauth_fallback() {
    let _lock = ACCOUNT_TEST_ENV_LOCK.lock().await;
    let state = tempfile::tempdir().unwrap();
    let (_backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());

    for empty in ["", "   ", "\t\n"] {
        let error = start_login_with_api_key("default", empty)
            .await
            .unwrap_err();
        assert!(
            error == "Enter a Command Code API key."
                || error == "That Command Code API key is not valid.",
            "unexpected empty-key error: {error}"
        );
    }
    let error = start_login_with_api_key("default", "bad\nkey")
        .await
        .unwrap_err();
    assert_eq!(error, "That Command Code API key is not valid.");
    assert_eq!(key(BUILTIN_ACCOUNT_ID), None);
    assert!(!login_home(BUILTIN_ACCOUNT_ID).unwrap().exists());
}

#[tokio::test]
async fn api_key_validation_failure_preserves_old_binding_and_logs_no_key() {
    let _lock = ACCOUNT_TEST_ENV_LOCK.lock().await;
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let (_backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        ("COMMAND_CODE_API_KEY", None),
    ]);

    let work = add("Work").unwrap();
    write_login_auth(&work.id, "old-synthetic-key", "Old Person");
    let _ = snapshot();
    assert_eq!(key(&work.id).as_deref(), Some("old-synthetic-key"));

    let rejected = "CMDCODE_REJECTED_KEY_MARKER_6c17";
    let (base, server) =
        validation_server("401 Unauthorized", r#"{"error":"rejected"}"#, rejected.to_string())
            .await;
    let _env = AccountTestEnv::set(&[(
        "COMMANDCODE_API_URL",
        Some(std::ffi::OsString::from("http://127.0.0.1:9")),
    )]);
    let logs_before = crate::web::log_capture::logged_lines();
    let error = start_login_with_api_key_at(&base, &work.id, rejected)
        .await
        .unwrap_err();
    server.await.unwrap();
    assert_eq!(error, "That Command Code API key was not accepted");
    let new_logs = crate::web::log_capture::logged_lines()[logs_before.len()..].join("\n");
    assert!(
        !new_logs.contains(rejected),
        "rejected API key leaked into logs: {new_logs}"
    );
    assert_eq!(key(&work.id).as_deref(), Some("old-synthetic-key"));
    let snap = snapshot();
    assert_eq!(snap.accounts[1].signed_in, Some(true));
    set_default(&work.id).unwrap();
    let mut config = command_code_config();
    prepare_config(&mut config).unwrap();
    assert_eq!(
        config.env.get(API_KEY_ENV).map(String::as_str),
        Some("old-synthetic-key"),
        "a rejected key leaves the old binding in use"
    );
    assert_no_marker_in_tree(state.path(), rejected);
    assert!(
        !crate::web::log_capture::logged_lines()
            .join("\n")
            .contains(rejected)
    );
}

#[tokio::test]
async fn api_key_store_failure_preserves_old_binding_and_discards_new_key() {
    let _lock = ACCOUNT_TEST_ENV_LOCK.lock().await;
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let mock = Arc::new(MockBackend::new());
    let backend = Arc::new(FailWritesBackend {
        inner: Arc::clone(&mock),
        fail_writes: std::sync::atomic::AtomicBool::new(false),
    });
    let _creds = install_test_backend(
        TEST_CREDENTIAL_NAMESPACE,
        Arc::clone(&backend) as Arc<dyn CredentialBackend>,
    );
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        ("COMMAND_CODE_API_KEY", None),
    ]);

    let work = add("Work").unwrap();
    write_login_auth(&work.id, "old-synthetic-key", "Old Person");
    let _ = snapshot();

    let new_marker = "CMDCODE_UNSTORABLE_KEY_MARKER_8f2b";
    let (base, server) =
        validation_server("200 OK", r#"{"org":{"id":"org-synthetic"}}"#, new_marker.to_string())
            .await;
    let _env = AccountTestEnv::set(&[(
        "COMMANDCODE_API_URL",
        Some(std::ffi::OsString::from("http://127.0.0.1:9")),
    )]);
    backend
        .fail_writes
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let logs_before = crate::web::log_capture::logged_lines();
    let error = start_login_with_api_key_at(&base, &work.id, new_marker)
        .await
        .unwrap_err();
    server.await.unwrap();
    backend
        .fail_writes
        .store(false, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(error, "Could not store the Command Code API key securely");
    let new_logs = crate::web::log_capture::logged_lines()[logs_before.len()..].join("\n");
    assert!(
        !new_logs.contains(new_marker),
        "unstored API key leaked into logs: {new_logs}"
    );
    assert_eq!(key(&work.id).as_deref(), Some("old-synthetic-key"));
    assert_eq!(snapshot().accounts[1].signed_in, Some(true));
    assert_no_marker_in_tree(state.path(), new_marker);
    assert!(
        mock.entries()
            .values()
            .all(|value| !value.contains(new_marker)),
        "a failed store must not leave the new key behind"
    );
}

#[tokio::test]
async fn api_key_success_revokes_in_flight_oauth_login_and_survives_restart() {
    let _lock = ACCOUNT_TEST_ENV_LOCK.lock().await;
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let (backend, _creds) = test_credential_store();
    let _state = set_state_dir_for_test(state.path());
    let home = root.path().join("home");
    let _env = AccountTestEnv::set(&[
        ("USERPROFILE", Some(home.clone().into_os_string())),
        ("HOME", Some(home.clone().into_os_string())),
        ("COMMAND_CODE_API_KEY", None),
    ]);

    let work = add("Work").unwrap();
    write_login_auth(&work.id, "before-key", "Work Person");
    let _ = snapshot();

    // An OAuth console is still running with an active owned login home.
    let login_dir = login_home(&work.id).unwrap();
    std::fs::create_dir_all(&login_dir).unwrap();
    write_login_owner_marker(&login_dir, &work.id).unwrap();
    let lock_path = login_lock_path(&login_dir).unwrap();
    let lock = prepare_login_lock(&work.id, &lock_path).unwrap();

    let new_marker = "CMDCODE_NEW_KEY_MARKER_2a9e";
    let late_marker = "CMDCODE_LATE_OAUTH_MARKER_7b41";
    let (base, server) =
        validation_server("200 OK", r#"{"org":{"id":"org-synthetic"}}"#, new_marker.to_string())
            .await;
    let _env = AccountTestEnv::set(&[(
        "COMMANDCODE_API_URL",
        Some(std::ffi::OsString::from("http://127.0.0.1:9")),
    )]);
    let logs_before = crate::web::log_capture::logged_lines();
    start_login_with_api_key_at(&base, &work.id, new_marker)
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(key(&work.id).as_deref(), Some(new_marker));
    assert!(login_dir.exists(), "the active login home stays until it exits");
    assert!(is_login_revoked(&login_dir, &work.id));
    assert!(!backend.entries().is_empty());

    // The in-flight OAuth CLI finishes late; its auth file must not overwrite
    // the explicit API key binding.
    let late_auth = login_dir.join(".commandcode").join(AUTH_FILE_NAME);
    write_auth(&late_auth, late_marker, "Late OAuth");
    let snap = snapshot();
    assert_eq!(snap.accounts[1].signed_in, Some(true));
    assert_eq!(key(&work.id).as_deref(), Some(new_marker));
    let new_logs = crate::web::log_capture::logged_lines()[logs_before.len()..].join("\n");
    assert!(!new_logs.contains(new_marker));
    assert!(!new_logs.contains(late_marker));

    // Restart: startup cleanup removes the revoked home, and the API key
    // binding persists in the encrypted store.
    drop(lock);
    drop(_state);
    let _state = set_state_dir_for_test(state.path());
    assert!(!login_dir.exists());
    assert!(!lock_path.exists());
    assert_eq!(key(&work.id).as_deref(), Some(new_marker));
    assert_eq!(snapshot().accounts[1].signed_in, Some(true));
    assert_no_marker_in_tree(state.path(), new_marker);
    assert_no_marker_in_tree(state.path(), late_marker);
    assert!(login_home(&work.id).is_none() || !login_home(&work.id).unwrap().exists());
}
