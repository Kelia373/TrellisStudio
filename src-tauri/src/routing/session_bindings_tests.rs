use super::*;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trellis-bindings-{tag}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn set_get_roundtrip_isolates_sessions() {
    let dir = temp_dir("roundtrip");
    let store = SessionBindings::new(&dir);
    let saved = store
        .set(
            "s-1",
            SessionActiveBinding {
                account_id: Some(" acct-1 ".into()),
                agent_id: " opencode ".into(),
                model_id: Some(" m1 ".into()),
                thinking_level: Some("high".into()),
                pool_id: Some("pool_x".into()),
            },
        )
        .unwrap();
    assert_eq!(saved.account_id.as_deref(), Some("acct-1"));
    assert_eq!(saved.agent_id, "opencode");
    assert_eq!(saved.effective_pool_id(), "pool_x");

    // Reopening from disk still finds the session's own binding.
    let reopened = SessionBindings::new(&dir);
    let got = reopened.get("s-1").unwrap().unwrap();
    assert_eq!(got, saved);
    assert!(reopened.get("s-2").unwrap().is_none());
}

#[test]
fn missing_pool_means_auto_and_empty_agent_is_rejected() {
    let dir = temp_dir("defaults");
    let store = SessionBindings::new(&dir);
    let saved = store
        .set(
            "s-1",
            SessionActiveBinding {
                agent_id: "codex".into(),
                ..SessionActiveBinding::default()
            },
        )
        .unwrap();
    assert_eq!(saved.effective_pool_id(), "auto");
    assert!(store
        .set(
            "s-2",
            SessionActiveBinding {
                agent_id: "  ".into(),
                ..SessionActiveBinding::default()
            },
        )
        .is_err());
    assert!(store.set(" ", SessionActiveBinding::default()).is_err());
}

#[test]
fn concurrent_updates_to_different_sessions_do_not_overwrite_each_other() {
    let dir = temp_dir("concurrent");
    let store = SessionBindings::new(&dir);
    let mut handles = Vec::new();
    for index in 0..16 {
        let store = store.clone();
        handles.push(std::thread::spawn(move || {
            store
                .set(
                    &format!("session-{index}"),
                    SessionActiveBinding {
                        account_id: Some(format!("acct-{index}")),
                        agent_id: "opencode".into(),
                        ..SessionActiveBinding::default()
                    },
                )
                .unwrap();
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
    let all = SessionBindings::new(&dir).list().unwrap();
    assert_eq!(all.len(), 16, "every concurrent write must survive");
    for index in 0..16 {
        assert_eq!(
            all.get(&format!("session-{index}"))
                .and_then(|binding| binding.account_id.as_deref()),
            Some(format!("acct-{index}").as_str())
        );
    }
}

#[test]
fn delete_removes_a_binding_and_reports_whether_it_existed() {
    let dir = temp_dir("delete");
    let store = SessionBindings::new(&dir);
    store
        .set(
            "s-1",
            SessionActiveBinding {
                agent_id: "opencode".into(),
                ..SessionActiveBinding::default()
            },
        )
        .unwrap();
    assert!(store.delete("s-1").unwrap());
    assert!(!store.delete("s-1").unwrap());
    assert!(store.list().unwrap().is_empty());
}
