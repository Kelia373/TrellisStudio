//! Per-hunk stage and unstage actions (`GitDiffView`'s `HunkActionBar`): the patch of
//! exactly one displayed hunk, the line its control hangs under in `rune-kit`'s diff view,
//! and the small bordered button React draws on the hunk header.

use rune::{Cursor, El, row, text};
use rune_kit::diff::{FileDiff, LineRef, Side};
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
/// files have no hunks, so they get no action. The patch text comes from the raw diff, never
/// rebuilt from display lines, so a click acts on exactly the hunk captured with it.
pub fn actions(diff: &str, files: &[FileDiff], path: &str) -> Vec<HunkAction> {
    let raw = raw_patches(diff, path);
    let mut out = Vec::new();
    let mut raw_index = 0;
    for (file, diff) in files.iter().enumerate() {
        let file_matches = diff.new_path.as_deref().or(diff.old_path.as_deref()) == Some(path);
        for (hunk, lines) in diff.hunks.iter().enumerate() {
            let patch = file_matches.then(|| raw.get(raw_index).cloned()).flatten();
            if file_matches {
                raw_index += 1;
            }
            let Some(first) = lines.lines.first() else {
                continue;
            };
            let at = first
                .new
                .map(|line| LineRef::new(Side::New, line))
                .or_else(|| first.old.map(|line| LineRef::new(Side::Old, line)));
            let (Some(at), Some(patch)) = (at, patch) else {
                continue;
            };
            out.push(HunkAction { file, hunk, at, patch });
        }
    }
    out
}

struct RawHunk {
    header: String,
    body: Vec<String>,
    old_left: u32,
    new_left: u32,
}

impl RawHunk {
    fn patch(&self, path: &str) -> String {
        format!("--- a/{path}\n+++ b/{path}\n{}\n{}\n", self.header, self.body.join("\n"))
    }
}

/// The patch of every hunk in `diff`, with React's structural rule: the `@@` counts are the
/// body budget, so a removed `-- comment` line (written `--- comment`) is body, not a header.
fn raw_patches(diff: &str, path: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current: Option<RawHunk> = None;
    let mut pending_path = path.to_owned();
    for line in diff.split('\n') {
        if current.as_ref().is_some_and(|h| h.old_left > 0 || h.new_left > 0 || line.starts_with('\\')) {
            let h = current.as_mut().expect("a hunk while its body is open");
            if line.starts_with(' ') {
                h.body.push(line.to_owned());
                h.old_left = h.old_left.saturating_sub(1);
                h.new_left = h.new_left.saturating_sub(1);
                continue;
            }
            if line.starts_with('-') {
                h.body.push(line.to_owned());
                h.old_left = h.old_left.saturating_sub(1);
                continue;
            }
            if line.starts_with('+') {
                h.body.push(line.to_owned());
                h.new_left = h.new_left.saturating_sub(1);
                continue;
            }
            if line.starts_with('\\') {
                h.body.push(line.to_owned());
                continue;
            }
            if let Some(h) = current.take() {
                out.push(h.patch(path));
            }
            continue;
        }
        if line.starts_with("@@") {
            if let Some(h) = current.take() {
                out.push(h.patch(path));
            }
            current = (pending_path == path).then(|| budget(line)).flatten().map(|(old_left, new_left)| RawHunk {
                header: line.to_owned(),
                body: Vec::new(),
                old_left,
                new_left,
            });
            continue;
        }
        if line.starts_with("diff ") {
            if let Some(h) = current.take() {
                out.push(h.patch(path));
            }
            pending_path = path.to_owned();
            continue;
        }
        if let Some(rest) = line.strip_prefix("+++ ") {
            if let Some(h) = current.take() {
                out.push(h.patch(path));
            }
            pending_path = header_path(rest);
            continue;
        }
        if line.starts_with("--- ") && let Some(h) = current.take() {
            out.push(h.patch(path));
        }
    }
    if let Some(h) = current.take() {
        out.push(h.patch(path));
    }
    out
}

/// The path a `---`/`+++` header names. Git terminates a bare path containing spaces with
/// a tab, and C-quotes non-ASCII bytes inside double quotes.
fn header_path(rest: &str) -> String {
    let rest = rest.strip_suffix('\r').unwrap_or(rest);
    let rest = rest.strip_suffix('\t').unwrap_or(rest);
    strip_prefix(&unquote(rest))
}

/// A path as git writes it: bare, or in double quotes with C escapes (octal bytes for
/// non-ASCII).
fn unquote(p: &str) -> String {
    let Some(inner) = p.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else { return p.to_owned() };
    let mut bytes = Vec::new();
    let mut it = inner.bytes().peekable();
    while let Some(c) = it.next() {
        if c != b'\\' {
            bytes.push(c);
            continue;
        }
        match it.next() {
            Some(b'n') => bytes.push(b'\n'),
            Some(b't') => bytes.push(b'\t'),
            Some(b'r') => bytes.push(b'\r'),
            Some(d @ b'0'..=b'7') => {
                let mut v = u32::from(d - b'0');
                for _ in 0..2 {
                    match it.peek() {
                        Some(&e @ b'0'..=b'7') => {
                            v = v * 8 + u32::from(e - b'0');
                            it.next();
                        }
                        _ => break,
                    }
                }
                bytes.push(v as u8);
            }
            Some(other) => bytes.push(other),
            None => bytes.push(b'\\'),
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn strip_prefix(p: &str) -> String {
    match p.get(..2) {
        Some("a/" | "b/") => p[2..].to_owned(),
        _ => p.to_owned(),
    }
}

/// `@@ -oldStart,oldCount +newStart,newCount @@`; an omitted count means one.
fn budget(header: &str) -> Option<(u32, u32)> {
    let rest = header.strip_prefix("@@ -")?;
    let (ranges, _) = rest.split_once(" @@")?;
    let (old, new) = ranges.split_once(" +")?;
    let range = |r: &str| match r.split_once(',') {
        Some((_, count)) => count.parse().ok(),
        None => r.parse::<u32>().ok().map(|_| 1),
    };
    Some((range(old)?, range(new)?))
}

/// React's hunk button: small, bordered, uppercase, with the exact accessible label it uses.
pub fn button(t: &Tokens, verb: &str, disabled: bool) -> El {
    let c = &t.colors;
    let label = if verb.contains("selected lines") { verb.to_owned() } else { format!("{verb} hunk") };
    let shown = label.to_uppercase();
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

/// Build a partial patch for a gutter selection in one hunk. Unselected removals
/// become context; unselected additions stay outside the index.
pub fn selected_patch(view: &rune_kit::diff::DiffState, file: usize, hunk: usize, path: &str, staged: bool) -> Option<String> {
    use rune_kit::diff::LineKind;
    let selection = view.selection()?;
    if selection.file != file {
        return None;
    }
    let hunks = &view.files().get(file)?.hunks;
    let positions: Vec<_> = hunks.iter().flat_map(|h| &h.lines).collect();
    let locate = |at: LineRef| positions.iter().position(|line| line.number(at.side) == Some(at.line));
    let (a, b) = (locate(selection.start)?, locate(selection.end)?);
    let offset: usize = hunks.iter().take(hunk).map(|h| h.lines.len()).sum();
    let h = hunks.get(hunk)?;
    let (mut old, mut new, mut changes) = (0, 0, 0);
    let mut body = String::new();
    let mut context_without_newline = false;
    for (i, line) in h.lines.iter().enumerate() {
        let selected = (a.min(b)..=a.max(b)).contains(&(offset + i));
        let prefix = match line.kind {
            LineKind::Context => ' ',
            LineKind::Removed if selected => {
                changes += 1;
                '-'
            }
            LineKind::Removed if staged => continue,
            LineKind::Removed => ' ',
            LineKind::Added if selected => {
                changes += 1;
                '+'
            }
            LineKind::Added if staged => ' ',
            LineKind::Added => continue,
        };
        if context_without_newline { return None; }
        context_without_newline = prefix == ' ' && line.no_newline;
        if prefix != '+' {
            old += 1;
        }
        if prefix != '-' {
            new += 1;
        }
        body.push(prefix);
        body.push_str(&line.text);
        body.push('\n');
        if line.no_newline {
            body.push_str("\\ No newline at end of file\n");
        }
    }
    (changes > 0).then(|| format!("--- a/{path}\n+++ b/{path}\n@@ -{},{old} +{},{new} @@\n{body}", h.old_start, h.new_start))
}
