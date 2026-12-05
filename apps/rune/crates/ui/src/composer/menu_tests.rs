use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::connectors::{Brand, brand_of};
use super::menu::{Row, option_sections};

fn effort() -> Value {
    json!({ "id": "effort", "name": "Effort", "category": "thought_level", "type": "select", "currentValue": "low",
        "options": [{ "value": "low", "name": "Low" }, { "value": "high", "name": "High", "description": "Think longer" }] })
}

fn headings(sections: &[super::menu::Section]) -> Vec<String> {
    sections.iter().map(|s| s.heading.clone().unwrap_or_default()).collect()
}

#[test]
fn each_config_option_is_a_section_under_its_category_heading() {
    let model = json!({ "id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "a",
        "options": [{ "value": "a", "name": "A" }] });
    let custom = json!({ "id": "tone", "name": "Tone", "type": "select", "currentValue": "x", "options": [{ "value": "x", "name": "X" }] });
    let sections = option_sections(&[model, effort(), custom], &BTreeMap::new(), None, "");
    assert_eq!(headings(&sections), ["Model", "Thinking Level", "Tone"]);
    assert_eq!(sections[1].items[1].description.as_deref(), Some("Think longer"));
}

#[test]
fn a_live_pick_marks_the_selected_value_over_the_advertised_one() {
    let live = BTreeMap::from([("effort".to_owned(), "high".to_owned())]);
    let sections = option_sections(&[effort()], &live, None, "");
    let rows: Vec<(String, bool)> = sections[0].items.iter().map(|i| (i.label.clone(), i.row.selected())).collect();
    assert_eq!(rows, [("Low".to_owned(), false), ("High".to_owned(), true)]);
    assert!(matches!(&sections[0].items[1].row, Row::Config { config_id, value_id, .. } if config_id == "effort" && value_id == "high"));
}

#[test]
fn a_duplicate_thinking_option_adds_no_second_section() {
    let mut second = effort();
    second["id"] = json!("effort-2");
    assert_eq!(headings(&option_sections(&[effort(), second], &BTreeMap::new(), None, "")), ["Thinking Level"]);
}

#[test]
fn the_filter_matches_value_names_descriptions_and_the_option_name() {
    let none = BTreeMap::new();
    let by_value = option_sections(&[effort()], &none, None, "hi");
    assert_eq!(by_value[0].items.len(), 1);
    assert_eq!(option_sections(&[effort()], &none, None, "longer")[0].items[0].label, "High");
    assert_eq!(option_sections(&[effort()], &none, None, "EFFORT")[0].items.len(), 2);
    assert!(option_sections(&[effort()], &none, None, "zzz").is_empty(), "an empty section is dropped");
}

#[test]
fn modes_show_only_without_config_options() {
    let modes = json!({ "currentModeId": "plan", "availableModes": [{ "id": "ask", "name": "Ask first" }, { "id": "plan", "name": "Plan", "description": "Read only" }] });
    let sections = option_sections(&[], &BTreeMap::new(), Some(&modes), "");
    assert_eq!(headings(&sections), ["Mode"]);
    assert!(matches!(&sections[0].items[1].row, Row::Mode { mode_id, selected: true } if mode_id == "plan"));
    assert_eq!(headings(&option_sections(&[effort()], &BTreeMap::new(), Some(&modes), "")), ["Thinking Level"]);
    assert!(option_sections(&[], &BTreeMap::new(), None, "").is_empty());
}

#[test]
fn connector_names_pick_their_brand_logo() {
    assert_eq!(brand_of("My Gmail"), Some(Brand::Gmail));
    assert_eq!(brand_of("github-mcp"), Some(Brand::Github));
    assert_eq!(brand_of("NOTION"), Some(Brand::Notion));
    assert_eq!(brand_of("linear"), None);
}
