//! Which paths the file browser may reach because they are a bot's own folder.
//!
//! A bot's folder lives at `<app_data>/bots/<slug>/` and is not a registered
//! project, so the containment checks that ask "is this inside any registered
//! project root" would otherwise refuse it. This module answers one narrow
//! question and nothing else: is this request path inside one of those folders?
//!
//! The rules mirror the project boundary:
//! - a path with a `..` component is refused outright;
//! - both the request path and the bots root are canonicalized, so a symlink
//!   that leaves the bot folder resolves outside it and is refused;
//! - the first segment under the bots root must be a real directory — an
//!   existing slug — so the bots root itself and anything beside the folders
//!   (the shared profile, a stray file under `<app_data>`) are refused;
//! - a path that does not exist yet (a file being created) is resolved
//!   through its nearest existing ancestor and re-attached, the way
//!   `web::fs_api::resolve_request_path` does for `mkdir`/`write`.

use std::fs;
use std::path::{Component, Path, PathBuf};

/// Whether `path` is inside one of the bot folders under `bots_root`
/// (`<app_data>/bots`).
#[must_use]
pub fn is_within_a_bot_dir(path: &Path, bots_root: &Path) -> bool {
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return false;
    }
    // Rebuild the path from its (now `..`-free) components so the values that
    // reach the filesystem calls below carry no raw client string.
    let requested: PathBuf = path.components().collect();
    let Ok(root) = bots_root.canonicalize() else {
        return false;
    };
    if !root.is_dir() {
        return false;
    }
    let Some(resolved) = resolve_existing_prefix(&requested) else {
        return false;
    };
    let Ok(relative) = resolved.strip_prefix(&root) else {
        return false;
    };
    // A path inside the root needs a first segment: the bots root itself is
    // not a bot folder.
    let Some(Component::Normal(slug)) = relative.components().next() else {
        return false;
    };
    root.join(slug).is_dir()
}

/// `path` canonicalized, or — when its leaf does not exist yet (a file being
/// created) — the canonicalized nearest existing ancestor with the missing
/// tail re-attached. `None` when no ancestor resolves, or when the leaf is a
/// symlink that does not resolve (its target is dangling, and writing through
/// it would create a file outside the folder).
fn resolve_existing_prefix(path: &Path) -> Option<PathBuf> {
    if let Ok(canonical) = path.canonicalize() {
        return Some(canonical);
    }
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if metadata.file_type().is_symlink() {
            return None;
        }
    }
    let mut ancestor = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        let name = ancestor.file_name()?.to_os_string();
        let parent = ancestor.parent()?.to_path_buf();
        if parent.as_os_str().is_empty() {
            return None;
        }
        tail.push(name);
        if let Ok(canonical) = parent.canonicalize() {
            let mut resolved = canonical;
            for part in tail.iter().rev() {
                resolved.push(part);
            }
            return Some(resolved);
        }
        ancestor = parent;
    }
}
