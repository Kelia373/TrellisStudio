use super::*;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;

fn jwt(payload: &Value) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
    let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(payload).unwrap());
    format!("{header}.{body}.sig")
}

#[test]
fn bundled_acp_token_document_parses_all_oauth_fields() {
    let token = parse_credential(
        r#"{
            "client_id": "client-id",
            "client_secret": "client-secret",
            "refresh_token": "refresh-token",
            "token_uri": "https://oauth2.googleapis.com/token",
            "project_id": "project-id",
            "scopes": []
        }"#,
    )
    .expect("credential");
    assert_eq!(token.client_id.as_deref(), Some("client-id"));
    assert_eq!(token.client_secret.as_deref(), Some("client-secret"));
    assert_eq!(token.refresh_token.as_deref(), Some("refresh-token"));
    assert_eq!(token.project_id.as_deref(), Some("project-id"));
    assert!(token.access_token.is_none());
    assert!(token.identity.is_none());
    assert!(!format!("{token:?}").contains("refresh-token"));
}

#[test]
fn external_cli_nested_token_document_reads_access_expiry_and_email() {
    let token = parse_credential(
        &serde_json::json!({
            "token": {
                "access_token": "access",
                "refresh_token": "refresh",
                "expiry": "2026-11-27T08:58:22Z",
                "expires_in": 3599
            },
            "auth_method": "consumer",
            "id_token_email": "person@example.com"
        })
        .to_string(),
    )
    .expect("credential");
    assert_eq!(token.access_token.as_deref(), Some("access"));
    assert_eq!(token.refresh_token.as_deref(), Some("refresh"));
    let expected_expiry = chrono::DateTime::parse_from_rfc3339("2026-11-27T08:58:22Z")
        .unwrap()
        .timestamp();
    assert_eq!(token.expires_at, Some(expected_expiry));
    assert_eq!(token.identity.as_deref(), Some("person@example.com"));
    assert_eq!(token.token_uri, DEFAULT_TOKEN_URI);
    assert!(
        token.can_fetch_quota(),
        "existing access token is still usable"
    );
}

#[test]
fn external_refresh_only_token_requires_a_configured_client() {
    let token = parse_credential(r#"{"token":{"refresh_token":"refresh"}}"#).unwrap();
    // Avoid printing any real credentials in assertion failures.
    let configured = configured_oauth_client();
    assert!(token.refresh_client() == configured);
    assert_eq!(token.can_refresh(), configured.is_some());
    assert_eq!(token.can_fetch_quota(), configured.is_some());
}

#[test]
fn oauth_client_prefers_a_complete_runtime_pair_then_the_bundled_pair() {
    let bundled = (Some(" build-id "), Some("\tbuild-secret\n"));
    assert_eq!(
        select_oauth_client((Some(" runtime-id\n"), Some(" runtime-secret ")), bundled),
        Some(("runtime-id".into(), "runtime-secret".into()))
    );
    for runtime in [
        (None, None),
        (Some("id"), None),
        (Some(" "), Some("secret")),
    ] {
        assert_eq!(
            select_oauth_client(runtime, bundled),
            Some(("build-id".into(), "build-secret".into()))
        );
    }
}

#[test]
fn missing_blank_or_split_client_pairs_cannot_refresh() {
    assert!(select_oauth_client((None, None), (None, None)).is_none());
    assert!(select_oauth_client((Some("id"), None), (None, Some("secret"))).is_none());
    assert!(select_oauth_client((Some("id"), Some(" ")), (Some("\t"), Some("secret"))).is_none());
}

#[test]
fn explicit_client_credentials_win_over_the_cli_defaults() {
    let token = parse_credential(
        r#"{
            "client_id": "own-client",
            "client_secret": "own-secret",
            "refresh_token": "refresh"
        }"#,
    )
    .expect("credential");
    assert!(token.refresh_client() == Some(("own-client".into(), "own-secret".into())));
    assert!(token.can_refresh());
}

#[test]
fn missing_client_on_a_non_default_token_endpoint_cannot_refresh() {
    let token = parse_credential(
        r#"{
            "refresh_token": "refresh",
            "token_uri": "https://example.invalid/token"
        }"#,
    )
    .expect("credential");
    assert!(token.refresh_client().is_none());
    assert!(!token.can_refresh());
}

#[test]
fn stored_external_token_with_offset_expiry_preserves_refresh_token() {
    let token = parse_credential(
        r#"{
            "token": {
                "access_token": "access",
                "token_type": "Bearer",
                "refresh_token": "refresh",
                "expiry": "2026-12-22T06:10:22.911734-08:00",
                "expires_in": 3599
            },
            "auth_method": "consumer",
            "id_token_email": "person@example.com"
        }"#,
    )
    .expect("credential");
    assert_eq!(token.identity.as_deref(), Some("person@example.com"));
    assert_eq!(
        token.expires_at,
        Some(
            chrono::DateTime::parse_from_rfc3339("2026-12-22T06:10:22.911734-08:00")
                .unwrap()
                .timestamp()
        )
    );
    assert_eq!(token.refresh_token.as_deref(), Some("refresh"));
}

#[test]
fn id_token_claims_supply_identity_without_network() {
    let id_token = jwt(&serde_json::json!({ "email": "person@example.com" }));
    let token = parse_credential(
        &serde_json::json!({ "refresh_token": "refresh", "id_token": id_token }).to_string(),
    )
    .expect("credential");
    assert_eq!(token.identity.as_deref(), Some("person@example.com"));
}

#[test]
fn malformed_or_unrelated_json_is_not_a_credential() {
    assert!(parse_credential("not json").is_none());
    assert!(parse_credential("{}").is_none());
    assert!(parse_credential(r#"{"settings":{}}"#).is_none());
}
