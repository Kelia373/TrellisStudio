//! A run's working directory: the project root, or a throwaway git worktree
//! per run that is removed with its branch when the run ends. A parked run
//! keeps its worktree, and the resume finds it again.

use std::path::{Path, PathBuf};

use super::ProjectRoots;
use crate::automation::model::{Isolation, RunId};
use crate::worktree::WorktreeManager;

/// The worktree name a run gets under `worktree_per_run`, else `None`.
pub(super) fn worktree_name(run_id: &RunId, isolation: Isolation) -> Option<String> {
    match isolation {
        Isolation::SharedInRoot => None,
        Isolation::WorktreePerRun => {
            let short: String = run_id.as_str().chars().take(8).collect();
            Some(format!("automation-{short}"))
        }
    }
}

fn branch_of(name: &str) -> String {
    format!("automation/{name}")
}

fn normalized_worktree_path(path: &Path) -> String {
    crate::path_validation::strip_verbatim_path(path.to_path_buf())
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string()
}

fn same_worktree_path(a: &Path, b: &Path) -> bool {
    let (a, b) = (normalized_worktree_path(a), normalized_worktree_path(b));
    #[cfg(windows)]
    {
        a.eq_ignore_ascii_case(&b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

pub(super) enum Workdir {
    Shared(PathBuf),
    Worktree {
        root: PathBuf,
        path: PathBuf,
        branch: String,
    },
}

impl Workdir {
    pub(super) fn shared(path: PathBuf) -> Self {
        Self::Shared(path)
    }

    /// `worktree` is the run's [`worktree_name`]: `None` runs in the root.
    pub(super) async fn prepare(
        roots: &ProjectRoots,
        project_id: &str,
        worktree: Option<&str>,
    ) -> Result<Self, String> {
        let root = roots(project_id).ok_or_else(|| "project_unavailable".to_string())?;
        let Some(name) = worktree.map(str::to_string) else {
            return Ok(Self::Shared(root));
        };
        if let Some(existing) = Self::existing(root.clone(), &name).await? {
            // Recreating it would resume the run without the edits it made.
            // Also prove the directory is still this project's live linked
            // worktree: Git can keep listing a path replaced by another repo
            // or a plain directory, and resuming there would run in the wrong
            // directory. A vanished or replaced worktree is released safely
            // below and fails the resume instead of falling back elsewhere.
            let check_root = root.clone();
            let check_path = existing.path().to_path_buf();
            let is_live = tokio::task::spawn_blocking(move || {
                crate::worktree::verify_registered_linked_worktree(&check_root, &check_path)
            })
            .await
            .map(|result| result.is_ok())
            .unwrap_or(false);
            if !is_live {
                log::warn!("[Automation] run worktree {name} is no longer a live linked worktree");
                existing.release().await;
                return Err("worktree_missing".to_string());
            }
            log::info!("[Automation] run worktree {name} reused");
            return Ok(existing);
        }
        let branch = branch_of(&name);
        let root_text = root.to_string_lossy().into_owned();
        let created = {
            let (root_text, name, branch) = (root_text.clone(), name.clone(), branch.clone());
            tokio::task::spawn_blocking(move || {
                WorktreeManager::create(&root_text, &name, &branch, true, None, None, None)
            })
            .await
        };
        match created {
            Ok(Ok(entry)) => Ok(Self::Worktree {
                root,
                path: PathBuf::from(entry.path),
                branch,
            }),
            Ok(Err(error)) => {
                log::warn!("[Automation] run worktree {name} could not be created: {error:?}");
                Err(format!("worktree_failed: {}", error.error_code()))
            }
            Err(error) => Err(format!("worktree_failed: {error}")),
        }
    }

    /// The run worktree `name` under `root`, if it is still checked out on
    /// the run's own branch. A listing that fails is an error, not absence.
    pub(super) async fn existing(root: PathBuf, name: &str) -> Result<Option<Self>, String> {
        let root_text = root.to_string_lossy().into_owned();
        let listed = match tokio::task::spawn_blocking(move || {
            WorktreeManager::list_including_prunable(&root_text)
        })
        .await
        {
            Ok(Ok(listed)) => listed,
            Ok(Err(error)) => return Err(format!("worktree_failed: {}", error.error_code())),
            Err(error) => return Err(format!("worktree_failed: {error}")),
        };
        let branch = branch_of(name);
        let Some(entry) = listed
            .into_iter()
            .find(|e| e.name == name && e.branch == branch)
        else {
            return Ok(None);
        };
        Ok(Some(Self::Worktree {
            root,
            path: PathBuf::from(entry.path),
            branch,
        }))
    }

    pub(super) fn path(&self) -> &Path {
        match self {
            Self::Shared(root) => root,
            Self::Worktree { path, .. } => path,
        }
    }

    pub(super) async fn release(self) {
        let Self::Worktree { root, path, branch } = self else {
            return;
        };
        let removed = tokio::task::spawn_blocking(move || -> Result<(), String> {
            let root_text = root.to_string_lossy().into_owned();
            let path_text = normalized_worktree_path(&path);
            let exists = match std::fs::symlink_metadata(&path) {
                Ok(_) => true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                Err(error) => return Err(format!("worktree path unreadable: {error}")),
            };
            let registered = WorktreeManager::list_including_prunable(&root_text)
                .map_err(|error| format!("worktree list failed: {error:?}"))?
                .into_iter()
                .find(|entry| {
                    entry.branch == branch
                        && same_worktree_path(Path::new(&entry.path), &path)
                });
            if !exists {
                // The directory is genuinely gone: clean only the registration
                // and branch proven to belong to this run. Never run a
                // repo-wide prune (it could discard unrelated stale entries).
                if registered.is_none() {
                    return Err("worktree_missing_registration".to_string());
                }
                WorktreeManager::remove_exact(&root_text, &path_text, true)
                    .map_err(|error| format!("worktree registration remove failed: {error:?}"))?;
                WorktreeManager::delete_branch(&root_text, &branch)
                    .map_err(|error| format!("worktree branch delete failed: {error:?}"))?;
                return Ok(());
            }
            // The path still exists. It may have been replaced by an ordinary
            // directory or another repository; never force-delete it unless it
            // is still this project's live linked worktree for this branch.
            let live = crate::worktree::verify_registered_linked_worktree(&root, &path).is_ok();
            if registered.is_none() || !live {
                return Err("worktree path is replaced or not owned by this run".to_string());
            }
            WorktreeManager::remove_exact(&root_text, &path_text, true)
                .map_err(|error| format!("worktree remove failed: {error:?}"))?;
            WorktreeManager::delete_branch(&root_text, &branch)
                .map_err(|error| format!("worktree branch delete failed: {error:?}"))?;
            Ok(())
        })
        .await;
        match removed {
            Ok(Ok(())) => {}
            Ok(Err(error)) => log::warn!("[Automation] run worktree cleanup skipped: {error}"),
            Err(error) => log::warn!("[Automation] run worktree cleanup task failed: {error}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    fn init_repo(repo: &Path) {
        git(repo, &["init", "-q"]);
        git(
            repo,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "init",
            ],
        );
    }

    fn add_unrelated_stale_registration(repo: &Path) {
        git(
            repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "unrelated/stale",
                ".termul/worktrees/unrelated",
            ],
        );
        std::fs::remove_dir_all(repo.join(".termul/worktrees/unrelated")).unwrap();
    }

    fn create_run_worktree(repo: &Path, name: &str) -> (PathBuf, PathBuf, String) {
        let root = repo.to_path_buf();
        let branch = branch_of(name);
        let entry = WorktreeManager::create(
            root.to_str().unwrap(),
            name,
            &branch,
            true,
            None,
            None,
            None,
        )
        .unwrap();
        let path = PathBuf::from(entry.path);
        (root, path, branch)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn release_removes_live_run_worktree_and_keeps_unrelated_stale_registration() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        init_repo(repo);
        add_unrelated_stale_registration(repo);
        let (root, path, branch) = create_run_worktree(repo, "automation-run-live");
        assert!(path.is_dir());

        Workdir::Worktree {
            root: root.clone(),
            path: path.clone(),
            branch: branch.clone(),
        }
        .release()
        .await;

        assert!(!path.exists());
        assert!(!git(&root, &["branch", "--list", &branch]).contains(&branch));
        let listed = git(&root, &["worktree", "list", "--porcelain"]);
        assert!(listed.contains("unrelated/stale"), "{listed}");
        assert!(git(&root, &["branch", "--list", "unrelated/stale"]).contains("unrelated/stale"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn release_refuses_plain_directory_replacement_and_keeps_sentinel() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        init_repo(repo);
        add_unrelated_stale_registration(repo);
        let (root, path, branch) = create_run_worktree(repo, "automation-run-plain");
        std::fs::remove_dir_all(&path).unwrap();
        std::fs::create_dir_all(&path).unwrap();
        std::fs::write(path.join("sentinel.txt"), "keep\n").unwrap();

        Workdir::Worktree {
            root: root.clone(),
            path: path.clone(),
            branch,
        }
        .release()
        .await;

        assert!(path.is_dir());
        assert_eq!(std::fs::read_to_string(path.join("sentinel.txt")).unwrap(), "keep\n");
        let listed = git(&root, &["worktree", "list", "--porcelain"]);
        assert!(listed.contains("unrelated/stale"), "{listed}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn release_refuses_foreign_repository_replacement_and_keeps_sentinel() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        init_repo(repo);
        add_unrelated_stale_registration(repo);
        let (root, path, branch) = create_run_worktree(repo, "automation-run-foreign");
        std::fs::remove_dir_all(&path).unwrap();
        std::fs::create_dir_all(&path).unwrap();
        git(&path, &["init", "-q"]);
        std::fs::write(path.join("sentinel.txt"), "keep\n").unwrap();

        Workdir::Worktree {
            root: root.clone(),
            path: path.clone(),
            branch,
        }
        .release()
        .await;

        assert!(path.is_dir());
        assert_eq!(std::fs::read_to_string(path.join("sentinel.txt")).unwrap(), "keep\n");
        let listed = git(&root, &["worktree", "list", "--porcelain"]);
        assert!(listed.contains("unrelated/stale"), "{listed}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn release_cleans_missing_run_worktree_without_global_prune() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        init_repo(repo);
        add_unrelated_stale_registration(repo);
        let (root, path, branch) = create_run_worktree(repo, "automation-run-gone");
        std::fs::remove_dir_all(&path).unwrap();

        Workdir::Worktree {
            root: root.clone(),
            path: path.clone(),
            branch: branch.clone(),
        }
        .release()
        .await;

        assert!(!path.exists());
        let listed = git(&root, &["worktree", "list", "--porcelain"]);
        assert!(!listed.contains("automation-run-gone"), "{listed}");
        assert!(!git(&root, &["branch", "--list", &branch]).contains(&branch));
        assert!(listed.contains("unrelated/stale"), "unrelated stale entry was pruned: {listed}");
        assert!(git(&root, &["branch", "--list", "unrelated/stale"]).contains("unrelated/stale"));
    }
}
