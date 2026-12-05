//! A conversation's sessions: the switch chain an in-chat agent switch builds
//! with `continuedFrom` edges in the session index (`lib/session-chain.ts`),
//! and the set deleting a chat removes (`conversationDeleteIds`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::State;
use super::types::Object;

fn id_of(entry: &Object) -> Option<&str> {
    entry.get("id").and_then(Value::as_str)
}

/// A truthy `continuedFrom`: a non-empty string.
fn source_of(entry: &Object) -> Option<&str> {
    entry
        .get("continuedFrom")
        .and_then(Value::as_str)
        .filter(|source| !source.is_empty())
}

/// `sessionChainIndex`: the entries by id, the winning continuer per source
/// and the members of any cycle.
struct ChainIndex<'a> {
    by_id: BTreeMap<&'a str, &'a Object>,
    continuer_of: BTreeMap<&'a str, &'a str>,
    cycle_members: BTreeSet<&'a str>,
}

impl<'a> ChainIndex<'a> {
    fn new(entries: &[&'a Object]) -> Self {
        let by_id: BTreeMap<&str, &Object> = entries
            .iter()
            .filter_map(|entry| id_of(entry).map(|id| (id, *entry)))
            .collect();
        let mut continuer_of: BTreeMap<&str, &Object> = BTreeMap::new();
        for entry in entries {
            let (Some(id), Some(source)) = (id_of(entry), source_of(entry)) else {
                continue;
            };
            if source == id || !by_id.contains_key(source) {
                continue;
            }
            // On a fork the continuer created last wins, the id breaking a tie.
            let wins = continuer_of.get(source).is_none_or(|existing| {
                let (mine, theirs) = (created_at(entry), created_at(existing));
                match (mine, theirs) {
                    (Some(a), Some(b)) if a > b => true,
                    (a, b) if a == b => id_of(existing).is_some_and(|other| id > other),
                    _ => false,
                }
            });
            if wins {
                continuer_of.insert(source, entry);
            }
        }
        let continuer_of: BTreeMap<&str, &str> = continuer_of
            .into_iter()
            .filter_map(|(source, entry)| id_of(entry).map(|id| (source, id)))
            .collect();
        // Only a node still on the current path can close a loop.
        let mut cycle_members = BTreeSet::new();
        let mut done: BTreeMap<&str, bool> = BTreeMap::new();
        for entry in entries {
            let Some(start) = id_of(entry) else { continue };
            if done.contains_key(start) {
                continue;
            }
            let mut path = Vec::new();
            let mut current = Some(start);
            while let Some(node) = current.filter(|node| !done.contains_key(node)) {
                done.insert(node, false);
                path.push(node);
                current = continuer_of.get(node).copied();
            }
            if let Some(node) = current
                && done.get(node) == Some(&false)
                && let Some(at) = path.iter().position(|member| *member == node)
            {
                cycle_members.extend(path[at..].iter().copied());
            }
            for node in path {
                done.insert(node, true);
            }
        }
        Self {
            by_id,
            continuer_of,
            cycle_members,
        }
    }

    /// `ancestorsOf`, oldest first, over the edges the continuer map kept.
    fn ancestors(&self, id: &'a str) -> Vec<&'a str> {
        let mut ancestors = Vec::new();
        let mut seen = BTreeSet::from([id]);
        let mut current = id;
        while let Some((&source, _)) = self
            .by_id
            .get(current)
            .and_then(|entry| source_of(entry))
            .and_then(|source| self.by_id.get_key_value(source))
        {
            if source == current
                || seen.contains(source)
                || self.cycle_members.contains(source)
                || self.continuer_of.get(source) != Some(&current)
            {
                break;
            }
            ancestors.insert(0, source);
            seen.insert(source);
            current = source;
        }
        ancestors
    }

    /// `descendantsOf`, from `id` towards the newest member.
    fn descendants(&self, id: &'a str) -> Vec<&'a str> {
        let mut descendants = Vec::new();
        let mut seen = BTreeSet::from([id]);
        let mut current = id;
        while let Some(&next) = self.continuer_of.get(current) {
            if seen.contains(next) || self.cycle_members.contains(next) {
                break;
            }
            descendants.push(next);
            seen.insert(next);
            current = next;
        }
        descendants
    }

    /// `membersOf`: the chain oldest to newest; `[id]` for an unknown id.
    fn members(&self, id: &str) -> Vec<String> {
        let Some((&id, _)) = self.by_id.get_key_value(id) else {
            return vec![id.to_owned()];
        };
        self.ancestors(id)
            .into_iter()
            .chain([id])
            .chain(self.descendants(id))
            .map(str::to_owned)
            .collect()
    }
}

fn created_at(entry: &Object) -> Option<f64> {
    entry.get("createdAt").and_then(Value::as_f64)
}

/// `projectScopedMembers`: the chain among the project's own Troupe-created
/// sessions, so an edge into another project is never followed.
pub(crate) fn project_scoped_members(entries: &[Object], id: &str) -> Vec<String> {
    let project = entries
        .iter()
        .find(|entry| id_of(entry) == Some(id))
        .and_then(|entry| entry.get("projectId"));
    let scoped: Vec<&Object> = entries
        .iter()
        .filter(|entry| entry.get("projectId") == project)
        .filter(|entry| entry.get("discovered") != Some(&Value::Bool(true)))
        .collect();
    ChainIndex::new(&scoped).members(id)
}

impl State {
    /// `conversationDeleteIds`: every session deleting `id`'s chat removes,
    /// its project-scoped chain plus the target of any live switch out of a
    /// member whose index edge has not landed yet. Read at confirm time.
    #[must_use]
    pub fn conversation_delete_ids(&self, id: &str) -> Vec<String> {
        let mut members = project_scoped_members(&self.session_index, id);
        // React walks its links in the order they were made, so a hop out of a target added
        // earlier in the pass is caught; links here are keyed by target, so repeat until no
        // pass adds one.
        loop {
            let before = members.len();
            for (target, (source, _)) in &self.book.switch.live_sources {
                if members.contains(source) && !members.contains(target) {
                    members.push(target.clone());
                }
            }
            if members.len() == before {
                return members;
            }
        }
    }
}

/// `fromPersistedSessionSummary`: one row of the host's chat list as a session
/// index row. Fields the summary lacks stay absent; None for a row with no id.
#[must_use]
pub fn index_entry_from_summary(row: &Value) -> Option<Object> {
    let id = row.get("sessionId").and_then(Value::as_str)?;
    let text = |key: &str| row.get(key).and_then(Value::as_str).map(|s| Value::String(s.to_owned()));
    let number = |key: &str| row.get(key).filter(|v| v.is_number()).cloned();
    let mut entry = Object::new();
    entry.insert("id".into(), Value::String(id.to_owned()));
    entry.insert("agentId".into(), text("runtimeAgentId").unwrap_or_else(|| Value::String(String::new())));
    let config = row
        .get("stableAgentNamespace")
        .and_then(Value::as_str)
        .and_then(|ns| ns.strip_prefix("config:"))
        .map(|id| Value::String(id.to_owned()));
    let title = text("title").unwrap_or_else(|| Value::String(crate::chats::UNTITLED_HOST_TITLE.to_owned()));
    let discovered = row.get("discovered").and_then(Value::as_bool).unwrap_or_else(|| {
        ["messageCount", "toolCount", "lastSeq"].iter().all(|key| row.get(*key).and_then(Value::as_f64) == Some(0.0))
    });
    let fields = [
        ("agentConfigId", config),
        ("title", Some(title)),
        ("cwd", text("cwd")),
        ("projectId", Some(text("projectId").unwrap_or_else(|| Value::String(String::new())))),
        ("createdAt", number("createdAt")),
        ("lastActivityAt", number("lastActivityAt")),
        ("discovered", Some(Value::Bool(discovered))),
        ("continuedFrom", text("continuedFrom")),
        ("startedBy", text("startedBy")),
        ("kind", (row.get("kind").and_then(Value::as_str) == Some("quick")).then(|| Value::String("quick".into()))),
    ];
    for (key, value) in fields {
        if let Some(value) = value {
            entry.insert(key.into(), value);
        }
    }
    Some(entry)
}

impl State {
    /// The host's chat list as index rows (React's index is built from that list): a row the
    /// index has gains only the fields it lacks, and a chat never opened here is added, so a
    /// delete resolves its whole conversation and its agent.
    pub fn adopt_listed_index(&mut self, rows: &[Object]) {
        for row in rows {
            let Some(id) = id_of(row) else { continue };
            match self.session_index.iter_mut().find(|entry| id_of(entry) == Some(id)) {
                Some(entry) => {
                    for (key, value) in row {
                        let empty = entry.get(key).is_none_or(|v| v.is_null() || v.as_str() == Some(""));
                        if empty {
                            entry.insert(key.clone(), value.clone());
                        }
                    }
                }
                None => self.session_index.push(row.clone()),
            }
        }
    }
}
