//! The project's file tree (`stores/file-explorer-store.ts` with `use-explorer-entry-flows.ts`):
//! the folders listed so far, which are open, the selected rows (Ctrl/Cmd and Shift clicks add
//! to them), the copy or cut clipboard and its paste, the inline name field that creates or
//! renames an entry, and the delete confirm for one entry or the whole selection.
//!
//! [`step`] applies one event and returns the [`Effect`]s the app carries out: list a folder
//! (`GET /fs/ls`), create, rename or delete on disk, follow a rename or delete into the open
//! editor tabs, open a file, toast. A folder lists when it first opens; an operation lists its
//! folder again when it lands, as `refreshDirectory` does.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::Level;

pub mod git;
pub mod search;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod search_tests;

/// One `DirectoryEntry` of a listing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    /// Git ignores it: the row is dimmed.
    pub ignored: bool,
}

impl Entry {
    /// The entries of a `GET /fs/ls` answer, in the host's order (folders first, then A to Z).
    #[must_use]
    pub fn parse_listing(value: &Value) -> Option<Vec<Entry>> {
        let rows = value.as_array()?;
        Some(
            rows.iter()
                .filter_map(|row| {
                    Some(Entry {
                        name: row.get("name")?.as_str()?.to_owned(),
                        path: row.get("path")?.as_str()?.to_owned(),
                        dir: row.get("type")?.as_str()? == "directory",
                        ignored: row.get("ignored").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect(),
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Listing {
    Loading,
    Ready(Vec<Entry>),
    Failed(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    File,
    Folder,
}

/// The inline name field: a new entry at the top of `parent`'s rows, or an entry's own row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Inline {
    Create { parent: String, kind: Kind },
    Rename { entry: Entry },
}

impl Inline {
    #[must_use]
    pub fn parent(&self) -> &str {
        match self {
            Self::Create { parent, .. } => parent,
            Self::Rename { entry } => parent_of(&entry.path),
        }
    }
}

/// A change on disk the app sends, and the event that answers it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Op {
    Create { path: String, kind: Kind },
    Rename { from: String, to: String },
    /// Duplicate or paste a copy. A folder copies as a new empty folder, as React's `copyPath`
    /// does (the host's `/fs/copy` takes one file).
    Copy { from: String, to: String, dir: bool },
    Delete { entry: Entry },
}

/// Copied or cut paths waiting for a paste (`FileClipboard`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Clipboard {
    pub cut: bool,
    pub paths: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Explorer {
    /// The active project's folder.
    pub root: Option<String>,
    pub listings: BTreeMap<String, Listing>,
    pub open: BTreeSet<String>,
    /// The keyboard row and the last clicked one (`lastClickedPath`): a Shift click selects
    /// from here.
    pub selected: Option<String>,
    /// Every selected row (`selectedPaths`); holds `selected` after a plain click.
    pub selection: BTreeSet<String>,
    pub clipboard: Option<Clipboard>,
    /// A paste waiting for its folder's listing, to name around what is already there.
    pub paste_into: Option<String>,
    pub inline: Option<Inline>,
    /// The confirm is open while this holds entries.
    pub deleting: Vec<Entry>,
    /// Deletes are on their way; the confirm's button spins.
    pub busy: bool,
    /// Deletes not answered yet, and the ones that failed so far.
    pub deletes_left: usize,
    pub delete_failed: Vec<(Entry, String)>,
    /// The search field and its results.
    pub search: search::Search,
    /// The project's git status on the rows.
    pub decorations: git::Decorations,
}

/// One row the tree draws, in order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Row<'a> {
    Entry { entry: &'a Entry, depth: u32, open: bool, loading: bool, renaming: bool },
    /// The create field, at the top of its folder's rows.
    Create { kind: Kind, depth: u32 },
}

/// How a row draws its selection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Selection {
    None,
    Primary,
    Multi,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Nav {
    Up,
    Down,
    /// Close the folder, or go to its parent.
    Left,
    /// Open the folder, or go to its first child.
    Right,
    Home,
    End,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// The active project's folder changed (or there is none).
    Root(Option<String>),
    /// The phone explorer shows `dir`: list it if it has no listing, without opening it in the
    /// tree.
    Browse(String),
    /// Duplicate an entry as `<stem> copy<ext>` beside it (the phone's `handleDuplicate`).
    Duplicate(String),
    /// Duplicate every selected entry as `<stem> (copy)<ext>` (`duplicateSelected`).
    DuplicateSelection,
    Listed { dir: String, result: Result<Vec<Entry>, String> },
    /// A press on a row: a folder opens or closes, a file opens in an editor tab.
    Press(String),
    /// Select only this row.
    Select(String),
    /// A right click: a row outside the selection becomes the only selected one; one inside
    /// keeps the selection.
    MenuOn(String),
    /// Ctrl/Cmd click.
    ToggleSelect(String),
    /// Shift click: every visible row from the last clicked one to this.
    SelectRange(String),
    SelectAll,
    /// Escape.
    ClearSelection,
    /// Ctrl/Cmd+C and the menu's Copy: the selection goes on the clipboard.
    Copy,
    Cut,
    /// Paste into this folder, or (`None`, Ctrl/Cmd+V) the selected folder, the selected
    /// file's folder, else the root.
    Paste(Option<String>),
    Nav(Nav),
    /// Return on the selected row.
    Activate,
    CollapseAll,
    Refresh,
    /// The header's New File and New Folder (`parent: None`, the target follows the selection),
    /// or a folder menu's.
    StartCreate { parent: Option<String>, kind: Kind },
    StartRename(String),
    /// The rename key: the one selected row.
    RenameSelection,
    /// Return in the name field, with its text.
    Submit(String),
    CancelInline,
    /// Delete this one entry (the phone's sheet).
    RequestDelete(String),
    /// The menu's Delete on a row (the whole selection when the row is in it), or the delete
    /// key (`None`: the whole selection).
    RequestDeleteSelection(Option<String>),
    ConfirmDelete,
    CancelDelete,
    Done { op: Op, result: Result<(), String> },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    List(String),
    Run(Op),
    /// A file opens in an editor tab.
    Open(String),
    /// Open editor tabs under `from` follow it to `to`.
    Renamed { from: String, to: String },
    /// Open editor tabs at or under `path` close.
    Deleted { path: String },
    /// The tree scrolls this row into view.
    Reveal(String),
    Toast(String),
    Log { level: Level, message: String },
}

/// The folder holding `path`.
#[must_use]
pub fn parent_of(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    match trimmed.rfind(['/', '\\']) {
        Some(0) => "/",
        Some(i) => &trimmed[..i],
        None => "",
    }
}

/// `joinTreePath`.
#[must_use]
pub fn join(dir: &str, name: &str) -> String {
    format!("{}/{name}", dir.trim_end_matches(['/', '\\']))
}

/// The last part of `path`.
#[must_use]
pub fn base_name(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
}

/// `path` is `dir` or inside it.
#[must_use]
pub fn is_within(path: &str, dir: &str) -> bool {
    path == dir || path.strip_prefix(dir).is_some_and(|rest| rest.starts_with(['/', '\\']))
}

/// A name for a copy of `name` that `taken` does not hold: `name` itself when it is free, else
/// `<stem> (copy)<ext>` as `duplicateSelected` names it, then `<stem> (copy 2)<ext>` and on. The
/// host's copy and rename replace a file already there, so a paste never lands on one.
#[must_use]
pub fn free_name(name: &str, taken: &BTreeSet<String>, copy_first: bool) -> String {
    if !copy_first && !taken.contains(name) {
        return name.to_owned();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => name.split_at(dot),
        _ => (name, ""),
    };
    let mut n = 1;
    loop {
        let candidate = if n == 1 { format!("{stem} (copy){ext}") } else { format!("{stem} (copy {n}){ext}") };
        if !taken.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

fn log(level: Level, message: String) -> Effect {
    Effect::Log { level, message }
}

impl Explorer {
    /// The rows on screen, depth first through the open folders.
    #[must_use]
    pub fn rows(&self) -> Vec<Row<'_>> {
        let mut out = Vec::new();
        if let Some(root) = &self.root {
            self.push_rows(root, 0, &mut out);
        }
        out
    }

    fn push_rows<'a>(&'a self, dir: &str, depth: u32, out: &mut Vec<Row<'a>>) {
        if let Some(Inline::Create { parent, kind }) = &self.inline
            && parent == dir
        {
            out.push(Row::Create { kind: *kind, depth });
        }
        let Some(Listing::Ready(entries)) = self.listings.get(dir) else { return };
        for entry in entries {
            let open = entry.dir && self.open.contains(&entry.path);
            let renaming = matches!(&self.inline, Some(Inline::Rename { entry: e }) if e.path == entry.path);
            let loading = open && matches!(self.listings.get(&entry.path), Some(Listing::Loading));
            out.push(Row::Entry { entry, depth, open, loading, renaming });
            if open {
                self.push_rows(&entry.path, depth + 1, out);
            }
        }
    }

    /// The listed entry at `path`.
    #[must_use]
    pub fn entry(&self, path: &str) -> Option<&Entry> {
        match self.listings.get(parent_of(path)) {
            Some(Listing::Ready(entries)) => entries.iter().find(|e| e.path == path),
            _ => None,
        }
    }

    fn visible_paths(&self) -> Vec<String> {
        self.rows()
            .into_iter()
            .filter_map(|r| match r {
                Row::Entry { entry, .. } => Some(entry.path.clone()),
                Row::Create { .. } => None,
            })
            .collect()
    }

    /// Opens `dir`, listing it when it has no listing yet (or the last one failed).
    fn expand(&mut self, dir: &str, fx: &mut Vec<Effect>) {
        self.open.insert(dir.to_owned());
        if !matches!(self.listings.get(dir), Some(Listing::Ready(_) | Listing::Loading)) {
            self.listings.insert(dir.to_owned(), Listing::Loading);
            fx.push(Effect::List(dir.to_owned()));
        }
    }

    /// Selects only `path`, as a plain click does.
    fn select_only(&mut self, path: &str) {
        self.selected = Some(path.to_owned());
        self.selection = BTreeSet::from([path.to_owned()]);
    }

    /// The one selected path, when exactly one row is selected.
    #[must_use]
    pub fn single(&self) -> Option<&str> {
        match self.selection.len() {
            1 => self.selection.first().map(String::as_str),
            _ => None,
        }
    }

    /// The row draws as selected: the keycap for the only or last clicked one, a quiet wash
    /// for the rest of a multi-selection (`TreeRowSelection`).
    #[must_use]
    pub fn selection_of(&self, path: &str) -> Selection {
        if !self.selection.contains(path) {
            Selection::None
        } else if self.selection.len() <= 1 || self.selected.as_deref() == Some(path) {
            Selection::Primary
        } else {
            Selection::Multi
        }
    }

    /// `getCreateTargetDir`: the selected folder, the selected file's folder, else the root.
    fn create_target(&self) -> Option<String> {
        let selected = self.single().and_then(|p| self.entry(p));
        match selected {
            Some(e) if e.dir => Some(e.path.clone()),
            Some(e) => Some(parent_of(&e.path).to_owned()),
            None => self.root.clone(),
        }
    }

    fn nav(&mut self, nav: Nav, fx: &mut Vec<Effect>) {
        let paths = self.visible_paths();
        let Some(last) = paths.len().checked_sub(1) else { return };
        let at = self.selected.as_ref().and_then(|s| paths.iter().position(|p| p == s));
        let entry = self.selected.as_deref().and_then(|p| self.entry(p)).cloned();
        let next = match (nav, at) {
            (Nav::Home, _) | (Nav::Down | Nav::Up, None) => Some(0),
            (Nav::End, _) => Some(last),
            (Nav::Down, Some(i)) => Some((i + 1).min(last)),
            (Nav::Up, Some(i)) => Some(i.saturating_sub(1)),
            (Nav::Left | Nav::Right, None) => None,
            (Nav::Left, Some(i)) => match entry {
                Some(e) if e.dir && self.open.contains(&e.path) => {
                    self.open.remove(&e.path);
                    Some(i)
                }
                _ => {
                    let parent = self.selected.as_deref().map(parent_of).unwrap_or_default();
                    paths.iter().position(|p| p == parent).or(Some(i))
                }
            },
            (Nav::Right, Some(i)) => match entry {
                Some(e) if e.dir && !self.open.contains(&e.path) => {
                    self.expand(&e.path, fx);
                    Some(i)
                }
                Some(e) if e.dir => paths.get(i + 1).filter(|p| parent_of(p) == e.path).map(|_| i + 1).or(Some(i)),
                _ => Some(i),
            },
        };
        if let Some(path) = next.and_then(|i| paths.get(i)) {
            self.select_only(path);
            fx.push(Effect::Reveal(path.clone()));
        }
    }

    fn press(&mut self, path: &str, fx: &mut Vec<Effect>) {
        self.select_only(path);
        let Some(entry) = self.entry(path).cloned() else { return };
        if !entry.dir {
            fx.push(Effect::Open(entry.path));
        } else if self.open.contains(&entry.path) {
            self.open.remove(&entry.path);
        } else {
            self.expand(&entry.path, fx);
        }
    }

    fn submit(&mut self, typed: &str, fx: &mut Vec<Effect>) {
        let Some(inline) = self.inline.clone() else { return };
        let name = typed.trim();
        if name.is_empty() {
            self.inline = None;
            return;
        }
        if name == "." || name == ".." || name.contains(['/', '\\']) {
            fx.push(Effect::Toast("Invalid name: file and folder names cannot contain path separators".into()));
            return;
        }
        let path = join(inline.parent(), name);
        match inline {
            Inline::Create { kind, .. } => fx.push(Effect::Run(Op::Create { path, kind })),
            Inline::Rename { entry } if entry.name == name => self.inline = None,
            Inline::Rename { entry } => fx.push(Effect::Run(Op::Rename { from: entry.path, to: path })),
        }
    }

    fn done(&mut self, op: Op, result: Result<(), String>, fx: &mut Vec<Effect>) {
        if let Op::Delete { entry } = op {
            self.delete_done(entry, result, fx);
            return;
        }
        if let Err(message) = result {
            let toast = match &op {
                Op::Copy { .. } => format!("Failed to copy: {message}"),
                _ => message.clone(),
            };
            fx.push(Effect::Toast(toast));
            fx.push(log(Level::Warn, format!("explorer {op:?} failed: {message}")));
            return;
        }
        match op {
            Op::Create { path, .. } => {
                self.inline = None;
                self.select_only(&path);
                self.relist(parent_of(&path), fx);
                fx.push(Effect::Reveal(path));
            }
            Op::Rename { from, to } => {
                if matches!(&self.inline, Some(Inline::Rename { entry }) if entry.path == from) {
                    self.inline = None;
                }
                if self.selected.as_deref() == Some(&from) {
                    self.selected = Some(to.clone());
                }
                if self.selection.remove(&from) {
                    self.selection.insert(to.clone());
                }
                self.forget(&from);
                self.relist(parent_of(&to), fx);
                if parent_of(&from) != parent_of(&to) {
                    self.relist(parent_of(&from), fx);
                }
                fx.push(Effect::Renamed { from, to });
            }
            Op::Copy { to, .. } => self.relist(parent_of(&to), fx),
            Op::Delete { .. } => {}
        }
    }

    /// One delete of the confirm's batch answered; the last one settles the confirm: it closes
    /// when all went, or stays open on the ones that failed (`confirmDelete`).
    fn delete_done(&mut self, entry: Entry, result: Result<(), String>, fx: &mut Vec<Effect>) {
        match result {
            Ok(()) => {
                self.selection.remove(&entry.path);
                self.forget(&entry.path);
                self.relist(parent_of(&entry.path), fx);
                fx.push(Effect::Deleted { path: entry.path });
            }
            Err(message) => {
                fx.push(log(Level::Warn, format!("explorer delete failed {}: {message}", entry.path)));
                self.delete_failed.push((entry, message));
            }
        }
        self.deletes_left = self.deletes_left.saturating_sub(1);
        if self.deletes_left > 0 {
            return;
        }
        self.busy = false;
        let total = self.deleting.len();
        let failed = std::mem::take(&mut self.delete_failed);
        if failed.len() < total {
            self.selection.clear();
            self.selected = None;
        }
        let Some((first, error)) = failed.first() else {
            self.deleting.clear();
            return;
        };
        let toast = if failed.len() == 1 {
            format!("Failed to delete {}: {error}", first.path)
        } else {
            format!("Failed to delete {} of {total} items. First error: {}: {error}", failed.len(), first.path)
        };
        fx.push(Effect::Toast(toast));
        self.deleting = failed.into_iter().map(|(e, _)| e).collect();
    }

    /// `resolveDeleteTargets`: `clicked` alone when it is outside the selection, else the
    /// selected entries, leaving out any inside another selected folder.
    fn delete_targets(&self, clicked: Option<&str>) -> Vec<Entry> {
        let mut entries: Vec<Entry> = match clicked {
            Some(path) if !self.selection.contains(path) => self.entry(path).cloned().into_iter().collect(),
            _ => self.selection.iter().filter_map(|p| self.entry(p).cloned()).collect(),
        };
        if entries.is_empty()
            && let Some(entry) = clicked.and_then(|p| self.entry(p))
        {
            entries.push(entry.clone());
        }
        let paths: BTreeSet<String> = entries.iter().map(|e| e.path.clone()).collect();
        entries.retain(|e| !paths.iter().any(|p| p != &e.path && is_within(&e.path, p)));
        entries
    }

    /// Every visible row from the last clicked one to `path` joins the selection.
    fn select_range(&mut self, path: &str, fx: &mut Vec<Effect>) {
        let Some(anchor) = self.selected.clone() else {
            self.press(path, fx);
            return;
        };
        let paths = self.visible_paths();
        let (Some(from), Some(to)) = (paths.iter().position(|p| *p == anchor), paths.iter().position(|p| p == path)) else {
            return;
        };
        let (start, end) = (from.min(to), from.max(to));
        self.selection.extend(paths[start..=end].iter().cloned());
        self.selected = Some(path.to_owned());
    }

    /// `pasteTargetDir`: the selected folder, the selected file's folder, else the root.
    fn paste_target(&self) -> Option<String> {
        if let Some(path) = self.single() {
            if self.entry(path).is_some_and(|e| e.dir) {
                return Some(path.to_owned());
            }
            let parent = parent_of(path);
            if !parent.is_empty() && parent != "/" {
                return Some(parent.to_owned());
            }
        }
        self.root.clone()
    }

    /// `copySelected` and `cutSelected`: the selection goes on the clipboard.
    fn hold(&mut self, cut: bool) {
        if !self.selection.is_empty() {
            self.clipboard = Some(Clipboard { cut, paths: self.selection.iter().cloned().collect() });
        }
    }

    /// Starts a paste into `dir`: at once when its listing is in, else once it lists.
    fn paste(&mut self, dir: String, fx: &mut Vec<Effect>) {
        if self.clipboard.as_ref().is_none_or(|c| c.paths.is_empty()) {
            return;
        }
        match self.listings.get(&dir) {
            Some(Listing::Ready(_)) => self.paste_now(&dir, fx),
            Some(Listing::Loading) => self.paste_into = Some(dir),
            _ => {
                self.listings.insert(dir.clone(), Listing::Loading);
                fx.push(Effect::List(dir.clone()));
                self.paste_into = Some(dir);
            }
        }
    }

    /// `paste`: each clipboard path copies (or, cut, moves) into `dir` under its own name, or
    /// a free `(copy)` name when the folder already holds one. A cut clipboard empties.
    fn paste_now(&mut self, dir: &str, fx: &mut Vec<Effect>) {
        let Some(clipboard) = self.clipboard.clone() else { return };
        let mut taken: BTreeSet<String> = match self.listings.get(dir) {
            Some(Listing::Ready(entries)) => entries.iter().map(|e| e.name.clone()).collect(),
            _ => BTreeSet::new(),
        };
        for from in &clipboard.paths {
            if clipboard.cut && parent_of(from) == dir {
                continue;
            }
            if clipboard.cut && is_within(dir, from) {
                fx.push(Effect::Toast(format!("Cannot move {} into itself", base_name(from))));
                continue;
            }
            let name = free_name(base_name(from), &taken, false);
            taken.insert(name.clone());
            let to = join(dir, &name);
            let op = if clipboard.cut {
                Op::Rename { from: from.clone(), to }
            } else {
                let dir = self.entry(from).is_some_and(|e| e.dir);
                Op::Copy { from: from.clone(), to, dir }
            };
            fx.push(Effect::Run(op));
        }
        if clipboard.cut {
            self.clipboard = None;
        }
    }

    /// `duplicateSelected`: each selected entry copies beside itself as `<stem> (copy)<ext>`.
    fn duplicate_selection(&mut self, fx: &mut Vec<Effect>) {
        let mut taken: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for path in self.selection.clone() {
            let Some(entry) = self.entry(&path).cloned() else { continue };
            let dir = parent_of(&path).to_owned();
            let names = taken.entry(dir.clone()).or_insert_with(|| match self.listings.get(&dir) {
                Some(Listing::Ready(entries)) => entries.iter().map(|e| e.name.clone()).collect(),
                _ => BTreeSet::new(),
            });
            let name = free_name(&entry.name, names, true);
            names.insert(name.clone());
            fx.push(Effect::Run(Op::Copy { from: path, to: join(&dir, &name), dir: entry.dir }));
        }
    }

    /// Drops what the tree knew at and under `path` (it moved or is gone).
    fn forget(&mut self, path: &str) {
        let under = |p: &String| p == path || p.strip_prefix(path).is_some_and(|rest| rest.starts_with(['/', '\\']));
        self.open.retain(|p| !under(p));
        self.listings.retain(|p, _| !under(p));
    }

    fn relist(&mut self, dir: &str, fx: &mut Vec<Effect>) {
        if !matches!(self.listings.get(dir), Some(Listing::Loading)) {
            fx.push(Effect::List(dir.to_owned()));
        }
    }
}

/// Applies `event`.
pub fn step(x: &mut Explorer, event: Event) -> Vec<Effect> {
    let mut fx = Vec::new();
    match event {
        Event::Root(root) => {
            if x.root == root {
                return fx;
            }
            *x = Explorer { root: root.clone(), ..Explorer::default() };
            if let Some(root) = root {
                x.listings.insert(root.clone(), Listing::Loading);
                fx.push(Effect::List(root));
            }
        }
        Event::Listed { dir, result } => {
            let known = x.root.as_deref() == Some(&dir) || x.listings.contains_key(&dir);
            if !known {
                return fx;
            }
            let pasting = x.paste_into.as_deref() == Some(&dir);
            if pasting {
                x.paste_into = None;
            }
            let listing = match result {
                Ok(entries) => Listing::Ready(entries),
                Err(message) => {
                    fx.push(log(Level::Warn, format!("explorer list failed {dir}: {message}")));
                    if pasting {
                        fx.push(Effect::Toast(format!("Failed to paste: {message}")));
                    }
                    Listing::Failed(message)
                }
            };
            let ready = matches!(listing, Listing::Ready(_));
            x.listings.insert(dir.clone(), listing);
            if pasting && ready {
                x.paste_now(&dir, &mut fx);
            }
        }
        Event::Browse(dir) => {
            if !matches!(x.listings.get(&dir), Some(Listing::Ready(_) | Listing::Loading)) {
                x.listings.insert(dir.clone(), Listing::Loading);
                fx.push(Effect::List(dir));
            }
        }
        Event::Duplicate(path) => {
            if let Some(entry) = x.entry(&path) {
                let (stem, ext) = match entry.name.rfind('.') {
                    Some(dot) if dot > 0 => entry.name.split_at(dot),
                    _ => (entry.name.as_str(), ""),
                };
                let to = join(parent_of(&path), &format!("{stem} copy{ext}"));
                let dir = entry.dir;
                fx.push(Effect::Run(Op::Copy { from: path, to, dir }));
            }
        }
        Event::DuplicateSelection => x.duplicate_selection(&mut fx),
        Event::Press(path) => x.press(&path, &mut fx),
        Event::Select(path) => x.select_only(&path),
        Event::MenuOn(path) => {
            if !x.selection.contains(&path) {
                x.select_only(&path);
            }
        }
        Event::ToggleSelect(path) => {
            if !x.selection.remove(&path) {
                x.selection.insert(path.clone());
            }
            x.selected = Some(path);
        }
        Event::SelectRange(path) => x.select_range(&path, &mut fx),
        Event::SelectAll => x.selection = x.visible_paths().into_iter().collect(),
        Event::ClearSelection => {
            x.selection.clear();
            x.selected = None;
        }
        Event::Copy => x.hold(false),
        Event::Cut => x.hold(true),
        Event::Paste(dir) => {
            if let Some(dir) = dir.or_else(|| x.paste_target()) {
                x.paste(dir, &mut fx);
            }
        }
        Event::Nav(nav) => x.nav(nav, &mut fx),
        Event::Activate => {
            if let Some(path) = x.selected.clone() {
                x.press(&path, &mut fx);
            }
        }
        Event::CollapseAll => x.open.clear(),
        Event::Refresh => {
            let dirs: Vec<String> = x.root.iter().chain(x.open.iter()).cloned().collect();
            for dir in dirs {
                x.relist(&dir, &mut fx);
            }
        }
        Event::StartCreate { parent, kind } => {
            if x.inline.is_some() {
                return fx;
            }
            let Some(parent) = parent.or_else(|| x.create_target()) else { return fx };
            if x.root.as_deref() != Some(&parent) {
                x.expand(&parent, &mut fx);
            }
            x.inline = Some(Inline::Create { parent, kind });
        }
        Event::StartRename(path) => {
            if let Some(entry) = x.entry(&path).cloned() {
                x.select_only(&path);
                x.inline = Some(Inline::Rename { entry });
            }
        }
        Event::RenameSelection => {
            if x.inline.is_none()
                && let Some(entry) = x.single().and_then(|p| x.entry(p)).cloned()
            {
                x.inline = Some(Inline::Rename { entry });
            }
        }
        Event::Submit(name) => x.submit(&name, &mut fx),
        Event::CancelInline => x.inline = None,
        Event::RequestDelete(path) => {
            if let Some(entry) = x.entry(&path).cloned() {
                x.select_only(&path);
                x.deleting = vec![entry];
            }
        }
        Event::RequestDeleteSelection(clicked) => {
            if !x.busy {
                let targets = x.delete_targets(clicked.as_deref());
                if !targets.is_empty() {
                    x.deleting = targets;
                }
            }
        }
        Event::ConfirmDelete => {
            if !x.busy && !x.deleting.is_empty() {
                x.busy = true;
                x.deletes_left = x.deleting.len();
                x.delete_failed.clear();
                for entry in x.deleting.clone() {
                    fx.push(Effect::Run(Op::Delete { entry }));
                }
            }
        }
        Event::CancelDelete => {
            if !x.busy {
                x.deleting.clear();
            }
        }
        Event::Done { op, result } => x.done(op, result, &mut fx),
    }
    fx
}

/// Deleting more than this many entries lists a count instead of their names.
const MAX_NAMED_DELETE_TARGETS: usize = 3;

/// The delete confirm's title (`deleteDialogTitle`).
#[must_use]
pub fn delete_title(targets: &[Entry]) -> String {
    match targets {
        [one] if one.dir => "Delete folder".into(),
        [_] | [] => "Delete file".into(),
        many => format!("Delete {} items", many.len()),
    }
}

/// The delete confirm's message (`deleteDialogMessage`).
#[must_use]
pub fn delete_message(targets: &[Entry]) -> String {
    if targets.is_empty() {
        return String::new();
    }
    let subject = if targets.len() <= MAX_NAMED_DELETE_TARGETS {
        targets.iter().map(|e| format!("\"{}\"", e.name)).collect::<Vec<_>>().join(", ")
    } else {
        format!("{} items", targets.len())
    };
    format!("Delete {subject}? This cannot be undone.")
}
