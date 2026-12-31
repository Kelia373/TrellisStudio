//! Item #264 P1-3: temporary (ephemeral) sessions never write SessionBindings
//! at create time; promotion is the single atomic entry that persists the
//! route binding, any failure rolls back and stays temporary, disposal clears
//! all residue, and historical orphan bindings get a conservative cleanup.

use std::sync::Arc;

use super::*;
use crate::acp::AgentId;
use crate::bots::EngineKind;
use crate::routing::{ModelPoolRetryPolicy, ModelPoolSlot, SessionActiveBinding};

fn slot(account: &str, agent_key: &str, model: &str) -> ModelPoolSlot {
    ModelPoolSlot {
        id: String::new(),
        account_id: account.to_string(),
        agent_id: agent_key.to_string(),
        model_id: model.to_string(),
        thinking_level: None,
        enabled: true,
        require_confirm: false,
    }
}

fn retry_policy() -> ModelPoolRetryPolicy {
    ModelPoolRetryPolicy {
        transient_retries: 1,
        backoff_ms: 10,
        cooldown_secs: 60,
    }
}

fn bot_binding(pool_id: &str, account: &str, agent_key: &str, model: &str) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_key.to_string()),
        provider_id: None,
        model: Some(model.to_string()),
        thought_level: None,
        pool_id: Some(pool_id.to_string()),
        account_id: Some(account.to_string()),
    }
}

async fn create_ephemeral(
    harness: &TestHarness,
    cwd: &str,
    agent_key: &str,
) -> (crate::web::ws::WsReply, Option<String>, Option<AgentId>) {
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        format!("create-{}", uuid::Uuid::new_v4().simple()),
        &serde_json::json!({
            "agentId": agent_key,
            "cwd": cwd,
            "botSlug": "writer",
            "ephemeral": true,
            "promotable": true
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    let session_id = reply
        .payload
        .as_ref()
        .and_then(|value| value.get("sessionId"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let agent_id = reply
        .payload
        .as_ref()
        .and_then(|value| value.get("agentId"))
        .and_then(serde_json::Value::as_str)
        .map(|id| AgentId(id.to_string()));
    (reply, session_id, agent_id)
}

/// Scenario 4: create (non-hot-switch) ephemeral with a routing decision ->
/// no disk binding; branch A disposal clears runtime/binding/MCP and leaves
/// the existing formal binding untouched; branch B failed promotion rolls
/// back and stays temporary; branch C successful promotion persists the
/// binding and survives a host restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ephemeral_create_never_persists_binding_and_promote_is_atomic() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("ephemeral-route");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Pool",
            vec![slot("acct-a", &agent_key, "model-a")],
            retry_policy(),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool.id, "acct-a", &agent_key, "model-a"),
        )
        .expect("bot");
    let cwd = harness
        .bots()
        .get("writer")
        .expect("bot view")
        .folder_path;
    std::fs::create_dir_all(&cwd).expect("bot folder");

    // Existing formal session + persisted binding: must never be disturbed.
    let formal = harness.start_chat_session("writer").await.expect("formal");
    let formal_binding = harness
        .bindings()
        .get(&formal.session_id.0)
        .expect("binding read")
        .expect("formal binding");
    assert_eq!(harness.bindings().list().expect("list").len(), 1);

    // 1. Ordinary ephemeral create with a host route decision.
    let (reply, temp_one_id, temp_one_agent) = create_ephemeral(&harness, &cwd, &agent_key).await;
    assert!(reply.ok, "ephemeral create: {reply:?}");
    let temp_one_id = temp_one_id.expect("session id");
    let temp_one_agent = temp_one_agent.expect("agent id");
    assert!(
        reply
            .payload
            .as_ref()
            .and_then(|payload| payload.get("sessionBinding"))
            .is_some(),
        "create returns the in-memory binding for the renderer mirror"
    );
    assert!(
        !harness
            .bindings()
            .list()
            .expect("list")
            .contains_key(&temp_one_id),
        "ephemeral create must not write SessionBindings to disk"
    );
    assert_eq!(harness.bindings().list().expect("list").len(), 1);
    assert!(
        !harness
            .acp()
            .plan_tokens_bound_to_for_test(&temp_one_id)
            .is_empty(),
        "promotable temp session has a plan-MCP registration"
    );

    // Branch A: dispose clears runtime, memory binding and plan-MCP; formal
    // binding stays exactly as before.
    harness
        .acp()
        .dispose_ephemeral_session(&temp_one_agent, SessionId(temp_one_id.clone()))
        .await
        .expect("dispose temp one");
    assert!(agent.disposed_sessions().contains(&temp_one_id));
    assert!(
        harness
            .acp()
            .plan_tokens_bound_to_for_test(&temp_one_id)
            .is_empty(),
        "dispose unregisters the plan-MCP session"
    );
    assert!(
        !harness
            .acp()
            .owns_session(&temp_one_agent, SessionId(temp_one_id.clone()))
            .await
            .expect("ownership")
    );
    assert!(
        !harness
            .bindings()
            .list()
            .expect("list")
            .contains_key(&temp_one_id),
        "disposed ephemeral never leaves a binding"
    );
    assert_eq!(
        harness
            .bindings()
            .get(&formal.session_id.0)
            .expect("read")
            .as_ref(),
        Some(&formal_binding),
        "existing formal binding is untouched"
    );

    // Branch B: promotion binding write fails -> rollback, still ephemeral.
    let (reply, temp_two_id, temp_two_agent) = create_ephemeral(&harness, &cwd, &agent_key).await;
    assert!(reply.ok, "second ephemeral create: {reply:?}");
    let temp_two_id = temp_two_id.expect("session id");
    let temp_two_agent = temp_two_agent.expect("agent id");
    let expected_binding = SessionActiveBinding {
        account_id: Some("acct-a".to_string()),
        agent_id: agent_key.clone(),
        model_id: Some("model-a".to_string()),
        thinking_level: None,
        pool_id: (pool.id != crate::routing::AUTO_POOL_ID).then(|| pool.id.clone()),
    };
    harness.fail_next_binding_write(&temp_two_id);
    let failed = harness
        .acp()
        .promote_session_with_commit(
            &temp_two_agent,
            SessionId(temp_two_id.clone()),
            None,
            None,
        )
        .await;
    assert!(failed.is_err(), "binding write failure must fail promotion");
    assert!(
        harness.persistence().metadata(&temp_two_id).is_err(),
        "registration rolled back with the binding failure"
    );
    assert!(
        !harness
            .bindings()
            .list()
            .expect("list")
            .contains_key(&temp_two_id),
        "failed promotion leaves no durable half-written binding"
    );
    assert!(
        harness
            .acp()
            .is_ephemeral_session(&temp_two_agent, SessionId(temp_two_id.clone()))
            .await
            .expect("ephemeral check"),
        "failed promotion keeps the session temporary"
    );
    // Still temporary: a successful promote now persists the stored binding.
    let promoted_binding = harness
        .acp()
        .promote_session_with_commit(
            &temp_two_agent,
            SessionId(temp_two_id.clone()),
            None,
            None,
        )
        .await
        .expect("promote after retry");
    assert_eq!(promoted_binding.as_ref(), Some(&expected_binding));
    assert!(
        !harness
            .acp()
            .is_ephemeral_session(&temp_two_agent, SessionId(temp_two_id.clone()))
            .await
            .expect("ephemeral check"),
        "successful promotion clears the temporary mark"
    );
    assert_eq!(
        harness
            .bindings()
            .get(&temp_two_id)
            .expect("read")
            .as_ref(),
        Some(&expected_binding),
        "promotion atomically writes the create-time route binding"
    );
    assert_eq!(
        harness.persistence().metadata(&temp_two_id).expect("meta").cwd,
        std::path::PathBuf::from(&cwd)
    );

    // Branch C: successful promotion of a fresh temp + host restart keeps the
    // history record and SessionBindings intact.
    let (reply, temp_three_id, temp_three_agent) = create_ephemeral(&harness, &cwd, &agent_key).await;
    assert!(reply.ok, "third ephemeral create: {reply:?}");
    let temp_three_id = temp_three_id.expect("session id");
    let temp_three_agent = temp_three_agent.expect("agent id");
    harness
        .acp()
        .promote_session_with_commit(
            &temp_three_agent,
            SessionId(temp_three_id.clone()),
            None,
            None,
        )
        .await
        .expect("promote temp three");
    assert_eq!(
        harness
            .bindings()
            .get(&temp_three_id)
            .expect("read")
            .as_ref(),
        Some(&expected_binding)
    );
    assert!(harness.persistence().metadata(&temp_three_id).is_ok());
    // Existing formal binding untouched through every branch.
    assert_eq!(
        harness
            .bindings()
            .get(&formal.session_id.0)
            .expect("read")
            .as_ref(),
        Some(&formal_binding)
    );

    harness.shutdown().await;
    let reopened = SessionPersistence::open(harness.data_dir().join("sessions"))
        .await
        .expect("reopen persistence");
    assert!(
        reopened.metadata(&temp_three_id).is_ok(),
        "promoted history survives host restart"
    );
    assert!(reopened.metadata(&temp_two_id).is_ok());
    let reloaded_bindings = crate::routing::SessionBindings::new(harness.data_dir());
    assert_eq!(
        reloaded_bindings
            .get(&temp_three_id)
            .expect("reloaded binding")
            .as_ref(),
        Some(&expected_binding),
        "promoted binding survives host restart"
    );
    assert_eq!(
        reloaded_bindings
            .get(&formal.session_id.0)
            .expect("formal binding")
            .as_ref(),
        Some(&formal_binding)
    );
    closed_persistence_shutdown(reopened).await;
}

async fn closed_persistence_shutdown(persistence: Arc<SessionPersistence>) {
    let _ = persistence.shutdown().await;
}

/// Conservative orphan-binding cleanup: historical ephemeral residue (proven
/// no durable index/disk record, not live) is removed, while a formal binding
/// whose index entry is temporarily absent but whose on-disk metadata exists
/// is never deleted.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn orphan_binding_cleanup_is_conservative_about_missing_index_entries() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("orphan-cleanup");
    let _agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Pool",
            vec![slot("acct-a", &agent_key, "model-a")],
            retry_policy(),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool.id, "acct-a", &agent_key, "model-a"),
        )
        .expect("bot");
    // A real formal record: clone its valid metadata JSON onto disk under a
    // session id that is NOT in the loaded catalog (simulates an index that is
    // temporarily missing an entry while durable history still exists).
    let sample = harness.start_chat_session("writer").await.expect("formal session");
    let sample_metadata = harness.persistence().metadata(&sample.session_id.0).expect("meta");
    let index_missing_id = "formal-index-temporarily-missing";
    let index_missing_id_two = "formal-index-temporarily-missing-2";
    for id in [index_missing_id, index_missing_id_two] {
        let mut metadata_json = serde_json::to_value(&sample_metadata).expect("metadata json");
        metadata_json["sessionId"] = serde_json::Value::String(id.to_string());
        let storage_key = uuid::Uuid::new_v4().to_string();
        let dir = harness.persistence().root().join(&storage_key);
        std::fs::create_dir_all(&dir).expect("session dir");
        std::fs::write(
            dir.join("metadata.json"),
            serde_json::to_vec(&metadata_json).expect("encode metadata"),
        )
        .expect("write metadata");
    }

    let bindings = harness.bindings();
    let binding = SessionActiveBinding {
        account_id: Some("acct-a".to_string()),
        agent_id: agent_key.clone(),
        model_id: Some("model-a".to_string()),
        thinking_level: None,
        pool_id: None,
    };
    bindings
        .set(index_missing_id, binding.clone())
        .expect("formal missing-index binding");
    bindings
        .set(index_missing_id_two, binding.clone())
        .expect("second formal missing-index binding");
    bindings
        .set("orphan-ephemeral-residue", binding.clone())
        .expect("orphan binding");
    bindings
        .set("orphan-ephemeral-residue-2", binding.clone())
        .expect("second orphan binding");
    assert!(bindings.get(&sample.session_id.0).expect("read").is_some());
    assert!(
        !harness
            .persistence()
            .is_proven_never_persisted(index_missing_id),
        "on-disk metadata must block the proof"
    );
    assert!(harness
        .persistence()
        .is_proven_never_persisted("orphan-ephemeral-residue"));

    let scans_before = harness.persistence().disk_scan_count();
    let removed = harness.acp().cleanup_orphaned_session_bindings().await;
    assert_eq!(removed, 2, "only the two proven ephemeral orphans are removed");
    assert_eq!(
        harness.persistence().disk_scan_count(),
        scans_before + 1,
        "one round scans the disk at most once for all uncataloged bindings"
    );
    assert!(
        bindings
            .get(index_missing_id)
            .expect("read")
            .is_some(),
        "on-disk metadata proves the first formal session still exists"
    );
    assert!(
        bindings
            .get(index_missing_id_two)
            .expect("read")
            .is_some(),
        "on-disk metadata proves the second formal session still exists"
    );
    assert!(
        bindings
            .get("orphan-ephemeral-residue")
            .expect("read")
            .is_none(),
        "proven orphan residue is cleaned"
    );
    assert!(
        bindings
            .get("orphan-ephemeral-residue-2")
            .expect("read")
            .is_none(),
        "second proven orphan residue is cleaned"
    );
    assert!(
        bindings
            .get(&sample.session_id.0)
            .expect("read")
            .is_some(),
        "cataloged formal binding is untouched"
    );

    // Throttle: an immediate second round does not rescan or delete a new
    // orphan until the independent 10-minute interval elapses.
    bindings
        .set("orphan-ephemeral-residue-3", binding.clone())
        .expect("third orphan binding");
    let scans_after_first = harness.persistence().disk_scan_count();
    assert_eq!(
        harness.acp().cleanup_orphaned_session_bindings().await,
        0,
        "throttled round skips the disk scan"
    );
    assert_eq!(
        harness.persistence().disk_scan_count(),
        scans_after_first,
        "no disk scan during throttle window"
    );
    assert_eq!(
        harness
            .acp()
            .cleanup_orphaned_session_bindings_at(
                std::time::Instant::now() + Duration::from_secs(601)
            )
            .await,
        1,
        "after the interval the orphan is cleaned"
    );
    assert_eq!(
        harness.persistence().disk_scan_count(),
        scans_after_first + 1
    );
    harness.shutdown().await;
}
