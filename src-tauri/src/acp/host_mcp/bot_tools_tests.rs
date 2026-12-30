//! The memory tools as the parent serves them: the two schemas, and what a
//! call does to the bot's files.

use std::fs;

use serde_json::json;

use super::bot_tools::{definitions, memory_reply};
use crate::bots::{MemoryMode, SessionPackage};

fn package(dir: &std::path::Path, mode: MemoryMode) -> SessionPackage {
    fs::write(dir.join("MEMORY.md"), "<!-- one fact per line -->\n").unwrap();
    SessionPackage {
        slug: "dev".into(),
        name: "Dev".into(),
        instructions: String::new(),
        memory_mode: mode,
        bot_dir: dir.to_path_buf(),
            engine_binding: Default::default(),
        mcp_mode: crate::bots::McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        extra_args: Vec::new(),
        permission_bias: Default::default(),
        default_working_dir: None,
        fingerprint: String::new(),
        skills: Vec::new(),
    }
}

#[test]
fn the_schemas_name_both_tools_and_their_required_field() {
    let definitions = definitions();

    assert_eq!(definitions.len(), 2);
    assert_eq!(definitions[0]["name"], json!("bot_memory_save"));
    assert_eq!(definitions[0]["inputSchema"]["required"][0], json!("fact"));
    assert_eq!(definitions[1]["name"], json!("bot_memory_forget"));
    assert_eq!(definitions[1]["inputSchema"]["required"][0], json!("needle"));
}

#[test]
fn a_save_writes_one_dated_line() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Trellis);

    let reply = memory_reply(
        &bot,
        "bot_memory_save",
        json!({ "fact": "prefers small diffs" }),
        "2026-12-13",
    )
    .unwrap();

    assert_eq!(reply["line"], json!("2026-12-13 prefers small diffs"));
    assert_eq!(reply["appended"], json!(true));
    assert!(fs::read_to_string(dir.path().join("MEMORY.md"))
        .unwrap()
        .contains("2026-12-13 prefers small diffs"));
}

#[test]
fn a_save_with_a_topic_reports_where_the_detail_went() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Trellis);

    let reply = memory_reply(
        &bot,
        "bot_memory_save",
        json!({ "fact": "chose A", "topic": "decisions", "detail": "A nests better." }),
        "2026-12-13",
    )
    .unwrap();

    assert_eq!(reply["topic"], json!("memory/decisions.md"));
    assert!(dir.path().join("memory/decisions.md").is_file());
}

#[test]
fn a_forget_reports_how_many_lines_went() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Trellis);
    memory_reply(&bot, "bot_memory_save", json!({ "fact": "ships on Fridays" }), "2026-12-01")
        .unwrap();

    let reply = memory_reply(&bot, "bot_memory_forget", json!({ "needle": "fridays" }), "2026-12-13")
        .unwrap();

    assert_eq!(reply["removed"], json!(1));
}

#[test]
fn a_bot_that_keeps_memory_elsewhere_is_refused_by_the_tool_itself() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Native);

    let error = memory_reply(&bot, "bot_memory_save", json!({ "fact": "x" }), "2026-12-13")
        .unwrap_err();

    assert!(error.contains("does not keep its memory"), "{error}");
}

#[test]
fn a_malformed_call_names_what_is_missing() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Trellis);

    let error = memory_reply(&bot, "bot_memory_save", json!({}), "2026-12-13").unwrap_err();
    assert!(error.contains("needs a `fact`"), "{error}");
    let error = memory_reply(&bot, "bot_memory_forget", json!({}), "2026-12-13").unwrap_err();
    assert!(error.contains("needs a `needle`"), "{error}");
    let error = memory_reply(&bot, "bot_memory_wipe", json!({}), "2026-12-13").unwrap_err();
    assert!(error.contains("unknown bot memory tool"), "{error}");
}

#[test]
fn the_item_tools_operate_against_the_bot_item_store() {
    let dir = tempfile::tempdir().unwrap();
    let bots = crate::bots::Bots::new(dir.path());
    bots.save(crate::bots::SaveBotRequest {
        slug: None,
        name: "Dev".into(),
        avatar: None,
        engine_binding: Default::default(),
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
        enabled: true,
    })
    .unwrap();
    let items = crate::bots::items::BotItems::open(dir.path()).unwrap();
    let added = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_add",
        json!({ "title": "Ship it", "doneMeans": "tests green" }),
        1_000,
        None,
    )
    .unwrap();
    let id = added["id"].as_str().unwrap().to_string();
    let listed =
        super::bot_tools::item_reply(&items, "dev", "bot_item_list", json!({}), 1_000, None)
            .unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    let commented = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_comment",
        json!({ "id": id, "body": "Ready for review" }),
        1_100,
        None,
    )
    .unwrap();
    assert_eq!(commented["events"].as_array().unwrap().len(), 2);
    let snoozed = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_snooze",
        json!({ "id": id, "snoozedUntil": 5_000 }),
        1_200,
        None,
    )
    .unwrap();
    assert_eq!(snoozed["item"]["status"], json!("snoozed"));
    assert_eq!(snoozed["item"]["snoozedUntil"], json!(5_000));
    let done = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_done",
        json!({ "id": id }),
        2_000,
        None,
    )
    .unwrap();
    assert_eq!(done["item"]["status"], json!("done"));
    let listed =
        super::bot_tools::item_reply(&items, "dev", "bot_item_list", json!({}), 2_000, None)
            .unwrap();
    let row = &listed.as_array().unwrap()[0];
    for field in ["id", "title", "status", "waitingNote", "updatedAt"] {
        assert!(row.get(field).is_some(), "missing {field}");
    }
    for field in ["description", "doneMeans", "links", "pendingAsk", "events"] {
        assert!(row.get(field).is_none(), "summary leaked {field}");
    }
    let parsed = super::bot_tools::tool_set(true, true, false);
    let names: Vec<&str> = parsed.iter().map(|tool| tool.name.as_ref()).collect();
    assert_eq!(
        names,
        vec![
            "bot_memory_save",
            "bot_memory_forget",
            "bot_item_add",
            "bot_item_list",
            "bot_item_show",
            "bot_item_comment",
            "bot_item_link",
            "bot_item_update",
            "bot_item_set",
            "bot_item_snooze",
            "bot_item_done",
            "bot_item_cancel",
            "bot_list",
            "bot_send",
            "bot_reply",
            "bot_control_dispatch",
        ]
    );
}

#[test]
fn the_definitions_survive_the_childs_strict_parser() {
    let parsed = crate::acp::host_mcp::comu_tools::parse_tool_definitions(definitions());

    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].name.as_ref(), "bot_memory_save");
}

#[test]
fn composio_tool_set_lists_only_the_two_host_proxy_tools_when_enabled() {
    let parsed = super::bot_tools::tool_set(false, false, true);
    let names: Vec<&str> = parsed.iter().map(|tool| tool.name.as_ref()).collect();
    assert_eq!(names, vec!["bot_composio_search", "bot_composio_execute"]);
    assert!(super::bot_tools::tool_set(false, false, false).is_empty());
    let definitions = super::bot_tools::composio_definitions();
    let execute = definitions
        .iter()
        .find(|definition| definition["name"] == json!("bot_composio_execute"))
        .expect("execute schema");
    assert_eq!(execute["inputSchema"]["required"], json!(["tool_slug"]));
    assert!(
        definitions
            .iter()
            .find(|definition| definition["name"] == json!("bot_composio_search"))
            .is_some()
    );
}

#[test]
fn bot_send_definition_exposes_optional_request_id() {
    let definitions = super::bot_tools::peer_definitions();
    let send = definitions
        .iter()
        .find(|definition| definition["name"] == json!("bot_send"))
        .expect("bot_send schema");
    let properties = &send["inputSchema"]["properties"];
    assert_eq!(properties["request_id"]["type"], json!("string"));
    assert_eq!(properties["request_id"]["minLength"], json!(1));
    assert_eq!(properties["request_id"]["maxLength"], json!(200));
    assert_eq!(properties["chat"]["type"], json!("string"));
    assert!(properties["chat"]["description"]
        .as_str()
        .unwrap_or_default()
        .contains("main chat"));
    let required = send["inputSchema"]["required"].as_array().unwrap();
    assert!(!required.iter().any(|key| key == "request_id"));
    assert!(!required.iter().any(|key| key == "chat"));
}

#[test]
fn bot_control_dispatch_definition_names_action_and_optional_targets() {
    let definitions = super::bot_tools::peer_definitions();
    let control = definitions
        .iter()
        .find(|definition| definition["name"] == json!("bot_control_dispatch"))
        .expect("bot_control_dispatch schema");
    let properties = &control["inputSchema"]["properties"];
    assert_eq!(properties["action"]["enum"], json!(["cancel", "interrupt"]));
    assert_eq!(properties["mail_id"]["type"], json!("string"));
    assert_eq!(properties["item_id"]["type"], json!("string"));
    assert_eq!(properties["reason"]["type"], json!("string"));
    assert_eq!(control["inputSchema"]["required"], json!(["action"]));
    assert!(control["description"]
        .as_str()
        .unwrap_or_default()
        .contains("from_bot_slug"));
}

fn save_named_bot(bots: &crate::bots::Bots, name: &str) {
    bots.save(crate::bots::SaveBotRequest {
        slug: None,
        name: name.to_string(),
        avatar: None,
        engine_binding: Default::default(),
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
        enabled: true,
    })
    .unwrap();
}

#[test]
fn peer_dispatched_bot_cannot_escalate_needs_you_and_hands_off_to_parent() {
    use crate::bots::dispatch::PeerDispatchContext;
    use crate::bots::items::{ItemAsk, ItemAuthorKind, ItemStatus, SetStatusRequest};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let bots = crate::bots::Bots::new(root);
    save_named_bot(&bots, "Arch");
    save_named_bot(&bots, "Dev");
    let items = crate::bots::items::BotItems::open(root).unwrap();

    let parent = super::bot_tools::item_reply(
        &items,
        "arch",
        "bot_item_add",
        json!({ "title": "Parent task" }),
        1_000,
        None,
    )
    .unwrap();
    let parent_id = parent["id"].as_str().unwrap().to_string();
    let parent_number = parent["number"].as_i64().unwrap();
    let context = PeerDispatchContext {
        from_bot_slug: "arch".to_string(),
        mail_id: "mail-1".to_string(),
        parent_item_id: Some(parent_number),
    };

    for input in [
        json!({
            "title": "Escalate directly",
            "status": "needs_you",
            "pendingAsk": { "question": "Which option?", "options": ["A", "B"] }
        }),
        json!({
            "title": "Implicit needs_you",
            "pendingAsk": { "question": "Which option?" }
        }),
    ] {
        let error = super::bot_tools::item_reply(
            &items,
            "dev",
            "bot_item_add",
            input,
            2_000,
            Some(&context),
        )
        .unwrap_err();
        assert!(error.contains("bot_reply"), "{error}");
        assert!(error.contains("@arch"), "{error}");
        assert!(error.contains("needs_you"), "{error}");
    }

    let child = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_add",
        json!({ "title": "Do subtask" }),
        2_100,
        Some(&context),
    )
    .unwrap();
    assert_eq!(child["parentItemId"], json!(parent_number));
    assert_eq!(child["status"], json!("planned"));
    let child_id = child["id"].as_str().unwrap().to_string();

    let error = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_set",
        json!({
            "id": child_id,
            "status": "needs_you",
            "pendingAsk": { "question": "Ask the owner?" }
        }),
        2_200,
        Some(&context),
    )
    .unwrap_err();
    assert!(error.contains("bot_reply"), "{error}");
    assert!(error.contains("@arch"), "{error}");
    assert!(error.contains("needs_you"), "{error}");

    // The owner talking directly to the dispatching bot can still create and
    // move items into needs_you.
    let direct_ask = super::bot_tools::item_reply(
        &items,
        "arch",
        "bot_item_add",
        json!({
            "title": "Owner decision",
            "status": "needs_you",
            "pendingAsk": { "question": "Ship it?", "options": ["Yes", "No"] }
        }),
        2_300,
        None,
    )
    .unwrap();
    assert_eq!(direct_ask["status"], json!("needs_you"));
    let direct_item = super::bot_tools::item_reply(
        &items,
        "arch",
        "bot_item_add",
        json!({ "title": "Owner follow-up" }),
        2_400,
        None,
    )
    .unwrap();
    let direct_item_id = direct_item["id"].as_str().unwrap().to_string();
    let direct_set = super::bot_tools::item_reply(
        &items,
        "arch",
        "bot_item_set",
        json!({
            "id": direct_item_id,
            "status": "needs_you",
            "pendingAsk": { "question": "Confirm?" }
        }),
        2_500,
        None,
    )
    .unwrap();
    assert_eq!(direct_set["item"]["status"], json!("needs_you"));

    // Finishing a delegated child hands it back to the upstream bot and writes
    // the delivery summary onto the parent timeline.
    let done = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_done",
        json!({ "id": child_id, "comment": "Submitted patch" }),
        3_000,
        Some(&context),
    )
    .unwrap();
    assert_eq!(done["item"]["status"], json!("done"));
    assert_eq!(done["item"]["handoffToBotSlug"], json!("arch"));
    assert_eq!(done["item"]["parentItemId"], json!(parent_number));
    let parent_detail = items.get("arch", &parent_id).unwrap().unwrap();
    assert!(parent_detail.events.iter().any(|event| {
        event.kind == crate::bots::items::ItemEventKind::Comment
            && event.body.contains("子事项")
            && event.body.contains("已转交 @Arch")
            && event.body.contains("Submitted patch")
    }));

    let listed =
        super::bot_tools::item_reply(&items, "dev", "bot_item_list", json!({}), 3_100, None)
            .unwrap();
    let child_row = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == json!(child_id))
        .expect("child item listed");
    assert_eq!(child_row["handoffToBotSlug"], json!("arch"));
    assert_eq!(child_row["parentItemId"], json!(parent_number));

    // Waiting from a delegated child also records the handoff.
    let waiting_child = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_add",
        json!({ "title": "Wait on upstream" }),
        3_200,
        Some(&context),
    )
    .unwrap();
    let waiting_id = waiting_child["id"].as_str().unwrap().to_string();
    let waiting = super::bot_tools::item_reply(
        &items,
        "dev",
        "bot_item_set",
        json!({
            "id": waiting_id,
            "status": "waiting",
            "comment": "Need upstream review"
        }),
        3_300,
        Some(&context),
    )
    .unwrap();
    assert_eq!(waiting["item"]["status"], json!("waiting"));
    assert_eq!(waiting["item"]["handoffToBotSlug"], json!("arch"));

    // Host-level breaker escalation (system author) still reaches the owner's
    // needs_you list and clears the child handoff marker.
    let escalated = items
        .set_status(
            "dev",
            &waiting_id,
            SetStatusRequest {
                status: ItemStatus::NeedsYou,
                snoozed_until: None,
                waiting_note: Some("Permission timed out".to_string()),
                pending_ask: Some(ItemAsk {
                    question: "Retry or stop?".to_string(),
                    options: vec!["Retry".to_string(), "Stop".to_string()],
                    recommended: Some(0),
                }),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: None,
                comment: None,
            },
            ItemAuthorKind::System,
            4_000,
        )
        .unwrap();
    assert_eq!(escalated.item.status, ItemStatus::NeedsYou);
    assert_eq!(escalated.item.handoff_to_bot_slug, None);
    assert!(escalated.item.is_owner_needs_you());
    let owner_needs_you = items.list("dev", Some(ItemStatus::NeedsYou)).unwrap();
    assert!(owner_needs_you.iter().any(|item| item.id == waiting_id));
}

#[test]
fn unreadable_peer_origin_refuses_needs_you_and_pending_ask_instead_of_degrading() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let bots = crate::bots::Bots::new(root);
    save_named_bot(&bots, "Dev");
    let items = crate::bots::items::BotItems::open(root).unwrap();
    let failed = || {
        Err(
            "读取派单邮件 `mail-1` 失败：database disk image is malformed"
                .to_string(),
        )
    };

    for input in [
        json!({
            "title": "Escalate directly",
            "status": "needs_you",
            "pendingAsk": { "question": "Which option?", "options": ["A", "B"] }
        }),
        json!({
            "title": "Implicit needs_you",
            "pendingAsk": { "question": "Which option?" }
        }),
    ] {
        let error = super::bot_tools::item_reply_with_origin(
            &items,
            "dev",
            "bot_item_add",
            input,
            1_000,
            failed(),
            None,
        )
        .unwrap_err();
        assert!(error.contains("派单来源"), "{error}");
        assert!(error.contains("needs_you"), "{error}");
        assert!(error.contains("重试"), "{error}");
    }

    let planned = super::bot_tools::item_reply_with_origin(
        &items,
        "dev",
        "bot_item_add",
        json!({ "title": "Normal work" }),
        1_100,
        failed(),
        None,
    )
    .unwrap();
    let id = planned["id"].as_str().unwrap().to_string();
    let error = super::bot_tools::item_reply_with_origin(
        &items,
        "dev",
        "bot_item_set",
        json!({
            "id": id,
            "status": "needs_you",
            "pendingAsk": { "question": "Ask owner?" }
        }),
        1_200,
        failed(),
        None,
    )
    .unwrap_err();
    assert!(error.contains("派单来源"), "{error}");
    assert!(error.contains("needs_you"), "{error}");
}
