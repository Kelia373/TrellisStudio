use client::ws::{Command, Output};
use model::settings::quota::{Density, DisplayMode};
use rune::Runtime;
use serde_json::{Value, json};
use troupe_protocol::ws::{WsError, WsRequestType};

use super::{KEY, QuotaTarget};
use crate::State;
use crate::settings_accounts::PAGE as ACCOUNTS_PAGE;
use crate::tests::{present, runtime_at, tap};

fn edit(rt: &mut Runtime<State>, f: impl FnOnce(&mut State)) {
    rt.update_if(move |s, _| {
        f(s);
        true
    });
    rt.frame(0.016);
    rt.frame(0.032);
}

fn calls(rt: &Runtime<State>, want: WsRequestType) -> Vec<(u64, Value)> {
    rt.state
        .sync
        .sent
        .iter()
        .filter_map(|c| match c {
            Command::Call { call, kind, payload, .. } if *kind == want => Some((*call, payload.clone())),
            _ => None,
        })
        .collect()
}

fn reply(rt: &mut Runtime<State>, call: u64, result: Result<Value, WsError>) {
    edit(rt, move |s| s.apply(Output::Reply { call, result: result.map(Some) }));
}

fn rect_of(rt: &Runtime<State>, key: &str) -> [f32; 4] {
    rt.elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
        .unwrap_or_else(|| panic!("missing key {key}"))
        .rect
}

#[test]
fn opens_level_1_and_aligns_level_2_bottom_edge_flush_with_level_1() {
    let mut rt = runtime_at((1280.0, 800.0));
    assert!(present(&rt, "rail-quota"));

    tap(&mut rt, "rail-quota");
    assert!(rt.state.overlays.is_open(KEY));
    assert!(present(&rt, "quota-popover-l1"));

    // Seed Antigravity accounts & usage so Level-2 has both active and saved accounts.
    let (ag_list, _) = calls(&rt, WsRequestType::ListAntigravityAccounts)
        .pop()
        .expect("antigravity list call");
    reply(
        &mut rt,
        ag_list,
        Ok(json!({
            "defaultAccountId": "ag-1",
            "accounts": [
                { "id": "ag-1", "name": "kelicrush37@gmail.com", "signedIn": true },
                { "id": "ag-2", "name": "backup@gmail.com", "signedIn": true }
            ]
        })),
    );
    let (ag_usage, _) = calls(&rt, WsRequestType::ListAntigravityUsage)
        .pop()
        .expect("antigravity usage call");
    reply(
        &mut rt,
        ag_usage,
        Ok(json!({
            "usage": [
                {
                    "accountId": "ag-1",
                    "status": "ok",
                    "planType": "pro",
                    "checkedAt": 1.0,
                    "windows": [
                        { "modelId": "gem-wk", "label": "Gemini · Weekly Limit Remaining", "percent": 23.0 },
                        { "modelId": "gem-5h", "label": "Gemini · 5-hour", "percent": 6.0 }
                    ]
                },
                { "accountId": "ag-2", "status": "not_checked", "windows": [] }
            ]
        })),
    );

    // Select/hover Antigravity row to reveal Level-2 flyout.
    tap(&mut rt, "quota-row-antigravity");
    assert!(present(&rt, "quota-flyout-panel"));
    assert!(present(&rt, "quota-flyout-antigravity"));

    // Level-2 sits to the right of Level-1 with flush bottom-edge alignment.
    let l1 = rect_of(&rt, "quota-popover-l1");
    let l2 = rect_of(&rt, "quota-flyout-panel");
    assert!(l2[0] > l1[0] + l1[2], "expected L2 to the right of L1: l1={l1:?} l2={l2:?}");
    let l1_bottom = l1[1] + l1[3];
    let l2_bottom = l2[1] + l2[3];
    assert!(
        (l1_bottom - l2_bottom).abs() < 0.5,
        "expected L2 bottom ({l2_bottom}) aligned flush with L1 bottom ({l1_bottom})"
    );

    // Switching to Compact keeps L2 bottom flush with L1 bottom.
    tap(&mut rt, "quota-density/1");
    assert_eq!(rt.state.quota_popover.density, Density::Compact);
    let l1_compact = rect_of(&rt, "quota-popover-l1");
    let l2_compact = rect_of(&rt, "quota-flyout-panel");
    assert!(
        ((l1_compact[1] + l1_compact[3]) - (l2_compact[1] + l2_compact[3])).abs() < 0.5,
        "expected L2 bottom aligned with L1 in compact mode too"
    );
}

#[test]
fn toggles_mode_manages_accounts_and_drills_down_on_phone() {
    let mut rt = runtime_at((1280.0, 800.0));
    tap(&mut rt, "rail-quota");
    assert_eq!(rt.state.quota_popover.mode, DisplayMode::Remaining);

    tap(&mut rt, "quota-mode-toggle");
    assert_eq!(rt.state.quota_popover.mode, DisplayMode::Used);

    tap(&mut rt, "quota-manage-accounts");
    assert!(!rt.state.overlays.is_open(KEY));
    assert!(rt.state.overlays.is_open(crate::settings_view::APP));
    assert_eq!(rt.state.settings_page().id, ACCOUNTS_PAGE);
}

#[test]
fn only_activated_providers_list_and_command_code_drills_down_on_phone() {
    // A provider with no signed-in account has nothing to query, so its row
    // is not drawn at all.
    let mut phone = runtime_at((390.0, 844.0));
    edit(&mut phone, |s| s.open_quota_popover());
    assert!(!present(&phone, "quota-row-claude"), "a signed-out provider is hidden");

    // Command Code is a row of its own next to the three account groups.
    let cc_snapshot = json!({
        "defaultAccountId": "default",
        "accounts": [{ "id": "default", "name": "Work", "builtin": true, "signedIn": true }]
    });
    let (list, _) = calls(&phone, WsRequestType::ListCommandCodeAccounts)
        .pop()
        .expect("command code list call");
    reply(&mut phone, list, Ok(cc_snapshot));
    assert!(
        present(&phone, "quota-row-commandcode"),
        "an activated Command Code account shows its row"
    );

    tap(&mut phone, "quota-row-commandcode");
    assert_eq!(phone.state.quota_popover.drilldown, Some(QuotaTarget::CommandCode));
    assert!(present(&phone, "quota-flyout-commandcode"));
    assert!(present(&phone, "quota-back"));

    tap(&mut phone, "quota-back");
    assert_eq!(phone.state.quota_popover.drilldown, None);
}
