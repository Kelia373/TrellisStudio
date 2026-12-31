use std::path::{Path, PathBuf};

use agent_client_protocol::schema::v1::{
    PermissionOption, RequestPermissionOutcome, ToolCallUpdate, ToolKind,
};
use serde_json::json;

use super::{ToolAllowlist, ToolPolicies};

fn tool_call(id: &str, kind: Option<&str>, paths: &[&Path]) -> ToolCallUpdate {
    let mut value = json!({ "toolCallId": id });
    if let Some(kind) = kind {
        value["kind"] = json!(kind);
    }
    if !paths.is_empty() {
        value["locations"] = json!(paths
            .iter()
            .map(|p| json!({ "path": p }))
            .collect::<Vec<_>>());
    }
    serde_json::from_value(value).unwrap()
}

fn options(kinds: &[(&str, &str)]) -> Vec<PermissionOption> {
    kinds
        .iter()
        .map(|(id, kind)| {
            serde_json::from_value(json!({ "optionId": id, "name": id, "kind": kind })).unwrap()
        })
        .collect()
}

fn all_options() -> Vec<PermissionOption> {
    options(&[
        ("always", "allow_always"),
        ("once", "allow_once"),
        ("never", "reject_always"),
        ("no", "reject_once"),
    ])
}

struct Fixture {
    dir: tempfile::TempDir,
    policies: ToolPolicies,
}

impl Fixture {
    fn new(kinds: &[ToolKind]) -> Self {
        let mut policies = ToolPolicies::default();
        policies.set("s1".into(), ToolAllowlist::new(kinds.iter().copied()));
        Self {
            dir: tempfile::tempdir().unwrap(),
            policies,
        }
    }

    fn root(&self) -> PathBuf {
        self.dir.path().canonicalize().unwrap()
    }

    /// The chosen option id, or "cancelled"; `None` without an allowlist.
    fn answer(&self, call: &ToolCallUpdate, opts: &[PermissionOption]) -> Option<String> {
        let root = self.root();
        self.policies
            .answer("s1", Some(&root), call, opts)
            .map(|d| match d.outcome {
                RequestPermissionOutcome::Selected(selected) => selected.option_id.0.to_string(),
                _ => "cancelled".to_string(),
            })
    }
}

#[test]
fn a_listed_kind_gets_the_allow_once_option_and_anything_else_reject_once() {
    let f = Fixture::new(&[ToolKind::Fetch, ToolKind::Read]);
    let inside = f.root().join("notes.txt");
    assert_eq!(
        f.answer(&tool_call("t1", Some("fetch"), &[]), &all_options()),
        Some("once".into())
    );
    assert_eq!(
        f.answer(&tool_call("t2", Some("read"), &[&inside]), &all_options()),
        Some("once".into())
    );
    assert_eq!(
        f.answer(&tool_call("t3", Some("execute"), &[]), &all_options()),
        Some("no".into())
    );
}

#[test]
fn a_request_without_a_kind_uses_its_earlier_tool_call_and_an_unknown_one_is_refused() {
    let mut f = Fixture::new(&[ToolKind::Edit, ToolKind::Other]);
    let inside = f.root().join("out.md");
    f.policies
        .note_call("s1", "t1", Some(ToolKind::Edit), Some(vec![inside]), None, None);
    assert_eq!(
        f.answer(&tool_call("t1", None, &[]), &all_options()),
        Some("once".into())
    );
    assert_eq!(
        f.answer(&tool_call("t9", None, &[]), &all_options()),
        Some("no".into())
    );
}

#[test]
fn a_file_tool_is_allowed_only_inside_the_working_directory_and_off_protected_paths() {
    let f = Fixture::new(&[ToolKind::Read, ToolKind::Edit]);
    let root = f.root();
    std::fs::create_dir(root.join("docs")).unwrap();
    let answer = |kind: &str, path: PathBuf| {
        f.answer(&tool_call("t", Some(kind), &[&path]), &all_options())
            .unwrap()
    };
    assert_eq!(answer("edit", root.join("docs/new/report.md")), "once");
    assert_eq!(answer("read", root.join("docs/../README.md")), "once");
    assert_eq!(answer("read", PathBuf::from("/etc/passwd")), "no");
    assert_eq!(answer("read", root.join("../outside.txt")), "no");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc", root.join("docs/escape")).unwrap();
        assert_eq!(answer("read", root.join("docs/escape/passwd")), "no");
        // The OS follows `link` before `..`, so this names `outside/secret.txt`.
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir(outside.path().join("sub")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("sub"), root.join("docs/link")).unwrap();
        assert_eq!(answer("read", root.join("docs/link/../secret.txt")), "no");
        assert_eq!(answer("edit", root.join("docs/link/../new.md")), "no");
        assert_eq!(answer("read", root.join("docs/link/../../x")), "no");
    }
    assert_eq!(answer("read", root.join(".env.local")), "no");
    assert_eq!(answer("edit", root.join(".git/hooks/pre-commit")), "no");
    assert_eq!(
        answer("edit", root.join(".claude/settings.local.json")),
        "no"
    );
    assert_eq!(answer("edit", root.join("sub/.mcp.json")), "no");
    assert_eq!(answer("edit", root.join(".Claude/settings.json")), "no");
    assert_eq!(answer("read", root.join(".ENV")), "no");
    assert_eq!(answer("edit", root.join(".git./config")), "no");
    assert_eq!(answer("edit", root.join(".github/workflows/ci.yml")), "no");
    assert_eq!(answer("read", PathBuf::from("notes.txt")), "no");
    assert_eq!(answer("edit", PathBuf::from("~/.bashrc")), "no");
    assert_eq!(
        f.answer(&tool_call("t", Some("read"), &[]), &all_options()),
        Some("no".into())
    );
}

#[test]
fn a_mode_switch_is_never_allowed() {
    let f = Fixture::new(&[ToolKind::SwitchMode, ToolKind::Other]);
    assert_eq!(
        f.answer(&tool_call("t1", Some("switch_mode"), &[]), &all_options()),
        Some("no".into())
    );
}

#[test]
fn missing_options_fall_back_to_a_refusal_or_a_cancel() {
    let f = Fixture::new(&[ToolKind::Fetch]);
    assert_eq!(
        f.answer(
            &tool_call("t1", Some("fetch"), &[]),
            &options(&[("always", "allow_always"), ("no", "reject_once")])
        ),
        Some("no".into())
    );
    assert_eq!(
        f.answer(
            &tool_call("t2", Some("execute"), &[]),
            &options(&[("once", "allow_once"), ("never", "reject_always")])
        ),
        Some("cancelled".into())
    );
}

fn selected(outcome: Option<RequestPermissionOutcome>) -> Option<String> {
    outcome.map(|outcome| match outcome {
        RequestPermissionOutcome::Selected(selected) => selected.option_id.0.to_string(),
        _ => "cancelled".to_string(),
    })
}

#[test]
fn an_auto_approved_session_gets_allow_once_and_never_allow_always() {
    let mut policies = ToolPolicies::default();
    policies.auto_approve("child-1".to_string());
    let execute = tool_call("t1", Some("execute"), &[]);
    assert_eq!(
        selected(policies.auto_approval(
            "child-1",
            &execute,
            &options(&[("always", "allow_always"), ("once", "allow_once"), ("no", "reject_once")])
        )),
        Some("once".into())
    );
    assert_eq!(
        selected(policies.auto_approval(
            "child-1",
            &execute,
            &options(&[("always", "allow_always"), ("no", "reject_once")])
        )),
        None,
        "a request without allow-once goes to the user"
    );
    assert_eq!(
        selected(policies.auto_approval("chat-1", &execute, &all_options())),
        None,
        "only the approved session"
    );
    policies.forget("child-1");
    assert_eq!(
        selected(policies.auto_approval("child-1", &execute, &all_options())),
        None,
        "a closed session's approval is forgotten"
    );
}

/// Claude asks `ExitPlanMode` as a permission request whose allow options
/// leave plan mode; its kind comes only on the preceding `tool_call`.
#[test]
fn an_auto_approved_session_never_gets_a_mode_switch_or_an_unseen_kind_answered() {
    let mut policies = ToolPolicies::default();
    policies.auto_approve("child-1".to_string());
    let exit_plan = options(&[
        ("acceptEdits", "allow_always"),
        ("default", "allow_once"),
        ("plan", "reject_once"),
    ]);
    assert_eq!(
        selected(policies.auto_approval(
            "child-1",
            &tool_call("t1", Some("switch_mode"), &[]),
            &exit_plan
        )),
        None,
        "a mode switch named on the request goes to the user"
    );
    assert_eq!(
        selected(policies.auto_approval("child-1", &tool_call("t2", None, &[]), &exit_plan)),
        None,
        "a kind the host never saw goes to the user"
    );
    policies.note_auto_call("child-1", "t2", Some(ToolKind::SwitchMode));
    assert_eq!(
        selected(policies.auto_approval("child-1", &tool_call("t2", None, &[]), &exit_plan)),
        None,
        "a mode switch named on the earlier tool call goes to the user"
    );
    policies.note_auto_call("child-1", "t3", Some(ToolKind::Edit));
    assert_eq!(
        selected(policies.auto_approval("child-1", &tool_call("t3", None, &[]), &all_options())),
        Some("once".into()),
        "an earlier tool call's kind answers a request that omits it"
    );
}

#[test]
fn a_session_without_an_allowlist_gets_no_answer() {
    let mut f = Fixture::new(&[ToolKind::Fetch]);
    f.policies.forget("s1");
    assert_eq!(
        f.answer(&tool_call("t1", Some("fetch"), &[]), &all_options()),
        None
    );
}

fn named_call(id: &str, title: &str, raw: Option<serde_json::Value>) -> ToolCallUpdate {
    let mut value = json!({ "toolCallId": id, "title": title });
    if let Some(raw) = raw {
        value["rawInput"] = raw;
    }
    serde_json::from_value(value).unwrap()
}

#[test]
fn host_bot_tools_are_recognized_by_bare_or_mcp_spelling_and_ordinary_tools_are_not() {
    let f = ToolPolicies::default();
    for name in [
        "bot_reply",
        "bot_send",
        "bot_list",
        "bot_item_add",
        "bot_item_update",
        "bot_item_link",
        "bot_control_dispatch",
        "bot_memory_save",
        "bot_group_message",
        "mcp__trellis__bot_reply",
        "mcp__troupe__bot_item_list",
        "troupe:bot_send",
        "troupe.bot_group_retry",
        "Call bot_reply tool",
        "mcp_trellis_bot_memory_forget",
    ] {
        assert!(
            f.is_host_collab_tool("chat-1", &named_call("t", name, None)),
            "{name} must be recognized"
        );
    }
    for title in [
        "npm run watch",
        "my_bot_reply_logger",
        "bot_replication",
        "Call run_command",
    ] {
        assert!(
            !f.is_host_collab_tool("chat-1", &named_call("t", title, None)),
            "{title} must not be recognized"
        );
    }
    let raw = json!({ "tool": "mcp__trellis__bot_list", "body": "hello" });
    assert!(f.is_host_collab_tool("chat-1", &named_call("t2", "Call tool", Some(raw))));
    let body = json!({ "message": "please call bot_reply later" });
    assert!(
        !f.is_host_collab_tool("chat-1", &named_call("t3", "Send message", Some(body))),
        "a message body naming a bot tool is not a tool call"
    );
}

#[test]
fn a_bot_tool_name_seen_only_on_the_earlier_tool_call_answers_a_bare_permission_request() {
    let mut policies = ToolPolicies::default();
    policies.note_call(
        "chat-1",
        "t1",
        None,
        None,
        Some("mcp__trellis__bot_reply".to_string()),
        None,
    );
    let request: ToolCallUpdate = serde_json::from_value(json!({ "toolCallId": "t1" })).unwrap();
    assert!(policies.is_host_collab_tool("chat-1", &request));
    assert!(!policies.is_host_collab_tool("chat-2", &request));
    policies.forget("chat-1");
    assert!(!policies.is_host_collab_tool("chat-1", &request));
}

#[test]
fn auto_allow_prefers_allow_once_and_only_full_access_may_fall_back_to_allow_always() {
    assert_eq!(
        selected(super::auto_allow_outcome(&all_options(), false)),
        Some("once".into())
    );
    // Full access is the explicit unrestricted bypass: it may use allow_always
    // when the agent offers no allow_once.
    assert_eq!(
        selected(super::auto_allow_outcome(
            &options(&[("always", "allow_always"), ("no", "reject_once")]),
            true
        )),
        Some("always".into())
    );
    // Single-call policies (accept-edits, host bot tools) must never widen a
    // request that lacks allow_once into allow_always.
    assert_eq!(
        selected(super::auto_allow_outcome(
            &options(&[("always", "allow_always"), ("no", "reject_once")]),
            false
        )),
        None,
        "single-call approval without allow_once must not choose allow_always"
    );
    assert_eq!(
        selected(super::auto_allow_outcome(
            &options(&[("no", "reject_once")]),
            true
        )),
        None
    );
}
