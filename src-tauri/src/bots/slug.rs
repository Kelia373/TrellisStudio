//! A Bot's slug: the directory name under `<app_data>/bots/`, and the only
//! user-controlled text that becomes a path component.
//!
//! The rule is deliberately narrow — lowercase ASCII letters, digits and
//! single `-` separators, 1–64 characters, no leading or trailing `-`. That
//! set cannot spell `..`, a separator, a drive letter, a trailing dot or a
//! Windows device name, so a slug is safe as one path component on every
//! platform without escaping.

use std::fmt;

use serde::{Deserialize, Serialize};

/// A validated bot slug.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct BotSlug(String);

impl BotSlug {
    /// The longest slug accepted, in bytes.
    pub const MAX_LEN: usize = 64;

    /// Validate `raw` as a slug.
    pub fn parse(raw: &str) -> Result<Self, super::BotError> {
        let invalid = || super::BotError::InvalidSlug(raw.to_string());
        if raw.is_empty() || raw.len() > Self::MAX_LEN {
            return Err(invalid());
        }
        if raw.starts_with('-') || raw.ends_with('-') {
            return Err(invalid());
        }
        let mut previous_dash = false;
        for byte in raw.bytes() {
            match byte {
                b'a'..=b'z' | b'0'..=b'9' => previous_dash = false,
                b'-' if !previous_dash => previous_dash = true,
                _ => return Err(invalid()),
            }
        }
        Ok(Self(raw.to_string()))
    }

    /// A slug derived from a display name: lowercase, runs of anything else
    /// become one `-`, which `parse` then accepts or refuses.
    pub fn from_name(name: &str) -> Result<Self, super::BotError> {
        let mut slug = String::new();
        for character in name.chars() {
            if character.is_ascii_alphanumeric() {
                slug.push(character.to_ascii_lowercase());
            } else if !slug.ends_with('-') {
                slug.push('-');
            }
        }
        let slug = slug.trim_matches('-');
        if slug.is_empty() {
            return Err(super::BotError::InvalidSlug(name.to_string()));
        }
        // A name is prose; a cut at the limit is still a valid slug.
        let slug: String = slug.chars().take(Self::MAX_LEN).collect();
        Self::parse(slug.trim_end_matches('-'))
    }

    /// A slug for a display name that has nothing ASCII in it (Chinese, for
    /// example): the lowest `bot-<n>` no bot has taken yet. The display name is
    /// kept as written; only the folder is numbered, and the number is why this
    /// can never collide with the next such bot.
    pub fn free_numbered(taken: impl Fn(&Self) -> bool) -> Result<Self, super::BotError> {
        for number in 1..=9_999u32 {
            let slug = Self::parse(&format!("bot-{number}"))?;
            if !taken(&slug) {
                return Ok(slug);
            }
        }
        Err(super::BotError::InvalidSlug("bot".to_string()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for BotSlug {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
