use client::http::HttpError;
use client::ws::Command;
use model::prefs::Worktree;
use rune::TextEdit;
use serde_json::{Value, json};
use troupe_protocol::ws::WsRequestType;
use ui::composer::view::{Foot, Mode, StripMenu, WorkspaceAct};

use crate::State;
use crate::composer::Host;
use crate::worktree_launch::Checkout;
use crate::worktrees::WorktreeFetch;

fn launcher() -> Host {
    Host::Launcher("p-a".into())
}

fn worktree(id: &str, branch: &str) -> Worktree {
    Worktree {
        id: id.into(),
        name: branch.into(),
        branch: branch.into(),
        path: format!("/w/alpha/.termul/worktrees/{branch}"),
        created_at: "t".into(),
        outside_project_root: None,
    }
}

/// Alpha on screen, a git repo, with its launcher's agent read.
fn ready(worktrees: Option<Vec<Worktree>>) -> State {
    let mut s = crate::tests::showing_alpha();
    s.apply(client::ws::Output::Reply { call: 7, result: Ok(None) });
    s.apply(client::ws::Output::Reply { call: 8, result: Ok(None) });
    let project = s.projects.store.projects.iter_mut().find(|p| p.id == "p-a").expect("alpha");
    project.client.is_git_repo = Some(true);
    project.client.git_branch = Some("main".into());
    project.client.worktrees = worktrees;
    s.agents_loaded(Some(json!([{ "id": "cfg", "name": "A" }])));
    s.last_agent_loaded(Some(json!({ "agentId": "cfg", "mode": "acp" })));
    s
}

fn spawns(s: &State) -> Vec<Value> {
    s.sync
        .sent
        .iter()
        .filter_map(|c| match c {
            Command::Call { kind: WsRequestType::SpawnAgent, payload, .. } => Some(payload.clone()),
            _ => None,
        })
        .collect()
}

fn send(s: &mut State, text: &str) {
    s.draft_mut(&launcher()).edit = TextEdit::new(text);
    s.launch_from(&launcher());
}

fn base_known(s: &mut State) {
    s.launch_workspace_act(&launcher(), WorkspaceAct::Mode(Mode::New));
    s.worktree_replied(
        WorktreeFetch::BaseInfo { project: "p-a".into() },
        Ok(json!({ "defaultBase": "main", "currentBranch": "dev", "isDetached": false })),
    );
}

#[test]
fn the_strip_follows_the_switcher_pick_until_chosen() {
    let mut s = ready(Some(vec![worktree("wt-1", "feat")]));
    let foot = |s: &State| match s.foot(&launcher()) {
        Foot::Launcher { workspace: Some(w), .. } => w,
        other => panic!("no strip: {other:?}"),
    };
    assert_eq!(foot(&s).mode, Mode::Current);
    s.layout.record.worktree_pick_by_project.insert("p-a".into(), "/w/alpha/.termul/worktrees/feat".into());
    assert_eq!((foot(&s).mode, foot(&s).existing.as_deref()), (Mode::Existing, Some("wt-1")));
    assert_eq!(s.launch_checkout("p-a"), Ok(Checkout::Existing("/w/alpha/.termul/worktrees/feat".into())));
    s.launch_workspace_act(&launcher(), WorkspaceAct::Open(Some(StripMenu::Workspace)));
    assert_eq!(foot(&s).open, Some(StripMenu::Workspace));
    s.launch_workspace_act(&launcher(), WorkspaceAct::Mode(Mode::Current));
    assert_eq!((foot(&s).mode, foot(&s).open), (Mode::Current, None));
    assert_eq!(s.launch_checkout("p-a"), Ok(Checkout::Current), "a user choice stops following the pick");
}

#[test]
fn new_worktree_takes_the_resolved_base_and_lists_the_options() {
    let mut s = ready(None);
    s.launch_workspace_act(&launcher(), WorkspaceAct::Mode(Mode::New));
    assert_eq!(s.launch_checkout("p-a"), Err("Pick a base branch for the worktree".into()));
    base_known(&mut s);
    s.worktree_replied(
        WorktreeFetch::LaunchBranches { project: "p-a".into() },
        Ok(json!([{ "name": "dev", "isRemote": false, "isCurrent": true }, { "name": "main", "isRemote": false, "isCurrent": false }, { "name": "origin/x", "isRemote": true, "isCurrent": false }])),
    );
    let Foot::Launcher { workspace: Some(w), .. } = s.foot(&launcher()) else { panic!("strip") };
    assert_eq!(w.base.as_deref(), Some("main"));
    assert_eq!(w.bases.iter().map(|(v, _)| v.as_str()).collect::<Vec<_>>(), ["dev", "main"]);
    s.launch_workspace_act(&launcher(), WorkspaceAct::Base("dev".into()));
    assert_eq!(s.launch_checkout("p-a"), Ok(Checkout::New("dev".into())));
}

#[test]
fn a_new_worktree_launch_makes_the_worktree_then_starts_the_agent_in_it() {
    let mut s = ready(None);
    base_known(&mut s);
    send(&mut s, "go");
    assert!(s.composer.launching.is_some());
    assert!(spawns(&s).is_empty(), "the agent waits for its worktree");
    let c = s.worktrees.launch.clone().expect("the worktree is being made");
    assert_eq!(c.base, "main");
    let tag = WorktreeFetch::Create { progress: c.progress.clone() };
    s.worktree_frame(&tag, &json!({ "type": "progress", "line": "Updating files:  20% (1/5)" }));
    let t = s.tokens();
    assert!(s.launcher_worktree_card(t, "p-a").is_some(), "the launcher shows git's progress");
    assert_eq!(s.worktrees.ops[&c.progress].branch.as_deref(), Some(format!("chat/{}", c.id).as_str()));

    let path = format!("/w/alpha/.termul/worktrees/{}", c.id);
    s.worktree_replied(tag, Ok(json!({ "name": c.id, "branch": format!("chat/{}", c.id), "path": path, "headCommit": "a" })));
    // With no host link the `.worktree-include` copy settles at once; then the agent starts.
    assert!(s.worktrees.ops[&c.progress].lines.iter().any(|l| l.starts_with("Copying .worktree-include")));
    assert_eq!(spawns(&s).len(), 1, "then the agent starts");
    assert_eq!(s.composer.launching.as_ref().map(|l| l.cwd.as_str()), Some(path.as_str()));
    assert!(s.worktrees.launch.is_none());

    // The chat keeps the done card after its first message.
    s.launch_created("agent-1".into(), Ok(Some(json!({ "sessionId": "chat-9" }))));
    assert_eq!(s.worktrees.session_cards.get("chat-9"), Some(&c.progress));
    assert!(s.session_worktree_card(t, "chat-9").is_some());
}

#[test]
fn a_collision_retries_once_under_dash_two_then_fails() {
    let mut s = ready(None);
    base_known(&mut s);
    send(&mut s, "go");
    let c = s.worktrees.launch.clone().expect("making");
    let collide = || Err(HttpError::Refused { status: 200, code: "BRANCH_EXISTS".into(), message: "exists".into() });
    s.worktree_replied(WorktreeFetch::Create { progress: c.progress.clone() }, collide());
    assert!(s.worktrees.launch.as_ref().is_some_and(|l| l.retry));
    assert_eq!(s.worktrees.ops[&c.progress].branch.as_deref(), Some(format!("chat/{}-2", c.id).as_str()));
    s.worktree_replied(WorktreeFetch::Create { progress: c.progress.clone() }, collide());
    assert!(s.worktrees.launch.is_none());
    assert!(s.composer.launching.is_none(), "the launch ends; its draft stays");
    assert!(spawns(&s).is_empty());
    assert!(!s.worktrees.ops.contains_key(&c.progress));
}

#[test]
fn an_existing_worktree_launch_runs_in_its_folder() {
    let mut s = ready(Some(vec![worktree("wt-1", "feat")]));
    s.launch_workspace_act(&launcher(), WorkspaceAct::Mode(Mode::Existing));
    send(&mut s, "go");
    assert_eq!(s.composer.launching.as_ref().map(|l| l.cwd.as_str()), Some("/w/alpha/.termul/worktrees/feat"));
    assert_eq!(spawns(&s).len(), 1);
}

#[test]
fn a_called_off_launch_relists_when_its_worktree_lands() {
    let mut s = ready(None);
    base_known(&mut s);
    send(&mut s, "go");
    let c = s.worktrees.launch.clone().expect("making");
    s.cancel_launch("test");
    assert!(s.worktrees.launch.is_none());
    let before = s.worktrees.list_reads.get("p-a").copied();
    s.worktree_replied(WorktreeFetch::Create { progress: c.progress.clone() }, Ok(json!({ "name": c.id, "branch": "b", "path": "/w/alpha/x", "headCommit": "a" })));
    assert_ne!(s.worktrees.list_reads.get("p-a").copied(), before, "the project is listed again");
    assert!(s.worktrees.abandoned.is_empty());
    assert!(spawns(&s).is_empty());
}

#[test]
fn the_strip_holds_its_pick_while_a_launch_is_pending() {
    let mut s = ready(None);
    base_known(&mut s);
    send(&mut s, "go");
    s.launch_workspace_act(&launcher(), WorkspaceAct::Mode(Mode::Current));
    s.launch_workspace_act(&launcher(), WorkspaceAct::Base("dev".into()));
    assert_eq!(s.launch_checkout("p-a"), Ok(Checkout::New("main".into())));
}
