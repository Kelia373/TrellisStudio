use super::*;

#[test]
fn record_pause_resume_lifecycle() {
    let store = ProviderCooldownStore::open_in_memory().unwrap();
    assert!(store.is_available("acct-1", 1_000).unwrap());

    let cooling = store
        .record_limit("acct-1", "429 Too Many Requests", 5_000, 1_000)
        .unwrap();
    assert_eq!(cooling.status, CooldownStatus::Cooldown);
    assert_eq!(cooling.until_ts, Some(5_000));
    assert!(!store.is_available("acct-1", 4_999).unwrap());
    assert!(store.is_available("acct-1", 5_000).unwrap());

    let paused = store.pause("acct-1", Some("manual"), 6_000).unwrap();
    assert_eq!(paused.status, CooldownStatus::Paused);
    assert_eq!(paused.reason.as_deref(), Some("manual"));
    assert_eq!(paused.until_ts, None);
    assert!(!store.is_available("acct-1", 9_999_999).unwrap());

    let resumed = store.resume("acct-1", 7_000).unwrap();
    assert_eq!(resumed.status, CooldownStatus::Active);
    assert_eq!(resumed.reason, None);
    assert!(store.is_available("acct-1", 7_000).unwrap());
}

#[test]
fn list_orders_by_updated_and_snapshot_keys_by_account() {
    let store = ProviderCooldownStore::open_in_memory().unwrap();
    store.pause("a", None, 10).unwrap();
    store.record_limit("b", "quota", 500, 20).unwrap();
    let list = store.list().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].account_key, "b");
    let snapshot = store.snapshot().unwrap();
    assert!(snapshot.contains_key("a"));
    assert!(snapshot.contains_key("b"));
}

#[test]
fn late_auto_cooldown_never_overwrites_manual_pause_and_cooldown_resume_keeps_pause() {
    let store = ProviderCooldownStore::open_in_memory().unwrap();
    let paused = store.pause("acct-pause", Some("manual"), 1_000).unwrap();
    assert_eq!(paused.status, CooldownStatus::Paused);

    // A late 429 from an in-flight turn must not replace Paused with Cooldown.
    let late = store
        .record_limit("acct-pause", "late 429", 2_000, 1_500)
        .unwrap();
    assert_eq!(late.status, CooldownStatus::Paused);
    assert_eq!(late.reason.as_deref(), Some("manual"));
    assert_eq!(store.get("acct-pause").unwrap().unwrap().status, CooldownStatus::Paused);

    // Even well past the late cooldown expiry, the account stays paused.
    assert!(!store.is_available("acct-pause", 9_999_999).unwrap());
    assert!(!store.is_available("acct-pause", 2_001).unwrap());

    // Clearing cooldowns (pool recovery) never touches a manual pause.
    let after = store.resume_cooldown("acct-pause", 3_000).unwrap();
    assert_eq!(after.status, CooldownStatus::Paused);
    assert!(!store.is_available("acct-pause", 9_999_999).unwrap());

    // An automatic cooldown can be cleared by resume_cooldown.
    store.record_limit("acct-cool", "429", 5_000, 1_000).unwrap();
    let cleared = store.resume_cooldown("acct-cool", 2_000).unwrap();
    assert_eq!(cleared.status, CooldownStatus::Active);
    assert!(store.is_available("acct-cool", 2_000).unwrap());
}

#[test]
fn expired_cooldown_is_ignored_and_rejected_empty_key() {
    let store = ProviderCooldownStore::open_in_memory().unwrap();
    store.record_limit("a", "quota", 100, 50).unwrap();
    assert!(store.is_available("a", 101).unwrap());
    assert!(store.pause("   ", None, 1).is_err());
}
