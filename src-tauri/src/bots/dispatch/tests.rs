use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use super::*;
use crate::acp::session_persistence::BotSessionKind;
use crate::bots::groups::{
    BotGroupFailedDelivery, CreateGroupRequest, GroupSenderKind, SendGroupMessageRequest,
};
use crate::bots::mail::SendMailRequest;
use crate::bots::{Bots, SaveBotRequest};
use crate::web::project_registry::ProjectRegistry;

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
        template_id: None,
        default_working_dir: None,
        enabled,
    })
    .unwrap();
}

fn set_bot_enabled(root: &std::path::Path, slug: &str, enabled: bool) {
    Bots::new(root)
        .save(SaveBotRequest {
            slug: Some(slug.to_string()),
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
            template_id: None,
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
        chat: None,
        request_id: None,
    }
}

#[derive(Default)]
struct FakeState {
    opened: Vec<String>,
    opened_turns: Vec<(String, String, BotSessionKind)>,
    opened_sessions: Vec<(String, String, Option<String>, bool)>,
    opened_origins: Vec<(String, String, Option<String>)>,
    opened_workspaces: Vec<(String, String, String, Option<String>)>,
    persisted_sessions: HashMap<String, String>,
    persisted_workspaces: HashMap<String, (String, Option<String>)>,
    /// Persisted session id -> bot slug that owns it (for origin-session delivery).
    session_owners: HashMap<String, String>,
    /// Bot slug -> its current home-chat session id.
    home_sessions: HashMap<String, String>,
    /// Persisted session id -> the title assigned when a new chat was opened.
    session_titles: HashMap<String, String>,
    started: Vec<String>,
    prompts: Vec<String>,
    replies: HashMap<String, String>,
    released: Vec<String>,
    archived: Vec<(String, String)>,
    archived_exclusions: Vec<Option<String>>,
    fail_bots: HashSet<String>,
    fail_reasons: HashMap<String, String>,
    fail_once: HashMap<String, String>,
    interrupted: Vec<(String, String)>,
    fail_open_bots: HashSet<String>,
    unavailable_sessions: HashSet<String>,
    block_bots: HashSet<String>,
    gates: HashMap<String, Arc<Notify>>,
    started_tx: Option<tokio::sync::mpsc::UnboundedSender<String>>,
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

fn fake_session_key(
    bot_slug: &str,
    ref_id: &str,
    kind: BotSessionKind,
    cwd: &str,
    project_id: Option<&str>,
) -> String {
    format!(
        "{bot_slug}|{ref_id}|{kind:?}|{cwd}|{}",
        project_id.unwrap_or("")
    )
}

#[async_trait]
impl BotDriver for FakeDriver {
    async fn open_task_session(
        &self,
        bot_slug: &str,
        _bot: &SessionPackage,
        turn: &TurnRequest,
    ) -> Result<TaskSession, String> {
        let mut state = self.state.lock().unwrap();
        if state.fail_open_bots.contains(bot_slug) {
            return Err("no configured ACP agent for target bot".to_string());
        }
        if let Some(target) = turn
            .target_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            let belongs = state.session_owners.get(target).map(String::as_str) == Some(bot_slug)
                || state.home_sessions.get(bot_slug).map(String::as_str) == Some(target)
                || state.persisted_sessions.iter().any(|(key, id)| {
                    key.starts_with(&format!("{bot_slug}|")) && id == target
                });
            if !belongs {
                return Err(format!(
                    "target chat session {target} does not exist or does not belong to bot {bot_slug}"
                ));
            }
            state.opened.push(format!("{bot_slug}:{}", turn.ref_id));
            state.opened_turns.push((
                bot_slug.to_string(),
                turn.ref_id.clone(),
                turn.kind,
            ));
            state.opened_sessions.push((
                bot_slug.to_string(),
                target.to_string(),
                Some(target.to_string()),
                false,
            ));
            state.opened_origins.push((
                bot_slug.to_string(),
                target.to_string(),
                turn.origin_session_id.clone(),
            ));
            state.opened_workspaces.push((
                bot_slug.to_string(),
                target.to_string(),
                turn.cwd.clone(),
                turn.project_id.clone(),
            ));
            return Ok(TaskSession {
                bot_slug: bot_slug.to_string(),
                agent_id: AgentId::new(),
                session_id: SessionId::new(target.to_string()),
                cwd: turn.cwd.clone(),
                project_id: turn.project_id.clone(),
                ref_id: turn.ref_id.clone(),
                created_new: false,
            });
        }
        // `origin_session_id` is only the permission source; the fake mirrors
        // the real driver by never reopening it implicitly.
        let key = fake_session_key(
            bot_slug,
            &turn.ref_id,
            turn.kind,
            &turn.cwd,
            turn.project_id.as_deref(),
        );
        let recorded = if turn.fresh_session {
            None
        } else {
            turn.session_ref.clone().filter(|id| !id.is_empty())
        };
        if let Some(id) = recorded.as_deref() {
            if state.unavailable_sessions.contains(id) {
                return Err(format!(
                    "recorded group session {id} is unavailable; refusing to fall back to \
                     another group session"
                ));
            }
            if let Some((recorded_cwd, recorded_project)) = state.persisted_workspaces.get(id) {
                if recorded_cwd != &turn.cwd || recorded_project != &turn.project_id {
                    return Err(format!(
                        "recorded group session {id} does not match the required project or \
                         working directory; refusing to reopen or fall back to another group session"
                    ));
                }
            }
        }
        let existing_id = if turn.fresh_session {
            None
        } else {
            recorded.or_else(|| state.persisted_sessions.get(&key).cloned())
        };
        let created_new = existing_id.is_none();
        let session_id = if let Some(id) = existing_id {
            SessionId::new(id)
        } else {
            let n = {
                let mut next = self.next.lock().unwrap();
                let n = *next;
                *next += 1;
                n
            };
            let id = format!("sess-{n}");
            state.persisted_sessions.insert(key, id.clone());
            state.persisted_workspaces.insert(
                id.clone(),
                (turn.cwd.clone(), turn.project_id.clone()),
            );
            state.session_owners.insert(id.clone(), bot_slug.to_string());
            if turn.create_home {
                state.home_sessions.insert(bot_slug.to_string(), id.clone());
            }
            if let Some(title) = turn
                .title
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                state.session_titles.insert(id.clone(), title.to_string());
            }
            SessionId::new(id)
        };
        state.opened.push(format!("{bot_slug}:{}", turn.ref_id));
        state.opened_turns.push((
            bot_slug.to_string(),
            turn.ref_id.clone(),
            turn.kind,
        ));
        state.opened_sessions.push((
            bot_slug.to_string(),
            session_id.0.clone(),
            turn.session_ref.clone(),
            turn.fresh_session,
        ));
        state.opened_origins.push((
            bot_slug.to_string(),
            session_id.0.clone(),
            turn.origin_session_id.clone(),
        ));
        state.opened_workspaces.push((
            bot_slug.to_string(),
            session_id.0.clone(),
            turn.cwd.clone(),
            turn.project_id.clone(),
        ));
        Ok(TaskSession {
            bot_slug: bot_slug.to_string(),
            agent_id: AgentId::new(),
            session_id,
            cwd: turn.cwd.clone(),
            project_id: turn.project_id.clone(),
            ref_id: turn.ref_id.clone(),
            created_new,
        })
    }

    async fn deliver(
        &self,
        _session: &TaskSession,
        _bot: &SessionPackage,
        turn: &TurnRequest,
    ) -> TurnOutcome {
        let (blocked, gate, started_tx, job_id) = {
            let mut state = self.state.lock().unwrap();
            state.started.push(turn.job_id.clone());
            state.prompts.push(turn.prompt.clone());
            let blocked = state.block_bots.contains(&turn.bot_slug);
            let gate = if blocked {
                Self::gate_for(&state, &turn.bot_slug)
            } else {
                None
            };
            (blocked, gate, state.started_tx.clone(), turn.job_id.clone())
        };
        if let Some(started_tx) = started_tx {
            let _ = started_tx.send(job_id);
        }
        if blocked {
            if let Some(gate) = gate {
                gate.notified().await;
            }
        }
        let reply = {
            let mut state = self.state.lock().unwrap();
            if let Some(reason) = state.fail_once.remove(&turn.bot_slug) {
                return TurnOutcome::Failed(reason);
            }
            if state.fail_bots.contains(&turn.bot_slug) {
                return TurnOutcome::Failed(
                    state
                        .fail_reasons
                        .get(&turn.bot_slug)
                        .cloned()
                        .unwrap_or_else(|| "boom".to_string()),
                );
            }
            state
                .replies
                .get(&turn.bot_slug)
                .cloned()
                .unwrap_or_else(|| format!("reply from {}", turn.bot_slug))
        };
        TurnOutcome::Completed {
            stop_reason: Some("end_turn".to_string()),
            reply: Some(reply),
        }
    }

    async fn release(&self, session: &TaskSession) {
        self.state
            .lock()
            .unwrap()
            .released
            .push(format!("{}:{}", session.bot_slug, session.session_id.0));
    }

    async fn interrupt_task(&self, session: &TaskSession, notice: &str) -> Result<(), String> {
        self.state.lock().unwrap().interrupted.push((
            format!("{}:{}", session.bot_slug, session.session_id.0),
            notice.to_string(),
        ));
        Ok(())
    }

    async fn archive_item_sessions(
        &self,
        bot_slug: &str,
        item_id: &str,
        _now_ms: i64,
    ) -> Result<Vec<String>, String> {
        self.archive_item_sessions_excluding(bot_slug, item_id, None, _now_ms)
            .await
    }

    async fn archive_item_sessions_excluding(
        &self,
        bot_slug: &str,
        item_id: &str,
        exclude_session_id: Option<&str>,
        _now_ms: i64,
    ) -> Result<Vec<String>, String> {
        let mut state = self.state.lock().unwrap();
        state
            .archived
            .push((bot_slug.to_string(), item_id.to_string()));
        state
            .archived_exclusions
            .push(exclude_session_id.map(str::to_string));
        Ok(vec![format!("sess-archived-{item_id}")])
    }

    fn home_chat_session_id(&self, bot_slug: &str) -> Option<String> {
        self.state
            .lock()
            .ok()
            .and_then(|state| state.home_sessions.get(bot_slug).cloned())
    }

    fn session_belongs_to_bot(&self, bot_slug: &str, session_id: &str) -> bool {
        let Ok(state) = self.state.lock() else {
            return false;
        };
        state.session_owners.get(session_id).map(String::as_str) == Some(bot_slug)
            || state.home_sessions.get(bot_slug).map(String::as_str) == Some(session_id)
            || state.persisted_sessions.iter().any(|(key, id)| {
                key.starts_with(&format!("{bot_slug}|")) && id == session_id
            })
    }

    fn linked_session_id(&self, bot_slug: &str, ref_id: &str) -> Option<String> {
        let state = self.state.lock().ok()?;
        let prefix = format!("{bot_slug}|{ref_id}|");
        state
            .persisted_sessions
            .iter()
            .filter(|(key, _)| key.starts_with(&prefix))
            .max_by(|(left_key, left_id), (right_key, right_id)| {
                (left_key, left_id).cmp(&(right_key, right_id))
            })
            .map(|(_, id)| id.clone())
    }

    fn session_workspace(
        &self,
        _bot_slug: &str,
        session_id: &str,
    ) -> Option<(String, Option<String>)> {
        self.state
            .lock()
            .ok()
            .and_then(|state| state.persisted_workspaces.get(session_id).cloned())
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
    setup_with_registry(config, writer_enabled, None)
}

fn setup_with_registry(
    config: DispatchConfig,
    writer_enabled: bool,
    registry: Option<Arc<crate::web::project_registry::ProjectRegistry>>,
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
    let dispatch = BotDispatch::with_registry(&root, config, driver, None, registry).unwrap();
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

async fn await_started_job(
    started_rx: &mut tokio::sync::mpsc::UnboundedReceiver<String>,
    job_id: &str,
) {
    let expected = job_id.to_string();
    let waited = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match started_rx.recv().await {
                Some(id) if id == expected => return,
                Some(_) => continue,
                None => panic!("started channel closed before {expected}"),
            }
        }
    })
    .await;
    assert!(waited.is_ok(), "job {expected} did not start");
}

fn queue_mail_without_kick(
    dispatch: &Arc<BotDispatch>,
    request: SendMailRequest,
    now: i64,
) -> String {
    let mail = dispatch
        .mail_store()
        .create_from_bot("arch", request, now)
        .unwrap();
    dispatch
        .queue_store()
        .enqueue_job(
            DispatchKind::Mail,
            &mail.id,
            &mail.to_bot_slug,
            0,
            now,
        )
        .unwrap();
    mail.id
}

fn expected_targets(slugs: &[&str]) -> Vec<String> {
    slugs.iter().map(|slug| (*slug).to_string()).collect()
}

fn canonical_plain(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).expect("canonical path");
    crate::path_validation::strip_verbatim_path(canonical)
        .to_string_lossy()
        .into_owned()
}

fn copy_tree(source: &Path, destination: &Path) {
    std::fs::create_dir_all(destination).unwrap();
    for entry in std::fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), &target).unwrap();
        }
    }
}

fn git_probe_lines(path: &Path) -> Vec<String> {
    let output = std::process::Command::new("git")
        .args([
            "rev-parse",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
        ])
        .current_dir(path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git probe failed for {}: {}",
        path.display(),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

fn git_ok(dir: &Path, args: &[&str]) -> bool {
    std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .status()
        .is_ok_and(|status| status.success())
}

fn init_project_repo(path: &Path) -> bool {
    if std::fs::create_dir_all(path).is_err() {
        return false;
    }
    if !git_ok(path, &["init", "-q"]) {
        return false;
    }
    let _ = git_ok(path, &["config", "user.email", "test@example.com"]);
    let _ = git_ok(path, &["config", "user.name", "Test"]);
    let _ = std::fs::write(path.join("README.md"), "project");
    if !git_ok(path, &["add", "README.md"]) {
        return false;
    }
    git_ok(path, &["commit", "-q", "-m", "init"])
}

fn create_project_worktree(project_root: &Path, name: &str) -> Option<String> {
    let root = project_root.canonicalize().ok()?;
    let root = crate::path_validation::strip_verbatim_path(root)
        .to_string_lossy()
        .into_owned();
    crate::worktree::WorktreeManager::create(
        &root,
        name,
        &format!("feat/{name}"),
        true,
        None,
        None,
        None,
    )
    .ok()
    .map(|entry| entry.path)
}

fn registry_with_projects(entries: &[(&str, &Path, bool)]) -> Arc<ProjectRegistry> {
    let active_roots: Vec<(&str, &Path)> = entries
        .iter()
        .map(|(id, path, _)| (*id, *path))
        .collect();
    let registry = ProjectRegistry::with_roots_for_test(&active_roots);
    for (id, _, archived) in entries {
        if *archived {
            assert!(
                registry.update(id, None, None, Some(true)),
                "archive fixture project {id}"
            );
        }
    }
    registry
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
async fn bot_send_chat_new_creates_independent_session_titled_with_subject() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let mut first = request("writer", "Independent task", None, None);
    first.chat = Some("new".to_string());
    let sent = dispatch.submit_mail("arch", first, 1_000).unwrap();
    dispatch.drain().await;
    let stored = dispatch.mail_store().get(&sent.mail.id).unwrap().unwrap();
    assert_eq!(stored.target_chat_mode.as_deref(), Some("new"));
    assert_eq!(stored.target_session_id, None);
    {
        let state = state.lock().unwrap();
        assert_eq!(state.opened_sessions.len(), 1);
        let session_id = &state.opened_sessions[0].1;
        assert_eq!(
            state.session_titles.get(session_id).map(String::as_str),
            Some("Independent task")
        );
        assert!(
            !state.home_sessions.contains_key("writer"),
            "chat:new must not claim the main chat marker"
        );
    }

    let mut second = request("writer", "Another task", None, None);
    second.chat = Some("new".to_string());
    dispatch.submit_mail("arch", second, 2_000).unwrap();
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(state.opened_sessions.len(), 2);
    assert_ne!(state.opened_sessions[0].1, state.opened_sessions[1].1);
    assert_eq!(
        state
            .session_titles
            .get(&state.opened_sessions[1].1)
            .map(String::as_str),
        Some("Another task")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_send_default_reuses_main_chat_or_creates_home_and_explicit_home_uses_it() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let first = dispatch
        .submit_mail("arch", request("writer", "First ordinary", None, None), 1_000)
        .unwrap();
    dispatch.drain().await;
    let home_id = {
        let state = state.lock().unwrap();
        state
            .home_sessions
            .get("writer")
            .cloned()
            .expect("no-home default send creates a bot_home session")
    };
    let first_stored = dispatch.mail_store().get(&first.mail.id).unwrap().unwrap();
    assert_eq!(first_stored.session_id.as_deref(), Some(home_id.as_str()));

    dispatch
        .submit_mail("arch", request("writer", "Second ordinary", None, None), 2_000)
        .unwrap();
    dispatch.drain().await;
    // Find the second mail row and verify it reused the same main chat.
    let second_id = dispatch
        .mail_store()
        .list_for_bot("writer", &Default::default())
        .unwrap()
        .into_iter()
        .find(|mail| mail.subject == "Second ordinary")
        .unwrap()
        .id;
    let second = dispatch.mail_store().get(&second_id).unwrap().unwrap();
    assert_eq!(second.session_id.as_deref(), Some(home_id.as_str()));

    let mut explicit = request("writer", "Explicit home", None, None);
    explicit.chat = Some("home".to_string());
    dispatch.submit_mail("arch", explicit, 3_000).unwrap();
    dispatch.drain().await;
    let explicit_mail = dispatch
        .mail_store()
        .list_for_bot("writer", &Default::default())
        .unwrap()
        .into_iter()
        .find(|mail| mail.subject == "Explicit home")
        .unwrap();
    assert_eq!(explicit_mail.target_chat_mode.as_deref(), Some("home"));
    assert_eq!(explicit_mail.session_id.as_deref(), Some(home_id.as_str()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_send_chat_session_validates_ownership_and_reuses_exact_session() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let mut create = request("writer", "Dedicated chat", None, None);
    create.chat = Some("new".to_string());
    dispatch.submit_mail("arch", create, 1_000).unwrap();
    dispatch.drain().await;
    let session_id = state.lock().unwrap().opened_sessions[0].1.clone();

    let mut follow_up = request("writer", "Follow up", None, None);
    follow_up.chat = Some(session_id.clone());
    let sent = dispatch.submit_mail("arch", follow_up, 2_000).unwrap();
    dispatch.drain().await;
    let stored = dispatch.mail_store().get(&sent.mail.id).unwrap().unwrap();
    assert_eq!(stored.target_chat_mode.as_deref(), Some("session"));
    assert_eq!(stored.target_session_id.as_deref(), Some(session_id.as_str()));
    assert_eq!(stored.session_id.as_deref(), Some(session_id.as_str()));
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 2);
        assert_eq!(state.opened_sessions.last().unwrap().1, session_id);
    }

    // A session belonging to another bot is refused before writing mail.
    let mut foreign = request("arch", "Wrong owner", None, None);
    foreign.chat = Some(session_id.clone());
    let error = dispatch.submit_mail("writer", foreign, 3_000).unwrap_err();
    assert!(matches!(error, MailError::InvalidInput(_)));
    let mut missing = request("writer", "Missing chat", None, None);
    missing.chat = Some("no-such-session".to_string());
    let error = dispatch.submit_mail("arch", missing, 4_000).unwrap_err();
    assert!(matches!(error, MailError::InvalidInput(_)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_send_item_id_prefers_linked_item_session_and_falls_back_to_main_chat() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let mut create = request("writer", "Item task chat", Some("item-42"), None);
    create.chat = Some("new".to_string());
    dispatch.submit_mail("arch", create, 1_000).unwrap();
    dispatch.drain().await;
    let item_session = state.lock().unwrap().opened_sessions[0].1.clone();

    dispatch
        .submit_mail(
            "arch",
            request("writer", "Item follow-up", Some("item-42"), None),
            2_000,
        )
        .unwrap();
    dispatch.drain().await;
    let follow_up = dispatch
        .mail_store()
        .list_for_bot("writer", &Default::default())
        .unwrap()
        .into_iter()
        .find(|mail| mail.subject == "Item follow-up")
        .unwrap();
    assert_eq!(follow_up.session_id.as_deref(), Some(item_session.as_str()));

    // Unknown item on a bot whose main chat exists falls back to that main chat.
    let home = dispatch
        .submit_mail("arch", request("writer", "Warm home", None, None), 3_000)
        .unwrap();
    dispatch.drain().await;
    let home_id = dispatch
        .mail_store()
        .get(&home.mail.id)
        .unwrap()
        .unwrap()
        .session_id
        .unwrap();
    dispatch
        .submit_mail(
            "arch",
            request("writer", "Unlinked item", Some("item-unknown"), None),
            4_000,
        )
        .unwrap();
    dispatch.drain().await;
    let unlinked = dispatch
        .mail_store()
        .list_for_bot("writer", &Default::default())
        .unwrap()
        .into_iter()
        .find(|mail| mail.subject == "Unlinked item")
        .unwrap();
    assert_eq!(unlinked.session_id.as_deref(), Some(home_id.as_str()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn item_owner_action_notice_wakes_item_session_and_closed_notice_tells_it_to_stop() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let mut create = request("writer", "Ship the item", Some("item-7"), None);
    create.chat = Some("new".to_string());
    dispatch.submit_mail("arch", create, 1_000).unwrap();
    dispatch.drain().await;
    let item_session = state.lock().unwrap().opened_sessions[0].1.clone();

    let answer = dispatch
        .submit_item_notice(
            "writer",
            "item-7",
            "Ship the item",
            "answer",
            Some("Use the blue theme"),
            true,
            2_000,
        )
        .unwrap()
        .expect("linked item session gets the notice");
    dispatch.drain().await;
    assert_eq!(
        answer.mail.target_session_id.as_deref(),
        Some(item_session.as_str())
    );
    {
        let state = state.lock().unwrap();
        let prompt = state.prompts.last().unwrap();
        assert!(prompt.contains("#item-7"), "{prompt}");
        assert!(prompt.contains("Ship the item"), "{prompt}");
        assert!(prompt.contains("action: answer"), "{prompt}");
        assert!(prompt.contains("Use the blue theme"), "{prompt}");
        assert!(prompt.contains("Continue working"), "{prompt}");
    }

    let snooze_due = dispatch
        .submit_item_notice(
            "writer",
            "item-7",
            "Ship the item",
            "snooze_due",
            Some("Snooze deadline reached"),
            true,
            2_500,
        )
        .unwrap()
        .expect("linked item session gets the snooze wake");
    dispatch.drain().await;
    assert_eq!(
        snooze_due.mail.target_session_id.as_deref(),
        Some(item_session.as_str()),
        "a snooze wake targets the item's linked session"
    );
    {
        let state = state.lock().unwrap();
        let prompt = state.prompts.last().unwrap();
        assert!(prompt.contains("[Orca:ITEMS]"), "{prompt}");
        assert!(prompt.contains("action: snooze_due"), "{prompt}");
        assert!(prompt.contains("Continue working"), "{prompt}");
    }

    let done = dispatch
        .submit_item_notice(
            "writer",
            "item-7",
            "Ship the item",
            "done",
            None,
            false,
            3_000,
        )
        .unwrap()
        .expect("linked item session gets the close notice");
    dispatch.drain().await;
    assert_eq!(
        done.mail.target_session_id.as_deref(),
        Some(item_session.as_str())
    );
    let state = state.lock().unwrap();
    let prompt = state.prompts.last().unwrap();
    assert!(prompt.contains("action: done"), "{prompt}");
    assert!(prompt.contains("Stop related in-flight work"), "{prompt}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_item_notice_falls_back_to_main_chat_without_creating_a_new_chat() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    // Create the bot's home chat first: owner follow-ups continue there.
    let home = dispatch
        .submit_mail("arch", request("writer", "Warm home", None, None), 1_000)
        .unwrap();
    dispatch.drain().await;
    let home_id = dispatch
        .mail_store()
        .get(&home.mail.id)
        .unwrap()
        .unwrap()
        .session_id
        .unwrap();

    let first = dispatch
        .submit_item_notice(
            "writer",
            "item-77",
            "Fix routing",
            "comment",
            Some("Please fix this"),
            true,
            2_000,
        )
        .unwrap()
        .expect("an active item without its own session wakes in the main chat");
    assert_eq!(first.mail.target_chat_mode.as_deref(), Some("session"));
    assert_eq!(first.mail.target_session_id.as_deref(), Some(home_id.as_str()));
    dispatch.drain().await;
    let first_mail = dispatch.mail_store().get(&first.mail.id).unwrap().unwrap();
    assert_eq!(first_mail.session_id.as_deref(), Some(home_id.as_str()));
    {
        let state = state.lock().unwrap();
        assert!(
            state
                .opened_sessions
                .iter()
                .all(|(_, session, _, _)| session == &home_id),
            "no dedicated item chat was opened; the main chat is reused"
        );
        assert_eq!(
            state.opened_sessions.len(),
            2,
            "home creation + one wake in the same main chat"
        );
        assert!(!state.opened_sessions.last().unwrap().3, "the wake did not create a fresh chat");
        let prompt = state.prompts.last().unwrap();
        assert!(prompt.contains("[Orca:ITEMS]"), "{prompt}");
        assert!(prompt.contains("Please fix this"), "{prompt}");
        assert!(!prompt.contains("Warm home"), "{prompt}");
    }

    let second = dispatch
        .submit_item_notice(
            "writer",
            "item-77",
            "Fix routing",
            "comment",
            Some("One more note"),
            true,
            3_000,
        )
        .unwrap()
        .expect("the follow-up keeps waking the same main chat");
    assert_eq!(second.mail.target_session_id.as_deref(), Some(home_id.as_str()));
    dispatch.drain().await;
    let second_mail = dispatch.mail_store().get(&second.mail.id).unwrap().unwrap();
    assert_eq!(second_mail.session_id.as_deref(), Some(home_id.as_str()));
    let state = state.lock().unwrap();
    assert_eq!(state.prompts.len(), 3, "home chat + two item wakes");
    assert!(
        state.prompts.last().unwrap().contains("One more note"),
        "{:?}",
        state.prompts.last()
    );
    assert!(
        state
            .opened_sessions
            .iter()
            .all(|(_, session, _, _)| session == &home_id),
        "both wakes reused the main chat; no isolated item chat was created"
    );
    assert_eq!(state.opened_turns.last().unwrap().1, "item:item-77");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_item_notice_without_home_requests_home_creation() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let notice = dispatch
        .submit_item_notice(
            "writer",
            "item-home",
            "First item",
            "comment",
            Some("Start here"),
            true,
            1_000,
        )
        .unwrap()
        .expect("an active item with no home yet asks for the home chat");
    assert_eq!(notice.mail.target_chat_mode.as_deref(), Some("home"));
    assert_eq!(notice.mail.target_session_id, None);
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(state.opened_sessions.len(), 1);
    assert_eq!(state.opened_sessions[0].1, state.home_sessions["writer"]);
    assert_eq!(state.opened_turns[0].1, "bot_home");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_item_notice_prefers_the_item_source_session_when_recorded() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let home = dispatch
        .submit_mail("arch", request("writer", "Warm home", None, None), 1_000)
        .unwrap();
    dispatch.drain().await;
    let home_id = dispatch
        .mail_store()
        .get(&home.mail.id)
        .unwrap()
        .unwrap()
        .session_id
        .unwrap();
    {
        let mut state = state.lock().unwrap();
        state
            .session_owners
            .insert("source-chat".to_string(), "writer".to_string());
    }
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let created = items
        .create(
            "writer",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Fix routing".to_string(),
                done_means: String::new(),
                description: String::new(),
                status: None,
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                session_id: Some("source-chat".to_string()),
                session_title: Some("Origin chat".to_string()),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                snoozed_until: None,
            },
            crate::bots::items::ItemAuthorKind::Owner,
            1_500,
        )
        .unwrap();

    let notice = dispatch
        .submit_item_notice(
            "writer",
            &created.id,
            "Fix routing",
            "comment",
            Some("Continue in the origin chat"),
            true,
            2_000,
        )
        .unwrap()
        .expect("the recorded source chat receives the wake");
    assert_eq!(
        notice.mail.target_session_id.as_deref(),
        Some("source-chat"),
        "the source session wins over falling back to the main chat"
    );
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(state.opened_sessions.last().unwrap().1, "source-chat");
    assert_eq!(state.opened_sessions.len(), 2, "home + source chat only");
    assert_ne!(home_id, "source-chat");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closed_item_notice_without_linked_session_does_not_create_a_chat() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let skipped = dispatch
        .submit_item_notice(
            "writer",
            "item-closed",
            "Closed item",
            "done",
            None,
            false,
            1_000,
        )
        .unwrap();
    assert!(skipped.is_none(), "no wake for a closed item with no session");
    dispatch.drain().await;
    assert!(
        dispatch
            .mail_store()
            .list_for_bot("writer", &Default::default())
            .unwrap()
            .is_empty(),
        "no synthetic notice mail is queued"
    );
    let state = state.lock().unwrap();
    assert!(state.opened_sessions.is_empty(), "no chat is opened");
    assert!(state.prompts.is_empty(), "nothing is woken");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reply_delivers_to_origin_session_recorded_from_bot_send_source() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut state = state.lock().unwrap();
        state.session_owners.insert("home-arch".into(), "arch".into());
    }
    let sent = dispatch
        .submit_mail_from_session(
            "arch",
            request("writer", "Question", None, None),
            Some(("agent-a", "home-arch")),
            1_000,
        )
        .unwrap();
    assert_eq!(sent.mail.origin_session_id.as_deref(), Some("home-arch"));
    dispatch.drain().await;

    let reply = dispatch
        .submit_reply("writer", &sent.mail.id, "Looks good", None, 2_000)
        .unwrap();
    assert_eq!(
        reply.mail.origin_session_id.as_deref(),
        Some("sess-1"),
        "reply records the replying bot's own session as its origin"
    );
    dispatch.drain().await;

    {
        let state = state.lock().unwrap();
        assert!(
            state
                .opened_sessions
                .iter()
                .any(|(bot, session_id, _, _)| bot == "arch" && session_id == "home-arch"),
            "reply must wake the sender inside its origin session: {:?}",
            state.opened_sessions
        );
        assert!(state.started.contains(&reply.mail.id));
    }
    let stored = dispatch
        .mail_store()
        .get(&reply.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(stored.status, MailStatus::Delivered);
    assert_eq!(stored.session_id.as_deref(), Some("home-arch"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_send_falls_back_to_sender_home_chat_when_no_calling_session() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut state = state.lock().unwrap();
        state.home_sessions.insert("arch".into(), "arch-home".into());
        state.session_owners.insert("arch-home".into(), "arch".into());
    }
    let sent = dispatch
        .submit_mail("arch", request("writer", "No source session", None, None), 1_000)
        .unwrap();
    assert_eq!(
        sent.mail.origin_session_id.as_deref(),
        Some("arch-home"),
        "origin falls back to the sender's current bot_home main chat"
    );
    dispatch.drain().await;

    let reply = dispatch
        .submit_reply("writer", &sent.mail.id, "Done", None, 2_000)
        .unwrap();
    dispatch.drain().await;

    let state = state.lock().unwrap();
    assert!(state
        .opened_sessions
        .iter()
        .any(|(bot, session_id, _, _)| bot == "arch" && session_id == "arch-home"));
    let stored = dispatch
        .mail_store()
        .get(&reply.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(stored.session_id.as_deref(), Some("arch-home"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reply_falls_back_to_new_task_session_when_origin_is_missing_or_foreign() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut state = state.lock().unwrap();
        // The origin session exists, but belongs to another bot.
        state.session_owners.insert("writer-home".into(), "writer".into());
    }
    let sent = dispatch
        .submit_mail_from_session(
            "arch",
            request("writer", "Foreign origin", None, None),
            Some(("agent-a", "writer-home")),
            1_000,
        )
        .unwrap();
    assert_eq!(sent.mail.origin_session_id.as_deref(), Some("writer-home"));
    dispatch.drain().await;

    let reply = dispatch
        .submit_reply("writer", &sent.mail.id, "Done", None, 2_000)
        .unwrap();
    dispatch.drain().await;

    let state = state.lock().unwrap();
    let arch_session = state
        .opened_sessions
        .iter()
        .find(|(bot, _, _, _)| bot == "arch")
        .expect("sender woken in a fallback task session");
    assert_ne!(
        arch_session.1, "writer-home",
        "a foreign session must never receive another bot's reply"
    );
    assert_eq!(
        arch_session.2, None,
        "fallback opens an ordinary task session, not a recorded group session"
    );
    let stored = dispatch
        .mail_store()
        .get(&reply.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(stored.session_id.as_deref(), Some(arch_session.1.as_str()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nested_replies_route_to_each_authors_session_without_new_chats() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut state = state.lock().unwrap();
        state.home_sessions.insert("arch".into(), "arch-home".into());
        state.session_owners.insert("arch-home".into(), "arch".into());
        state.home_sessions.insert("writer".into(), "writer-home".into());
        state.session_owners.insert("writer-home".into(), "writer".into());
    }
    let sent = dispatch
        .submit_mail_from_session(
            "arch",
            request("writer", "Task", Some("item-1"), None),
            Some(("arch-agent", "arch-home")),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let reply = dispatch
        .submit_reply("writer", &sent.mail.id, "done", Some("writer-home"), 2_000)
        .unwrap();
    dispatch.drain().await;
    let nested = dispatch
        .submit_reply("arch", &reply.mail.id, "thanks", Some("arch-home"), 3_000)
        .unwrap();
    dispatch.drain().await;

    assert_eq!(reply.mail.origin_session_id.as_deref(), Some("writer-home"));
    assert_eq!(nested.mail.origin_session_id.as_deref(), Some("arch-home"));
    let state = state.lock().unwrap();
    let arch_sessions: Vec<&str> = state
        .opened_sessions
        .iter()
        .filter(|(bot, _, _, _)| bot == "arch")
        .map(|(_, session_id, _, _)| session_id.as_str())
        .collect();
    assert!(
        arch_sessions.iter().all(|id| *id == "arch-home"),
        "every receipt for arch must stay in its origin chat: {arch_sessions:?}"
    );
    let writer_sessions: Vec<&str> = state
        .opened_sessions
        .iter()
        .filter(|(bot, _, _, _)| bot == "writer")
        .map(|(_, session_id, _, _)| session_id.as_str())
        .collect();
    assert!(
        writer_sessions.iter().all(|id| *id == "writer-home"),
        "every nested receipt for writer must stay in its session: {writer_sessions:?}"
    );
    assert!(
        state.session_titles.is_empty(),
        "no receipt may create a titled standalone chat: {:?}",
        state.session_titles
    );
    let thread = dispatch
        .mail_store()
        .thread_messages(&sent.mail.thread_id)
        .unwrap();
    assert_eq!(thread.len(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn auto_nack_is_terminal_and_never_creates_a_nested_nack() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut state = state.lock().unwrap();
        state.home_sessions.insert("arch".into(), "arch-home".into());
        state.session_owners.insert("arch-home".into(), "arch".into());
        state.home_sessions.insert("writer".into(), "writer-home".into());
        state.session_owners.insert("writer-home".into(), "writer".into());
        state.fail_bots.insert("writer".into());
        state.fail_bots.insert("arch".into());
    }
    let sent = dispatch
        .submit_mail_from_session(
            "arch",
            request("writer", "Task", Some("item-1"), None),
            Some(("arch-agent", "arch-home")),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;

    let thread = dispatch
        .mail_store()
        .thread_messages(&sent.mail.thread_id)
        .unwrap();
    let nacks: Vec<_> = thread
        .iter()
        .filter(|mail| mail.msg_type == MailMessageType::Nack)
        .collect();
    assert_eq!(nacks.len(), 1, "one terminal Auto-NACK: {thread:?}");
    let nack = nacks[0];
    assert_eq!(
        nack.hop_count, sent.mail.hop_count,
        "a system NACK must not consume the thread's collaboration hop budget"
    );
    assert!(!nack.subject.contains("Re: NACK"));
    let err = dispatch
        .submit_reply("arch", &nack.id, "Re: NACK", Some("arch-home"), 2_500)
        .unwrap_err();
    assert!(
        matches!(err, MailError::InvalidInput(_)),
        "a NACK cannot be replied to: {err}"
    );
    let state = state.lock().unwrap();
    let arch_sessions: Vec<&str> = state
        .opened_sessions
        .iter()
        .filter(|(bot, _, _, _)| bot == "arch")
        .map(|(_, session_id, _, _)| session_id.as_str())
        .collect();
    assert!(
        arch_sessions.iter().all(|id| *id == "arch-home"),
        "the NACK receipt wakes arch's origin chat only: {arch_sessions:?}"
    );
    assert!(state.session_titles.is_empty());
    let thread_after = dispatch
        .mail_store()
        .thread_messages(&sent.mail.thread_id)
        .unwrap();
    assert_eq!(thread_after.len(), 2, "no nested NACK: {thread_after:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hop_limit_summary_wakes_the_items_origin_session_not_a_new_chat() {
    let config = DispatchConfig {
        max_hops: 1,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    {
        let mut state = state.lock().unwrap();
        state.home_sessions.insert("arch".into(), "arch-home".into());
        state.session_owners.insert("arch-home".into(), "arch".into());
        state.home_sessions.insert("writer".into(), "writer-home".into());
        state.session_owners.insert("writer-home".into(), "writer".into());
    }
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items
        .create(
            "arch",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Tracked work".into(),
                done_means: String::new(),
                description: String::new(),
                status: None,
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                session_id: Some("arch-home".into()),
                session_title: None,
                snoozed_until: None,
            },
            crate::bots::items::ItemAuthorKind::Owner,
            500,
        )
        .unwrap();
    let first = dispatch
        .submit_mail_from_session(
            "arch",
            request("writer", "One", Some(&item.id), None),
            Some(("arch-agent", "arch-home")),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let second = dispatch
        .submit_mail_from_session(
            "writer",
            request("arch", "Two", Some(&item.id), Some(&first.mail.thread_id)),
            Some(("writer-agent", "writer-home")),
            2_000,
        )
        .unwrap();
    assert!(!second.queued, "the over-hop mail is fused into the item");
    assert_eq!(second.mail.status, MailStatus::Nacked);
    dispatch.drain().await;

    let state = state.lock().unwrap();
    let arch_sessions: Vec<&str> = state
        .opened_sessions
        .iter()
        .filter(|(bot, _, _, _)| bot == "arch")
        .map(|(_, session_id, _, _)| session_id.as_str())
        .collect();
    assert!(
        arch_sessions.contains(&"arch-home") && arch_sessions.iter().all(|id| *id == "arch-home"),
        "hop-limit summary must land in the Item's origin session: {arch_sessions:?}"
    );
    assert!(
        state.prompts.iter().any(|prompt| prompt.contains("超跳数汇总")),
        "the origin chat receives the hop-limit summary: {:?}",
        state.prompts
    );
    assert!(state.session_titles.is_empty());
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
async fn scheduler_skips_blocked_same_target_head_and_starts_idle_bot_before_release() {
    let config = DispatchConfig {
        max_slots: 2,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
    let writer_gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), Arc::clone(&writer_gate));
        state.started_tx = Some(started_tx);
    }

    let a1 = dispatch
        .submit_mail(
            "arch",
            request("writer", "A1 held on gate", Some("item-latch"), None),
            1_000,
        )
        .unwrap();
    await_started_job(&mut started_rx, &a1.mail.id).await;

    let a2 = dispatch
        .submit_mail(
            "arch",
            request("writer", "A2 same target waits", Some("item-latch"), None),
            1_001,
        )
        .unwrap();
    let a3 = dispatch
        .submit_mail(
            "arch",
            request("writer", "A3 same target order", Some("item-latch"), None),
            1_002,
        )
        .unwrap();
    let idle_b = dispatch
        .submit_mail(
            "arch",
            request("ui", "Idle B must start first", None, None),
            1_003,
        )
        .unwrap();

    Arc::clone(&dispatch).run_scheduler().await;
    {
        let queued = dispatch.queue_store().queued().unwrap();
        let queued_ids: Vec<&str> = queued.iter().map(|entry| entry.mail_id.as_str()).collect();
        assert_eq!(
            queued_ids,
            vec![a2.mail.id.as_str(), a3.mail.id.as_str()],
            "blocked head A2 is skipped without claiming; idle B must be claimed while A1 still holds the latch"
        );
        let fake = state.lock().unwrap();
        assert!(fake.started.contains(&a1.mail.id));
        assert!(
            !fake.started.contains(&a2.mail.id) && !fake.started.contains(&a3.mail.id),
            "same-target A2/A3 must wait for A1 release"
        );
        let dispatch_state = dispatch.state.lock().unwrap();
        assert!(
            dispatch_state.slots.iter().any(|slot| {
                slot.bot_slug == "writer"
                    && slot.ref_id == "item:item-latch"
                    && slot.status == SlotStatus::Running
            }),
            "A1 remains Running behind its gate"
        );
    }
    await_started_job(&mut started_rx, &idle_b.mail.id).await;
    {
        let state = state.lock().unwrap();
        assert!(
            state.started.contains(&idle_b.mail.id),
            "idle B deliver must start before A1 gate is released"
        );
        assert!(
            !state.started.contains(&a2.mail.id) && !state.started.contains(&a3.mail.id),
            "same-target queue entries remain ordered behind A1"
        );
    }

    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
        state.gates.remove("writer");
    }
    writer_gate.notify_one();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        let started_ids: Vec<&str> = state.started.iter().map(String::as_str).collect();
        assert_eq!(
            started_ids,
            vec![
                a1.mail.id.as_str(),
                idle_b.mail.id.as_str(),
                a2.mail.id.as_str(),
                a3.mail.id.as_str()
            ],
            "B starts before A1 releases; A2 then A3 keep FIFO order after release"
        );
        for id in [&a1.mail.id, &a2.mail.id, &a3.mail.id, &idle_b.mail.id] {
            assert_eq!(
                state.started.iter().filter(|started| *started == id).count(),
                1,
                "job {id} must start exactly once"
            );
        }
    }
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scheduler_full_slots_returns_without_spin_and_resumes_fifo_after_release() {
    let config = DispatchConfig {
        max_slots: 1,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
    let writer_gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), Arc::clone(&writer_gate));
        state.started_tx = Some(started_tx);
    }

    let a1 = dispatch
        .submit_mail(
            "arch",
            request("writer", "A1 occupies only slot", Some("item-slot"), None),
            1_000,
        )
        .unwrap();
    await_started_job(&mut started_rx, &a1.mail.id).await;

    let a2 = dispatch
        .submit_mail(
            "arch",
            request("writer", "A2 queued same target", Some("item-slot"), None),
            1_001,
        )
        .unwrap();
    let b = dispatch
        .submit_mail(
            "arch",
            request("ui", "B queued behind full slot", None, None),
            1_002,
        )
        .unwrap();

    for _ in 0..3 {
        Arc::clone(&dispatch).run_scheduler().await;
    }
    {
        let queued = dispatch.queue_store().queued().unwrap();
        let queued_ids: Vec<&str> = queued.iter().map(|entry| entry.mail_id.as_str()).collect();
        assert_eq!(
            queued_ids,
            vec![a2.mail.id.as_str(), b.mail.id.as_str()],
            "full slots leave queued rows untouched"
        );
        let fake = state.lock().unwrap();
        assert_eq!(fake.started, vec![a1.mail.id.clone()]);
        let dispatch_state = dispatch.state.lock().unwrap();
        assert_eq!(dispatch_state.slots.len(), 1, "no slot allocated or leaked while full");
        assert_eq!(dispatch_state.slots[0].bot_slug, "writer");
        assert_eq!(dispatch_state.slots[0].status, SlotStatus::Running);
        assert_eq!(
            dispatch_state.slots[0].current_mail.as_deref(),
            Some(a1.mail.id.as_str())
        );
    }

    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
        state.gates.remove("writer");
    }
    writer_gate.notify_one();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        let started_ids: Vec<&str> = state.started.iter().map(String::as_str).collect();
        assert_eq!(
            started_ids,
            vec![
                a1.mail.id.as_str(),
                a2.mail.id.as_str(),
                b.mail.id.as_str()
            ],
            "release resumes the queued FIFO order without duplicates"
        );
    }
    assert_eq!(dispatch.state.lock().unwrap().slots.len(), 1);
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scheduler_skipped_key_defers_a3_when_a1_releases_during_b_prepare() {
    let config = DispatchConfig {
        max_slots: 2,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
    let (prepare_started_tx, mut prepare_started_rx) =
        tokio::sync::mpsc::unbounded_channel();
    let (finalized_tx, mut finalized_rx) = tokio::sync::mpsc::unbounded_channel();
    let writer_gate = Arc::new(Notify::new());
    let ui_prepare_release = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), Arc::clone(&writer_gate));
        state.started_tx = Some(started_tx);
        *dispatch.prepare_latch.lock().unwrap() = Some(PrepareLatch {
            bot_slug: "ui".into(),
            started: prepare_started_tx,
            release: Arc::clone(&ui_prepare_release),
        });
        *dispatch.finalized_tx.lock().unwrap() = Some(finalized_tx);
    }

    let a1 = dispatch
        .submit_mail(
            "arch",
            request("writer", "A1 held for order", Some("item-order"), None),
            1_000,
        )
        .unwrap();
    await_started_job(&mut started_rx, &a1.mail.id).await;

    // Queue A2, B, A3 directly without background kicks so one scheduler
    // snapshot sees all three in that order.
    let a2_mail = queue_mail_without_kick(
        &dispatch,
        request("writer", "A2 same target first", Some("item-order"), None),
        1_001,
    );
    let b_mail = queue_mail_without_kick(
        &dispatch,
        request("ui", "B prepares while A1 releases", None, None),
        1_002,
    );
    let a3_mail = queue_mail_without_kick(
        &dispatch,
        request("writer", "A3 must not overtake A2", Some("item-order"), None),
        1_003,
    );

    let pass = tokio::spawn({
        let dispatch = Arc::clone(&dispatch);
        async move { dispatch.run_scheduler().await }
    });
    let prepare_wait = tokio::time::timeout(Duration::from_secs(2), prepare_started_rx.recv()).await;
    assert!(
        prepare_wait.is_ok(),
        "B prepare latch was not reached after skipping A2"
    );
    assert_eq!(prepare_wait.unwrap().as_deref(), Some("ui"));
    {
        let queued = dispatch.queue_store().queued().unwrap();
        let queued_ids: Vec<&str> = queued.iter().map(|entry| entry.mail_id.as_str()).collect();
        assert_eq!(
            queued_ids,
            vec![a2_mail.as_str(), b_mail.as_str(), a3_mail.as_str()],
            "the snapshot is latched while A2 is skipped and B is preparing"
        );
        let fake = state.lock().unwrap();
        assert_eq!(fake.started, vec![a1.mail.id.clone()]);
    }

    // Release A1 while B is still inside its latched prepare step.
    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
        state.gates.remove("writer");
    }
    writer_gate.notify_one();
    let finalized = tokio::time::timeout(Duration::from_secs(2), finalized_rx.recv()).await;
    assert!(finalized.is_ok(), "A1 finalize latch was not reached");
    assert!(finalized.unwrap().is_some());
    {
        let dispatch_state = dispatch.state.lock().unwrap();
        let writer_slot = dispatch_state
            .slots
            .iter()
            .find(|slot| slot.bot_slug == "writer" && slot.ref_id == "item:item-order")
            .expect("A1 writer slot");
        assert_eq!(
            writer_slot.status,
            SlotStatus::Idle,
            "A1 must be released before B prepare resumes"
        );
        assert!(writer_slot.current_mail.is_none());
        let fake = state.lock().unwrap();
        assert!(
            !fake.started.iter().any(|id| id == &b_mail),
            "B has not dispatched yet while its prepare is latched"
        );
    }

    ui_prepare_release.notify_one();
    let pass = tokio::time::timeout(Duration::from_secs(2), pass).await;
    assert!(pass.is_ok(), "latched scheduler pass did not finish");
    pass.unwrap().unwrap();
    dispatch.drain().await;
    {
        let fake = state.lock().unwrap();
        let same_target: Vec<&str> = fake
            .started
            .iter()
            .filter_map(|id| {
                if id == &a1.mail.id || id == &a2_mail || id == &a3_mail {
                    Some(id.as_str())
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(
            same_target,
            vec![
                a1.mail.id.as_str(),
                a2_mail.as_str(),
                a3_mail.as_str()
            ],
            "A3 must stay behind A2 after A1 releases mid-pass"
        );
        for id in [&a1.mail.id, &a2_mail, &a3_mail, &b_mail] {
            assert_eq!(
                fake.started.iter().filter(|started| *started == id).count(),
                1,
                "job {id} must start exactly once"
            );
        }
    }
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scheduler_claim_zero_rows_rolls_back_evicted_slot_and_preserves_old_session() {
    let config = DispatchConfig {
        max_slots: 1,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    let a1 = dispatch
        .submit_mail(
            "arch",
            request("writer", "Seed idle session", Some("item-claim"), None),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let seed_session = {
        let dispatch_state = dispatch.state.lock().unwrap();
        assert_eq!(dispatch_state.slots.len(), 1);
        let slot = &dispatch_state.slots[0];
        assert_eq!(slot.bot_slug, "writer");
        assert_eq!(slot.ref_id, "item:item-claim");
        assert_eq!(slot.status, SlotStatus::Idle);
        slot.session.clone().expect("seed session")
    };
    let next_id_before = dispatch.state.lock().unwrap().next_id;
    let admin = rusqlite::Connection::open(root.join("bot_items.sqlite")).unwrap();
    admin
        .execute_batch(
            "CREATE TRIGGER skip_dispatch_claim
             BEFORE UPDATE OF status ON bot_dispatch_queue
             WHEN OLD.status = 'queued' AND NEW.status = 'claimed'
             BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
    let b_mail = queue_mail_without_kick(
        &dispatch,
        request("ui", "Claim changes zero rows", None, None),
        2_000,
    );

    for _ in 0..3 {
        Arc::clone(&dispatch).run_scheduler().await;
    }
    {
        let dispatch_state = dispatch.state.lock().unwrap();
        assert_eq!(dispatch_state.slots.len(), 1, "no leaked or duplicate slot");
        let slot = &dispatch_state.slots[0];
        assert_eq!(slot.bot_slug, "writer");
        assert_eq!(slot.ref_id, "item:item-claim");
        assert_eq!(
            slot.status,
            SlotStatus::Idle,
            "eviction must be rolled back to Idle, not leak Running"
        );
        assert!(slot.current_mail.is_none());
        assert!(slot.group_delegation.is_none());
        assert_eq!(
            slot.session
                .as_ref()
                .map(|session| session.session_id.0.as_str()),
            Some(seed_session.session_id.0.as_str()),
            "old evicted session must remain in the restored slot"
        );
        assert_eq!(dispatch_state.next_id, next_id_before);
    }
    {
        let fake = state.lock().unwrap();
        assert_eq!(fake.started, vec![a1.mail.id.clone()]);
        assert!(
            fake.released.is_empty(),
            "old session must not be lost or released during rollback"
        );
    }
    let queued = dispatch.queue_store().queued().unwrap();
    assert_eq!(
        queued
            .iter()
            .map(|entry| entry.mail_id.as_str())
            .collect::<Vec<_>>(),
        vec![b_mail.as_str()],
        "zero-row claim keeps the queued row available for the next pass"
    );

    admin
        .execute_batch("DROP TRIGGER skip_dispatch_claim;")
        .unwrap();
    drop(admin);
    dispatch.drain().await;
    {
        let fake = state.lock().unwrap();
        assert_eq!(
            fake.started,
            vec![a1.mail.id.clone(), b_mail.clone()],
            "after the fault clears, the next pass dispatches queued B once"
        );
        assert_eq!(
            fake.released,
            vec![format!("writer:{}", seed_session.session_id.0)],
            "the preserved old session is released exactly once when B evicts the slot"
        );
    }
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scheduler_claim_error_rolls_back_reused_slot_and_preserves_session() {
    let config = DispatchConfig {
        max_slots: 1,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    let a1 = dispatch
        .submit_mail(
            "arch",
            request("writer", "Seed reusable session", Some("item-claim-error"), None),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let seed_session = {
        let dispatch_state = dispatch.state.lock().unwrap();
        assert_eq!(dispatch_state.slots.len(), 1);
        let slot = &dispatch_state.slots[0];
        assert_eq!(slot.bot_slug, "writer");
        assert_eq!(slot.ref_id, "item:item-claim-error");
        assert_eq!(slot.status, SlotStatus::Idle);
        slot.session.clone().expect("seed session")
    };
    let next_id_before = dispatch.state.lock().unwrap().next_id;
    let admin = rusqlite::Connection::open(root.join("bot_items.sqlite")).unwrap();
    admin
        .execute_batch(
            "CREATE TRIGGER fail_dispatch_claim
             BEFORE UPDATE OF status ON bot_dispatch_queue
             WHEN OLD.status = 'queued' AND NEW.status = 'claimed'
             BEGIN SELECT RAISE(ABORT, 'forced claim failure'); END;",
        )
        .unwrap();
    let b_mail = queue_mail_without_kick(
        &dispatch,
        request(
            "writer",
            "Reuse claim raises error",
            Some("item-claim-error"),
            None,
        ),
        2_000,
    );

    for _ in 0..3 {
        Arc::clone(&dispatch).run_scheduler().await;
    }
    {
        let dispatch_state = dispatch.state.lock().unwrap();
        assert_eq!(dispatch_state.slots.len(), 1, "no leaked or duplicate slot");
        let slot = &dispatch_state.slots[0];
        assert_eq!(slot.bot_slug, "writer");
        assert_eq!(slot.ref_id, "item:item-claim-error");
        assert_eq!(
            slot.status,
            SlotStatus::Idle,
            "reuse must be rolled back to Idle, not leak Running"
        );
        assert!(slot.current_mail.is_none());
        assert_eq!(
            slot.session
                .as_ref()
                .map(|session| session.session_id.0.as_str()),
            Some(seed_session.session_id.0.as_str()),
            "reused session must remain attached to the restored slot"
        );
        assert_eq!(dispatch_state.next_id, next_id_before);
    }
    {
        let fake = state.lock().unwrap();
        assert_eq!(fake.started, vec![a1.mail.id.clone()]);
        assert!(fake.released.is_empty());
        assert_eq!(fake.opened_sessions.len(), 1);
    }
    let queued = dispatch.queue_store().queued().unwrap();
    assert_eq!(
        queued
            .iter()
            .map(|entry| entry.mail_id.as_str())
            .collect::<Vec<_>>(),
        vec![b_mail.as_str()]
    );

    admin
        .execute_batch("DROP TRIGGER fail_dispatch_claim;")
        .unwrap();
    drop(admin);
    dispatch.drain().await;
    {
        let fake = state.lock().unwrap();
        assert_eq!(fake.started, vec![a1.mail.id.clone(), b_mail.clone()]);
        assert_eq!(
            fake.opened_sessions.len(),
            1,
            "the preserved session is reused without reopening"
        );
        assert!(fake.released.is_empty());
    }
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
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

#[tokio::test(flavor = "current_thread")]
async fn kick_background_from_a_current_thread_runtime_still_drains_the_queue() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let sent = dispatch
        .submit_mail("arch", request("writer", "Wake from MCP thread", None, None), 1_000)
        .unwrap();
    assert!(sent.queued);
    let job_id = sent.mail.id.clone();
    wait_until(|| state.lock().unwrap().started.contains(&job_id)).await;
    wait_until(|| dispatch.queue_store().pending_count().unwrap() == 0).await;
    let mail = dispatch.mail_store().get(&sent.mail.id).unwrap().unwrap();
    assert_ne!(mail.status, MailStatus::Queued, "queued mail must be processed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn target_start_failure_writes_auto_nack_and_clears_the_queued_job() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_open_bots.insert("writer".to_string());
    let sent = dispatch
        .submit_mail("arch", request("writer", "Start fails", None, None), 1_000)
        .unwrap();
    assert!(sent.queued);
    dispatch.drain().await;
    let sent = dispatch.mail_store().get(&sent.mail.id).unwrap().unwrap();
    assert_eq!(sent.status, MailStatus::Nacked);
    let thread = dispatch
        .mail_store()
        .thread_messages(&sent.thread_id)
        .unwrap();
    let nack = thread
        .iter()
        .find(|mail| mail.msg_type == MailMessageType::Nack)
        .expect("auto nack for a target that could not start");
    assert_eq!(nack.from_bot_slug, "writer");
    assert_eq!(nack.to_bot_slug, "arch");
    assert!(
        nack.body.contains("no configured ACP agent"),
        "{}",
        nack.body
    );
    assert_eq!(
        dispatch.queue_store().pending_count().unwrap(),
        0,
        "the failed target job must not stay pending in the queue"
    );
    assert!(
        state
            .lock()
            .unwrap()
            .opened
            .iter()
            .all(|entry| !entry.starts_with("writer:")),
        "no turn session is opened for a target that failed to start"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hop_breaker_escalates_the_linked_item_to_needs_you() {
    let config = DispatchConfig {
        max_hops: 2,
        group_max_hops: 1,
        ..DispatchConfig::default()
    };
    let (_dir, root, _state, dispatch) = setup(config, true);
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items
        .create(
            "arch",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Review".to_string(),
                done_means: String::new(),
                description: String::new(),
                status: None,
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                session_id: None,
                session_title: None,
                snoozed_until: None,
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
    // The hop-limit summary wakes the item owner's home chat (main chat),
    // then the queue is drained.
    dispatch.drain().await;
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    assert!(
        _state
            .lock()
            .unwrap()
            .session_titles
            .values()
            .all(|title| !title.contains("超跳数汇总")),
        "the hop summary must not open a dedicated receipt chat"
    );
    let _ = second;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_owner_message_wakes_only_mentioned_members_and_feeds_incrementally() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let base = chrono::Utc::now().timestamp_millis() - 60_000;
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Review crew".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".to_string(), "ui".to_string()],
                project_ids: Vec::new(),
            },
            base,
        )
        .unwrap();
    let first = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "first @writer".to_string(),
                mentions: Vec::new(),
                item_id: None,
            },
            base,
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started, vec![first.id.clone()]);
        assert_eq!(state.opened_turns.len(), 1, "only the mentioned member is woken");
        assert_eq!(state.opened_turns[0].0, "writer");
        assert_eq!(state.opened_turns[0].1, format!("group:{}", group.id));
        assert_eq!(state.opened_turns[0].2, BotSessionKind::Group);
        assert!(state.prompts[0].contains("first @writer"));
    }
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[1].sender_kind, GroupSenderKind::Bot);
    assert_eq!(messages[1].sender_slug.as_deref(), Some("writer"));
    assert_eq!(messages[1].body, "reply from writer");
    let stored = dispatch.groups_store().get(&group.id).unwrap().unwrap();
    let writer = stored
        .members
        .iter()
        .find(|member| member.bot_slug == "writer")
        .unwrap();
    assert_eq!(
        writer.last_seen_message_id.as_deref(),
        Some(messages[1].id.as_str())
    );
    let ui = stored
        .members
        .iter()
        .find(|member| member.bot_slug == "ui")
        .unwrap();
    assert!(ui.last_seen_message_id.is_none());
    assert!(dispatch
        .groups_store()
        .incremental_feed(&group.id, "writer")
        .unwrap()
        .is_empty());
    assert_eq!(
        dispatch
            .groups_store()
            .incremental_feed(&group.id, "ui")
            .unwrap()
            .len(),
        2
    );

    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "second @writer".to_string(),
                mentions: Vec::new(),
                item_id: None,
            },
            base + 120_000,
        )
        .unwrap();
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(state.started.len(), 2);
    assert_eq!(state.opened_turns.len(), 1, "group session is reused");
    assert!(state.prompts[1].contains("second @writer"));
    assert!(
        !state.prompts[1].contains("first @writer"),
        "feed is incremental since the member cursor"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_bot_mentions_chain_and_hop_breaker_escalates_to_needs_you() {
    let config = DispatchConfig {
        group_max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    {
        let mut state = state.lock().unwrap();
        state
            .replies
            .insert("writer".to_string(), "@reviewer take it".to_string());
        state
            .replies
            .insert("reviewer".to_string(), "@writer back to you".to_string());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Chain crew".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".to_string(), "reviewer".to_string()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".to_string(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(state.started.len(), 2, "writer then reviewer, then hop breaker");
    assert_eq!(state.opened_turns.len(), 2);
    assert!(state
        .opened_turns
        .iter()
        .all(|(_, ref_id, kind)| ref_id == &format!("group:{}", group.id)
            && *kind == BotSessionKind::Group));
    drop(state);

    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(messages.len(), 4, "owner, two bot replies, escalation system note");
    assert_eq!(messages[1].sender_slug.as_deref(), Some("writer"));
    assert_eq!(messages[1].mentions, vec!["reviewer".to_string()]);
    assert_eq!(messages[2].sender_slug.as_deref(), Some("reviewer"));
    assert_eq!(messages[2].mentions, vec!["writer".to_string()]);
    assert_eq!(messages[3].sender_kind, GroupSenderKind::System);
    assert!(messages[3].body.contains("escalated to owner"));

    let items = crate::bots::items::BotItems::open(&_root).unwrap();
    let group_items = items.list_by_group(&group.id).unwrap();
    assert_eq!(group_items.len(), 1);
    let item = &group_items[0];
    assert_eq!(item.status, crate::bots::items::ItemStatus::NeedsYou);
    assert_eq!(item.group_id.as_deref(), Some(group.id.as_str()));
    assert_eq!(item.bot_slug, "reviewer");
    assert!(item.title.contains("Chain crew"));
    assert_eq!(messages[3].item_id.as_deref(), Some(item.id.as_str()));
    let ask = item.pending_ask.as_ref().expect("escalation ask");
    assert!(ask.question.contains("2 consecutive bot replies"));
    assert_eq!(ask.options.len(), 2);
    let stored = dispatch.groups_store().get(&group.id).unwrap().unwrap();
    assert!(stored.members.iter().all(|member| {
        member.last_seen_message_id.as_deref() == Some(messages[3].id.as_str())
    }));
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_failure_posts_a_system_note_and_advances_cursor() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".to_string());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Failing crew".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".to_string()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer help".to_string(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[1].sender_kind, GroupSenderKind::System);
    assert!(messages[1].body.contains("could not reply"));
    assert!(messages[1].body.contains(&owner.id));
    assert!(messages[1].body.contains("boom"));
    assert!(!messages[1].body.contains("session not created"));
    assert_eq!(messages[1].mentions, vec!["writer".to_string()]);
    assert_eq!(
        dispatch.queue_store().failed_group_targets(&owner.id).unwrap(),
        vec!["writer".to_string()]
    );
    let stored = dispatch.groups_store().get(&group.id).unwrap().unwrap();
    assert_eq!(
        stored.members[0].last_seen_message_id.as_deref(),
        Some(messages[1].id.as_str())
    );
    let record = dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .expect("retry record");
    assert!(record.session_created);
    assert!(record
        .session_id
        .as_deref()
        .is_some_and(|session| session.starts_with("sess-")));
    assert!(record.reason.contains("boom"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_failure_before_session_marks_session_not_created() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Paused before session".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let warm = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer warm the existing group session".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            900,
        )
        .unwrap();
    dispatch.drain().await;
    let existing_session = {
        let state = state.lock().unwrap();
        assert_eq!(state.opened_sessions.len(), 1);
        state.opened_sessions[0].1.clone()
    };
    let _ = warm;
    set_bot_enabled(&root, "writer", false);
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer paused before session".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(
            state.opened_turns.len(),
            1,
            "no second session was created for the paused bot"
        );
        assert_eq!(state.opened_sessions.len(), 1);
    }
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    let failure = messages
        .iter()
        .rev()
        .find(|message| message.sender_kind == GroupSenderKind::System)
        .expect("paused failure note");
    assert!(failure.body.contains(&owner.id));
    assert!(failure.body.contains("session not created"));
    assert_eq!(failure.mentions, vec!["writer".to_string()]);
    assert_eq!(
        dispatch.queue_store().failed_group_targets(&owner.id).unwrap(),
        vec!["writer".to_string()]
    );
    let record = dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .expect("pre-session retry record");
    assert!(!record.session_created);
    assert!(record.session_id.is_none());
    assert!(record.reason.contains("paused"));

    set_bot_enabled(&root, "writer", true);
    dispatch
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.opened_sessions.len(), 2);
        let retried = &state.opened_sessions[1];
        assert_eq!(retried.0, "writer");
        assert!(retried.3, "a pre-session failure retries with a fresh session");
        assert!(retried.2.is_none());
        assert_ne!(
            retried.1, existing_session,
            "the newest/older group session must not be presented as the original"
        );
    }
    assert!(dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_record_survives_restart_and_reopens_recorded_session() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".into());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Restart retry".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer restart recovery".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let (recorded_session, first_session) = {
        let state = state.lock().unwrap();
        assert_eq!(state.opened_sessions.len(), 1);
        let first_session = state.opened_sessions[0].1.clone();
        let record = dispatch
            .queue_store()
            .group_retry(&group.id, &owner.id, "writer")
            .unwrap()
            .expect("persisted retry record");
        let recorded = record.session_id.clone().expect("recorded session id");
        assert_eq!(recorded, first_session);
        (recorded, first_session)
    };
    assert_eq!(recorded_session, first_session);
    drop(dispatch);
    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    state.lock().unwrap().fail_bots.remove("writer");
    restarted
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .unwrap();
    restarted.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.opened_sessions.len(), 2);
        let retried = &state.opened_sessions[1];
        assert_eq!(retried.0, "writer");
        assert_eq!(retried.1, recorded_session);
        assert_eq!(retried.2.as_deref(), Some(recorded_session.as_str()));
        assert!(!retried.3);
    }
    assert!(restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_replays_only_the_original_message_and_requeues_failed_member() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".into());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Retry crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer @reviewer original task".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 2, "writer and reviewer both started initially");
        assert_eq!(
            state
                .opened_turns
                .iter()
                .filter(|(bot, _, _)| bot == "reviewer")
                .count(),
            1
        );
    }
    let later = dispatch
        .groups_store()
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "@writer later already-read message",
            &["writer".to_string()],
            None,
            chrono::Utc::now().timestamp_millis(),
        )
        .unwrap();
    dispatch
        .groups_store()
        .mark_seen(&group.id, "writer", &later.id)
        .unwrap();
    state.lock().unwrap().fail_bots.remove("writer");

    let retried = dispatch
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            chrono::Utc::now().timestamp_millis(),
        )
        .unwrap();
    assert_eq!(retried.id, owner.id);
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 3, "only the failed writer runs again");
        assert_eq!(
            state
                .opened_turns
                .iter()
                .filter(|(bot, _, _)| bot == "reviewer")
                .count(),
            1,
            "successful reviewer must not be called again"
        );
        assert_eq!(
            state
                .opened_turns
                .iter()
                .filter(|(bot, _, _)| bot == "writer")
                .count(),
            2
        );
        assert!(state.opened_turns.iter().all(|(_, ref_id, kind)| {
            ref_id == &format!("group:{}", group.id) && *kind == BotSessionKind::Group
        }));
        let retry_prompt = state.prompts.last().unwrap();
        assert!(retry_prompt.contains("@writer @reviewer original task"));
        assert!(!retry_prompt.contains("later already-read message"));
        assert!(!retry_prompt.contains("could not reply"));
    }
    assert_eq!(
        dispatch.queue_store().failed_group_targets(&owner.id).unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(
        messages
            .iter()
            .filter(|message| message.sender_kind == GroupSenderKind::Owner)
            .count(),
        2,
        "retry does not append another owner message"
    );
    let last = messages.last().unwrap();
    assert_eq!(last.sender_kind, GroupSenderKind::Bot);
    assert_eq!(last.sender_slug.as_deref(), Some("writer"));
    let stored = dispatch.groups_store().get(&group.id).unwrap().unwrap();
    let writer = stored
        .members
        .iter()
        .find(|member| member.bot_slug == "writer")
        .unwrap();
    assert_eq!(
        writer.last_seen_message_id.as_deref(),
        Some(last.id.as_str()),
        "the advanced cursor moves forward to the retry reply, never backwards"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_m1_m2_concurrent_only_failed_member_once_and_old_failure_rejected() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".into());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "M1 M2 retry".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let m1 = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer @reviewer M1 original failed delivery".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let (failure_note, _reviewer_reply) = {
        let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
        let failure_note = messages
            .iter()
            .find(|message| message.sender_kind == GroupSenderKind::System)
            .expect("M1 failure note")
            .clone();
        let reviewer_reply = messages
            .iter()
            .find(|message| {
                message.sender_kind == GroupSenderKind::Bot
                    && message.sender_slug.as_deref() == Some("reviewer")
            })
            .expect("M1 successful member reply")
            .clone();
        assert!(failure_note.body.contains(&m1.id));
        assert_eq!(failure_note.mentions, vec!["writer".to_string()]);
        (failure_note, reviewer_reply)
    };
    state.lock().unwrap().fail_bots.remove("writer");
    let m2_time = now_ms();
    let _m2 = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer M2 already consumed successfully".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            m2_time,
        )
        .unwrap();
    dispatch.drain().await;
    let writer_after_m2 = {
        let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
        let reply = messages
            .iter()
            .rev()
            .find(|message| {
                message.sender_kind == GroupSenderKind::Bot
                    && message.sender_slug.as_deref() == Some("writer")
            })
            .expect("M2 successful writer reply")
            .clone();
        let stored = dispatch.groups_store().get(&group.id).unwrap().unwrap();
        let writer = stored
            .members
            .iter()
            .find(|member| member.bot_slug == "writer")
            .unwrap();
        assert_eq!(writer.last_seen_message_id.as_deref(), Some(reply.id.as_str()));
        assert_ne!(reply.id, failure_note.id);
        reply.id
    };
    {
        let mut state = state.lock().unwrap();
        assert_eq!(state.started.len(), 3, "M1 writer+reviewer and M2 writer ran");
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), Arc::new(Notify::new()));
    }
    let gate = state
        .lock()
        .unwrap()
        .gates
        .get("writer")
        .unwrap()
        .clone();

    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let first = {
        let dispatch = Arc::clone(&dispatch);
        let group_id = group.id.clone();
        let owner_id = m1.id.clone();
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            dispatch.retry_group_message(
                &group_id,
                &owner_id,
                &expected_targets(&["writer"]),
                now_ms(),
            )
        })
    };
    let second = {
        let dispatch = Arc::clone(&dispatch);
        let group_id = group.id.clone();
        let owner_id = m1.id.clone();
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            dispatch.retry_group_message(
                &group_id,
                &owner_id,
                &expected_targets(&["writer"]),
                now_ms(),
            )
        })
    };
    let results = [first.await.unwrap(), second.await.unwrap()];
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert!(dispatch
        .queue_store()
        .failed_group_targets(&m1.id)
        .unwrap()
        .is_empty());
    wait_until(|| state.lock().unwrap().started.len() == 4).await;
    gate.notify_one();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 4, "M1 retry enqueued exactly once");
        assert_eq!(
            state
                .opened_turns
                .iter()
                .filter(|(bot, _, _)| bot == "reviewer")
                .count(),
            1,
            "successful reviewer has zero new calls"
        );
        assert_eq!(
            state
                .opened_turns
                .iter()
                .filter(|(bot, _, _)| bot == "writer")
                .count(),
            2,
            "writer retry reuses the existing slot session rather than opening a new one"
        );
        let retry_prompt = state.prompts.last().unwrap();
        assert!(retry_prompt.contains("M1 original failed delivery"));
        assert!(!retry_prompt.contains("M2 already consumed successfully"));
        assert!(!retry_prompt.contains("could not reply"));
    }
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(
        messages
            .iter()
            .filter(|message| message.sender_kind == GroupSenderKind::Owner)
            .count(),
        2,
        "retry does not append a new owner message"
    );
    let m2_position = messages
        .iter()
        .position(|message| message.id == writer_after_m2)
        .unwrap();
    let retry_reply = messages.last().unwrap();
    assert_eq!(retry_reply.sender_kind, GroupSenderKind::Bot);
    assert_eq!(retry_reply.sender_slug.as_deref(), Some("writer"));
    let retry_position = messages
        .iter()
        .position(|message| message.id == retry_reply.id)
        .unwrap();
    assert!(
        retry_position > m2_position,
        "cursor/reply moves forward past M2, never backwards"
    );
    let stored = dispatch.groups_store().get(&group.id).unwrap().unwrap();
    let writer = stored
        .members
        .iter()
        .find(|member| member.bot_slug == "writer")
        .unwrap();
    assert_eq!(
        writer.last_seen_message_id.as_deref(),
        Some(retry_reply.id.as_str())
    );
    let calls_before = state.lock().unwrap().started.len();
    assert!(
        dispatch
            .retry_group_message(
            &group.id,
            &failure_note.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
            .is_err(),
        "an old failure note cannot trigger another retry"
    );
    assert!(
        dispatch
            .retry_group_message(
            &group.id,
            &m1.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
            .is_err(),
        "an already-retried failed delivery cannot trigger another retry"
    );
    assert_eq!(
        state.lock().unwrap().started.len(),
        calls_before,
        "rejected old-failure retries enqueue no calls"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_rejects_other_group_or_removed_member_and_only_enqueues_once() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".into());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Retry guard".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let other = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Other".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer retry me".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let opened = state.lock().unwrap().opened_turns.len();
    assert!(dispatch
        .retry_group_message(
            &other.id,
            &owner.id,
            &expected_targets(&["writer"]),
            chrono::Utc::now().timestamp_millis(),
        )
        .is_err());
    {
        let mut state = state.lock().unwrap();
        assert_eq!(state.opened_turns.len(), opened);
        state.fail_bots.remove("writer");
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), Arc::new(Notify::new()));
    }
    let gate = state
        .lock()
        .unwrap()
        .gates
        .get("writer")
        .unwrap()
        .clone();
    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let a = {
        let dispatch = Arc::clone(&dispatch);
        let group_id = group.id.clone();
        let owner_id = owner.id.clone();
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            dispatch.retry_group_message(
                &group_id,
                &owner_id,
                &expected_targets(&["writer"]),
                chrono::Utc::now().timestamp_millis(),
            )
        })
    };
    let b = {
        let dispatch = Arc::clone(&dispatch);
        let group_id = group.id.clone();
        let owner_id = owner.id.clone();
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            dispatch.retry_group_message(
                &group_id,
                &owner_id,
                &expected_targets(&["writer"]),
                chrono::Utc::now().timestamp_millis(),
            )
        })
    };
    let results = [a.await.unwrap(), b.await.unwrap()];
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    wait_until(|| state.lock().unwrap().started.len() == 2).await;
    gate.notify_one();
    dispatch.drain().await;
    assert_eq!(state.lock().unwrap().started.len(), 2);
    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
        state.gates.remove("writer");
    }
    assert!(dispatch
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            chrono::Utc::now().timestamp_millis(),
        )
        .is_err());

    // Removing a failed target must reject before requeueing anything.
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Removed target".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    state.lock().unwrap().fail_bots.insert("writer".into());
    let failed_owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer fail".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    dispatch
        .groups_store()
        .update(
            &group.id,
            crate::bots::groups::UpdateGroupRequest {
                bot_slugs: Some(Vec::new()),
                ..crate::bots::groups::UpdateGroupRequest::default()
            },
            chrono::Utc::now().timestamp_millis(),
        )
        .unwrap();
    assert!(dispatch
        .retry_group_message(
            &group.id,
            &failed_owner.id,
            &expected_targets(&["writer"]),
            chrono::Utc::now().timestamp_millis(),
        )
        .is_err());
    assert_eq!(
        dispatch
            .queue_store()
            .failed_group_targets(&failed_owner.id)
            .unwrap(),
        vec!["writer".to_string()]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_rejects_old_v3_failed_row_without_record_and_reuses_no_session() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Legacy failed row".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let _warm = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer warm a latest group session".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            800,
        )
        .unwrap();
    dispatch.drain().await;
    let latest_session = state.lock().unwrap().opened_sessions[0].1.clone();
    let started_before = state.lock().unwrap().started.len();

    // Mimic a failed group row migrated from v3 (kind `group` / failed) with
    // no bot_group_retry row: exact session context is unknown.
    let legacy_owner = dispatch
        .groups_store()
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "@writer legacy failure without retry record",
            &["writer".to_string()],
            None,
            1_500,
        )
        .unwrap();
    {
        let db = rusqlite::Connection::open(root.join("bot_items.sqlite")).unwrap();
        db.execute(
            "INSERT INTO bot_dispatch_queue (id, mail_id, target_bot_slug, priority, status,
                kind, created_at, updated_at)
             VALUES ('legacy-group-failed', ?1, 'writer', 0, 'failed', 'group', 1500, 1500)",
            rusqlite::params![legacy_owner.id],
        )
        .unwrap();
    }
    assert!(dispatch
        .queue_store()
        .group_retry(&group.id, &legacy_owner.id, "writer")
        .unwrap()
        .is_none());

    let error = dispatch
        .retry_group_message(
            &group.id,
            &legacy_owner.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .unwrap_err()
        .to_string();
    assert!(error.contains("retry record"), "{error}");
    assert!(error.contains("refusing to reuse"), "{error}");
    assert_eq!(
        dispatch
            .queue_store()
            .failed_group_targets(&legacy_owner.id)
            .unwrap(),
        vec!["writer".to_string()]
    );
    dispatch.drain().await;
    assert_eq!(
        state.lock().unwrap().started.len(),
        started_before,
        "rejected legacy retry must not run any bot turn"
    );
    assert_eq!(
        state.lock().unwrap().opened_sessions.len(),
        1,
        "rejected legacy retry must not open or hijack a session"
    );
    assert_eq!(
        state.lock().unwrap().opened_sessions[0].1,
        latest_session
    );
    assert!(dispatch
        .queue_store()
        .group_retry(&group.id, &legacy_owner.id, "writer")
        .unwrap()
        .is_none());
    let home = dispatch.groups_store().home(&group.id).unwrap();
    assert_eq!(
        home.failed_deliveries,
        vec![BotGroupFailedDelivery {
            source_message_id: legacy_owner.id.clone(),
            target_bot_slugs: vec!["writer".to_string()],
        }]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_missing_record_after_requeue_prompts_explicitly_without_fabricating_one() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".into());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Lost retry record".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer first failure".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    assert!(dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_some());

    // Simulate a queue transition that happened while the exact record was
    // lost (for example an earlier write failure) before the scheduler reads it.
    let outcome = dispatch
        .queue_store()
        .requeue_failed_group(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .unwrap();
    assert_eq!(
        outcome,
        RequeueGroupOutcome::Requeued(vec!["writer".to_string()])
    );
    assert!(dispatch
        .queue_store()
        .clear_group_retry(&group.id, &owner.id, "writer")
        .unwrap());

    let started_before = state.lock().unwrap().started.len();
    let sessions_before = state.lock().unwrap().opened_sessions.len();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), started_before);
        assert_eq!(state.opened_sessions.len(), sessions_before);
    }
    assert!(dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_none());
    assert_eq!(
        dispatch.queue_store().failed_group_targets(&owner.id).unwrap(),
        vec!["writer".to_string()]
    );
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    let failure_note = messages
        .iter()
        .rev()
        .find(|message| message.sender_kind == GroupSenderKind::System)
        .expect("explicit missing record failure note");
    assert!(failure_note.body.contains("retry record"), "{}", failure_note.body);
    assert!(failure_note.body.contains("missing"), "{}", failure_note.body);
    assert!(
        failure_note.body.contains("refusing to reuse"),
        "{}",
        failure_note.body
    );
    assert!(!failure_note.body.contains("session not created"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_unavailable_recorded_session_prompts_and_preserves_reference() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".into());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Unavailable recorded session".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer original failed delivery".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let recorded = dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .expect("retry record")
        .session_id
        .expect("recorded session id");
    state.lock().unwrap().fail_bots.remove("writer");
    state
        .lock()
        .unwrap()
        .unavailable_sessions
        .insert(recorded.clone());

    dispatch
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 1, "unavailable session runs no turn");
        assert_eq!(
            state.opened_sessions.len(),
            1,
            "unavailable recorded session must not create a fresh replacement"
        );
    }
    let preserved = dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .expect("preserved retry record");
    assert!(preserved.session_created);
    assert_eq!(preserved.session_id.as_deref(), Some(recorded.as_str()));
    assert_eq!(
        dispatch.queue_store().failed_group_targets(&owner.id).unwrap(),
        vec!["writer".to_string()]
    );
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    let failure_note = messages
        .iter()
        .rev()
        .find(|message| message.sender_kind == GroupSenderKind::System)
        .expect("unavailable session note");
    assert!(failure_note.body.contains("recorded group session"));
    assert!(failure_note.body.contains("unavailable"));
    assert!(failure_note.body.contains("refusing to fall back"));
    assert!(!failure_note.body.contains("session not created"));

    state
        .lock()
        .unwrap()
        .unavailable_sessions
        .remove(&recorded);
    dispatch
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 2);
        assert_eq!(state.opened_sessions.len(), 2);
        let retry = &state.opened_sessions[1];
        assert_eq!(retry.1, recorded);
        assert_eq!(retry.2.as_deref(), Some(recorded.as_str()));
        assert!(!retry.3, "recorded session retries are never fresh");
    }
    assert!(dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_none());
    assert!(dispatch
        .queue_store()
        .failed_group_targets(&owner.id)
        .unwrap()
        .is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_multi_failure_survives_restart_refreshes_queue_and_retries_once() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    state.lock().unwrap().fail_bots.insert("writer".into());
    state.lock().unwrap().fail_bots.insert("reviewer".into());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Multi failure retry".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer @reviewer M1 both fail".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    assert_eq!(state.lock().unwrap().started.len(), 2);
    let mut first_targets = dispatch
        .groups_store()
        .home(&group.id)
        .unwrap()
        .failed_deliveries
        .into_iter()
        .find(|delivery| delivery.source_message_id == owner.id)
        .expect("home failed deliveries")
        .target_bot_slugs;
    first_targets.sort();
    assert_eq!(
        first_targets,
        vec!["reviewer".to_string(), "writer".to_string()]
    );

    // A later bot reply is append-only timeline content and must not hide the
    // still-failed members of the original message.
    let later = dispatch
        .groups_store()
        .append_message(
            &group.id,
            GroupSenderKind::Bot,
            Some("writer"),
            "later reply after the failures",
            &[],
            None,
            2_000,
        )
        .unwrap();
    let refreshed = dispatch.groups_store().home(&group.id).unwrap();
    assert!(refreshed.messages.iter().any(|message| message.id == later.id));
    let mut refreshed_targets = refreshed
        .failed_deliveries
        .iter()
        .find(|delivery| delivery.source_message_id == owner.id)
        .expect("refreshed failed deliveries")
        .target_bot_slugs
        .clone();
    refreshed_targets.sort();
    assert_eq!(
        refreshed_targets,
        vec!["reviewer".to_string(), "writer".to_string()]
    );

    // Restart on the same database: exact records and failed queue view survive.
    drop(dispatch);
    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    let after_restart = restarted.groups_store().home(&group.id).unwrap();
    let mut survived_targets = after_restart
        .failed_deliveries
        .iter()
        .find(|delivery| delivery.source_message_id == owner.id)
        .expect("restart failed deliveries")
        .target_bot_slugs
        .clone();
    survived_targets.sort();
    assert_eq!(
        survived_targets,
        vec!["reviewer".to_string(), "writer".to_string()]
    );
    assert!(
        restarted
            .queue_store()
            .group_retry(&group.id, &owner.id, "writer")
            .unwrap()
            .expect("writer record after restart")
            .session_created
    );
    assert!(restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "reviewer")
        .unwrap()
        .is_some());

    // Concurrent retry calls: exactly one transaction wins; both actual failed
    // targets are requeued, and the queued rows leave the persistent failed list.
    let writer_gate = Arc::new(Notify::new());
    let reviewer_gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.fail_bots.clear();
        state.block_bots.insert("writer".into());
        state.block_bots.insert("reviewer".into());
        state.gates.insert("writer".into(), Arc::clone(&writer_gate));
        state
            .gates
            .insert("reviewer".into(), Arc::clone(&reviewer_gate));
    }
    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let first = {
        let dispatch = Arc::clone(&restarted);
        let group_id = group.id.clone();
        let owner_id = owner.id.clone();
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            dispatch.retry_group_message(
                &group_id,
                &owner_id,
                &expected_targets(&["writer", "reviewer"]),
                now_ms(),
            )
        })
    };
    let second = {
        let dispatch = Arc::clone(&restarted);
        let group_id = group.id.clone();
        let owner_id = owner.id.clone();
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            dispatch.retry_group_message(
                &group_id,
                &owner_id,
                &expected_targets(&["writer", "reviewer"]),
                now_ms(),
            )
        })
    };
    let results = [first.await.unwrap(), second.await.unwrap()];
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    wait_until(|| state.lock().unwrap().started.len() == 4).await;
    let in_flight_home = restarted.groups_store().home(&group.id).unwrap();
    assert!(
        !in_flight_home
            .failed_deliveries
            .iter()
            .any(|delivery| delivery.source_message_id == owner.id),
        "queued/claimed retries are not failed deliveries"
    );
    writer_gate.notify_one();
    reviewer_gate.notify_one();
    restarted.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 4, "each failed member ran exactly once more");
        for bot in ["writer", "reviewer"] {
            assert_eq!(
                state
                    .opened_turns
                    .iter()
                    .filter(|(slug, _, _)| slug == bot)
                    .count(),
                2,
                "{bot} retried once"
            );
        }
    }
    assert!(restarted
        .queue_store()
        .failed_group_targets(&owner.id)
        .unwrap()
        .is_empty());
    assert!(restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_none());
    assert!(restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "reviewer")
        .unwrap()
        .is_none());
    let final_home = restarted.groups_store().home(&group.id).unwrap();
    assert!(!final_home
        .failed_deliveries
        .iter()
        .any(|delivery| delivery.source_message_id == owner.id));
    assert!(restarted
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_retry_expected_scope_mismatch_rejects_add_remove_swap_and_accepts_reordered_set() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut state = state.lock().unwrap();
        state.fail_bots.insert("writer".into());
        state.fail_bots.insert("reviewer".into());
        state.fail_bots.insert("ui".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Retry expected scope".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into(), "ui".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let m1 = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer @reviewer @ui M1 all three fail".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    assert_eq!(state.lock().unwrap().started.len(), 3);

    // Addition: panel saw only @writer, but @reviewer/@ui also failed later.
    let started_before = state.lock().unwrap().started.len();
    let sessions_before = state.lock().unwrap().opened_sessions.len();
    let error = dispatch
        .retry_group_message(
            &group.id,
            &m1.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("changed since this retry was requested"),
        "{error}"
    );
    assert!(error.contains("refresh and click Retry again"), "{error}");
    assert!(error.contains("@reviewer"), "{error}");
    assert!(error.contains("@ui"), "{error}");
    let mut m1_actual = dispatch
        .queue_store()
        .failed_group_targets(&m1.id)
        .unwrap();
    m1_actual.sort();
    assert_eq!(m1_actual, expected_targets(&["reviewer", "ui", "writer"]));
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    assert_eq!(state.lock().unwrap().started.len(), started_before);
    assert_eq!(
        state.lock().unwrap().opened_sessions.len(),
        sessions_before
    );

    // M2: only @writer and @reviewer fail while @ui succeeds.
    {
        let mut state = state.lock().unwrap();
        state.fail_bots.remove("ui");
    }
    let m2 = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer @reviewer @ui M2 two fail".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            2_000,
        )
        .unwrap();
    dispatch.drain().await;
    assert_eq!(state.lock().unwrap().started.len(), 6);
    let started_for_m2_checks = state.lock().unwrap().started.len();

    // Removal: panel expected three failed targets, but only two remain failed.
    let error = dispatch
        .retry_group_message(
            &group.id,
            &m2.id,
            &expected_targets(&["writer", "reviewer", "ui"]),
            now_ms(),
        )
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("changed since this retry was requested"),
        "{error}"
    );
    assert!(error.contains("refresh and click Retry again"), "{error}");

    // Equal-count swap: panel expected @writer/@ui, but actual failed set is
    // @writer/@reviewer.
    let error = dispatch
        .retry_group_message(
            &group.id,
            &m2.id,
            &expected_targets(&["writer", "ui"]),
            now_ms(),
        )
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("changed since this retry was requested"),
        "{error}"
    );
    let mut m2_actual = dispatch
        .queue_store()
        .failed_group_targets(&m2.id)
        .unwrap();
    m2_actual.sort();
    assert_eq!(m2_actual, expected_targets(&["reviewer", "writer"]));
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    assert_eq!(
        state.lock().unwrap().started.len(),
        started_for_m2_checks,
        "all mismatches must leave queue and sessions untouched"
    );
    assert_eq!(
        state.lock().unwrap().opened_sessions.len(),
        sessions_before + 3,
        "only M2 initial writer/reviewer/ui attempts opened sessions"
    );
    let failed_home = dispatch.groups_store().home(&group.id).unwrap();
    let m2_home_targets = failed_home
        .failed_deliveries
        .iter()
        .find(|delivery| delivery.source_message_id == m2.id)
        .expect("M2 failed deliveries still shown");
    assert_eq!(m2_home_targets.target_bot_slugs.len(), 2);

    // Different order, same set: accepted, requeues exactly both actual failed
    // targets once, and does not call successful @ui again.
    state.lock().unwrap().fail_bots.clear();
    let retried = dispatch
        .retry_group_message(
            &group.id,
            &m2.id,
            &expected_targets(&["reviewer", "writer"]),
            now_ms(),
        )
        .unwrap();
    assert_eq!(retried.id, m2.id);
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(
            state.started.len(),
            8,
            "only M2 writer and reviewer retried once more; @ui stayed zero"
        );
        assert_eq!(
            state
                .opened_turns
                .iter()
                .filter(|(slug, _, _)| slug == "writer")
                .count(),
            3
        );
        assert_eq!(
            state
                .opened_turns
                .iter()
                .filter(|(slug, _, _)| slug == "reviewer")
                .count(),
            3
        );
        assert_eq!(
            state
                .opened_turns
                .iter()
                .filter(|(slug, _, _)| slug == "ui")
                .count(),
            2
        );
    }
    assert!(dispatch
        .queue_store()
        .failed_group_targets(&m2.id)
        .unwrap()
        .is_empty());
    let final_home = dispatch.groups_store().home(&group.id).unwrap();
    assert!(!final_home
        .failed_deliveries
        .iter()
        .any(|delivery| delivery.source_message_id == m2.id));
    let m1_still_failed = final_home
        .failed_deliveries
        .iter()
        .find(|delivery| delivery.source_message_id == m1.id)
        .expect("M1 untouched by M2 retry");
    assert_eq!(m1_still_failed.target_bot_slugs.len(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_recovery_closes_terminal_mail_and_parks_uncertain_delivered_without_calls() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    drop(dispatch);
    let mail_store = crate::bots::mail::MailStore::open(&root).unwrap();
    let queue_store = DispatchStore::open(&root).unwrap();

    let replied = mail_store
        .create_from_bot(
            "arch",
            request("writer", "Replied before crash", None, None),
            1_000,
        )
        .unwrap();
    let replied_queue = queue_store
        .enqueue_job(DispatchKind::Mail, &replied.id, "writer", 0, 1_000)
        .unwrap();
    assert!(queue_store.claim(&replied_queue.id, 1_100).unwrap());
    mail_store
        .mark_status(&replied.id, MailStatus::Replied, 1_200)
        .unwrap();

    let nacked = mail_store
        .create_from_bot(
            "arch",
            request("writer", "Nacked before crash", None, None),
            1_300,
        )
        .unwrap();
    let nacked_queue = queue_store
        .enqueue_job(DispatchKind::Mail, &nacked.id, "writer", 0, 1_300)
        .unwrap();
    assert!(queue_store.claim(&nacked_queue.id, 1_400).unwrap());
    mail_store
        .mark_status(&nacked.id, MailStatus::Nacked, 1_500)
        .unwrap();

    let delivered_claimed = mail_store
        .create_from_bot(
            "arch",
            request("writer", "Delivered claimed before crash", None, None),
            1_600,
        )
        .unwrap();
    let delivered_claimed_queue = queue_store
        .enqueue_job(
            DispatchKind::Mail,
            &delivered_claimed.id,
            "writer",
            0,
            1_600,
        )
        .unwrap();
    assert!(queue_store.claim(&delivered_claimed_queue.id, 1_700).unwrap());
    mail_store
        .mark_delivered(&delivered_claimed.id, "sess-lost-claimed", 1_800)
        .unwrap();

    let delivered_queued = mail_store
        .create_from_bot(
            "arch",
            request("writer", "Delivered queued before crash", None, None),
            1_900,
        )
        .unwrap();
    let delivered_queued_queue = queue_store
        .enqueue_job(
            DispatchKind::Mail,
            &delivered_queued.id,
            "writer",
            0,
            1_900,
        )
        .unwrap();
    mail_store
        .mark_delivered(&delivered_queued.id, "sess-lost-queued", 2_000)
        .unwrap();
    let missing_queue = queue_store
        .enqueue_job(DispatchKind::Mail, "missing-mail-id", "writer", 0, 2_100)
        .unwrap();
    drop(queue_store);
    drop(mail_store);

    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    {
        let state = state.lock().unwrap();
        assert!(state.started.is_empty());
        assert!(state.opened_turns.is_empty());
    }
    assert_eq!(
        restarted
            .queue_store()
            .get(&replied_queue.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Done
    );
    assert_eq!(
        restarted
            .queue_store()
            .get(&nacked_queue.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Done
    );
    assert_eq!(
        restarted
            .queue_store()
            .get(&delivered_claimed_queue.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Failed
    );
    assert_eq!(
        restarted
            .queue_store()
            .get(&delivered_queued_queue.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Failed
    );
    assert_eq!(
        restarted
            .queue_store()
            .get(&missing_queue.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Failed
    );
    assert_eq!(
        restarted.mail_store().get(&replied.id).unwrap().unwrap().status,
        MailStatus::Replied
    );
    assert_eq!(
        restarted.mail_store().get(&nacked.id).unwrap().unwrap().status,
        MailStatus::Nacked
    );
    let parked = restarted
        .mail_store()
        .get(&delivered_claimed.id)
        .unwrap()
        .unwrap();
    assert_eq!(parked.status, MailStatus::Delivered);
    assert_eq!(parked.session_id.as_deref(), Some("sess-lost-claimed"));
    assert_eq!(
        restarted
            .mail_store()
            .get(&delivered_queued.id)
            .unwrap()
            .unwrap()
            .status,
        MailStatus::Delivered
    );
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 0);

    restarted.resume_pending().await;
    {
        let state = state.lock().unwrap();
        assert!(state.started.is_empty());
        assert!(state.opened_turns.is_empty());
    }
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 0);

    // Defense in depth: even a terminal/uncertain row that appears after
    // startup is skipped by the scheduler instead of being delivered.
    let late_replied = restarted
        .mail_store()
        .create_from_bot(
            "arch",
            request("writer", "Terminal after startup", None, None),
            2_200,
        )
        .unwrap();
    let late_queue = restarted
        .queue_store()
        .enqueue_job(DispatchKind::Mail, &late_replied.id, "writer", 0, 2_200)
        .unwrap();
    restarted
        .mail_store()
        .mark_status(&late_replied.id, MailStatus::Replied, 2_300)
        .unwrap();
    restarted.resume_pending().await;
    assert_eq!(
        restarted
            .queue_store()
            .get(&late_queue.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Done
    );
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 0);
    {
        let state = state.lock().unwrap();
        assert!(state.started.is_empty());
        assert!(state.opened_turns.is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_recovery_resumes_safe_jobs_once_and_keeps_exact_retry_session() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    drop(dispatch);
    let mail_store = crate::bots::mail::MailStore::open(&root).unwrap();
    let queue_store = DispatchStore::open(&root).unwrap();

    let queued_mail = mail_store
        .create_from_bot(
            "arch",
            request("writer", "Queued safe mail", None, None),
            1_000,
        )
        .unwrap();
    let queued_queue = queue_store
        .enqueue_job(DispatchKind::Mail, &queued_mail.id, "writer", 0, 1_000)
        .unwrap();

    let claimed_mail = mail_store
        .create_from_bot(
            "arch",
            request("writer", "Claimed safe mail", None, None),
            1_050,
        )
        .unwrap();
    let claimed_queue = queue_store
        .enqueue_job(DispatchKind::Mail, &claimed_mail.id, "writer", 0, 1_050)
        .unwrap();
    assert!(queue_store.claim(&claimed_queue.id, 1_100).unwrap());

    let groups_store = Groups::open(&root).unwrap();
    let ordinary_group = groups_store
        .create(
            CreateGroupRequest {
                name: "Recovery ordinary queued group".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            510,
        )
        .unwrap();
    let ordinary_owner = groups_store
        .append_message(
            &ordinary_group.id,
            GroupSenderKind::Owner,
            None,
            "@writer ordinary queued group task",
            &["writer".to_string()],
            None,
            1_210,
        )
        .unwrap();
    let ordinary_queue = queue_store
        .enqueue_job(
            DispatchKind::Group,
            &ordinary_owner.id,
            "writer",
            0,
            1_210,
        )
        .unwrap();
    let group = groups_store
        .create(
            CreateGroupRequest {
                name: "Recovery exact retry".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = groups_store
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "@writer original recovery retry",
            &["writer".to_string()],
            None,
            1_200,
        )
        .unwrap();
    let retry_queue = queue_store
        .enqueue_job(DispatchKind::Group, &owner.id, "writer", 0, 1_200)
        .unwrap();
    queue_store.mark_failed(&retry_queue.id, 1_300).unwrap();
    queue_store
        .upsert_group_retry(
            &group.id,
            &owner.id,
            "writer",
            Some("sess-recorded"),
            "boom",
            1_400,
        )
        .unwrap();
    assert_eq!(
        queue_store
            .requeue_failed_group(
                &group.id,
                &owner.id,
                &expected_targets(&["writer"]),
                1_500,
            )
            .unwrap(),
        RequeueGroupOutcome::Requeued(vec!["writer".to_string()])
    );
    drop(groups_store);
    drop(queue_store);
    drop(mail_store);

    // If fallback occurred, FakeDriver would pick this newest group session.
    let writer_cwd = Bots::new(&root)
        .session_package("writer")
        .unwrap()
        .bot_dir
        .to_string_lossy()
        .into_owned();
    state.lock().unwrap().persisted_sessions.insert(
        fake_session_key(
            "writer",
            &format!("group:{}", group.id),
            BotSessionKind::Group,
            &writer_cwd,
            None,
        ),
        "sess-latest".to_string(),
    );

    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    {
        let state = state.lock().unwrap();
        assert!(state.started.is_empty(), "new() must not start delivery yet");
        assert!(state.opened_sessions.is_empty());
    }
    assert_eq!(
        restarted
            .queue_store()
            .get(&queued_queue.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Queued
    );
    assert_eq!(
        restarted
            .queue_store()
            .get(&claimed_queue.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Queued,
        "safe claimed mail resets to queued"
    );
    let group_queued = restarted
        .queue_store()
        .get(&retry_queue.id)
        .unwrap()
        .unwrap();
    assert_eq!(group_queued.status, DispatchStatus::Queued);
    assert_eq!(group_queued.kind, DispatchKind::GroupRetry);
    let ordinary_queued = restarted
        .queue_store()
        .get(&ordinary_queue.id)
        .unwrap()
        .unwrap();
    assert_eq!(ordinary_queued.status, DispatchStatus::Queued);
    assert_eq!(ordinary_queued.kind, DispatchKind::Group);
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 4);

    // Simulates host install completion: no new message is submitted, only the
    // resume kick after install.
    restarted.resume_pending().await;
    wait_until(|| {
        let started = state.lock().unwrap().started.len();
        started == 4 && restarted.queue_store().pending_count().unwrap() == 0
    })
    .await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 4);
        assert_eq!(
            state
                .started
                .iter()
                .filter(|id| id.as_str() == queued_mail.id.as_str())
                .count(),
            1,
            "queued mail ran once"
        );
        assert_eq!(
            state
                .started
                .iter()
                .filter(|id| id.as_str() == claimed_mail.id.as_str())
                .count(),
            1,
            "claimed safe mail ran once"
        );
        assert_eq!(
            state
                .started
                .iter()
                .filter(|id| id.as_str() == owner.id.as_str())
                .count(),
            1,
            "group retry ran once"
        );
        assert_eq!(
            state
                .started
                .iter()
                .filter(|id| id.as_str() == ordinary_owner.id.as_str())
                .count(),
            1,
            "ordinary queued group ran once"
        );
        let exact_retry = state.opened_sessions.iter().any(
            |(slug, session_id, requested_ref, fresh)| {
                slug == "writer"
                    && session_id == "sess-recorded"
                    && requested_ref.as_deref() == Some("sess-recorded")
                    && !*fresh
            },
        );
        assert!(exact_retry, "retry reopened the recorded session exactly");
        assert!(
            !state
                .opened_sessions
                .iter()
                .any(|(_, session_id, _, _)| session_id == "sess-latest"),
            "retry must not fall back to the newest session"
        );
        assert_eq!(
            state
                .opened_sessions
                .iter()
                .filter(|(_, _, requested, _)| requested.as_deref() == Some("sess-recorded"))
                .count(),
            1
        );
    }
    for id in [
        queued_queue.id.as_str(),
        claimed_queue.id.as_str(),
        ordinary_queue.id.as_str(),
        retry_queue.id.as_str(),
    ] {
        assert_eq!(
            restarted
                .queue_store()
                .get(id)
                .unwrap()
                .unwrap()
                .status,
            DispatchStatus::Done
        );
    }
    assert_eq!(
        restarted
            .mail_store()
            .get(&queued_mail.id)
            .unwrap()
            .unwrap()
            .status,
        MailStatus::Delivered
    );
    assert_eq!(
        restarted
            .mail_store()
            .get(&claimed_mail.id)
            .unwrap()
            .unwrap()
            .status,
        MailStatus::Delivered
    );
    assert!(restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_none());
    let messages = restarted.groups_store().messages(&group.id, None).unwrap();
    assert!(messages.iter().any(|message| {
        message.sender_kind == GroupSenderKind::Bot
            && message.sender_slug.as_deref() == Some("writer")
    }));
    let ordinary_messages = restarted
        .groups_store()
        .messages(&ordinary_group.id, None)
        .unwrap();
    assert!(ordinary_messages.iter().any(|message| {
        message.sender_kind == GroupSenderKind::Bot
            && message.sender_slug.as_deref() == Some("writer")
    }));
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_recovery_parks_group_after_persisted_reply_without_replay_or_fake_record() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Crash after group reply".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let admin = rusqlite::Connection::open(root.join("bot_items.sqlite")).unwrap();
    admin
        .execute_batch(
            "CREATE TRIGGER crash_before_group_done
             BEFORE UPDATE OF status ON bot_dispatch_queue
             WHEN OLD.kind = 'group' AND NEW.status = 'done'
             BEGIN SELECT RAISE(ABORT, 'simulated crash before group finalize'); END;",
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer reply persisted before queue finalize".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    wait_until(|| {
        let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
        let slot_idle = dispatch
            .state
            .lock()
            .unwrap()
            .slots
            .iter()
            .all(|slot| slot.current_mail.is_none() && slot.status == SlotStatus::Idle);
        state.lock().unwrap().started.len() == 1 && messages.len() >= 2 && slot_idle
    })
    .await;
    // Give the task the turn that attempts the (trigger-aborted) mark_done.
    tokio::time::sleep(Duration::from_millis(50)).await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 1, "driver executed once before breakpoint");
        assert_eq!(state.opened_turns.len(), 1);
    }
    let before_restart = admin
        .query_row(
            "SELECT status FROM bot_dispatch_queue WHERE mail_id = ?1 AND kind = 'group'",
            rusqlite::params![owner.id],
            |row| row.get::<_, String>(0),
        )
        .unwrap();
    assert_eq!(before_restart, "claimed");
    let before_messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(before_messages.len(), 2, "owner + persisted bot reply");
    assert!(before_messages.iter().any(|message| {
        message.sender_kind == GroupSenderKind::Bot
            && message.sender_slug.as_deref() == Some("writer")
    }));
    admin
        .execute_batch("DROP TRIGGER crash_before_group_done;")
        .unwrap();
    drop(admin);
    drop(dispatch);

    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    assert_eq!(state.lock().unwrap().started.len(), 1);
    assert_eq!(
        restarted
            .queue_store()
            .pending_count()
            .unwrap(),
        0,
        "claimed group job was parked failed, not left pending"
    );
    let parked = restarted
        .groups_store()
        .home(&group.id)
        .unwrap();
    assert_eq!(parked.failed_deliveries.len(), 1);
    assert_eq!(parked.failed_deliveries[0].source_message_id, owner.id);
    assert_eq!(
        parked.failed_deliveries[0].target_bot_slugs,
        vec!["writer".to_string()]
    );
    assert!(restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_none());
    let admin = rusqlite::Connection::open(root.join("bot_items.sqlite")).unwrap();
    let status_after_restart = admin
        .query_row(
            "SELECT status FROM bot_dispatch_queue WHERE mail_id = ?1 AND kind = 'group'",
            rusqlite::params![owner.id],
            |row| row.get::<_, String>(0),
        )
        .unwrap();
    assert_eq!(status_after_restart, "failed");
    drop(admin);

    restarted.resume_pending().await;
    tokio::task::yield_now().await;
    assert_eq!(
        state.lock().unwrap().started.len(),
        1,
        "uncertain group execution parked, never replayed"
    );
    let after_messages = restarted.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(after_messages.len(), 2, "no duplicate bot reply");
    let error = restarted
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            now_ms(),
        )
        .unwrap_err()
        .to_string();
    assert!(error.contains("retry record"), "{error}");
    assert!(error.contains("refusing to reuse"), "{error}");
    assert_eq!(state.lock().unwrap().started.len(), 1);
    let admin = rusqlite::Connection::open(root.join("bot_items.sqlite")).unwrap();
    let still_failed = admin
        .query_row(
            "SELECT status FROM bot_dispatch_queue WHERE mail_id = ?1 AND kind = 'group'",
            rusqlite::params![owner.id],
            |row| row.get::<_, String>(0),
        )
        .unwrap();
    assert_eq!(still_failed, "failed");
    assert!(restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_recovery_parks_claimed_retry_and_preserves_exact_record() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    drop(dispatch);
    let groups_store = Groups::open(&root).unwrap();
    let queue_store = DispatchStore::open(&root).unwrap();
    let group = groups_store
        .create(
            CreateGroupRequest {
                name: "Claimed retry unknown".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner = groups_store
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "@writer retry crashed while claimed",
            &["writer".to_string()],
            None,
            1_000,
        )
        .unwrap();
    let queued = queue_store
        .enqueue_job(DispatchKind::Group, &owner.id, "writer", 0, 1_000)
        .unwrap();
    queue_store.mark_failed(&queued.id, 1_100).unwrap();
    queue_store
        .upsert_group_retry(
            &group.id,
            &owner.id,
            "writer",
            Some("sess-recorded-exact"),
            "boom",
            1_200,
        )
        .unwrap();
    assert_eq!(
        queue_store
            .requeue_failed_group(
                &group.id,
                &owner.id,
                &expected_targets(&["writer"]),
                1_300,
            )
            .unwrap(),
        RequeueGroupOutcome::Requeued(vec!["writer".to_string()])
    );
    assert!(queue_store.claim(&queued.id, 1_400).unwrap());
    drop(queue_store);
    drop(groups_store);

    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    assert_eq!(
        restarted
            .queue_store()
            .get(&queued.id)
            .unwrap()
            .unwrap()
            .status,
        DispatchStatus::Failed,
        "claimed retry is execution-uncertain and parked, not auto-requeued"
    );
    let preserved = restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .expect("original retry record remains");
    assert!(preserved.session_created);
    assert_eq!(
        preserved.session_id.as_deref(),
        Some("sess-recorded-exact")
    );
    assert_eq!(preserved.reason, "boom");
    let home = restarted.groups_store().home(&group.id).unwrap();
    assert_eq!(home.failed_deliveries.len(), 1);
    assert_eq!(
        home.failed_deliveries[0].target_bot_slugs,
        vec!["writer".to_string()]
    );
    restarted.resume_pending().await;
    tokio::task::yield_now().await;
    assert!(
        state.lock().unwrap().started.is_empty(),
        "parked retry must not auto-run"
    );
    assert!(state.lock().unwrap().opened_turns.is_empty());
    let preserved_after = restarted
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .expect("record still exact after resume");
    assert_eq!(
        preserved_after.session_id.as_deref(),
        Some("sess-recorded-exact")
    );
    assert!(preserved_after.session_created);
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mail_mark_delivered_error_and_zero_rows_block_delivery_and_release_slot() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let admin = rusqlite::Connection::open(root.join("bot_items.sqlite")).unwrap();
    admin
        .execute_batch(
            "CREATE TRIGGER force_mark_delivered_error
             BEFORE UPDATE OF status ON bot_mail
             WHEN NEW.status = 'delivered'
             BEGIN SELECT RAISE(ABORT, 'forced mark_delivered failure'); END;",
        )
        .unwrap();
    let failed_mark = dispatch
        .submit_mail(
            "arch",
            request("writer", "Forced mark delivered error", None, None),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert!(
            state.started.is_empty(),
            "driver must not run when mark_delivered errors"
        );
        assert_eq!(
            state.opened_turns.len(),
            1,
            "only session preparation opened; driver deliver was never called"
        );
        assert_eq!(state.opened_sessions.len(), 1);
        assert_eq!(
            state.released,
            vec![format!("writer:{}", state.opened_sessions[0].1)],
            "opened session must be released"
        );
    }
    let mail_after_error = dispatch
        .mail_store()
        .get(&failed_mark.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(mail_after_error.status, MailStatus::Queued);
    assert!(mail_after_error.session_id.is_none());
    let queue_status: String = admin
        .query_row(
            "SELECT status FROM bot_dispatch_queue WHERE mail_id = ?1 AND kind = 'mail'",
            rusqlite::params![failed_mark.mail.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(queue_status, "failed");
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    assert!(
        dispatch.state.lock().unwrap().slots.is_empty(),
        "slot must be released and never spin"
    );

    admin
        .execute_batch("DROP TRIGGER force_mark_delivered_error;")
        .unwrap();
    admin
        .execute_batch(
            "CREATE TRIGGER skip_mark_delivered
             BEFORE UPDATE OF status ON bot_mail
             WHEN NEW.status = 'delivered'
             BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
    let zero_row = dispatch
        .submit_mail(
            "arch",
            request("writer", "Zero-row conditional mark delivered", None, None),
            2_000,
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert!(
            state.started.is_empty(),
            "driver must not run when mark_delivered changes zero rows"
        );
        assert_eq!(
            state.opened_turns.len(),
            2,
            "only session preparation opened on zero-row mark; no delivery"
        );
        assert_eq!(state.opened_sessions.len(), 2);
        assert_eq!(
            state.released,
            vec![
                format!("writer:{}", state.opened_sessions[0].1),
                format!("writer:{}", state.opened_sessions[1].1),
            ],
            "each opened session released even on zero-row mark"
        );
    }
    let mail_after_zero = dispatch
        .mail_store()
        .get(&zero_row.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(mail_after_zero.status, MailStatus::Queued);
    assert!(mail_after_zero.session_id.is_none());
    let queue_status: String = admin
        .query_row(
            "SELECT status FROM bot_dispatch_queue WHERE mail_id = ?1 AND kind = 'mail'",
            rusqlite::params![zero_row.mail.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(queue_status, "failed");
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    assert!(
        dispatch.state.lock().unwrap().slots.is_empty(),
        "slot released after zero-row transition, no scheduler spin"
    );
    admin
        .execute_batch("DROP TRIGGER skip_mark_delivered;")
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_worktree_moved_unpruned_replaced_by_plain_dir_is_rejected_zero_delivery() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_path_buf();
    if !init_project_repo(&project_root) {
        return;
    }
    let Some(worktree_path) = create_project_worktree(&project_root, "wt-moved-plain") else {
        return;
    };
    let displaced_parent = tempfile::tempdir().unwrap();
    let displaced = displaced_parent.path().join("moved-worktree");
    std::fs::rename(&worktree_path, &displaced).unwrap();
    std::fs::create_dir_all(&worktree_path).unwrap();
    let listed = std::process::Command::new("git")
        .args(["worktree", "list", "--porcelain"])
        .current_dir(&project_root)
        .output()
        .unwrap();
    let listing = String::from_utf8_lossy(&listed.stdout).replace('\\', "/");
    let worktree_text = worktree_path.replace('\\', "/");
    let worktree_text = worktree_text.trim_end_matches('/');
    assert!(
        listing.contains("prunable") && listing.contains(worktree_text),
        "precondition: stale entry remains listed as prunable; listing={listing}"
    );
    let manager_entries =
        crate::worktree::WorktreeManager::list(&canonical_plain(&project_root)).unwrap();
    assert!(
        manager_entries
            .iter()
            .all(|entry| { entry.path.replace('\\', "/").trim_end_matches('/') != worktree_text }),
        "WorktreeManager::list must not surface prunable stale entries: {manager_entries:?}"
    );
    let registry = registry_with_projects(&[("project-a", &project_root, false)]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    let mut request = request("writer", "Stale worktree path now plain dir", None, None);
    request.worktree_path = Some(worktree_path);
    let submitted = dispatch.submit_mail("arch", request, 1_000).unwrap();
    dispatch.drain().await;
    let stored = dispatch
        .mail_store()
        .get(&submitted.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        stored.status,
        MailStatus::Nacked,
        "stale prunable path must be rejected"
    );
    let thread = dispatch
        .mail_store()
        .thread_messages(&stored.thread_id)
        .unwrap();
    let nack = thread
        .iter()
        .find(|mail| mail.msg_type == MailMessageType::Nack)
        .expect("visible nack for stale plain directory");
    assert!(
        nack.body.contains("refusing to fall back")
            && (nack.body.contains("linked worktree")
                || nack.body.contains("not a registered worktree")),
        "{}",
        nack.body
    );
    {
        let state = state.lock().unwrap();
        assert!(state.started.is_empty(), "stale plain dir must deliver zero turns");
        assert!(state.opened_sessions.is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_worktree_moved_unpruned_replaced_by_other_repo_is_rejected_zero_delivery() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_path_buf();
    if !init_project_repo(&project_root) {
        return;
    }
    let Some(worktree_path) = create_project_worktree(&project_root, "wt-moved-repo") else {
        return;
    };
    let displaced_parent = tempfile::tempdir().unwrap();
    let displaced = displaced_parent.path().join("moved-worktree");
    std::fs::rename(&worktree_path, &displaced).unwrap();
    if !init_project_repo(Path::new(&worktree_path)) {
        return;
    }
    let listed = std::process::Command::new("git")
        .args(["worktree", "list", "--porcelain"])
        .current_dir(&project_root)
        .output()
        .unwrap();
    let listing = String::from_utf8_lossy(&listed.stdout).replace('\\', "/");
    let worktree_text = worktree_path.replace('\\', "/");
    let worktree_text = worktree_text.trim_end_matches('/');
    assert!(
        listing.contains(worktree_text),
        "precondition: stale entry remains listed for moved worktree; listing={listing}"
    );
    let replacement_repo = std::process::Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(&worktree_path)
        .output()
        .unwrap();
    assert!(replacement_repo.status.success(), "old path is another git repo");
    let registry = registry_with_projects(&[("project-a", &project_root, false)]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    let mut request = request("writer", "Stale worktree path now another repo", None, None);
    request.worktree_path = Some(worktree_path);
    let submitted = dispatch
        .submit_mail("arch", request, 1_000)
        .unwrap();
    dispatch.drain().await;
    let stored = dispatch
        .mail_store()
        .get(&submitted.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(stored.status, MailStatus::Nacked, "stale prunable path must be rejected");
    let thread = dispatch
        .mail_store()
        .thread_messages(&stored.thread_id)
        .unwrap();
    let nack = thread
        .iter()
        .find(|mail| mail.msg_type == MailMessageType::Nack)
        .expect("visible nack for stale replaced repo");
    assert!(
        nack.body.contains("refusing to fall back")
            && (nack.body.contains("linked worktree")
                || nack.body.contains("not a registered worktree")),
        "{}",
        nack.body
    );
    {
        let state = state.lock().unwrap();
        assert!(state.started.is_empty(), "stale replaced repo must deliver zero turns");
        assert!(state.opened_sessions.is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_worktree_replaced_by_other_repo_linked_worktree_is_rejected_zero_delivery() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_path_buf();
    if !init_project_repo(&project_root) {
        return;
    }
    let Some(worktree_path) = create_project_worktree(&project_root, "wt-foreign-linked") else {
        return;
    };
    let displaced_parent = tempfile::tempdir().unwrap();
    let displaced = displaced_parent.path().join("moved-worktree");
    std::fs::rename(&worktree_path, &displaced).unwrap();
    let other_repo = tempfile::tempdir().unwrap();
    if !init_project_repo(other_repo.path()) {
        return;
    }
    let added = std::process::Command::new("git")
        .args(["worktree", "add", "-q", "-b", "feat/foreign"])
        .arg(&worktree_path)
        .current_dir(other_repo.path())
        .output()
        .unwrap();
    if !added.status.success() {
        return;
    }
    let probe = std::process::Command::new("git")
        .args(["rev-parse", "--show-toplevel", "--git-common-dir"])
        .current_dir(&worktree_path)
        .output()
        .unwrap();
    assert!(
        probe.status.success(),
        "precondition: old path is a live linked worktree of another repo"
    );
    let probe_text = String::from_utf8_lossy(&probe.stdout);
    let probe_lines: Vec<&str> = probe_text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    assert_eq!(probe_lines.len(), 2, "probe output: {probe_text}");
    assert_eq!(
        canonical_plain(Path::new(probe_lines[0])),
        canonical_plain(Path::new(&worktree_path)),
        "old path is now the foreign worktree top-level"
    );
    let foreign_common_dir = canonical_plain(Path::new(probe_lines[1]));
    assert_ne!(
        foreign_common_dir,
        canonical_plain(&project_root.join(".git")),
        "foreign worktree common dir differs from registered project git dir"
    );
    let registry = registry_with_projects(&[("project-a", &project_root, false)]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    let mut request = request(
        "writer",
        "Stale worktree path now foreign linked worktree",
        None,
        None,
    );
    request.worktree_path = Some(worktree_path);
    let submitted = dispatch.submit_mail("arch", request, 1_000).unwrap();
    dispatch.drain().await;
    let stored = dispatch
        .mail_store()
        .get(&submitted.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        stored.status,
        MailStatus::Nacked,
        "foreign repo linked worktree must not match registered project"
    );
    let thread = dispatch
        .mail_store()
        .thread_messages(&stored.thread_id)
        .unwrap();
    let nack = thread
        .iter()
        .find(|mail| mail.msg_type == MailMessageType::Nack)
        .expect("visible nack for foreign linked worktree");
    assert!(
        nack.body.contains("refusing to fall back")
            && nack.body.contains("not a registered worktree"),
        "{}",
        nack.body
    );
    {
        let state = state.lock().unwrap();
        assert!(state.started.is_empty(), "foreign linked worktree must deliver zero turns");
        assert!(state.opened_sessions.is_empty());
    }
}

async fn submit_explicit_worktree_expect_nack_zero_delivery(
    dispatch: &Arc<BotDispatch>,
    state: &Arc<Mutex<FakeState>>,
    worktree_path: String,
    subject: &str,
    expected_detail: &str,
) {
    let mut request = request("writer", subject, None, None);
    request.worktree_path = Some(worktree_path);
    let submitted = dispatch.submit_mail("arch", request, 1_000).unwrap();
    dispatch.drain().await;
    let stored = dispatch
        .mail_store()
        .get(&submitted.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(stored.status, MailStatus::Nacked, "{subject}");
    let thread = dispatch
        .mail_store()
        .thread_messages(&stored.thread_id)
        .unwrap();
    let nack = thread
        .iter()
        .find(|mail| mail.msg_type == MailMessageType::Nack)
        .unwrap_or_else(|| panic!("visible nack for {subject}"));
    assert!(
        nack.body.contains("refusing to fall back"),
        "{subject}: {}",
        nack.body
    );
    assert!(
        nack.body.contains(expected_detail),
        "{subject}: {}",
        nack.body
    );
    {
        let state = state.lock().unwrap();
        assert!(state.started.is_empty(), "{subject}: zero turns");
        assert!(state.opened_turns.is_empty(), "{subject}: zero turns");
        assert!(
            state.opened_sessions.is_empty(),
            "{subject}: zero sessions opened"
        );
    }
    assert!(
        dispatch.queue_store().queued().unwrap().is_empty(),
        "{subject}: queue must not retain queued job"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_worktree_moved_unrepaired_new_path_is_rejected_zero_delivery() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_path_buf();
    if !init_project_repo(&project_root) {
        return;
    }
    let Some(worktree_path) = create_project_worktree(&project_root, "wt-unrepaired") else {
        return;
    };
    let repair_parent = tempfile::tempdir().unwrap();
    let moved_path = repair_parent.path().join("moved-unrepaired");
    std::fs::rename(&worktree_path, &moved_path).unwrap();
    assert!(
        !Path::new(&worktree_path).exists(),
        "precondition: old worktree path is absent without prune/repair"
    );
    let probe = git_probe_lines(&moved_path);
    assert_eq!(probe.len(), 3, "probe lines: {probe:?}");
    assert_eq!(
        canonical_plain(Path::new(&probe[0])),
        canonical_plain(&moved_path),
        "moved directory still reports itself as Git top-level"
    );
    assert_eq!(
        canonical_plain(Path::new(&probe[2])),
        canonical_plain(&project_root.join(".git")),
        "moved un-repaired directory still points at the registered repo common dir"
    );
    let registry = registry_with_projects(&[("project-a", &project_root, false)]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    submit_explicit_worktree_expect_nack_zero_delivery(
        &dispatch,
        &state,
        canonical_plain(&moved_path),
        "Moved unrepaired worktree new path",
        "not a registered worktree",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_worktree_copied_directory_with_original_metadata_is_rejected_zero_delivery() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_path_buf();
    if !init_project_repo(&project_root) {
        return;
    }
    let Some(original_worktree) = create_project_worktree(&project_root, "wt-copy-source") else {
        return;
    };
    let copy_parent = tempfile::tempdir().unwrap();
    let copied_path = copy_parent.path().join("copied-worktree");
    copy_tree(Path::new(&original_worktree), &copied_path);
    let probe = git_probe_lines(&copied_path);
    assert_eq!(probe.len(), 3, "probe lines: {probe:?}");
    assert_eq!(
        canonical_plain(Path::new(&probe[0])),
        canonical_plain(&copied_path),
        "copied directory reports itself as Git top-level via copied .git"
    );
    assert_eq!(
        canonical_plain(Path::new(&probe[2])),
        canonical_plain(&project_root.join(".git")),
        "copied .git still references the original repo metadata"
    );
    let entries = crate::worktree::WorktreeManager::list(&canonical_plain(&project_root)).unwrap();
    let listed: Vec<String> = entries
        .iter()
        .map(|entry| canonical_plain(Path::new(&entry.path)))
        .collect();
    assert!(
        listed.contains(&canonical_plain(Path::new(&original_worktree))),
        "precondition: original worktree stays listed: {listed:?}"
    );
    assert!(
        !listed.contains(&canonical_plain(&copied_path)),
        "precondition: copied directory is not in the repo list: {listed:?}"
    );
    let registry = registry_with_projects(&[("project-a", &project_root, false)]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    submit_explicit_worktree_expect_nack_zero_delivery(
        &dispatch,
        &state,
        canonical_plain(&copied_path),
        "Copied worktree with original metadata",
        "not a registered worktree",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_worktree_detached_is_rejected_zero_delivery() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_path_buf();
    if !init_project_repo(&project_root) {
        return;
    }
    let detached_parent = tempfile::tempdir().unwrap();
    let detached_path = detached_parent.path().join("wt-detached");
    let added = std::process::Command::new("git")
        .args(["worktree", "add", "-q", "--detach"])
        .arg(&detached_path)
        .arg("HEAD")
        .current_dir(&project_root)
        .output()
        .unwrap();
    if !added.status.success() {
        return;
    }
    let probe = git_probe_lines(&detached_path);
    assert_eq!(probe.len(), 3, "probe lines: {probe:?}");
    assert_eq!(
        canonical_plain(Path::new(&probe[0])),
        canonical_plain(&detached_path),
        "detached worktree is a live Git top-level"
    );
    assert_eq!(
        canonical_plain(Path::new(&probe[2])),
        canonical_plain(&project_root.join(".git")),
        "detached worktree common dir matches registered repo"
    );
    let entries = crate::worktree::WorktreeManager::list(&canonical_plain(&project_root)).unwrap();
    let detached_canonical = canonical_plain(&detached_path);
    assert!(
        entries.iter().all(|entry| {
            std::fs::canonicalize(&entry.path)
                .ok()
                .map(|path| {
                    crate::path_validation::strip_verbatim_path(path)
                        .to_string_lossy()
                        .into_owned()
                })
                .as_deref()
                != Some(detached_canonical.as_str())
        }),
        "precondition: detached worktree is filtered from branch worktree list: {entries:?}"
    );
    let registry = registry_with_projects(&[("project-a", &project_root, false)]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    submit_explicit_worktree_expect_nack_zero_delivery(
        &dispatch,
        &state,
        canonical_plain(&detached_path),
        "Detached worktree",
        "not a registered worktree",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_worktree_normal_original_and_repaired_new_path_are_accepted() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_path_buf();
    if !init_project_repo(&project_root) {
        return;
    }
    let Some(original_worktree) = create_project_worktree(&project_root, "wt-repair") else {
        return;
    };
    let registry = registry_with_projects(&[("project-a", &project_root, false)]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));

    let mut first_request = request("writer", "Normal original worktree", None, None);
    first_request.worktree_path = Some(original_worktree.clone());
    dispatch.submit_mail("arch", first_request, 1_000).unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 1, "normal original linked worktree accepted");
        assert_eq!(state.opened_sessions.len(), 1);
        assert_eq!(state.opened_workspaces.len(), 1);
        assert_eq!(
            state.opened_workspaces[0].2,
            canonical_plain(Path::new(&original_worktree))
        );
        assert_eq!(state.opened_workspaces[0].3.as_deref(), Some("project-a"));
    }

    let repair_parent = tempfile::tempdir().unwrap();
    let repaired_path = repair_parent.path().join("repaired-worktree");
    std::fs::rename(&original_worktree, &repaired_path).unwrap();
    let repaired = std::process::Command::new("git")
        .args(["worktree", "repair"])
        .current_dir(&repaired_path)
        .output()
        .unwrap();
    assert!(
        repaired.status.success(),
        "git worktree repair failed: {}",
        String::from_utf8_lossy(&repaired.stderr)
    );
    let listed = std::process::Command::new("git")
        .args(["worktree", "list", "--porcelain"])
        .current_dir(&project_root)
        .output()
        .unwrap();
    let listing = String::from_utf8_lossy(&listed.stdout).replace('\\', "/");
    assert!(
        listing.contains(&canonical_plain(&repaired_path).replace('\\', "/")),
        "precondition: repaired location is listed by repo: {listing}"
    );

    let mut second_request = request("writer", "Repaired worktree location", None, None);
    second_request.worktree_path = Some(canonical_plain(&repaired_path));
    dispatch.submit_mail("arch", second_request, 2_000).unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 2, "repaired new location accepted");
        assert_eq!(state.opened_sessions.len(), 2);
        assert_eq!(state.opened_workspaces.len(), 2);
        assert_eq!(
            state.opened_workspaces[1].2,
            canonical_plain(&repaired_path)
        );
        assert_eq!(state.opened_workspaces[1].3.as_deref(), Some("project-a"));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dispatch_rejects_unregistered_missing_archived_and_root_explicit_worktrees_zero_delivery() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_path_buf();
    let archive_dir = tempfile::tempdir().unwrap();
    let archive_root = archive_dir.path().to_path_buf();
    let missing_parent = tempfile::tempdir().unwrap();
    if !init_project_repo(&project_root) || !init_project_repo(&archive_root) {
        return;
    }
    let Some(archived_worktree) = create_project_worktree(&archive_root, "wt-arch") else {
        return;
    };
    let registry = registry_with_projects(&[
        ("project-a", &project_root, false),
        ("project-archived", &archive_root, true),
    ]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));

    let fake_worktree = project_root.join(".termul").join("worktrees").join("fake-dir");
    std::fs::create_dir_all(&fake_worktree).unwrap();
    let missing_worktree = missing_parent.path().join("no-such-worktree");
    let cases = [
        (
            "unregistered fake worktree",
            fake_worktree.to_string_lossy().into_owned(),
            "live linked worktree",
        ),
        (
            "missing worktree",
            missing_worktree.to_string_lossy().into_owned(),
            "unavailable",
        ),
        (
            "archived project worktree",
            archived_worktree,
            "archived project",
        ),
        (
            "project root is not a linked worktree",
            project_root.to_string_lossy().into_owned(),
            "registered project root",
        ),
    ];
    for (index, (subject, path, expected_detail)) in cases.into_iter().enumerate() {
        let mut request = request("writer", subject, None, None);
        request.worktree_path = Some(path);
        let submitted = dispatch
            .submit_mail("arch", request, 1_000 + index as i64 * 100)
            .unwrap();
        dispatch.drain().await;
        let stored = dispatch
            .mail_store()
            .get(&submitted.mail.id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, MailStatus::Nacked, "{subject}");
        let thread = dispatch
            .mail_store()
            .thread_messages(&stored.thread_id)
            .unwrap();
        let nack = thread
            .iter()
            .find(|mail| mail.msg_type == MailMessageType::Nack)
            .unwrap_or_else(|| panic!("visible nack for {subject}"));
        assert!(
            nack.body.contains(expected_detail),
            "{subject}: {}",
            nack.body
        );
        assert!(
            nack.body.contains("refusing to fall back"),
            "{subject}: {}",
            nack.body
        );
    }
    {
        let state = state.lock().unwrap();
        assert!(
            state.started.is_empty(),
            "invalid explicit worktrees must produce zero deliveries"
        );
        assert!(state.opened_turns.is_empty());
        assert!(state.opened_sessions.is_empty());
    }
    assert!(dispatch.queue_store().queued().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dispatch_rejects_archived_ambiguous_unregistered_and_gone_mounted_group_projects() {
    let project_a = tempfile::tempdir().unwrap();
    let project_b = tempfile::tempdir().unwrap();
    let project_archived = tempfile::tempdir().unwrap();
    let project_gone_parent = tempfile::tempdir().unwrap();
    let project_gone = project_gone_parent.path().join("gone");
    if !init_project_repo(project_a.path())
        || !init_project_repo(project_b.path())
        || !init_project_repo(project_archived.path())
    {
        return;
    }
    let registry = registry_with_projects(&[
        ("project-a", project_a.path(), false),
        ("project-b", project_b.path(), false),
        ("project-archived", project_archived.path(), true),
        ("project-gone", &project_gone, false),
    ]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));

    let cases = [
        (
            "archived mounted project",
            vec!["project-archived".to_string()],
            "archived",
        ),
        (
            "ambiguous mounted projects",
            vec!["project-a".to_string(), "project-b".to_string()],
            "ambiguous",
        ),
        (
            "unregistered mounted project",
            vec!["not-registered".to_string()],
            "not registered",
        ),
        (
            "unavailable mounted project directory",
            vec!["project-gone".to_string()],
            "unavailable",
        ),
    ];
    for (index, (label, project_ids, expected_detail)) in cases.into_iter().enumerate() {
        let group = dispatch
            .groups_store()
            .create(
                CreateGroupRequest {
                    name: label.to_string(),
                    slug: None,
                    description: String::new(),
                    bot_slugs: vec!["writer".into()],
                    project_ids,
                },
                400 + index as i64,
            )
            .unwrap();
        let owner = dispatch
            .submit_group_message(
                &group.id,
                SendGroupMessageRequest {
                    body: "@writer invalid mounted project".into(),
                    mentions: Vec::new(),
                    item_id: None,
                },
                1_000 + index as i64,
            )
            .unwrap();
        dispatch.drain().await;
        let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
        let note = messages
            .iter()
            .rev()
            .find(|message| message.sender_kind == GroupSenderKind::System)
            .unwrap_or_else(|| panic!("visible group failure note for {label}"));
        assert!(
            note.body.contains(expected_detail),
            "{label}: {}",
            note.body
        );
        assert!(
            note.body.contains("refusing to fall back"),
            "{label}: {}",
            note.body
        );
        assert_eq!(
            dispatch
                .queue_store()
                .failed_group_targets(&owner.id)
                .unwrap(),
            vec!["writer".to_string()]
        );
    }
    {
        let state = state.lock().unwrap();
        assert!(
            state.started.is_empty(),
            "invalid mounted projects must produce zero deliveries"
        );
        assert!(state.opened_turns.is_empty());
        assert!(state.opened_sessions.is_empty());
    }
    assert!(dispatch.queue_store().queued().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dispatch_group_project_writes_project_id_and_cwd_and_replaces_slot_on_project_change() {
    let project_a = tempfile::tempdir().unwrap();
    let project_b = tempfile::tempdir().unwrap();
    if !init_project_repo(project_a.path()) || !init_project_repo(project_b.path()) {
        return;
    }
    let registry = registry_with_projects(&[
        ("project-a", project_a.path(), false),
        ("project-b", project_b.path(), false),
    ]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Project scoped group".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: vec!["project-a".into()],
            },
            500,
        )
        .unwrap();
    let first_time = now_ms();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer work in project A".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            first_time,
        )
        .unwrap();
    dispatch.drain().await;
    let cwd_a = canonical_plain(project_a.path());
    let cwd_b = canonical_plain(project_b.path());
    let first_session = {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 1);
        assert_eq!(state.opened_sessions.len(), 1);
        assert_eq!(state.opened_workspaces.len(), 1);
        let workspace = &state.opened_workspaces[0];
        assert_eq!(workspace.0, "writer");
        assert_eq!(workspace.2, cwd_a);
        assert_eq!(workspace.3.as_deref(), Some("project-a"));
        state.opened_sessions[0].1.clone()
    };
    dispatch
        .groups_store()
        .update(
            &group.id,
            crate::bots::groups::UpdateGroupRequest {
                project_ids: Some(vec!["project-b".into()]),
                ..crate::bots::groups::UpdateGroupRequest::default()
            },
            1_500,
        )
        .unwrap();
    let second_time = now_ms() + 1_000;
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer work in project B".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            second_time,
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 2);
        assert_eq!(state.opened_sessions.len(), 2);
        assert_ne!(state.opened_sessions[1].1, first_session);
        assert_eq!(state.opened_workspaces.len(), 2);
        assert_eq!(state.opened_workspaces[1].2, cwd_b);
        assert_eq!(state.opened_workspaces[1].3.as_deref(), Some("project-b"));
        assert!(
            state
                .released
                .contains(&format!("writer:{first_session}")),
            "old slot session must be released on project change: {:?}",
            state.released
        );
    }
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(
        messages
            .iter()
            .filter(|message| message.sender_kind == GroupSenderKind::Bot)
            .count(),
        2
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dispatch_mail_worktree_writes_project_id_cwd_and_replaces_session_on_change_but_reuses_same() {
    let project_a = tempfile::tempdir().unwrap();
    let project_b = tempfile::tempdir().unwrap();
    if !init_project_repo(project_a.path()) || !init_project_repo(project_b.path()) {
        return;
    }
    let Some(worktree_a) = create_project_worktree(project_a.path(), "wt-a") else {
        return;
    };
    let Some(worktree_b) = create_project_worktree(project_b.path(), "wt-b") else {
        return;
    };
    let registry = registry_with_projects(&[
        ("project-a", project_a.path(), false),
        ("project-b", project_b.path(), false),
    ]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));

    let mut first_request = request("writer", "Worktree A", None, None);
    first_request.worktree_path = Some(worktree_a.clone());
    let first = dispatch.submit_mail("arch", first_request, 1_000).unwrap();
    dispatch.drain().await;
    let cwd_a = canonical_plain(Path::new(&worktree_a));
    let cwd_b = canonical_plain(Path::new(&worktree_b));
    let first_session = {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 1);
        assert_eq!(state.opened_sessions.len(), 1);
        let workspace = &state.opened_workspaces[0];
        assert_eq!(workspace.0, "writer");
        assert_eq!(workspace.2, cwd_a);
        assert_eq!(workspace.3.as_deref(), Some("project-a"));
        state.opened_sessions[0].1.clone()
    };

    let mut second_request = request("writer", "Worktree B", None, Some(&first.mail.thread_id));
    second_request.worktree_path = Some(worktree_b.clone());
    dispatch.submit_mail("arch", second_request, 2_000).unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 2);
        assert_eq!(state.opened_sessions.len(), 2);
        assert_ne!(state.opened_sessions[1].1, first_session);
        assert_eq!(state.opened_workspaces.len(), 2);
        assert_eq!(state.opened_workspaces[1].2, cwd_b);
        assert_eq!(state.opened_workspaces[1].3.as_deref(), Some("project-b"));
        assert!(
            state
                .released
                .contains(&format!("writer:{first_session}")),
            "changed worktree must release old slot session: {:?}",
            state.released
        );
    }

    let mut third_request = request(
        "writer",
        "Worktree B again",
        None,
        Some(&first.mail.thread_id),
    );
    third_request.worktree_path = Some(worktree_b);
    dispatch.submit_mail("arch", third_request, 3_000).unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 3);
        assert_eq!(
            state.opened_sessions.len(),
            2,
            "same task + same worktree reuses slot/session without reopening"
        );
        assert_eq!(state.opened_workspaces.len(), 2);
        assert_eq!(state.released.len(), 1);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dispatch_no_project_bot_keeps_legacy_directory_and_reuses_session() {
    let unrelated = tempfile::tempdir().unwrap();
    let registry = registry_with_projects(&[("other-project", unrelated.path(), false)]);
    let (_dir, root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    let first = dispatch
        .submit_mail("arch", request("writer", "No project first", None, None), 1_000)
        .unwrap();
    dispatch.drain().await;
    let expected_bot_dir = canonical_plain(
        &Bots::new(&root)
            .session_package("writer")
            .unwrap()
            .bot_dir,
    );
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 1);
        assert_eq!(state.opened_sessions.len(), 1);
        let workspace = &state.opened_workspaces[0];
        assert_eq!(workspace.0, "writer");
        assert_eq!(canonical_plain(Path::new(&workspace.2)), expected_bot_dir);
        assert!(workspace.3.is_none(), "project-less bot stays unassigned");
    }
    dispatch
        .submit_mail(
            "arch",
            request(
                "writer",
                "No project second",
                None,
                Some(&first.mail.thread_id),
            ),
            2_000,
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 2);
        assert_eq!(
            state.opened_sessions.len(),
            1,
            "same task/directory reuses the existing project-less session"
        );
        assert_eq!(state.opened_turns.len(), 1);
        assert!(state.released.is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dispatch_group_retry_rejects_recorded_session_workspace_mismatch_and_preserves_record() {
    let project_a = tempfile::tempdir().unwrap();
    let project_b = tempfile::tempdir().unwrap();
    if !init_project_repo(project_a.path()) || !init_project_repo(project_b.path()) {
        return;
    }
    let registry = registry_with_projects(&[
        ("project-a", project_a.path(), false),
        ("project-b", project_b.path(), false),
    ]);
    let (_dir, _root, state, dispatch) =
        setup_with_registry(DispatchConfig::default(), true, Some(registry));
    state.lock().unwrap().fail_bots.insert("writer".into());
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Retry workspace guard".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: vec!["project-a".into()],
            },
            500,
        )
        .unwrap();
    let owner = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer original failure under project A".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let recorded_session = {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 1);
        assert_eq!(state.opened_sessions.len(), 1);
        assert_eq!(state.opened_workspaces[0].3.as_deref(), Some("project-a"));
        state.opened_sessions[0].1.clone()
    };
    let record = dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .expect("initial retry record");
    assert_eq!(record.session_id.as_deref(), Some(recorded_session.as_str()));
    assert!(record.session_created);

    dispatch
        .groups_store()
        .update(
            &group.id,
            crate::bots::groups::UpdateGroupRequest {
                project_ids: Some(vec!["project-b".into()]),
                ..crate::bots::groups::UpdateGroupRequest::default()
            },
            1_500,
        )
        .unwrap();
    state.lock().unwrap().fail_bots.remove("writer");
    dispatch
        .retry_group_message(
            &group.id,
            &owner.id,
            &expected_targets(&["writer"]),
            2_000,
        )
        .unwrap();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(
            state.started.len(),
            1,
            "recorded-session workspace mismatch must reject before any delivery"
        );
        assert_eq!(
            state.opened_sessions.len(),
            1,
            "mismatch must not reopen or create a substitute session"
        );
    }
    let preserved = dispatch
        .queue_store()
        .group_retry(&group.id, &owner.id, "writer")
        .unwrap()
        .expect("exact record preserved after mismatch");
    assert!(preserved.session_created);
    assert_eq!(
        preserved.session_id.as_deref(),
        Some(recorded_session.as_str())
    );
    assert_eq!(
        dispatch.queue_store().failed_group_targets(&owner.id).unwrap(),
        vec!["writer".to_string()]
    );
    let home = dispatch.groups_store().home(&group.id).unwrap();
    assert_eq!(home.failed_deliveries.len(), 1);
    assert_eq!(
        home.failed_deliveries[0].target_bot_slugs,
        vec!["writer".to_string()]
    );
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    let mismatch_note = messages
        .iter()
        .rev()
        .find(|message| message.sender_kind == GroupSenderKind::System)
        .expect("visible mismatch failure note");
    assert!(mismatch_note.body.contains("does not match the required project or working directory"), "{}", mismatch_note.body);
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn self_item_cancel_keeps_the_active_turn_alive_and_writes_no_self_nack() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items
        .create(
            "writer",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Cancel from inside the turn".to_string(),
                done_means: String::new(),
                description: String::new(),
                status: Some(crate::bots::items::ItemStatus::InProgress),
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                session_id: Some("sess-9".to_string()),
                session_title: None,
                snoozed_until: None,
            },
            crate::bots::items::ItemAuthorKind::System,
            500,
        )
        .unwrap();
    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state
            .session_owners
            .insert("sess-9".to_string(), "writer".to_string());
        state.block_bots.insert("writer".to_string());
        state.gates.insert("writer".to_string(), gate.clone());
    }
    let notice = dispatch
        .submit_item_notice(
            "writer",
            &item.id,
            &item.title,
            "answer",
            Some("continue"),
            true,
            1_000,
        )
        .unwrap()
        .expect("item notice queued");
    wait_until(|| state.lock().unwrap().started.len() == 1).await;

    // The bot itself cancels the item from its active item-notice turn.
    let reply = crate::acp::host_mcp::bot_tools::item_reply_with_session(
        &items,
        "writer",
        "bot_item_cancel",
        serde_json::json!({ "id": item.id, "note": "owner asked to close" }),
        1_500,
        None,
        Some("sess-9"),
    )
    .expect("cancel succeeds from inside the active turn");
    assert_eq!(reply["item"]["status"], "cancelled");
    let done_item = items
        .create(
            "writer",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Finish from inside the turn".to_string(),
                done_means: String::new(),
                description: String::new(),
                status: Some(crate::bots::items::ItemStatus::InProgress),
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                session_id: Some("sess-9".to_string()),
                session_title: None,
                snoozed_until: None,
            },
            crate::bots::items::ItemAuthorKind::System,
            500,
        )
        .unwrap();
    let done_reply = crate::acp::host_mcp::bot_tools::item_reply_with_session(
        &items,
        "writer",
        "bot_item_done",
        serde_json::json!({ "id": done_item.id }),
        1_600,
        None,
        Some("sess-9"),
    )
    .expect("done succeeds from inside the active turn");
    assert_eq!(done_reply["item"]["status"], "done");
    let archived = dispatch
        .archive_item_sessions_keeping("writer", &item.id, 2_000, Some("sess-9"))
        .await
        .unwrap();
    assert_eq!(archived, vec![format!("sess-archived-{}", item.id)]);
    {
        let mut state = state.lock().unwrap();
        assert_eq!(
            state.archived_exclusions,
            vec![Some("sess-9".to_string())],
            "the live session must be excluded from archiving"
        );
        assert!(
            state.released.is_empty(),
            "the active turn's session must not be released"
        );
        state.block_bots.clear();
        state.gates.clear();
    }

    gate.notify_one();
    dispatch.drain().await;
    let stored = dispatch
        .mail_store()
        .get(&notice.mail.id)
        .unwrap()
        .unwrap();
    assert_ne!(stored.status, MailStatus::Nacked);
    let thread = dispatch
        .mail_store()
        .thread_messages(&stored.thread_id)
        .unwrap();
    assert!(
        thread
            .iter()
            .all(|mail| mail.msg_type != MailMessageType::Nack),
        "self item completion must not bounce an Auto-NACK into the bot"
    );
    assert!(
        thread
            .iter()
            .all(|mail| mail.from_bot_slug != mail.to_bot_slug || mail.msg_type != MailMessageType::Nack)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn emit_nack_suppresses_item_notices_and_self_addressed_mail() {
    let (_dir, _root, _state, dispatch) = setup(DispatchConfig::default(), true);
    let self_mail = dispatch
        .mail_store()
        .create_from_bot("writer", request("writer", "Self mail", None, None), 1_000)
        .unwrap();
    dispatch.emit_nack(&self_mail, "boom", 2_000).unwrap();
    let self_thread = dispatch
        .mail_store()
        .thread_messages(&self_mail.thread_id)
        .unwrap();
    assert!(
        self_thread
            .iter()
            .all(|mail| mail.msg_type != MailMessageType::Nack),
        "from == to mail must never emit Auto-NACK"
    );

    let notice_mail = dispatch
        .mail_store()
        .create_from_bot(
            "writer",
            SendMailRequest {
                to_bot_slug: "writer".to_string(),
                msg_type: MailMessageType::Status,
                subject: "Item #9: close".to_string(),
                body: "owner cancelled".to_string(),
                item_id: Some("9".to_string()),
                thread_id: None,
                worktree_path: None,
                diff_only: false,
                chat: None,
                request_id: Some(format!("{ITEM_NOTICE_REQUEST_PREFIX}test")),
            },
            1_000,
        )
        .unwrap();
    dispatch.emit_nack(&notice_mail, "boom", 2_000).unwrap();
    let notice_thread = dispatch
        .mail_store()
        .thread_messages(&notice_mail.thread_id)
        .unwrap();
    assert!(
        notice_thread
            .iter()
            .all(|mail| mail.msg_type != MailMessageType::Nack),
        "item notices must never emit Auto-NACK"
    );
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_explicit_mentions_enqueue_only_selected_members() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Selected recipients".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "ui".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let message = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "status update".into(),
                mentions: vec!["@writer".into()],
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    assert_eq!(message.mentions, vec!["writer".to_string()]);
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(state.started, vec![message.id.clone()]);
    assert_eq!(
        state.opened_turns,
        vec![(
            "writer".to_string(),
            format!("group:{}", group.id),
            BotSessionKind::Group
        )]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_rejects_stale_explicit_mentions_before_persisting() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Stale recipient".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let error = dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer hello".into(),
                mentions: vec!["ghost".into()],
                item_id: None,
            },
            1_000,
        )
        .unwrap_err();
    assert!(matches!(error, GroupError::InvalidInput(_)));
    assert!(dispatch
        .groups_store()
        .messages(&group.id, None)
        .unwrap()
        .is_empty());
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    assert!(state.lock().unwrap().started.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_tool_send_deduplicates_only_successful_targets_in_the_same_turn() {
    let config = DispatchConfig {
        max_slots: 1,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), gate.clone());
        state
            .replies
            .insert("writer".into(), "@ui @reviewer please respond".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Delegation".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "ui".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            now_ms() - 1000,
        )
        .unwrap();
    let send_owner = |body: &str| {
        dispatch
            .submit_group_message(
                &group.id,
                SendGroupMessageRequest {
                    body: body.into(),
                    mentions: Vec::new(),
                    item_id: None,
                },
                now_ms(),
            )
            .unwrap();
    };
    send_owner("@writer start");
    wait_until(|| state.lock().unwrap().started.len() == 1).await;
    let session = dispatch.state.lock().unwrap().slots[0]
        .session
        .clone()
        .unwrap();
    let context = Some((session.agent_id.0.as_str(), session.session_id.0.as_str()));
    let sent = dispatch
        .submit_mail_from_session(
            "writer",
            request("ui", "delegated", None, None),
            context,
            now_ms(),
        )
        .unwrap();
    assert!(sent.queued);
    assert!(dispatch
        .submit_mail_from_session(
            "writer",
            request("reviewer", "", None, None),
            context,
            now_ms()
        )
        .is_err());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
    }
    gate.notify_one();
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(
            state.started.len(),
            3,
            "writer, ui via mail, reviewer via group only"
        );
        assert!(state
            .opened_turns
            .iter()
            .any(|(bot, _, kind)| bot == "ui" && *kind == BotSessionKind::Task));
        assert!(!state
            .opened_turns
            .iter()
            .any(|(bot, _, kind)| bot == "ui" && *kind == BotSessionKind::Group));
        assert!(state
            .opened_turns
            .iter()
            .any(|(bot, _, kind)| bot == "reviewer" && *kind == BotSessionKind::Group));
    }
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert!(messages
        .iter()
        .any(|message| message.sender_slug.as_deref() == Some("writer")
            && message.mentions.iter().any(|mention| mention == "ui")));
    tokio::time::sleep(Duration::from_millis(10)).await;
    send_owner("@writer retry");
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(
        state.started.len(),
        6,
        "next turn may wake ui and reviewer again"
    );
    assert!(state
        .opened_turns
        .iter()
        .any(|(bot, _, kind)| bot == "ui" && *kind == BotSessionKind::Group));
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_tool_send_isolates_other_sessions_and_resets_on_reuse() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), gate.clone());
        state
            .replies
            .insert("writer".into(), "@ui please respond".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Session isolation".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "ui".into()],
                project_ids: Vec::new(),
            },
            now_ms() - 1000,
        )
        .unwrap();
    let send_owner = |body: &str| {
        dispatch
            .submit_group_message(
                &group.id,
                SendGroupMessageRequest {
                    body: body.into(),
                    mentions: Vec::new(),
                    item_id: None,
                },
                now_ms(),
            )
            .unwrap();
    };
    send_owner("@writer start");
    wait_until(|| state.lock().unwrap().started.len() == 1).await;
    let session = dispatch.state.lock().unwrap().slots[0]
        .session
        .clone()
        .unwrap();
    // An unrelated runtime happens to use the same ACP session ID.
    let input = json!({"toBotSlug":"ui","msgType":"handoff","subject":"other session","body":"independent request"});
    let result = crate::acp::host_mcp::bot_tools::peer_send(
        &dispatch,
        "writer",
        Some(("other-agent", &session.session_id.0)),
        input,
        now_ms(),
    )
    .unwrap();
    assert_eq!(result["queued"], true);
    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
    }
    gate.notify_one();
    dispatch.drain().await;
    assert_eq!(
        state.lock().unwrap().started.len(),
        3,
        "both independent wakes"
    );

    tokio::time::sleep(Duration::from_millis(10)).await;
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
    }
    send_owner("@writer delegate");
    wait_until(|| state.lock().unwrap().started.len() == 4).await;
    let reused = dispatch
        .state
        .lock()
        .unwrap()
        .slots
        .iter()
        .find(|slot| slot.bot_slug == "writer")
        .unwrap()
        .session
        .clone()
        .unwrap();
    assert_eq!(reused, session);
    let input =
        json!({"toBotSlug":"ui","msgType":"handoff","subject":"delegation","body":"group request"});
    let result = crate::acp::host_mcp::bot_tools::peer_send(
        &dispatch,
        "writer",
        Some((&session.agent_id.0, &session.session_id.0)),
        input,
        now_ms(),
    )
    .unwrap();
    assert_eq!(result["queued"], true);
    state.lock().unwrap().block_bots.remove("writer");
    gate.notify_one();
    dispatch.drain().await;
    assert_eq!(
        state.lock().unwrap().started.len(),
        5,
        "same-turn mention deduplicated"
    );

    tokio::time::sleep(Duration::from_millis(10)).await;
    send_owner("@writer ask again");
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert_eq!(
        state.started.len(),
        7,
        "reused slot must forget its last turn targets"
    );
    assert_eq!(
        state
            .opened_turns
            .iter()
            .filter(|(bot, _, kind)| bot == "writer" && *kind == BotSessionKind::Group)
            .count(),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_max_hops_is_live_validated_and_separate_from_mail() {
    let config = DispatchConfig {
        max_hops: 2,
        group_max_hops: 3,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    assert_eq!(dispatch.group_max_hops(), 3);
    assert!(dispatch.set_group_max_hops(0).is_err());
    assert_eq!(dispatch.group_max_hops(), 3, "zero must not change the live limit");
    dispatch.set_group_max_hops(2).unwrap();
    assert_eq!(dispatch.group_max_hops(), 2);
    assert_eq!(dispatch.config().max_hops, 2, "mail hop setting is separate");
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert("reviewer".into(), "@writer back".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Live limit crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let items = crate::bots::items::BotItems::open(&_root).unwrap();
    let escalated = items.list_by_group(&group.id).unwrap();
    assert_eq!(escalated.len(), 1);
    let ask = escalated[0].pending_ask.as_ref().expect("escalation ask");
    assert!(ask.question.contains("(limit 2)"), "{}", ask.question);
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert!(messages.last().unwrap().body.contains("(limit 2)"));
    assert!(messages.last().unwrap().body.contains("limit 2"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_escalation_keep_going_wakes_original_target_once_atomically() {
    let config = DispatchConfig {
        group_max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert(
            "reviewer".into(),
            "@writer EXACT-ORIGINAL-PAYLOAD continue with 42".into(),
        );
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Answer crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(messages.len(), 4);
    let items = crate::bots::items::BotItems::open(&_root).unwrap();
    let item = items.list_by_group(&group.id).unwrap().remove(0);
    let link = item
        .links
        .iter()
        .find(|link| link.get("kind").and_then(serde_json::Value::as_str) == Some("bot_group"))
        .expect("group link");
    assert_eq!(
        link.get("source_message_id").and_then(serde_json::Value::as_str),
        Some(messages[2].id.as_str())
    );
    assert_eq!(link.get("targets"), Some(&json!(["writer"])));
    assert_eq!(
        link.get("escalation").and_then(serde_json::Value::as_str),
        Some("group_round_limit")
    );

    let answered = items
        .answer(
            "reviewer",
            &item.id,
            crate::bots::items::AnswerRequest {
                answer: String::new(),
                option_index: Some(0),
            },
            crate::bots::items::ItemAuthorKind::Owner,
            5_000,
        )
        .unwrap();
    assert_eq!(answered.item.status, crate::bots::items::ItemStatus::InProgress);
    let after = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(after.len(), 5);
    assert_eq!(after[4].sender_kind, GroupSenderKind::System);
    assert_eq!(after[4].mentions, vec!["writer".to_string()]);
    assert_eq!(after[4].item_id.as_deref(), Some(item.id.as_str()));
    assert!(after[4].body.contains("Keep going"), "{}", after[4].body);
    assert!(
        after[4]
            .body
            .contains("@writer EXACT-ORIGINAL-PAYLOAD continue with 42"),
        "answer note must carry the exact original trigger body: {}",
        after[4].body
    );
    let queued = dispatch.queue_store().queued().unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].kind, DispatchKind::Group);
    assert_eq!(queued[0].mail_id, after[4].id);
    assert_eq!(queued[0].target_bot_slug, "writer");

    let replay = items.answer(
        "reviewer",
        &item.id,
        crate::bots::items::AnswerRequest {
            answer: "Keep going".into(),
            option_index: None,
        },
        crate::bots::items::ItemAuthorKind::Owner,
        5_100,
    );
    assert!(matches!(replay, Err(crate::bots::items::ItemError::InvalidInput(_))));
    assert_eq!(dispatch.groups_store().messages(&group.id, None).unwrap().len(), 5);
    assert_eq!(dispatch.queue_store().queued().unwrap().len(), 1);

    state
        .lock()
        .unwrap()
        .replies
        .insert("writer".into(), "continued".into());
    dispatch.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 3, "only one post-answer wake");
        assert!(state.prompts.last().unwrap().contains("Owner answered group escalation"));
        assert!(state.prompts.last().unwrap().contains("Keep going"));
        assert!(
            state
                .prompts
                .last()
                .unwrap()
                .contains("@writer EXACT-ORIGINAL-PAYLOAD continue with 42"),
            "actual resumed prompt must include the exact original trigger body: {}",
            state.prompts.last().unwrap()
        );
    }
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_escalation_keep_going_recovers_once_after_restart() {
    let config = DispatchConfig {
        group_max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert(
            "reviewer".into(),
            "@writer RESTART-EXACT-PAYLOAD resume work 99".into(),
        );
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Restart crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items.list_by_group(&group.id).unwrap().remove(0);
    items
        .answer(
            "reviewer",
            &item.id,
            crate::bots::items::AnswerRequest {
                answer: "Keep going".into(),
                option_index: None,
            },
            crate::bots::items::ItemAuthorKind::Owner,
            5_000,
        )
        .unwrap();
    state
        .lock()
        .unwrap()
        .replies
        .insert("writer".into(), "continued after restart".into());
    state.lock().unwrap().persisted_sessions.clear();
    drop(dispatch);

    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    restarted.resume_pending().await;
    restarted.drain().await;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.started.len(), 3, "restart resumes the one queued wake");
        assert!(state.prompts.last().unwrap().contains("Keep going"));
        assert!(
            state
                .prompts
                .last()
                .unwrap()
                .contains("@writer RESTART-EXACT-PAYLOAD resume work 99"),
            "fresh post-restart session prompt must retain the exact trigger body: {}",
            state.prompts.last().unwrap()
        );
        assert_eq!(
            state
                .opened_sessions
                .iter()
                .filter(|(bot, _, _, _)| bot == "writer")
                .count(),
            2,
            "restarted target opened a fresh group session"
        );
    }
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 0);
    let replay = items.answer(
        "reviewer",
        &item.id,
        crate::bots::items::AnswerRequest {
            answer: "Keep going".into(),
            option_index: None,
        },
        crate::bots::items::ItemAuthorKind::Owner,
        5_100,
    );
    assert!(matches!(replay, Err(crate::bots::items::ItemError::InvalidInput(_))));
    assert_eq!(
        restarted.groups_store().messages(&group.id, None).unwrap().len(),
        6,
        "no duplicate group note after restart replay"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_escalation_stop_closes_only_its_group_handoff() {
    let config = DispatchConfig {
        group_max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert("reviewer".into(), "@writer back".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Stop crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items.list_by_group(&group.id).unwrap().remove(0);

    let before_stop = dispatch.groups_store().get(&group.id).unwrap().unwrap();
    let before_cursors: Vec<(String, Option<String>)> = before_stop
        .members
        .iter()
        .map(|member| (member.bot_slug.clone(), member.last_seen_message_id.clone()))
        .collect();
    assert!(before_cursors
        .iter()
        .all(|(_, cursor)| cursor.as_deref() == Some(messages[3].id.as_str())));

    let first_pending = dispatch
        .queue_store()
        .enqueue_job(DispatchKind::Group, &messages[1].id, "reviewer", 0, 3_000)
        .unwrap();
    let independent_after = dispatch
        .groups_store()
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "@writer independent message after escalation",
            &["writer".to_string()],
            None,
            now_ms() + 10_000,
        )
        .unwrap();
    let after_pending = dispatch
        .queue_store()
        .enqueue_job(
            DispatchKind::GroupRetry,
            &independent_after.id,
            "writer",
            0,
            now_ms() + 10_100,
        )
        .unwrap();
    dispatch
        .queue_store()
        .upsert_group_retry(
            &group.id,
            &independent_after.id,
            "writer",
            Some("sess-retry-kept"),
            "boom",
            now_ms() + 10_200,
        )
        .unwrap();
    let other = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Other crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            3_100,
        )
        .unwrap();
    let other_message = dispatch
        .groups_store()
        .append_message(
            &other.id,
            GroupSenderKind::Owner,
            None,
            "@writer other group work",
            &["writer".to_string()],
            None,
            3_200,
        )
        .unwrap();
    let other_pending = dispatch
        .queue_store()
        .enqueue_job(DispatchKind::Group, &other_message.id, "writer", 0, 3_200)
        .unwrap();
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 3);

    let stopped = items
        .answer(
            "reviewer",
            &item.id,
            crate::bots::items::AnswerRequest {
                answer: String::new(),
                option_index: Some(1),
            },
            crate::bots::items::ItemAuthorKind::Owner,
            5_000,
        )
        .unwrap();
    assert_eq!(stopped.item.status, crate::bots::items::ItemStatus::Cancelled);
    assert_eq!(stopped.item.closed_at, Some(5_000));
    let after = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(after.len(), 6, "escalation + independent after + stop note");
    let stop_note = after
        .iter()
        .find(|message| message.body.contains("stopped group escalation"))
        .expect("stop system note");
    assert_eq!(stop_note.sender_kind, GroupSenderKind::System);
    assert!(stop_note.mentions.is_empty());
    let stored = dispatch.groups_store().get(&group.id).unwrap().unwrap();
    let after_cursors: Vec<(String, Option<String>)> = stored
        .members
        .iter()
        .map(|member| (member.bot_slug.clone(), member.last_seen_message_id.clone()))
        .collect();
    assert_eq!(
        after_cursors, before_cursors,
        "Stop must not move unrelated group member cursors"
    );
    assert!(stored
        .members
        .iter()
        .all(|member| member.last_seen_message_id.as_deref() == Some(messages[3].id.as_str())));
    assert_eq!(
        dispatch.queue_store().get(&first_pending.id).unwrap().unwrap().status,
        DispatchStatus::Queued,
        "an earlier independent same-group queued wake must survive Stop"
    );
    assert_eq!(
        dispatch.queue_store().get(&after_pending.id).unwrap().unwrap().status,
        DispatchStatus::Queued,
        "a later same-group retry wake must survive Stop"
    );
    assert_eq!(
        dispatch.queue_store().get(&other_pending.id).unwrap().unwrap().status,
        DispatchStatus::Queued
    );
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 3);
    let retry = dispatch
        .queue_store()
        .group_retry(&group.id, &independent_after.id, "writer")
        .unwrap()
        .expect("retry record preserved");
    assert_eq!(retry.session_id.as_deref(), Some("sess-retry-kept"));

    let replay = items.answer(
        "reviewer",
        &item.id,
        crate::bots::items::AnswerRequest {
            answer: "Stop".into(),
            option_index: None,
        },
        crate::bots::items::ItemAuthorKind::Owner,
        5_100,
    );
    assert!(matches!(replay, Err(crate::bots::items::ItemError::Closed(_))));
    assert_eq!(dispatch.groups_store().messages(&group.id, None).unwrap().len(), 6);
    let bots = Bots::new(&root);
    assert!(bots.get("writer").unwrap().meta.enabled);
    assert!(bots.get("reviewer").unwrap().meta.enabled);
    let _ = state;
}

#[test]
fn old_group_escalation_without_source_evidence_is_not_guessed() {
    let (_dir, root, _state, dispatch) = {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let bots = Bots::new(&root);
        save_bot(&bots, "arch", true);
        save_bot(&bots, "writer", true);
        save_bot(&bots, "ui", true);
        save_bot(&bots, "reviewer", true);
        let state = Arc::new(Mutex::new(FakeState::default()));
        let driver = Arc::new(FakeDriver::new(Arc::clone(&state)));
        let dispatch = BotDispatch::with_registry(
            &root,
            DispatchConfig::default(),
            driver,
            None,
            None,
        )
        .unwrap();
        (dir, root, state, dispatch)
    };
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Legacy crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items
        .create(
            "writer",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Legacy escalation".into(),
                done_means: String::new(),
                description: String::new(),
                status: Some(crate::bots::items::ItemStatus::NeedsYou),
                waiting_note: Some("decision".into()),
                pending_ask: Some(crate::bots::items::ItemAsk {
                    question:
                        "Group Legacy crew reached 2 consecutive bot replies (limit 2). Continue the group or stop?"
                            .into(),
                    options: vec!["Keep going".into(), "Stop".into()],
                    recommended: Some(1),
                }),
                links: vec![json!({
                    "kind": "bot_group",
                    "group_id": group.id,
                    "name": group.name,
                })],
                group_id: Some(group.id.clone()),
                worktree_path: None,
                worktree_branch: None,
                session_id: None,
                session_title: None,
                snoozed_until: None,
            },
            crate::bots::items::ItemAuthorKind::System,
            1_000,
        )
        .unwrap();
    let answer = items.answer(
        "writer",
        &item.id,
        crate::bots::items::AnswerRequest {
            answer: String::new(),
            option_index: Some(0),
        },
        crate::bots::items::ItemAuthorKind::Owner,
        2_000,
    );
    assert!(matches!(answer, Err(crate::bots::items::ItemError::InvalidInput(_))));
    assert_eq!(
        items.get("writer", &item.id).unwrap().unwrap().item.status,
        crate::bots::items::ItemStatus::NeedsYou
    );
    assert!(dispatch
        .groups_store()
        .messages(&group.id, None)
        .unwrap()
        .is_empty());
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[test]
fn ordinary_group_linked_items_keep_the_normal_answer_path() {
    let (_dir, _root, _state, dispatch) = setup(DispatchConfig::default(), true);
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Ordinary linked".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "ui".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let source = dispatch
        .groups_store()
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "@writer ordinary linked task",
            &["writer".to_string()],
            None,
            1_000,
        )
        .unwrap();
    let items = crate::bots::items::BotItems::open(&_root).unwrap();
    let bot_item = items
        .create(
            "writer",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Bot-created group item".into(),
                done_means: String::new(),
                description: String::new(),
                status: Some(crate::bots::items::ItemStatus::NeedsYou),
                waiting_note: Some("waiting".into()),
                pending_ask: Some(crate::bots::items::ItemAsk {
                    question: "Keep working on this group task?".into(),
                    options: vec!["Keep going".into(), "Stop".into()],
                    recommended: Some(1),
                }),
                links: vec![json!({
                    "kind": "bot_group",
                    "group_id": group.id,
                    "name": group.name,
                    "source_message_id": source.id,
                    "targets": ["writer"],
                })],
                group_id: Some(group.id.clone()),
                worktree_path: None,
                worktree_branch: None,
                session_id: None,
                session_title: None,
                snoozed_until: None,
            },
            crate::bots::items::ItemAuthorKind::Bot,
            2_000,
        )
        .unwrap();
    let answered = items
        .answer(
            "writer",
            &bot_item.id,
            crate::bots::items::AnswerRequest {
                answer: String::new(),
                option_index: Some(0),
            },
            crate::bots::items::ItemAuthorKind::Owner,
            3_000,
        )
        .unwrap();
    assert_eq!(answered.item.status, crate::bots::items::ItemStatus::InProgress);

    let system_item = items
        .create(
            "writer",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "System todo with group link".into(),
                done_means: String::new(),
                description: String::new(),
                status: Some(crate::bots::items::ItemStatus::NeedsYou),
                waiting_note: Some("approve".into()),
                pending_ask: Some(crate::bots::items::ItemAsk {
                    question: "Allow this unrelated change?".into(),
                    options: vec!["Allow".into(), "Deny".into()],
                    recommended: Some(1),
                }),
                links: vec![json!({
                    "kind": "bot_group",
                    "group_id": group.id,
                    "name": group.name,
                })],
                group_id: Some(group.id.clone()),
                worktree_path: None,
                worktree_branch: None,
                session_id: None,
                session_title: None,
                snoozed_until: None,
            },
            crate::bots::items::ItemAuthorKind::System,
            4_000,
        )
        .unwrap();
    let answered = items
        .answer(
            "writer",
            &system_item.id,
            crate::bots::items::AnswerRequest {
                answer: String::new(),
                option_index: Some(0),
            },
            crate::bots::items::ItemAuthorKind::Owner,
            5_000,
        )
        .unwrap();
    assert_eq!(answered.item.status, crate::bots::items::ItemStatus::InProgress);
    assert_eq!(
        dispatch.groups_store().messages(&group.id, None).unwrap().len(),
        1,
        "ordinary linked items must not append group escalation notes"
    );
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trusted_escalation_free_text_is_not_treated_as_keep_going() {
    let config = DispatchConfig {
        group_max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert("reviewer".into(), "@writer back".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Free text crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items.list_by_group(&group.id).unwrap().remove(0);
    let answered = items
        .answer(
            "reviewer",
            &item.id,
            crate::bots::items::AnswerRequest {
                answer: "maybe later".into(),
                option_index: None,
            },
            crate::bots::items::ItemAuthorKind::Owner,
            5_000,
        )
        .unwrap();
    assert_eq!(answered.item.status, crate::bots::items::ItemStatus::InProgress);
    assert_eq!(
        dispatch.groups_store().messages(&group.id, None).unwrap().len(),
        4,
        "arbitrary free text must not append a Keep going note"
    );
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_escalation_concurrent_answers_commit_exactly_one_action() {
    let config = DispatchConfig {
        group_max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert("reviewer".into(), "@writer back".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Concurrent answers".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let item = crate::bots::items::BotItems::open(&root)
        .unwrap()
        .list_by_group(&group.id)
        .unwrap()
        .remove(0);
    let store_a = crate::bots::items::BotItems::open(&root).unwrap();
    let store_b = crate::bots::items::BotItems::open(&root).unwrap();
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let item_id = item.id.clone();
    let results = std::thread::scope(|scope| {
        let handles: Vec<_> = [store_a, store_b]
            .into_iter()
            .map(|store| {
                let barrier = Arc::clone(&barrier);
                let item_id = item_id.clone();
                scope.spawn(move || {
                    barrier.wait();
                    store.answer(
                        "reviewer",
                        &item_id,
                        crate::bots::items::AnswerRequest {
                            answer: String::new(),
                            option_index: Some(0),
                        },
                        crate::bots::items::ItemAuthorKind::Owner,
                        now_ms() + 5_000,
                    )
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect::<Vec<_>>()
    });
    let ok = results.iter().filter(|result| result.is_ok()).count();
    let errors = results.iter().filter(|result| result.is_err()).count();
    assert_eq!(ok, 1, "exactly one concurrent answer commits");
    assert_eq!(errors, 1, "the loser sees the committed state and is refused");
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    assert_eq!(messages.len(), 5, "only one Keep going note is appended");
    assert_eq!(
        messages
            .iter()
            .filter(|message| message.item_id.as_deref() == Some(item.id.as_str())
                && message.body.contains("Owner answered group escalation"))
            .count(),
        1
    );
    let queued = dispatch.queue_store().queued().unwrap();
    assert_eq!(queued.len(), 1, "only one wake row is inserted");
    assert_eq!(queued[0].target_bot_slug, "writer");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn installed_dispatch_auto_starts_keep_going_wake() {
    let config = DispatchConfig {
        group_max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert(
            "reviewer".into(),
            "@writer INSTALLED-EXACT-PAYLOAD perform the resumed task".into(),
        );
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Installed dispatch".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items.list_by_group(&group.id).unwrap().remove(0);
    state
        .lock()
        .unwrap()
        .replies
        .insert("writer".into(), "continued by installed dispatch".into());
    let installed = super::install(Arc::clone(&dispatch));
    assert!(
        Arc::ptr_eq(&installed, &dispatch),
        "this regression test must own the process install slot"
    );
    items
        .answer(
            "reviewer",
            &item.id,
            crate::bots::items::AnswerRequest {
                answer: String::new(),
                option_index: Some(0),
            },
            crate::bots::items::ItemAuthorKind::Owner,
            now_ms() + 5_000,
        )
        .unwrap();
    wait_until(|| state.lock().unwrap().started.len() == 3).await;
    {
        let state = state.lock().unwrap();
        assert!(state
            .prompts
            .last()
            .unwrap()
            .contains("@writer INSTALLED-EXACT-PAYLOAD perform the resumed task"));
    }
    wait_until(|| dispatch.queue_store().pending_count().unwrap() == 0).await;
    std::mem::forget(_dir);
    let _ = root;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_escalation_targets_exclude_delegated_members() {
    let config = DispatchConfig {
        max_slots: 1,
        group_max_hops: 1,
        ..DispatchConfig::default()
    };
    let (_dir, _root, state, dispatch) = setup(config, true);
    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), gate.clone());
        state
            .replies
            .insert("writer".into(), "@ui @reviewer please respond".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Delegated escalation".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "ui".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            now_ms() - 1_000,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            now_ms(),
        )
        .unwrap();
    wait_until(|| state.lock().unwrap().started.len() == 1).await;
    let session = dispatch.state.lock().unwrap().slots[0]
        .session
        .clone()
        .unwrap();
    dispatch
        .submit_mail_from_session(
            "writer",
            request("ui", "delegated", None, None),
            Some((session.agent_id.0.as_str(), session.session_id.0.as_str())),
            now_ms(),
        )
        .unwrap();
    state.lock().unwrap().block_bots.remove("writer");
    gate.notify_one();
    dispatch.drain().await;
    let items = crate::bots::items::BotItems::open(&_root).unwrap();
    let item = items.list_by_group(&group.id).unwrap().remove(0);
    let link = item
        .links
        .iter()
        .find(|link| link.get("kind").and_then(serde_json::Value::as_str) == Some("bot_group"))
        .unwrap();
    assert_eq!(link.get("targets"), Some(&json!(["reviewer"])));
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);

    let answered = items
        .answer(
            "writer",
            &item.id,
            crate::bots::items::AnswerRequest {
                answer: String::new(),
                option_index: Some(0),
            },
            crate::bots::items::ItemAuthorKind::Owner,
            now_ms() + 5_000,
        )
        .unwrap();
    assert_eq!(answered.item.status, crate::bots::items::ItemStatus::InProgress);
    let queued = dispatch.queue_store().queued().unwrap();
    assert_eq!(
        queued.len(),
        1,
        "the answer note's original @ui mention must not expand the stored target list"
    );
    assert_eq!(queued[0].target_bot_slug, "reviewer");
    assert!(queued.iter().all(|entry| entry.target_bot_slug != "ui"));
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert!(
        state
            .prompts
            .last()
            .unwrap()
            .contains("@ui @reviewer please respond"),
        "actual resumed prompt must carry the exact original body: {}",
        state.prompts.last().unwrap()
    );
    assert!(state
        .opened_turns
        .iter()
        .any(|(bot, _, kind)| bot == "reviewer" && *kind == BotSessionKind::Group));
    assert!(!state
        .opened_turns
        .iter()
        .any(|(bot, _, kind)| bot == "ui" && *kind == BotSessionKind::Group));
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[test]
fn bot_send_request_id_replays_atomically_and_rejects_reused_id() {
    let (_dir, root, _state, dispatch) = setup(DispatchConfig::default(), true);
    let mut send = request("writer", "Idempotent handoff", None, None);
    send.request_id = Some("send-1".to_string());
    let first = dispatch.submit_mail("arch", send.clone(), 1_000).unwrap();
    let replay = dispatch.submit_mail("arch", send.clone(), 2_000).unwrap();
    assert_eq!(replay.mail.id, first.mail.id);
    assert_eq!(replay.mail.thread_id, first.mail.thread_id);
    assert!(replay.queued);
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 1);

    let mut conflict = send.clone();
    conflict.body = "different content".to_string();
    let error = dispatch.submit_mail("arch", conflict, 3_000).unwrap_err();
    assert!(matches!(error, crate::bots::mail::MailError::InvalidInput(_)));
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 1);

    let mut same_text_new_id = send.clone();
    same_text_new_id.request_id = Some("send-2".to_string());
    let second = dispatch
        .submit_mail("arch", same_text_new_id, 4_000)
        .unwrap();
    assert_ne!(second.mail.id, first.mail.id);
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 2);

    let no_id = request("writer", "Idempotent handoff", None, None);
    let no_id_a = dispatch.submit_mail("arch", no_id.clone(), 5_000).unwrap();
    let no_id_b = dispatch.submit_mail("arch", no_id, 6_000).unwrap();
    assert_ne!(no_id_a.mail.id, no_id_b.mail.id);
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 4);

    let db = crate::bots::items::open_shared_db(&root).unwrap();
    let mails: i64 = db
        .query_row("SELECT COUNT(*) FROM bot_mail", [], |row| row.get(0))
        .unwrap();
    let queued: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM bot_dispatch_queue WHERE kind = 'mail' AND status = 'queued'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(mails, 4);
    assert_eq!(queued, 4);
}

#[test]
fn bot_send_request_id_concurrent_submissions_share_one_mail_and_queue() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    drop(dispatch);
    let first = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    let second = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let results = std::thread::scope(|scope| {
        let handles: Vec<_> = [Arc::clone(&first), Arc::clone(&second)]
            .into_iter()
            .map(|dispatch| {
                let barrier = Arc::clone(&barrier);
                scope.spawn(move || {
                    barrier.wait();
                    let mut request = request("writer", "Concurrent handoff", None, None);
                    request.request_id = Some("concurrent-1".to_string());
                    dispatch.submit_mail("arch", request, 1_000)
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect::<Vec<_>>()
    });
    let mut results = results.into_iter();
    let a = results.next().unwrap().unwrap();
    let b = results.next().unwrap().unwrap();
    assert_eq!(a.mail.id, b.mail.id);
    assert_eq!(first.queue_store().pending_count().unwrap(), 1);
    let db = crate::bots::items::open_shared_db(&root).unwrap();
    let mails: i64 = db
        .query_row("SELECT COUNT(*) FROM bot_mail", [], |row| row.get(0))
        .unwrap();
    let queued: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM bot_dispatch_queue WHERE kind = 'mail' AND status = 'queued'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(mails, 1);
    assert_eq!(queued, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_send_request_id_replay_survives_restart_without_requeue() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let mut send = request("writer", "Restart idempotency", None, None);
    send.request_id = Some("restart-1".to_string());
    let first = dispatch.submit_mail("arch", send.clone(), 1_000).unwrap();
    dispatch.drain().await;
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    drop(dispatch);

    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    let replay = restarted.submit_mail("arch", send.clone(), 2_000).unwrap();
    assert_eq!(replay.mail.id, first.mail.id);
    assert_eq!(replay.mail.status, MailStatus::Queued, "original result status");
    assert!(replay.queued);
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 0);
    let mut conflict = send;
    conflict.subject = "Changed after restart".to_string();
    assert!(matches!(
        restarted.submit_mail("arch", conflict, 3_000),
        Err(crate::bots::mail::MailError::InvalidInput(_))
    ));
    assert_eq!(restarted.queue_store().pending_count().unwrap(), 0);
}

#[test]
fn bot_send_mail_and_queue_commit_or_rollback_together() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let db = crate::bots::items::open_shared_db(&root).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_queue BEFORE INSERT ON bot_dispatch_queue
         BEGIN SELECT RAISE(ABORT, 'queue unavailable'); END;",
    )
    .unwrap();
    drop(db);
    let mut send = request("writer", "Atomic failure", None, None);
    send.request_id = Some("atomic-1".to_string());
    let error = dispatch.submit_mail("arch", send, 1_000).unwrap_err();
    assert!(matches!(error, crate::bots::mail::MailError::Db(_)), "{error}");
    let db = crate::bots::items::open_shared_db(&root).unwrap();
    let mails: i64 = db
        .query_row("SELECT COUNT(*) FROM bot_mail", [], |row| row.get(0))
        .unwrap();
    let queued: i64 = db
        .query_row("SELECT COUNT(*) FROM bot_dispatch_queue", [], |row| row.get(0))
        .unwrap();
    assert_eq!(mails, 0, "mail insert rolled back with queue failure");
    assert_eq!(queued, 0);
    drop(db);
    let _ = state;
}

#[test]
fn bot_send_tool_request_id_flows_end_to_end_and_replays() {
    let (_dir, _root, _state, dispatch) = setup(DispatchConfig::default(), true);
    let input = json!({
        "to_bot_slug": "reviewer",
        "msg_type": "handoff",
        "subject": "Tool path",
        "body": "same real call input",
        "request_id": "tool-req-1"
    });
    let first = crate::acp::host_mcp::bot_tools::peer_send(
        &dispatch,
        "arch",
        None,
        input.clone(),
        1_000,
    )
    .unwrap();
    let replay = crate::acp::host_mcp::bot_tools::peer_send(
        &dispatch,
        "arch",
        None,
        input.clone(),
        2_000,
    )
    .unwrap();
    assert_eq!(first["mail_id"], replay["mail_id"]);
    assert_eq!(first["thread_id"], replay["thread_id"]);
    assert_eq!(first["queued"], replay["queued"]);
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 1);
    let mut conflict = input;
    conflict["body"] = json!("different real call content");
    assert!(crate::acp::host_mcp::bot_tools::peer_send(
        &dispatch,
        "arch",
        None,
        conflict,
        3_000,
    )
    .is_err());
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_escalation_keep_going_near_prompt_limit_keeps_original_tail() {
    let config = DispatchConfig {
        group_max_hops: 2,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    let filler = "x".repeat(3920);
    let trigger_body = format!("@writer {filler} FINAL-END-INSTRUCTION @reviewer");
    assert!(
        trigger_body.chars().count() < 4000,
        "fixture original is just below the ordinary prompt-body limit"
    );
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert("reviewer".into(), trigger_body.clone());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Near limit crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    dispatch
        .submit_group_message(
            &group.id,
            SendGroupMessageRequest {
                body: "@writer start".into(),
                mentions: Vec::new(),
                item_id: None,
            },
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let item = items.list_by_group(&group.id).unwrap().remove(0);
    items
        .answer(
            "reviewer",
            &item.id,
            crate::bots::items::AnswerRequest {
                answer: "Keep going".into(),
                option_index: None,
            },
            crate::bots::items::ItemAuthorKind::Owner,
            now_ms() + 5_000,
        )
        .unwrap();
    let messages = dispatch.groups_store().messages(&group.id, None).unwrap();
    let answer_note = messages.last().expect("answer note");
    assert!(
        answer_note.body.starts_with(&trigger_body),
        "the answer note must begin with the untouched original body"
    );
    assert_eq!(answer_note.mentions, vec!["writer".to_string()]);
    state
        .lock()
        .unwrap()
        .replies
        .insert("writer".into(), "continued".into());
    dispatch.drain().await;
    let state = state.lock().unwrap();
    let prompt = state.prompts.last().expect("resumed prompt");
    assert!(
        prompt.contains("FINAL-END-INSTRUCTION"),
        "wrapper text must not push the original tail past the prompt limit: {prompt}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn persisted_low_group_limit_applies_on_cold_start_before_resume_pending() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut state = state.lock().unwrap();
        state.replies.insert("writer".into(), "@reviewer take it".into());
        state.replies.insert("reviewer".into(), "@writer back".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Cold start crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "reviewer".into()],
                project_ids: Vec::new(),
            },
            500,
        )
        .unwrap();
    let owner_message = dispatch
        .groups_store()
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "@writer cold start turn",
            &["writer".to_string()],
            None,
            1_000,
        )
        .unwrap();
    dispatch
        .queue_store()
        .enqueue_job(DispatchKind::Group, &owner_message.id, "writer", 0, 1_000)
        .unwrap();
    drop(dispatch);

    let store = Arc::new(
        crate::web::store::WebStore::open(
            root.join("cold-start-store.json"),
            crate::web::store::StorePolicy::default(),
        )
        .unwrap(),
    );
    store
        .replace_as_host(
            "shared/lww/settings/app",
            json!({ "_version": 1, "data": { "groupMaxHops": 2 } }),
            1_000,
        )
        .unwrap();
    let restarted = BotDispatch::with_registry_and_store(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
        None,
        store,
    )
    .unwrap();
    assert_eq!(restarted.group_max_hops(), 2);
    assert_eq!(restarted.config().group_max_hops, 2);
    restarted.resume_pending().await;
    restarted.drain().await;
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let escalated = items.list_by_group(&group.id).unwrap();
    assert_eq!(
        escalated.len(),
        1,
        "the first cold-start turn must use the saved low limit and escalate at two replies"
    );
    let ask = escalated[0].pending_ask.as_ref().expect("escalation ask");
    assert!(ask.question.contains("(limit 2)"), "{}", ask.question);
    let messages = dispatch_messages(&root, &group.id);
    assert!(messages.last().unwrap().body.contains("(limit 2)"));
}

fn dispatch_messages(root: &std::path::Path, group_id: &str) -> Vec<BotGroupMessage> {
    crate::bots::groups::Groups::open(root)
        .unwrap()
        .messages(group_id, None)
        .unwrap()
}

#[test]
fn bot_send_fused_request_replay_never_creates_a_second_item() {
    let config = DispatchConfig {
        max_hops: 1,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    let first = dispatch
        .submit_mail(
            "arch",
            request("writer", "First hop", None, None),
            1_000,
        )
        .unwrap();
    assert!(first.queued);
    let mut fused_request = request(
        "arch",
        "Fused escalation",
        None,
        Some(&first.mail.thread_id),
    );
    fused_request.request_id = Some("fuse-req-1".to_string());
    let fused = dispatch
        .submit_mail("writer", fused_request.clone(), 2_000)
        .unwrap();
    assert!(!fused.queued);
    assert_eq!(fused.mail.status, MailStatus::Nacked);
    let item_id = fused.escalated_item_id.clone().expect("fuse item");
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    assert_eq!(items.list("writer", None).unwrap().len(), 1);
    assert_eq!(items.list("writer", None).unwrap()[0].id, item_id);

    let replay = dispatch
        .submit_mail("writer", fused_request.clone(), 3_000)
        .unwrap();
    assert_eq!(replay.mail.id, fused.mail.id);
    assert!(!replay.queued);
    assert_eq!(replay.escalated_item_id.as_deref(), Some(item_id.as_str()));
    assert_eq!(
        items.list("writer", None).unwrap().len(),
        1,
        "same-request fuse replay must reuse the original item"
    );
    assert_eq!(
        dispatch.queue_store().pending_count().unwrap(),
        2,
        "the first delivery plus the hop-limit summary notice stay queued"
    );

    drop(dispatch);
    let restarted = BotDispatch::new(
        &root,
        DispatchConfig::default(),
        Arc::new(FakeDriver::new(Arc::clone(&state))),
        None,
    )
    .unwrap();
    let replay_after_restart = restarted
        .submit_mail("writer", fused_request, 4_000)
        .unwrap();
    assert_eq!(replay_after_restart.mail.id, fused.mail.id);
    assert_eq!(
        replay_after_restart.escalated_item_id.as_deref(),
        Some(item_id.as_str())
    );
    assert_eq!(items.list("writer", None).unwrap().len(), 1);
    assert_eq!(
        restarted
            .mail_store()
            .thread_messages(&first.mail.thread_id)
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_send_replay_in_a_new_turn_is_not_counted_as_fresh_delegation() {
    let config = DispatchConfig {
        max_slots: 2,
        ..DispatchConfig::default()
    };
    let (_dir, root, state, dispatch) = setup(config, true);
    let gate1 = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), gate1.clone());
        state
            .replies
            .insert("writer".into(), "turn one reply without mentions".into());
    }
    let group = dispatch
        .groups_store()
        .create(
            CreateGroupRequest {
                name: "Replay dedup crew".into(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["writer".into(), "ui".into()],
                project_ids: Vec::new(),
            },
            now_ms() - 1_000,
        )
        .unwrap();
    let send_owner = |body: &str| {
        dispatch
            .submit_group_message(
                &group.id,
                SendGroupMessageRequest {
                    body: body.into(),
                    mentions: Vec::new(),
                    item_id: None,
                },
                now_ms(),
            )
            .unwrap();
    };
    send_owner("@writer turn one");
    wait_until(|| state.lock().unwrap().started.len() == 1).await;
    let session = dispatch.state.lock().unwrap().slots[0]
        .session
        .clone()
        .unwrap();
    let input = json!({
        "to_bot_slug": "ui",
        "msg_type": "handoff",
        "subject": "Turn one delegation",
        "body": "delegated in turn one",
        "request_id": "turn-delegation-1"
    });
    let first = crate::acp::host_mcp::bot_tools::peer_send(
        &dispatch,
        "writer",
        Some((session.agent_id.0.as_str(), session.session_id.0.as_str())),
        input.clone(),
        now_ms(),
    )
    .unwrap();
    assert_eq!(first["queued"], true);
    state.lock().unwrap().block_bots.remove("writer");
    gate1.notify_one();
    dispatch.drain().await;
    assert_eq!(state.lock().unwrap().started.len(), 2);

    let gate2 = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), gate2.clone());
        state
            .replies
            .insert("writer".into(), "@ui group mention on turn two".into());
    }
    send_owner("@writer turn two");
    wait_until(|| state.lock().unwrap().started.len() == 3).await;
    let turn_two_session = dispatch
        .state
        .lock()
        .unwrap()
        .slots
        .iter()
        .find(|slot| slot.bot_slug == "writer")
        .unwrap()
        .session
        .clone()
        .unwrap();
    let replay = crate::acp::host_mcp::bot_tools::peer_send(
        &dispatch,
        "writer",
        Some((
            turn_two_session.agent_id.0.as_str(),
            turn_two_session.session_id.0.as_str(),
        )),
        input,
        now_ms(),
    )
    .unwrap();
    assert_eq!(replay["mail_id"], first["mail_id"]);
    assert_eq!(replay["queued"], true);
    state.lock().unwrap().block_bots.remove("writer");
    gate2.notify_one();
    dispatch.drain().await;
    let state = state.lock().unwrap();
    assert!(
        state
            .opened_turns
            .iter()
            .any(|(bot, _, kind)| bot == "ui" && *kind == BotSessionKind::Group),
        "a replay in turn two must not suppress turn two's real @ui group mention"
    );
    drop(state);
    let db = crate::bots::items::open_shared_db(&root).unwrap();
    let mails: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM bot_mail WHERE subject = 'Turn one delegation'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(mails, 1, "replay must not create another mail");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quota_exhaustion_reschedules_durably_and_moves_linked_item_waiting_then_in_progress() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let now = now_ms();
    let reset_at = now + 60_000;
    let item = items
        .create(
            "arch",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Quota tracked task".into(),
                done_means: "done".into(),
                description: String::new(),
                status: Some(ItemStatus::InProgress),
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                session_id: None,
                session_title: None,
                snoozed_until: None,
            },
            ItemAuthorKind::Owner,
            now,
        )
        .unwrap();
    state.lock().unwrap().fail_once.insert(
        "writer".into(),
        format!("ACP_PROVIDER_QUOTA_EXCEEDED: usage limit reached, resets_at={reset_at}"),
    );
    let mut mail = request("writer", "Quota recovery", Some(&item.id), None);
    mail.to_bot_slug = "writer".into();
    let submission = dispatch.submit_mail("arch", mail, now).unwrap();

    wait_until(|| {
        dispatch
            .queue_store()
            .queued()
            .map(|queued| queued.iter().any(|entry| entry.not_before_ms == reset_at))
            .unwrap_or(false)
    })
    .await;
    let queued = dispatch.queue_store().queued().unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(
        queued[0].not_before_ms, reset_at,
        "delayed retry timestamp persisted in bot_dispatch_queue"
    );
    assert_eq!(queued[0].status, DispatchStatus::Queued);
    let stored = dispatch.mail_store().get(&submission.mail.id).unwrap().unwrap();
    assert_eq!(
        stored.status,
        MailStatus::Queued,
        "quota exhaustion must requeue, not Auto-NACK"
    );
    let waiting = items.get("arch", &item.id).unwrap().unwrap();
    assert_eq!(waiting.item.status, ItemStatus::Waiting);
    let note = waiting.item.waiting_note.unwrap_or_default();
    assert!(note.contains("等待额度于 "), "{note}");
    assert!(note.contains("恢复后自动重启"), "{note}");

    // Simulate the reset timestamp falling due (the dispatcher's timer does
    // this in production) and let the durable queue resume the same task.
    let due_now = now_ms() - 1_000;
    let db = crate::bots::items::open_shared_db(&root).unwrap();
    db.execute(
        "UPDATE bot_dispatch_queue SET not_before_ms = ?1 WHERE mail_id = ?2",
        rusqlite::params![due_now, submission.mail.id],
    )
    .unwrap();
    drop(db);
    dispatch.drain().await;
    assert!(
        state.lock().unwrap().started.len() >= 2,
        "scheduled recovery restarted the queued task"
    );
    let resumed = items.get("arch", &item.id).unwrap().unwrap();
    assert_eq!(resumed.item.status, ItemStatus::InProgress);
    assert!(resumed.item.waiting_note.is_none());
    let final_mail = dispatch
        .mail_store()
        .get(&submission.mail.id)
        .unwrap()
        .unwrap();
    assert_ne!(final_mail.status, MailStatus::Nacked);
    assert_ne!(final_mail.status, MailStatus::Cancelled);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delayed_quota_queue_row_auto_runs_when_the_due_timer_fires() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let now = now_ms();
    let mail_id = queue_mail_without_kick(
        &dispatch,
        request("writer", "Auto due", None, None),
        now,
    );
    let db = crate::bots::items::open_shared_db(&root).unwrap();
    db.execute(
        "UPDATE bot_dispatch_queue SET not_before_ms = ?1 WHERE mail_id = ?2",
        rusqlite::params![now + 120, mail_id],
    )
    .unwrap();
    drop(db);
    dispatch.resume_pending().await;
    wait_until(|| !state.lock().unwrap().started.is_empty()).await;
    dispatch.drain().await;
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_control_dispatch_refuses_non_dispatching_bot_and_cancels_queued_task() {
    let (_dir, root, _state, dispatch) = setup(DispatchConfig::default(), true);
    let items = crate::bots::items::BotItems::open(&root).unwrap();
    let now = now_ms();
    let item = items
        .create(
            "arch",
            crate::bots::items::CreateItemRequest {
                parent_item_id: None,
                title: "Unstarted queued task".into(),
                done_means: "done".into(),
                description: String::new(),
                status: Some(ItemStatus::Planned),
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                session_id: None,
                session_title: None,
                snoozed_until: None,
            },
            ItemAuthorKind::Owner,
            now,
        )
        .unwrap();
    let mail_id = queue_mail_without_kick(
        &dispatch,
        request("writer", "Cancel me", Some(&item.id), None),
        now,
    );

    let forbidden = dispatch
        .control_dispatch(
            "ui",
            "cancel",
            Some(&mail_id),
            None,
            Some("not mine"),
            now,
        )
        .await
        .unwrap_err();
    match forbidden {
        MailError::Forbidden(detail) => {
            assert!(
                detail.contains("FORBIDDEN: only the dispatching bot (arch)"),
                "{detail}"
            );
        }
        other => panic!("expected forbidden, got {other:?}"),
    }
    assert_eq!(
        dispatch.mail_store().get(&mail_id).unwrap().unwrap().status,
        MailStatus::Queued,
        "unauthorized control must leave the queued task untouched"
    );

    let outcome = dispatch
        .control_dispatch("arch", "cancel", None, Some(&item.id), Some("duplicate"), now)
        .await
        .unwrap();
    assert_eq!(outcome.mail_id, mail_id);
    assert_eq!(outcome.status, MailStatus::Cancelled);
    assert!(!outcome.interrupted);
    assert!(outcome.queue_removed);
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);
    let cancelled = dispatch.mail_store().get(&mail_id).unwrap().unwrap();
    assert_eq!(cancelled.status, MailStatus::Cancelled);
    assert_eq!(cancelled.cancel_reason.as_deref(), Some("duplicate"));
    let item_after = items.get("arch", &item.id).unwrap().unwrap();
    assert!(item_after
        .events
        .iter()
        .any(|event| event.body.contains("duplicate")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_control_dispatch_interrupts_running_task_only_for_dispatcher() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    let gate = Arc::new(Notify::new());
    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".into());
        state.gates.insert("writer".into(), gate.clone());
        state.started_tx = Some(started_tx);
    }
    let now = now_ms();
    let submission = dispatch
        .submit_mail("arch", request("writer", "Running task", None, None), now)
        .unwrap();
    await_started_job(&mut started_rx, &submission.mail.id).await;
    wait_until(|| {
        dispatch
            .mail_store()
            .get(&submission.mail.id)
            .ok()
            .flatten()
            .is_some_and(|mail| mail.status == MailStatus::Delivered)
    })
    .await;

    let forbidden = dispatch
        .control_dispatch(
            "writer",
            "interrupt",
            Some(&submission.mail.id),
            None,
            Some("recipient cannot interrupt"),
            now,
        )
        .await
        .unwrap_err();
    assert!(matches!(forbidden, MailError::Forbidden(_)));
    assert!(
        state.lock().unwrap().interrupted.is_empty(),
        "unauthorized interrupt must not reach the driver"
    );

    let outcome = dispatch
        .control_dispatch(
            "arch",
            "interrupt",
            Some(&submission.mail.id),
            None,
            Some("stop now"),
            now,
        )
        .await
        .unwrap();
    assert!(outcome.interrupted);
    assert_eq!(outcome.status, MailStatus::Cancelled);
    assert!(outcome.target_session_id.is_some());
    assert!(
        dispatch.state.lock().unwrap().slots.is_empty(),
        "interrupt releases the concurrency slot immediately"
    );
    let interrupted = state.lock().unwrap().interrupted.clone();
    assert_eq!(interrupted.len(), 1);
    assert!(
        interrupted[0]
            .1
            .contains("已被派活方 `arch` 打断：stop now"),
        "{:?}",
        interrupted[0]
    );
    let cancelled = dispatch
        .mail_store()
        .get(&submission.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(cancelled.status, MailStatus::Cancelled);
    assert_eq!(cancelled.cancel_reason.as_deref(), Some("stop now"));
    assert_eq!(dispatch.queue_store().pending_count().unwrap(), 0);

    gate.notify_waiters();
    dispatch.drain().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_peer_dispatch_exposes_sender_parent_and_prompt_constraint() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let items = BotItems::open(&root).unwrap();
    let parent = items
        .create(
            "arch",
            CreateItemRequest {
                title: "Parent task".to_string(),
                done_means: String::new(),
                description: String::new(),
                status: None,
                snoozed_until: None,
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                session_id: None,
                session_title: None,
                group_id: None,
                parent_item_id: None,
                worktree_path: None,
                worktree_branch: None,
            },
            ItemAuthorKind::Owner,
            100,
        )
        .unwrap();
    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".to_string());
        state.gates.insert("writer".to_string(), gate.clone());
    }
    let sent = dispatch
        .submit_mail(
            "arch",
            request("writer", "Delegated child", Some(&parent.id), None),
            1_000,
        )
        .unwrap();
    wait_until(|| state.lock().unwrap().started.len() == 1).await;
    let session_id = {
        let state = state.lock().unwrap();
        state
            .opened_sessions
            .iter()
            .find(|(bot, _, _, _)| bot == "writer")
            .map(|(_, session_id, _, _)| session_id.clone())
            .expect("writer session opened")
    };
    let context = dispatch
        .active_peer_dispatch("writer", &session_id)
        .unwrap()
        .expect("delegated turn carries peer origin");
    assert_eq!(context.from_bot_slug, "arch");
    assert_eq!(context.mail_id, sent.mail.id);
    assert_eq!(context.parent_item_id, Some(parent.number));
    let prompt = state.lock().unwrap().prompts.last().cloned().unwrap();
    assert!(prompt.contains("协作约束"), "{prompt}");
    assert!(prompt.contains("needs_you"), "{prompt}");
    assert!(prompt.contains("bot_reply"), "{prompt}");
    assert!(prompt.contains("@arch"), "{prompt}");
    assert!(dispatch
        .active_peer_dispatch("writer", "not-a-session")
        .unwrap()
        .is_none());
    assert!(dispatch
        .active_peer_dispatch("arch", &session_id)
        .unwrap()
        .is_none());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
        state.gates.remove("writer");
    }
    gate.notify_one();
    dispatch.drain().await;
    assert!(dispatch
        .active_peer_dispatch("writer", &session_id)
        .unwrap()
        .is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_peer_dispatch_returns_error_when_mail_read_fails_for_active_slot() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("writer".to_string());
        state.gates.insert("writer".to_string(), gate.clone());
    }
    let sent = dispatch
        .submit_mail("arch", request("writer", "Delegated child", None, None), 1_000)
        .unwrap();
    wait_until(|| state.lock().unwrap().started.len() == 1).await;
    let session_id = {
        let state = state.lock().unwrap();
        state
            .opened_sessions
            .iter()
            .find(|(bot, _, _, _)| bot == "writer")
            .map(|(_, session_id, _, _)| session_id.clone())
            .expect("writer session opened")
    };
    let path = root.join(crate::bots::items::DB_FILE_NAME);
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute("ALTER TABLE bot_mail RENAME TO bot_mail_unreadable", [])
            .unwrap();
    }
    let error = dispatch
        .active_peer_dispatch("writer", &session_id)
        .expect_err("matched active slot with unreadable mail must not degrade to owner chat");
    assert!(error.contains("读取派单邮件"), "{error}");
    assert!(error.contains(&sent.mail.id), "{error}");
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute("ALTER TABLE bot_mail_unreadable RENAME TO bot_mail", [])
            .unwrap();
    }
    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("writer");
        state.gates.remove("writer");
    }
    gate.notify_one();
    dispatch.drain().await;
}

#[test]
fn fresh_session_retry_skips_the_stale_target_but_keeps_the_permission_origin() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    state
        .lock()
        .unwrap()
        .home_sessions
        .insert("arch".to_string(), "home-arch".to_string());
    let mut mail = BotMail {
        id: "mail-1".into(),
        from_bot_slug: "writer".into(),
        to_bot_slug: "arch".into(),
        msg_type: MailMessageType::Reply,
        subject: "Re".into(),
        body: "done".into(),
        item_id: None,
        thread_id: "thread-1".into(),
        reply_to_id: None,
        origin_session_id: Some("chat-full-access".into()),
        target_chat_mode: None,
        target_session_id: None,
        session_id: Some("stale-target".into()),
        request_id: None,
        status: MailStatus::Delivered,
        created_at: 0,
        updated_at: 0,
        worktree_path: None,
        diff_only: false,
        hop_count: 0,
        cancel_reason: None,
    };
    let turn = TurnRequest {
        job_id: mail.id.clone(),
        bot_slug: "arch".into(),
        ref_id: "thread:thread-1".into(),
        kind: BotSessionKind::Task,
        worktree_path: None,
        cwd: "/work".into(),
        project_id: None,
        prompt: "reply".into(),
        session_ref: None,
        fresh_session: false,
        origin_session_id: Some("chat-full-access".into()),
        target_session_id: Some("stale-target".into()),
        title: Some("Re".into()),
        create_home: false,
        allow_archived_target: false,
    };

    let retried = fresh_session_retry_turn(dispatch.driver.as_ref(), &turn, &mail);
    assert_eq!(retried.target_session_id.as_deref(), Some("home-arch"));
    assert_eq!(retried.ref_id, "bot_home");
    assert!(
        !retried.fresh_session,
        "an existing home chat is reused rather than opening a task chat"
    );
    assert_eq!(
        retried.origin_session_id.as_deref(),
        Some("chat-full-access"),
        "the permission source survives the retry"
    );

    // A non-receipt task keeps the origin as its permission source while its
    // stale target is dropped.
    mail.msg_type = MailMessageType::Handoff;
    let task_retry = fresh_session_retry_turn(dispatch.driver.as_ref(), &turn, &mail);
    assert_eq!(task_retry.target_session_id, None);
    assert!(task_retry.fresh_session);
    assert_eq!(
        task_retry.origin_session_id.as_deref(),
        Some("chat-full-access")
    );

    // When the receiving bot has no home chat yet, a receipt creates its home
    // chat instead of opening an independent task chat.
    state.lock().unwrap().home_sessions.remove("arch");
    mail.msg_type = MailMessageType::Nack;
    let home_retry = fresh_session_retry_turn(dispatch.driver.as_ref(), &turn, &mail);
    assert_eq!(home_retry.target_session_id, None);
    assert_eq!(home_retry.ref_id, "bot_home");
    assert!(home_retry.create_home);
    assert!(home_retry.fresh_session);
    assert_eq!(
        home_retry.origin_session_id.as_deref(),
        Some("chat-full-access")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reply_to_dispatcher_is_not_treated_as_child_task_and_allows_needs_you() {
    let (_dir, root, state, dispatch) = setup(DispatchConfig::default(), true);
    let items = BotItems::open(&root).unwrap();
    let parent = items
        .create(
            "arch",
            CreateItemRequest {
                title: "Tracked handoff".to_string(),
                done_means: String::new(),
                description: String::new(),
                status: None,
                snoozed_until: None,
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                session_id: None,
                session_title: None,
                group_id: None,
                parent_item_id: None,
                worktree_path: None,
                worktree_branch: None,
            },
            ItemAuthorKind::Owner,
            100,
        )
        .unwrap();
    let sent = dispatch
        .submit_mail(
            "arch",
            request("writer", "Delegated child", Some(&parent.id), None),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;

    let gate = Arc::new(Notify::new());
    {
        let mut state = state.lock().unwrap();
        state.block_bots.insert("arch".to_string());
        state.gates.insert("arch".to_string(), gate.clone());
    }
    let reply = dispatch
        .submit_reply("writer", &sent.mail.id, "架构Bot已签收", Some("sess-1"), 2_000)
        .unwrap();
    wait_until(|| state.lock().unwrap().started.contains(&reply.mail.id)).await;
    let arch_session = {
        let state = state.lock().unwrap();
        state
            .opened_sessions
            .iter()
            .rev()
            .find(|(bot, _, _, _)| bot == "arch")
            .map(|(_, session_id, _, _)| session_id.clone())
            .expect("arch woken for reply")
    };
    assert!(
        dispatch
            .active_peer_dispatch("arch", &arch_session)
            .unwrap()
            .is_none(),
        "a reply from a peer belongs to the original dispatcher, not a child task"
    );
    let prompt = state.lock().unwrap().prompts.last().cloned().unwrap();
    assert!(prompt.contains("原派单方"), "{prompt}");
    assert!(!prompt.contains("协作约束"), "{prompt}");
    let set = crate::acp::host_mcp::bot_tools::item_reply_with_session(
        &items,
        "arch",
        "bot_item_set",
        json!({
            "id": parent.id,
            "status": "needs_you",
            "pendingAsk": { "question": "Ship it?" }
        }),
        3_000,
        dispatch.active_peer_dispatch("arch", &arch_session).unwrap().as_ref(),
        Some(&arch_session),
    )
    .unwrap();
    assert_eq!(set["item"]["status"], json!("needs_you"));
    let detail = items.get("arch", &parent.id).unwrap().unwrap();
    assert!(detail
        .events
        .iter()
        .any(|event| event.kind == crate::bots::items::ItemEventKind::Comment
            && event.body.contains("writer 已回复：架构Bot已签收")));
    {
        let mut state = state.lock().unwrap();
        state.block_bots.remove("arch");
        state.gates.remove("arch");
    }
    gate.notify_one();
    dispatch.drain().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_not_found_rebuild_keeps_the_origin_permission_source_on_both_attempts() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut guard = state.lock().unwrap();
        guard
            .home_sessions
            .insert("arch".to_string(), "arch-home".to_string());
        guard.session_owners.insert("arch-home".into(), "arch".into());
        guard.fail_once.insert(
            "writer".to_string(),
            "Invalid params: session not found".to_string(),
        );
    }
    dispatch
        .submit_mail(
            "arch",
            request("writer", "Delegated child", None, None),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let state = state.lock().unwrap();
    let origins: Vec<_> = state
        .opened_origins
        .iter()
        .filter(|(bot, _, _)| bot == "writer")
        .map(|(_, _, origin)| origin.clone())
        .collect();
    assert_eq!(origins.len(), 2, "stale session rebuilt once");
    assert!(
        origins
            .iter()
            .all(|origin| origin.as_deref() == Some("arch-home")),
        "the permission source must survive the stale-session retry: {origins:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_not_found_delivery_rebuilds_session_and_retries_without_nack() {
    let (_dir, _root, state, dispatch) = setup(DispatchConfig::default(), true);
    {
        let mut state = state.lock().unwrap();
        state.fail_once.insert(
            "writer".to_string(),
            "Invalid params: session not found".to_string(),
        );
    }
    let sent = dispatch
        .submit_mail(
            "arch",
            request("writer", "Delegated child", None, None),
            1_000,
        )
        .unwrap();
    dispatch.drain().await;
    let state = state.lock().unwrap();
    let opened: Vec<_> = state
        .opened_sessions
        .iter()
        .filter(|(bot, _, _, _)| bot == "writer")
        .map(|(_, session_id, _, _)| session_id.clone())
        .collect();
    assert_eq!(opened.len(), 2, "stale session rebuilt: {opened:?}");
    assert_ne!(opened[0], opened[1], "retry must create a new session id");
    assert_eq!(
        state
            .started
            .iter()
            .filter(|id| **id == sent.mail.id)
            .count(),
        2,
        "delivery retried once"
    );
    assert!(
        state
            .released
            .iter()
            .any(|released| released == &format!("writer:{}", opened[0])),
        "stale session released: {:?}",
        state.released
    );
    let stored = dispatch
        .mail_store()
        .get(&sent.mail.id)
        .unwrap()
        .unwrap();
    assert_eq!(stored.status, MailStatus::Delivered);
    assert_eq!(stored.session_id.as_deref(), Some(opened[1].as_str()));
    let thread = dispatch
        .mail_store()
        .thread_messages(&sent.mail.thread_id)
        .unwrap();
    assert!(
        !thread
            .iter()
            .any(|mail| mail.msg_type == MailMessageType::Nack),
        "recovered delivery must not emit an Auto-NACK: {thread:?}"
    );
}
