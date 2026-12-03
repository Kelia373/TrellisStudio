//! The diff tab (`components/git/DiffTab.tsx`): one working-tree file's staged or unstaged
//! diff, drawn by `rune-kit`'s `DiffView` from the patch the server returns.

use model::workspace::Tab;
use rune::{El, col, icon, row, text};
use rune_kit::diff::{DiffMode, DiffState, DiffView};
use theme::Tokens;
use ui::git::{glyph, hunk, split_path};
use ui::type_::{MICRO, sans};
use ui::{Button, ButtonSize, ButtonVariant};

use crate::State;
use crate::git::WorkingDiffView;

thread_local! {
    static EMPTY: &'static DiffState = Box::leak(Box::new(DiffState::new(Vec::new())));
}

fn view_of<'a>(s: &'a State, id: &str) -> &'a DiffState {
    s.git.diff_views.get(id).map_or_else(|| EMPTY.with(|e| *e), |diff| &diff.view)
}

/// The body of a diff tab, or `None` for another kind.
pub fn tab_body(s: &State, t: &'static Tokens, tab: &Tab) -> Option<El> {
    let Tab::Diff { id, cwd, path, staged } = tab else {
        return None;
    };
    let header = header(t, id, path, *staged);
    let body = diff_body(s, t, id, cwd, path, *staged);
    Some(col().key(format!("tab-body-{id}")).w_full().grow(1.0).min_h(0.0).child(header).child(body))
}

/// The diff's header: the file, its folder and the side shown.
pub fn header(t: &Tokens, id: &str, path: &str, staged: bool) -> El {
    let c = &t.colors;
    let (name, dir) = split_path(path);
    let side = if staged { "Staged" } else { "Unstaged" };
    row()
        .key(format!("diff-header-{id}"))
        .w_full()
        .h(36.0)
        .px(12.0)
        .gap(8.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], c.border)
        .child(icon(glyph("FileDiff"), 13.0).color(c.muted_foreground))
        .child(text(name.to_owned()).font(sans(12.0, 500.0, 16.0)).color(c.foreground).single_line())
        .child(text(dir.to_owned()).font(sans(MICRO, 400.0, 16.0)).color(c.muted_foreground).single_line().truncate().min_w(0.0).grow(1.0))
        .child(text(side).font(sans(MICRO, 400.0, 16.0)).color(c.muted_foreground))
}

/// The diff of one file side under view key `id`: the view, its read failure, or a note.
pub fn diff_body(s: &State, t: &'static Tokens, id: &str, cwd: &str, path: &str, staged: bool) -> El {
    let c = &t.colors;
    match (s.git.diff_views.get(id), s.git.cache.diff_error(cwd, path, staged)) {
        (Some(diff), _) if diff.text.trim().is_empty() => note(t, "No changes to show"),
        (Some(_), _) => {
            let (get, get_mut) = (id.to_owned(), id.to_owned());
            let (ann_id, ann_cwd, ann_path) = (id.to_owned(), cwd.to_owned(), path.to_owned());
            let mode_id = id.to_owned();
            let split = view_of(s, id).mode() == DiffMode::Split;
            let toggle = Button::new(if split { "Inline" } else { "Side-by-side" })
                .variant(ButtonVariant::Outline)
                .size(ButtonSize::Sm)
                .build(t)
                .key(format!("diff-mode-{id}"))
                .on_press(move |s: &mut State| {
                    if let Some(diff) = s.git.diff_views.get_mut(&mode_id) {
                        diff.view.set_mode(if split { DiffMode::Unified } else { DiffMode::Split });
                        log::info!("[git] diff layout changed");
                    }
                });
            let view = DiffView::new(
                move |s: &State| view_of(s, &get),
                move |s: &mut State| &mut s.git.diff_views.entry(get_mut.clone()).or_insert_with(WorkingDiffView::empty).view,
            )
            .annotation(move |s, annotation| hunk_annotation(s, t, &ann_id, &ann_cwd, &ann_path, staged, annotation))
            .key(format!("diff-view-{id}"))
            .build(s, theme::kit(s.theme, s.dark))
            .grow(1.0)
            .min_h(0.0);
            col().grow(1.0).min_h(0.0).child(toggle).child(view)
        }
        (None, Some(error)) => {
            let (cwd, path, staged) = (cwd.to_owned(), path.to_owned(), staged);
            col()
                .grow(1.0)
                .w_full()
                .center()
                .gap(12.0)
                .child(text(format!("Couldn't load the diff: {error}")).font(sans(12.0, 400.0, 16.0)).color(c.destructive).wrap())
                .child(
                    Button::new("Retry")
                        .variant(ButtonVariant::Outline)
                        .size(ButtonSize::Sm)
                        .build(t)
                        .key(format!("diff-retry-{id}"))
                        .on_press(move |s: &mut State| s.read_diff(cwd.clone(), path.clone(), staged)),
                )
        }
        (None, None) => note(t, "Loading diff..."),
    }
}

/// The control `rune-kit` draws under the first line of a hunk. React puts the same control
/// on the hunk header; the diff widget's annotation row is the extension point it exposes.
fn hunk_annotation(s: &State, t: &'static Tokens, view_id: &str, cwd: &str, path: &str, staged: bool, annotation: &rune_kit::diff::Annotation) -> El {
    let Some(index) = annotation.id.strip_prefix("hunk-action-").and_then(|i| i.parse::<usize>().ok()) else {
        return col();
    };
    let Some(action) = s.git.diff_views.get(view_id).and_then(|diff| diff.hunks.get(index)) else {
        return col();
    };
    let selected = s.git.diff_views.get(view_id).and_then(|diff| hunk::selected_patch(&diff.view, action.file, action.hunk, path, staged));
    let invalid_selection = s.git.diff_views.get(view_id).is_some_and(|diff| diff.view.selection().is_some()) && selected.is_none();
    let verb = match (staged, selected.is_some()) {
        (true, true) => "Unstage selected lines",
        (false, true) => "Stage selected lines",
        (true, false) => "Unstage",
        (false, false) => "Stage",
    };
    let (cwd, path, patch) = (cwd.to_owned(), path.to_owned(), selected.unwrap_or_else(|| action.patch.clone()));
    let button = hunk::button(t, verb, s.git.busy() || invalid_selection).key(format!("git-hunk-{view_id}-{index}")).on_press(move |s: &mut State| {
        if staged {
            s.git_unstage_hunk(cwd.clone(), path.clone(), patch.clone());
        } else {
            s.git_stage_hunk(cwd.clone(), path.clone(), patch.clone());
        }
    });
    row().w_full().h(24.0).items_center().pl(64.0).child(button)
}

fn note(t: &Tokens, line: &str) -> El {
    col().grow(1.0).w_full().center().child(text(line.to_owned()).font(sans(12.0, 400.0, 16.0)).color(t.colors.muted_foreground))
}
