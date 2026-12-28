use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};

use super::{
    check_file_access, fs_policy, fs_read_file_with_app, fs_write_file_with_app, parse_fs_policy,
    read_text_file_result, write_text_file_blocking, write_text_file_result, FileAccess,
};
use crate::web::fs_api::{sha256_hex, Expected};
use tauri_plugin_fs::FsExt;

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("trellis-fs-edit-{label}-{nanos}"));
        fs::create_dir_all(&path).expect("temp dir");
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn read_ok(
    result: crate::commands::IpcResult<crate::web::fs_api::FileContentDto>,
) -> crate::web::fs_api::FileContentDto {
    match result {
        crate::commands::IpcResult {
            success: true,
            data: Some(file),
            ..
        } => file,
        other => panic!("expected read success, got {other:?}"),
    }
}

#[test]
fn read_returns_content_and_raw_byte_sha256_hash() {
    let dir = TempDir::new("read-hash");
    let file = dir.0.join("a.txt");
    fs::write(&file, b"hello\r\nworld").unwrap();

    let read = read_ok(read_text_file_result(file.clone()));

    assert_eq!(read.content, "hello\r\nworld");
    assert_eq!(read.content_hash, sha256_hex(b"hello\r\nworld"));
    assert_eq!(
        read.content_hash,
        crate::web::fs_api::sha256_hex(read.content.as_bytes())
    );
    assert_eq!(read.size, 12);
}

#[test]
fn checked_write_succeeds_for_matching_hash_and_stale_write_keeps_disk() {
    let dir = TempDir::new("stale");
    let file = dir.0.join("a.txt");
    fs::write(&file, "v1").unwrap();
    let expected = Expected::Sha256(sha256_hex(b"v1"));

    // External modification after the editor read the file.
    fs::write(&file, "external").unwrap();

    let stale = write_text_file_result(file.clone(), "editor".to_string(), Some(expected));
    assert!(!stale.success);
    assert_eq!(stale.code.as_deref(), Some("PRECONDITION_FAILED"));
    assert_eq!(fs::read_to_string(&file).unwrap(), "external");

    // Re-read catches the new hash; the next checked write lands.
    let reread = read_ok(read_text_file_result(file.clone()));
    let updated = write_text_file_result(
        file.clone(),
        "editor".to_string(),
        Some(Expected::Sha256(reread.content_hash)),
    );
    assert!(updated.success);
    assert_eq!(fs::read_to_string(&file).unwrap(), "editor");
}

#[test]
fn stale_checked_write_uses_expected_code_and_does_not_create_or_truncate() {
    let dir = TempDir::new("absent");
    let file = dir.0.join("missing.txt");

    // Expected a file that is now gone: stale, nothing recreated.
    let stale = write_text_file_result(
        file.clone(),
        "new".to_string(),
        Some(Expected::Sha256(sha256_hex(b"old"))),
    );
    assert!(!stale.success);
    assert_eq!(stale.code.as_deref(), Some("PRECONDITION_FAILED"));
    assert!(!file.exists());

    // Absent precondition creates the file once; a second absent write is stale.
    let created = write_text_file_result(file.clone(), "first".to_string(), Some(Expected::Absent));
    assert!(created.success);
    assert_eq!(fs::read_to_string(&file).unwrap(), "first");
    let stale_absent =
        write_text_file_result(file.clone(), "second".to_string(), Some(Expected::Absent));
    assert!(!stale_absent.success);
    assert_eq!(stale_absent.code.as_deref(), Some("PRECONDITION_FAILED"));
    assert_eq!(fs::read_to_string(&file).unwrap(), "first");
}

#[test]
fn explicit_unchecked_overwrite_replaces_without_precondition() {
    let dir = TempDir::new("overwrite");
    let file = dir.0.join("a.txt");
    fs::write(&file, "external").unwrap();

    let result = write_text_file_result(file.clone(), "editor".to_string(), None);

    assert!(result.success);
    assert_eq!(fs::read_to_string(&file).unwrap(), "editor");
}

#[test]
fn concurrent_checked_desktop_writes_serialize_under_the_path_lock() {
    let dir = TempDir::new("concurrent");
    let file = dir.0.join("a.txt");
    fs::write(&file, "v0").unwrap();
    let barrier = Arc::new(Barrier::new(2));

    for round in 0..20 {
        fs::write(&file, "base").unwrap();
        let a = file.clone();
        let b = file.clone();
        let barrier_a = Arc::clone(&barrier);
        let barrier_b = Arc::clone(&barrier);
        let content_a = format!("a-{round}");
        let content_b = format!("b-{round}");
        let content_a_check = content_a.clone();
        let content_b_check = content_b.clone();
        let first = std::thread::spawn(move || {
            barrier_a.wait();
            write_text_file_blocking(
                &a,
                content_a.as_bytes(),
                Some(&Expected::Sha256(sha256_hex(b"base"))),
            )
        });
        let second = std::thread::spawn(move || {
            barrier_b.wait();
            write_text_file_blocking(
                &b,
                content_b.as_bytes(),
                Some(&Expected::Sha256(sha256_hex(b"base"))),
            )
        });
        let outcome_a = first.join().unwrap().unwrap();
        let outcome_b = second.join().unwrap().unwrap();
        let final_content = fs::read_to_string(&file).unwrap();
        match (outcome_a, outcome_b) {
            (
                crate::web::fs_api::CheckedWrite::Written,
                crate::web::fs_api::CheckedWrite::Stale,
            ) => {
                assert_eq!(final_content, content_a_check)
            }
            (
                crate::web::fs_api::CheckedWrite::Stale,
                crate::web::fs_api::CheckedWrite::Written,
            ) => {
                assert_eq!(final_content, content_b_check)
            }
            other => panic!("exactly one writer must win a checked race, got {other:?}"),
        }
    }
}

#[test]
fn read_rejects_binary_large_and_invalid_utf8_like_the_web_route() {
    let dir = TempDir::new("errors");
    let binary = dir.0.join("bin");
    fs::write(&binary, b"a\0b").unwrap();
    let result = read_text_file_result(binary);
    assert!(!result.success);
    assert_eq!(result.code.as_deref(), Some("BINARY_FILE"));

    let invalid = dir.0.join("bad-utf8");
    fs::write(&invalid, [0xff_u8, 0xfe, 0x41]).unwrap();
    let result = read_text_file_result(invalid);
    assert!(!result.success);
    assert_eq!(result.code.as_deref(), Some("READ_ERROR"));

    let large = dir.0.join("large");
    fs::write(&large, vec![b'a'; 1024 * 1024 + 1]).unwrap();
    let result = read_text_file_result(large);
    assert!(!result.success);
    assert_eq!(result.code.as_deref(), Some("FILE_TOO_LARGE"));
}

fn mock_fs_app() -> tauri::App<tauri::test::MockRuntime> {
    tauri::test::mock_builder()
        .plugin(tauri_plugin_fs::init())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("build mock app")
}

fn denied_path() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from("Q:/trellis-forbidden-permission-test.txt")
    } else {
        PathBuf::from("/trellis-forbidden-permission-test.txt")
    }
}

#[test]
fn capability_policy_parses_read_write_permissions_and_scope_patterns() {
    let policy = parse_fs_policy(
        r#"{
          "other":{"webviews":["other-webview"],"permissions":["fs:allow-read-text-file"]},
          "remote":{"webviews":["main"],"local":false,"permissions":["fs:allow-write-text-file"]},
          "main":{
            "webviews":["main"],
            "permissions":[
              "fs:allow-read-text-file",
              {"identifier":"fs:scope","allow":[{"path":"C:/ok/**"},{"path":"$HOME/project/**"}],"deny":[{"path":"C:/ok/secret/**"}]}
            ]
          }
        }"#,
    );
    assert!(policy.allow_read_text);
    assert!(!policy.allow_write_text);
    assert_eq!(
        policy.allow_paths,
        vec![PathBuf::from("C:/ok/**"), PathBuf::from("$HOME/project/**")]
    );
    assert_eq!(policy.deny_paths, vec![PathBuf::from("C:/ok/secret/**")]);

    // The compiled capability set of this app grants both text read and write.
    let actual = fs_policy();
    assert!(actual.allow_read_text);
    assert!(actual.allow_write_text);
    assert!(actual
        .allow_paths
        .iter()
        .any(|p| p == &PathBuf::from("C:/**")));
}

#[tokio::test]
async fn permission_check_allows_temp_files_and_denies_outside_scope_before_io() {
    let app = mock_fs_app();
    let handle = app.handle().clone();
    let dir = TempDir::new("permission");
    let allowed_path = dir.0.join("allowed.txt");
    fs::write(&allowed_path, "v1").unwrap();
    let denied = denied_path();

    assert!(check_file_access(&handle, &allowed_path, FileAccess::Read).is_ok());
    assert!(check_file_access(&handle, &allowed_path, FileAccess::Write).is_ok());
    assert!(check_file_access(&handle, &denied, FileAccess::Read).is_err());
    assert!(check_file_access(&handle, &denied, FileAccess::Write).is_err());

    // Read command: allowed file returns its hash, denied path is refused.
    let read =
        fs_read_file_with_app(handle.clone(), allowed_path.to_string_lossy().into_owned()).await;
    assert!(read.success);
    assert_eq!(
        read.data.as_ref().map(|file| file.content_hash.as_str()),
        Some(sha256_hex(b"v1").as_str())
    );
    let refused_read =
        fs_read_file_with_app(handle.clone(), denied.to_string_lossy().into_owned()).await;
    assert!(!refused_read.success);
    assert_eq!(refused_read.code.as_deref(), Some("READ_ERROR"));
    assert!(refused_read
        .error
        .as_deref()
        .is_some_and(|e| e.contains("forbidden path")));

    // Checked write on allowed path succeeds with the read hash.
    let write = fs_write_file_with_app(
        handle.clone(),
        allowed_path.to_string_lossy().into_owned(),
        "v2".to_string(),
        Some(Expected::Sha256(sha256_hex(b"v1"))),
    )
    .await;
    assert!(write.success);
    assert_eq!(fs::read_to_string(&allowed_path).unwrap(), "v2");

    // The unchecked overwrite path (`expected: None`) must also be refused
    // before touching the filesystem.
    let refused_write = fs_write_file_with_app(
        handle.clone(),
        denied.to_string_lossy().into_owned(),
        "must-not-exist".to_string(),
        None,
    )
    .await;
    assert!(!refused_write.success);
    assert_eq!(refused_write.code.as_deref(), Some("WRITE_ERROR"));
    assert!(refused_write
        .error
        .as_deref()
        .is_some_and(|e| e.contains("forbidden path")));
    assert!(!denied.exists());
}

#[test]
fn runtime_fs_scope_grant_widens_the_static_scope_but_explicit_forbid_still_wins() {
    let app = mock_fs_app();
    let handle = app.handle().clone();
    let denied = denied_path();
    assert!(check_file_access(&handle, &denied, FileAccess::Read).is_err());

    // Same runtime grant plugin-fs / `fs_scope_grant` uses for restored
    // projects outside the static capability drive allowlist.
    app.fs_scope()
        .allow_file(&denied)
        .expect("runtime allow file");
    assert!(check_file_access(&handle, &denied, FileAccess::Read).is_ok());

    // An explicit runtime forbid takes precedence even over a static allow.
    let dir = TempDir::new("forbid");
    let allowed = dir.0.join("allowed.txt");
    app.fs_scope()
        .forbid_file(&allowed)
        .expect("runtime forbid file");
    assert!(check_file_access(&handle, &allowed, FileAccess::Write).is_err());
}
