use std::fs;
use std::path::PathBuf;

use super::{hash_text, SessionStanding, StandingParts};
use crate::bots::{
    EngineBinding, McpMode, MemoryMode, PermissionBias, SessionPackage,
};

fn package(dir: &std::path::Path, name: &str) -> SessionPackage {
    SessionPackage {
        slug: name.to_lowercase(),
        name: name.to_string(),
        instructions: String::new(),
        memory_mode: MemoryMode::Trellis,
        bot_dir: dir.to_path_buf(),
        engine_binding: EngineBinding::default(),
        mcp_mode: McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        extra_args: Vec::new(),
        permission_bias: PermissionBias::SameAsChat,
        default_working_dir: None,
        fingerprint: String::new(),
        skills: Vec::new(),
    }
}

fn bot_dir(root: &std::path::Path, name: &str, soul: &str) -> PathBuf {
    let dir = root.join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SOUL.md"), soul).unwrap();
    dir
}

#[test]
fn changed_soul_is_prepared_once_and_cleared_after_commit() {
    let temp = tempfile::tempdir().unwrap();
    let dir = bot_dir(temp.path(), "dev", "soul v1");
    let mut standing = SessionStanding::new_for_session(&package(&dir, "Dev"));

    assert!(
        standing.prepare_update().is_none(),
        "an unchanged session injects nothing"
    );

    fs::write(dir.join("SOUL.md"), "soul v2").unwrap();
    let update = standing.prepare_update().expect("changed soul is pending");
    assert_eq!(update.soul.as_ref().unwrap().0, "soul v2");
    assert!(update.rules.is_none(), "the unchanged host rules stay out");
    let rendered = update.render();
    assert!(rendered.contains("supersedes"));
    assert!(rendered.contains("soul v2"));
    assert!(rendered.contains(&hash_text("soul v2")));

    // Before commit (a failed send) the same update is still pending.
    assert_eq!(standing.prepare_update().unwrap(), update);

    standing.commit(&update);
    assert!(
        standing.prepare_update().is_none(),
        "a committed version is not injected again"
    );
}

#[test]
fn host_work_rules_have_their_own_delivered_hash() {
    let temp = tempfile::tempdir().unwrap();
    let dir = bot_dir(temp.path(), "dev", "soul v1");
    let mut standing = SessionStanding::new_for_session(&package(&dir, "Dev"));
    // Pretend an older host-rules version was delivered while SOUL is current.
    standing.delivered_rules_hash = Some("older-rules".to_string());

    let update = standing.prepare_update().expect("rules version differs");
    assert!(update.soul.is_none(), "SOUL is already current");
    assert!(update.rules.is_some(), "host work rules are redelivered");
    assert!(update.render().contains("Host work rules"));
    standing.commit(&update);
    assert!(standing.prepare_update().is_none());
}

#[test]
fn recheck_after_resume_or_compaction_redelivers_full_latest() {
    let temp = tempfile::tempdir().unwrap();
    let dir = bot_dir(temp.path(), "dev", "soul current");
    let mut standing = SessionStanding::new_for_session(&package(&dir, "Dev"));
    assert!(standing.prepare_update().is_none());

    standing.mark_recheck_full();
    let update = standing.prepare_update().expect("full recheck pending");
    assert_eq!(update.soul.as_ref().unwrap().0, "soul current");
    assert!(update.rules.is_some(), "both sections are re-delivered");
    standing.commit(&update);
    assert!(standing.prepare_update().is_none());
}

#[test]
fn bots_keep_independent_standing_versions() {
    let temp = tempfile::tempdir().unwrap();
    let a = bot_dir(temp.path(), "a", "soul a1");
    let b = bot_dir(temp.path(), "b", "soul b1");
    let mut standing_a = SessionStanding::new_for_session(&package(&a, "Bot A"));
    let mut standing_b = SessionStanding::new_for_session(&package(&b, "Bot B"));

    fs::write(a.join("SOUL.md"), "soul a2").unwrap();
    assert!(standing_a.prepare_update().is_some());
    assert!(
        standing_b.prepare_update().is_none(),
        "another bot's SOUL change never leaks into this session"
    );
}

#[test]
fn unverified_resumed_session_delivers_latest_then_commits() {
    let temp = tempfile::tempdir().unwrap();
    let dir = bot_dir(temp.path(), "dev", "resumed soul");
    let mut standing =
        SessionStanding::new_unverified("Dev".to_string(), dir.clone());
    let update = standing.prepare_update().expect("resume needs full delivery");
    assert_eq!(update.soul.as_ref().unwrap().0, "resumed soul");
    standing.commit(&update);
    assert!(standing.prepare_update().is_none());
}

#[test]
fn parts_hash_soul_independently_from_rules() {
    let temp = tempfile::tempdir().unwrap();
    let dir = bot_dir(temp.path(), "dev", "soul");
    let parts = StandingParts::read_from(&dir);
    assert_eq!(parts.soul, "soul");
    assert_eq!(parts.soul_hash, hash_text("soul"));
    assert_eq!(parts.rules_hash, hash_text(&parts.rules));
}
