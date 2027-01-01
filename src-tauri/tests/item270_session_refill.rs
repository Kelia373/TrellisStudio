//! Item #270 headless integration coverage over the public host persistence
//! surface: renderer byte-budget eviction/scroll-back relies on the host
//! materializing the same ordered messages/blocks/tool calls across full reads,
//! tail slices, overlapping page windows and a restart.

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use termul_manager_lib::{PersistedEventRecord, SessionPersistence, SessionRegistration};

fn temp_dir(label: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "termul-item270-{label}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::create_dir_all(&path).unwrap();
    path
}

fn payload_record(seq: u64, type_: &str, payload: Value) -> PersistedEventRecord {
    PersistedEventRecord {
        schema_version: 1,
        session_id: "session-1".to_string(),
        seq,
        type_: type_.to_string(),
        recorded_at: 1_000 + seq,
        payload,
    }
}

fn enqueue_turn(
    persistence: &SessionPersistence,
    seq: u64,
    turn_id: &str,
    prompt: &str,
    reply: &str,
) {
    persistence
        .enqueue_event(payload_record(
            seq,
            "user_prompt",
            json!({
                "agentId": "runtime-1",
                "sessionId": "session-1",
                "turnId": turn_id,
                "content": [{"type": "text", "text": prompt}],
            }),
        ))
        .unwrap();
    persistence
        .enqueue_event(payload_record(
            seq + 1,
            "message_chunk",
            json!({
                "agentId": "runtime-1",
                "sessionId": "session-1",
                "role": "agent",
                "content": {"type": "text", "text": reply},
            }),
        ))
        .unwrap();
    persistence
        .enqueue_event(payload_record(
            seq + 2,
            "prompt_complete",
            json!({"sessionId": "session-1", "turnId": turn_id, "stopReason": "end_turn"}),
        ))
        .unwrap();
}

#[tokio::test]
async fn item270_host_refill_is_lossless_ordered_and_restart_stable() {
    let root = temp_dir("refill-lossless");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let store = root.join("store");
    let persistence: Arc<SessionPersistence> = SessionPersistence::open(store.clone()).await.unwrap();
    persistence
        .register_session(SessionRegistration {
            session_id: "session-1".to_string(),
            stable_agent_namespace: Some("config:one".to_string()),
            runtime_agent_id: Some("runtime-1".to_string()),
            project_id: Some("project-1".to_string()),
            cwd,
            ..Default::default()
        })
        .await
        .unwrap();

    for turn in 0..6u64 {
        enqueue_turn(
            &persistence,
            1 + turn * 3,
            &format!("turn-270-{turn}"),
            &format!("prompt 270-{turn}"),
            &format!("reply 270-{turn}"),
        );
    }
    // Interleave a tool call with block structure (diff content + locations).
    persistence
        .enqueue_event(payload_record(
            40,
            "tool_call",
            json!({
                "agentId": "runtime-1",
                "sessionId": "session-1",
                "toolCall": {
                    "toolCallId": "tc-diff-270",
                    "kind": "edit",
                    "status": "completed",
                    "title": "Edit a.ts",
                    "content": [{
                        "type": "diff",
                        "path": "src/a.ts",
                        "oldText": "one\ntwo",
                        "newText": "one\nTWO\nthree"
                    }]
                }
            }),
        ))
        .unwrap();
    persistence.flush_session("session-1").await.unwrap();

    let full = persistence.session_payload_async("session-1").await.unwrap();
    assert_eq!(full.messages.len(), 12);
    let ids = full.messages.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
    let unique = ids.iter().collect::<HashSet<_>>();
    assert_eq!(unique.len(), ids.len(), "full payload ids are unique");
    let seqs = full.messages.iter().map(|m| m.seq).collect::<Vec<_>>();
    assert!(
        seqs.windows(2).all(|w| w[0] < w[1]),
        "full payload order is monotonic"
    );
    assert!(
        full.messages
            .iter()
            .any(|m| m.blocks.iter().any(|b| b.to_string().contains("reply 270-5"))),
        "latest reply block survives materialization"
    );
    assert_eq!(full.tool_calls.len(), 1);
    assert_eq!(full.tool_calls[0].tool_call_id, "tc-diff-270");
    assert_eq!(
        full.tool_calls[0]
            .locations
            .first()
            .map(|l| l.path.as_str()),
        Some("src/a.ts")
    );
    let diff_stat = full.tool_calls[0].diff_stat.expect("diff stat restored");
    assert_eq!((diff_stat.added, diff_stat.removed), (2, 1));

    // Tail reads are exact suffixes of the full payload and cover every tool
    // call summary (whole-session), so paging never duplicates or drops rows.
    let tail5 = persistence
        .session_payload_tail_async("session-1", 5)
        .await
        .unwrap();
    let tail9 = persistence
        .session_payload_tail_async("session-1", 9)
        .await
        .unwrap();
    assert!(tail5.messages.len() <= tail9.messages.len());
    assert!(tail9.messages.len() <= full.messages.len());
    let suffix5_start = full.messages.len() - tail5.messages.len();
    let suffix9_start = full.messages.len() - tail9.messages.len();
    assert_eq!(
        tail5
            .messages
            .iter()
            .map(|m| (m.id.as_str(), m.seq))
            .collect::<Vec<_>>(),
        full.messages[suffix5_start..]
            .iter()
            .map(|m| (m.id.as_str(), m.seq))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        tail9
            .messages
            .iter()
            .map(|m| (m.id.as_str(), m.seq))
            .collect::<Vec<_>>(),
        full.messages[suffix9_start..]
            .iter()
            .map(|m| (m.id.as_str(), m.seq))
            .collect::<Vec<_>>()
    );
    // Overlapping page windows merge in order with no duplicate rows/blocks.
    let mut merged_ids = tail9
        .messages
        .iter()
        .map(|m| m.id.clone())
        .collect::<Vec<_>>();
    for message in &tail5.messages {
        if !merged_ids.iter().any(|id| id == &message.id) {
            merged_ids.push(message.id.clone());
        }
    }
    assert_eq!(
        merged_ids.iter().collect::<HashSet<_>>().len(),
        merged_ids.len(),
        "overlapping page merge has no duplicates"
    );
    assert_eq!(
        tail5.tool_calls, full.tool_calls,
        "tail refill restores every persisted tool summary"
    );
    assert_eq!(tail9.tool_calls, full.tool_calls);

    // Restart: durable read/refill stays byte/order-identical for the
    // transcript and tool calls.
    persistence.shutdown().await.unwrap();
    let reopened: Arc<SessionPersistence> = SessionPersistence::open(store).await.unwrap();
    let after = reopened.session_payload_async("session-1").await.unwrap();
    assert_eq!(
        after
            .messages
            .iter()
            .map(|m| (m.id.clone(), m.seq))
            .collect::<Vec<_>>(),
        full.messages
            .iter()
            .map(|m| (m.id.clone(), m.seq))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        after
            .messages
            .iter()
            .map(|m| m.blocks.clone())
            .collect::<Vec<_>>(),
        full.messages
            .iter()
            .map(|m| m.blocks.clone())
            .collect::<Vec<_>>()
    );
    assert_eq!(after.tool_calls, full.tool_calls);
    let after_tail = reopened
        .session_payload_tail_async("session-1", 5)
        .await
        .unwrap();
    assert_eq!(
        after_tail
            .messages
            .iter()
            .map(|m| (m.id.clone(), m.seq))
            .collect::<Vec<_>>(),
        tail5
            .messages
            .iter()
            .map(|m| (m.id.clone(), m.seq))
            .collect::<Vec<_>>()
    );
    assert_eq!(after_tail.tool_calls, full.tool_calls);
    let _ = fs::remove_dir_all(root);
}
