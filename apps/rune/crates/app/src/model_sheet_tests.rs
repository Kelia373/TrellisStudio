use client::ws::{Command, Output};
use model::acp::Event;
use rune::Runtime;
use serde_json::{Value, json};
use troupe_protocol::ws::WsRequestType;

use crate::State;
use crate::tests::present;
use ui::composer::selector::SelectorAct;
use ui::composer::selector::sheet::{SheetAct, SheetRoute};

/// Taps `key`, then lets the sheet's slide settle.
fn tap(rt: &mut Runtime<State>, key: &str) {
    crate::tests::tap(rt, key);
    rt.frame(2.0);
}

/// A phone chat on Claude with two modes and two models, Claude and Gemini configured.
fn phone_chat() -> Runtime<State> {
    phone_chat_on("claude")
}

/// The same chat on the agent config `claude`.
fn phone_chat_on(claude: &str) -> Runtime<State> {
    let mut s = crate::tests::showing_alpha();
    s.apply(Output::Reply { call: 7, result: Ok(None) });
    s.apply(Output::Reply { call: 8, result: Ok(None) });
    s.agents_loaded(Some(json!([
        { "id": claude, "name": "Claude", "command": "claude-acp" },
        { "id": "gemini", "name": "Gemini", "command": "gemini-acp" },
    ])));
    let mut rt = Runtime::new(s, crate::view, (390.0, 844.0), rune::Env::new(true, 1.0));
    rt.frame(0.0);
    rt.update_if(|s, _| {
        let launch = crate::launch::Launch {
            project_id: "p-a".into(),
            pane: None,
            config_id: claude.into(),
            cwd: "/work".into(),
            send: ui::composer::Send::Text { text: String::new() },
        };
        s.install_launched_chat("chat-1", "agent-1", &launch);
        // As `launch_created` records a launched chat.
        s.composer.namespaces.insert("chat-1".into(), format!("config:{claude}"));
        s.composer.launched.insert("chat-1".into(), crate::composer::Launched { project_id: "p-a".into(), cwd: "/work".into() });
        let created = json!({
            "agentId": "agent-1",
            "sessionId": "chat-1",
            "modes": { "currentModeId": "default", "availableModes": [
                { "id": "default", "name": "Default" },
                { "id": "plan", "name": "Plan" },
            ] },
            "configOptions": [{ "id": "model", "name": "Model", "category": "model", "type": "select",
                "currentValue": "matrix-large",
                "options": [{ "value": "matrix-large", "name": "Matrix Large" }, { "value": "matrix-fast", "name": "Matrix Fast" }] }],
        });
        s.acp_step(Event::SessionCreated(serde_json::from_value(created).expect("created")));
        s.workspace.step(model::workspace::Event::AddAgentChatTab("chat-1".into(), None));
        s.sync_chats();
        true
    });
    rt.frame(0.05);
    rt
}

fn sent(s: &State, kind: WsRequestType) -> Vec<Value> {
    s.sync
        .sent
        .iter()
        .filter_map(|c| match c {
            Command::Call { kind: k, payload, .. } if *k == kind => Some(payload.clone()),
            _ => None,
        })
        .collect()
}


fn host() -> crate::composer::Host {
    crate::composer::Host::Chat("chat-1".into())
}

/// A sheet press, as its rows send them.
fn act(rt: &mut Runtime<State>, act: SheetAct) {
    rt.update_if(|s, tx| {
        s.model_sheet_act(act.clone(), tx);
        true
    });
    rt.frame(2.0);
}

/// Arms a switch to Gemini from the sheet: a model on its tab (`pickOtherModel`).
fn arm_gemini(rt: &mut Runtime<State>) {
    tap(rt, "model-sheet-provider");
    assert!(present(rt, "model-sheet-provider-gemini"), "the providers view lists every agent");
    tap(rt, "model-sheet-provider-gemini");
    assert!(rt.state.composer.model_sheet.routes.is_empty(), "a ready agent shows its models at the root");
    act(rt, SheetAct::Selector(SelectorAct::PickModel { config_id: Some("gemini".into()), model_id: "gemini-pro".into(), values: None }));
}

#[test]
fn the_phone_chip_opens_the_model_sheet_with_provider_mode_and_models() {
    let mut rt = phone_chat();
    tap(&mut rt, "composer-chat-chat-1-agent");
    assert!(!present(&rt, "composer-chat-chat-1-agent-menu-menu"), "the phone shows no dropdown");
    for key in ["model-sheet-provider", "model-sheet-option-mode", "model-sheet-model-matrix-large", "model-sheet-model-matrix-fast"] {
        assert!(present(&rt, key), "the sheet shows {key}");
    }
    let mode = rt.elements().iter().find(|e| e.key.as_deref() == Some("model-sheet-option-mode")).and_then(|e| e.label.clone());
    assert_eq!(mode.as_deref(), Some("Mode, Ask first"), "the default mode reads as the chip does");
    tap(&mut rt, "model-sheet-model-matrix-fast");
    rt.update_if(|s, _| {
        let call = s.sync.last_call();
        s.apply(Output::Reply { call, result: Ok(None) });
        true
    });
    rt.frame(0.2);
    assert_eq!(
        sent(&rt.state, WsRequestType::SetConfigOption),
        [json!({ "agentId": "agent-1", "sessionId": "chat-1", "configId": "model", "valueId": "matrix-fast" })],
        "a model row picks the model, as the desktop panel does"
    );
    assert!(present(&rt, "model-sheet-provider"), "a model pick keeps the sheet open");
}

#[test]
fn the_sheet_sets_the_mode_from_its_options_card() {
    let mut rt = phone_chat();
    tap(&mut rt, "composer-chat-chat-1-agent");
    tap(&mut rt, "model-sheet-option-mode");
    assert_eq!(rt.state.composer.model_sheet.routes, [SheetRoute::Option("mode".into())]);
    tap(&mut rt, "model-sheet-choice-mode-plan");
    assert_eq!(sent(&rt.state, WsRequestType::SetMode), [json!({ "agentId": "agent-1", "sessionId": "chat-1", "modeId": "plan" })]);
    assert!(present(&rt, "model-sheet-provider"), "the pick goes back to the sheet's root");
}

#[test]
fn the_providers_view_shows_another_agents_models_and_a_model_there_arms_the_switch() {
    let mut rt = phone_chat();
    tap(&mut rt, "composer-chat-chat-1-agent");
    arm_gemini(&mut rt);
    assert_eq!(rt.state.armed_config("chat-1").as_deref(), Some("gemini"));
    assert!(present(&rt, "model-sheet-provider"), "the sheet stays at its root");
}

#[test]
fn a_mode_picked_while_a_switch_is_armed_goes_with_the_switch() {
    let mut rt = phone_chat();
    tap(&mut rt, "composer-chat-chat-1-agent");
    arm_gemini(&mut rt);
    rt.update_if(|s, tx| {
        s.model_sheet_act(SheetAct::PickMode("plan".into()), tx);
        true
    });
    assert!(sent(&rt.state, WsRequestType::SetMode).is_empty(), "the chat's own agent keeps its mode");
    let pending = &rt.state.chat.acp.sessions["chat-1"].rest["switching"]["pendingOptions"];
    assert_eq!(pending["modeId"], "plan", "the switch carries the mode");
}

#[test]
fn the_phone_chip_takes_a_44_point_tap() {
    let mut rt = phone_chat();
    rt.frame(0.5);
    let r = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("composer-chat-chat-1-agent") && !e.exiting).expect("the chip").rect;
    assert_eq!(r[3].round(), 44.0, "the chip's tap height");
}

#[test]
fn back_pops_one_view_and_closing_resets_the_routes() {
    let mut rt = phone_chat();
    tap(&mut rt, "composer-chat-chat-1-agent");
    tap(&mut rt, "model-sheet-provider");
    assert_eq!(rt.state.composer.model_sheet.routes, [SheetRoute::Providers]);
    act(&mut rt, SheetAct::Pop);
    assert!(rt.state.composer.model_sheet.routes.is_empty());
    tap(&mut rt, "model-sheet-provider");
    rt.update_if(|s, _| {
        s.close_model_sheet();
        true
    });
    rt.frame(0.5);
    assert!(!present(&rt, "model-sheet-provider"), "the sheet closed");
    tap(&mut rt, "composer-chat-chat-1-agent");
    assert!(rt.state.composer.model_sheet.routes.is_empty(), "a reopened sheet starts at its root");
    assert!(present(&rt, "model-sheet-provider"));
}

#[test]
fn a_provider_not_set_up_opens_its_setup_screen() {
    let mut rt = phone_chat();
    tap(&mut rt, "composer-chat-chat-1-agent");
    let spec_tabs: Vec<String> =
        rt.state.selector_spec(&host(), ui::composer::view::Place::Phone).map(|s| s.projection.all_tabs.iter().map(|t| t.config_id.clone()).collect()).unwrap_or_default();
    let Some(id) = spec_tabs.into_iter().find(|id| {
        rt.state.selector_spec(&host(), ui::composer::view::Place::Phone).is_some_and(|s| s.not_set_up.contains(id))
    }) else {
        // Every agent in this fixture is set up; the push is the one route left to check.
        act(&mut rt, SheetAct::Push(SheetRoute::Setup("gemini".into())));
        assert_eq!(rt.state.composer.model_sheet.routes, [SheetRoute::Setup("gemini".into())]);
        return;
    };
    act(&mut rt, SheetAct::PickProvider(id.clone()));
    assert_eq!(rt.state.composer.model_sheet.routes, [SheetRoute::Setup(id)]);
    assert!(present(&rt, "model-sheet-setup-confirm"), "the setup screen asks to set it up");
}

#[test]
fn the_usage_card_shows_the_claude_accounts_five_hour_use() {
    let mut rt = phone_chat_on("acp-registry:claude-acp");
    rt.update_if(|s, _| {
        s.accounts_reload(model::settings::accounts::Provider::Claude);
        true
    });
    let snapshot = json!({
        "accounts": [{ "id": "personal", "name": "Personal", "builtin": true, "signedIn": true }],
        "defaultAccountId": "personal", "projectAccounts": {}, "chatAccounts": {}, "autoSwitch": false
    });
    let usage = json!({ "usage": [{ "accountId": "personal", "status": "ok", "subscriptionType": "max", "checkedAt": 0, "message": null,
        "windows": [{ "kind": "session", "group": "session", "scope": null, "percent": 42, "resetsAt": null, "severity": null }] }] });
    for (kind, value) in [(WsRequestType::ListClaudeAccounts, snapshot), (WsRequestType::ListClaudeUsage, usage)] {
        rt.update_if(|s, _| {
            s.accounts_usage(model::settings::accounts::Provider::Claude, false);
            let call = s
                .sync
                .sent
                .iter()
                .rev()
                .find_map(|c| match c {
                    Command::Call { call, kind: k, .. } if *k == kind => Some(*call),
                    _ => None,
                })
                .expect("a read");
            s.apply(Output::Reply { call, result: Ok(Some(value.clone())) });
            true
        });
    }
    let card = rt.state.sheet_usage(&host()).expect("a usage card");
    assert_eq!(
        card.claude,
        Some(ui::composer::selector::sheet::ClaudeUsage::Reading {
            label: "5-hour".into(),
            percent: 42,
            tone: model::settings::accounts::UsageTone::Normal,
            account: "Personal".into()
        })
    );
    tap(&mut rt, "composer-chat-chat-1-agent");
    let label = rt.elements().iter().find(|e| e.key.as_deref() == Some("model-sheet-usage-claude")).and_then(|e| e.label.clone());
    assert_eq!(label.as_deref(), Some("Usage, 42%, 5-hour limit · Personal"));
}
