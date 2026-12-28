//! Controlled worktree lifecycle hooks for bot items.
//!
//! Bot-driven work happens in Trellis-managed worktrees under
//! `<project>/.termul/worktrees/<name>`. A closed item cleans only a path that
//! is provably managed and never touches a main repository checkout. Dirty or
//! locked worktrees are left in place and the anomaly is logged.

use std::path::{Component, Path, PathBuf};

use super::items::{BotItem, BotItems, ItemError};

/// Outcome of a closed-item cleanup attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeCleanupReport {
    pub cleaned: bool,
    pub worktree_path: Option<String>,
    pub skipped_reason: Option<String>,
    pub error: Option<String>,
}

impl WorktreeCleanupReport {
    fn skipped(path: Option<&str>, reason: &str) -> Self {
        Self {
            cleaned: false,
            worktree_path: path.map(str::to_string),
            skipped_reason: Some(reason.to_string()),
            error: None,
        }
    }
}

/// Derive the owning repository root from a managed worktree path.
///
/// Only paths containing the `.termul/worktrees` component pair qualify, so a
/// leading repository path cannot trick cleanup into deleting a main checkout.
#[must_use]
pub fn managed_project_root(worktree_path: &str) -> Option<PathBuf> {
    let path = Path::new(worktree_path);
    if !crate::worktree::WorktreeManager::is_managed_path(worktree_path) {
        return None;
    }
    let components: Vec<Component<'_>> = path.components().collect();
    for index in 0..components.len().saturating_sub(1) {
        let is_termul = matches!(
            components[index],
            Component::Normal(name) if name == ".termul"
        );
        let is_worktrees = matches!(
            components[index + 1],
            Component::Normal(name) if name == "worktrees"
        );
        if is_termul && is_worktrees {
            if index == 0 {
                return None;
            }
            let root: PathBuf = components[..index].iter().collect();
            let resolved = std::fs::canonicalize(&root).unwrap_or(root);
            let text = resolved.to_string_lossy();
            let stripped = crate::path_validation::strip_verbatim_prefix(&text);
            return Some(PathBuf::from(stripped.into_owned()));
        }
    }
    None
}

/// Remove the managed worktree bound to an item, when the item targets one.
///
/// Returns a report; cleanup failures are logged and written to the project's
/// `.termul/worktree-cleanup-errors.log` so an operator can inspect them.
#[must_use]
pub fn cleanup_item_worktree(item: &BotItem) -> WorktreeCleanupReport {
    let Some(path) = item.worktree_path.as_deref().map(str::trim).filter(|p| !p.is_empty())
    else {
        return WorktreeCleanupReport::skipped(None, "item has no worktree");
    };
    if !crate::worktree::WorktreeManager::is_managed_path(path) {
        return WorktreeCleanupReport::skipped(Some(path), "not a managed worktree");
    }
    let Some(root) = managed_project_root(path) else {
        return WorktreeCleanupReport::skipped(Some(path), "managed worktree root unavailable");
    };
    let root_str = root.to_string_lossy().into_owned();
    match crate::worktree::WorktreeManager::remove(&root_str, path, false) {
        Ok(()) => WorktreeCleanupReport {
            cleaned: true,
            worktree_path: Some(path.to_string()),
            skipped_reason: None,
            error: None,
        },
        Err(error) => {
            let detail = error.to_string();
            log::warn!(
                "[bots] could not remove managed worktree {path} on item {}: {detail}",
                item.id
            );
            append_anomaly_log(&root, &item.id, path, &detail);
            WorktreeCleanupReport {
                cleaned: false,
                worktree_path: Some(path.to_string()),
                skipped_reason: None,
                error: Some(detail),
            }
        }
    }
}

/// Cleanup hook run by `BotItems::done` / `cancel`.
pub fn cleanup_after_item_close(item: &BotItem) {
    let report = cleanup_item_worktree(item);
    if let Some(error) = report.error {
        log::warn!(
            "[bots] worktree cleanup anomaly for item {} at {:?}: {error}",
            item.id,
            report.worktree_path
        );
    }
}

fn append_anomaly_log(root: &Path, item_id: &str, worktree_path: &str, detail: &str) {
    let dir = root.join(".termul");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("worktree-cleanup-errors.log");
    let line = format!(
        "{} item={} path={} detail={}\n",
        chrono::Utc::now().to_rfc3339(),
        item_id,
        worktree_path,
        detail.replace('\n', " ")
    );
    use std::io::Write as _;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = file.write_all(line.as_bytes());
    }
}

/// Bind a managed worktree to an item (reviewer or executor handoff).
pub fn bind_worktree(
    items: &BotItems,
    slug: &str,
    id: &str,
    worktree_path: Option<&str>,
    worktree_branch: Option<&str>,
    now_ms: i64,
) -> Result<crate::bots::items::BotItemDetail, ItemError> {
    items.bind_worktree(slug, id, worktree_path, worktree_branch, now_ms)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bots::items::{BotItems, CreateItemRequest, ItemAuthorKind, ItemStatus};
    use std::process::Command;

    fn item_with_worktree(path: &str) -> BotItem {
        BotItem {
            id: "item-1".to_string(),
            number: 1,
            bot_slug: "arch".to_string(),
            title: "Task".to_string(),
            done_means: String::new(),
            description: String::new(),
            status: ItemStatus::InProgress,
            waiting_note: None,
            pending_ask: None,
            links: Vec::new(),
            session_id: None,
            session_title: None,
            cancel_reason: None,
            created_at: 1,
            updated_at: 1,
            closed_at: None,
            group_id: None,
            parent_item_id: None,
            locked_bot_slug: None,
            handoff_to_bot_slug: None,
            worktree_path: Some(path.to_string()),
            worktree_branch: Some("feat/wt".to_string()),
            snoozed_until: None,
        }
    }

    #[test]
    fn cleanup_refuses_main_checkout_and_logs_managed_failures() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let marker = root.join("main-file.txt");
        std::fs::write(&marker, "keep").unwrap();

        let refused = cleanup_item_worktree(&item_with_worktree(&root.to_string_lossy()));
        assert!(!refused.cleaned);
        assert_eq!(refused.skipped_reason.as_deref(), Some("not a managed worktree"));
        assert!(refused.error.is_none());
        assert!(marker.exists(), "main repo is never deleted");

        let managed = root.join(".termul").join("worktrees").join("wt");
        std::fs::create_dir_all(&managed).unwrap();
        let managed_text = managed.to_string_lossy().to_string();
        assert_eq!(
            managed_project_root(&managed_text).unwrap(),
            std::fs::canonicalize(root)
                .map(|path| {
                    let text = path.to_string_lossy();
                    PathBuf::from(
                        crate::path_validation::strip_verbatim_prefix(&text).into_owned(),
                    )
                })
                .unwrap()
        );
        let report = cleanup_item_worktree(&item_with_worktree(&managed_text));
        assert!(!report.cleaned);
        assert!(report.error.is_some(), "non-git root fails removal");
        assert!(managed.exists(), "failed cleanup leaves the worktree in place");
        let log = root
            .join(".termul")
            .join("worktree-cleanup-errors.log")
            .to_string_lossy()
            .to_string();
        let log_text = std::fs::read_to_string(&log).unwrap();
        assert!(log_text.contains("item=item-1"), "{log_text}");
        assert!(log_text.contains("path="), "{log_text}");
        assert!(marker.exists());
    }

    #[test]
    fn done_removes_only_a_managed_git_worktree_and_keeps_the_main_repo() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let git_ok = Command::new("git")
            .args(["init", "-q"])
            .current_dir(root)
            .status()
            .is_ok_and(|status| status.success());
        if !git_ok {
            return;
        }
        let _ = Command::new("git")
            .args(["config", "user.email", "test@example.com"])
            .current_dir(root)
            .status();
        let _ = Command::new("git")
            .args(["config", "user.name", "Test"])
            .current_dir(root)
            .status();
        std::fs::write(root.join("README.md"), "main").unwrap();
        let _ = Command::new("git")
            .args(["add", "README.md"])
            .current_dir(root)
            .status();
        let _ = Command::new("git")
            .args(["commit", "-q", "-m", "init"])
            .current_dir(root)
            .status();
        let worktree = root.join(".termul").join("worktrees").join("wt");
        std::fs::create_dir_all(worktree.parent().unwrap()).unwrap();
        let added = Command::new("git")
            .args([
                "worktree",
                "add",
                "-b",
                "feat/wt",
                &worktree.to_string_lossy(),
            ])
            .current_dir(root)
            .status()
            .is_ok_and(|status| status.success());
        if !added {
            return;
        }
        let app_data = tempfile::tempdir().unwrap();
        let bot_dir = app_data.path().join(crate::bots::BOTS_DIR).join("arch");
        std::fs::create_dir_all(&bot_dir).unwrap();
        let items = BotItems::open(app_data.path()).unwrap();
        let item = items
            .create(
                "arch",
                CreateItemRequest {
                    parent_item_id: None,
                    title: "Ship".to_string(),
                    done_means: String::new(),
                    description: String::new(),
                    status: Some(ItemStatus::InProgress),
                    waiting_note: None,
                    pending_ask: None,
                    links: Vec::new(),
                    group_id: None,
                    worktree_path: Some(worktree.to_string_lossy().to_string()),
                    worktree_branch: Some("feat/wt".to_string()),
                    session_id: None,
                    session_title: None,
                    snoozed_until: None,
                },
                ItemAuthorKind::Owner,
                10,
            )
            .unwrap();
        let detail = items.done("arch", &item.id, ItemAuthorKind::Owner, 20).unwrap();
        assert_eq!(detail.item.status, ItemStatus::Done);
        assert!(!worktree.exists(), "managed worktree is removed on done");
        assert!(root.join(".git").exists(), "main repo git metadata stays");
        assert!(root.join("README.md").exists(), "main checkout stays");
    }
}
