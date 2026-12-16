use super::types::{BotMeta, McpMode, MemoryMode};

#[test]
fn legacy_memory_modes_deserialize_while_missing_defaults_to_trellis() {
    let from = |raw: &str| serde_json::from_str::<MemoryMode>(raw).unwrap();
    assert_eq!(from("\"trellis\""), MemoryMode::Trellis);
    assert_eq!(from("\"native\""), MemoryMode::Native);
    assert_eq!(from("\"off\""), MemoryMode::Off);

    let meta: BotMeta = serde_json::from_str(r#"{"slug":"old","name":"Old"}"#).unwrap();
    assert_eq!(meta.memory_mode, MemoryMode::Trellis);

    let legacy: BotMeta = serde_json::from_str(
        r#"{"slug":"old","name":"Old","memoryMode":"native","mcpMode":"isolated"}"#,
    )
    .unwrap();
    assert_eq!(legacy.memory_mode, MemoryMode::Native);
    assert_eq!(legacy.mcp_mode, McpMode::Isolated);
}
