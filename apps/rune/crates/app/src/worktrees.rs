//! Worktree creation (`NewWorktreeModal.tsx`, `worktree-progress-store.ts`,
//! `worktree-reconciler.ts`): the New Worktree dialog's state, its `/worktree/*` routes and the
//! progress ops `WorktreeCreationCard` draws. The rules are `model::worktrees`; the dialog is
//! `worktrees_view`.
//!
//! Create streams `POST /worktree/create` (`streamProgress`, NDJSON): each git line feeds the
//! op, the `result` frame settles it. Success re-lists the project's worktrees (the only
//! writer of `project.worktrees`), links the project's symlink directories, opens a terminal in
//! the new worktree and closes the dialog. Switching and removing worktrees port in R15e;
//! [`State::open_new_worktree`] and [`State::reconcile_worktrees`] are their hooks.

use std::collections::{BTreeMap, BTreeSet};

use client::http::{HttpError, HttpRequest, Method};
use model::prefs::ClientFields;
use model::projects::{Event as ProjectEvent, Project, ProjectUpdates};
use model::worktrees::{self as wt, Branch, BranchType, Form, Frame, Listed, Op};
use rune::TextEdit;
use serde_json::{Value, json};
use ui::overlay::ToastKind;

use crate::State;
use crate::host::Fetch;

/// The overlay key of the New Worktree dialog.
pub const NEW_WORKTREE: &str = "new-worktree";

/// What a `/worktree/*` reply is for.
#[derive(Clone, Debug, PartialEq)]
pub enum WorktreeFetch {
    /// `GET /worktree/branches` for one opening of the dialog.
    Branches { project: String, request: u64, root: String },
    /// The streamed `POST /worktree/create` of a progress op.
    Create { progress: String },
    /// `POST /worktree/create-symlinks` after the dialog's create; the terminal opens after it.
    Symlinks { name: String, branch: String, project: String, path: String },
    /// `POST /worktree/list` re-listing a project's worktrees; only the latest read applies.
    List { project: String, root: String, request: u64 },
    /// `/worktree/resolve-base-branch` for a launcher's New worktree.
    BaseInfo { project: String },
    /// `/worktree/branches` for a launcher's base picker.
    LaunchBranches { project: String },
    /// `/worktree/copy-include-files` into a launch's new worktree.
    Include { progress: String },
}

/// The New Worktree dialog.
#[derive(Default)]
pub struct Dialog {
    pub project: String,
    pub name: TextEdit,
    pub branch_type: BranchType,
    pub selected_branch: String,
    pub new_branch: TextEdit,
    pub start_ref: TextEdit,
    pub search: TextEdit,
    pub branches: Vec<Branch>,
    pub branches_loading: bool,
    /// The branch read failed (not an empty list).
    pub branches_failed: bool,
    /// The branch read this opening waits for.
    pub branches_request: u64,
    /// The symlink directories checked when Create was pressed.
    pub submitted_symlinks: Vec<String>,
    /// The repository the create was sent for: the symlinks come from it.
    pub submitted_root: String,
    pub show_remote: bool,
    pub show_advanced: bool,
    pub show_symlinks: bool,
    pub symlinks: BTreeSet<String>,
    /// The create in flight, by progress id.
    pub creating: Option<String>,
    pub error: Option<String>,
}

impl Dialog {
    pub fn form(&self) -> Form {
        Form {
            branch_type: self.branch_type,
            selected_branch: self.selected_branch.clone(),
            new_branch_name: self.new_branch.text.clone(),
            start_ref: self.start_ref.text.clone(),
            worktree_name: self.name.text.clone(),
        }
    }
}

#[derive(Default)]
pub struct WorktreesUi {
    pub dialog: Option<Dialog>,
    /// The progress ops by id (`useWorktreeProgressStore.ops`).
    pub ops: BTreeMap<String, Op>,
    /// The cards a reader collapsed, by progress id (absent is open).
    pub collapsed: BTreeSet<String>,
    /// The last branch read's number.
    pub branch_reads: u64,
    /// The last worktree listing's number.
    pub list_seq: u64,
    /// The latest worktree listing per project.
    pub list_reads: BTreeMap<String, u64>,
    /// Launch creates called off before their reply, with their project.
    pub abandoned: BTreeMap<String, String>,
    /// Each launcher's Workspace pick, by project.
    pub picks: crate::worktree_launch::Picks,
    /// A launch's worktree being made.
    pub launch: Option<crate::worktree_launch::LaunchCreate>,
    /// The progress card a chat launched into a new worktree shows, by session.
    pub session_cards: BTreeMap<String, String>,
}

fn epoch_ms() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64)
    }
}

/// The host's message for a failed route.
fn reason(error: &HttpError) -> String {
    match error {
        HttpError::Refused { message, .. } => message.clone(),
        HttpError::Network(detail) => detail.clone(),
        HttpError::InProgress => "The first run of this create is still going".into(),
    }
}

pub(crate) fn error_code(error: &HttpError) -> &str {
    match error {
        HttpError::Refused { code, .. } => code,
        HttpError::Network(_) => "NETWORK_ERROR",
        HttpError::InProgress => "IN_PROGRESS",
    }
}

impl State {
    pub(crate) fn project_by_id(&self, id: &str) -> Option<&Project> {
        self.projects.store.projects.iter().find(|p| p.id == id)
    }

    /// The New Worktree dialog for `project` (the rail's New worktree, the `worktreeCreate`
    /// key): the form reset, the project's symlink directories checked and its branches read.
    pub(crate) fn open_new_worktree(&mut self, project: &str) {
        let Some(p) = self.project_by_id(project).cloned() else {
            return;
        };
        // A create still running keeps its dialog: reopening shows it, so its result lands.
        if self.worktrees.dialog.as_ref().is_some_and(|d| d.creating.is_some()) {
            self.overlays.open(NEW_WORKTREE);
            return;
        }
        let dialog = Dialog {
            project: p.id.clone(),
            symlinks: p.client.symlink_dirs.iter().flatten().cloned().collect(),
            branches_loading: p.path.is_some(),
            ..Dialog::default()
        };
        self.worktrees.dialog = Some(dialog);
        self.overlays.open(NEW_WORKTREE);
        if p.path.is_some() {
            self.fetch_dialog_branches();
            self.reconcile_worktrees(&p.id);
        }
    }

    /// Reads the dialog project's branches (again, after a failed read).
    pub(crate) fn fetch_dialog_branches(&mut self) {
        self.worktrees.branch_reads += 1;
        let request = self.worktrees.branch_reads;
        let Some(d) = &mut self.worktrees.dialog else { return };
        let Some(path) = self.projects.store.projects.iter().find(|p| p.id == d.project).and_then(|p| p.path.clone()) else { return };
        d.branches_request = request;
        d.branches_loading = true;
        d.branches_failed = false;
        let project = d.project.clone();
        let http = HttpRequest::get(&format!("/worktree/branches?projectPath={}", ui::composer::encode_query(&path)));
        self.worktree_request(http, WorktreeFetch::Branches { project, request, root: path });
    }

    /// The `worktreeCreate` key: the dialog for the active project when it is a git repo.
    pub(crate) fn worktree_create_shortcut(&mut self) {
        let Some(p) = self.active_project() else {
            return;
        };
        if p.client.is_git_repo == Some(true) {
            let id = p.id.clone();
            self.open_new_worktree(&id);
        }
    }

    pub(crate) fn close_new_worktree(&mut self) {
        self.overlays.close(NEW_WORKTREE);
        self.worktrees.dialog = None;
    }

    fn worktree_request(&mut self, request: HttpRequest, tag: WorktreeFetch) {
        if let Some(host) = &mut self.host {
            host.request(request, Fetch::Worktree(tag));
        }
    }

    /// `reconcileProjectWorktrees`: re-list `project`'s worktrees from git.
    pub(crate) fn reconcile_worktrees(&mut self, project: &str) {
        let Some(root) = self.project_by_id(project).and_then(|p| p.path.clone()) else {
            return;
        };
        self.worktrees.list_seq += 1;
        let request = self.worktrees.list_seq;
        self.worktrees.list_reads.insert(project.to_owned(), request);
        let http = HttpRequest {
            method: Method::Post,
            path: "/worktree/list".into(),
            body: Some(json!({ "projectPath": root })),
            command_id: None,
        };
        self.worktree_request(http, WorktreeFetch::List { project: project.to_owned(), root, request });
    }

    /// The name follows the branch while it is empty (`NewWorktreeModal`'s auto-fill effect).
    pub(crate) fn worktree_autoname(&mut self) -> bool {
        let Some(d) = &mut self.worktrees.dialog else {
            return false;
        };
        match d.form().auto_name() {
            Some(name) if name != d.name.text => {
                d.name = TextEdit::new(&name);
                true
            }
            _ => false,
        }
    }

    pub(crate) fn worktree_pick_branch(&mut self, name: String) {
        if let Some(d) = &mut self.worktrees.dialog {
            d.selected_branch = name;
        }
    }

    pub(crate) fn worktree_dialog(&mut self, edit: impl FnOnce(&mut Dialog)) {
        if let Some(d) = &mut self.worktrees.dialog {
            edit(d);
        }
    }

    /// Create & open: validate, then stream the create with a live progress op.
    pub(crate) fn create_worktree(&mut self) {
        let locked = self.projects.store.is_worktree_operation_locked;
        let Some(d) = &self.worktrees.dialog else {
            return;
        };
        if d.creating.is_some() || d.name.text.trim().is_empty() {
            return;
        }
        let Some(project) = self.project_by_id(&d.project).cloned() else {
            return;
        };
        let form = d.form();
        if let Some(error) = form.validate(&project, locked) {
            self.worktree_dialog(|d| d.error = Some(error));
            return;
        }
        let request = form.request(project.path.as_deref().unwrap_or_default());
        let progress = crate::ids::uuid();
        self.worktrees.ops.insert(progress.clone(), Op::begin(Some(request.branch.clone())));
        self.worktree_dialog(|d| {
            d.creating = Some(progress.clone());
            d.error = None;
            d.submitted_symlinks = d.symlinks.iter().cloned().collect();
            d.submitted_root = request.project_path.clone();
        });
        self.projects_step(ProjectEvent::SetWorktreeOperationLock(true));
        let http = HttpRequest {
            method: Method::Post,
            path: "/worktree/create".into(),
            body: Some(request.body(&progress)),
            command_id: Some(crate::ids::uuid()),
        };
        log::info!("[worktree] create start (new branch: {})", request.is_new_branch);
        if let Some(host) = &mut self.host {
            host.stream(http, Fetch::Worktree(WorktreeFetch::Create { progress }));
        }
    }

    /// One streamed frame of a create.
    pub(crate) fn worktree_frame(&mut self, tag: &WorktreeFetch, frame: &Value) {
        let WorktreeFetch::Create { progress } = tag else {
            return;
        };
        let Some(op) = self.worktrees.ops.get_mut(progress) else {
            return;
        };
        match Frame::of(frame) {
            Some(Frame::Preparing) => op.handle_line("preparing"),
            Some(Frame::Progress(line)) => op.handle_line(&line),
            _ => {}
        }
    }

    pub(crate) fn worktree_replied(&mut self, tag: WorktreeFetch, result: Result<Value, HttpError>) {
        match tag {
            WorktreeFetch::Branches { project, request, root } => {
                // A reply for a folder the project no longer has is dropped.
                if self.project_by_id(&project).and_then(|p| p.path.as_deref()) == Some(root.as_str()) {
                    self.worktree_branches(&project, request, result);
                }
            }
            WorktreeFetch::Create { progress } => self.worktree_created(&progress, result),
            WorktreeFetch::Symlinks { name, branch, project, path } => {
                self.worktree_symlinked(&name, &branch, result);
                self.open_worktree_terminal(&project, path);
            }
            WorktreeFetch::List { project, root, request } => {
                if self.worktrees.list_reads.get(&project) == Some(&request) {
                    self.worktrees_listed(&project, &root, result);
                }
            }
            WorktreeFetch::BaseInfo { project } => self.base_info_replied(&project, result),
            WorktreeFetch::LaunchBranches { project } => self.launch_branches_replied(&project, result),
            WorktreeFetch::Include { progress } => self.launch_include_copied(&progress, result),
        }
    }

    fn worktree_branches(&mut self, project: &str, request: u64, result: Result<Value, HttpError>) {
        let Some(d) = self.worktrees.dialog.as_mut().filter(|d| d.project == project && d.branches_request == request) else {
            return;
        };
        d.branches_loading = false;
        match result.and_then(|v| client::http::decode::<Vec<Branch>>(v)) {
            Ok(branches) => {
                d.branches = branches;
                d.branches_failed = false;
            }
            Err(_) => {
                d.branches = Vec::new();
                d.branches_failed = true;
            }
        }
    }

    fn worktree_created(&mut self, progress: &str, result: Result<Value, HttpError>) {
        if self.is_launch_progress(progress) {
            return self.launch_created_worktree(result);
        }
        if let Some(project) = self.worktrees.abandoned.remove(progress) {
            return self.reconcile_worktrees(&project);
        }
        let created = result.and_then(|v| client::http::decode::<Listed>(v));
        if let Some(op) = self.worktrees.ops.get_mut(progress) {
            op.finish(created.as_ref().err().map(reason));
        }
        self.worktrees.ops.remove(progress);
        self.worktrees.collapsed.remove(progress);
        // Only the dialog's create holds the lock; any other reply leaves it.
        if !self.worktrees.dialog.as_ref().is_some_and(|d| d.creating.as_deref() == Some(progress)) {
            return;
        }
        self.projects_step(ProjectEvent::SetWorktreeOperationLock(false));
        let Some(d) = self.worktrees.dialog.as_mut() else { return };
        d.creating = None;
        let created = match created {
            Ok(created) => created,
            Err(e) => {
                log::warn!("[worktree] create failed code={}", error_code(&e));
                let why = reason(&e);
                d.error = Some(why.clone());
                let project = d.project.clone();
                self.toast_error("Failed to create worktree", &why);
                // git may have made the checkout before the reply was lost: list what exists.
                self.reconcile_worktrees(&project);
                return;
            }
        };
        let project = d.project.clone();
        let symlinks = std::mem::take(&mut d.submitted_symlinks);
        let root = std::mem::take(&mut d.submitted_root);
        log::info!("[worktree] create ok");
        self.reconcile_worktrees(&project);
        if symlinks.is_empty() {
            self.toasts.push(
                self.now,
                ToastKind::Info,
                "Worktree created",
                Some(&format!("\"{}\" created successfully on branch \"{}\".", created.name, created.branch)),
            );
        } else {
            let request = HttpRequest {
                method: Method::Post,
                path: "/worktree/create-symlinks".into(),
                body: Some(json!({ "projectPath": root, "worktreePath": created.path, "symlinkDirs": symlinks })),
                command_id: None,
            };
            let tag = WorktreeFetch::Symlinks { name: created.name.clone(), branch: created.branch.clone(), project: project.clone(), path: created.path.clone() };
            // The terminal waits for the links, so its shell starts with them in place.
            match &mut self.host {
                Some(host) => host.request(request, Fetch::Worktree(tag)),
                None => self.worktree_replied(tag, Err(HttpError::Network("not connected".into()))),
            }
            return self.close_new_worktree();
        }
        self.open_worktree_terminal(&project, created.path.clone());
        self.close_new_worktree();
    }

    /// Opens a terminal in a new worktree when its project is on screen.
    fn open_worktree_terminal(&mut self, project: &str, path: String) {
        if self.active_project().map(|p| p.id.as_str()) == Some(project) {
            self.spawn_terminal_in(None, Some(path));
        } else {
            self.toasts.push(
                self.now,
                ToastKind::Info,
                "Worktree ready \u{2014} terminal not opened",
                Some("No active pane to open a terminal in. Switch to a workspace pane first."),
            );
        }
    }

    fn worktree_symlinked(&mut self, name: &str, branch: &str, result: Result<Value, HttpError>) {
        if let Err(e) = &result {
            log::warn!("[worktree] symlink setup failed code={}", error_code(e));
        }
        let statuses: Option<Vec<String>> = result.ok().and_then(|v| {
            v.as_array().map(|rows| {
                rows.iter()
                    .map(|r| r.get("status").and_then(Value::as_str).unwrap_or_default().to_owned())
                    .collect()
            })
        });
        let (title, detail) = match statuses {
            Some(statuses) => {
                let count = |s: &str| statuses.iter().filter(|x| *x == s).count();
                let (created, skipped, failed) = (count("created"), count("skipped"), count("failed"));
                if failed > 0 {
                    log::warn!("[worktree] symlink setup partial: failed={failed} skipped={skipped}");
                    (
                        "Worktree created with symlink warnings",
                        format!("{created} symlink(s) created, {skipped} skipped, {failed} failed."),
                    )
                } else {
                    ("Worktree created", format!("\"{name}\" created on branch \"{branch}\" with {created} symlink(s)."))
                }
            }
            None => ("Worktree created", format!("\"{name}\" created on branch \"{branch}\". Symlink setup had issues.")),
        };
        self.toasts.push(self.now, ToastKind::Info, title, Some(&detail));
    }

    /// Merge a listing into the project's worktrees (a failed listing leaves them).
    fn worktrees_listed(&mut self, project: &str, root: &str, result: Result<Value, HttpError>) {
        let Some(p) = self.project_by_id(project) else {
            return;
        };
        if p.path.as_deref().map(model::workspace::normalize_path) != Some(model::workspace::normalize_path(root)) {
            return;
        }
        let listed = match result.and_then(|v| client::http::decode::<Vec<Listed>>(v)) {
            Ok(listed) => listed,
            Err(e) => {
                let c = error_code(&e);
                if (c == "NOT_A_GIT_REPO" || c == "GIT_NOT_FOUND") && p.client.is_git_repo != Some(false) {
                    self.update_client(project, ClientFields { is_git_repo: Some(false), ..ClientFields::default() });
                }
                return;
            }
        };
        let stored = p.client.worktrees.clone().unwrap_or_default();
        let merged = wt::merge_worktrees(&stored, &listed, root, &model::snapshots::iso(epoch_ms()));
        if merged != stored {
            self.update_client(project, ClientFields { worktrees: Some(merged), ..ClientFields::default() });
        }
    }

    fn update_client(&mut self, project: &str, client: ClientFields) {
        self.projects_step(ProjectEvent::UpdateProject(
            project.to_owned(),
            ProjectUpdates { client, ..ProjectUpdates::default() },
        ));
    }

    /// Open or collapse a progress card.
    pub(crate) fn toggle_worktree_card(&mut self, progress: &str) {
        if !self.worktrees.collapsed.remove(progress) {
            self.worktrees.collapsed.insert(progress.to_owned());
        }
    }
}
