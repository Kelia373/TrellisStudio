//! Backward-compatible parsing of `bot.json` engine bindings (Item 221/222).

use super::types::{BotMeta, EngineBinding, EngineKind};

#[test]
fn legacy_bot_json_without_pool_fields_parses_as_auto_pool() {
    let legacy = serde_json::json!({
        "slug": "dev",
        "name": "Dev",
        "engineBinding": {
            "kind": "acp",
            "agentId": "opencode",
            "model": "gpt-5",
            "thoughtLevel": "high"
        }
    });
    let meta: BotMeta = serde_json::from_value(legacy).unwrap();
    assert_eq!(meta.engine_binding.kind, EngineKind::Acp);
    assert_eq!(meta.engine_binding.agent_id.as_deref(), Some("opencode"));
    assert_eq!(meta.engine_binding.model.as_deref(), Some("gpt-5"));
    assert_eq!(meta.engine_binding.thought_level.as_deref(), Some("high"));
    assert_eq!(meta.engine_binding.pool_id, None);
    assert_eq!(meta.engine_binding.effective_pool_id(), "auto");
    assert!(meta.engine_binding.is_auto_pool());
}

#[test]
fn custom_pool_binding_roundtrips_and_blank_pool_is_auto() {
    let binding = EngineBinding {
        kind: EngineKind::Acp,
        agent_id: None,
        provider_id: None,
        model: None,
        thought_level: Some("medium".into()),
        pool_id: Some("pool_1".into()),
        account_id: Some("acct_1".into()),
    };
    let wire = serde_json::to_value(&binding).unwrap();
    assert_eq!(wire["poolId"], "pool_1");
    assert_eq!(wire["accountId"], "acct_1");
    let back: EngineBinding = serde_json::from_value(wire).unwrap();
    assert_eq!(back, binding);
    assert_eq!(back.effective_pool_id(), "pool_1");
    assert!(!back.is_auto_pool());

    let blank = EngineBinding {
        pool_id: Some("   ".into()),
        ..EngineBinding::default()
    };
    assert!(blank.is_auto_pool());
}

#[test]
fn old_binding_serialization_omits_new_fields() {
    let binding = EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some("claude-acp".into()),
        ..EngineBinding::default()
    };
    let wire = serde_json::to_value(&binding).unwrap();
    assert!(wire.get("poolId").is_none());
    assert!(wire.get("accountId").is_none());
}
