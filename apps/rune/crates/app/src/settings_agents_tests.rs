use client::ws::{Command, Output};
use rune::Runtime;
use serde_json::{Value, json};
use troupe_protocol::ws::{WsError, WsRequestType};

use crate::State;
use crate::composer::Host;
use crate::tests::{present, runtime_with, tap};

const DROID: &str = "acp-registry:droid";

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

fn agent_writes(rt: &Runtime<State>) -> Vec<(u64, Value)> {
    calls(rt, WsRequestType::StoreWrite).into_iter().filter(|(_, p)| p["key"] == "shared/lww/acp/agents").collect()
}

fn reply(rt: &mut Runtime<State>, call: u64, result: Result<Value, WsError>) {
    edit(rt, move |s| s.apply(Output::Reply { call, result: result.map(Some) }));
}

fn catalog() -> Value {
    json!({
        "host": { "os": "linux", "arch": "x86_64", "runtimes": {} },
        "agents": [
            { "id": "droid", "name": "Factory Droid", "version": "1.0.0", "description": "Droid agent", "status": "ready", "distribution": { "npx": { "package": "droid@1.0.0" } } },
            { "id": "gemini", "name": "Gemini CLI", "version": "1", "description": "", "status": "install-required", "distribution": { "binary": {} } }
        ]
    })
}

fn saved() -> Value {
    json!([
        { "id": DROID, "configId": DROID, "name": "Factory Droid", "command": "npx", "args": ["-y", "droid@1.0.0"], "env": { "MINE": "1" } },
        { "id": "mine", "configId": "mine", "name": "Mine", "command": "/bin/mine", "args": [], "env": {} }
    ])
}

/// Settings → Agents with the configs read and the catalog in.
fn opened() -> Runtime<State> {
    let mut s = crate::tests::loaded();
    s.call(WsRequestType::StoreRead, json!({ "key": "shared/lww/acp/agents" }), crate::sync::Pending::ReadAgents);
    let read = s
        .sync
        .sent
        .iter()
        .rev()
        .find_map(|c| match c {
            Command::Call { call, kind: WsRequestType::StoreRead, payload, .. } if payload["key"] == "shared/lww/acp/agents" => Some(*call),
            _ => None,
        })
        .expect("the configs are read");
    s.apply(Output::Reply { call: read, result: Ok(Some(json!({ "revision": 3, "value": { "_version": 1, "data": saved() } }))) });
    s.acp_catalog_fetched(Ok(catalog()));
    let mut rt = runtime_with(s, (1280.0, 900.0));
    edit(&mut rt, |s| s.open_settings(Some(model::settings::agents::PAGE)));
    edit(&mut rt, |s| s.acp_catalog_fetched(Ok(catalog())));
    rt
}

fn snapshot(version: &str) -> Value {
    json!({ "source": "network", "fetchedAt": "2026-12-01T10:00:00Z", "agents": [
        { "id": "droid", "name": "Factory Droid", "version": version, "distribution": { "npx": { "package": format!("droid@{version}") } } }
    ] })
}

fn check(rt: &mut Runtime<State>, version: &str) {
    tap(rt, "check-updates");
    let (call, payload) = calls(rt, WsRequestType::FetchAcpRegistrySnapshot).pop().expect("a check");
    assert_eq!(payload, json!({ "reason": "manual" }));
    reply(rt, call, Ok(snapshot(version)));
}

fn toasted(rt: &Runtime<State>, title: &str) -> bool {
    rt.state.toasts.visible().iter().any(|t| t.title == title)
}

#[test]
fn the_page_lists_each_agent_with_its_status() {
    let rt = opened();
    for key in ["settings-available-agents", "agents-filter", "agent-row-droid", "agent-row-gemini", "agent-row-mine", "copy-json", "remove"] {
        assert!(present(&rt, key), "the page shows {key}");
    }
    assert!(!present(&rt, "update"), "no drift before a check");
}

#[test]
fn a_filter_with_no_match_offers_to_clear_it() {
    let mut rt = opened();
    edit(&mut rt, |s| s.agents_ui.filter = rune::TextEdit::new("zzz"));
    assert!(present(&rt, "agents-empty"));
    tap(&mut rt, "clear-filter");
    assert!(present(&rt, "agent-row-droid"));
}

#[test]
fn a_manual_check_shows_the_drift_and_the_update_saves_the_new_pin() {
    let mut rt = opened();
    check(&mut rt, "1.1.0");
    // The summary counts against the whole bundled registry, which this snapshot mostly lacks.
    assert!(rt.state.toasts.visible().iter().any(|t| t.title.ends_with("agent updates available.")));
    assert!(present(&rt, "drift"));
    tap(&mut rt, "update");
    let (call, payload) = calls(&rt, WsRequestType::SetCatalogOptIn).pop().expect("the click is the opt-in");
    assert_eq!(payload, json!({ "enabled": true }));
    reply(&mut rt, call, Ok(Value::Null));
    assert!(rt.state.agents_ui.registry.active_remote);
    edit(&mut rt, |s| s.acp_catalog_fetched(Ok(catalog())));
    let (write, payload) = agent_writes(&rt).pop().expect("the new launch is saved");
    let saved = &payload["value"]["data"][0];
    assert_eq!(saved["args"], json!(["-y", "droid@1.1.0"]));
    assert_eq!(saved["env"], json!({ "MINE": "1" }));
    reply(&mut rt, write, Ok(json!({ "revision": 4 })));
    assert_eq!(rt.state.chat.acp.pending_restart_version(DROID), Some("1.1.0"), "chats on the old version get the banner");
    assert!(toasted(&rt, "Factory Droid updated to 1.1.0 — your next chat with this agent uses the new version."));
    assert!(!rt.state.agents_ui.updates.running(DROID));
    assert!(!present(&rt, "update"), "Update does not come back before the catalog refresh lands");
}

/// An update of droid to 1.1.0 waiting on the catalog read.
fn updating() -> Runtime<State> {
    let mut rt = opened();
    check(&mut rt, "1.1.0");
    tap(&mut rt, "update");
    let (call, _) = calls(&rt, WsRequestType::SetCatalogOptIn).pop().expect("an opt-in");
    reply(&mut rt, call, Ok(Value::Null));
    rt
}

#[test]
fn the_update_saves_onto_the_config_as_saved_now() {
    let mut rt = updating();
    let mut now = saved();
    now[0]["env"] = json!({ "MINE": "2" });
    edit(&mut rt, move |s| s.agents_loaded(Some(now)));
    edit(&mut rt, |s| s.acp_catalog_fetched(Ok(catalog())));
    let (_, payload) = agent_writes(&rt).pop().expect("a save");
    let droid = &payload["value"]["data"][0];
    assert_eq!(droid["env"], json!({ "MINE": "2" }), "a change made while the run went stays");
    assert_eq!(droid["args"], json!(["-y", "droid@1.1.0"]));
}

#[test]
fn a_config_removed_during_its_update_is_not_re_added() {
    let mut rt = updating();
    edit(&mut rt, |s| s.agents_loaded(Some(json!([saved()[1].clone()]))));
    edit(&mut rt, |s| s.acp_catalog_fetched(Ok(catalog())));
    assert!(agent_writes(&rt).is_empty(), "nothing is written");
    assert!(toasted(&rt, "The agent was removed before its update was saved."));
    assert!(!rt.state.agents_ui.updates.running(DROID));
    assert_eq!(rt.state.chat.acp.pending_restart_version(DROID), None);
}

#[test]
fn failed_background_checks_back_off_across_reconnects() {
    let mut rt = opened();
    let checks = |rt: &Runtime<State>| calls(rt, WsRequestType::FetchAcpRegistrySnapshot);
    let reconnect_and_tick = |rt: &mut Runtime<State>, at: f64| {
        edit(rt, move |s| {
            s.now = at;
            s.agents_link_live();
            s.now = at + 5.0;
            s.agents_tick(at + 5.0);
        });
    };
    reconnect_and_tick(&mut rt, 1_000.0);
    let (call, payload) = checks(&rt).pop().expect("a background check");
    assert_eq!(payload, json!({ "reason": "background" }));
    reply(&mut rt, call, Err(WsError { code: "IO".into(), message: "offline".into(), details: None }));
    reconnect_and_tick(&mut rt, 1_010.0);
    assert_eq!(checks(&rt).len(), 1, "a reconnect right after a failure does not ask again");
    assert_eq!(rt.state.agents_ui.next_check, Some(1_065.0), "it retries when the backoff ends");
    edit(&mut rt, |s| {
        s.now = 1_065.0;
        s.agents_tick(1_065.0);
    });
    let (call, _) = checks(&rt).pop().expect("the retry");
    assert_eq!(checks(&rt).len(), 2);
    reply(&mut rt, call, Ok(snapshot("1.0.0")));
    reconnect_and_tick(&mut rt, 1_100.0);
    assert_eq!(checks(&rt).len(), 2, "a success throttles the next for 30 minutes");
}

#[test]
fn an_unreachable_registry_warns_with_the_cached_result() {
    let mut rt = opened();
    tap(&mut rt, "check-updates");
    let (call, _) = calls(&rt, WsRequestType::FetchAcpRegistrySnapshot).pop().expect("a check");
    let mut cached = snapshot("1.0.0");
    cached["source"] = json!("cache");
    reply(&mut rt, call, Ok(cached));
    assert!(toasted(&rt, "Couldn't reach the agent registry."));
    assert!(present(&rt, "latest"), "a current agent says Latest");
}

#[test]
fn a_failed_opt_in_ends_the_update_with_its_reason() {
    let mut rt = opened();
    check(&mut rt, "2.0.0");
    tap(&mut rt, "update");
    let (call, _) = calls(&rt, WsRequestType::SetCatalogOptIn).pop().expect("an opt-in");
    reply(&mut rt, call, Err(WsError { code: "DEGRADED".into(), message: "degraded mode".into(), details: None }));
    assert!(toasted(&rt, "degraded mode"));
    assert!(agent_writes(&rt).is_empty());
    assert!(!rt.state.agents_ui.updates.running(DROID));
}

#[test]
fn removing_a_custom_agent_asks_then_deletes_its_config() {
    let mut rt = opened();
    tap(&mut rt, "remove");
    assert_eq!(rt.state.agents_ui.removing.as_ref().map(|r| r.1.as_str()), Some("Mine"));
    edit(&mut rt, |s| {
        let (id, name) = s.agents_ui.removing.clone().expect("asking");
        s.agents_delete(&id, &name, true);
    });
    let (write, payload) = agent_writes(&rt).pop().expect("the list is saved");
    assert_eq!(payload["value"]["data"].as_array().map(Vec::len), Some(1));
    reply(&mut rt, write, Ok(json!({ "revision": 4 })));
    assert!(toasted(&rt, "Mine removed"));
    assert!(rt.state.agents_ui.removing.is_none());
    assert!(!present(&rt, "agent-row-mine"));
}

#[test]
fn a_failed_path_save_restores_the_list() {
    let mut rt = opened();
    edit(&mut rt, |s| {
        s.agents_ui.paths.insert("mine".into(), rune::TextEdit::new("/opt/mine"));
        s.agents_save_path("mine");
    });
    assert_eq!(rt.state.composer.agents.iter().find(|a| a.id == "mine").map(|a| a.raw["command"].clone()), Some(json!("/opt/mine")));
    let (write, _) = agent_writes(&rt).pop().expect("a save");
    reply(&mut rt, write, Err(WsError { code: "IO".into(), message: "disk full".into(), details: None }));
    assert!(toasted(&rt, "disk full"));
    assert_eq!(rt.state.composer.agents.iter().find(|a| a.id == "mine").map(|a| a.raw["command"].clone()), Some(json!("/bin/mine")));
}

#[test]
fn the_launcher_offers_the_update_for_its_agent() {
    let mut rt = opened();
    check(&mut rt, "1.1.0");
    let host = Host::Launcher("p-a".into());
    edit(&mut rt, |s| s.composer.picked = Some(DROID.into()));
    let t = theme::tokens(theme::DEFAULT_FAMILY, false);
    assert!(rt.state.launcher_update_cta(t, &host, false).is_some());
    assert!(rt.state.launcher_update_cta(t, &Host::Chat("chat-1".into()), false).is_none());
    edit(&mut rt, |s| s.agents_update(DROID, model::settings::agents::Origin::Launcher));
    assert!(rt.state.agents_ui.updates.running(DROID), "Updating… while the run goes");
}
