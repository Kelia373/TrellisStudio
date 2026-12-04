use super::*;
#[test]
fn identity_restart_reset_and_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let first = HostIdentity::load_or_create(dir.path(), "Host").unwrap();
    let second = HostIdentity::load_or_create(dir.path(), "Other").unwrap();
    assert_eq!(first.id, second.id);
    assert_eq!(first.public_spki, second.public_spki);
    assert_eq!(first.generation, 1);
    let reset = HostIdentity::reset(dir.path()).unwrap();
    assert_eq!(reset.id, first.id);
    assert_ne!(reset.public_spki, first.public_spki);
    assert_eq!(reset.generation, 2);
    assert_eq!(DeviceRegistry::load(dir.path()).unwrap().devices.len(), 0);
    let path = dir.path().join("remote/identity.json");
    for (bytes, unknown) in [("broken", false), ("{\"version\":2}", true)] {
        std::fs::write(&path, bytes).unwrap();
        let error = HostIdentity::load_or_create(dir.path(), "Host").unwrap_err();
        assert!(if unknown { matches!(error, Error::UnknownVersion) } else { matches!(error, Error::Corrupt) });
        assert_eq!(std::fs::read_to_string(&path).unwrap(), bytes);
    }
}
