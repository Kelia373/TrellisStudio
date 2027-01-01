//! Item #263 host-side lifecycle integration on the real headless harness:
//! - a one-shot model-query temporary session is created ephemeral/promotable
//!   off and released by its caller (disposal removes it and reclaims the
//!   sessionless agent);
//! - releasing one warm/one-shot session on a shared agent process keeps
//!   sibling sessions and the process alive;
//! - a promoted durable session is never torn down by an orphan/one-shot
//!   release attempt.

use std::sync::Arc;

use super::*;
use crate::acp::AgentId;
use crate::acp::manager::SessionCreationContext;

/// Create one session through the real `create_session` WS handler.
async fn create_via_ws(
    harness: &TestHarness,
    agent_key: &str,
    cwd: &str,
    extra: serde_json::Value,
) -> (crate::web::ws::WsReply, Option<String>, Option<AgentId>) {
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let mut payload = serde_json::json!({
        "agentId": agent_key,
        "cwd": cwd,
    });
    if let (Some(target), Some(extra_map)) = (payload.as_object_mut(), extra.as_object()) {
        for (key, value) in extra_map {
            target.insert(key.clone(), value.clone());
        }
    }
    let reply = crate::web::ws::projects::handle_create_session(
        format!("item263-{}", uuid::Uuid::new_v4().simple()),
        &payload,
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

#[tokio::test(flavor = "current_thread")]
async fn item263_one_shot_query_session_is_released_and_reclaims_its_agent() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("item263-probe");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().new_session_with_id("probe-1"),
    );
    let cwd = harness.data_dir().join("probe-workspace");
    std::fs::create_dir_all(&cwd).expect("cwd");

    let (reply, session_id, agent_id) = create_via_ws(
        &harness,
        &agent_key,
        cwd.to_string_lossy().as_ref(),
        serde_json::json!({
            "ephemeral": true,
            "promotable": false,
            "oneShotQuery": true
        }),
    )
    .await;
    assert!(reply.ok, "one-shot probe create: {reply:?}");
    let session_id = session_id.expect("session id");
    let agent_id = agent_id.expect("agent id");
    assert_eq!(session_id, "probe-1");

    // The one-shot probe is ephemeral and kept free of the plan-MCP injection
    // (only promotable warm sessions / durable chats get it).
    assert!(
        harness
            .acp()
            .is_ephemeral_session(&agent_id, crate::acp::SessionId(session_id.clone()))
            .await
            .expect("ephemeral check")
    );
    let captured = agent.new_session_mcp_servers();
    let probe_servers = captured
        .iter()
        .find(|entry| entry.session_id == session_id)
        .expect("probe session/new captured");
    assert!(
        probe_servers.servers.is_empty(),
        "one-shot probe carries no host MCP/injected plan server: {:?}",
        probe_servers.servers
    );
    assert!(
        harness
            .bindings()
            .list()
            .expect("bindings")
            .is_empty(),
        "ephemeral probe writes no persisted binding"
    );

    // Caller releases right after reading the catalog result.
    harness
        .acp()
        .release_one_shot_session(&agent_id, crate::acp::SessionId(session_id.clone()))
        .await
        .expect("release probe");
    assert!(agent.disposed_sessions().contains(&session_id));
    let still_owned = harness
        .acp()
        .owns_session(&agent_id, crate::acp::SessionId(session_id))
        .await;
    assert!(
        !matches!(still_owned, Ok(true)),
        "probe session is gone after release: {still_owned:?}"
    );
    assert!(
        harness.wait_agent_shutdown(&agent).await,
        "the sessionless probe agent is reclaimed"
    );
    assert!(
        harness
            .acp()
            .list_agents()
            .iter()
            .all(|id| id != &agent_id),
        "no live probe agent remains after release"
    );
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn item263_releasing_a_temporary_session_keeps_sibling_sessions_on_a_shared_process() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("item263-shared");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .new_session_with_id("probe-a")
            .new_session_with_id("chat-b"),
    );
    let cwd = harness.data_dir().join("shared-workspace");
    std::fs::create_dir_all(&cwd).expect("cwd");
    let cwd_string = cwd.to_string_lossy().into_owned();
    let agent_id = AgentId(agent_key.clone());

    // Temporary one-shot probe on the shared process.
    let probe = harness
        .acp()
        .new_session_with_context(
            &agent_id,
            cwd_string.clone(),
            Vec::new(),
            SessionCreationContext {
                project_id: Some("unassigned".into()),
                ephemeral: true,
                promotable: false,
                one_shot_query: true,
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("probe session");
    assert_eq!(probe.session_id.0, "probe-a");
    // A sibling durable chat (formal session) on the SAME agent process.
    let chat = harness
        .acp()
        .new_session_with_context(
            &agent_id,
            cwd_string.clone(),
            Vec::new(),
            SessionCreationContext {
                project_id: Some("unassigned".into()),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("chat session");
    assert_eq!(chat.session_id.0, "chat-b");
    assert_eq!(chat.agent_id, Some(agent_id.clone()));

    // Release the temporary probe: only probe-a goes; chat-b and process stay.
    harness
        .acp()
        .release_one_shot_session(&agent_id, probe.session_id.clone())
        .await
        .expect("release probe");
    assert!(agent.disposed_sessions().contains(&"probe-a".to_string()));
    assert!(
        !harness
            .acp()
            .owns_session(&agent_id, probe.session_id.clone())
            .await
            .expect("probe ownership")
    );
    assert!(
        harness
            .acp()
            .owns_session(&agent_id, chat.session_id.clone())
            .await
            .expect("chat ownership"),
        "sibling session on the shared process stays live"
    );
    assert!(
        !agent.is_shut_down(),
        "the shared process is not stopped while it still owns a sibling session"
    );
    assert!(
        harness
            .acp()
            .list_agents()
            .iter()
            .any(|id| id == &agent_id),
        "archived shared agent remains live"
    );
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn item263_promoted_session_is_never_disposed_by_a_release_attempt() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("item263-promoted");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().new_session_with_id("warm-promoted"),
    );
    let cwd = harness.data_dir().join("promoted-workspace");
    std::fs::create_dir_all(&cwd).expect("cwd");
    let agent_id = AgentId(agent_key.clone());

    let warm = harness
        .acp()
        .new_session_with_context(
            &agent_id,
            cwd.to_string_lossy().into_owned(),
            Vec::new(),
            SessionCreationContext {
                project_id: Some("unassigned".into()),
                ephemeral: true,
                promotable: true,
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("warm session");
    harness
        .acp()
        .promote_session_with_commit(&agent_id, warm.session_id.clone(), None, None)
        .await
        .expect("promote warm");
    assert!(
        !harness
            .acp()
            .is_ephemeral_session(&agent_id, warm.session_id.clone())
            .await
            .expect("ephemeral after promote")
    );
    assert!(harness.persistence().metadata("warm-promoted").is_ok());

    // A late one-shot/orphan release attempt is refused, not destructive.
    let refused = harness
        .acp()
        .release_one_shot_session(&agent_id, warm.session_id.clone())
        .await;
    assert!(refused.is_err(), "promoted session must refuse ephemeral release: {refused:?}");
    assert!(
        harness
            .acp()
            .owns_session(&agent_id, warm.session_id.clone())
            .await
            .expect("ownership"),
        "the promoted session stays live on its process"
    );
    assert!(
        harness.persistence().metadata("warm-promoted").is_ok(),
        "promoted durable metadata survives the refused release"
    );
    assert!(!agent.is_shut_down());
    harness.shutdown().await;
}
