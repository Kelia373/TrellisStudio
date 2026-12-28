use std::sync::Arc;

use super::{
    account_name, install_namespace, install_test_backend, service_name, CredentialBackend,
    MockBackend, PRODUCTION_NAMESPACE,
};

const OFFICIAL_SERVICE: &str = "com.trellis-studio.app.credentials";

#[test]
fn entry_errors_preserve_the_backend_diagnostic() {
    let error = super::CredentialError::Entry("OS keychain unavailable".into());
    assert_eq!(error.to_string(), "OS keychain unavailable");
}

#[test]
fn production_identity_is_stable_and_never_a_version() {
    assert_eq!(PRODUCTION_NAMESPACE, "com.trellis-studio.app");
    let mock = Arc::new(MockBackend::new());
    let guard = install_test_backend(
        PRODUCTION_NAMESPACE,
        Arc::clone(&mock) as Arc<dyn CredentialBackend>,
    );
    assert_eq!(service_name(), OFFICIAL_SERVICE);
    // Installing the same official identifier again is idempotent.
    assert!(install_namespace(PRODUCTION_NAMESPACE).is_ok());
    assert_eq!(service_name(), OFFICIAL_SERVICE);
    drop(guard);

    // A hand-test instance has its own identifier and namespace, so it cannot
    // read or overwrite the official credentials.
    let test_mock = Arc::new(MockBackend::new());
    let _guard = install_test_backend(
        "com.trellis-studio.app.joint309d9fe",
        Arc::clone(&test_mock) as Arc<dyn CredentialBackend>,
    );
    assert_eq!(
        service_name(),
        "com.trellis-studio.app.joint309d9fe.credentials"
    );
    assert_ne!(service_name(), OFFICIAL_SERVICE);
    assert!(install_namespace(PRODUCTION_NAMESPACE).is_ok());
    assert_eq!(
        service_name(),
        "com.trellis-studio.app.joint309d9fe.credentials",
        "a later install cannot move a running instance's namespace"
    );
}

#[test]
fn invalid_namespaces_are_rejected() {
    assert!(install_namespace("").is_err());
    assert!(install_namespace("   ").is_err());
    assert!(install_namespace("bad namespace").is_err());
    assert!(install_namespace("bad/namespace").is_err());
    assert!(install_namespace(&"x".repeat(129)).is_err());
}

#[test]
fn account_names_are_trellis_owned_and_domain_separated() {
    assert_eq!(
        account_name(super::DOMAIN_SECURE_STORAGE, "project:p1:env:TOKEN"),
        "trellis:secure_storage:project:p1:env:TOKEN"
    );
    assert_eq!(
        account_name(super::DOMAIN_ACP, "acp.claude-agent.api-key"),
        "trellis:acp:acp.claude-agent.api-key"
    );
    assert_eq!(
        account_name(super::DOMAIN_VAULT, "automation:probe"),
        "trellis:vault:automation:probe"
    );
    assert_eq!(
        account_name(super::DOMAIN_SSH, "profile-1-password"),
        "trellis:ssh:profile-1-password"
    );
    assert!(!OFFICIAL_SERVICE.contains("termul"));
}

#[test]
fn every_host_secret_domain_uses_the_unified_namespace() {
    use crate::acp::credentials;
    use crate::secure_storage::{
        secure_storage_delete, secure_storage_get, secure_storage_set, SecureStorageRequest,
        SecureStorageSetRequest,
    };

    let namespace = "com.trellis-studio.app.restart-test";
    let mock = Arc::new(MockBackend::new());
    let _guard = install_test_backend(namespace, Arc::clone(&mock) as Arc<dyn CredentialBackend>);

    let request = SecureStorageSetRequest {
        key: "project:p1:env:TOKEN".to_string(),
        value: "project-secret".to_string(),
    };
    assert!(secure_storage_set(request).success);
    let read = secure_storage_get(SecureStorageRequest {
        key: "project:p1:env:TOKEN".to_string(),
    });
    assert!(read.success);
    assert_eq!(read.data.as_deref(), Some("project-secret"));

    credentials::write_secret(
        "acp.claude-agent.api-key",
        "claude-secret",
        "save",
        "verify",
    )
    .unwrap();
    assert_eq!(
        credentials::read_secret("acp.claude-agent.api-key", "empty").unwrap(),
        Some("claude-secret".to_string())
    );
    credentials::check_available("acp.factory-droid.factory-api-key").unwrap();

    let dir = tempfile::tempdir().unwrap();
    let vault = crate::secrets::open_vault(dir.path());
    vault.set("automation:p1:TOKEN", "vault-secret").unwrap();
    assert_eq!(
        vault.get("automation:p1:TOKEN").unwrap(),
        Some("vault-secret".to_string())
    );
    vault.delete("automation:p1:TOKEN").unwrap();

    crate::ssh::credential_store::store_password("profile-1", "ssh-secret").unwrap();
    assert_eq!(
        crate::ssh::credential_store::get_password("profile-1").unwrap(),
        Some("ssh-secret".to_string())
    );
    crate::ssh::credential_store::delete_credentials("profile-1").unwrap();

    assert!(
        secure_storage_delete(SecureStorageRequest {
            key: "project:p1:env:TOKEN".to_string(),
        })
        .success
    );
    credentials::delete_secret("acp.claude-agent.api-key", "delete").unwrap();

    crate::host_credentials::set(
        crate::host_credentials::DOMAIN_COMMANDCODE,
        "default",
        r#"{"apiKey":"cc-secret"}"#,
    )
    .unwrap();
    assert_eq!(
        crate::host_credentials::get(crate::host_credentials::DOMAIN_COMMANDCODE, "default")
            .unwrap()
            .as_deref(),
        Some(r#"{"apiKey":"cc-secret"}"#)
    );
    crate::host_credentials::delete(crate::host_credentials::DOMAIN_COMMANDCODE, "default")
        .unwrap();

    let calls = mock.calls();
    let service = "com.trellis-studio.app.restart-test.credentials";
    assert!(
        calls
            .iter()
            .all(|call| call.service == service && call.account.starts_with("trellis:")),
        "{calls:?}"
    );
    for expected in [
        "trellis:secure_storage:project:p1:env:TOKEN",
        "trellis:acp:acp.claude-agent.api-key",
        "trellis:acp:acp.factory-droid.factory-api-key",
        "trellis:vault:automation:probe",
        "trellis:vault:automation:p1:TOKEN",
        "trellis:ssh:profile-1-password",
        "trellis:ssh:profile-1-passphrase",
        "trellis:commandcode:default",
    ] {
        assert!(
            calls.iter().any(|call| call.account == expected),
            "missing {expected}: {calls:?}"
        );
    }
    // Old global services and raw account names are never touched.
    assert!(calls.iter().all(|call| {
        call.service != "com.termul.manager"
            && call.service != "termul-ssh"
            && call.account != "acp.claude-agent.api-key"
            && call.account != "automation:probe"
            && call.account != "profile-1-password"
    }));
}

#[test]
fn credentials_survive_a_restart_and_another_instance_cannot_read_them() {
    use crate::acp::credentials;

    let namespace = "com.trellis-studio.app.restart-stable";
    let mock = Arc::new(MockBackend::new());
    {
        let _guard =
            install_test_backend(namespace, Arc::clone(&mock) as Arc<dyn CredentialBackend>);
        credentials::write_secret("acp.claude-agent.api-key", "stable-key", "save", "verify")
            .unwrap();
    }
    {
        let _guard =
            install_test_backend(namespace, Arc::clone(&mock) as Arc<dyn CredentialBackend>);
        assert_eq!(
            credentials::read_secret("acp.claude-agent.api-key", "empty").unwrap(),
            Some("stable-key".to_string()),
            "a restart with the same stable namespace reads the same entry"
        );
    }
    {
        let other = "com.trellis-studio.app.handtest-other";
        let _guard = install_test_backend(other, Arc::clone(&mock) as Arc<dyn CredentialBackend>);
        assert_eq!(
            credentials::read_secret("acp.claude-agent.api-key", "empty").unwrap(),
            None,
            "another instance namespace cannot read the official entry"
        );
    }
}

#[test]
fn unavailable_store_fails_closed_in_every_domain() {
    use crate::acp::credentials;
    use crate::secure_storage::{
        secure_storage_delete, secure_storage_get, secure_storage_set, SecureStorageRequest,
        SecureStorageSetRequest,
    };

    let namespace = "com.trellis-studio.app.failure-test";
    let mock = Arc::new(MockBackend::failing());
    let guard = install_test_backend(namespace, Arc::clone(&mock) as Arc<dyn CredentialBackend>);

    let set = secure_storage_set(SecureStorageSetRequest {
        key: "project:p1:env:TOKEN".to_string(),
        value: "do-not-write".to_string(),
    });
    assert!(!set.success);
    assert_eq!(set.code.as_deref(), Some("STORAGE_ERROR"));
    let get = secure_storage_get(SecureStorageRequest {
        key: "project:p1:env:TOKEN".to_string(),
    });
    assert!(!get.success);
    let delete = secure_storage_delete(SecureStorageRequest {
        key: "project:p1:env:TOKEN".to_string(),
    });
    assert!(!delete.success);

    assert!(credentials::check_available("acp.claude-agent.api-key").is_err());
    assert!(credentials::read_secret("acp.claude-agent.api-key", "empty").is_err());
    assert!(credentials::write_secret(
        "acp.claude-agent.api-key",
        "do-not-write",
        "save",
        "verify"
    )
    .is_err());
    assert!(credentials::delete_secret("acp.claude-agent.api-key", "delete").is_err());

    #[cfg(target_os = "windows")]
    {
        let dir = tempfile::tempdir().unwrap();
        let vault = crate::secrets::open_vault(dir.path());
        assert!(vault.set("automation:p1:TOKEN", "do-not-write").is_err());
        assert!(vault.get("automation:p1:TOKEN").is_err());
        assert!(!dir.path().join(crate::secrets::FILE_VAULT_NAME).exists());
    }

    assert!(crate::ssh::credential_store::store_password("profile-1", "do-not-write").is_err());
    assert!(crate::ssh::credential_store::get_password("profile-1").is_err());
    assert!(crate::ssh::credential_store::delete_credentials("profile-1").is_err());
    assert!(crate::ssh::credential_store::self_test().is_err());

    let calls = mock.calls();
    let service = "com.trellis-studio.app.failure-test.credentials";
    assert!(
        calls
            .iter()
            .all(|call| call.service == service && call.account.starts_with("trellis:")),
        "{calls:?}"
    );
    assert!(mock.entries().is_empty(), "nothing was stored on failure");
    drop(guard);
}
