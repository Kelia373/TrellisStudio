//! Unified execution-directory resolution for bot dispatch.
//!
//! Turns execute either in a registered project's canonical root, in a real
//! linked Git worktree owned by a registered project, or (when no project or
//! worktree is declared) in the bot's legacy default directory. Invalid,
//! archived, unregistered, stale/prunable, or ambiguous context is a visible
//! error and never falls back to the bot directory.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use super::TaskSession;
use crate::acp::session_persistence::UNASSIGNED_PROJECT_ID;
use crate::bots::SessionPackage;
use crate::path_validation::{strip_verbatim_path, strip_verbatim_prefix};
use crate::web::project_registry::ProjectRegistry;
use crate::worktree::inspect_linked_worktree;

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
    let worktree = inspect_linked_worktree(&canonical).map_err(|error| {
        format!(
            "explicit worktree '{raw}' is not a live linked worktree ({error}); refusing to fall back to the bot directory"
        )
    })?;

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
        if !worktree.belongs_to_project_root(&root_canonical) {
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
        worktree
            .verify_registered_to(&project_root)
            .map_err(|error| {
                format!(
                    "explicit worktree '{raw}' is not a registered worktree of project '{project_id}' ({error}); refusing to fall back to the bot directory"
                )
            })?;
        let cwd = plain_path(worktree.canonical_root());
        return Ok(ResolvedWorkspace {
            project_id: Some(project_id),
            worktree_path: Some(cwd.clone()),
            cwd,
        });
    }
    if let Some((project_id, project_root)) = archived_match {
        worktree
            .verify_registered_to(&project_root)
            .map_err(|error| {
                format!(
                    "explicit worktree '{raw}' is not a registered worktree of project '{project_id}' ({error}); refusing to fall back to the bot directory"
                )
            })?;
        return Err(format!(
            "explicit worktree '{raw}' belongs to archived project '{project_id}'; refusing to fall back to the bot directory"
        ));
    }
    Err(format!(
        "explicit worktree '{raw}' is not a registered worktree of any active project; refusing to fall back to the bot directory"
    ))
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
