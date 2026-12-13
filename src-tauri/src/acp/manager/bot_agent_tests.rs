//! The process identity of a bot's OpenCode channel: one process per
//! `(bot, provider, mcp posture)`, so chats of one bot share it and nothing
//! else does.

use super::bot_agent_key;
use crate::bots::{EngineBinding, EngineKind, MemoryMode, SessionPackage};

fn bot(slug: &str, provider: &str) -> SessionPackage {
    SessionPackage {
        slug: slug.into(),
        name: slug.into(),
        instructions: String::new(),
        memory_mode: MemoryMode::Trellis,
        bot_dir: std::path::PathBuf::from("/bots").join(slug),
        engine_binding: EngineBinding {
            kind: EngineKind::OpenCodeApi,
            agent_id: None,
            provider_id: Some(provider.into()),
            model: None,
        },
    }
}

#[test]
fn chats_of_one_bot_on_one_provider_share_a_process() {
    assert_eq!(
        bot_agent_key(&bot("dev", "apip-1"), false),
        bot_agent_key(&bot("dev", "apip-1"), false)
    );
}

#[test]
fn a_different_bot_or_provider_never_shares_one() {
    let base = bot_agent_key(&bot("dev", "apip-1"), false);
    assert_ne!(base, bot_agent_key(&bot("writer", "apip-1"), false));
    assert_ne!(base, bot_agent_key(&bot("dev", "apip-2"), false));
}

#[test]
fn a_background_task_with_mcp_off_never_shares_the_chat_process() {
    let chat = bot_agent_key(&bot("dev", "apip-1"), false);
    let background = bot_agent_key(&bot("dev", "apip-1"), true);
    assert_ne!(chat, background);
    assert!(background.ends_with("mcp-off"), "{background}");
    assert!(chat.ends_with("mcp-on"), "{chat}");
}

#[test]
fn a_bot_without_a_provider_is_still_a_distinct_identity() {
    let mut orphan = bot("dev", "apip-1");
    orphan.engine_binding.provider_id = None;
    let key = bot_agent_key(&orphan, false);
    assert!(key.contains(":none:"), "{key}");
    assert_ne!(key, bot_agent_key(&bot("dev", "apip-1"), false));
}
