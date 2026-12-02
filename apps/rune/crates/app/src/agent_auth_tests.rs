//! Unit tests for the sign-in prompt's small parsing rules.

#[test]
fn splits_only_a_trailing_code() {
    assert_eq!(super::agent_auth::split_code("Enter this code: ABCD-1234"), Some(("Enter this code".into(), "ABCD-1234".into())));
    assert_eq!(super::agent_auth::split_code("Sign in with your account"), None);
    assert_eq!(super::agent_auth::split_code("Enter this code: AB--1234"), None);
    assert_eq!(super::agent_auth::split_code("Enter this code: abcd-1234"), None);
    assert_eq!(super::agent_auth::split_code(": ABCD-1234"), None);
}

#[test]
fn loopback_redirects_include_browser_ipv4_shorthand_only() {
    for url in [
        "http://127.0.0.1:8080/callback?code=x",
        "http://127.1/callback",
        "http://0x7f.1/callback",
        "http://0177.1/callback",
        "https://127.200.3.4/callback",
        "http://localhost:3000/callback",
        "http://foo.localhost/callback",
        "http://[::1]:9000/callback",
    ] {
        assert!(super::agent_auth::loopback(url), "{url} is a loopback redirect");
    }
    for url in [
        "http://127.999.1.1/callback",
        "http://128.0.0.1/callback",
        "http://0127.1/callback",
        "https://example.com/callback",
        "http://127.0.0.1:bad/callback",
        "file:///etc/passwd",
    ] {
        assert!(!super::agent_auth::loopback(url), "{url} is not a loopback redirect");
    }
}
