//! Which `browser_tab_console` entries a pane shows after a preview reload: the host
//! log's `seq` survives navigation, so entries of the document a reload replaced are
//! told apart by their document `epoch`.

use serde_json::Value;

use super::state::{BrowserConsoleEntry, PaneRuntime};

/// The most entries a pane keeps.
const MAX_ENTRIES: usize = 500;

/// How a pane filters console entries after its latest preview reload.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ReloadGate {
    /// No reload pending: every entry shows.
    #[default]
    Open,
    /// The reload replaced document `epoch`: entries of it, an earlier one or
    /// without an epoch stay out.
    AfterEpoch(u64),
    /// The reload started with no document epoch known, so nothing tells the
    /// replaced document apart yet: every entry stays out until the navigate
    /// reply of console `generation` commits. `seen` is the oldest epoch a
    /// dropped entry carried, the replaced document's.
    UntilCommit { generation: u64, seen: Option<u64> },
    /// The navigate committed while no entry had shown the replaced document's
    /// epoch: the next reply's newest epoch (or a newer tab view's) is the new
    /// document, and only entries of it or later show.
    NewestAfterCommit,
}

impl ReloadGate {
    /// The gate for a reload that starts while `known` is the newest document epoch.
    pub(crate) fn for_reload(known: Option<u64>, generation: u64) -> Self {
        match known {
            Some(epoch) => Self::AfterEpoch(epoch),
            None => Self::UntilCommit { generation, seen: None },
        }
    }
}

impl PaneRuntime {
    /// The navigate reply of console `generation` arrived: `ok` means the new
    /// document committed. A failed navigate leaves the current document, so the
    /// gate opens rather than hiding that document's console forever.
    pub(super) fn reload_committed(&mut self, generation: u64, ok: bool) {
        let ReloadGate::UntilCommit { generation: waiting, seen } = self.console_reload else { return };
        if waiting != generation {
            return;
        }
        self.console_reload = match (ok, seen) {
            (false, _) => {
                log::info!("[browser] preview reload failed; console entries show again");
                ReloadGate::Open
            }
            (true, Some(epoch)) => ReloadGate::AfterEpoch(epoch),
            (true, None) => ReloadGate::NewestAfterCommit,
        };
    }

    /// Applies a `browser_tab_console` reply `v` of the pane's current generation.
    pub(super) fn apply_console_reply(&mut self, v: &Value) {
        let entries = v.get("entries").and_then(Value::as_array).cloned().unwrap_or_default();
        let before = self.console_cursor;
        if let Some(cursor) = v.get("cursor").and_then(Value::as_u64) {
            self.console_cursor = self.console_cursor.max(cursor);
        }
        if self.console_reload == ReloadGate::NewestAfterCommit {
            let reply_newest = entries.iter().filter_map(|e| e.get("epoch").and_then(Value::as_u64)).max();
            if let Some(newest) = reply_newest.into_iter().chain(self.console_epoch).max() {
                self.console_epoch = Some(newest);
                self.console_reload = match newest.checked_sub(1) {
                    Some(replaced) => ReloadGate::AfterEpoch(replaced),
                    None => ReloadGate::Open,
                };
            }
        }
        for entry in entries {
            let seq = entry.get("seq").and_then(Value::as_u64).unwrap_or(0);
            let epoch = entry.get("epoch").and_then(Value::as_u64);
            let newest_before = self.console_epoch;
            if let Some(epoch) = epoch {
                self.console_epoch = Some(self.console_epoch.map_or(epoch, |seen| seen.max(epoch)));
            }
            let older_than_known = epoch.is_some_and(|epoch| newest_before.is_some_and(|newest| epoch < newest));
            if seq <= before || older_than_known || self.reload_hides(epoch) {
                continue;
            }
            self.console.push(BrowserConsoleEntry {
                seq,
                epoch,
                level: entry.get("level").and_then(Value::as_str).unwrap_or("log").to_owned(),
                text: entry.get("text").and_then(Value::as_str).unwrap_or_default().to_owned(),
                source: entry.get("source").and_then(Value::as_str).map(str::to_owned),
            });
            self.console_cursor = self.console_cursor.max(seq);
        }
        if self.console.len() > MAX_ENTRIES {
            let extra = self.console.len() - MAX_ENTRIES;
            self.console.drain(..extra);
        }
    }

    /// Whether the reload gate keeps an entry of document `epoch` out.
    fn reload_hides(&mut self, epoch: Option<u64>) -> bool {
        if let ReloadGate::UntilCommit { generation, seen } = self.console_reload {
            match (seen, epoch) {
                // A document newer than the one the reload replaced is the new one,
                // even before the navigate reply: stop waiting for the commit.
                (Some(replaced), Some(epoch)) if epoch > replaced => {
                    log::info!("[browser] preview console saw the new document before the navigate reply");
                    self.console_reload = ReloadGate::AfterEpoch(replaced);
                }
                _ => {
                    let seen = match (seen, epoch) {
                        (Some(seen), Some(epoch)) => Some(seen.min(epoch)),
                        (seen, epoch) => seen.or(epoch),
                    };
                    self.console_reload = ReloadGate::UntilCommit { generation, seen };
                    return true;
                }
            }
        }
        match (self.console_reload, epoch) {
            (ReloadGate::AfterEpoch(replaced), Some(epoch)) => epoch <= replaced,
            // The host always tags entries; without the tag this reply cannot prove
            // it is not the document the reload replaced.
            (ReloadGate::AfterEpoch(_), None) => true,
            _ => false,
        }
    }
}
