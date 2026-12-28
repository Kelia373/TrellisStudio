//! Unified execution-directory resolution for bot dispatch.
//!
//! Turns execute either in a registered project's canonical root, in a real
//! linked Git worktree owned by a registered project, or (when no project or
//! worktree is declared) in the bot's legacy default directory. Invalid,
//! archived, unregistered, stale/prunable, or ambiguous context is a visible
//! error and never falls back to the bot directory.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::TaskSession;
use crate::acp::session_persistence::UNASSIGNED_PROJECT_ID;
use crate::bots::SessionPackage;
use crate::path_validation::{strip_verbatim_path, strip_verbatim_prefix};
use crate::web::project_registry::ProjectRegistry;
use crate::worktree::WorktreeManager;

/// The execution directory resolved once before a job is scheduled. Project
/// turns carry the registered project id and canonical directory; explicit
/// worktrees additionally carry the validated worktree path; project-less bots
/// keep their legacy default directory / bot directory behavior.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ResolvedWorkspace {
    pub project_id: Option<String>,
    pub cwd: String,
    pub worktree_path: Option<String>,
}

impl ResolvedWorkspace {
    pub(super) fn matches_session(&self, session: &TaskSession) -> bool {
        self.matches_metadata(&session.cwd, session.project_id.as_deref())
    }

    pub(super) fn matches_metadata(&self, cwd: &str, project_id: Option<&str>) -> bool {
        project_ids_match(self.project_id.as_deref(), project_id)
            && same_workspace_path(&self.cwd, cwd)
    }
}

pub(super) fn workspace_matches_session(
    workspace: &ResolvedWorkspace,
    session: &TaskSession,
) -> bool {
    workspace.matches_session(session)
}

fn project_ids_match(expected: Option<&str>, recorded: Option<&str>) -> bool {
    match expected {
        Some(project) => recorded == Some(project),
        None => recorded.is_none() || recorded == Some(UNASSIGNED_PROJECT_ID),
    }
}

fn same_workspace_path(left: &str, right: &str) -> bool {
    let left = left.trim();
    let right = right.trim();
    if left.is_empty() || right.is_empty() {
        return false;
    }
    if left == right {
        return true;
    }
    let normalize = |raw: &str| std::fs::canonicalize(raw).ok().map(strip_verbatim_path);
    match (normalize(left), normalize(right)) {
        (Some(left), Some(right)) => left == right,
        _ => strip_verbatim_prefix(left) == strip_verbatim_prefix(right),
    }
}

fn legacy_bot_cwd(bot: &SessionPackage) -> String {
    bot.default_working_dir
        .clone()
        .filter(|dir| !dir.trim().is_empty())
        .unwrap_or_else(|| bot.bot_dir.display().to_string())
}

fn plain_path(path: &Path) -> String {
    strip_verbatim_path(path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn resolve_mounted_project(
    registry: &ProjectRegistry,
    project_id: &str,
) -> Result<ResolvedWorkspace, String> {
    let snapshot = registry.snapshot();
    let Some(project) = snapshot
        .projects
        .iter()
        .find(|project| project.id == project_id)
    else {
        return Err(format!(
            "mounted project '{project_id}' is not registered; refusing to fall back to the bot directory"
        ));
    };
    if project.is_archived {
        return Err(format!(
            "mounted project '{project_id}' is archived; refusing to fall back to the bot directory"
        ));
    }
    let raw = project
        .path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| {
            format!(
                "mounted project '{project_id}' has no usable directory; refusing to fall back to the bot directory"
            )
        })?;
    let root = registry.canonical_root(project_id).ok_or_else(|| {
        format!(
            "mounted project '{project_id}' directory is unavailable or no longer exists ({raw}); refusing to fall back to the bot directory"
        )
    })?;
    let root = std::fs::canonicalize(&root).map_err(|error| {
        format!(
            "mounted project '{project_id}' directory cannot be resolved ({error}); refusing to fall back to the bot directory"
        )
    })?;
    if !root.is_dir() {
        return Err(format!(
            "mounted project '{project_id}' directory is not a directory; refusing to fall back to the bot directory"
        ));
    }
    Ok(ResolvedWorkspace {
        project_id: Some(project_id.to_string()),
        cwd: plain_path(&root),
        worktree_path: None,
    })
}

fn git_path_output_lines(cwd: &Path, args: &[&str]) -> Result<Vec<String>, String> {
    let cwd = plain_path(cwd);
    let output = Command::new("git")
        .arg("-C")
        .arg(&cwd)
        .args(args)
        .output()
        .map_err(|error| format!("git is unavailable: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git {} failed", args.join(" "))
        } else {
            stderr
        });
    }
    let lines: Vec<String> = String::from_utf8_lossy(&output.stdout)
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

struct LinkedWorktreeProbe {
    git_dir: PathBuf,
    common_dir: PathBuf,
}

/// Resolve the target itself as a real, live linked Git worktree. The target
/// must be its own Git top-level (rejects an ordinary directory inside the
/// main checkout), have a per-worktree git-dir under the common dir's
/// `worktrees/` directory (rejects a main checkout or another repository), and
/// that common dir is then matched against the registered project's repo.
/// One `git rev-parse` call returns all three paths so a queued turn does not
/// pay three separate Git process starts (important under Windows contention).
fn probe_linked_worktree(
    canonical_target: &Path,
    raw: &str,
) -> Result<LinkedWorktreeProbe, String> {
    let probe_error = |error: String| {
        format!(
            "explicit worktree '{raw}' is not a live linked worktree ({error}); refusing to fall back to the bot directory"
        )
    };
    let lines = git_path_output_lines(
        canonical_target,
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
    let top_level = resolve_reported_git_path(canonical_target, &lines[0]).map_err(probe_error)?;
    if top_level != canonical_target {
        return Err(format!(
            "explicit worktree '{raw}' is not a live linked worktree (git top-level is {}, not the requested path); refusing to fall back to the bot directory",
            top_level.display()
        ));
    }
    let git_dir = resolve_reported_git_path(canonical_target, &lines[1]).map_err(probe_error)?;
    let common_dir = resolve_reported_git_path(canonical_target, &lines[2]).map_err(probe_error)?;
    if git_dir == common_dir || !git_dir.starts_with(common_dir.join("worktrees")) {
        return Err(format!(
            "explicit worktree '{raw}' is the registered project root or main checkout, not a live linked worktree; refusing to fall back to the bot directory"
        ));
    }
    if !git_dir.is_dir() {
        return Err(format!(
            "explicit worktree '{raw}' is not a live linked worktree (worktree metadata is missing); refusing to fall back to the bot directory"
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

/// Confirm ownership after the target's Git probe already passed and its common
/// dir matched the single registered project: only this project's filtered
/// worktree inventory is consulted, the canonical target must be a live
/// non-prunable branch entry, and both sides of the worktree registration must
/// point at each other (target `.git` -> per-worktree git-dir and metadata
/// `gitdir` -> target `.git`).
fn validate_registered_worktree(
    project_id: &str,
    project_root: &Path,
    canonical_target: &Path,
    probe: &LinkedWorktreeProbe,
    raw: &str,
) -> Result<(), String> {
    let forward = target_git_pointer(canonical_target).map_err(|error| {
        format!(
            "explicit worktree '{raw}' is not a registered worktree of project '{project_id}' ({error}); refusing to fall back to the bot directory"
        )
    })?;
    if forward != probe.git_dir {
        return Err(format!(
            "explicit worktree '{raw}' is not a registered worktree of project '{project_id}' (target .git points to {}, expected {}); refusing to fall back to the bot directory",
            forward.display(),
            probe.git_dir.display()
        ));
    }
    let reverse = metadata_back_pointer(probe).map_err(|error| {
        format!(
            "explicit worktree '{raw}' is not a registered worktree of project '{project_id}' ({error}); refusing to fall back to the bot directory"
        )
    })?;
    let expected_target_git = std::fs::canonicalize(canonical_target.join(".git"))
        .map(strip_verbatim_path)
        .map_err(|error| {
            format!(
                "explicit worktree '{raw}' is not a registered worktree of project '{project_id}' (target .git metadata cannot be resolved: {error}); refusing to fall back to the bot directory"
            )
        })?;
    if reverse != expected_target_git {
        return Err(format!(
            "explicit worktree '{raw}' is not a registered worktree of project '{project_id}' (worktree metadata gitdir points to {}, expected {}); refusing to fall back to the bot directory",
            reverse.display(),
            expected_target_git.display()
        ));
    }
    let root_plain = plain_path(project_root);
    let entries = WorktreeManager::list(&root_plain).map_err(|error| {
        format!(
            "explicit worktree '{raw}' could not be verified against the live worktree list of project '{project_id}' ({error}); refusing to fall back to the bot directory"
        )
    })?;
    let listed = entries.iter().any(|entry| {
        std::fs::canonicalize(&entry.path)
            .ok()
            .map(strip_verbatim_path)
            .is_some_and(|path| path == canonical_target)
    });
    if !listed {
        return Err(format!(
            "explicit worktree '{raw}' is not a registered worktree of project '{project_id}' (no live non-prunable branch entry matches the target path); refusing to fall back to the bot directory"
        ));
    }
    Ok(())
}

fn resolve_explicit_worktree(
    registry: &ProjectRegistry,
    raw: &str,
) -> Result<ResolvedWorkspace, String> {
    let canonical = std::fs::canonicalize(raw).map_err(|error| {
        format!(
            "explicit worktree '{raw}' is unavailable ({error}); refusing to fall back to the bot directory"
        )
    })?;
    let canonical = strip_verbatim_path(canonical);
    if !canonical.is_dir() {
        return Err(format!(
            "explicit worktree '{raw}' is not a directory; refusing to fall back to the bot directory"
        ));
    }
    let probe = probe_linked_worktree(&canonical, raw)?;

    let snapshot = registry.snapshot();
    let mut active_matches: Vec<(String, PathBuf)> = Vec::new();
    let mut archived_match: Option<(String, PathBuf)> = None;
    for project in &snapshot.projects {
        let Some(project_path) = project
            .path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
        else {
            continue;
        };
        let Ok(root_canonical) = std::fs::canonicalize(project_path) else {
            continue;
        };
        let root_canonical = strip_verbatim_path(root_canonical);
        if !root_canonical.is_dir() {
            continue;
        }
        if !common_dir_matches_registered_root(&root_canonical, &probe.common_dir) {
            continue;
        }
        if project.is_archived {
            if archived_match.is_none() {
                archived_match = Some((project.id.clone(), root_canonical));
            }
        } else if !active_matches
            .iter()
            .any(|(project_id, _)| project_id == &project.id)
        {
            active_matches.push((project.id.clone(), root_canonical));
        }
    }
    if active_matches.len() > 1 {
        return Err(format!(
            "explicit worktree '{raw}' matches multiple registered projects ({}); refusing ambiguous ownership",
            active_matches
                .iter()
                .map(|(project_id, _)| project_id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if let Some((project_id, project_root)) = active_matches.into_iter().next() {
        validate_registered_worktree(&project_id, &project_root, &canonical, &probe, raw)?;
        let cwd = plain_path(&canonical);
        return Ok(ResolvedWorkspace {
            project_id: Some(project_id),
            worktree_path: Some(cwd.clone()),
            cwd,
        });
    }
    if let Some((project_id, project_root)) = archived_match {
        validate_registered_worktree(&project_id, &project_root, &canonical, &probe, raw)?;
        return Err(format!(
            "explicit worktree '{raw}' belongs to archived project '{project_id}'; refusing to fall back to the bot directory"
        ));
    }
    Err(format!(
        "explicit worktree '{raw}' is not a registered worktree of any active project; refusing to fall back to the bot directory"
    ))
}

/// Match the target worktree's Git common dir to one registered project
/// without shelling out to git for every registered project. The target
/// common dir came from `git rev-parse --git-common-dir`; comparing it with
/// the canonical `.git` directory of each project is a filesystem check only
/// (no extra Git process). The eventual `WorktreeManager::list` call is made
/// once, only for the project that matches here.
fn common_dir_matches_registered_root(root_canonical: &Path, target_common_dir: &Path) -> bool {
    let root_plain = strip_verbatim_path(root_canonical.to_path_buf());
    let root_git = root_plain.join(".git");
    std::fs::canonicalize(&root_git)
        .ok()
        .map(strip_verbatim_path)
        .is_some_and(|git| git == target_common_dir)
}

/// Resolve the single execution directory for a turn from the shared project
/// registry and, for explicit worktrees, real Git worktree ownership. Invalid,
/// archived, unregistered, missing, stale/prunable, or ambiguous
/// project/worktree context is a visible error (never a fallback to the bot
/// directory). Only turns with no project/worktree declaration keep the legacy
/// bot working directory.
pub(super) fn resolve_execution_workspace(
    registry: Option<&ProjectRegistry>,
    bot: &SessionPackage,
    explicit_worktree: Option<&str>,
    mounted_project_ids: &[String],
) -> Result<ResolvedWorkspace, String> {
    if let Some(raw) = explicit_worktree {
        let raw = raw.trim();
        if raw.is_empty() {
            return Err(
                "explicit worktree path is empty; refusing to fall back to the bot directory"
                    .to_string(),
            );
        }
        let registry = registry.ok_or_else(|| {
            format!(
                "explicit worktree '{raw}' cannot be validated because the project registry is unavailable; refusing to fall back to the bot directory"
            )
        })?;
        return resolve_explicit_worktree(registry, raw);
    }
    let mounted: BTreeSet<String> = mounted_project_ids
        .iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();
    if !mounted.is_empty() {
        let registry = registry.ok_or_else(|| {
            "mounted projects cannot be validated because the project registry is unavailable; refusing to fall back to the bot directory".to_string()
        })?;
        if mounted.len() > 1 {
            return Err(format!(
                "mounted projects ({}) are ambiguous for one execution directory; refusing to fall back to the bot directory",
                mounted.into_iter().collect::<Vec<_>>().join(", ")
            ));
        }
        let project_id = mounted.into_iter().next().expect("non-empty mounted set");
        return resolve_mounted_project(registry, &project_id);
    }
    Ok(ResolvedWorkspace {
        project_id: None,
        cwd: legacy_bot_cwd(bot),
        worktree_path: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolved_workspace_metadata_match_requires_exact_project_and_cwd() {
        let scoped = ResolvedWorkspace {
            project_id: Some("project-a".to_string()),
            cwd: "/tmp/project-a".to_string(),
            worktree_path: None,
        };
        assert!(scoped.matches_metadata("/tmp/project-a", Some("project-a")));
        assert!(!scoped.matches_metadata("/tmp/project-a", Some("project-b")));
        assert!(!scoped.matches_metadata("/tmp/project-a", None));
        assert!(!scoped.matches_metadata("/tmp/project-b", Some("project-a")));

        let projectless = ResolvedWorkspace {
            project_id: None,
            cwd: "/tmp/bot-home".to_string(),
            worktree_path: None,
        };
        assert!(projectless.matches_metadata("/tmp/bot-home", None));
        assert!(projectless.matches_metadata("/tmp/bot-home", Some(UNASSIGNED_PROJECT_ID)));
        assert!(!projectless.matches_metadata("/tmp/bot-home", Some("project-a")));
    }
}
