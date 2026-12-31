//! Debug-assertions-only per-run app-data root override for the perf toolkit.
//!
//! The perf runner spawns the app with `TERMUL_PERF_APP_DATA_ROOT` pointing at
//! a per-run scratch directory, so every app directory (data, local data,
//! config, cache, logs, and therefore the plugin store / desktop store)
//! resolves under that isolated root. Release builds never read the variable:
//! the production app-data location is untouched, and the engine-debug env
//! scrub in `host_perimeter::env_scrub` is unchanged.

use std::ffi::OsString;
use std::path::PathBuf;

pub(crate) const APP_DATA_ROOT_ENV: &str = "TERMUL_PERF_APP_DATA_ROOT";

/// Resolve the isolated root. Only debug-assertions builds honor the override,
/// and only an absolute non-empty path is accepted; anything else falls back
/// to Tauri's normal per-identifier directories.
pub(crate) fn app_data_root(
    read: &impl Fn(&str) -> Option<OsString>,
    debug_build: bool,
) -> Option<PathBuf> {
    if !debug_build {
        return None;
    }
    let raw = read(APP_DATA_ROOT_ENV)?;
    if raw.is_empty() {
        return None;
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return None;
    }
    Some(path)
}

#[cfg(debug_assertions)]
fn read_env(key: &str) -> Option<OsString> {
    std::env::var_os(key)
}

/// Apply the override to the Tauri context before plugins/windows build.
/// Compiled out completely in release builds.
pub(crate) fn apply<R: tauri::Runtime>(context: &mut tauri::Context<R>) {
    #[cfg(debug_assertions)]
    if let Some(root) = app_data_root(&read_env, true) {
        context.config_mut().app.app_directories_override =
            Some(tauri::utils::config::AppDirectoriesOverride::Root(root));
    }
    #[cfg(not(debug_assertions))]
    let _ = context;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(value: Option<&str>) -> impl Fn(&str) -> Option<OsString> {
        let owned = value.map(OsString::from);
        move |key| {
            if key == APP_DATA_ROOT_ENV {
                owned.clone()
            } else {
                None
            }
        }
    }

    #[test]
    fn debug_build_accepts_absolute_root() {
        let root = std::env::temp_dir().join("trellis-perf-isolated");
        let got = app_data_root(&env(Some(root.to_str().unwrap())), true);
        assert_eq!(got, Some(root));
    }

    #[test]
    fn release_build_ignores_the_override() {
        let root = std::env::temp_dir().join("trellis-perf-isolated");
        assert_eq!(
            app_data_root(&env(Some(root.to_str().unwrap())), false),
            None
        );
    }

    #[test]
    fn empty_or_relative_paths_are_ignored() {
        assert_eq!(app_data_root(&env(Some("")), true), None);
        assert_eq!(app_data_root(&env(Some("relative/run")), true), None);
        assert_eq!(app_data_root(&env(None), true), None);
    }
}
