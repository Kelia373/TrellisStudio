use std::collections::BTreeMap;

use serde_json::json;

use crate::settings::accounts::{Meter, Provider, UsageTone};
use crate::settings::quota::{
    Density, DisplayMode, bar_fill_fraction, commandcode_meters, display_percent, full_label,
    is_activated, provider_status_label, sentence_reset, short_label, summarize_accounts,
    summarize_commandcode, trigger_summary,
};

#[test]
fn converts_remaining_and_used_percentages() {
    assert_eq!(display_percent(23.0, DisplayMode::Remaining), 77);
    assert_eq!(display_percent(23.0, DisplayMode::Used), 23);
    assert_eq!(display_percent(100.0, DisplayMode::Remaining), 0);
    assert_eq!(display_percent(0.0, DisplayMode::Remaining), 100);
    assert_eq!(display_percent(-5.0, DisplayMode::Used), 0);
    assert_eq!(display_percent(140.0, DisplayMode::Used), 100);

    assert_eq!(bar_fill_fraction(100.0, DisplayMode::Remaining), 0.0);
    assert_eq!(bar_fill_fraction(99.0, DisplayMode::Remaining), 0.02);
    assert_eq!(bar_fill_fraction(23.0, DisplayMode::Remaining), 0.77);
}

#[test]
fn compacts_window_labels_and_sentence_cases_resets() {
    assert_eq!(short_label(Provider::Claude, "5-hour"), "5h");
    assert_eq!(short_label(Provider::Claude, "Weekly · Sonnet"), "Sonnet Wk");
    assert_eq!(
        short_label(Provider::Antigravity, "Gemini Models · Weekly Limit Remaining"),
        "Gemini Wk"
    );
    assert_eq!(
        full_label(Provider::Antigravity, "Gemini · Weekly Limit Remaining"),
        "Gemini · Weekly"
    );
    let now = 1_700_000_000_000.0;
    let in_2h = now + 2.0 * 3_600_000.0 + 15.0 * 60_000.0;
    assert_eq!(sentence_reset(Some(in_2h), now).as_deref(), Some("Resets in 2h 15m"));
}

#[test]
fn summarizes_active_and_saved_accounts_and_picks_tightest_trigger() {
    let snap = json!({
        "defaultAccountId": "ag-1",
        "accounts": [
            { "id": "ag-1", "name": "primary@example.com", "signedIn": true },
            { "id": "ag-2", "name": "backup@example.com", "signedIn": true }
        ]
    });
    let mut usage = BTreeMap::new();
    usage.insert(
        "ag-1".to_owned(),
        json!({
            "accountId": "ag-1",
            "status": "ok",
            "planType": "pro",
            "checkedAt": 1_700_000_000_000.0,
            "windows": [
                { "modelId": "gem-wk", "label": "Gemini · Weekly Limit Remaining", "percent": 23.0 },
                { "modelId": "gem-5h", "label": "Gemini · 5-hour", "percent": 6.0 }
            ]
        }),
    );
    usage.insert(
        "ag-2".to_owned(),
        json!({
            "accountId": "ag-2",
            "status": "not_checked",
            "windows": []
        }),
    );

    let (active, saved) = summarize_accounts(Provider::Antigravity, Some(&snap), &usage, false);
    let active = active.expect("active account");
    assert_eq!(active.name, "primary@example.com");
    assert_eq!(active.plan.as_deref(), Some("Pro"));
    assert_eq!(active.primary.as_ref().map(|m| m.percent), Some(23.0));
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].status_label, "Usage unknown: not checked yet");
    assert_eq!(provider_status_label(false, false, Some(&saved[0])), "Not checked yet");

    let claude_meter = Meter {
        label: "5-hour".into(),
        percent: 82.0,
        resets_at: None,
    };
    let trigger = trigger_summary(
        &[
            ("Antigravity", active.primary.as_ref()),
            ("Claude Code", Some(&claude_meter)),
            ("Codex", None),
        ],
        DisplayMode::Remaining,
    );
    assert_eq!(trigger.percent, Some(18));
    assert_eq!(trigger.provider_name, Some("Claude Code"));
    assert_eq!(trigger.tone, Some(UsageTone::Warning));

    assert_eq!(Density::from_index(1), Density::Compact);
    assert_eq!(Density::from_index(0), Density::Detailed);
    assert_eq!(DisplayMode::Remaining.toggle(), DisplayMode::Used);
}

#[test]
fn summarizes_command_code_credits_and_keeps_only_activated_providers() {
    let snap = json!({
        "defaultAccountId": "default",
        "accounts": [
            { "id": "default", "name": "Work", "builtin": true, "signedIn": true },
            { "id": "backup", "name": "Backup", "builtin": false, "signedIn": true }
        ]
    });
    let mut usage = BTreeMap::new();
    usage.insert(
        "default".to_owned(),
        json!({
            "accountId": "default",
            "status": "ok",
            "planType": "goat",
            "checkedAt": 1_700_000_000_000.0,
            "windows": [{ "kind": "credits", "percent": 64.0, "resetsAt": "2026-01-01T00:00:00Z" }]
        }),
    );

    let (active, saved) = summarize_commandcode(Some(&snap), &usage, false);
    let active = active.expect("active account");
    assert_eq!(active.name, "Work");
    assert_eq!(active.plan.as_deref(), Some("Goat"));
    assert_eq!(active.meters.len(), 1);
    assert_eq!(active.meters[0].label, "Credits");
    assert_eq!(active.primary.as_ref().map(|m| m.percent), Some(64.0));
    assert_eq!(saved.len(), 1);
    assert!(is_activated(Some(&active), &saved));

    let signed_out = json!({ "id": "x", "name": "Old", "signedIn": false });
    let (only, none) = summarize_commandcode(Some(&json!({ "accounts": [signed_out] })), &usage, false);
    assert!(!is_activated(only.as_ref(), &none), "a signed-out account is not activated");
    assert_eq!(
        commandcode_meters(None).len(),
        0,
        "no usage entry means no meters"
    );
}

#[test]
fn an_unconfirmed_login_is_not_activated() {
    // `signedIn: null` means the host could not probe the login. The row must
    // not appear on that alone, or a Claude Code account the probe failed on
    // would occupy the popover with nothing to show.
    let snap = json!({
        "defaultAccountId": "unknown",
        "accounts": [{ "id": "unknown", "name": "Probe failed", "signedIn": null }]
    });
    let (active, saved) = summarize_commandcode(Some(&snap), &BTreeMap::new(), false);
    assert_eq!(active.as_ref().map(|a| a.tone), Some(crate::settings::accounts::AccountTone::Unknown));
    assert!(!is_activated(active.as_ref(), &saved), "unconfirmed is not activated");
}
