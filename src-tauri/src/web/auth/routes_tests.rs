use super::routes::{lan, normalized};
use troupe_protocol::ws::RouteKind;

#[test]
fn listener_addresses_are_normalized_and_classified() {
    let routes = lan("0.0.0.0:7777".parse().unwrap(), [
        "192.168.1.20".parse().unwrap(), "100.64.1.2".parse().unwrap(),
        "fd7a:115c:a1e0::1".parse().unwrap(), "169.254.1.2".parse().unwrap(),
        "fe80::1".parse().unwrap(), "127.0.0.1".parse().unwrap(),
    ]);
    assert_eq!(serde_json::to_value(routes).unwrap(), serde_json::json!([
        {"url":"http://100.64.1.2:7777","kind":"tailnet","source":"advertised"},
        {"url":"http://192.168.1.20:7777","kind":"lan","source":"advertised"},
        {"url":"http://[fd7a:115c:a1e0::1]:7777","kind":"tailnet","source":"advertised"}
    ]));
}
#[test]
fn public_routes_strip_secrets_and_paths() {
    assert_eq!(serde_json::to_value(normalized("https://user:secret@troupe.example.com/path?token=secret#token=secret", RouteKind::Tunnel)).unwrap(),
        serde_json::json!({"url":"https://troupe.example.com","kind":"tunnel","source":"advertised"}));
    assert_eq!(serde_json::to_value(normalized("https://troupe.example.com", RouteKind::Custom)).unwrap(),
        serde_json::json!({"url":"https://troupe.example.com","kind":"custom","source":"advertised"}));
    assert!(normalized("file:///tmp/secret", RouteKind::Custom).is_none());
}
