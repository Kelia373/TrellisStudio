//! Per-session standing-instruction versions and hot-update delivery.
//!
//! A bot's SOUL and the host work rules are injected natively at session start
//! (OpenCode `AGENTS.md`, Claude `systemPrompt.append`, Codex
//! `developerInstructions`, Antigravity meta, Command Code
//! `.commandcode/AGENTS.md`, Pi `APPEND_SYSTEM.md`, Gemini `.gemini/GEMINI.md`)
//! or ahead of the first prompt for engines with no native entry point. Each
//! session records the content hash of the SOUL and of the host work rules
//! that were actually delivered, kept independent from memory, skills and
//! connectors.
//!
//! Before every turn the two hashes are checked against the files on disk. A
//! changed section is delivered ahead of that turn in an explicit message that
//! supersedes every earlier copy; the delivered hashes are committed only when
//! the turn is accepted/completed, so a failed send keeps the pending update
//! for the next turn. Session resume, process rebuild and context compaction
//! drop the delivered marks so the latest standing instructions are delivered
//! again.

use std::fs;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::bots::{SessionPackage, SOUL_MD};

/// The two independently versioned standing sections.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StandingParts {
    pub soul: String,
    pub soul_hash: String,
    pub rules: String,
    pub rules_hash: String,
}

impl StandingParts {
    pub(crate) fn read_from(bot_dir: &Path) -> Self {
        let soul = fs::read_to_string(bot_dir.join(SOUL_MD))
            .unwrap_or_default()
            .trim()
            .to_string();
        let rules = crate::bots::DEFAULT_WORK_RULES.trim().to_string();
        Self {
            soul_hash: hash_text(&soul),
            soul,
            rules_hash: hash_text(&rules),
            rules,
        }
    }
}

pub(crate) fn hash_text(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// One pending hot-update delivery. Only the sections whose content differs
/// from the delivered version are included; a full recheck includes both.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StandingUpdate {
    pub bot_name: String,
    pub soul: Option<(String, String)>,
    pub rules: Option<(String, String)>,
}

impl StandingUpdate {
    /// Render the explicit superseding message prefix sent ahead of a turn.
    pub(crate) fn render(&self) -> String {
        let mut out = format!(
            "<standing-instructions-update bot=\"{}\">\n\n\
             The following is the latest standing-instructions version for this bot. \
             It supersedes and replaces every earlier copy of the sections named below \
             that appeared in this conversation (including any earlier system prompt, \
             AGENTS.md, first-turn preamble or update). Follow this version from now on \
             and ignore conflicting older copies.\n\n",
            self.bot_name
        );
        if let Some((text, hash)) = &self.soul {
            out.push_str(&format!(
                "<standing-section part=\"soul\" sha256=\"{hash}\">\n\
                 # How you work (SOUL.md — supersedes earlier SOUL versions)\n\n\
                 {text}\n\
                 </standing-section>\n\n"
            ));
        }
        if let Some((text, hash)) = &self.rules {
            out.push_str(&format!(
                "<standing-section part=\"host-work-rules\" sha256=\"{hash}\">\n\
                 # Host work rules (supersedes earlier host work rules)\n\n\
                 {text}\n\
                 </standing-section>\n\n"
            ));
        }
        out.push_str("</standing-instructions-update>");
        out
    }

    pub(crate) fn soul_hash(&self) -> Option<&str> {
        self.soul.as_ref().map(|(_, hash)| hash.as_str())
    }

    pub(crate) fn rules_hash(&self) -> Option<&str> {
        self.rules.as_ref().map(|(_, hash)| hash.as_str())
    }
}

/// Version state of one bot-bound ACP session.
#[derive(Debug, Clone)]
pub(crate) struct SessionStanding {
    bot_name: String,
    bot_dir: Option<PathBuf>,
    delivered_soul_hash: Option<String>,
    delivered_rules_hash: Option<String>,
    pending: Option<StandingUpdate>,
}

impl SessionStanding {
    /// New session whose native instructions were delivered from the current
    /// disk snapshot at creation: record those hashes as delivered.
    pub(crate) fn new_for_session(session: &SessionPackage) -> Self {
        let parts = StandingParts::read_from(&session.bot_dir);
        Self {
            bot_name: session.name.clone(),
            bot_dir: Some(session.bot_dir.clone()),
            delivered_soul_hash: Some(parts.soul_hash),
            delivered_rules_hash: Some(parts.rules_hash),
            pending: None,
        }
    }

    /// Resumed/rebuilt session whose delivery history is unknown: the next
    /// turn re-delivers the full latest standing instructions.
    pub(crate) fn new_unverified(bot_name: String, bot_dir: PathBuf) -> Self {
        Self {
            bot_name,
            bot_dir: Some(bot_dir),
            delivered_soul_hash: None,
            delivered_rules_hash: None,
            pending: None,
        }
    }

    fn latest(&self) -> Option<StandingParts> {
        self.bot_dir.as_deref().map(StandingParts::read_from)
    }

    /// Recompute the pending update from disk and return it for this turn.
    /// Unchanged sections are skipped; a previous unsent update is retried
    /// with the latest content until a turn commits it.
    pub(crate) fn prepare_update(&mut self) -> Option<StandingUpdate> {
        let Some(latest) = self.latest() else {
            return self.pending.clone();
        };
        let soul_changed = self.delivered_soul_hash.as_deref() != Some(latest.soul_hash.as_str());
        let rules_changed =
            self.delivered_rules_hash.as_deref() != Some(latest.rules_hash.as_str());
        if !soul_changed && !rules_changed {
            self.pending = None;
            return None;
        }
        let update = StandingUpdate {
            bot_name: self.bot_name.clone(),
            soul: soul_changed.then(|| (latest.soul.clone(), latest.soul_hash.clone())),
            rules: rules_changed.then(|| (latest.rules.clone(), latest.rules_hash.clone())),
        };
        self.pending = Some(update.clone());
        Some(update)
    }

    /// Mark that this delivered update reached the model.
    pub(crate) fn commit(&mut self, update: &StandingUpdate) {
        if let Some(hash) = update.soul_hash() {
            self.delivered_soul_hash = Some(hash.to_string());
        }
        if let Some(hash) = update.rules_hash() {
            self.delivered_rules_hash = Some(hash.to_string());
        }
        self.pending = None;
    }

    /// Session resumed, process rebuilt or context compacted: the model's
    /// current context is unknown, so re-deliver the latest full standing
    /// instructions on the next turn.
    pub(crate) fn mark_recheck_full(&mut self) {
        self.delivered_soul_hash = None;
        self.delivered_rules_hash = None;
        self.pending = None;
    }
}

#[cfg(test)]
#[path = "standing_tests.rs"]
mod tests;
