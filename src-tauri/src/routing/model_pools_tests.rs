use super::*;
use std::path::PathBuf;
use uuid::Uuid;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trellis-pools-{tag}-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn slot(account: &str, model: &str) -> ModelPoolSlot {
    ModelPoolSlot {
        id: String::new(),
        account_id: account.into(),
        agent_id: "opencode".into(),
        model_id: model.into(),
        thinking_level: Some("high".into()),
        enabled: true,
        require_confirm: false,
    }
}

#[test]
fn list_always_starts_with_builtin_auto() {
    let dir = temp_dir("auto");
    let pools = ModelPools::new(&dir);
    let list = pools.list().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, AUTO_POOL_ID);
    assert_eq!(list[0].name, AUTO_POOL_NAME);
    assert!(list[0].built_in);
    assert!(list[0].entries.is_empty());
}

#[test]
fn create_update_delete_roundtrip_and_same_account_multiple_slots() {
    let dir = temp_dir("crud");
    let pools = ModelPools::new(&dir);
    let created = pools
        .create(CreateModelPoolRequest {
            id: None,
            name: "  Coding  ".into(),
            entries: vec![slot("acct-1", "m1"), slot("acct-1", "m2")],
            retry_policy: ModelPoolRetryPolicy::default(),
        })
        .unwrap();
    assert_eq!(created.name, "Coding");
    assert_eq!(created.entries.len(), 2);
    assert_ne!(created.entries[0].id, created.entries[1].id);
    assert_eq!(created.entries[0].account_id, "acct-1");
    assert_eq!(created.entries[1].account_id, "acct-1");

    let listed = pools.list().unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[1].id, created.id);

    let mut updated_entries = created.entries.clone();
    updated_entries[0].require_confirm = true;
    updated_entries[1].enabled = false;
    let updated = pools
        .update(UpdateModelPoolRequest {
            id: created.id.clone(),
            name: "Coding 2".into(),
            entries: updated_entries,
            retry_policy: ModelPoolRetryPolicy {
                transient_retries: 2,
                backoff_ms: 500,
                cooldown_secs: 60,
            },
        })
        .unwrap();
    assert_eq!(updated.name, "Coding 2");
    assert!(updated.entries[0].require_confirm);
    assert!(!updated.entries[1].enabled);
    assert_eq!(updated.retry_policy.cooldown_secs, 60);

    assert!(pools.delete(&created.id).unwrap());
    assert!(!pools.delete(&created.id).unwrap());
    assert_eq!(pools.list().unwrap().len(), 1);
}

#[test]
fn auto_cannot_be_replaced_updated_or_deleted() {
    let dir = temp_dir("protect");
    let pools = ModelPools::new(&dir);
    let replace = pools.create(CreateModelPoolRequest {
        id: Some(AUTO_POOL_ID.into()),
        name: "Nope".into(),
        entries: vec![slot("a", "m")],
        retry_policy: ModelPoolRetryPolicy::default(),
    });
    assert!(replace.is_err());
    let update = pools.update(UpdateModelPoolRequest {
        id: AUTO_POOL_ID.into(),
        name: "Nope".into(),
        entries: vec![],
        retry_policy: ModelPoolRetryPolicy::default(),
    });
    assert!(update.is_err());
    assert!(pools.delete(AUTO_POOL_ID).is_err());
}

#[test]
fn validation_rejects_empty_name_and_incomplete_slots() {
    let dir = temp_dir("validate");
    let pools = ModelPools::new(&dir);
    assert!(pools
        .create(CreateModelPoolRequest {
            id: None,
            name: "   ".into(),
            entries: vec![],
            retry_policy: ModelPoolRetryPolicy::default(),
        })
        .is_err());
    let mut bad = slot("acct", "m");
    bad.model_id = " ".into();
    assert!(pools
        .create(CreateModelPoolRequest {
            id: None,
            name: "Fine".into(),
            entries: vec![bad],
            retry_policy: ModelPoolRetryPolicy::default(),
        })
        .is_err());
}

#[test]
fn concurrent_pool_creates_do_not_lose_edits() {
    let dir = temp_dir("concurrent");
    let mut handles = Vec::new();
    for index in 0..10 {
        let pools = ModelPools::new(&dir);
        handles.push(std::thread::spawn(move || {
            pools
                .create(CreateModelPoolRequest {
                    id: None,
                    name: format!("Pool {index}"),
                    entries: vec![slot("acct-1", "m1")],
                    retry_policy: ModelPoolRetryPolicy::default(),
                })
                .unwrap();
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
    let list = ModelPools::new(&dir).list().unwrap();
    assert_eq!(list.len(), 11, "auto plus every concurrent custom pool");
}

#[test]
fn update_reports_not_found_for_unknown_pool() {
    let dir = temp_dir("missing");
    let pools = ModelPools::new(&dir);
    let error = pools
        .update(UpdateModelPoolRequest {
            id: "pool_missing".into(),
            name: "X".into(),
            entries: vec![],
            retry_policy: ModelPoolRetryPolicy::default(),
        })
        .unwrap_err();
    assert_eq!(error.code, "ROUTING_NOT_FOUND");
}
