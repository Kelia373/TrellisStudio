use super::{redact_sign_in_url, sign_in_url};

#[test]
fn antigravity_prompt_yields_its_sign_in_url() {
    let line = "Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth?client_id=x&state=y";
    assert_eq!(
        sign_in_url(line).as_deref(),
        Some("https://accounts.google.com/o/oauth2/auth?client_id=x&state=y")
    );
}

#[test]
fn a_log_prefix_before_the_prompt_is_ignored() {
    let line = "I1129 10:00:00 main.py:1] Open the following link to authenticate the ACP server: https://accounts.google.com/a";
    assert_eq!(
        sign_in_url(line).as_deref(),
        Some("https://accounts.google.com/a")
    );
}

#[test]
fn redaction_never_keeps_the_oauth_url_or_state_in_the_stderr_tail() {
    let secret = "https://accounts.google.com/o/oauth2/auth?client_id=x&state=state-secret&code=code-secret";
    let line = format!("Open the following link to authenticate the ACP server: {secret}");
    let redacted = redact_sign_in_url(&line).expect("prompt is redacted");
    assert!(!redacted.contains(secret));
    assert!(!redacted.contains("state-secret"));
    assert!(!redacted.contains("code-secret"));
    assert!(redacted.contains("<redacted sign-in url>"));
    assert_eq!(redact_sign_in_url("Starting server on stdio"), None);
}

#[test]
fn other_lines_and_unsafe_urls_yield_nothing() {
    assert_eq!(sign_in_url("Starting server on stdio"), None);
    assert_eq!(sign_in_url("see https://accounts.google.com/a"), None);
    assert_eq!(
        sign_in_url("Open the following link to authenticate the ACP server: javascript:alert(1)"),
        None
    );
    assert_eq!(
        sign_in_url("Open the following link to authenticate the ACP server: file:///C:/x"),
        None
    );
    assert_eq!(
        sign_in_url("Open the following link to authenticate the ACP server:"),
        None
    );
}
