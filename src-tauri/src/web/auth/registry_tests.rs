use super::*;
#[test]
fn credentials_and_revoke() {
    let dir = tempfile::tempdir().unwrap();
    let credential = Credential::generate().unwrap();
    assert!(Credential::verify(credential.expose(), &credential.hash()));
    let mut changed = credential.expose().as_bytes().to_vec();
    changed[0] = if changed[0] == b'A' { b'B' } else { b'A' };
    assert!(!Credential::verify(std::str::from_utf8(&changed).unwrap(), &credential.hash()));
    let mut registry = DeviceRegistry::load(dir.path()).unwrap();
    registry.upsert(dir.path(), Device { id: "device-1".into(), name: "Phone".into(), platform: "web".into(), first_seen: 1, last_seen: 2, access: Access::ViewOnly, approval: Approval::Pending, public_spki: "secret-key".into(), credential_hash: credential.hash(), revoked: false }).unwrap();
    registry.revoke(dir.path(), "device-1").unwrap();
    let loaded = DeviceRegistry::load(dir.path()).unwrap();
    assert!(loaded.devices[0].revoked);
    let json = serde_json::to_string(&loaded.list_public()).unwrap();
    for secret in ["credential_hash", "credentialHash", "publicSpki", "secret-key", &credential.hash()] { assert!(!json.contains(secret)); }
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(dir.path().join("remote/devices.json")).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
