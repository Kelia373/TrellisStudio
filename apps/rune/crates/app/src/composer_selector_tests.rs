//! The selector's persistence at work: favorites keep React's key and shape with one write in
//! flight, and a saved model list whose read failed is asked again.

use client::ws::{Command, Output};
use serde_json::{Value, json};
use troupe_protocol::ws::{WsError, WsRequestType};
use ui::composer::selector::SelectorAct;

use crate::composer::Host;
use crate::tests::loaded;

/// The store calls sent since `from`, as (call, key, value).
fn store_calls(s: &crate::State, kind: WsRequestType, from: usize) -> Vec<(u64, String, Value)> {
    s.sync.sent[from..]
        .iter()
        .filter_map(|c| match c {
            Command::Call { call, kind: k, payload, .. } if *k == kind => Some((
                *call,
                payload["key"].as_str().unwrap_or_default().to_owned(),
                payload.get("value").cloned().unwrap_or(Value::Null),
            )),
            _ => None,
        })
        .collect()
}

fn ok(s: &mut crate::State, call: u64) {
    s.apply(Output::Reply { call, result: Ok(Some(json!({ "revision": 1 }))) });
}

fn star(model: &str) -> SelectorAct {
    SelectorAct::ToggleFavorite {
        config_id: "agent-1".into(),
        model_id: model.into(),
        options: None,
        in_favorites: false,
    }
}

#[test]
fn favorites_save_one_write_at_a_time_under_reacts_key() {
    let mut s = loaded();
    let host = Host::Launcher("p-a".into());
    let mut tx = rune::Tx::default();
    let from = s.sync.sent.len();
    s.selector_act(&host, star("opus"), &mut tx);
    s.selector_act(&host, star("sonnet"), &mut tx);
    let key = s.device_key("termul.favoriteModels.v1");
    let writes = store_calls(&s, WsRequestType::StoreWrite, from);
    assert_eq!(writes.len(), 1, "the second toggle waits for the first write");
    assert_eq!(writes[0].1, key);
    let first = &writes[0].2;
    assert_eq!(first.as_array().map(Vec::len), Some(1));
    assert_eq!(first[0]["configId"], "agent-1");
    assert_eq!(first[0]["modelId"], "opus");
    assert!(first[0]["addedAt"].as_str().is_some_and(|t| t.ends_with('Z')), "an ISO time");

    ok(&mut s, writes[0].0);
    let writes = store_calls(&s, WsRequestType::StoreWrite, from);
    assert_eq!(writes.len(), 2, "the queued toggle goes out after the reply");
    let models: Vec<&str> = writes[1].2.as_array().unwrap().iter().filter_map(|f| f["modelId"].as_str()).collect();
    assert_eq!(models, ["opus", "sonnet"], "the whole list, both starred");
    ok(&mut s, writes[1].0);
    assert_eq!(s.composer.selector.favorites.list().len(), 2);
}

#[test]
fn a_refused_favorite_write_rolls_the_star_back() {
    let mut s = loaded();
    let host = Host::Launcher("p-a".into());
    let mut tx = rune::Tx::default();
    let from = s.sync.sent.len();
    s.selector_act(&host, star("opus"), &mut tx);
    let writes = store_calls(&s, WsRequestType::StoreWrite, from);
    let error = WsError { code: "store_error".into(), message: "disk full".into(), details: None };
    s.apply(Output::Reply { call: writes[0].0, result: Err(error) });
    assert!(s.composer.selector.favorites.list().is_empty(), "the optimistic star is undone");
}

#[test]
fn a_saved_model_list_whose_read_failed_is_read_again() {
    let mut s = loaded();
    s.agents_loaded(Some(json!([{ "id": "agent-1", "name": "Agent", "command": "agent", "args": [], "env": {} }])));
    let host = Host::Launcher("p-a".into());
    let mut tx = rune::Tx::default();
    let catalog_key = s.device_key("agents/model-catalog/agent-1");
    let catalog_reads = |s: &crate::State, from: usize| -> Vec<u64> {
        store_calls(s, WsRequestType::StoreRead, from).into_iter().filter(|(_, k, _)| *k == catalog_key).map(|(c, _, _)| c).collect()
    };

    let from = s.sync.sent.len();
    s.selector_act(&host, SelectorAct::Open(true), &mut tx);
    let reads = catalog_reads(&s, from);
    assert_eq!(reads.len(), 1, "opening the panel reads the agent's saved list");
    let error = WsError { code: "store_error".into(), message: String::new(), details: None };
    s.apply(Output::Reply { call: reads[0], result: Err(error) });
    assert!(!s.composer.selector.catalogs.is_read("agent-1"), "a failed read records nothing");

    s.selector_act(&host, SelectorAct::Open(false), &mut tx);
    let from = s.sync.sent.len();
    s.selector_act(&host, SelectorAct::Open(true), &mut tx);
    let reads = catalog_reads(&s, from);
    assert_eq!(reads.len(), 1, "the next opening asks again");
    s.apply(Output::Reply { call: reads[0], result: Ok(Some(json!({ "revision": 0 }))) });
    assert!(s.composer.selector.catalogs.is_read("agent-1"), "an empty read is a result");

    s.selector_act(&host, SelectorAct::Open(false), &mut tx);
    let from = s.sync.sent.len();
    s.selector_act(&host, SelectorAct::Open(true), &mut tx);
    assert!(catalog_reads(&s, from).is_empty(), "a resolved read is not repeated");
}
