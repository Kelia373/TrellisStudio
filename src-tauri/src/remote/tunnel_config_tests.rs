use super::*;

#[test]
fn default_and_external_validation() {
    assert_eq!(TunnelMode::default(), TunnelMode::Quick);
    for url in ["http://x", "https://u:p@x", "https://x/?a=1", "https://x/#f"] {
        assert!(TunnelMode::External { url: url.into() }.public_url().is_err());
    }
    assert_eq!(TunnelMode::External { url: "https://x.example".into() }.public_url().unwrap(), Some("https://x.example".into()));
}

#[test]
fn named_persists_three_reloads() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let mode = TunnelMode::Named { tunnel_id: "example-id".into(), credentials_file: "/credentials.json".into(), hostname: "troupe.example.com".into() };
    mode.save(&dir).unwrap();
    for _ in 0..3 {
        let loaded = TunnelMode::load(&dir).unwrap();
        assert_eq!(loaded, mode);
        assert_eq!(loaded.public_url().unwrap(), Some("https://troupe.example.com".into()));
    }
    std::fs::remove_dir_all(dir).unwrap();
}
