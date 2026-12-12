//! `${VAR}` / `$VAR` expansion for MCP `env` and `headers` values, and the
//! scan that refuses to start a server whose placeholders nothing can fill.
//!
//! Resolution order for one name:
//!
//! 1. the shared secret vault: `mcp:<server_id>:<NAME>`, then `mcp:global:<NAME>`;
//! 2. the host's environment.
//!
//! Nothing is written back: expansion happens in memory on the copy the probe
//! or the agent spawn uses, so the stored CRDT/LWW config keeps its `${VAR}`
//! reference (or its plaintext, for a server configured before the vault) and
//! never starts carrying a resolved secret.
//!
//! A name that neither source holds is a hard error — `MCP_MISSING_ENV_VARS`
//! with the names — instead of the old silent empty string, which started a
//! server with an empty token and produced an unrelated 401 later.

use std::collections::HashSet;

use crate::secrets::SecretService;

use super::McpServerConfig;

/// The code a probe returns when a placeholder has no value.
pub const MISSING_VARS_CODE: &str = "MCP_MISSING_ENV_VARS";

/// Every `${VAR}` and `$VAR` name in `value`, in the order they appear.
#[must_use]
pub fn placeholders(value: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = value;
    while let Some(dollar) = rest.find('$') {
        let after = &rest[dollar + 1..];
        match after.strip_prefix('{') {
            Some(braced) => match braced.find('}') {
                Some(end) => {
                    let name = &braced[..end];
                    if is_name(name) {
                        names.push(name.to_string());
                    }
                    rest = &braced[end + 1..];
                }
                // Unterminated `${`: literal, nothing to resolve.
                None => return names,
            },
            None => {
                let end = bare_name_end(after);
                if end == 0 {
                    rest = after;
                } else {
                    names.push(after[..end].to_string());
                    rest = &after[end..];
                }
            }
        }
    }
    names
}

/// A `$VAR` name is `[A-Za-z_][A-Za-z0-9_]*`.
fn is_name(name: &str) -> bool {
    bare_name_end(name) == name.len() && !name.is_empty()
}

fn bare_name_end(text: &str) -> usize {
    text.char_indices()
        .take_while(|(index, character)| {
            let first = *index == 0;
            character.is_ascii_alphabetic()
                || *character == '_'
                || (!first && character.is_ascii_digit())
        })
        .last()
        .map(|(index, character)| index + character.len_utf8())
        .unwrap_or(0)
}

/// Replace every reference in `value` using `lookup`. A missing name expands
/// to the empty string here; callers that must not start on an empty value run
/// [`missing`] first.
#[must_use]
pub fn expand(value: &str, lookup: &dyn Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(dollar) = rest.find('$') {
        out.push_str(&rest[..dollar]);
        let after = &rest[dollar + 1..];
        if let Some(braced) = after.strip_prefix('{') {
            match braced.find('}') {
                Some(end) => {
                    let name = &braced[..end];
                    if is_name(name) {
                        out.push_str(&lookup(name).unwrap_or_default());
                    } else {
                        out.push_str(&rest[dollar..dollar + 2 + end + 1]);
                    }
                    rest = &braced[end + 1..];
                    continue;
                }
                None => {
                    out.push_str(&rest[dollar..]);
                    return out;
                }
            }
        }
        let end = bare_name_end(after);
        if end == 0 {
            out.push('$');
            rest = after;
        } else {
            out.push_str(&lookup(&after[..end]).unwrap_or_default());
            rest = &after[end..];
        }
    }
    out.push_str(rest);
    out
}

/// The server's own vault owner: its id when the caller sent one, else its
/// name, so a renderer that has not adopted ids still resolves its secrets.
#[must_use]
pub fn owner_of(config: &McpServerConfig) -> String {
    config
        .id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(&config.name)
        .to_string()
}

/// One name's value: the vault first, then the host environment.
#[must_use]
pub fn lookup(service: &SecretService, owner: &str, name: &str) -> Option<String> {
    if let Some(value) = service.resolve_mcp(owner, name) {
        return Some(value);
    }
    std::env::var(name).ok()
}

/// Placeholder names across `env` and `headers` that neither the vault nor the
/// host environment holds, deduplicated in first-seen order. Empty when the
/// config has no placeholders.
#[must_use]
pub fn missing(config: &McpServerConfig, service: &SecretService) -> Vec<String> {
    let owner = owner_of(config);
    let mut missing: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for pair in config.env.iter().chain(config.headers.iter()) {
        for name in placeholders(&pair.value) {
            if !seen.insert(name.clone()) {
                continue;
            }
            if lookup(service, &owner, &name).is_none() {
                missing.push(name);
            }
        }
    }
    missing
}

/// A copy of `config` whose `env` and `headers` values are expanded. Only a
/// config whose [`missing`] is empty may be resolved, so no value becomes an
/// accidental empty string.
#[must_use]
pub fn resolved(config: &McpServerConfig, service: &SecretService) -> McpServerConfig {
    let owner = owner_of(config);
    let expand_pair = |pair: &super::McpNameValuePair| super::McpNameValuePair {
        name: pair.name.clone(),
        value: expand(&pair.value, &|name| lookup(service, &owner, name)),
    };
    McpServerConfig {
        env: config.env.iter().map(expand_pair).collect(),
        headers: config.headers.iter().map(expand_pair).collect(),
        ..config.clone()
    }
}
