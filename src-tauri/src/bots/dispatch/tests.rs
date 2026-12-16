use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use super::*;
use crate::bots::mail::SendMailRequest;
use crate::bots::{Bots, SaveBotRequest};

fn save_bot(bots: &Bots, slug: &str, enabled: bool) {
    bots.save(SaveBotRequest {
        slug: None,
        name: slug.to_string(),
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
        default_working_dir: None,
        enabled,
    })
    .unwrap();
}

fn request(to: &str, subject: &str, item_id: Option<&str>, thread_id: Option<&str>) -> SendMailRequest {
    SendMailRequest {
        to_bot_slug: to.to_string(),
        msg_type: MailMessageType::Handoff,
        subject: subject.to_string(),
        body: format!("body for {subject}"),
        item_id: item_id.map(str::to_string),
        thread_id: thread_id.map(str::to_string),
        worktree_path: None,
        diff_only: false,
    }
}

#[derive(Default)]
struct FakeState {
    opened: Vec<String>,
    started: Vec<String>,
    released: Vec<String>,
    archived: Vec<(String, String)>,
    fail_bots: HashSet<String>,
    block_bots: HashSet<String>,
    gates: HashMap<String, Arc<Notify>>,
}

struct FakeDriver {
    state: Arc<Mutex<FakeState>>,
    next: Mutex<u32>,
}

impl FakeDriver {
    fn new(state: Arc<Mutex<FakeState>>) -> Self {
        Self {
            state,
            next: Mutex::new(1),
        }
    }

    fn gate_for(state: &FakeState, bot: &str) -> Option<Arc<Notify>> {
        state.gates.get(bot).cloned()
    }
}

#[async_trait]
impl BotDriver for FakeDriver {
    async fn open_task_session(
        &self,
        bot_slug: &str,
        _bot: &SessionPackage,
        ref_id: &str,
        _mail: &BotMail,
    ) -> Result<TaskSession, String> {
        let n = {
            let mut next = self.next.lock().unwrap();
            let n = *next;
            *next += 1;
            n
        };
        let mut state = self.state.lock().unwrap();
        state.opened.push(format!("{bot_slug}:{ref_id}"));
        Ok(TaskSession {
            bot_slug: bot_slug.to_string(),
            agent_id: AgentId::new(),
            session_id: SessionId::new(format!("sess-{n}")),
            cwd: "/tmp".to_string(),
            ref_id: ref_id.to_string(),
        })
    }

    async fn deliver(
        &self,
        _session: &TaskSession,
        _bot: &SessionPackage,
        mail: &BotMail,
    ) -> TurnOutcome {
        let gate = {
            let mut state = self.state.lock().unwrap();
            state.started.push(mail.id.clone());
            let blocked = state.block_bots.contains(&mail.to_bot_slug);
            let gate = if blocked {
                Self::gate_for(&state, &mail.to_bot_slug)
            } else {
                None
            };
            (blocked, gate)
        };
        if gate.0 {
            if let Some(gate) = gate.1 {
                gate.notified().await;
            }
        }
        let state = self.state.lock().unwrap();
        if state.fail_bots.contains(&mail.to_bot_slug) {
            return TurnOutcome::Failed("boom".to_string());
        }
        TurnOutcome::Completed {
            stop_reason: Some("end_turn".to_string()),
        }
    }

    async fn release(&self, session: &TaskSession) {
        self.state
            .lock()
            .unwrap()
            .released
            .push(format!("{}:{}", session.bot_slug, session.session_id.0));
    }

    async fn archive_item_sessions(
        &self,
        bot_slug: &str,
        item_id: &str,
        _now_ms: i64,
    ) -> Result<Vec<String>, String> {
        self.state
            .lock()
            .unwrap()
            .archived
            .push((bot_slug.to_string(), item_id.to_string()));
        Ok(vec![format!("sess-archived-{item_id}")])
    }
}

fn setup(
    config: DispatchConfig,
    writer_enabled: bool,
) -> (
    tempfile::TempDir,
    PathBuf,
    Arc<Mutex<FakeState>>,
    Arc<BotDispatch>,
) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let bots = Bots::new(&root);
    save_bot(&bots, "arch", true);
    save_bot(&bots, "writer", writer_enabled);
    save_bot(&bots, "ui", true);
    save_bot(&bots, "reviewer", true);
    let state = Arc::new(Mutex::new(FakeState::default()));
    let driver = Arc::new(FakeDriver::new(Arc::clone(&state)));
    let dispatch = BotDispatch::new(&root, config, driver, None).unwrap();
    (dir, root, state, dispatch)
}

async fn wait_until(mut cond: impl FnMut() -> bool + Send) {
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while !cond() {
        assert!(
            std::time::Instant::now() < deadline,
            "condition was not met within 3s"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn send_is_async_and_reuses_the_task_session_for_an_item() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".to_string());
        state.gates.insert("writer".to_string(), gate.clone());
    }
    let first = dispatch
        .submit_mail(
            "arch",
            request("writer", "First", Some("item-1"), None),
            1_000,
        )
        .unwrap();
    assert!(first.queued);
    wait_until(|| state.lock().unwrap().started.len() == 1).await;
    let second = dispatch
        .submit_mail(
            "arch",
            request("writer", "Second", Some("item-1"), Some(&first.mail.thread_id)),
            1_001,
        )
        .unwrap();
    assert!(second.queued);
    wait_until(|| dispatch.queue_store().queued().unwrap().len() == 1).await;
    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
        state.gates.remove("writer");
    }
    gate.notify_one();
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(state.started.len(), 2);
    assert_eq!(state.opened.len(), 1, "same item must reuse one task session");
    assert!(state.released.is_empty());
    let first_stored = dispatch.mail_store().get(&first.mail.id).unwrap().unwrap();
    let second_stored = dispatch.mail_store().get(&second.mail.id).unwrap().unwrap();
    assert_eq!(first_stored.status, MailStatus::Delivered);
    assert_eq!(second_stored.status, MailStatus::Delivered);
    assert_eq!(first_stored.session_id, second_stored.session_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn full_slots_queue_fifo_and_evict_only_an_idle_lru_slot() {
    let config = DispatchConfig {
        max_slots: 2,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    let writer_gate = Arc::new(Notify::new());
    let ui_gate = Arc::new(Notify::new());
    let reviewer_gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        for bot in ["writer", "ui", "reviewer"] {
            state.block_bots.insert(bot.to_string());
        }
        state.gates.insert("writer".to_string(), writer_gate.clone());
        state.gates.insert("ui".to_string(), ui_gate.clone());
        state.gates.insert("reviewer".to_string(), reviewer_gate.clone());
    }
    let first = dispatch
        .submit_mail("arch", request("writer", "W", None, None), 1_000)
        .unwrap();
    let second = dispatch
        .submit_mail("arch", request("ui", "U", None, None), 1_001)
        .unwrap();
    let third = dispatch
        .submit_mail("arch", request("reviewer", "R", None, None), 1_002)
        .unwrap();
    wait_until(|| state.lock().unwrap().started.len() == 2).await;
    assert_eq!(dispatch.queue_store().queued().unwrap().len(), 1);
    assert!(state.lock().unwrap().released.is_empty());

    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
        state.gates.remove("writer");
    }
    writer_gate.notify_one();
    wait_until(|| state.lock().unwrap().started.len() == 3).await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.released.len(), 1);
        assert!(state.released[0].starts_with("writer:"));
        assert_eq!(state.started[2], third.mail.id);
    }
    {
        let mut state = state.lock().unwrap();
        state.block_bots.clear();
        state.gates.clear();
    }
    ui_gate.notify_one();
    reviewer_gate.notify_one();
    dispatch.drain().await;
    assert_eq!(dispatch.queue_store().queued().unwrap().len(), 0);
    let _ = (first, second);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failure_and_paused_target_write_auto_nack_and_wake_sender() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".to_string());
    let failed = dispatch
        .submit_mail("arch", request("writer", "Boom", None, None), 1_000)
        .unwrap();
    dispatch.drain().await;
    let failed = dispatch.mail_store().get(&failed.mail.id).unwrap().unwrap();
    assert_eq!(failed.status, MailStatus::Nacked);
    let thread = dispatch
        .mail_store()
        .thread_messages(&failed.thread_id)
        .unwrap();
    let nack = thread
        .iter()
        .find(|mail| mail.msg_type == MailMessageType::Nack)
        .expect("auto nack");
    assert_eq!(nack.from_bot_slug, "writer");
    assert_eq!(nack.to_bot_slug, "arch");
    assert!(nack.body.contains("boom"), "{}", nack.body);
    assert_eq!(nack.reply_to_id.as_deref(), Some(failed.id.as_str()));

    let (_dir2, _root2, _state2, paused_dispatch) = setup(DispatchConfig::default(), false);
    let paused = paused_dispatch
        .submit_mail("arch", request("writer", "Paused", None, None), 2_000)
        .unwrap();
    paused_dispatch.drain().await;
    let paused = paused_dispatch
        .mail_store()
        .get(&paused.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(paused.status, MailStatus::Nacked);
    let thread = paused_dispatch
        .mail_store()
        .thread_messages(&paused.thread_id)
        .unwrap();
    let nack = thread
        .iter()
        .find(|mail| mail.msg_type == MailMessageType::Nack)
        .expect("paused nack");
    assert!(nack.body.contains(BOT_PAUSED_CODE), "{}", nack.body);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hop_breaker_escalates_the_linked_item_to_needs_you() {
    let config = DispatchConfig {
        max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, root, _state, dispatch) = setup(config, true);
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items
        .create(
            "arch",
            crate::bots::items::CreateItemRequest {
                title: "Review".to_string(),
                done_means: String::new(),
                description: String::new(),
                status: None,
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
            },
            crate::bots::items::ItemAuthorKind::System,
            500,
        )
        .unwrap();
    let first = dispatch
        .submit_mail(
            "arch",
            request("writer", "One", Some(&item.id), None),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let second = dispatch
        .submit_mail(
            "writer",
            request("arch", "Two", Some(&item.id), Some(&first.mail.thread_id)),
            2_000,
        )
        .unwrap();
    dispatch.drain().await;
    let third = dispatch
        .submit_mail(
            "arch",
            request("writer", "Three", Some(&item.id), Some(&first.mail.thread_id)),
            3_000,
        )
        .unwrap();
    assert!(!third.queued);
    assert_eq!(third.mail.hop_count, 3);
    assert_eq!(third.mail.status, MailStatus::Nacked);
    assert_eq!(third.escalated_item_id.as_deref(), Some(item.id.as_str()));
    let detail = items.get("arch", &item.id).unwrap().unwrap();
    assert_eq!(detail.item.status, crate::bots::items::ItemStatus::NeedsYou);
    let ask = detail.item.pending_ask.expect("needs_you ask");
    assert!(ask.question.contains("Recent messages"), "{}", ask.question);
    assert_eq!(ask.options.len(), 2);
    let stored = dispatch.mail_store().get(&third.mail.id).unwrap().unwrap();
    assert_eq!(stored.status, MailStatus::Nacked);
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    let _ = (second, _state);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn archive_item_sessions_calls_driver_and_releases_live_slot() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".to_string());
        state.gates.insert("writer".to_string(), gate.clone());
    }
    let _sub = dispatch
        .submit_mail(
            "arch",
            request("writer", "Archive", Some("item-9"), None),
            1_000,
        )
        .unwrap();
    wait_until(|| state.lock().unwrap().started.len() == 1).await;
    let archived = dispatch
        .archive_item_sessions("arch", "item-9", 9_000)
        .await
        .unwrap();
    assert_eq!(archived, vec!["sess-archived-item-9".to_string()]);
    {
        let mut state = state.lock().unwrap();
        assert_eq!(
            state.archived,
            vec![("arch".to_string(), "item-9".to_string())]
        );
        assert_eq!(state.released.len(), 1);
        assert!(state.released[0].starts_with("writer:"));
        state.block_bots.clear();
        state.gates.clear();
    }
    gate.notify_one();
}

