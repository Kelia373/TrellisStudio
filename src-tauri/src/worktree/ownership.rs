//! Live linked-worktree registration and ownership checks.
//!
//! This module is the single Rust backend source of truth for Git worktree
//! ownership: resolving a target as a live linked worktree, matching its common
//! dir to a registered project root, and proving the worktree is listed and
//! registered to that project. Business policies (for example dispatch's
//! active-vs-archived project selection) stay in their callers.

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

fn git_path_lines(cwd: &Path, args: &[&str]) -> Result<Vec<String>, String> {
    let cwd = plain_path(cwd);
    let (stdout, _) = run_git(args, Some(cwd.as_str())).map_err(|error| error.to_string())?;
    let lines: Vec<String> = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    if lines.is_empty() {
        return Err(format!("git {} returned an empty path", args.join(" ")));
    }
    Ok(lines)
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

/// A directory resolved by Git as a live linked worktree: it is its own Git
/// top-level, its per-worktree git-dir sits under the common dir's `worktrees/`
/// directory (so a main checkout or another repository is rejected), and that
/// metadata directory still exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LinkedWorktree {
    canonical_root: PathBuf,
    git_dir: PathBuf,
    common_dir: PathBuf,
}

impl LinkedWorktree {
    pub(crate) fn canonical_root(&self) -> &Path {
        &self.canonical_root
    }

    pub(crate) fn git_dir(&self) -> &Path {
        &self.git_dir
    }

    /// Match this worktree's Git common dir to a project root without shelling
    /// out to git for every registered project: comparing it with the canonical
    /// `.git` directory of the root is a filesystem check only.
    pub(crate) fn belongs_to_project_root(&self, project_root: &Path) -> bool {
        let root_plain = strip_verbatim_path(project_root.to_path_buf());
        let root_git = root_plain.join(".git");
        std::fs::canonicalize(&root_git)
            .ok()
            .map(strip_verbatim_path)
            .is_some_and(|git| git == self.common_dir)
    }

    fn verify_common_dir(&self, project_common_dir: &Path) -> Result<(), String> {
        if self.common_dir != project_common_dir {
            return Err(format!(
                "'{}' belongs to another repository (common dir {}), not the project ({})",
                self.canonical_root.display(),
                self.common_dir.display(),
                project_common_dir.display()
            ));
        }
        Ok(())
    }

    /// Confirm both sides of the registration point at each other: target
    /// `.git` -> per-worktree git-dir and metadata `gitdir` -> target `.git`.
    fn verify_registration_pointers(&self) -> Result<(), String> {
        let forward = target_git_pointer(&self.canonical_root)?;
        if forward != self.git_dir {
            return Err(format!(
                "'{}' .git points to {}, expected {}",
                self.canonical_root.display(),
                forward.display(),
                self.git_dir.display()
            ));
        }
        let reverse = metadata_back_pointer(self)?;
        let expected_target_git = std::fs::canonicalize(self.canonical_root.join(".git"))
            .map(strip_verbatim_path)
            .map_err(|error| format!("target .git metadata cannot be resolved ({error})"))?;
        if reverse != expected_target_git {
            return Err(format!(
                "'{}' worktree metadata gitdir points to {}, expected {}",
                self.canonical_root.display(),
                reverse.display(),
                expected_target_git.display()
            ));
        }
        Ok(())
    }

    /// Prove this worktree is a live linked worktree registered to
    /// `project_root`: same repository, two-way registration pointers, and a
    /// live non-prunable branch entry in that project's worktree list.
    pub(crate) fn verify_registered_to(&self, project_root: &Path) -> Result<(), String> {
        let project_root = canonical_directory(project_root)?;
        let common_dir = project_common_dir(&project_root)?;
        self.verify_common_dir(&common_dir)?;
        self.verify_registration_pointers()?;
        let listed = listed_worktree_entries(&project_root)?;
        if !listed.iter().any(|path| path == &self.canonical_root) {
            return Err(format!(
                "'{}' is not a live registered branch worktree of '{}'",
                self.canonical_root.display(),
                project_root.display()
            ));
        }
        Ok(())
    }
}

/// Resolve the target itself as a live linked Git worktree using one
/// `git rev-parse` call for top-level, git-dir and common-dir.
pub(crate) fn inspect_linked_worktree(target: &Path) -> Result<LinkedWorktree, String> {
    let canonical_target = canonical_directory(target)?;
    let probe_error = |error: String| {
        format!(
            "'{}' is not a git worktree ({error})",
            canonical_target.display()
        )
    };
    let lines = git_path_lines(
        &canonical_target,
        &[
            "rev-parse",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
        ],
    )
    .map_err(probe_error)?;
    if lines.len() < 3 {
        return Err(probe_error(format!(
            "git rev-parse returned {} path(s), expected top-level, git-dir and common-dir",
            lines.len()
        )));
    }
    let top_level = resolve_reported_git_path(&canonical_target, &lines[0]).map_err(probe_error)?;
    if top_level != canonical_target {
        return Err(format!(
            "'{}' is not a linked worktree top-level (git top-level is {})",
            canonical_target.display(),
            top_level.display()
        ));
    }
    let git_dir = resolve_reported_git_path(&canonical_target, &lines[1]).map_err(|error| {
        format!(
            "'{}' has no per-worktree git-dir ({error})",
            canonical_target.display()
        )
    })?;
    let common_dir = resolve_reported_git_path(&canonical_target, &lines[2]).map_err(|error| {
        format!(
            "'{}' has no git common dir ({error})",
            canonical_target.display()
        )
    })?;
    if git_dir == common_dir || !git_dir.starts_with(common_dir.join("worktrees")) {
        return Err(format!(
            "'{}' is the registered project root or main checkout, not a live linked worktree",
            canonical_target.display()
        ));
    }
    if !git_dir.is_dir() {
        return Err(format!(
            "'{}' linked-worktree metadata is missing",
            canonical_target.display()
        ));
    }
    Ok(LinkedWorktree {
        canonical_root: canonical_target,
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

fn metadata_back_pointer(worktree: &LinkedWorktree) -> Result<PathBuf, String> {
    let gitdir_file = worktree.git_dir().join("gitdir");
    let text = std::fs::read_to_string(&gitdir_file)
        .map_err(|error| format!("worktree metadata gitdir file cannot be read ({error})"))?;
    let pointer = text.trim();
    if pointer.is_empty() {
        return Err("worktree metadata gitdir file is empty".to_string());
    }
    resolve_reported_git_path(worktree.git_dir(), pointer)
}

/// Confirm the target is a live linked worktree registered to the repository
/// whose git common directory is `project_common_dir`.
fn verify_live_target(project_common_dir: &Path, canonical_target: &Path) -> Result<(), String> {
    let worktree = inspect_linked_worktree(canonical_target)?;
    worktree.verify_common_dir(project_common_dir)?;
    worktree.verify_registration_pointers()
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
    let worktree = inspect_linked_worktree(&target)?;
    worktree.verify_registered_to(&project_root)
}
