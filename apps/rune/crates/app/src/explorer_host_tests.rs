use model::editor::{Event, Read, sha256_hex};
use model::explorer::{Entry, Event as Tree, Op};
use model::persistence::{Cursor, OpenFile, ViewMode};
use rune::{Key, KeyEvent, Mods};

use crate::State;

/// `files` open and loaded, each typed into so it holds unsaved edits, with their records.
fn editing(files: &[&str]) -> State {
    let mut s = State::default();
    for path in files {
        s.workspace.files.open.push(OpenFile {
            file_path: (*path).into(),
            cursor_position: Cursor { line: 1, col: 1 },
            scroll_top: 0.0,
            view_mode: ViewMode::Code,
            is_dirty: true,
            draft_content: Some("xdisk".into()),
            last_modified: 0.0,
        });
        s.editors.open(path, None);
        let read = Read { content: "disk".into(), modified_at: 1.0, content_hash: Some(sha256_hex("disk")) };
        s.editors.step(Event::Loaded { path: (*path).into(), result: Ok(read) });
        s.editors.key(path, &KeyEvent { key: Key::Text("x".into()), mods: Mods::default() });
    }
    s.editors.effects.clear();
    s.explorer.step(Tree::Root(Some("/w/alpha".into())));
    s
}

fn renamed(s: &mut State, from: &str, to: &str, dir: bool) {
    let entry = Entry { name: from.rsplit('/').next().unwrap().into(), path: from.into(), dir, ignored: false };
    s.explorer.tree.listings.insert("/w/alpha".into(), model::explorer::Listing::Ready(vec![entry.clone()]));
    s.explorer.step(Tree::StartRename(from.into()));
    s.explorer.step(Tree::Done { op: Op::Rename { from: from.into(), to: to.into() }, result: Ok(()) });
    s.run_explorer_effects();
}

fn buffer(s: &State, path: &str) -> Option<(String, bool)> {
    s.editors.docs.docs.get(path).map(|d| (d.editor.text(), d.is_dirty()))
}

#[test]
fn renaming_a_file_with_unsaved_edits_keeps_them_under_the_new_name() {
    let mut s = editing(&["/w/alpha/a.rs"]);
    renamed(&mut s, "/w/alpha/a.rs", "/w/alpha/b.rs", false);
    assert_eq!(buffer(&s, "/w/alpha/b.rs"), Some(("xdisk".into(), true)));
    assert_eq!(buffer(&s, "/w/alpha/a.rs"), None);
    let record = s.workspace.files.get("/w/alpha/b.rs").expect("the record follows");
    assert_eq!((record.is_dirty, record.draft_content.as_deref()), (true, Some("xdisk")));
    assert!(s.workspace.files.get("/w/alpha/a.rs").is_none());
}

#[test]
fn renaming_a_folder_moves_every_open_file_inside_it_with_its_edits() {
    let mut s = editing(&["/w/alpha/src/a.rs", "/w/alpha/src/deep/b.rs", "/w/alpha/srcx.rs"]);
    renamed(&mut s, "/w/alpha/src", "/w/alpha/lib", true);
    assert_eq!(buffer(&s, "/w/alpha/lib/a.rs"), Some(("xdisk".into(), true)));
    assert_eq!(buffer(&s, "/w/alpha/lib/deep/b.rs"), Some(("xdisk".into(), true)));
    assert_eq!(buffer(&s, "/w/alpha/srcx.rs"), Some(("xdisk".into(), true)), "a sibling sharing the prefix stays");
    assert!(s.workspace.files.get("/w/alpha/lib/deep/b.rs").is_some());
}

/// The app with its project's folder listed as `a.rs` and `b.rs`, on screen.
fn listed_tree() -> rune::Runtime<State> {
    let mut rt = crate::tests::runtime_at((1280.0, 800.0));
    rt.update_if(|s, _tx| {
        let root = s.active_project().and_then(|p| p.path.clone()).expect("the project has a folder");
        let file = |name: &str| Entry { name: name.into(), path: format!("{root}/{name}"), dir: false, ignored: false };
        let entries = vec![file("a.rs"), file("b.rs")];
        s.explorer.step(Tree::Root(Some(root.clone())));
        s.explorer.step(Tree::Listed { dir: root, result: Ok(entries) });
        s.explorer.effects.clear();
        s.layout_step(model::shell_layout::Event::SetSidePanelVisible(serde_json::json!(true)));
        true
    });
    rt.frame(0.05);
    rt.frame(0.1);
    rt
}

fn shortcut(rt: &mut rune::Runtime<State>, key: Key) {
    rt.update_if(|s, tx| crate::keys::on_key(s, &KeyEvent { key: key.clone(), mods: Mods::default() }, tx));
    rt.frame(0.2);
}

#[test]
fn the_rename_and_delete_shortcuts_act_on_the_explorer_only_while_it_has_focus() {
    let mut rt = listed_tree();
    let root = rt.state.explorer.tree.root.clone().expect("a root");
    let a = format!("{root}/a.rs");
    rt.update_if(|s, _tx| {
        s.explorer.step(Tree::Select(a.clone()));
        true
    });
    shortcut(&mut rt, Key::Function(2));
    assert!(rt.state.explorer.tree.inline.is_none(), "F2 elsewhere leaves the explorer alone");
    crate::tests::tap(&mut rt, &ui::explorer::row_key(&a));
    shortcut(&mut rt, Key::Delete);
    assert_eq!(rt.state.explorer.tree.deleting.len(), 1, "Delete asks to delete the selection");
    rt.update_if(|s, _tx| {
        s.explorer.step(Tree::CancelDelete);
        true
    });
    crate::tests::tap(&mut rt, &ui::explorer::row_key(&a));
    shortcut(&mut rt, Key::Function(2));
    assert!(matches!(&rt.state.explorer.tree.inline, Some(model::explorer::Inline::Rename { entry }) if entry.path == a));
}

#[test]
fn a_search_match_opens_its_file_with_the_caret_waiting_for_its_line() {
    use model::explorer::search::{FileHits, Match};
    let mut rt = listed_tree();
    let root = rt.state.explorer.tree.root.clone().expect("a root");
    let path = format!("{root}/a.rs");
    let hits = FileHits { path: path.clone(), matches: vec![Match { line: 7, text: "fn main() {}".into() }] };
    rt.update_if(|s, _tx| {
        s.explorer.query = rune::TextEdit::new("main");
        let search = &mut s.explorer.tree.search;
        search.query = "main".into();
        search.completed = "main".into();
        search.results = vec![hits.clone()];
        search.files = Some(vec![]);
        true
    });
    rt.frame(0.3);
    rt.frame(0.35);
    assert!(crate::tests::present(&rt, "explorer-search-results"), "the results show for a query");
    assert!(!crate::tests::present(&rt, "explorer-rows"), "the tree gives way to current results");
    crate::tests::tap(&mut rt, &format!("explorer-search-match-{path}:7:0"));
    let tabs: Vec<String> = model::workspace::leaves(rt.state.workspace.root())
        .into_iter()
        .flat_map(|leaf| leaf.tabs.iter())
        .filter_map(|tab| match tab {
            model::workspace::Tab::Editor { file_path, .. } => Some(file_path.clone()),
            _ => None,
        })
        .collect();
    assert!(tabs.contains(&path), "the file opens in a tab: {tabs:?}");
    assert_eq!(rt.state.editors.lines.get(&path), Some(&7), "the caret waits for the file to load");
    assert_eq!(rt.state.explorer.tree.search.active.as_ref().map(|(p, l, _)| (p.as_str(), *l)), Some((path.as_str(), 7)));
}
