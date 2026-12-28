//! Public login identity claims from OAuth/OIDC ID tokens.
//!
//! Only the unencrypted JWT payload (public claims) is read. The signature is
//! never verified and no token value is logged, copied, or returned.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde_json::Value;

/// Maximum ID-token length accepted before parsing. Real Google/OpenAI ID
/// tokens are a few kilobytes; anything larger is ignored.
const MAX_ID_TOKEN_BYTES: usize = 64 * 1024;
/// Maximum account display name length shared with the Account stores.
const MAX_IDENTITY_CHARS: usize = 40;

/// Decode the public payload object of a JWT (`header.payload.signature`).
#[must_use]
pub(crate) fn jwt_payload(token: &str) -> Option<Value> {
    let token = token.trim();
    if token.is_empty() || token.len() > MAX_ID_TOKEN_BYTES {
        return None;
    }
    let mut parts = token.split('.');
    let _header = parts.next()?;
    let payload = parts.next()?;
    let _signature = parts.next()?;
    if parts.next().is_some() || payload.is_empty() {
        return None;
    }
    let payload = payload.trim_end_matches('=');
    let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
    serde_json::from_slice::<Value>(&bytes).ok()
}

/// A trimmed, single-line identity name from public claims: `email`, else
/// `name`, else `preferred_username`. Returns `None` when none is usable.
#[must_use]
pub(crate) fn identity_from_claims(claims: &Value) -> Option<String> {
    for key in ["email", "name", "preferred_username"] {
        let Some(value) = claims.get(key).and_then(Value::as_str) else {
            continue;
        };
        if let Some(name) = sanitize_identity_name(value) {
            return Some(name);
        }
    }
    None
}

/// Identity from one ID token JWT's public claims.
#[must_use]
pub(crate) fn identity_from_jwt(token: &str) -> Option<String> {
    identity_from_claims(&jwt_payload(token)?)
}

/// Normalize a name for an Account label: trimmed, no control characters, at
/// most [`MAX_IDENTITY_CHARS`] characters. Empty is invalid.
#[must_use]
pub(crate) fn sanitize_identity_name(value: &str) -> Option<String> {
    let cleaned: String = value
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let name: String = trimmed.chars().take(MAX_IDENTITY_CHARS).collect();
    let name = name.trim_end();
    (!name.is_empty()).then(|| name.to_string())
}

/// Identity hint found directly in a credential JSON object: an explicit
/// email/name field (e.g. `id_token_email`) or an embedded `id_token` JWT.
#[must_use]
pub(crate) fn identity_from_value(value: &Value) -> Option<String> {
    for key in ["id_token", "idToken"] {
        if let Some(token) = value.get(key).and_then(Value::as_str) {
            if let Some(identity) = identity_from_jwt(token) {
                return Some(identity);
            }
        }
    }
    for key in [
        "id_token_email",
        "idTokenEmail",
        "email",
        "preferred_username",
        "name",
    ] {
        if let Some(identity) = value.get(key).and_then(Value::as_str) {
            if let Some(identity) = sanitize_identity_name(identity) {
                return Some(identity);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jwt(payload: &Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none","typ":"JWT"}"#);
        let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(payload).unwrap());
        format!("{header}.{body}.signature")
    }

    #[test]
    fn email_wins_over_name_and_preferred_username() {
        let token = jwt(&serde_json::json!({
            "email": "person@example.com",
            "name": "Person Name",
            "preferred_username": "person"
        }));
        assert_eq!(identity_from_jwt(&token).as_deref(), Some("person@example.com"));
    }

    #[test]
    fn name_is_the_fallback_when_email_is_missing_or_blank() {
        let token = jwt(&serde_json::json!({
            "email": "   ",
            "name": "Person Name",
            "preferred_username": "person"
        }));
        assert_eq!(identity_from_jwt(&token).as_deref(), Some("Person Name"));

        let token = jwt(&serde_json::json!({ "preferred_username": "person" }));
        assert_eq!(identity_from_jwt(&token).as_deref(), Some("person"));
    }

    #[test]
    fn a_malformed_or_non_object_token_has_no_identity() {
        assert_eq!(identity_from_jwt("not-a-jwt"), None);
        assert_eq!(identity_from_jwt("a.b"), None);
        assert_eq!(identity_from_jwt("a.!!!.c"), None);
        let header = URL_SAFE_NO_PAD.encode(br#"{}"#);
        let array = URL_SAFE_NO_PAD.encode(b"[1,2]");
        assert_eq!(identity_from_jwt(&format!("{header}.{array}.sig")), None);
    }

    #[test]
    fn names_are_trimmed_single_line_and_bounded() {
        assert_eq!(
            sanitize_identity_name("  Person\nName  ").as_deref(),
            Some("PersonName")
        );
        let long = "x".repeat(80);
        assert_eq!(
            sanitize_identity_name(&long).unwrap().chars().count(),
            MAX_IDENTITY_CHARS
        );
        assert_eq!(sanitize_identity_name(" \t "), None);
    }

    #[test]
    fn explicit_email_hints_and_embedded_tokens_are_read() {
        assert_eq!(
            identity_from_value(&serde_json::json!({ "id_token_email": "person@example.com" }))
                .as_deref(),
            Some("person@example.com")
        );
        let token = jwt(&serde_json::json!({ "email": "person@example.com" }));
        assert_eq!(
            identity_from_value(&serde_json::json!({ "tokens": { "id_token": token } }))
                .as_deref(),
            None,
            "nested token objects are handled by each credential parser"
        );
    }
}
