//! Live linked-worktree registration and ownership checks.
//!
//! Callers that already know the owning registered project (for example
//! session reopen validation) can prove a target directory is itself a live
//! linked Git worktree registered to that project's repository. Only the
//! target and that one project are inspected; the registry is never scanned.

use std::path::{Path, PathBuf};

use super::{run_git, WorktreeManager};
use crate::path_validation::strip_verbatim_path;

fn plain_path(path: &Path) -> String {
    strip_verbatim_path(path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn canonical_directory(path: &Path) -> Result<PathBuf, String> {
    let resolved = std::fs::canonicalize(path)
        .map_err(|error| format!("cannot resolve directory '{}': {error}", path.display()))?;
    let resolved = strip_verbatim_path(resolved);
    if !resolved.is_dir() {
        return Err(format!("'{}' is not a directory", resolved.display()));
    }
    Ok(resolved)
}

fn git_path_output(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let cwd = plain_path(cwd);
    let (stdout, _) = run_git(args, Some(cwd.as_str())).map_err(|error| error.to_string())?;
    let text = stdout.trim().to_string();
    if text.is_empty() {
        return Err(format!("git {} returned an empty path", args.join(" ")));
    }
    Ok(text)
}

fn resolve_reported_git_path(cwd: &Path, raw: &str) -> Result<PathBuf, String> {
    let raw = raw.trim();
    let path = Path::new(raw);
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    };
    let resolved = std::fs::canonicalize(&joined)
        .map_err(|error| format!("cannot resolve git path '{}': {error}", joined.display()))?;
    Ok(strip_verbatim_path(resolved))
}

struct LinkedWorktreeProbe {
    git_dir: PathBuf,
    common_dir: PathBuf,
}

/// Resolve the target itself as a live linked Git worktree: it must be its own
/// Git top-level, its per-worktree git-dir must sit under the common dir's
/// `worktrees/` directory (so a main checkout or another repository is not a
/// linked worktree), and that metadata directory must still exist.
fn probe_linked_worktree(canonical_target: &Path) -> Result<LinkedWorktreeProbe, String> {
    let top_raw =
        git_path_output(canonical_target, &["rev-parse", "--show-toplevel"]).map_err(|error| {
            format!(
                "'{}' is not a git worktree ({error})",
                canonical_target.display()
            )
        })?;
    let top_level = resolve_reported_git_path(canonical_target, &top_raw)?;
    if top_level != canonical_target {
        return Err(format!(
            "'{}' is not a linked worktree top-level (git top-level is {})",
            canonical_target.display(),
            top_level.display()
        ));
    }
    let git_dir_raw =
        git_path_output(canonical_target, &["rev-parse", "--git-dir"]).map_err(|error| {
            format!(
                "'{}' has no per-worktree git-dir ({error})",
                canonical_target.display()
            )
        })?;
    let common_dir_raw = git_path_output(canonical_target, &["rev-parse", "--git-common-dir"])
        .map_err(|error| {
            format!(
                "'{}' has no git common dir ({error})",
                canonical_target.display()
            )
        })?;
    let git_dir = resolve_reported_git_path(canonical_target, &git_dir_raw)?;
    let common_dir = resolve_reported_git_path(canonical_target, &common_dir_raw)?;
    if git_dir == common_dir || !git_dir.starts_with(common_dir.join("worktrees")) {
        return Err(format!(
            "'{}' is the main checkout, not a live linked worktree",
            canonical_target.display()
        ));
    }
    if !git_dir.is_dir() {
        return Err(format!(
            "'{}' linked-worktree metadata is missing",
            canonical_target.display()
        ));
    }
    Ok(LinkedWorktreeProbe {
        git_dir,
        common_dir,
    })
}

fn target_git_pointer(canonical_target: &Path) -> Result<PathBuf, String> {
    let git_file = canonical_target.join(".git");
    let text = std::fs::read_to_string(&git_file)
        .map_err(|error| format!("target .git metadata cannot be read ({error})"))?;
    let pointer = text
        .trim()
        .strip_prefix("gitdir:")
        .map(str::trim)
        .filter(|pointer| !pointer.is_empty())
        .ok_or_else(|| "target .git file does not contain a gitdir pointer".to_string())?;
    resolve_reported_git_path(canonical_target, pointer)
}

fn metadata_back_pointer(probe: &LinkedWorktreeProbe) -> Result<PathBuf, String> {
    let gitdir_file = probe.git_dir.join("gitdir");
    let text = std::fs::read_to_string(&gitdir_file)
        .map_err(|error| format!("worktree metadata gitdir file cannot be read ({error})"))?;
    let pointer = text.trim();
    if pointer.is_empty() {
        return Err("worktree metadata gitdir file is empty".to_string());
    }
    resolve_reported_git_path(&probe.git_dir, pointer)
}

/// Confirm the target is a live linked worktree and that both sides of its
/// registration point at each other. `project_common_dir` is the git common
/// directory of the one owning project the caller resolved.
fn verify_live_target(project_common_dir: &Path, canonical_target: &Path) -> Result<(), String> {
    let probe = probe_linked_worktree(canonical_target)?;
    if probe.common_dir != project_common_dir {
        return Err(format!(
            "'{}' belongs to another repository (common dir {}), not the project ({})",
            canonical_target.display(),
            probe.common_dir.display(),
            project_common_dir.display()
        ));
    }
    let forward = target_git_pointer(canonical_target)?;
    if forward != probe.git_dir {
        return Err(format!(
            "'{}' .git points to {}, expected {}",
            canonical_target.display(),
            forward.display(),
            probe.git_dir.display()
        ));
    }
    let reverse = metadata_back_pointer(&probe)?;
    let expected_target_git = std::fs::canonicalize(canonical_target.join(".git"))
        .map(strip_verbatim_path)
        .map_err(|error| format!("target .git metadata cannot be resolved ({error})"))?;
    if reverse != expected_target_git {
        return Err(format!(
            "'{}' worktree metadata gitdir points to {}, expected {}",
            canonical_target.display(),
            reverse.display(),
            expected_target_git.display()
        ));
    }
    Ok(())
}

fn project_common_dir(project_root: &Path) -> Result<PathBuf, String> {
    let raw =
        git_path_output(project_root, &["rev-parse", "--git-common-dir"]).map_err(|error| {
            format!(
                "project '{}' is not a git repository ({error})",
                project_root.display()
            )
        })?;
    resolve_reported_git_path(project_root, &raw)
}

fn listed_worktree_entries(project_root: &Path) -> Result<Vec<PathBuf>, String> {
    let root = plain_path(project_root);
    let entries = WorktreeManager::list(&root).map_err(|error| {
        format!(
            "could not list worktrees of '{}' ({error})",
            project_root.display()
        )
    })?;
    Ok(entries
        .into_iter()
        .filter_map(|entry| std::fs::canonicalize(&entry.path).ok())
        .map(strip_verbatim_path)
        .collect())
}

/// Resolve the live registered linked worktrees of `project_root`.
///
/// Stale or forged entries that appear in `git worktree list` (for example a
/// moved worktree whose old path is now a plain directory or another
/// repository, left unpruned) are filtered out by the per-target ownership and
/// registration checks.
pub(crate) fn resolve_registered_worktree_roots(
    project_root: &Path,
) -> Result<Vec<PathBuf>, String> {
    let project_root = canonical_directory(project_root)?;
    let common_dir = project_common_dir(&project_root)?;
    let mut roots = Vec::new();
    for path in listed_worktree_entries(&project_root)? {
        if !path.is_dir() {
            continue;
        }
        if verify_live_target(&common_dir, &path).is_ok() && !roots.contains(&path) {
            roots.push(path);
        }
    }
    Ok(roots)
}

/// Prove `target` is a live linked Git worktree registered to `project_root`,
/// accepting both external worktrees and managed worktrees under the project.
pub(crate) fn verify_registered_linked_worktree(
    project_root: &Path,
    target: &Path,
) -> Result<(), String> {
    let project_root = canonical_directory(project_root)?;
    let target = canonical_directory(target)?;
    let common_dir = project_common_dir(&project_root)?;
    verify_live_target(&common_dir, &target)?;
    let listed = listed_worktree_entries(&project_root)?;
    if !listed.iter().any(|path| path == &target) {
        return Err(format!(
            "'{}' is not a live registered branch worktree of '{}'",
            target.display(),
            project_root.display()
        ));
    }
    Ok(())
}
