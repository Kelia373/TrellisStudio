//! Per-hunk stage and unstage actions (`GitDiffView`'s `HunkActionBar`): the patch of
//! exactly one displayed hunk, the line its control hangs under in `rune-kit`'s diff view,
//! and the small bordered button React draws on the hunk header.

use rune::{Cursor, El, row, text};
use rune_kit::diff::{FileDiff, Hunk, LineKind, LineRef, Side};
use theme::Tokens;

use crate::type_::sans;

/// One hunk action in a file diff: where its annotation attaches and the patch pressing it sends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HunkAction {
    pub file: usize,
    pub hunk: usize,
    pub at: LineRef,
    pub patch: String,
}

/// `buildHunkPatches`: one self-contained patch per hunk of `file`, in diff order. Binary
/// files have no hunks, so they get no action. The patch text is built from the parsed lines
/// the view shows, never re-read later, so a click acts on exactly the hunk captured with it.
pub fn actions(files: &[FileDiff], path: &str) -> Vec<HunkAction> {
    let mut out = Vec::new();
    for (file, diff) in files.iter().enumerate() {
        for (hunk, lines) in diff.hunks.iter().enumerate() {
            let Some(first) = lines.lines.first() else {
                continue;
            };
            let at = first
                .new
                .map(|line| LineRef::new(Side::New, line))
                .or_else(|| first.old.map(|line| LineRef::new(Side::Old, line)));
            let Some(at) = at else {
                continue;
            };
            out.push(HunkAction {
                file,
                hunk,
                at,
                patch: patch(path, lines),
            });
        }
    }
    out
}

/// The single-hunk fragment `git apply --cached --recount` takes. `rune-kit` normalises the
/// `@@` counts when it parses; `--recount` accepts either spelling, and the body carries the
/// lines exactly as shown. A deleted line whose text starts with `--` is still only a body line.
fn patch(path: &str, hunk: &Hunk) -> String {
    let mut out = format!("--- a/{path}\n+++ b/{path}\n{}\n", hunk.header());
    for line in &hunk.lines {
        out.push(match line.kind {
            LineKind::Context => ' ',
            LineKind::Removed => '-',
            LineKind::Added => '+',
        });
        out.push_str(&line.text);
        out.push('\n');
        if line.no_newline {
            out.push_str("\\ No newline at end of file\n");
        }
    }
    out
}

/// React's hunk button: small, bordered, uppercase, with the exact accessible label it uses.
pub fn button(t: &Tokens, verb: &str, disabled: bool) -> El {
    let c = &t.colors;
    let label = format!("{verb} hunk");
    let shown = format!("{} hunk", verb.to_uppercase());
    let font = sans(10.0, 500.0, 12.0).tracking(0.4);
    let mut b = row()
        .role("button")
        .label(label.clone())
        .help(label)
        .h(20.0)
        .px(6.0)
        .center()
        .radius(6.0)
        .border(1.0, c.border)
        .fill(c.background)
        .focusable(!disabled)
        .disabled(disabled)
        .focus_ring(1.0, 1.0, c.focus_ring);
    if disabled {
        return b
            .opacity(0.4)
            .child(text(shown).font(font).color(c.muted_foreground));
    }
    b = b
        .hover(c.foreground.alpha(0.06))
        .hover_group()
        .cursor(Cursor::Pointer);
    b.child(
        text(shown)
            .font(font)
            .color(c.muted_foreground)
            .group_color(c.foreground),
    )
}

#[cfg(test)]
mod tests;
