use serde_json::json;

use super::*;
use crate::bots::McpMode;

fn ids(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_string()).collect()
}

#[test]
fn inherit_lets_the_session_keep_its_servers() {
    let entries = vec!["a", "b"];
    let selected = select_entries(McpMode::Inherit, &ids(&["a"]), &entries, |entry| Some(entry));
    assert!(selected.is_none());
}

#[test]
fn isolated_keeps_only_the_selected_ids_in_order() {
    let entries = vec!["a", "b", "c"];
    let selected = select_entries(
        McpMode::Isolated,
        &ids(&["c", "a"]),
        &entries,
        |entry| Some(entry),
    )
    .expect("isolated returns a selection");
    assert_eq!(selected, vec![&"a", &"c"]);
}

#[test]
fn isolated_with_an_empty_selection_returns_no_servers() {
    let entries = vec!["a", "b"];
    let selected = select_entries(McpMode::Isolated, &[], &entries, |entry| Some(entry))
        .expect("isolated returns a selection");
    assert!(selected.is_empty());
}

#[test]
fn stored_entries_skip_unknown_ids_and_map_to_wire_names() {
    let entries = vec![
        json!({ "id": "srv-a", "name": "Docs" }),
        json!({ "id": "srv-b", "name": "Search" }),
    ];
    let selected = select_stored_entries(McpMode::Isolated, &ids(&["srv-a", "missing"]), &entries)
        .expect("isolated");
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0]["id"], "srv-a");

    let allowed = allowed_wire_names(McpMode::Isolated, &ids(&["srv-a", "missing"]), &entries)
        .expect("isolated");
    assert!(allowed.contains("srv-a"));
    assert!(allowed.contains("Docs"));
    assert!(allowed.contains("missing"));
    assert!(!allowed.contains("Search"));

    let none = allowed_wire_names(McpMode::Isolated, &[], &entries).expect("isolated");
    assert!(none.is_empty());
    assert!(allowed_wire_names(McpMode::Inherit, &ids(&["srv-a"]), &entries).is_none());
}
