//! Unit tests for the sign-in prompt's small parsing rules.

#[test]
fn splits_only_a_trailing_code() {
    assert_eq!(super::agent_auth::split_code("Enter this code: ABCD-1234"), Some(("Enter this code".into(), "ABCD-1234".into())));
    assert_eq!(super::agent_auth::split_code("Sign in with your account"), None);
    assert_eq!(super::agent_auth::split_code("Enter this code: AB--1234"), None);
    assert_eq!(super::agent_auth::split_code("Enter this code: abcd-1234"), None);
}
