use std::path::{Path, PathBuf};
use std::process::Command;

use super::which_git;

fn git_in(dir: &Path, args: &[&str]) -> bool {
    let Ok(git) = which_git() else {
        return false;
    };
    let output = Command::new(git)
        .args(args)
        .current_dir(dir)
        .output()
        .expect("run git");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    true
}

fn repo_with_one_commit() -> Option<tempfile::TempDir> {
    let project = tempfile::tempdir().unwrap();
    let dir = project.path();
    if !git_in(dir, &["init", "--quiet"]) {
        return None;
    }
    git_in(dir, &["config", "user.email", "t@t.test"]);
    git_in(dir, &["config", "user.name", "t"]);
    git_in(dir, &["config", "commit.gpgsign", "false"]);
    git_in(dir, &["checkout", "-q", "-b", "main"]);
    std::fs::write(dir.join("a.txt"), "a\n").unwrap();
    git_in(dir, &["add", "a.txt"]);
    git_in(dir, &["commit", "-q", "-m", "init"]);
    Some(project)
}

fn canonical(path: &Path) -> PathBuf {
    crate::path_validation::strip_verbatim_path(std::fs::canonicalize(path).unwrap())
}

fn add_linked_worktree(root: &Path, target: &Path, branch: &str) {
    let target_text = target.to_string_lossy().into_owned();
    let added = git_in(root, &["worktree", "add", "-q", "-b", branch, &target_text]);
    assert!(added, "precondition: linked worktree created");
}

#[test]
fn ownership_accepts_main_root_and_linked_worktree_for_same_project() {
    let Some(project) = repo_with_one_commit() else {
        return;
    };
    let root = canonical(project.path());
    let worktrees = tempfile::tempdir().unwrap();
    let linked = worktrees.path().join("wt-owned");
    add_linked_worktree(&root, &linked, "feat/owned");
    let linked = canonical(&linked);

    assert!(
        super::verify_registered_linked_worktree(&root, &linked).is_ok(),
        "main repo + real linked worktree pair must verify"
    );
    let probe = super::inspect_linked_worktree(&linked).expect("live linked worktree probe");
    assert_eq!(probe.canonical_root(), linked.as_path());
    assert!(probe.belongs_to_project_root(&root));
    assert!(probe.verify_registered_to(&root).is_ok());

    let root_error = super::inspect_linked_worktree(&root)
        .expect_err("main project root is not a linked worktree");
    assert!(
        root_error.contains("registered project root"),
        "main checkout rejection must identify the project root: {root_error}"
    );
}

#[test]
fn ownership_rejects_unregistered_and_cross_project_worktrees() {
    let Some(project) = repo_with_one_commit() else {
        return;
    };
    let Some(other_project) = repo_with_one_commit() else {
        return;
    };
    let root = canonical(project.path());
    let other_root = canonical(other_project.path());
    let worktrees = tempfile::tempdir().unwrap();
    let own_linked = worktrees.path().join("wt-own");
    let other_linked = worktrees.path().join("wt-foreign");
    add_linked_worktree(&root, &own_linked, "feat/own");
    add_linked_worktree(&other_root, &other_linked, "feat/foreign");
    let own_linked = canonical(&own_linked);
    let other_linked = canonical(&other_linked);

    let foreign_probe = super::inspect_linked_worktree(&other_linked).expect("foreign worktree");
    assert!(!foreign_probe.belongs_to_project_root(&root));
    assert!(
        foreign_probe.verify_registered_to(&root).is_err(),
        "worktree of another project must not verify against this project"
    );
    assert!(super::verify_registered_linked_worktree(&root, &other_linked).is_err());
    assert!(super::verify_registered_linked_worktree(&root, &own_linked).is_ok());

    let fake = root.join(".termul").join("worktrees").join("fake-dir");
    std::fs::create_dir_all(&fake).unwrap();
    let fake_error =
        super::inspect_linked_worktree(&fake).expect_err("plain folder is not a worktree");
    assert!(
        fake_error.contains("not a linked worktree top-level"),
        "unregistered folder must be rejected as non-worktree: {fake_error}"
    );
    let outside = tempfile::tempdir().unwrap();
    let outside_error = super::inspect_linked_worktree(outside.path())
        .expect_err("plain directory outside a repo is not a worktree");
    assert!(
        outside_error.contains("not a git worktree"),
        "external unregistered directory must be rejected: {outside_error}"
    );
}

#[test]
fn ownership_resolves_only_live_registered_worktree_roots() {
    let Some(project) = repo_with_one_commit() else {
        return;
    };
    let root = canonical(project.path());
    let worktrees = tempfile::tempdir().unwrap();
    let first = worktrees.path().join("wt-first");
    let second = worktrees.path().join("wt-second");
    add_linked_worktree(&root, &first, "feat/first");
    add_linked_worktree(&root, &second, "feat/second");

    let mut roots = super::resolve_registered_worktree_roots(&root).expect("resolve roots");
    roots.sort();
    let mut expected = vec![canonical(&first), canonical(&second)];
    expected.sort();
    assert_eq!(roots, expected, "only linked worktrees, not the main root");
}
