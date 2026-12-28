//! Restore the real user profile environment for the host's direct browser
//! opener, and keep the launcher's `TRELLIS_REAL_*` bookkeeping out of every
//! CLI/agent child.
//!
//! The isolated launcher redirects `HOME`, `USERPROFILE`, `APPDATA`,
//! `LOCALAPPDATA` and the XDG directories into its sandbox so third-party
//! CLIs cannot read or write the user's real configuration. The launcher
//! records the original paths in `TRELLIS_REAL_*` variables before redirecting
//! the sandbox ones. The host applies those values only to the direct
//! `open_external_url` opener so the OAuth page uses the system default
//! browser's normal profile; the same values are NOT restored for any CLI or
//! ACP agent process. Browser pages opened by a third-party CLI or agent on
//! its own remain unverified here. No browser executable is hard-coded, no
//! cookies are copied, and no system settings are changed.
//!
//! The `TRELLIS_REAL_*` source variables themselves are stripped from every
//! CLI, agent, terminal, MCP-probe and background helper child so the real
//! profile paths never leak into those environments.

use std::collections::HashMap;
#[cfg(test)]
use std::process::Command;

/// Prefix of the launcher-recorded real profile variables.
const PROFILE_SOURCE_PREFIX: &str = "TRELLIS_REAL_";

/// `(target variable, launcher-recorded original)` pairs. Order matters only
/// for readability; each target is written independently.
const PROFILE_VARIABLES: &[(&str, &str)] = &[
    ("USERPROFILE", "TRELLIS_REAL_USERPROFILE"),
    ("HOME", "TRELLIS_REAL_HOME"),
    ("APPDATA", "TRELLIS_REAL_APPDATA"),
    ("LOCALAPPDATA", "TRELLIS_REAL_LOCALAPPDATA"),
    ("HOMEDRIVE", "TRELLIS_REAL_HOMEDRIVE"),
    ("HOMEPATH", "TRELLIS_REAL_HOMEPATH"),
    ("XDG_CONFIG_HOME", "TRELLIS_REAL_XDG_CONFIG_HOME"),
    ("XDG_DATA_HOME", "TRELLIS_REAL_XDG_DATA_HOME"),
    ("XDG_CACHE_HOME", "TRELLIS_REAL_XDG_CACHE_HOME"),
    ("XDG_STATE_HOME", "TRELLIS_REAL_XDG_STATE_HOME"),
];

/// Pairs recorded by the launcher for the current process, using `lookup` so
/// the selection can be tested without changing process-global environment.
fn profile_pairs_from(mut lookup: impl FnMut(&str) -> Option<String>) -> Vec<(&'static str, String)> {
    let mut pairs = Vec::new();
    for (target, source) in PROFILE_VARIABLES {
        if let Some(value) = lookup(source).filter(|value| !value.trim().is_empty()) {
            pairs.push((*target, value));
        }
    }
    pairs
}

/// The real profile environment the launcher recorded, if any. Empty when
/// Trellis runs without the isolated launcher (development, tests).
fn profile_env_pairs() -> Vec<(&'static str, String)> {
    profile_pairs_from(|name| std::env::var(name).ok())
}

/// Whether `name` is one of the launcher's real-profile bookkeeping variables
/// (case-insensitive, matching Windows environment-variable semantics).
pub(crate) fn is_profile_env_source(name: &str) -> bool {
    name.len() > PROFILE_SOURCE_PREFIX.len()
        && name.as_bytes()[..PROFILE_SOURCE_PREFIX.len()]
            .eq_ignore_ascii_case(PROFILE_SOURCE_PREFIX.as_bytes())
}

/// Minimal `env_remove` surface shared by the child command builders that must
/// strip the real-profile source variables.
pub(crate) trait ProfileEnvCommand {
    fn remove_profile_env(&mut self, name: &str) -> &mut Self;
}

impl ProfileEnvCommand for std::process::Command {
    fn remove_profile_env(&mut self, name: &str) -> &mut Self {
        self.env_remove(name)
    }
}

impl ProfileEnvCommand for tokio::process::Command {
    fn remove_profile_env(&mut self, name: &str) -> &mut Self {
        self.env_remove(name)
    }
}

/// Remove every `TRELLIS_REAL_*` source variable (the fixed launcher names and
/// any inherited `TRELLIS_REAL_*` entry) from a child command. Call this on
/// every CLI/agent/terminal child; never on the direct host browser opener
/// before it reads the recorded pairs.
pub(crate) fn strip_profile_env_from_command<C: ProfileEnvCommand + ?Sized>(command: &mut C) {
    for (_, source) in PROFILE_VARIABLES {
        command.remove_profile_env(source);
    }
    let inherited: Vec<String> = std::env::vars_os()
        .filter_map(|(key, _)| key.into_string().ok())
        .filter(|key| is_profile_env_source(key))
        .collect();
    for key in inherited {
        command.remove_profile_env(&key);
    }
}

/// Remove every `TRELLIS_REAL_*` source variable from a child environment map
/// (PTY and similar spawn maps). Case-insensitive on every platform so a
/// mixed-case variant cannot slip through.
pub(crate) fn strip_profile_env_from_map(env: &mut HashMap<String, String>) {
    env.retain(|key, _| !is_profile_env_source(key));
}

/// Set the recorded real profile variables on the direct host browser opener
/// (overriding the inherited sandbox values). The source variables themselves
/// are stripped from the opener command too; only the direct opener restores
/// the target profile variables, never a CLI/agent process.
pub(crate) fn apply_profile_env_to_command(command: &mut std::process::Command) {
    strip_profile_env_from_command(command);
    for (target, value) in profile_env_pairs() {
        command.env(target, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn maps_only_recorded_nonempty_real_values() {
        let pairs = profile_pairs_from(|name| match name {
            "TRELLIS_REAL_USERPROFILE" => Some(r"C:\Users\real".to_string()),
            "TRELLIS_REAL_HOME" => Some("  ".to_string()),
            "TRELLIS_REAL_APPDATA" => Some(r"C:\Users\real\AppData\Roaming".to_string()),
            _ => None,
        });
        assert_eq!(
            pairs,
            vec![
                ("USERPROFILE", r"C:\Users\real".to_string()),
                ("APPDATA", r"C:\Users\real\AppData\Roaming".to_string()),
            ]
        );
    }

    #[test]
    fn applies_recorded_values_over_inherited_sandbox_variables() {
        let mut env = HashMap::from([
            ("USERPROFILE".to_string(), r"C:\sandbox\home".to_string()),
            ("HOME".to_string(), r"C:\sandbox\home".to_string()),
            ("LOCALAPPDATA".to_string(), r"C:\sandbox\local".to_string()),
            ("KEEP_ME".to_string(), "value".to_string()),
        ]);
        let pairs = profile_pairs_from(|name| match name {
            "TRELLIS_REAL_USERPROFILE" => Some(r"C:\Users\real".to_string()),
            "TRELLIS_REAL_HOME" => Some(r"C:\Users\real".to_string()),
            "TRELLIS_REAL_LOCALAPPDATA" => {
                Some(r"C:\Users\real\AppData\Local".to_string())
            }
            _ => None,
        });
        for (target, value) in pairs {
            env.insert(target.to_string(), value);
        }
        assert_eq!(env.get("USERPROFILE").map(String::as_str), Some(r"C:\Users\real"));
        assert_eq!(env.get("HOME").map(String::as_str), Some(r"C:\Users\real"));
        assert_eq!(
            env.get("LOCALAPPDATA").map(String::as_str),
            Some(r"C:\Users\real\AppData\Local")
        );
        assert_eq!(env.get("KEEP_ME").map(String::as_str), Some("value"));
    }

    #[test]
    fn profile_source_names_match_case_insensitively() {
        assert!(is_profile_env_source("TRELLIS_REAL_USERPROFILE"));
        assert!(is_profile_env_source("trellis_real_appdata"));
        assert!(is_profile_env_source("TRELLIS_REAL_XDG_DATA_HOME"));
        assert!(!is_profile_env_source("USERPROFILE"));
        assert!(!is_profile_env_source("TERMUL_STRIP_CODEX_API_CREDENTIALS"));
        assert!(!is_profile_env_source("TRELLIS_REAL_"));
    }

    #[test]
    fn strips_profile_sources_from_maps_and_child_commands() {
        let mut env = HashMap::from([
            ("USERPROFILE".to_string(), r"C:\sandbox\home".to_string()),
            ("TRELLIS_REAL_USERPROFILE".to_string(), r"C:\Users\real".to_string()),
            ("trellis_real_extra".to_string(), "real-extra".to_string()),
            ("KEEP_ME".to_string(), "value".to_string()),
        ]);
        strip_profile_env_from_map(&mut env);
        let mut keys: Vec<&str> = env.keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(keys, vec!["KEEP_ME", "USERPROFILE"]);

        let mut command = Command::new("cmd");
        command.env("TRELLIS_REAL_USERPROFILE", r"C:\Users\real");
        strip_profile_env_from_command(&mut command);
        let removals: Vec<String> = command
            .get_envs()
            .filter(|(_, value)| value.is_none())
            .map(|(key, _)| key.to_string_lossy().into_owned())
            .collect();
        for (_, source) in PROFILE_VARIABLES {
            assert!(
                removals.iter().any(|key| key.eq_ignore_ascii_case(source)),
                "profile source {source} was not removed from the child"
            );
        }
        assert!(
            !command
                .get_envs()
                .any(|(key, value)| value.is_some()
                    && is_profile_env_source(&key.to_string_lossy())),
            "a profile source value survived on the child command"
        );
    }
}
