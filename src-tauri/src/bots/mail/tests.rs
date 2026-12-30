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
        template_id: None,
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
        chat: None,
        request_id: None,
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
                origin_session_id: None,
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

#[test]
fn request_id_replays_same_sender_and_rejects_different_content() {
    let (_dir, _root, store) = fixture();
    let mut first = request("writer");
    first.request_id = Some("  req-1  ".to_string());
    let original = store.create_from_bot("arch", first.clone(), 1_000).unwrap();
    assert_eq!(original.request_id.as_deref(), Some("req-1"));
    let replay = store.create_from_bot("arch", first, 2_000).unwrap();
    assert_eq!(replay.id, original.id, "same sender + id + content replays");
    assert_eq!(
        store
            .list_for_bot("arch", &MailFilter::default())
            .unwrap()
            .len(),
        1
    );

    let mut conflict = request("writer");
    conflict.request_id = Some("req-1".to_string());
    conflict.body = "different body".to_string();
    let error = store.create_from_bot("arch", conflict, 3_000).unwrap_err();
    assert!(matches!(error, MailError::InvalidInput(_)), "{error}");
    assert_eq!(
        store
            .list_for_bot("arch", &MailFilter::default())
            .unwrap()
            .len(),
        1
    );

    let mut same_text_new_id = request("writer");
    same_text_new_id.request_id = Some("req-2".to_string());
    let second = store
        .create_from_bot("arch", same_text_new_id, 4_000)
        .unwrap();
    assert_ne!(second.id, original.id);

    // Same request_id is scoped to the sender, not global.
    let mut other_sender = request("arch");
    other_sender.request_id = Some("req-1".to_string());
    let from_writer = store
        .create_from_bot("writer", other_sender, 5_000)
        .unwrap();
    assert_ne!(from_writer.id, original.id);

    // No request_id keeps legacy behavior: identical sends are separate mail.
    let legacy = request("writer");
    let legacy_a = store.create_from_bot("arch", legacy.clone(), 6_000).unwrap();
    let legacy_b = store.create_from_bot("arch", legacy, 7_000).unwrap();
    assert_ne!(legacy_a.id, legacy_b.id);
}


