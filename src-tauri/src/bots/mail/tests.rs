use super::*;
use crate::bots::{Bots, SaveBotRequest};

fn save_bot(bots: &Bots, _slug: &str, name: &str) {
    bots.save(SaveBotRequest {
        slug: None,
        name: name.to_string(),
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
        enabled: true,
    })
    .unwrap();
}

fn fixture() -> (tempfile::TempDir, std::path::PathBuf, MailStore) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let bots = Bots::new(&root);
    save_bot(&bots, "arch", "Arch");
    save_bot(&bots, "writer", "Writer");
    let store = MailStore::open(&root).unwrap();
    (dir, root, store)
}

fn request(to: &str) -> SendMailRequest {
    SendMailRequest {
        to_bot_slug: to.to_string(),
        msg_type: MailMessageType::Handoff,
        subject: "Review the change".to_string(),
        body: "Inspect the diff and report blockers.".to_string(),
        item_id: None,
        thread_id: None,
        worktree_path: None,
        diff_only: false,
    }
}

#[test]
fn mail_round_trips_through_the_thread_and_reply() {
    let (_dir, _root, store) = fixture();
    let sent = store
        .create_from_bot("arch", request("writer"), 1_000)
        .unwrap();
    assert_eq!(sent.status, MailStatus::Queued);
    assert_eq!(sent.hop_count, 1);
    assert_eq!(sent.from_bot_slug, "arch");
    assert_eq!(sent.to_bot_slug, "writer");
    let inbox = store
        .list_for_bot("writer", &MailFilter::default())
        .unwrap();
    assert_eq!(inbox.len(), 1);
    assert_eq!(inbox[0].id, sent.id);
    let reply = store
        .insert_system_mail(
            NewSystemMail {
                from_bot_slug: "writer",
                original_id: &sent.id,
                msg_type: MailMessageType::Reply,
                body: "All clear.",
                status: MailStatus::Queued,
            },
            2_000,
        )
        .unwrap();
    assert_eq!(reply.thread_id, sent.thread_id);
    assert_eq!(reply.reply_to_id.as_deref(), Some(sent.id.as_str()));
    assert_eq!(reply.hop_count, 2);
    assert_eq!(store.get(&sent.id).unwrap().unwrap().status, MailStatus::Replied);
    let thread = store.thread_for_bot("arch", &sent.thread_id).unwrap();
    assert_eq!(thread.messages.len(), 2);
    assert_eq!(thread.messages[0].id, sent.id);
    assert_eq!(thread.messages[1].id, reply.id);
}

#[test]
fn body_limit_msg_type_and_thread_linkage_are_enforced() {
    let (_dir, _root, store) = fixture();
    let mut too_long = request("writer");
    too_long.body = "x".repeat(MAX_MAIL_BODY_CHARS + 1);
    let error = store
        .create_from_bot("arch", too_long, 1_000)
        .unwrap_err();
    assert!(matches!(error, MailError::InvalidInput(_)));

    let mut reply_type = request("writer");
    reply_type.msg_type = MailMessageType::Reply;
    let error = store
        .create_from_bot("arch", reply_type, 1_000)
        .unwrap_err();
    assert!(matches!(error, MailError::InvalidInput(_)));

    let mut first = request("writer");
    first.item_id = Some("item-7".to_string());
    let first = store.create_from_bot("arch", first, 1_000).unwrap();
    let mut second = request("writer");
    second.thread_id = Some(first.thread_id.clone());
    let second = store.create_from_bot("arch", second, 2_000).unwrap();
    assert_eq!(second.thread_id, first.thread_id);
    assert_eq!(second.hop_count, 2);
    assert_eq!(second.item_id.as_deref(), Some("item-7"));
}


