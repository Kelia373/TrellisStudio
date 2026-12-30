use super::*;
use crate::bots::items::{BotItems, CreateItemRequest, ItemAuthorKind};
use crate::bots::{Bots, SaveBotRequest};

fn save_bot(bots: &Bots, slug: &str, name: &str) {
    let make = |bot_name: &str, slug: Option<&str>| SaveBotRequest {
        slug: slug.map(str::to_string),
        name: bot_name.to_string(),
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
    };
    bots.save(make(slug, None)).unwrap();
    if name != slug {
        bots.save(make(name, Some(slug))).unwrap();
    }
}

fn fixture() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let bots = Bots::new(&root);
    save_bot(&bots, "arch", "Architect");
    save_bot(&bots, "writer", "Writer");
    save_bot(&bots, "reviewer", "Reviewer");
    (dir, root)
}

#[test]
fn groups_create_update_list_delete_and_detach_items() {
    let (_dir, root) = fixture();
    let groups = Groups::open(&root).unwrap();
    let created = groups
        .create(
            CreateGroupRequest {
                name: "Review Crew".to_string(),
                slug: None,
                description: "Ships reviews".to_string(),
                bot_slugs: vec!["arch".to_string(), "writer".to_string(), "arch".to_string()],
                project_ids: vec!["p1".to_string(), " p2 ".to_string()],
            },
            1_000,
        )
        .unwrap();
    assert_eq!(created.slug, "review-crew");
    assert_eq!(created.members.len(), 2);
    assert_eq!(created.project_ids, vec!["p1", "p2"]);
    assert!(created.members.iter().all(|member| member.last_seen_message_id.is_none()));
    assert_eq!(groups.list().unwrap().len(), 1);

    let updated = groups
        .update(
            &created.id,
            UpdateGroupRequest {
                name: Some("Review Crew 2".to_string()),
                description: Some("Updated".to_string()),
                bot_slugs: Some(vec!["arch".to_string(), "reviewer".to_string()]),
                project_ids: Some(vec!["p2".to_string()]),
            },
            2_000,
        )
        .unwrap();
    assert_eq!(updated.name, "Review Crew 2");
    assert_eq!(updated.description, "Updated");
    assert_eq!(updated.members.len(), 2);
    assert!(updated.members.iter().any(|m| m.bot_slug == "reviewer"));
    assert!(!updated.members.iter().any(|m| m.bot_slug == "writer"));
    assert_eq!(updated.project_ids, vec!["p2"]);

    let items = BotItems::open(&root).unwrap();
    let item = items
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                title: "Group task".to_string(),
                done_means: String::new(),
                description: String::new(),
                status: None,
                waiting_note: None,
                pending_ask: None,
                links: Vec::new(),
                group_id: Some(created.id.clone()),
                worktree_path: None,
                worktree_branch: None,
                session_id: None,
                session_title: None,
                snoozed_until: None,
            },
            ItemAuthorKind::Owner,
            2_100,
        )
        .unwrap();
    assert_eq!(items.list_by_group(&created.id).unwrap().len(), 1);
    assert_eq!(item.group_id.as_deref(), Some(created.id.as_str()));

    assert!(groups.delete(&created.id).unwrap());
    assert!(groups.get(&created.id).unwrap().is_none());
    let detached = items.find_item(&item.id).unwrap().unwrap();
    assert!(detached.group_id.is_none());
    assert!(!groups.delete(&created.id).unwrap());
}

#[test]
fn mentions_resolve_bot_names_and_slugs_for_members_only() {
    let (_dir, root) = fixture();
    let groups = Groups::open(&root).unwrap();
    let group = groups
        .create(
            CreateGroupRequest {
                name: "Crew".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["arch".to_string()],
                project_ids: Vec::new(),
            },
            1_000,
        )
        .unwrap();
    let mentions = groups.resolve_mentions(&group, "@arch please ask @Architect and @writer", &[]);
    assert_eq!(mentions, vec!["arch".to_string()]);
    let explicit = groups.resolve_mentions(&group, "no token here", &["@writer".to_string()]);
    assert!(explicit.is_empty(), "non-members are never mentioned");
    let explicit_member = groups.resolve_mentions(&group, "no token", &["arch".to_string()]);
    assert_eq!(explicit_member, vec!["arch".to_string()]);
    // A token must end at a boundary so @architecture does not wake @arch.
    assert!(groups.resolve_mentions(&group, "@architecture", &[]).is_empty());
    assert!(validate_explicit_mentions(&group, &[]).is_ok());
    assert!(validate_explicit_mentions(&group, &["@arch".to_string()]).is_ok());
    assert!(validate_explicit_mentions(&group, &["arch".to_string()]).is_ok());
    assert!(matches!(
        validate_explicit_mentions(&group, &["@writer".to_string()]),
        Err(GroupError::InvalidInput(message)) if message.contains("@writer")
    ));
    assert!(matches!(
        validate_explicit_mentions(&group, &["@".to_string()]),
        Err(GroupError::InvalidInput(_))
    ));
}

#[test]
fn incremental_feed_uses_cursor_and_excludes_own_posts() {
    let (_dir, root) = fixture();
    let groups = Groups::open(&root).unwrap();
    let group = groups
        .create(
            CreateGroupRequest {
                name: "Crew".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["arch".to_string(), "writer".to_string()],
                project_ids: Vec::new(),
            },
            1_000,
        )
        .unwrap();
    let m1 = groups
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "hello @arch",
            &["arch".to_string()],
            None,
            1_100,
        )
        .unwrap();
    let m2 = groups
        .append_message(
            &group.id,
            GroupSenderKind::Bot,
            Some("arch"),
            "working on it",
            &[],
            None,
            1_200,
        )
        .unwrap();
    let arch_feed = groups.incremental_feed(&group.id, "arch").unwrap();
    assert_eq!(arch_feed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec![m1.id.as_str()]);
    let writer_feed = groups.incremental_feed(&group.id, "writer").unwrap();
    assert_eq!(
        writer_feed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec![m1.id.as_str(), m2.id.as_str()]
    );
    groups.mark_seen(&group.id, "arch", &m2.id).unwrap();
    assert!(groups.incremental_feed(&group.id, "arch").unwrap().is_empty());
    let m3 = groups
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "next @arch",
            &["arch".to_string()],
            None,
            1_300,
        )
        .unwrap();
    let arch_after = groups.incremental_feed(&group.id, "arch").unwrap();
    assert_eq!(arch_after.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec![m3.id.as_str()]);
    let member = groups
        .get(&group.id)
        .unwrap()
        .unwrap()
        .members
        .into_iter()
        .find(|member| member.bot_slug == "arch")
        .unwrap();
    assert_eq!(member.last_seen_message_id.as_deref(), Some(m2.id.as_str()));
}

#[test]
fn home_aggregates_matching_group_items_across_member_bots() {
    let (_dir, root) = fixture();
    let groups = Groups::open(&root).unwrap();
    let group = groups
        .create(
            CreateGroupRequest {
                name: "Crew".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: vec!["arch".to_string(), "writer".to_string()],
                project_ids: Vec::new(),
            },
            1_000,
        )
        .unwrap();
    let items = BotItems::open(&root).unwrap();
    let make = |slug: &str, title: &str, group_id: Option<String>| {
        items
            .create(
                slug,
                CreateItemRequest {
                    parent_item_id: None,
                    title: title.to_string(),
                    done_means: String::new(),
                    description: String::new(),
                    status: None,
                    waiting_note: None,
                    pending_ask: None,
                    links: Vec::new(),
                    group_id,
                    worktree_path: None,
                    worktree_branch: None,
                    session_id: None,
                    session_title: None,
                    snoozed_until: None,
                },
                ItemAuthorKind::Bot,
                1_500,
            )
            .unwrap()
    };
    let arch_item = make("arch", "Arch group item", Some(group.id.clone()));
    let writer_item = make("writer", "Writer group item", Some(group.id.clone()));
    let _other = make("arch", "Other item", None);
    let _message = groups
        .append_message(
            &group.id,
            GroupSenderKind::Owner,
            None,
            "ping",
            &[],
            Some(&arch_item.id),
            1_600,
        )
        .unwrap();
    let home = groups.home(&group.id).unwrap();
    assert_eq!(home.items.len(), 2);
    assert!(home.items.iter().any(|item| item.id == arch_item.id));
    assert!(home.items.iter().any(|item| item.id == writer_item.id));
    assert_eq!(home.messages.len(), 1);
    assert_eq!(home.messages[0].item_id.as_deref(), Some(arch_item.id.as_str()));
}

#[test]
fn chinese_only_group_names_derive_numbered_group_slugs_and_keep_the_display_name() {
    let (_dir, root) = fixture();
    let groups = Groups::open(&root).unwrap();

    let first = groups
        .create(
            CreateGroupRequest {
                name: "评审小组".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: Vec::new(),
                project_ids: Vec::new(),
            },
            1_000,
        )
        .unwrap();
    assert_eq!(first.slug, "group-1");
    assert_eq!(first.name, "评审小组");

    let second = groups
        .create(
            CreateGroupRequest {
                name: "开发小组".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: Vec::new(),
                project_ids: Vec::new(),
            },
            1_100,
        )
        .unwrap();
    assert_eq!(second.slug, "group-2");
    assert_eq!(second.name, "开发小组");
}

#[test]
fn a_taken_numbered_group_slug_is_skipped_for_a_chinese_only_name() {
    let (_dir, root) = fixture();
    let groups = Groups::open(&root).unwrap();

    let taken = groups
        .create(
            CreateGroupRequest {
                name: "Group 1".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: Vec::new(),
                project_ids: Vec::new(),
            },
            1_000,
        )
        .unwrap();
    assert_eq!(taken.slug, "group-1");

    let created = groups
        .create(
            CreateGroupRequest {
                name: "评审小组".to_string(),
                slug: None,
                description: String::new(),
                bot_slugs: Vec::new(),
                project_ids: Vec::new(),
            },
            1_100,
        )
        .unwrap();
    assert_eq!(created.slug, "group-2");
    assert_eq!(created.name, "评审小组");
}
