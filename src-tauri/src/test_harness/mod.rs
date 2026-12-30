//! Reusable headless cross-feature integration test harness (Item 226A).
//!
//! The harness replaces only the external, uncontrollable boundary — the ACP
//! subprocess / LLM provider — with a programmable in-process fake agent. All
//! production state sources and services remain real:
//!
//! - bots (`Bots`, `SessionPackage`), bot items and the shared SQLite database
//!   (full `open_shared_db` migrations, temp app-data directory);
//! - routing pools (`ModelPools`), shared cooldown (`ProviderCooldownStore`),
//!   failure planning (`routing::failure`) and per-session bindings
//!   (`SessionBindings`);
//! - `BotDispatch` + `AcpBotDriver` + `AcpManager` lifecycle and session
//!   persistence (`SessionPersistence`);
//! - deterministic clock (`now_ms` / `advance_ms`) for cooldown assertions.
//!
//! Visibility: compiled under `cfg(test)` for in-crate unit tests and under the
//! opt-in `test-harness` Cargo feature for external `tests/` integration tests.
//! Shipping builds never enable it, so it adds nothing to production binaries.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use agent_client_protocol::schema::v1::{ContentBlock, StopReason, TextContent};
use parking_lot::Mutex;

use crate::acp::config::{AgentConfig, AgentId, SessionId};
use crate::acp::manager::SessionCreationContext;
use crate::acp::session_persistence::{BotSessionKind, SessionPersistence};
use crate::acp::AcpManager;
use crate::bots::dispatch::{
    AcpBotDriver, BotDispatch, BotDriver, DispatchConfig, TurnOutcome, TurnRequest,
};
use crate::bots::items::{
    BotItems, CreateItemRequest, ItemAsk, ItemAuthorKind, ItemStatus, SetStatusRequest,
};
use crate::bots::mail::{MailMessageType, SendMailRequest};
use crate::bots::{BotView, Bots, EngineBinding, EngineKind, SaveBotRequest, SessionPackage};
use crate::routing::{
    classify_failure, failure, resolve_effective_slot, CreateModelPoolRequest, FailurePlan,
    ModelPool, ModelPoolRetryPolicy, ModelPoolSlot, ModelPools, ProviderCooldown,
    ProviderCooldownStore, RoutingError, SessionActiveBinding, SessionBindings, AUTO_POOL_ID,
};
use crate::web::sink::{AcpEvent, EventSink};

pub use crate::acp::manager::harness::{
    HarnessAcpSnapshot, HarnessAgent, HarnessAgentScript, HarnessNewSession, HarnessTurn,
    HARNESS_CONFIG_PREFIX,
};

static HARNESS_LAUNCH_CONFIGS: LazyLock<Mutex<HashMap<String, AgentConfig>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Launch config registered by [`TestHarness::install_agent`], used by
/// `AcpBotDriver::launch_config` in place of the orchestrator agent registry.
#[must_use]
pub fn lookup_harness_launch_config(agent_key: &str) -> Option<AgentConfig> {
    HARNESS_LAUNCH_CONFIGS.lock().get(agent_key).cloned()
}

fn harness_agent_config(agent_key: &str) -> AgentConfig {
    AgentConfig {
        config_id: Some(format!("{HARNESS_CONFIG_PREFIX}{agent_key}")),
        name: format!("Harness {agent_key}"),
        command: "troupe-test-harness-acp".to_string(),
        args: Vec::new(),
        env: HashMap::new(),
        allow_terminal: false,
    }
}

/// In-memory recording event sink: a non-mocking observer at the real
/// `EventSink` boundary (replaces the WS/desktop transport, never the event
/// bus itself).
#[derive(Clone, Default)]
pub struct RecordingSink {
    events: Arc<Mutex<Vec<AcpEvent>>>,
}

impl RecordingSink {
    #[must_use]
    pub fn events(&self) -> Vec<AcpEvent> {
        self.events.lock().clone()
    }

    #[must_use]
    pub fn events_for_session(&self, session_id: &str) -> Vec<AcpEvent> {
        self.events
            .lock()
            .iter()
            .filter(|event| event.sid.as_deref() == Some(session_id))
            .cloned()
            .collect()
    }

    #[must_use]
    pub fn count_type(&self, type_: &str) -> usize {
        self.events
            .lock()
            .iter()
            .filter(|event| event.type_ == type_)
            .count()
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &AcpEvent) {
        self.events.lock().push(event.clone());
    }
}

/// Temp app-data directory with best-effort cleanup on drop.
struct HarnessDir {
    path: PathBuf,
}

impl HarnessDir {
    fn new() -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!(
            "troupe-test-harness-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).map_err(|error| {
            format!(
                "could not create harness data dir {}: {error}",
                path.display()
            )
        })?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for HarnessDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// One active bot chat session with its persisted routing binding snapshot.
#[derive(Debug, Clone)]
pub struct ChatSession {
    pub session_id: SessionId,
    pub agent_id: AgentId,
    pub binding: SessionActiveBinding,
    pub cwd: String,
}

/// One route attempt inside [`TestHarness::run_bot_task`].
#[derive(Debug, Clone)]
pub struct BotTaskAttempt {
    pub slot_id: Option<String>,
    pub account_key: Option<String>,
    pub agent_id: String,
    pub session_id: String,
    pub completed: bool,
    pub failure: Option<String>,
}

/// Result of a task run that may have switched slots after a provider failure.
#[derive(Debug, Clone)]
pub struct BotTaskResult {
    pub bot_slug: String,
    pub pool_id: String,
    pub binding: SessionActiveBinding,
    pub attempts: Vec<BotTaskAttempt>,
}

/// Deterministic headless harness over real stores, managers and SQLite.
pub struct TestHarness {
    _dir: HarnessDir,
    data_dir: PathBuf,
    bots: Bots,
    pools: ModelPools,
    bindings: SessionBindings,
    persistence: Arc<SessionPersistence>,
    events: Arc<RecordingSink>,
    acp: Arc<AcpManager>,
    clock_ms: Mutex<i64>,
    prefix: String,
}

impl TestHarness {
    /// Build a fresh harness in an isolated temp app-data directory, running
    /// the real startup migrations and full shared SQLite schema migrations.
    pub async fn new() -> Result<Self, String> {
        let dir = HarnessDir::new()?;
        let data_dir = dir.path().to_path_buf();

        // Real settings-migration entry point (desktop/server startup path).
        let migration_manager = crate::migrations::MigrationManager::in_dir(&data_dir);
        crate::migrations::register_default_migrations(&migration_manager);
        crate::migrations::run_startup_migrations(&migration_manager)?;

        // Real shared SQLite schema: opening BotItems runs every migration in
        // `bots::items::store::MIGRATIONS` against `<data_dir>/bot_items.sqlite`.
        let items = BotItems::open(&data_dir).map_err(|error| error.to_string())?;
        drop(items);

        let persistence = SessionPersistence::open(data_dir.join("sessions"))
            .await
            .map_err(|error| error.to_string())?;
        let events = Arc::new(RecordingSink::default());
        let acp = Arc::new(AcpManager::with_persistence(
            vec![events.clone() as Arc<dyn EventSink>],
            Arc::clone(&persistence),
        ));

        Ok(Self {
            _dir: dir,
            data_dir: data_dir.clone(),
            bots: Bots::new(&data_dir),
            pools: ModelPools::new(&data_dir),
            bindings: SessionBindings::new(&data_dir),
            persistence,
            events,
            acp,
            clock_ms: Mutex::new(1_700_000_000_000),
            prefix: uuid::Uuid::new_v4().simple().to_string()[..8].to_string(),
        })
    }

    #[must_use]
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    #[must_use]
    pub fn acp(&self) -> &Arc<AcpManager> {
        &self.acp
    }

    #[must_use]
    pub fn persistence(&self) -> &Arc<SessionPersistence> {
        &self.persistence
    }

    #[must_use]
    pub fn events(&self) -> &Arc<RecordingSink> {
        &self.events
    }

    #[must_use]
    pub fn bots(&self) -> &Bots {
        &self.bots
    }

    #[must_use]
    pub fn pools(&self) -> &ModelPools {
        &self.pools
    }

    #[must_use]
    pub fn bindings(&self) -> &SessionBindings {
        &self.bindings
    }

    #[must_use]
    pub fn now_ms(&self) -> i64 {
        *self.clock_ms.lock()
    }

    /// Advance the harness's deterministic clock by `delta_ms`.
    pub fn advance_ms(&self, delta_ms: i64) -> i64 {
        let mut clock = self.clock_ms.lock();
        *clock = clock.saturating_add(delta_ms);
        *clock
    }

    #[must_use]
    pub fn unique_agent_key(&self, label: &str) -> String {
        format!("harness-{}-{label}", self.prefix)
    }

    #[must_use]
    pub fn agent_config(&self, agent_key: &str) -> AgentConfig {
        harness_agent_config(agent_key)
    }

    /// Install one programmable fake ACP agent and register its synthetic
    /// launch config for `AcpBotDriver` / `AcpManager::spawn`.
    pub fn install_agent(&self, agent_key: &str, script: HarnessAgentScript) -> HarnessAgent {
        HARNESS_LAUNCH_CONFIGS
            .lock()
            .insert(agent_key.to_string(), harness_agent_config(agent_key));
        let agent_id = AgentId(agent_key.to_string());
        crate::acp::manager::harness::install_agent(self.acp.as_ref(), agent_id, script)
    }

    /// Make the next spawn of `agent_key` fail (initialize-stage failure).
    pub fn fail_next_spawn(&self, agent_key: &str, message: &str) {
        crate::acp::manager::harness::fail_next_spawn(
            &format!("{HARNESS_CONFIG_PREFIX}{agent_key}"),
            message,
        );
    }

    /// Deterministic wait for a fake agent's loop to observe `Shutdown`.
    pub async fn wait_agent_shutdown(&self, agent: &HarnessAgent) -> bool {
        crate::acp::manager::harness::wait_for_shutdown(agent).await
    }

    #[must_use]
    pub fn acp_snapshot(&self) -> HarnessAcpSnapshot {
        crate::acp::manager::harness::snapshot(self.acp.as_ref())
    }

    /// Open the real shared-SQLite cooldown store against the harness dir.
    pub fn cooldown_store(&self) -> Result<ProviderCooldownStore, RoutingError> {
        ProviderCooldownStore::open(&self.data_dir)
    }

    /// Open the real bot-items store against the harness dir.
    pub fn items(&self) -> Result<BotItems, String> {
        BotItems::open(&self.data_dir).map_err(|error| error.to_string())
    }

    fn save_request(
        slug: Option<String>,
        name: &str,
        binding: EngineBinding,
        enabled: bool,
        template_id: Option<String>,
        default_working_dir: Option<String>,
    ) -> SaveBotRequest {
        SaveBotRequest {
            slug,
            name: name.to_string(),
            avatar: None,
            engine_binding: binding,
            memory_mode: Default::default(),
            include_user_md: true,
            mcp_mode: Default::default(),
            mcp_server_ids: Vec::new(),
            skill_mode: Default::default(),
            skill_names: Vec::new(),
            permission_bias: Default::default(),
            extra_args: Vec::new(),
            template_id,
            default_working_dir,
            enabled,
        }
    }

    /// Create a bot through the real `Bots` store (slug derived from `name`).
    pub fn create_bot(&self, name: &str, binding: EngineBinding) -> Result<BotView, String> {
        self.bots
            .save(Self::save_request(None, name, binding, true, None, None))
            .map_err(|error| error.to_string())
    }

    /// Change a bot's default engine/routing binding through the real store,
    /// leaving its authored files and other settings intact.
    pub fn update_bot_binding(
        &self,
        slug: &str,
        binding: EngineBinding,
    ) -> Result<BotView, String> {
        let current = self.bots.get(slug).map_err(|error| error.to_string())?;
        let meta = current.meta;
        self.bots
            .save(SaveBotRequest {
                slug: Some(meta.slug.clone()),
                name: meta.name.clone(),
                avatar: meta.avatar.clone(),
                engine_binding: binding,
                memory_mode: meta.memory_mode,
                include_user_md: meta.include_user_md,
                mcp_mode: meta.mcp_mode,
                mcp_server_ids: meta.mcp_server_ids.clone(),
                skill_mode: meta.skill_mode,
                skill_names: meta.skill_names.clone(),
                permission_bias: meta.permission_bias,
                extra_args: meta.extra_args.clone(),
                template_id: meta.template_id.clone(),
                default_working_dir: meta.default_working_dir.clone(),
                enabled: meta.enabled,
            })
            .map_err(|error| error.to_string())
    }

    /// Create a custom routing pool through the real `ModelPools` store.
    pub fn create_pool(
        &self,
        name: &str,
        entries: Vec<ModelPoolSlot>,
        retry_policy: ModelPoolRetryPolicy,
    ) -> Result<ModelPool, String> {
        self.pools
            .create(CreateModelPoolRequest {
                id: None,
                name: name.to_string(),
                entries,
                retry_policy,
            })
            .map_err(|error| error.to_string())
    }

    fn binding_from_slot(pool_id: &str, slot: &ModelPoolSlot) -> SessionActiveBinding {
        SessionActiveBinding {
            account_id: Some(slot.account_key().to_string()),
            agent_id: slot.agent_id.clone(),
            model_id: Some(slot.model_id.clone()),
            thinking_level: slot.thinking_level.clone(),
            pool_id: Some(pool_id.to_string()),
        }
    }

    fn binding_from_engine_binding(binding: &EngineBinding) -> SessionActiveBinding {
        SessionActiveBinding {
            account_id: binding.account_id.clone(),
            agent_id: binding.agent_id.clone().unwrap_or_default(),
            model_id: binding.model.clone(),
            thinking_level: binding.thought_level.clone(),
            pool_id: (!binding.is_auto_pool()).then(|| binding.effective_pool_id().to_string()),
        }
    }

    /// Resolve the effective slot/binding for a bot's current default binding.
    pub fn resolve_bot_binding(
        &self,
        binding: &EngineBinding,
    ) -> Result<(SessionActiveBinding, Option<String>), RoutingError> {
        if binding.is_auto_pool() {
            return Ok((Self::binding_from_engine_binding(binding), None));
        }
        let pool_id = binding.effective_pool_id();
        let pool = self
            .pools
            .get(pool_id)?
            .ok_or_else(|| RoutingError::not_found(format!("Unknown routing pool {pool_id:?}")))?;
        let snapshot = self.cooldown_store()?.snapshot()?;
        let slot = resolve_effective_slot(&pool, &snapshot, self.now_ms())?;
        Ok((
            Self::binding_from_slot(pool_id, slot),
            Some(slot.id.clone()),
        ))
    }

    /// Resolve the first routable slot of a custom pool at the harness clock.
    pub fn resolve_route(&self, pool_id: &str) -> Result<ModelPoolSlot, RoutingError> {
        let pool = self
            .pools
            .get(pool_id)?
            .ok_or_else(|| RoutingError::not_found(format!("Unknown routing pool {pool_id:?}")))?;
        let snapshot = self.cooldown_store()?.snapshot()?;
        resolve_effective_slot(&pool, &snapshot, self.now_ms()).cloned()
    }

    fn package_with_binding(
        package: &SessionPackage,
        binding: &SessionActiveBinding,
        pool_id: &str,
    ) -> SessionPackage {
        let mut package = package.clone();
        package.engine_binding = EngineBinding {
            kind: EngineKind::Acp,
            agent_id: Some(binding.agent_id.clone()),
            provider_id: None,
            model: binding.model_id.clone(),
            thought_level: binding.thinking_level.clone(),
            pool_id: if pool_id == AUTO_POOL_ID {
                None
            } else {
                Some(pool_id.to_string())
            },
            account_id: binding.account_id.clone(),
        };
        package
    }

    fn working_dir(package: &SessionPackage) -> Result<String, String> {
        let cwd = package
            .default_working_dir
            .clone()
            .filter(|dir| !dir.trim().is_empty())
            .unwrap_or_else(|| package.bot_dir.to_string_lossy().to_string());
        std::fs::create_dir_all(&cwd)
            .map_err(|error| format!("could not create harness workspace {cwd}: {error}"))?;
        Ok(cwd)
    }

    /// Start a new chat session for `bot_slug` on the real `AcpManager`,
    /// resolving its routing binding from the bot's *current* defaults and
    /// persisting that snapshot in `SessionBindings`.
    pub async fn start_chat_session(&self, bot_slug: &str) -> Result<ChatSession, String> {
        let view = self.bots.get(bot_slug).map_err(|error| error.to_string())?;
        let (binding, _slot_id) = self
            .resolve_bot_binding(&view.meta.engine_binding)
            .map_err(|error| error.to_string())?;
        if binding.agent_id.trim().is_empty() {
            return Err("harness chat sessions require an installed ACP agent".to_string());
        }
        let package = self
            .bots
            .session_package(bot_slug)
            .map_err(|error| error.to_string())?;
        let pool_id = view.meta.engine_binding.effective_pool_id().to_string();
        let package = Self::package_with_binding(&package, &binding, &pool_id);
        let cwd = Self::working_dir(&package)?;
        let expected_agent = AgentId(binding.agent_id.clone());
        let outcome = self
            .acp
            .new_session_with_context(
                &expected_agent,
                cwd.clone(),
                Vec::new(),
                SessionCreationContext {
                    bot: Some(package),
                    bot_session_kind: Some(BotSessionKind::Chat),
                    ..SessionCreationContext::default()
                },
            )
            .await?;
        let agent_id = outcome.agent_id.unwrap_or(expected_agent);
        self.bindings
            .set(&outcome.session_id.0, binding.clone())
            .map_err(|error| error.to_string())?;
        Ok(ChatSession {
            session_id: outcome.session_id,
            agent_id,
            binding,
            cwd,
        })
    }

    async fn send_prompt(
        &self,
        agent_id: &AgentId,
        session_id: &SessionId,
        prompt: &str,
    ) -> Result<StopReason, String> {
        let content = vec![ContentBlock::Text(TextContent::new(prompt.to_string()))];
        let started = self
            .acp
            .start_prompt(agent_id, session_id.clone(), content, None, None)
            .await?;
        self.acp.wait_prompt(started).await
    }

    /// Run one conversation turn on an existing chat session.
    pub async fn chat_turn(
        &self,
        session: &ChatSession,
        prompt: &str,
    ) -> Result<StopReason, String> {
        self.send_prompt(&session.agent_id, &session.session_id, prompt)
            .await
    }

    /// Continue a historical session using only its persisted binding (the
    /// binding store is the source of truth, mirroring a reopened chat).
    pub async fn resume_chat(&self, session_id: &str, prompt: &str) -> Result<StopReason, String> {
        let binding = self
            .bindings
            .get(session_id)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| format!("no persisted binding for session {session_id}"))?;
        if binding.agent_id.trim().is_empty() {
            return Err(format!(
                "persisted binding for session {session_id} has no agent"
            ));
        }
        self.send_prompt(
            &AgentId(binding.agent_id),
            &SessionId(session_id.to_string()),
            prompt,
        )
        .await
    }

    /// Execute one bot task through the real `AcpBotDriver` / `AcpManager`
    /// lifecycle, resolving the bot's pool against the shared cooldown table
    /// and following the real `routing::failure::record_and_plan` decision.
    /// A `Switch` plan retries the same task on the next slot in the same run;
    /// `ConfirmSwitch` is returned as `ROUTE_CONFIRM_REQUIRED` (never silent);
    /// an empty pool returns the structured `POOL_EXHAUSTED` error.
    pub async fn run_bot_task(
        &self,
        bot_slug: &str,
        prompt: &str,
    ) -> Result<BotTaskResult, String> {
        let view = self.bots.get(bot_slug).map_err(|error| error.to_string())?;
        let pool_id = view.meta.engine_binding.effective_pool_id().to_string();
        let base_package = self
            .bots
            .session_package(bot_slug)
            .map_err(|error| error.to_string())?;
        let cwd = Self::working_dir(&base_package)?;
        let mut attempts = Vec::new();
        let max_attempts = 8usize;

        for attempt_index in 0..max_attempts {
            let now = self.now_ms();
            let (binding, slot_id, account_key) = if pool_id == AUTO_POOL_ID {
                let binding = Self::binding_from_engine_binding(&view.meta.engine_binding);
                let account = binding.account_id.clone();
                (binding, None, account)
            } else {
                let pool = self
                    .pools
                    .get(&pool_id)
                    .map_err(|error| error.to_string())?
                    .ok_or_else(|| {
                        RoutingError::not_found(format!("Unknown routing pool {pool_id:?}"))
                            .to_string()
                    })?;
                let snapshot = self
                    .cooldown_store()
                    .map_err(|error| error.to_string())?
                    .snapshot()
                    .map_err(|error| error.to_string())?;
                let slot = resolve_effective_slot(&pool, &snapshot, now)
                    .map_err(|error| error.to_string())?;
                (
                    Self::binding_from_slot(&pool_id, slot),
                    Some(slot.id.clone()),
                    Some(slot.account_key().to_string()),
                )
            };

            let package = Self::package_with_binding(&base_package, &binding, &pool_id);
            let driver = AcpBotDriver::new(Arc::clone(&self.acp), self.data_dir.clone());
            let turn = TurnRequest {
                job_id: format!("harness-job-{}", uuid::Uuid::new_v4()),
                bot_slug: bot_slug.to_string(),
                ref_id: format!("task:{}", uuid::Uuid::new_v4()),
                kind: BotSessionKind::Task,
                worktree_path: None,
                cwd: cwd.clone(),
                project_id: None,
                prompt: prompt.to_string(),
                session_ref: None,
                fresh_session: false,
                origin_session_id: None,
                target_session_id: None,
                title: Some(format!("Harness task {}", attempt_index + 1)),
                create_home: false,
                allow_archived_target: false,
            };
            let opened = tokio::time::timeout(
                Duration::from_secs(5),
                driver.open_task_session(bot_slug, &package, &turn),
            )
            .await
            .map_err(|_| "open_task_session timed out".to_string())??;
            let outcome = tokio::time::timeout(
                Duration::from_secs(5),
                driver.deliver(&opened, &package, &turn),
            )
            .await
            .map_err(|_| "deliver timed out".to_string())?;
            let session_id = opened.session_id.0.clone();
            let agent_id = binding.agent_id.clone();

            match outcome {
                TurnOutcome::Completed { .. } => {
                    self.bindings
                        .set(&session_id, binding.clone())
                        .map_err(|error| error.to_string())?;
                    attempts.push(BotTaskAttempt {
                        slot_id,
                        account_key,
                        agent_id,
                        session_id,
                        completed: true,
                        failure: None,
                    });
                    return Ok(BotTaskResult {
                        bot_slug: bot_slug.to_string(),
                        pool_id,
                        binding,
                        attempts,
                    });
                }
                TurnOutcome::Paused(reason) => {
                    driver.release(&opened).await;
                    attempts.push(BotTaskAttempt {
                        slot_id,
                        account_key,
                        agent_id,
                        session_id,
                        completed: false,
                        failure: Some(reason.clone()),
                    });
                    return Err(format!("TASK_PAUSED: {reason}"));
                }
                TurnOutcome::Failed(reason) | TurnOutcome::TimedOut(reason) => {
                    driver.release(&opened).await;
                    attempts.push(BotTaskAttempt {
                        slot_id,
                        account_key: account_key.clone(),
                        agent_id,
                        session_id,
                        completed: false,
                        failure: Some(reason.clone()),
                    });
                    if pool_id == AUTO_POOL_ID {
                        return Err(format!("TASK_FAILED: {reason}"));
                    }
                    let class = classify_failure(&reason, None);
                    let store = self.cooldown_store().map_err(|error| error.to_string())?;
                    let plan = failure::record_and_plan(
                        &self.pools,
                        &store,
                        &pool_id,
                        account_key.as_deref(),
                        class,
                        now,
                        false,
                    )
                    .map_err(|error| error.to_string())?;
                    match plan {
                        FailurePlan::Switch { .. } => continue,
                        FailurePlan::ConfirmSwitch { slot, .. } => {
                            return Err(format!(
                                "ROUTE_CONFIRM_REQUIRED: slot {} requires confirmation",
                                slot.id
                            ))
                        }
                        FailurePlan::Exhausted { pool_id, .. } => {
                            return Err(RoutingError::pool_exhausted(&pool_id).to_string())
                        }
                        FailurePlan::RetrySame { .. } | FailurePlan::ReportOnly { .. } => {
                            return Err(format!("TASK_FAILED: {reason}"))
                        }
                    }
                }
            }
        }
        Err("TASK_FAILED: too many route attempts".to_string())
    }

    /// Build a real `BotDispatch` wired to the harness `AcpManager` and a
    /// harness `AcpBotDriver` (no relay/registry dependency).
    pub fn dispatch(&self) -> Result<Arc<BotDispatch>, String> {
        let driver = Arc::new(AcpBotDriver::new(
            Arc::clone(&self.acp),
            self.data_dir.clone(),
        ));
        BotDispatch::new_for_harness(&self.data_dir, DispatchConfig::default(), driver)
            .map_err(|error| error.to_string())
    }

    /// Create a real bot item linked to a background task.
    pub fn create_item(
        &self,
        bot_slug: &str,
        title: &str,
    ) -> Result<crate::bots::items::BotItem, String> {
        self.items()?
            .create(
                bot_slug,
                CreateItemRequest {
                    title: title.to_string(),
                    done_means: String::new(),
                    description: String::new(),
                    status: Some(ItemStatus::InProgress),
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
                self.now_ms(),
            )
            .map_err(|error| error.to_string())
    }

    /// Submit a peer-mail task from `arch` to `to_bot_slug` through the real
    /// dispatcher.
    pub fn submit_task_mail(
        &self,
        dispatch: &Arc<BotDispatch>,
        from_bot_slug: &str,
        to_bot_slug: &str,
        item_id: &str,
        subject: &str,
    ) -> Result<crate::bots::mail::BotMail, String> {
        dispatch
            .submit_mail(
                from_bot_slug,
                SendMailRequest {
                    to_bot_slug: to_bot_slug.to_string(),
                    msg_type: MailMessageType::Handoff,
                    subject: subject.to_string(),
                    body: format!("Harness task: {subject}"),
                    item_id: Some(item_id.to_string()),
                    thread_id: None,
                    worktree_path: None,
                    diff_only: false,
                    chat: None,
                    request_id: None,
                },
                self.now_ms(),
            )
            .map(|submission| submission.mail)
            .map_err(|error| error.to_string())
    }

    /// Escalate an item to `needs_you` through the real `BotItems` store.
    pub fn mark_item_needs_you(
        &self,
        bot_slug: &str,
        item_id: &str,
        question: &str,
    ) -> Result<crate::bots::items::BotItemDetail, String> {
        self.items()?
            .set_status(
                bot_slug,
                item_id,
                SetStatusRequest {
                    status: ItemStatus::NeedsYou,
                    waiting_note: Some("manual test ask".to_string()),
                    pending_ask: Some(ItemAsk {
                        question: question.to_string(),
                        options: vec!["Confirm".to_string(), "Stop".to_string()],
                        recommended: Some(0),
                    }),
                    group_id: None,
                    worktree_path: None,
                    worktree_branch: None,
                    cancel_reason: None,
                    comment: None,
                    snoozed_until: None,
                },
                ItemAuthorKind::Owner,
                self.now_ms(),
            )
            .map_err(|error| error.to_string())
    }

    /// Record a cooldown/paused row through the real shared-SQLite store.
    pub fn set_cooldown_paused(
        &self,
        account_key: &str,
        reason: Option<&str>,
    ) -> Result<ProviderCooldown, String> {
        self.cooldown_store()
            .and_then(|store| store.pause(account_key, reason, self.now_ms()))
            .map_err(|error| error.to_string())
    }

    /// Manually clear a cooldown/pause through the real store.
    pub fn resume_cooldown(&self, account_key: &str) -> Result<ProviderCooldown, String> {
        self.cooldown_store()
            .and_then(|store| store.resume(account_key, self.now_ms()))
            .map_err(|error| error.to_string())
    }

    /// Read one cooldown row through a freshly reopened real store.
    pub fn cooldown_row(&self, account_key: &str) -> Result<Option<ProviderCooldown>, String> {
        self.cooldown_store()
            .and_then(|store| store.get(account_key))
            .map_err(|error| error.to_string())
    }

    /// Flush/kill live ACP agents and persistence writers; call at test end.
    pub async fn shutdown(&self) {
        let _ = self.acp.kill_all_checked().await;
        let _ = self.persistence.shutdown().await;
    }
}

#[cfg(test)]
#[path = "journey_tests.rs"]
mod journey_tests;

#[cfg(test)]
#[path = "account_availability_tests.rs"]
mod account_availability_tests;

#[path = "home_tests.rs"]
mod home_tests;

#[path = "hotswitch_tests.rs"]
mod hotswitch_tests;
