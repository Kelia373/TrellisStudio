//! Native file-manager reveal: path validation and per-OS invocations.

use std::ffi::OsString;
use std::fs;
use std::path::Path;

use super::*;

fn temp_fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("project");
    let file = folder.join("README.md");
    fs::create_dir_all(&folder).unwrap();
    fs::write(&file, "hello").unwrap();
    (dir, folder, file)
}

fn strings(args: &[OsString]) -> Vec<String> {
    args.iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect()
}

#[test]
fn rejects_relative_and_missing_paths() {
    let relative = Path::new("some/relative/file.md");
    let error = validate_file_manager_path(relative).unwrap_err();
    assert!(matches!(error, BotError::InvalidInput(_)));

    let missing = std::env::temp_dir().join("trellis-reveal-missing-9f8e7d6c");
    let error = validate_file_manager_path(&missing).unwrap_err();
    assert!(matches!(error, BotError::InvalidInput(_)));
}

#[test]
fn accepts_existing_file_and_directory_without_verbatim_prefix() {
    let (_dir, folder, file) = temp_fixture();

    let resolved_folder = validate_file_manager_path(&folder).unwrap();
    let resolved_file = validate_file_manager_path(&file).unwrap();

    assert!(resolved_folder.is_dir());
    assert!(resolved_file.is_file());
    assert!(!resolved_folder.to_string_lossy().starts_with(r"\\?\"));
    assert!(!resolved_file.to_string_lossy().starts_with(r"\\?\"));
}

#[test]
fn windows_opens_directories_inside_and_selects_files() {
    let (_dir, folder, file) = temp_fixture();

    let dir_call = reveal_invocation_for(RevealOs::Windows, &folder);
    assert_eq!(dir_call.program, "explorer");
    assert_eq!(
        strings(&dir_call.args),
        vec![folder.to_string_lossy().into_owned()]
    );

    let file_call = reveal_invocation_for(RevealOs::Windows, &file);
    assert_eq!(file_call.program, "explorer");
    assert_eq!(
        strings(&file_call.args),
        vec![format!("/select,{}", file.to_string_lossy())]
    );
}

#[test]
fn macos_reveals_files_with_r_and_opens_directories() {
    let (_dir, folder, file) = temp_fixture();

    let dir_call = reveal_invocation_for(RevealOs::MacOs, &folder);
    assert_eq!(dir_call.program, "open");
    assert_eq!(
        strings(&dir_call.args),
        vec![folder.to_string_lossy().into_owned()]
    );

    let file_call = reveal_invocation_for(RevealOs::MacOs, &file);
    assert_eq!(file_call.program, "open");
    assert_eq!(
        strings(&file_call.args),
        vec!["-R".to_string(), file.to_string_lossy().into_owned()]
    );
}

#[test]
fn linux_opens_the_parent_of_a_file_and_the_directory_itself() {
    let (_dir, folder, file) = temp_fixture();

    let dir_call = reveal_invocation_for(RevealOs::Linux, &folder);
    assert_eq!(dir_call.program, "xdg-open");
    assert_eq!(
        strings(&dir_call.args),
        vec![folder.to_string_lossy().into_owned()]
    );

    let file_call = reveal_invocation_for(RevealOs::Linux, &file);
    assert_eq!(file_call.program, "xdg-open");
    assert_eq!(
        strings(&file_call.args),
        vec![folder.to_string_lossy().into_owned()]
    );
}
