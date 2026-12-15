//! The bot-folder allowance the file browser relies on, and the paths it must
//! keep refusing.

use std::fs;
use std::path::PathBuf;

use super::allow::is_within_a_bot_dir;

/// An app-data-shaped temp dir with one real bot folder:
/// `<root>/bots/dev/{SOUL.md, memory/decisions.md}`.
fn fixture() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let bots_root = dir.path().join("bots");
    let dev = bots_root.join("dev");
    fs::create_dir_all(dev.join("memory")).unwrap();
    fs::write(dev.join("SOUL.md"), "## Role").unwrap();
    fs::write(dev.join("memory/decisions.md"), "2026-12-14 one fact").unwrap();
    (dir, bots_root)
}

#[test]
fn a_bot_folder_and_the_files_inside_it_are_admitted() {
    let (_dir, bots_root) = fixture();
    let dev = bots_root.join("dev");

    for allowed in [
        dev.clone(),
        dev.join("SOUL.md"),
        dev.join("memory/decisions.md"),
        dev.join("memory"),
        dev.join("skills/notes/SKILL.md"),
    ] {
        assert!(
            is_within_a_bot_dir(&allowed, &bots_root),
            "{} must be admitted",
            allowed.display()
        );
    }
}

#[test]
fn a_traversal_out_of_the_bot_folder_is_refused() {
    let (_dir, bots_root) = fixture();
    let dev = bots_root.join("dev");

    for refused in [
        dev.join(".."),
        dev.join("../.."),
        dev.join("memory/../../.."),
        dev.join("memory/../../../store.json"),
        PathBuf::from(format!("{}/../dev/SOUL.md", dev.display())),
    ] {
        assert!(
            !is_within_a_bot_dir(&refused, &bots_root),
            "{} must be refused",
            refused.display()
        );
    }
}

#[test]
fn the_bots_root_itself_and_unrelated_paths_are_refused() {
    let (dir, bots_root) = fixture();
    let app_data = dir.path();

    for refused in [
        bots_root.clone(),
        bots_root.join("USER.md"),
        bots_root.join("dev.json"),
        bots_root.join("ghost/SOUL.md"),
        bots_root.join("dev-other/SOUL.md"),
        app_data.join("store.json"),
        app_data.join("elsewhere/file.md"),
        app_data.to_path_buf(),
    ] {
        assert!(
            !is_within_a_bot_dir(&refused, &bots_root),
            "{} must be refused",
            refused.display()
        );
    }
}

#[test]
fn a_file_with_a_bot_slug_name_is_not_a_bot_folder() {
    let (_dir, bots_root) = fixture();
    fs::write(bots_root.join("notes"), "not a directory").unwrap();

    assert!(!is_within_a_bot_dir(
        &bots_root.join("notes/file.md"),
        &bots_root
    ));
}

#[test]
fn a_missing_leaf_under_a_real_bot_folder_is_admitted() {
    let (_dir, bots_root) = fixture();
    let dev = bots_root.join("dev");

    // Creating a new file or a new nested folder under an existing bot.
    assert!(is_within_a_bot_dir(&dev.join("NEW.md"), &bots_root));
    assert!(is_within_a_bot_dir(
        &dev.join("memory/followups.md"),
        &bots_root
    ));
    // A slug folder that does not exist yet is not a bot folder.
    assert!(!is_within_a_bot_dir(
        &bots_root.join("newbot/SOUL.md"),
        &bots_root
    ));
}

#[test]
fn a_missing_bots_root_admits_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("bots-missing");

    assert!(!is_within_a_bot_dir(&missing.join("dev/SOUL.md"), &missing));
}

#[cfg(unix)]
#[test]
fn a_symlink_that_leaves_the_bot_folder_is_refused() {
    use std::os::unix::fs::symlink;

    let (dir, bots_root) = fixture();
    let outside = dir.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), "not the bot's").unwrap();

    // A directory link and a file link, both inside the bot folder.
    symlink(&outside, bots_root.join("dev/escape")).unwrap();
    symlink(
        outside.join("secret.txt"),
        bots_root.join("dev/secret-link"),
    )
    .unwrap();
    // A dangling link: its target does not exist yet.
    symlink(
        outside.join("made-through-link.txt"),
        bots_root.join("dev/dangling"),
    )
    .unwrap();

    for refused in [
        bots_root.join("dev/escape/secret.txt"),
        bots_root.join("dev/escape"),
        bots_root.join("dev/secret-link"),
        bots_root.join("dev/dangling"),
    ] {
        assert!(
            !is_within_a_bot_dir(&refused, &bots_root),
            "{} must be refused",
            refused.display()
        );
    }
}

#[cfg(unix)]
#[test]
fn a_bot_folder_that_is_itself_a_link_outside_is_refused() {
    use std::os::unix::fs::symlink;

    let (dir, bots_root) = fixture();
    let outside = dir.path().join("elsewhere");
    fs::create_dir_all(&outside).unwrap();
    symlink(&outside, bots_root.join("linked")).unwrap();

    assert!(!is_within_a_bot_dir(
        &bots_root.join("linked/SOUL.md"),
        &bots_root
    ));
    assert!(!is_within_a_bot_dir(&bots_root.join("linked"), &bots_root));
}
