use super::*;

#[test]
fn off_policy_refuses_tunnel_administration_with_the_typed_policy_error() {
    let refusal = tunnel_policy_refusal(host_policy::RemotePolicy::Off)
        .expect("off policy refuses tunnel administration");
    assert!(!refusal.success);
    assert_eq!(
        refusal.error.as_deref(),
        Some("Turned off by your administrator")
    );
    assert_eq!(refusal.code.as_deref(), Some("REMOTE_POLICY_OFF"));
}

#[test]
fn view_only_policy_refuses_tunnel_administration() {
    let refusal = tunnel_policy_refusal(host_policy::RemotePolicy::ViewOnly)
        .expect("view-only policy refuses tunnel administration");
    assert!(!refusal.success);
    assert_eq!(
        refusal.error.as_deref(),
        Some("administrator policy makes this connection read-only")
    );
    assert_eq!(refusal.code.as_deref(), Some("FORBIDDEN"));
}

#[test]
fn unrestricted_policy_has_no_tunnel_policy_refusal() {
    assert!(tunnel_policy_refusal(host_policy::RemotePolicy::Unrestricted).is_none());
}
