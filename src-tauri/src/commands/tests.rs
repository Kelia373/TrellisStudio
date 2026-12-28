use super::*;

#[test]
fn test_ipc_result_success() {
    let result: IpcResult<String> = IpcResult::success("test".to_string());
    assert!(result.success);
    assert_eq!(result.data, Some("test".to_string()));
    assert!(result.error.is_none());
    assert!(result.code.is_none());
}

#[test]
fn test_ipc_result_error() {
    let result: IpcResult<String> = IpcResult::error("test error", "TEST_ERROR");
    assert!(!result.success);
    assert!(result.data.is_none());
    assert_eq!(result.error, Some("test error".to_string()));
    assert_eq!(result.code, Some("TEST_ERROR".to_string()));
}

/// Typed idempotent delete contract for `acp_history_delete`: success
/// carries `data: true` (record removed) or `data: false` (already
/// absent / no durable store) — the renderer never string-sniffs errors.
#[test]
fn acp_history_delete_boolean_contract_serializes() {
    let deleted: IpcResult<bool> = IpcResult::success(true);
    let absent: IpcResult<bool> = IpcResult::success(false);
    assert_eq!(deleted.data, Some(true));
    assert_eq!(absent.data, Some(false));
    let json = serde_json::to_value(&absent).unwrap();
    assert_eq!(json["success"], true);
    assert_eq!(json["data"], false);
    assert!(json.get("error").is_none());
}

/// The host-owned list maps `SessionIndexEntry` (camelCase wire) into the
/// renderer's `ChatHistoryIndexEntry` shape unchanged by the ownership
/// transfer: `config:<id>` namespaces collapse back to the bare config id,
/// absent titles/projects fall back to the renderer defaults.
#[test]
fn host_entry_to_desktop_maps_renderer_shape() {
    let entry = crate::acp::SessionIndexEntry {
        bot_slug: None,
        bot_home: None,
        bot_session_kind: None,
        ref_id: None,
        archived_at: None,
        storage_key: "key".to_string(),
        session_id: "s-1".to_string(),
        stable_agent_namespace: Some("config:claude".to_string()),
        runtime_agent_id: Some("runtime-1".to_string()),
        project_id: Some("p-1".to_string()),
        cwd: "/work".to_string(),
        title: Some("Chat".to_string()),
        title_source: None,
        created_at: 10,
        last_activity_at: 20,
        status: crate::acp::PersistedSessionStatus::Active,
        message_count: 3,
        tool_count: 1,
        last_seq: 5,
        discovered: false,
        resume_eligible: true,
        worktree_path: None,
        worktree_branch: None,
        model_id: None,
        model_name: None,
        log_epoch: None,
        continued_from: None,
        kind: crate::acp::session_persistence::SessionKind::Project,
        quick_chat_id: None,
        started_by: None,
    };
    let desktop = host_entry_to_desktop(entry);
    assert_eq!(desktop.base.id, "s-1");
    assert_eq!(desktop.base.agent_id, "runtime-1");
    assert_eq!(desktop.base.agent_config_id.as_deref(), Some("claude"));
    assert_eq!(desktop.base.title, "Chat");
    assert_eq!(desktop.base.cwd, "/work");
    assert_eq!(desktop.base.project_id, "p-1");
    assert_eq!(desktop.base.created_at, 10);
    assert_eq!(desktop.base.last_activity_at, 20);
    assert_eq!(desktop.base.message_count, 3);
    assert!(matches!(
        desktop.base.status,
        crate::acp::ChatHistoryStatus::Active
    ));

    let bare = crate::acp::SessionIndexEntry {
        bot_slug: None,
        bot_home: None,
        bot_session_kind: None,
        ref_id: None,
        archived_at: None,
        storage_key: "k".to_string(),
        session_id: "s-2".to_string(),
        stable_agent_namespace: Some("custom-ns".to_string()),
        runtime_agent_id: None,
        project_id: None,
        cwd: "/w".to_string(),
        title: None,
        title_source: None,
        created_at: 1,
        last_activity_at: 2,
        status: crate::acp::PersistedSessionStatus::Error,
        message_count: 0,
        tool_count: 0,
        last_seq: 0,
        discovered: false,
        resume_eligible: false,
        worktree_path: None,
        worktree_branch: None,
        model_id: None,
        model_name: None,
        log_epoch: None,
        continued_from: None,
        kind: crate::acp::session_persistence::SessionKind::Project,
        quick_chat_id: None,
        started_by: None,
    };
    let desktop = host_entry_to_desktop(bare);
    assert_eq!(desktop.base.agent_id, "");
    assert!(
        desktop.base.agent_config_id.is_none(),
        "non config: namespace must not surface as agentConfigId"
    );
    assert_eq!(desktop.base.title, "Untitled Chat");
    assert_eq!(desktop.base.project_id, "");
    assert!(matches!(
        desktop.base.status,
        crate::acp::ChatHistoryStatus::Error
    ));
}

/// CAP-3 reader parity: the desktop reader serializes the same `modelId` /
/// `modelName` keys the WS reader emits (it serializes `SessionIndexEntry`
/// directly), and omits both keys when the host recorded no model.
#[test]
fn host_entry_to_desktop_model_keys_match_ws_entry_serialization() {
    let mut entry = crate::acp::SessionIndexEntry {
        bot_slug: None,
        bot_home: None,
        bot_session_kind: None,
        ref_id: None,
        archived_at: None,
        storage_key: "key".to_string(),
        session_id: "s-m".to_string(),
        stable_agent_namespace: Some("config:claude".to_string()),
        runtime_agent_id: Some("runtime-1".to_string()),
        project_id: Some("p-1".to_string()),
        cwd: "/work".to_string(),
        title: Some("Chat".to_string()),
        title_source: None,
        created_at: 10,
        last_activity_at: 20,
        status: crate::acp::PersistedSessionStatus::Active,
        message_count: 3,
        tool_count: 1,
        last_seq: 5,
        discovered: false,
        resume_eligible: true,
        worktree_path: None,
        worktree_branch: None,
        model_id: Some("claude-opus".to_string()),
        model_name: Some("Claude Opus".to_string()),
        log_epoch: None,
        continued_from: None,
        kind: crate::acp::session_persistence::SessionKind::Project,
        quick_chat_id: None,
        started_by: None,
    };
    let ws = serde_json::to_value(&entry).unwrap();
    let desktop = serde_json::to_value(host_entry_to_desktop(entry.clone())).unwrap();
    assert_eq!(desktop["modelId"], "claude-opus");
    assert_eq!(desktop["modelName"], "Claude Opus");
    assert_eq!(desktop["modelId"], ws["modelId"]);
    assert_eq!(desktop["modelName"], ws["modelName"]);

    entry.model_id = None;
    entry.model_name = None;
    let ws = serde_json::to_value(&entry).unwrap();
    let desktop = serde_json::to_value(host_entry_to_desktop(entry)).unwrap();
    for json in [&ws, &desktop] {
        assert!(json.get("modelId").is_none());
        assert!(json.get("modelName").is_none());
    }
}

fn host_index_fixture(session_id: &str) -> crate::acp::SessionIndexEntry {
    crate::acp::SessionIndexEntry {
        storage_key: format!("key-{session_id}"),
        session_id: session_id.to_string(),
        stable_agent_namespace: Some("config:claude".to_string()),
        runtime_agent_id: Some("runtime-1".to_string()),
        project_id: Some("p-1".to_string()),
        cwd: "/work".to_string(),
        title: Some("Chat".to_string()),
        title_source: None,
        created_at: 10,
        last_activity_at: 20,
        status: crate::acp::PersistedSessionStatus::Active,
        message_count: 3,
        tool_count: 1,
        last_seq: 5,
        discovered: false,
        resume_eligible: true,
        worktree_path: None,
        worktree_branch: None,
        model_id: Some("claude-opus".to_string()),
        model_name: Some("Claude Opus".to_string()),
        log_epoch: Some("epoch-1".to_string()),
        continued_from: None,
        kind: crate::acp::session_persistence::SessionKind::Project,
        quick_chat_id: None,
        started_by: None,
        bot_slug: None,
        bot_home: None,
        bot_session_kind: None,
        ref_id: None,
        archived_at: None,
    }
}

/// #125: the desktop IPC list must carry the five optional bot/ref layering
/// fields in the same camelCase shape as the WS `SessionIndexEntry` wire type,
/// while omitting absent values (especially `archivedAt`). Checked on real
/// non-empty group, ordinary, and archived records through the converter.
#[test]
fn host_entry_to_desktop_preserves_bot_layering_in_ipc_json() {
    use crate::acp::session_persistence::BotSessionKind;

    let mut group = host_index_fixture("s-group");
    group.title = Some("Group build".to_string());
    group.cwd = "/work/group".to_string();
    group.continued_from = Some("parent-session".to_string());
    group.started_by = Some("parent-session".to_string());
    group.bot_slug = Some("writer".to_string());
    group.bot_home = Some(false);
    group.bot_session_kind = Some(BotSessionKind::Group);
    group.ref_id = Some("group:g1".to_string());
    let group_ws = serde_json::to_value(&group).unwrap();
    let group_json = serde_json::to_value(host_entry_to_desktop(group)).unwrap();
    assert_eq!(
        group_json,
        serde_json::json!({
            "id": "s-group",
            "agentId": "runtime-1",
            "agentConfigId": "claude",
            "title": "Group build",
            "cwd": "/work/group",
            "projectId": "p-1",
            "createdAt": 10,
            "lastActivityAt": 20,
            "messageCount": 3,
            "status": "active",
            "discovered": false,
            "modelId": "claude-opus",
            "modelName": "Claude Opus",
            "continuedFrom": "parent-session",
            "startedBy": "parent-session",
            "botSlug": "writer",
            "botHome": false,
            "botSessionKind": "group",
            "refId": "group:g1"
        })
    );
    for key in ["botSlug", "botHome", "botSessionKind", "refId"] {
        assert_eq!(
            group_json[key], group_ws[key],
            "layering key {key} matches the WS serialization"
        );
    }
    for key in [
        "archivedAt",
        "archived_at",
        "bot_slug",
        "bot_home",
        "bot_session_kind",
        "ref_id",
    ] {
        assert!(
            group_json.get(key).is_none(),
            "group must omit {key}: {group_json}"
        );
    }

    let mut ordinary = host_index_fixture("s-ordinary");
    ordinary.title = Some("Ordinary chat".to_string());
    ordinary.cwd = "/work/chat".to_string();
    ordinary.runtime_agent_id = Some("runtime-ordinary".to_string());
    ordinary.stable_agent_namespace = None;
    ordinary.created_at = 30;
    ordinary.last_activity_at = 40;
    ordinary.message_count = 0;
    ordinary.model_id = None;
    ordinary.model_name = None;
    let ordinary_json = serde_json::to_value(host_entry_to_desktop(ordinary)).unwrap();
    assert_eq!(
        ordinary_json,
        serde_json::json!({
            "id": "s-ordinary",
            "agentId": "runtime-ordinary",
            "title": "Ordinary chat",
            "cwd": "/work/chat",
            "projectId": "p-1",
            "createdAt": 30,
            "lastActivityAt": 40,
            "messageCount": 0,
            "status": "active",
            "discovered": false
        })
    );
    for key in [
        "botSlug",
        "botHome",
        "botSessionKind",
        "refId",
        "archivedAt",
    ] {
        assert!(
            ordinary_json.get(key).is_none(),
            "ordinary must omit {key}: {ordinary_json}"
        );
    }

    let mut archived = host_index_fixture("s-archived");
    archived.title = Some("Archived group chat".to_string());
    archived.cwd = "/work/archive".to_string();
    archived.status = crate::acp::PersistedSessionStatus::Closed;
    archived.model_id = None;
    archived.model_name = None;
    archived.continued_from = None;
    archived.started_by = None;
    archived.bot_slug = Some("reviewer".to_string());
    archived.bot_home = Some(true);
    archived.bot_session_kind = Some(BotSessionKind::Group);
    archived.ref_id = Some("group:g1".to_string());
    archived.archived_at = Some(1_700_000_000_000);
    let archived_json = serde_json::to_value(host_entry_to_desktop(archived)).unwrap();
    assert_eq!(
        archived_json,
        serde_json::json!({
            "id": "s-archived",
            "agentId": "runtime-1",
            "agentConfigId": "claude",
            "title": "Archived group chat",
            "cwd": "/work/archive",
            "projectId": "p-1",
            "createdAt": 10,
            "lastActivityAt": 20,
            "messageCount": 3,
            "status": "closed",
            "discovered": false,
            "botSlug": "reviewer",
            "botHome": true,
            "botSessionKind": "group",
            "refId": "group:g1",
            "archivedAt": 1_700_000_000_000u64
        })
    );
}

/// #125: end-to-end through isolated temp `SessionPersistence` registration and
/// `list_sessions` into `host_entry_to_desktop` + the `IpcResult` JSON envelope.
#[tokio::test]
async fn persisted_group_ordinary_archived_entries_reach_desktop_ipc_json() {
    use crate::acp::session_persistence::{
        BotSessionKind, SessionPersistence, SessionRegistration,
    };

    let root = std::env::temp_dir().join(format!(
        "termul-commands-acp-history-{}",
        uuid::Uuid::new_v4()
    ));
    let cwd = root.join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    let persistence = SessionPersistence::open(root.join("sessions"))
        .await
        .unwrap();
    let registrations = [
        SessionRegistration {
            session_id: "ipc-group".to_string(),
            runtime_agent_id: Some("agent-group".to_string()),
            project_id: Some("p-group".to_string()),
            cwd: cwd.clone(),
            bot_slug: Some("writer".to_string()),
            bot_home: Some(false),
            bot_session_kind: Some(BotSessionKind::Group),
            ref_id: Some("group:g1".to_string()),
            ..Default::default()
        },
        SessionRegistration {
            session_id: "ipc-ordinary".to_string(),
            runtime_agent_id: Some("agent-ordinary".to_string()),
            project_id: Some("p-ordinary".to_string()),
            cwd: cwd.clone(),
            ..Default::default()
        },
        SessionRegistration {
            session_id: "ipc-archived".to_string(),
            runtime_agent_id: Some("agent-archived".to_string()),
            project_id: Some("p-archived".to_string()),
            cwd,
            bot_slug: Some("reviewer".to_string()),
            bot_home: Some(true),
            bot_session_kind: Some(BotSessionKind::Group),
            ref_id: Some("group:g2".to_string()),
            archived_at: Some(42),
            ..Default::default()
        },
    ];
    for registration in registrations {
        let session_id = registration.session_id.clone();
        persistence
            .register_session(registration)
            .await
            .unwrap_or_else(|error| panic!("register {session_id}: {error}"));
    }
    let sessions = persistence
        .list_sessions()
        .into_iter()
        .map(host_entry_to_desktop)
        .collect();
    let ipc = serde_json::to_value(IpcResult::success(DesktopChatHistoryList {
        sessions,
        legacy_import_complete: false,
    }))
    .unwrap();
    let rows = ipc["data"]["sessions"]
        .as_array()
        .expect("IPC sessions array");
    let find = |id: &str| {
        rows.iter()
            .find(|row| row["id"] == id)
            .unwrap_or_else(|| panic!("missing IPC row {id}: {ipc}"))
    };

    let group = find("ipc-group");
    assert_eq!(group["botSlug"], "writer");
    assert_eq!(group["botHome"], false);
    assert_eq!(group["botSessionKind"], "group");
    assert_eq!(group["refId"], "group:g1");
    assert_eq!(group["status"], "active");
    assert_eq!(group["projectId"], "p-group");
    assert!(
        group.get("archivedAt").is_none(),
        "group must omit archivedAt: {group}"
    );
    assert!(group.get("bot_slug").is_none());

    let ordinary = find("ipc-ordinary");
    for key in [
        "botSlug",
        "botHome",
        "botSessionKind",
        "refId",
        "archivedAt",
    ] {
        assert!(
            ordinary.get(key).is_none(),
            "ordinary must omit {key}: {ordinary}"
        );
    }

    let archived = find("ipc-archived");
    assert_eq!(archived["archivedAt"], 42);
    assert_eq!(archived["botSlug"], "reviewer");
    assert_eq!(archived["botHome"], true);
    assert_eq!(archived["botSessionKind"], "group");
    assert_eq!(archived["refId"], "group:g2");

    persistence.shutdown().await.unwrap();
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn sanitize_log_field_escapes_newlines_and_strips_controls() {
    // Newlines/CR/tab are escaped so injected content stays on one line.
    let forged = "oops\n[startup] termul forged line\r\tend";
    let cleaned = sanitize_log_field(forged);
    assert!(!cleaned.contains('\n'));
    assert!(!cleaned.contains('\r'));
    assert!(!cleaned.contains('\t'));
    assert!(cleaned.contains("\\n[startup]"));

    // ESC and other C0 control chars are dropped entirely.
    let with_esc = "a\u{1b}[31mred\u{0007}b";
    assert_eq!(sanitize_log_field(with_esc), "a[31mredb");
}

#[test]
fn sanitize_log_field_truncates_oversized_input() {
    let huge = "x".repeat(MAX_FRONTEND_FIELD_LEN + 100);
    let cleaned = sanitize_log_field(&huge);
    assert!(cleaned.ends_with("…[truncated]"));
    assert!(cleaned.chars().count() <= MAX_FRONTEND_FIELD_LEN + "…[truncated]".chars().count());
}

fn rg_fixture_root(name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("termul_rg_{name}_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("create rg fixture root");
    root
}

#[test]
fn resolve_rg_path_prefers_bundled_name_beside_the_executable() {
    let root = rg_fixture_root("bundle");
    let exe_dir = root.join("Contents").join("MacOS");
    std::fs::create_dir_all(&exe_dir).unwrap();
    let bundled = exe_dir.join(rg_bundled_file_name());
    std::fs::write(&bundled, b"bundle").unwrap();
    // The triple-named file beside the executable must lose to the name
    // Tauri actually ships (`Contents/MacOS/rg`).
    std::fs::write(exe_dir.join(rg_sidecar_name()), b"triple").unwrap();

    let (path, source) = resolve_rg_path_from(None, Some(&exe_dir));
    assert_eq!(source, "sidecar");
    assert_eq!(PathBuf::from(path), bundled);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn resolve_rg_path_uses_dev_triple_name_when_bundle_name_is_absent() {
    let root = rg_fixture_root("dev");
    let cwd = root.join("repo");
    let bin = cwd.join("src-tauri").join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let triple = bin.join(rg_sidecar_name());
    std::fs::write(&triple, b"dev").unwrap();
    let exe_dir = root.join("target").join("debug");
    std::fs::create_dir_all(&exe_dir).unwrap();

    let (path, source) = resolve_rg_path_from(Some(&cwd), Some(&exe_dir));
    assert_eq!(source, "sidecar");
    assert_eq!(PathBuf::from(path), triple);

    let _ = std::fs::remove_dir_all(&root);
}

/// gh-1575: Linux packages install the bundled rg at
/// `/usr/lib/troupe/rg` (not `/usr/bin/rg`, which the distro
/// `ripgrep` package owns). From `/usr/bin` (or `$APPDIR/usr/bin`) the app must
/// pick that copy, even when a distro `rg` sits beside the executable.
#[test]
fn resolve_rg_path_prefers_linux_package_lib_dir_over_distro_rg() {
    let root = rg_fixture_root("linux_pkg");
    let exe_dir = root.join("usr").join("bin");
    let lib_dir = root.join("usr").join("lib").join(LINUX_PACKAGE_RG_DIR);
    std::fs::create_dir_all(&exe_dir).unwrap();
    std::fs::create_dir_all(&lib_dir).unwrap();
    std::fs::write(exe_dir.join(rg_bundled_file_name()), b"distro").unwrap();
    let packaged = lib_dir.join(rg_bundled_file_name());
    std::fs::write(&packaged, b"packaged").unwrap();

    let (path, source) = resolve_rg_path_from(None, Some(&exe_dir));
    assert_eq!(source, "sidecar");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "packaged");

    let _ = std::fs::remove_dir_all(&root);
}

/// The Linux bundle config must install rg exactly where the runtime looks
/// (`<exe_dir>/../lib/<LINUX_PACKAGE_RG_DIR>/rg`) and must not ship it via
/// `externalBin`, which lands in `/usr/bin` and collides with distro ripgrep.
#[test]
fn linux_bundle_config_installs_rg_at_the_runtime_lookup_path() {
    let raw = include_str!("../../tauri.linux.conf.json");
    let config: serde_json::Value = serde_json::from_str(raw).expect("valid linux config");
    assert_eq!(config["bundle"]["externalBin"], serde_json::json!([]));
    let expected_target = format!("/usr/lib/{LINUX_PACKAGE_RG_DIR}/rg");
    for package in ["deb", "rpm", "appimage"] {
        let files = config["bundle"]["linux"][package]["files"]
            .as_object()
            .unwrap_or_else(|| panic!("bundle.linux.{package}.files missing"));
        assert!(
            files.contains_key(&expected_target),
            "bundle.linux.{package}.files must install {expected_target}"
        );
    }
}

/// The 0.5.0 rename turned the `termul-manager` deb/rpm into `troupe`. Without
/// these fields dpkg and rpm install Trellis next to the old `termul-manager`
/// package instead of replacing it.
#[test]
fn linux_packages_replace_the_termul_manager_package() {
    let raw = include_str!("../../tauri.linux.conf.json");
    let config: serde_json::Value = serde_json::from_str(raw).expect("valid linux config");
    let linux = &config["bundle"]["linux"];
    let old = serde_json::json!(["termul-manager"]);
    assert_eq!(linux["deb"]["conflicts"], old);
    assert_eq!(linux["deb"]["replaces"], old);
    assert_eq!(linux["rpm"]["conflicts"], old);
    assert_eq!(linux["rpm"]["obsoletes"], old);
    for package in ["deb", "rpm"] {
        assert_eq!(
            linux[package]["files"]["/usr/bin/termul-manager"],
            "linux/termul-manager",
            "{package} must keep /usr/bin/termul-manager for the 0.4.x updater's relaunch"
        );
    }
}

#[test]
fn resolve_rg_path_falls_back_to_path_when_no_sidecar_exists() {
    let root = rg_fixture_root("missing");
    let cwd = root.join("repo");
    let exe_dir = root.join("MacOS");
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::create_dir_all(&exe_dir).unwrap();

    let (path, source) = resolve_rg_path_from(Some(&cwd), Some(&exe_dir));
    assert_eq!(path, "rg");
    assert_eq!(source, "path");

    let _ = std::fs::remove_dir_all(&root);
}

// ===== filename search streaming (gh-195) =====
//
// Coverage for `build_file_name_search_args` and the per-stream event
// contracts. The end-to-end rg spawn path is exercised in a real
// workspace by manual smoke; these tests pin the argv and serde shapes
// so a future refactor cannot silently regress them.

#[test]
fn build_file_name_search_args_escapes_glob_metacharacters() {
    // A query containing `*`, `?`, `[`, `]`, `{`, `}`, `\` must not be
    // interpreted as a glob wildcard or alternation. Each metacharacter
    // should be prefixed with a backslash so rg treats it as a literal
    // substring match.
    let args = build_file_name_search_args("foo*bar?baz[qux]{a,b}\\z", "/tmp", false);
    let iglob_idx = args
        .iter()
        .position(|a| a == "--iglob")
        .expect("--iglob present");
    let pattern = &args[iglob_idx + 1];
    assert_eq!(pattern, r"**/*foo\*bar\?baz\[qux\]\{a,b\}\\z*");
    // The query should still be matched at any directory depth.
    assert!(pattern.starts_with("**/*"));
}

#[test]
fn build_file_name_search_args_includes_ignore_list_and_excludes() {
    let args = build_file_name_search_args("foo", "/tmp", false);
    // The hardcoded ignore list must show up as bare-basename `-g !<name>`
    // entries so rg actually skips those directories in `--files` mode.
    for ignored in [
        "node_modules",
        ".git",
        ".env",
        "Thumbs.db",
        "desktop.ini",
        ".DS_Store",
    ] {
        let needle = format!("!{}", ignored);
        let has = args.windows(2).any(|w| w[0] == "-g" && w[1] == needle);
        assert!(has, "missing `-g {}` in {:?}", ignored, args);
    }
    // The root path is the trailing argv entry.
    assert_eq!(args.last().map(String::as_str), Some("/tmp"));
}

#[test]
fn build_file_name_search_args_appends_root_path() {
    let args = build_file_name_search_args("term", "/some/root path", false);
    // Root paths with spaces should appear verbatim, not split.
    assert_eq!(args.last().map(String::as_str), Some("/some/root path"));
}

#[test]
fn build_file_name_search_args_starts_with_files_and_case_insensitive() {
    let args = build_file_name_search_args("foo", "/tmp", false);
    assert_eq!(args[0], "--files");
    assert_eq!(args[1], "-i");
}

#[test]
fn search_file_names_done_event_serializes_code_field() {
    // The `code` field is optional and skipped on the wire when `None`.
    let with_code = SearchFileNamesDoneEvent {
        search_id: "search-1".to_string(),
        truncated: false,
        total_files: 0,
        code: Some("QUERY_TOO_LONG".to_string()),
        error: Some("too long".to_string()),
    };
    let json = serde_json::to_string(&with_code).unwrap();
    assert!(json.contains("\"code\":\"QUERY_TOO_LONG\""));
    assert!(json.contains("\"error\":\"too long\""));

    let without_code = SearchFileNamesDoneEvent {
        search_id: "search-1".to_string(),
        truncated: false,
        total_files: 0,
        code: None,
        error: None,
    };
    let json = serde_json::to_string(&without_code).unwrap();
    assert!(!json.contains("code"));
    assert!(!json.contains("error"));
}

#[test]
fn search_file_names_batch_event_omits_truncated_when_none() {
    // Mid-stream batches carry `None` so the renderer knows the value is
    // unknown; serde should drop the field from the wire.
    let mid_stream = SearchFileNamesBatchEvent {
        search_id: "search-1".to_string(),
        files: vec![SearchFileHit {
            path: "a".to_string(),
            ignored: false,
            kind: None,
        }],
        truncated: None,
    };
    let json = serde_json::to_string(&mid_stream).unwrap();
    assert!(!json.contains("truncated"));

    let final_batch = SearchFileNamesBatchEvent {
        search_id: "search-1".to_string(),
        files: vec![SearchFileHit {
            path: "a".to_string(),
            ignored: false,
            kind: None,
        }],
        truncated: Some(true),
    };
    let json = serde_json::to_string(&final_batch).unwrap();
    assert!(json.contains("\"truncated\":true"));
    // The per-hit `ignored` flag is on the wire.
    assert!(json.contains("\"ignored\":false"));
}

#[test]
fn build_file_name_search_args_include_ignored_surfaces_hidden_and_drops_exclusions() {
    let args = build_file_name_search_args("foo", "/tmp", true);
    assert!(args.contains(&"--no-ignore".to_string()));
    assert!(args.contains(&"--hidden".to_string()));
    // The common-ignore exclusions must be absent so ignored/hidden files
    // are actually walked.
    for needle in ["!node_modules", "!.env", "!Thumbs.db", "!.DS_Store"] {
        let has = args.windows(2).any(|w| w[0] == "-g" && w[1] == needle);
        assert!(!has, "include_ignored must not exclude `{}`", needle);
    }
    assert_eq!(args.last().map(String::as_str), Some("/tmp"));
}

#[test]
fn path_is_ignored_classifies_commonly_ignored_paths() {
    assert!(path_is_ignored("node_modules/pkg/index.js"));
    assert!(path_is_ignored(".git/HEAD"));
    assert!(path_is_ignored("dist/bundle.js"));
    assert!(path_is_ignored(".env"));
    assert!(path_is_ignored("src/.hidden.ts"));
    assert!(path_is_ignored("assets/Thumbs.db"));
    assert!(path_is_ignored("assets/.DS_Store"));
    // Source files and non-cruft paths are not ignored.
    assert!(!path_is_ignored("src/auth.ts"));
    assert!(!path_is_ignored("README.md"));
    assert!(!path_is_ignored("lib/router/index.ts"));
}

#[test]
fn rank_search_hits_puts_non_ignored_first_and_caps_total() {
    let non_ignored = vec![
        SearchFileHit {
            path: "a".to_string(),
            ignored: false,
            kind: None,
        },
        SearchFileHit {
            path: "b".to_string(),
            ignored: false,
            kind: None,
        },
    ];
    let ignored = vec![
        SearchFileHit {
            path: "c".to_string(),
            ignored: true,
            kind: None,
        },
        SearchFileHit {
            path: "d".to_string(),
            ignored: true,
            kind: None,
        },
        SearchFileHit {
            path: "e".to_string(),
            ignored: true,
            kind: None,
        },
    ];
    // cap=3 → all non-ignored (2) + one ignored.
    let ranked = rank_search_hits(non_ignored.clone(), ignored.clone(), 3);
    assert_eq!(
        ranked.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
        vec!["a", "b", "c"]
    );
    // cap=2 → only non-ignored; ignored never crowds them out.
    let ranked = rank_search_hits(non_ignored.clone(), ignored.clone(), 2);
    assert_eq!(
        ranked.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
        vec!["a", "b"]
    );
    // No non-ignored → ignored fills up to cap.
    let ranked = rank_search_hits(vec![], ignored.clone(), 100);
    assert_eq!(
        ranked.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
        vec!["c", "d", "e"]
    );
    // No ignored → non-ignored only, untruncated when under cap.
    let ranked = rank_search_hits(
        vec![
            SearchFileHit {
                path: "a".to_string(),
                ignored: false,
                kind: None,
            },
            SearchFileHit {
                path: "b".to_string(),
                ignored: false,
                kind: None,
            },
        ],
        vec![],
        100,
    );
    assert_eq!(
        ranked.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
        vec!["a", "b"]
    );
}

#[test]
fn search_file_names_cancel_request_is_a_dto_not_aliased_to_content() {
    // The two cancel commands must accept distinct types so a future
    // shape change to `SearchContentCancelRequest` cannot silently
    // affect the filename path. This pins the type identity at compile
    // time (the two structs are distinct) and verifies the field shape
    // by exercising the constructor.
    let req = SearchFileNamesCancelRequest {
        search_id: "search-1".to_string(),
    };
    assert_eq!(req.search_id, "search-1");
}

/// The refusals a caller can act on carry a stable code prefix on the Tauri
/// carrier; git's own failures keep their text.
#[test]
fn a_refused_commit_maps_to_a_stable_code_prefix() {
    use crate::trackers::git_tracker::CommitFailure;
    let stale = git::commit_failure_text(CommitFailure::PreconditionFailed {
        expected: "a".repeat(40),
        actual: "b".repeat(40),
    });
    assert!(stale.starts_with("precondition_failed: "), "{stale}");
    let invalid = git::commit_failure_text(CommitFailure::InvalidExpectedHead);
    assert!(invalid.starts_with("validation_error: "), "{invalid}");
    assert_eq!(
        git::commit_failure_text(CommitFailure::Failed("Nothing staged to commit".to_string())),
        "Nothing staged to commit"
    );
}

#[test]
fn reveal_in_file_manager_command_rejects_missing_path() {
    let missing = std::env::temp_dir().join("trellis-command-reveal-missing-1a2b3c");
    let error = super::misc::reveal_in_file_manager(missing.to_string_lossy().into_owned())
        .expect_err("missing path must be rejected before spawning a file manager");
    assert!(error.contains("BOT_INVALID_INPUT"), "unexpected error: {error}");
}
