use super::*;
use serde_json::json;

#[test]
fn a_file_key_means_signed_in_and_names_the_account() {
    let auth = Ok(Some(json!({ "apiKey": "key", "userName": "alice" })));
    let snapshot = snapshot_from(auth, None);
    assert_eq!(snapshot.accounts.len(), 1);
    assert_eq!(snapshot.accounts[0].name, "alice");
    assert_eq!(snapshot.accounts[0].signed_in, Some(true));
    assert!(snapshot.accounts[0].builtin);
    assert_eq!(snapshot.default_account_id, BUILTIN_ACCOUNT_ID);
    assert!(!snapshot.auto_switch);
    assert!(snapshot.project_accounts.is_empty());
    assert!(snapshot.chat_accounts.is_empty());
}

#[test]
fn an_empty_key_means_signed_out() {
    let auth = Ok(Some(json!({ "apiKey": "", "userName": "bob" })));
    assert_eq!(snapshot_from(auth, None).accounts[0].signed_in, Some(false));
}

#[test]
fn no_auth_file_is_signed_out_unless_the_environment_has_a_key() {
    assert_eq!(snapshot_from(Ok(None), None).accounts[0].signed_in, Some(false));
    let snapshot = snapshot_from(Ok(None), Some("env-key"));
    assert_eq!(snapshot.accounts[0].signed_in, Some(true));
    assert_eq!(snapshot.accounts[0].name, ACCOUNT_NAME_FALLBACK);
}

#[test]
fn the_environment_key_signs_in_even_without_a_file_key() {
    let auth = Ok(Some(json!({ "userName": "carol" })));
    let snapshot = snapshot_from(auth, Some("env-key"));
    assert_eq!(snapshot.accounts[0].signed_in, Some(true));
    assert_eq!(snapshot.accounts[0].name, "carol");
}

#[test]
fn an_unreadable_auth_file_reports_unknown() {
    let snapshot = snapshot_from(Err(()), Some("env-key"));
    assert_eq!(snapshot.accounts[0].signed_in, None);
}
