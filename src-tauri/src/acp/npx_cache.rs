//! App-owned npx cache recovery.
//!
//! Trellis launches catalog `npx` agents with `npm_config_cache` pointing at
//! `<acp-install-root>/.npm-cache` (see `AcpManager::configure_app_npx_cache`).
//! Only entries under that directory's `_npx` tree may be repaired. A user's
//! own npm cache (for example `%LOCALAPPDATA%\npm-cache`) is never read or
//! modified here. Repairs are serialized per cache root and the manager retries
//! a failed initialize at most once after a matching entry is removed.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;
use tokio::sync::Mutex as TokioMutex;

use crate::acp::config::AgentConfig;

/// One repair lock per cache root. Entries stay for the host lifetime: the
/// number of cache roots is tiny and retaining them prevents two callers from
/// holding different locks for the same directory across a race.
static REPAIR_LOCKS: LazyLock<Mutex<HashMap<String, Arc<TokioMutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn repair_lock(cache_root: &Path) -> Arc<TokioMutex<()>> {
    let key = cache_root.to_string_lossy().to_ascii_lowercase();
    let mut locks = REPAIR_LOCKS.lock();
    locks
        .entry(key)
        .or_insert_with(|| Arc::new(TokioMutex::new(())))
        .clone()
}

/// True when the ACP config launches `npx` (bare or an absolute Windows shim).
pub(crate) fn is_npx_command(command: &str) -> bool {
    let normalized = command.trim().replace('\\', "/");
    let leaf = normalized.rsplit('/').next().unwrap_or(&normalized);
    leaf.strip_suffix(".cmd")
        .or_else(|| leaf.strip_suffix(".bat"))
        .or_else(|| leaf.strip_suffix(".exe"))
        .unwrap_or(leaf)
        .eq_ignore_ascii_case("npx")
}

/// First non-option positional npx argument (the package spec). The generated
/// catalog launchers use `npx -y <package> ...`; a flag-only invocation yields
/// `None` and is never repaired.
pub(crate) fn npx_package_spec(config: &AgentConfig) -> Option<String> {
    if !is_npx_command(&config.command) {
        return None;
    }
    config
        .args
        .iter()
        .map(|arg| arg.trim())
        .find(|arg| !arg.is_empty() && !arg.starts_with('-'))
        .map(str::to_string)
}

/// Package name from `pkg@version`, `@scope/pkg@version` or bare `@scope/pkg`.
/// The trailing version suffix is removed only after a scoped package prefix.
pub(crate) fn package_name_from_spec(spec: &str) -> String {
    let spec = spec.trim();
    let at = spec.rfind('@');
    match at {
        Some(index) if index > 0 => spec[..index].to_string(),
        _ => spec.to_string(),
    }
}

/// True when an initialize failure looks like a damaged npx package tree rather
/// than a missing npx binary or an unrelated agent bug.
pub(crate) fn is_damaged_npx_cache_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    if lower.contains("_npx")
        && (lower.contains("package.json")
            || lower.contains("enoent")
            || lower.contains("cannot find")
            || lower.contains("not found"))
    {
        return true;
    }
    if (lower.contains("exit status: 127")
        || lower.contains("exit status 127")
        || lower.contains("status 127"))
        && (lower.contains("command not found") || lower.contains(": not found"))
    {
        return true;
    }
    lower.contains("missing optional dependency")
        || lower.contains("cannot find module")
        || lower.contains("err_module_not_found")
        || lower.contains("module_not_found")
}

/// Extract the `_npx/<hash>` entry named by an npm/npx error, if any. Only
/// ASCII hex hash components are accepted so error text can never direct a
/// removal outside the app-owned `_npx` directory.
fn referenced_entry_hash(message: &str) -> Option<String> {
    let lower = message.to_ascii_lowercase();
    let mut rest = lower.as_str();
    while let Some(index) = rest.find("_npx") {
        let mut tail = &rest[index + 4..];
        while let Some(stripped) = tail.strip_prefix(['/', '\\']) {
            tail = stripped;
        }
        let hash: String = tail
            .chars()
            .take_while(|character| character.is_ascii_hexdigit())
            .collect();
        if hash.len() >= 4 {
            return Some(hash);
        }
        rest = tail;
    }
    None
}

fn manifest_mentions_package(
    package_json: &Path,
    package_name: &str,
    requested_version: Option<&str>,
) -> Option<bool> {
    let text = std::fs::read_to_string(package_json).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    if let Some(version) = value
        .get("dependencies")
        .and_then(|value| value.as_object())
        .and_then(|dependencies| dependencies.get(package_name))
    {
        let version = version.as_str()?;
        if let Some(requested) = requested_version {
            let version = version.trim_start_matches(['^', '~']);
            return Some(version == requested);
        }
        return Some(true);
    }
    let node_modules_package = package_json
        .parent()?
        .join("node_modules")
        .join(package_name)
        .join("package.json");
    let installed = std::fs::read_to_string(&node_modules_package).ok()?;
    let installed: serde_json::Value = serde_json::from_str(&installed).ok()?;
    if installed.get("name")?.as_str()? != package_name {
        return Some(false);
    }
    if let Some(requested) = requested_version {
        return Some(installed.get("version")?.as_str()? == requested);
    }
    Some(true)
}

/// Version suffix from a package spec (`pkg@1.2.3` -> `Some("1.2.3")`). A tag
/// such as `@latest` is not a concrete pin and leaves any version matching.
fn package_version_from_spec(spec: &str) -> Option<&str> {
    let spec = spec.trim();
    let at = spec.rfind('@')?;
    if at == 0 {
        return None;
    }
    let version = &spec[at + 1..];
    let mut parts = version.split('.');
    let (major, minor, patch) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some()
        || [major, minor, patch]
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    Some(version)
}

/// Remove app-owned `_npx` entries matching `package_name`, plus the exact
/// app-owned entry named by the error when that entry's manifest is missing or
/// unreadable. Caller must already have scoped `cache_root` to Trellis's own
/// cache. Serialized per cache root.
pub(crate) fn repair_app_owned_npx_cache_blocking(
    cache_root: &Path,
    package_spec: &str,
    error: &str,
) -> Vec<PathBuf> {
    let npx_root = cache_root.join("_npx");
    if !npx_root.is_dir() {
        return Vec::new();
    }
    let package_name = package_name_from_spec(package_spec);
    let requested_version = package_version_from_spec(package_spec);
    let referenced = referenced_entry_hash(error);
    let mut removed = Vec::new();
    let Ok(entries) = std::fs::read_dir(&npx_root) else {
        return removed;
    };
    for entry in entries.flatten() {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let manifest = path.join("package.json");
        let manifest_match = manifest_mentions_package(&manifest, &package_name, requested_version);
        let referenced_match = referenced
            .as_deref()
            .is_some_and(|hash| file_name.eq_ignore_ascii_case(hash));
        let remove = match manifest_match {
            Some(true) => true,
            // Referenced by the exact error path: remove only when its
            // manifest is missing/corrupt (no evidence it belongs elsewhere)
            // or it is a missing/corrupt tree for the expected package.
            Some(false) => referenced_match && !manifest.exists(),
            None => referenced_match,
        };
        if remove {
            match std::fs::remove_dir_all(&path) {
                Ok(()) => {
                    log::info!("[acp-npx-cache] removed app-owned damaged entry {file_name}");
                    removed.push(path);
                }
                Err(error) => {
                    log::warn!(
                        "[acp-npx-cache] could not remove app-owned entry {file_name}: {:?}",
                        error.kind()
                    );
                }
            }
        }
    }
    removed
}

async fn with_repair_lock<Fut, T>(cache_root: &Path, run: Fut) -> T
where
    Fut: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let lock = repair_lock(cache_root);
    let _guard = lock.lock_owned().await;
    run.await
}

/// Async serialized repair over Trellis's app-owned cache root.
pub(crate) async fn repair_app_owned_npx_cache(
    cache_root: &Path,
    package_spec: &str,
    error: &str,
) -> Vec<PathBuf> {
    let root = cache_root.to_path_buf();
    let lock_root = root.clone();
    let spec = package_spec.to_string();
    let message = error.to_string();
    with_repair_lock(&lock_root, async move {
        tokio::task::spawn_blocking(move || {
            repair_app_owned_npx_cache_blocking(&root, &spec, &message)
        })
        .await
        .unwrap_or_default()
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "troupe-npx-cache-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn write_npx_entry(cache_root: &Path, hash: &str, package: &str, version: &str) -> PathBuf {
        let dir = cache_root.join("_npx").join(hash);
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::write(
            dir.join("package.json"),
            format!(r#"{{"dependencies":{{"{package}":"{version}"}}}}"#),
        )
        .unwrap();
        dir
    }

    #[test]
    fn package_specs_keep_scoped_names_and_strip_versions() {
        assert_eq!(
            package_name_from_spec("@agentclientprotocol/codex-acp@1.12.0"),
            "@agentclientprotocol/codex-acp"
        );
        assert_eq!(
            package_name_from_spec("@agentclientprotocol/codex-acp"),
            "@agentclientprotocol/codex-acp"
        );
        assert_eq!(package_name_from_spec("gemini@1.0.0"), "gemini");
    }

    #[test]
    fn detects_only_damaged_cache_shaped_errors() {
        assert!(is_damaged_npx_cache_error(
            "ENOENT: no such file or directory, open 'C:\\\\cache\\\\_npx\\\\abcdef123\\\\package.json'"
        ));
        assert!(is_damaged_npx_cache_error(
            "Process exited with exit status: 127: sh: 1: codex-acp: not found"
        ));
        assert!(is_damaged_npx_cache_error(
            "Cannot find module '@agentclientprotocol/codex-acp'"
        ));
        assert!(!is_damaged_npx_cache_error(
            "initialize timed out after 30s"
        ));
        assert!(!is_damaged_npx_cache_error("program not found: npx"));
    }

    #[test]
    fn repair_removes_only_matching_app_owned_entries_and_never_user_cache() {
        let root = temp_dir("repair");
        let app_cache = root.join("app-cache");
        let user_cache = root.join("user-cache");
        let matching = write_npx_entry(
            &app_cache,
            "aaaa1111",
            "@agentclientprotocol/codex-acp",
            "1.12.0",
        );
        let other = write_npx_entry(&app_cache, "bbbb2222", "gemini", "1.0.0");
        let other_version = write_npx_entry(
            &app_cache,
            "ffff6666",
            "@agentclientprotocol/codex-acp",
            "1.13.0",
        );
        let corrupt_unrelated = app_cache.join("_npx").join("cccc3333");
        std::fs::create_dir_all(&corrupt_unrelated).unwrap();
        std::fs::write(corrupt_unrelated.join("package.json"), "{broken").unwrap();
        let corrupt_match = app_cache.join("_npx").join("dddd4444");
        std::fs::create_dir_all(&corrupt_match).unwrap();
        let user_entry = write_npx_entry(
            &user_cache,
            "aaaa1111",
            "@agentclientprotocol/codex-acp",
            "1.12.0",
        );

        let removed = repair_app_owned_npx_cache_blocking(
            &app_cache,
            "@agentclientprotocol/codex-acp@1.12.0",
            &format!(
                "ENOENT: no such file or directory, open '{}/package.json'",
                corrupt_match.display()
            ),
        );
        assert!(!matching.exists() && removed.contains(&matching));
        assert!(!corrupt_match.exists() && removed.contains(&corrupt_match));
        assert!(removed.contains(&corrupt_match));
        assert!(other.exists(), "unrelated package entry stays");
        assert!(
            other_version.exists(),
            "a different pinned version of the package is not this launch's match"
        );
        assert!(
            corrupt_unrelated.exists(),
            "unreferenced corrupt entry is not touched"
        );
        assert!(user_entry.exists(), "user cache entry is never touched");
        assert!(user_cache.join("_npx").is_dir());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn repair_is_serialized_for_concurrent_callers() {
        let root = temp_dir("repair-concurrent");
        let app_cache = root.join("app-cache");
        let entry = write_npx_entry(&app_cache, "eeee5555", "codex-acp", "1.12.0");
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let error = "ENOENT: no such file or directory, open 'app/_npx/eeee5555/package.json'";
            let (a, b) = tokio::join!(
                repair_app_owned_npx_cache(&app_cache, "codex-acp@1.12.0", error),
                repair_app_owned_npx_cache(&app_cache, "codex-acp@1.12.0", error),
            );
            assert!(!entry.exists());
            // One caller removes the entry; the serialized second caller sees
            // it gone. At most one removal is recorded for the same path.
            assert_eq!(
                a.iter()
                    .chain(b.iter())
                    .filter(|path| path == &&entry)
                    .count(),
                1
            );
        });
        let _ = std::fs::remove_dir_all(root);
    }
}
