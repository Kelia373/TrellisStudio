//! Item #274 (PWA Phase 1 Slot B): standalone local-loop acceptance coverage.
//!
//! Boots a normal standalone `troupe-server`-shaped stack in-process with
//! throwaway directories: real `StandalonePaths` data locks, real `WebStore`,
//! real `SessionPersistence` (SQLite/JSONL), real `ProjectRegistry`, the real
//! `WsRelaySink` + `/ws` transport and the real Axum router (`serve_router`).
//! The only fake is the external ACP agent process (the in-process harness
//! fake driver); every state source is production code.
//!
//! The single sequential journey exercises the Phase 1 local path in order:
//! `/projects` auth + `/health`, two-bot list/switch, a streamed chat turn with
//! approval + structured-question replies, SQLite bot items, peer mail reads,
//! explorer tree + content/filename search, and the read-only write refusal.

use std::net::SocketAddr;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use serde_json::{json, Value};
use tempfile::TempDir;

use super::{HarnessAgentScript, HarnessTurn};
use crate::acp::manager::harness::install_agent;
use crate::acp::session_persistence::SessionPersistence;
use crate::acp::{AcpManager, AgentId, RootCheck};
use crate::bots::items::{BotItems, ItemStatus};
use crate::bots::mail::{MailMessageType, MailStore, SendMailRequest};
use crate::data_lock::StandalonePaths;
use crate::trackers::{CwdTracker, ExitCodeTracker, GitTracker, TerminalEventHub};
use crate::web::auth::{resolve as resolve_web_auth, WebAuthResolution};
use crate::web::command_ledger::CommandLedger;
use crate::web::config::ServerConfig;
use crate::web::host_allow::HostAllowList;
use crate::web::project_registry::ProjectRegistry;
use crate::web::server_config_file::ServerAdminContext;
use crate::web::sink::AcpEvent;
use crate::web::store::{legacy_manifests_dir, StorePolicy, WebStore};
use crate::web::ws::harness::raw_client::RawWsClient;
use crate::web::ws::WS_PROTOCOL_VERSION;
use crate::web::{
    EventSink, PermissionRendezvous, QuestionRendezvous, WsRelaySink,
};

const TOKEN: &str = "item274-standalone-token";
const DEVICE_ID: &str = "item274-device";
const CLIENT_ID: &str = "item274-tab";

struct StandaloneFixture {
    addr: SocketAddr,
    token: String,
    client: reqwest::Client,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    server: Option<tokio::task::JoinHandle<()>>,
    acp: Arc<AcpManager>,
    relay: Arc<WsRelaySink>,
    persistence: Arc<SessionPersistence>,
    state_dir: std::path::PathBuf,
    _locks: crate::data_lock::DataLocks,
    _store: Arc<WebStore>,
    _registry: Arc<ProjectRegistry>,
    // Dropped last: keep the directories alive until every store/handle above
    // has been dropped.
    _temp: TempDir,
}

impl StandaloneFixture {
    async fn start(writes_denied: bool) -> Result<Self, String> {
        let temp = tempfile::tempdir().map_err(|error| format!("temp dir: {error}"))?;
        let state_dir = temp.path().join("state");
        std::fs::create_dir_all(&state_dir).map_err(|error| format!("state dir: {error}"))?;
        let sessions_dir = temp.path().join("sessions");
        let projects_file = temp.path().join("projects.json");
        // Bots/items/mail resolve their app-data directory from the store
        // file's parent, so keep the store inside the state dir just like the
        // standalone binary's default layout.
        let store_file = state_dir.join("store.json");
        // `--port 0` is rejected by config parsing; reserve an ephemeral port.
        let probe = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|error| format!("probe port: {error}"))?;
        let port = probe
            .local_addr()
            .map_err(|error| format!("probe addr: {error}"))?
            .port();
        drop(probe);
        let args = vec![
            "--host".to_string(),
            "127.0.0.1".to_string(),
            "--port".to_string(),
            port.to_string(),
            "--state-dir".to_string(),
            state_dir.to_string_lossy().into_owned(),
            "--sessions-dir".to_string(),
            sessions_dir.to_string_lossy().into_owned(),
            "--projects-file".to_string(),
            projects_file.to_string_lossy().into_owned(),
            "--store-file".to_string(),
            store_file.to_string_lossy().into_owned(),
            "--web-auth-token".to_string(),
            TOKEN.to_string(),
        ];
        let cfg = ServerConfig::from_args(args).map_err(|error| format!("config: {error:?}"))?;
        if cfg.setup_required() {
            return Err("explicit argv config must not enter setup mode".to_string());
        }

        // server_main.rs AD-14: lock every durable path before opening stores.
        let paths = StandalonePaths::resolve(&cfg);
        let locks = paths
            .lock()
            .map_err(|error| format!("data lock: {error}"))?;
        let store = Arc::new(
            WebStore::open(paths.store_file.clone(), StorePolicy::from_config(&cfg))
                .map_err(|error| format!("store: {error}"))?
                .with_legacy_manifests(legacy_manifests_dir(&paths.state_dir)),
        );
        crate::web::store::install_global(Arc::clone(&store));
        let sessions_dir = cfg
            .sessions_dir
            .clone()
            .ok_or_else(|| "sessions dir missing".to_string())?;
        let persistence = SessionPersistence::open(sessions_dir)
            .await
            .map_err(|error| format!("persistence: {error}"))?;
        let relay = Arc::new(
            WsRelaySink::with_persistence(cfg.event_log_capacity, Arc::clone(&persistence))
                .with_ledger(CommandLedger::new(Duration::from_secs(
                    cfg.receipt_retention_secs,
                ))),
        );
        let acp = Arc::new(AcpManager::with_persistence(
            vec![Arc::clone(&relay) as Arc<dyn EventSink>],
            Arc::clone(&persistence),
        ));
        relay.set_rendezvous(Arc::new(PermissionRendezvous::new(Arc::clone(&acp))));
        relay.set_question_rendezvous(Arc::new(QuestionRendezvous::new(Arc::clone(&acp))));
        let projects_file = paths
            .projects_file
            .clone()
            .ok_or_else(|| "projects file missing".to_string())?;
        let registry = Arc::new(
            ProjectRegistry::open_durable(&projects_file, RootCheck::Strict)
                .map_err(|error| format!("registry: {error}"))?,
        );

        let web_auth = match resolve_web_auth(cfg.bind_mode(), cfg.web_auth_token.clone(), &paths.state_dir)
            .map_err(|error| format!("web auth: {error}"))?
        {
            WebAuthResolution::Gated { auth, .. } => Some(auth),
            WebAuthResolution::Ungated => None,
        };
        let server_admin = Some(ServerAdminContext::from_config(&cfg));

        let terminal_events = TerminalEventHub::standalone();
        let cwd_tracker = Arc::new(CwdTracker::new(terminal_events.clone()));
        let git_tracker = Arc::new(GitTracker::with_cwd_tracker(
            Arc::clone(&cwd_tracker),
            terminal_events.clone(),
        ));
        let exit_code_tracker = Arc::new(ExitCodeTracker::new(terminal_events.clone()));
        let pty = Arc::new(crate::PtyManager::new(
            terminal_events.clone(),
            Arc::clone(&cwd_tracker),
            Arc::clone(&git_tracker),
            Arc::clone(&exit_code_tracker),
        ));
        pty.set_max_terminals_per_project(cfg.max_terminals_per_project);

        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let (addr, server) = crate::web::serve_router(
            Arc::clone(&acp),
            pty,
            terminal_events,
            cwd_tracker,
            git_tracker,
            exit_code_tracker,
            Arc::clone(&relay),
            Arc::clone(&registry),
            cfg,
            HostAllowList::any(),
            async move {
                let _ = shutdown_rx.await;
            },
            None,
            None,
            Arc::clone(&store),
            writes_denied,
            web_auth,
            server_admin,
            None,
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .map_err(|error| format!("serve_router: {error}"))?;

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|error| format!("http client: {error}"))?;

        Ok(Self {
            addr,
            token: TOKEN.to_string(),
            client,
            shutdown: Some(shutdown_tx),
            server: Some(server),
            acp,
            relay,
            persistence,
            state_dir,
            _locks: locks,
            _store: store,
            _registry: registry,
            _temp: temp,
        })
    }

    fn state_dir(&self) -> &std::path::Path {
        &self.state_dir
    }

    async fn http(
        &self,
        method: reqwest::Method,
        path: &str,
        query: &[(&str, &str)],
        auth: bool,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut url = reqwest::Url::parse(&format!("http://{}{}", self.addr, path))
            .expect("standalone url");
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        let mut request = self.client.request(method, url);
        if auth {
            request = request.bearer_auth(&self.token);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.expect("standalone http request");
        let status = response.status();
        let text = response.text().await.expect("standalone http body");
        let value = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text)
                .unwrap_or_else(|error| panic!("{path}: invalid JSON ({error}): {text}"))
        };
        (status, value)
    }

    async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.server.take() {
            let _ = tokio::time::timeout(Duration::from_secs(5), handle).await;
        }
        let _ = self.acp.kill_all_checked().await;
        let _ = self.persistence.shutdown().await;
    }
}

impl Drop for StandaloneFixture {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.server.take() {
            handle.abort();
        }
    }
}

struct WsPeer {
    raw: RawWsClient,
    events: Vec<Value>,
    replies: Vec<Value>,
}

impl WsPeer {
    async fn connect(addr: SocketAddr, token: &str) -> Self {
        let mut raw = RawWsClient::connect(addr, "/ws").await;
        let first = raw
            .read_json_within(Duration::from_secs(10))
            .await
            .expect("auth_required frame timed out")
            .expect("socket closed before auth_required");
        let mut peer = Self {
            raw,
            events: Vec::new(),
            replies: Vec::new(),
        };
        peer.absorb(first);
        assert!(
            peer.events.iter().any(|event| event["type"] == "auth_required"),
            "no auth_required in greeting: {:?}",
            peer.events
        );
        let auth = peer
            .request(
                "auth",
                "authenticate",
                json!({
                    "protocolVersion": WS_PROTOCOL_VERSION,
                    "deviceId": DEVICE_ID,
                    "clientInstanceId": CLIENT_ID,
                    "token": token,
                }),
                None,
            )
            .await;
        assert_eq!(auth["ok"], true, "ws authenticate refused: {auth}");
        peer
    }

    fn absorb(&mut self, value: Value) {
        if value["type"] == crate::web::ws::WS_BATCH_TYPE {
            if let Some(events) = value["events"].as_array() {
                self.events.extend(events.iter().cloned());
            }
        } else if value.get("ok").is_some() {
            self.replies.push(value);
        } else if value["type"] != "heartbeat" && value["type"] != "authChallenge" {
            self.events.push(value);
        }
    }

    async fn next_frame(&mut self) -> Value {
        self.raw
            .read_json_within(Duration::from_secs(10))
            .await
            .expect("ws frame timed out")
            .expect("ws closed unexpectedly")
    }

    fn take_reply(&mut self, id: &str) -> Option<Value> {
        let position = self.replies.iter().position(|reply| reply["id"] == id)?;
        Some(self.replies.remove(position))
    }

    async fn send_frame(&mut self, id: &str, type_: &str, payload: Value, command_id: Option<&str>) {
        let mut frame = json!({ "id": id, "type": type_, "payload": payload });
        if let Some(command_id) = command_id {
            frame["command_id"] = json!(command_id);
        }
        self.raw
            .send_text(&frame.to_string())
            .await
            .expect("ws send");
    }

    async fn request(
        &mut self,
        id: &str,
        type_: &str,
        payload: Value,
        command_id: Option<&str>,
    ) -> Value {
        self.send_frame(id, type_, payload, command_id).await;
        loop {
            if let Some(reply) = self.take_reply(id) {
                return reply;
            }
            let frame = self.next_frame().await;
            self.absorb(frame);
        }
    }

    async fn wait_event(&mut self, type_: &str) -> Value {
        loop {
            if let Some(event) = self.events.iter().find(|event| event["type"] == type_) {
                return event.clone();
            }
            let frame = self.next_frame().await;
            self.absorb(frame);
        }
    }

    fn events_of(&self, type_: &str) -> Vec<Value> {
        self.events
            .iter()
            .filter(|event| event["type"] == type_)
            .cloned()
            .collect()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn standalone_local_loop_covers_pwa_phase1_paths() {
    let fixture = StandaloneFixture::start(false)
        .await
        .expect("start standalone fixture");

    // ---------------------------------------------------------------------
    // Prepare a real workspace + installed harness fake ACP agent (the only
    // stubbed external boundary).
    // ---------------------------------------------------------------------
    let project_root = fixture._temp.path().join("workspace");
    std::fs::create_dir_all(project_root.join("src")).expect("workspace dirs");
    std::fs::write(
        project_root.join("src/alpha.ts"),
        "export const needle = 'content-search-token';\nexport const second = 2;\n",
    )
    .expect("write alpha");
    std::fs::write(project_root.join("src/beta.ts"), "export const beta = true;\n")
        .expect("write beta");

    let agent_key = format!("item274-agent-{}", uuid::Uuid::new_v4().simple());
    let agent = install_agent(
        fixture.acp.as_ref(),
        AgentId(agent_key.clone()),
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );

    // ---------------------------------------------------------------------
    // ① /projects auth interception + legal pass; /health write capability.
    // ---------------------------------------------------------------------
    let (status, health) = fixture
        .http(reqwest::Method::GET, "/health", &[], false, None)
        .await;
    assert_eq!(status, StatusCode::OK, "{health}");
    assert_eq!(health["status"], "ok", "{health}");
    assert_eq!(
        health["allowRemoteWrites"], true,
        "loopback standalone peer is admitted by capabilities::write_decision: {health}"
    );
    assert_eq!(health["standaloneServer"], true, "{health}");
    assert_eq!(health["setupRequired"], false, "{health}");

    let (status, denied) = fixture
        .http(reqwest::Method::GET, "/projects", &[], false, None)
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{denied}");
    assert_eq!(denied["success"], false, "{denied}");
    assert_eq!(denied["code"], "UNAUTHORIZED", "{denied}");

    let project_id = "item274-project";
    let (status, created_project) = fixture
        .http(
            reqwest::Method::POST,
            "/projects",
            &[],
            true,
            Some(json!({
                "id": project_id,
                "name": "Item 274 Workspace",
                "path": project_root.to_string_lossy(),
                "color": "blue",
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{created_project}");
    assert_eq!(created_project["success"], true, "{created_project}");
    let registered_root = created_project["data"]["path"]
        .as_str()
        .expect("registered project path")
        .to_string();

    let (status, listed_projects) = fixture
        .http(reqwest::Method::GET, "/projects", &[], true, None)
        .await;
    assert_eq!(status, StatusCode::OK, "{listed_projects}");
    assert_eq!(listed_projects["success"], true, "{listed_projects}");
    let projects = listed_projects["data"]["projects"]
        .as_array()
        .expect("projects array");
    assert_eq!(projects.len(), 1, "{listed_projects}");
    assert_eq!(projects[0]["id"], project_id, "{listed_projects}");

    // ---------------------------------------------------------------------
    // ② Two-bot list read + switching between the two bot workspaces.
    // ---------------------------------------------------------------------
    let bot_binding = json!({
        "kind": "acp",
        "agentId": agent_key,
    });
    let (status, bot_a) = fixture
        .http(
            reqwest::Method::POST,
            "/bots",
            &[],
            true,
            Some(json!({ "name": "Alpha Bot", "engineBinding": bot_binding })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{bot_a}");
    assert_eq!(bot_a["success"], true, "{bot_a}");
    let slug_a = bot_a["data"]["slug"].as_str().expect("bot a slug").to_string();

    let (status, bot_b) = fixture
        .http(
            reqwest::Method::POST,
            "/bots",
            &[],
            true,
            Some(json!({ "name": "Beta Bot", "engineBinding": bot_binding })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{bot_b}");
    assert_eq!(bot_b["success"], true, "{bot_b}");
    let slug_b = bot_b["data"]["slug"].as_str().expect("bot b slug").to_string();
    assert_ne!(slug_a, slug_b);

    let (status, bots_list) = fixture
        .http(reqwest::Method::GET, "/bots", &[], true, None)
        .await;
    assert_eq!(status, StatusCode::OK, "{bots_list}");
    assert_eq!(bots_list["success"], true, "{bots_list}");
    let bots = bots_list["data"].as_array().expect("bots array");
    assert_eq!(bots.len(), 2, "{bots_list}");
    let slugs: Vec<&str> = bots
        .iter()
        .filter_map(|bot| bot["slug"].as_str())
        .collect();
    assert!(slugs.contains(&slug_a.as_str()), "{bots_list}");
    assert!(slugs.contains(&slug_b.as_str()), "{bots_list}");

    // Both bot workspaces are readable (their authored SOUL.md differs).
    for slug in [&slug_a, &slug_b] {
        let (status, file) = fixture
            .http(
                reqwest::Method::GET,
                &format!("/bots/{slug}/file"),
                &[("target", "SOUL.md")],
                true,
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{file}");
        assert_eq!(file["success"], true, "{slug}: {file}");
        assert!(file["data"]["content"].is_string(), "{slug}: {file}");
    }

    // Switch the active bot workspace through the real frontend persistence
    // store (host WebStore over /ws) and read the selection back.
    let mut peer = WsPeer::connect(fixture.addr, &fixture.token).await;
    let store_key = format!("device/{DEVICE_ID}/workspace/active");
    for (target, expected_revision) in [(&slug_a, 1), (&slug_b, 2)] {
        let selected = format!("bot:{target}");
        let write = peer
            .request(
                "store-write",
                "store_write",
                json!({ "key": store_key, "value": selected }),
                None,
            )
            .await;
        assert_eq!(write["ok"], true, "{write}");
        assert_eq!(write["payload"]["revision"], expected_revision, "{write}");
        let read = peer
            .request(
                "store-read",
                "store_read",
                json!({ "key": store_key }),
                None,
            )
            .await;
        assert_eq!(read["ok"], true, "{read}");
        assert_eq!(read["payload"]["value"], selected, "{read}");
    }

    // ---------------------------------------------------------------------
    // ③ Chat turn: create session -> stream chunks -> approval + structured
    //    question reply -> completion convergence -> durable transcript.
    // ---------------------------------------------------------------------
    let auth_reply = peer
        .request(
            "ping-after-auth",
            "ping",
            json!({}),
            None,
        )
        .await;
    assert_eq!(auth_reply["ok"], true, "{auth_reply}");

    let created = peer
        .request(
            "create-session-1",
            "create_session",
            json!({
                "agentId": agent_key,
                "cwd": registered_root,
                "projectId": project_id,
            }),
            Some("cmd-create-session-1"),
        )
        .await;
    assert_eq!(created["ok"], true, "create_session refused: {created}");
    let session_id = created["payload"]["sessionId"]
        .as_str()
        .expect("session id")
        .to_string();

    let subscribed = peer
        .request(
            "subscribe-1",
            "subscribe",
            json!({ "sessionId": session_id }),
            None,
        )
        .await;
    assert_eq!(subscribed["ok"], true, "subscribe refused: {subscribed}");

    // The fake agent raises an approval + a structured question; both travel
    // through the real relay rendezvous and are answered over /ws.
    fixture.relay.emit(&AcpEvent {
        sid: Some(session_id.clone()),
        type_: "acp:permission_request",
        payload: json!({
            "agentId": agent_key,
            "sessionId": session_id,
            "requestId": "perm-item274",
            "toolCall": { "toolCallId": "tc-item274", "title": "Run local check" },
            "options": [{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }],
        }),
    });
    let permission_event = peer.wait_event("permission_request").await;
    assert_eq!(permission_event["payload"]["requestId"], "perm-item274");

    let approved = peer
        .request(
            "approve-1",
            "respond_permission",
            json!({ "requestId": "perm-item274", "optionId": "allow" }),
            Some("cmd-approve-1"),
        )
        .await;
    assert_eq!(approved["ok"], true, "approval refused: {approved}");

    fixture.relay.emit(&AcpEvent {
        sid: Some(session_id.clone()),
        type_: "acp:question_request",
        payload: json!({
            "agentId": agent_key,
            "sessionId": session_id,
            "questionId": "q-item274",
            "question": "Which path?",
            "options": [{ "value": "local-loop", "label": "Local loop" }],
        }),
    });
    let question_event = peer.wait_event("question_request").await;
    assert_eq!(question_event["payload"]["questionId"], "q-item274");

    let answered = peer
        .request(
            "answer-1",
            "answer_question",
            json!({ "questionId": "q-item274", "values": ["local-loop"] }),
            Some("cmd-answer-1"),
        )
        .await;
    assert_eq!(answered["ok"], true, "question answer refused: {answered}");

    peer.send_frame(
        "prompt-1",
        "send_prompt",
        json!({
            "agentId": agent_key,
            "sessionId": session_id,
            "text": "Hello local standalone loop",
            "turnId": "turn-item274",
        }),
        None,
    )
    .await;

    let user_prompt = peer.wait_event("user_prompt").await;
    assert_eq!(user_prompt["sid"], session_id, "{user_prompt}");
    let chunk = peer.wait_event("message_chunk").await;
    assert!(
        chunk["payload"].to_string().contains("chunk"),
        "streamed chunk missing: {chunk}"
    );
    let completed = peer.wait_event("prompt_complete").await;
    assert_eq!(completed["payload"]["stopReason"], "end_turn", "{completed}");
    assert_eq!(completed["payload"]["turnId"], "turn-item274", "{completed}");

    let prompt_reply = loop {
        if let Some(reply) = peer.take_reply("prompt-1") {
            break reply;
        }
        let frame = peer.next_frame().await;
        peer.absorb(frame);
    };
    assert_eq!(prompt_reply["ok"], true, "{prompt_reply}");
    assert_eq!(prompt_reply["payload"], "end_turn", "{prompt_reply}");
    assert_eq!(agent.prompt_count(), 1);
    assert_eq!(peer.events_of("prompt_complete").len(), 1);

    // Durable transcript is materialized from the real session persistence.
    let transcript = peer
        .request(
            "payload-1",
            "get_session_payload",
            json!({ "sessionId": session_id }),
            None,
        )
        .await;
    assert_eq!(transcript["ok"], true, "{transcript}");
    assert!(
        transcript["payload"]["messages"]
            .as_array()
            .is_some_and(|messages| !messages.is_empty()),
        "persisted transcript is empty: {transcript}"
    );
    assert!(
        transcript["payload"]
            .to_string()
            .contains("Hello local standalone loop"),
        "persisted transcript missing the prompt: {transcript}"
    );

    // ---------------------------------------------------------------------
    // ④ SQLite items: create -> status transitions -> re-read persisted rows.
    // ---------------------------------------------------------------------
    let (status, item_created) = fixture
        .http(
            reqwest::Method::POST,
            &format!("/bots/{slug_a}/items"),
            &[],
            true,
            Some(json!({
                "title": "Local loop item",
                "doneMeans": "verified in SQLite",
                "description": "Item #274 standalone verification",
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{item_created}");
    assert_eq!(item_created["success"], true, "{item_created}");
    let item_id = item_created["data"]["id"]
        .as_str()
        .expect("item id")
        .to_string();
    assert_eq!(item_created["data"]["status"], "planned", "{item_created}");

    let (status, in_progress) = fixture
        .http(
            reqwest::Method::POST,
            &format!("/bots/{slug_a}/items/{item_id}/status"),
            &[],
            true,
            Some(json!({
                "status": "in_progress",
                "comment": "started from web",
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{in_progress}");
    assert_eq!(in_progress["success"], true, "{in_progress}");
    assert_eq!(in_progress["data"]["item"]["status"], "in_progress", "{in_progress}");

    let (status, waiting) = fixture
        .http(
            reqwest::Method::POST,
            &format!("/bots/{slug_a}/items/{item_id}/status"),
            &[],
            true,
            Some(json!({
                "status": "waiting",
                "waitingNote": "waiting for local verification",
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{waiting}");
    assert_eq!(waiting["success"], true, "{waiting}");
    assert_eq!(waiting["data"]["item"]["status"], "waiting", "{waiting}");

    let (status, done) = fixture
        .http(
            reqwest::Method::POST,
            &format!("/bots/{slug_a}/items/{item_id}/done"),
            &[],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    assert_eq!(done["success"], true, "{done}");
    assert_eq!(done["data"]["item"]["status"], "done", "{done}");

    let (status, reread) = fixture
        .http(
            reqwest::Method::GET,
            &format!("/bots/{slug_a}/items/{item_id}"),
            &[],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{reread}");
    assert_eq!(reread["success"], true, "{reread}");
    assert_eq!(reread["data"]["item"]["status"], "done", "{reread}");
    assert_eq!(reread["data"]["item"]["title"], "Local loop item", "{reread}");
    let event_kinds: Vec<&str> = reread["data"]["events"]
        .as_array()
        .expect("item events")
        .iter()
        .filter_map(|event| event["kind"].as_str())
        .collect();
    assert!(event_kinds.contains(&"created"), "{reread}");
    assert!(event_kinds.contains(&"status"), "{reread}");

    // Reopen the real SQLite-backed store from disk and compare.
    let persisted_item = BotItems::open(fixture.state_dir())
        .expect("reopen items store")
        .get(&slug_a, &item_id)
        .expect("read item from SQLite")
        .expect("item persisted in SQLite");
    assert_eq!(persisted_item.item.status, ItemStatus::Done);
    assert_eq!(persisted_item.item.title, "Local loop item");
    assert!(persisted_item
        .events
        .iter()
        .any(|event| event.body.contains("waiting -> done") || event.body.contains("waiting")));

    // ---------------------------------------------------------------------
    // ⑤ Peer mail: desktop's three read surfaces (list, one, thread).
    // ---------------------------------------------------------------------
    let mail_store = MailStore::open(fixture.state_dir()).expect("open mail store");
    let first_mail = mail_store
        .create_from_bot(
            &slug_a,
            SendMailRequest {
                to_bot_slug: slug_b.clone(),
                msg_type: MailMessageType::Handoff,
                subject: "Item 274 handoff".to_string(),
                body: "Please verify the local loop.".to_string(),
                item_id: Some(item_id.clone()),
                thread_id: None,
                worktree_path: None,
                diff_only: false,
                chat: None,
                request_id: None,
            },
            1_000,
        )
        .expect("create peer mail");
    let thread_id = first_mail.thread_id.clone();
    let second_mail = mail_store
        .create_from_bot(
            &slug_a,
            SendMailRequest {
                to_bot_slug: slug_b.clone(),
                msg_type: MailMessageType::Status,
                subject: "Item 274 status".to_string(),
                body: "Still running local verification.".to_string(),
                item_id: Some(item_id.clone()),
                thread_id: Some(thread_id.clone()),
                worktree_path: None,
                diff_only: false,
                chat: None,
                request_id: None,
            },
            2_000,
        )
        .expect("create follow-up mail");

    let (status, mail_list) = fixture
        .http(
            reqwest::Method::GET,
            &format!("/bots/{slug_a}/mail"),
            &[],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{mail_list}");
    assert_eq!(mail_list["success"], true, "{mail_list}");
    let mails = mail_list["data"].as_array().expect("mail array");
    assert_eq!(mails.len(), 2, "{mail_list}");
    assert!(mails.iter().any(|mail| mail["id"] == first_mail.id), "{mail_list}");
    assert!(mails.iter().any(|mail| mail["id"] == second_mail.id), "{mail_list}");

    let (status, mail_one) = fixture
        .http(
            reqwest::Method::GET,
            &format!("/bots/{slug_b}/mail/{}", first_mail.id),
            &[],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{mail_one}");
    assert_eq!(mail_one["success"], true, "{mail_one}");
    assert_eq!(mail_one["data"]["id"], first_mail.id, "{mail_one}");

    let (status, mail_thread) = fixture
        .http(
            reqwest::Method::GET,
            &format!("/bots/{slug_b}/mail/threads/{thread_id}"),
            &[],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{mail_thread}");
    assert_eq!(mail_thread["success"], true, "{mail_thread}");
    assert_eq!(mail_thread["data"]["threadId"], thread_id, "{mail_thread}");
    let thread_messages = mail_thread["data"]["messages"]
        .as_array()
        .expect("thread messages");
    assert_eq!(thread_messages.len(), 2, "{mail_thread}");
    assert_eq!(thread_messages[0]["id"], first_mail.id, "{mail_thread}");
    assert_eq!(thread_messages[1]["id"], second_mail.id, "{mail_thread}");

    // ---------------------------------------------------------------------
    // ⑥ Workspace tree browsing + tree content and filename search.
    // ---------------------------------------------------------------------
    let (status, root_entries) = fixture
        .http(
            reqwest::Method::GET,
            "/fs/ls",
            &[("path", &registered_root)],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{root_entries}");
    assert_eq!(root_entries["success"], true, "{root_entries}");
    let root_names: Vec<&str> = root_entries["data"]
        .as_array()
        .expect("root entries")
        .iter()
        .filter_map(|entry| entry["name"].as_str())
        .collect();
    assert!(root_names.contains(&"src"), "{root_entries}");

    let (status, src_entries) = fixture
        .http(
            reqwest::Method::GET,
            "/fs/ls",
            &[("path", &format!("{registered_root}/src"))],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{src_entries}");
    assert_eq!(src_entries["success"], true, "{src_entries}");
    let src_names: Vec<&str> = src_entries["data"]
        .as_array()
        .expect("src entries")
        .iter()
        .filter_map(|entry| entry["name"].as_str())
        .collect();
    assert!(src_names.contains(&"alpha.ts"), "{src_entries}");
    assert!(src_names.contains(&"beta.ts"), "{src_entries}");

    // The directory-picker browse route over the same root.
    let (status, browsed) = fixture
        .http(
            reqwest::Method::GET,
            "/fs/browse",
            &[("path", &registered_root)],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{browsed}");
    assert_eq!(browsed["success"], true, "{browsed}");

    let (status, content_search) = fixture
        .http(
            reqwest::Method::POST,
            "/search/content",
            &[],
            true,
            Some(json!({
                "scopeRoot": registered_root,
                "rootPath": registered_root,
                "query": "content-search-token",
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{content_search}");
    assert_eq!(content_search["success"], true, "{content_search}");
    let hits = content_search["data"]["results"]
        .as_array()
        .expect("content results");
    assert!(
        hits.iter().any(|hit| {
            hit["filePath"]
                .as_str()
                .is_some_and(|path| path.replace('\\', "/").ends_with("src/alpha.ts"))
                && hit["matches"].to_string().contains("content-search-token")
        }),
        "content search did not find alpha.ts: {content_search}"
    );

    let (status, filename_search) = fixture
        .http(
            reqwest::Method::GET,
            "/search/file-names",
            &[("root", &registered_root), ("query", "alpha")],
            true,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{filename_search}");
    assert_eq!(filename_search["success"], true, "{filename_search}");
    let files = filename_search["data"]["files"]
        .as_array()
        .expect("filename hits");
    assert!(
        files.iter().any(|hit| {
            hit["path"]
                .as_str()
                .is_some_and(|path| path.replace('\\', "/").ends_with("src/alpha.ts"))
        }),
        "filename search did not find alpha.ts: {filename_search}"
    );

    // ---------------------------------------------------------------------
    // ⑦ Read-only (write-denied) mode: /health false, HTTP + WS writes
    //    refused with a stable code and no false success / disk side effect.
    // ---------------------------------------------------------------------
    let readonly = StandaloneFixture::start(true)
        .await
        .expect("start read-only standalone fixture");
    let (status, readonly_health) = readonly
        .http(reqwest::Method::GET, "/health", &[], false, None)
        .await;
    assert_eq!(status, StatusCode::OK, "{readonly_health}");
    assert_eq!(
        readonly_health["allowRemoteWrites"], false,
        "write-denied deployment must advertise false: {readonly_health}"
    );
    assert_eq!(readonly_health["standaloneServer"], true, "{readonly_health}");

    for attempt in 0..3 {
        let denied_project = readonly
            .http(
                reqwest::Method::POST,
                "/projects",
                &[],
                true,
                Some(json!({
                    "id": format!("ro-project-{attempt}"),
                    "name": "Denied",
                    "path": project_root.to_string_lossy(),
                    "color": "red",
                })),
            )
            .await;
        assert_eq!(denied_project.0, StatusCode::OK, "{:?}", denied_project);
        assert_eq!(denied_project.1["success"], false, "{:?}", denied_project);
        assert_eq!(
            denied_project.1["code"], "FORBIDDEN",
            "{:?}",
            denied_project
        );
    }
    let (_, readonly_projects) = readonly
        .http(reqwest::Method::GET, "/projects", &[], true, None)
        .await;
    assert_eq!(readonly_projects["success"], true, "{readonly_projects}");
    assert_eq!(
        readonly_projects["data"]["projects"]
            .as_array()
            .map(Vec::len),
        Some(0),
        "a refused project write must not register anything: {readonly_projects}"
    );

    let denied_target = readonly._temp.path().join("denied-write.txt");
    for attempt in 0..3 {
        let (status, denied_write) = readonly
            .http(
                reqwest::Method::POST,
                "/fs/write",
                &[],
                true,
                Some(json!({
                    "path": denied_target.to_string_lossy(),
                    "content": format!("must not land {attempt}"),
                })),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{denied_write}");
        assert_eq!(denied_write["success"], false, "{denied_write}");
        assert_eq!(denied_write["code"], "FORBIDDEN", "{denied_write}");
    }
    assert!(
        !denied_target.exists(),
        "a refused read-only write must not touch the disk"
    );

    let mut readonly_peer = WsPeer::connect(readonly.addr, &readonly.token).await;
    for attempt in 0..3 {
        let denied_ws = readonly_peer
            .request(
                &format!("ro-create-{attempt}"),
                "create_session",
                json!({}),
                Some(&format!("cmd-ro-create-{attempt}")),
            )
            .await;
        assert_eq!(denied_ws["ok"], false, "{denied_ws}");
        assert_eq!(denied_ws["err"]["code"], "forbidden", "{denied_ws}");
    }

    readonly.shutdown().await;
    fixture.shutdown().await;
}
