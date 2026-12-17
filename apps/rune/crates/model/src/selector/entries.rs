//! Host `/acp/catalog` + stored `acp/agents` projection into [`SupportedEntry`] rows
//! (`resolveSupportedAcpAgents` in `supported-acp-agents.ts`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::aliases::{REGISTRY_PREFIX, is_legacy_agent_id, legacy_agent_ids, registry_config_id};
use super::tabs::{AgentStatus, EntrySource, StoredConfig, SupportedEntry};

/// Project the host's `/acp/catalog` response + stored `acp/agents` configs into
/// [`SupportedEntry`] rows (`resolveSupportedAcpAgents` in `supported-acp-agents.ts`).
#[must_use]
pub fn resolve_catalog_entries(
    catalog: Option<&Value>,
    persisted: &[StoredConfig],
) -> Vec<SupportedEntry> {
    let mut persisted_by_key: BTreeMap<String, &StoredConfig> = BTreeMap::new();
    for cfg in persisted {
        if cfg.id.is_empty() {
            continue;
        }
        let key = cfg
            .config_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg.id)
            .to_owned();
        match persisted_by_key.get(&key) {
            None => {
                persisted_by_key.insert(key, cfg);
            }
            Some(existing) => {
                let existing_custom = !existing.id.starts_with(REGISTRY_PREFIX);
                let candidate_custom = !cfg.id.starts_with(REGISTRY_PREFIX);
                if candidate_custom && !existing_custom {
                    persisted_by_key.insert(key, cfg);
                }
            }
        }
    }

    let mut entries = Vec::new();
    let mut seen_config_ids = BTreeSet::new();

    if let Some(catalog) = catalog
        && let Some(agents) = catalog.get("agents").and_then(Value::as_array)
    {
        let host_unavailable = catalog
            .pointer("/host/runtimes/unavailableReason")
            .and_then(Value::as_str)
            .map(str::to_owned);
        for agent in agents {
            let Some(id) = agent.get("id").and_then(Value::as_str) else {
                continue;
            };
            let source = entry_source(agent);
            let agent_name = agent
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(id)
                .to_owned();
            let version = agent
                .get("version")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let description = agent
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let reg_id = registry_config_id(id);
            let persisted_cfg = persisted_by_key.get(&reg_id).copied().or_else(|| {
                legacy_agent_ids(id).into_iter().find_map(|alias| {
                    persisted_by_key
                        .get(&registry_config_id(alias))
                        .copied()
                })
            });
            let config_id = persisted_cfg
                .filter(|c| is_legacy_agent_id(&c.id))
                .map_or_else(|| reg_id.clone(), |c| c.id.clone());
            seen_config_ids.insert(config_id.clone());
            seen_config_ids.insert(reg_id.clone());
            if let Some(cfg) = persisted_cfg {
                seen_config_ids.insert(cfg.id.clone());
                if let Some(cid) = &cfg.config_id {
                    seen_config_ids.insert(cid.clone());
                }
            }
            let installed_version = agent
                .pointer("/installed/version")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(cfg) = persisted_cfg {
                let mut cfg = cfg.clone();
                if is_legacy_agent_id(&cfg.id) {
                    cfg.name = agent_name.clone();
                    cfg.template_id = Some(id.to_owned());
                }
                entries.push(SupportedEntry {
                    id: id.to_owned(),
                    config_id,
                    agent_name,
                    version,
                    description,
                    config: Some(cfg),
                    status: AgentStatus::Ready,
                    installable: false,
                    runtime_launcher: None,
                    unavailable_reason: None,
                    installed_version,
                    source,
                });
                continue;
            }

            let status = match agent.get("status").and_then(Value::as_str) {
                Some("ready") => AgentStatus::Ready,
                Some("install-required") => AgentStatus::InstallRequired,
                Some("needs-runtime") => AgentStatus::NeedsRuntime,
                Some("manual-install") => AgentStatus::ManualInstall,
                _ => AgentStatus::Unavailable,
            };
            let runtime_launcher = agent
                .pointer("/distribution/npx/package")
                .and_then(Value::as_str)
                .map(|_| "npx".to_owned())
                .or_else(|| {
                    agent
                        .pointer("/distribution/uvx/package")
                        .and_then(Value::as_str)
                        .map(|_| "uvx".to_owned())
                });
            let config = if status == AgentStatus::Ready {
                derive_host_config(id, &agent_name, agent)
            } else {
                None
            };
            let installable = status == AgentStatus::InstallRequired;
            let unavailable_reason = host_unavailable.clone().or_else(|| match status {
                AgentStatus::Unavailable => {
                    Some("This agent is not available for your platform.".to_owned())
                }
                AgentStatus::NeedsRuntime => Some(
                    if runtime_launcher.as_deref() == Some("uvx") {
                        "Install uv so uvx is available on your PATH."
                    } else {
                        "Install Node.js so npx is available on your PATH."
                    }
                    .to_owned(),
                ),
                AgentStatus::ManualInstall => Some(format!(
                    "Install {agent_name} from the vendor and ensure it is on your PATH."
                )),
                _ => None,
            });
            entries.push(SupportedEntry {
                id: id.to_owned(),
                config_id,
                agent_name,
                version,
                description,
                config,
                status,
                installable,
                runtime_launcher,
                unavailable_reason,
                installed_version,
                source,
            });
        }
    }

    // Command Code used to be a pasted custom agent; it is a built-in row now,
    // so its saved custom configs are hidden while the catalog lists the row.
    let builtin_command_code = entries
        .iter()
        .any(|entry| entry.id == COMMAND_CODE_AGENT_ID && entry.source == EntrySource::Native);
    // Append custom (non-registry) persisted configs not already projected.
    for cfg in persisted {
        if cfg.id.is_empty() || cfg.id.starts_with(REGISTRY_PREFIX) {
            continue;
        }
        if builtin_command_code && is_legacy_command_code(cfg) {
            continue;
        }
        let cid = cfg
            .config_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg.id)
            .to_owned();
        if !seen_config_ids.insert(cid.clone()) {
            continue;
        }
        entries.push(SupportedEntry {
            id: cfg.id.clone(),
            config_id: cid,
            agent_name: cfg.name.clone(),
            version: String::new(),
            description: String::new(),
            config: Some(cfg.clone()),
            status: AgentStatus::Ready,
            installable: false,
            runtime_launcher: None,
            unavailable_reason: None,
            installed_version: None,
            source: EntrySource::Custom,
        });
    }

    entries
}

/// The catalog id of Trellis's built-in Command Code agent.
pub const COMMAND_CODE_AGENT_ID: &str = "command-code-acp";

const COMMAND_CODE_SHIMS: [&str; 5] = ["cmdc", "cmd", "command-code", "commandcode", "command_code"];

/// True for a saved custom agent that launches Command Code's CLI (`cmdc acp`).
#[must_use]
pub fn is_legacy_command_code(config: &StoredConfig) -> bool {
    if config.id.starts_with(REGISTRY_PREFIX) {
        return false;
    }
    let stem = config
        .command
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_lowercase();
    let stem = stem
        .strip_suffix(".exe")
        .or_else(|| stem.strip_suffix(".cmd"))
        .or_else(|| stem.strip_suffix(".bat"))
        .unwrap_or(&stem)
        .to_owned();
    COMMAND_CODE_SHIMS.contains(&stem.as_str())
        && config.args.iter().any(|arg| arg.eq_ignore_ascii_case("acp"))
}

fn entry_source(agent: &Value) -> EntrySource {
    match agent.get("source").and_then(Value::as_str) {
        Some("native") => EntrySource::Native,
        Some("registry") => EntrySource::Registry,
        Some("troupe") => EntrySource::Troupe,
        _ => EntrySource::Bundled,
    }
}

fn derive_host_config(id: &str, name: &str, agent: &Value) -> Option<StoredConfig> {
    let reg_id = registry_config_id(id);
    if let Some(installed) = agent.get("installed").filter(|v| v.is_object())
        && let Some(command) = installed.get("command").and_then(Value::as_str)
    {
        let args: Vec<String> = installed
            .get("args")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        return Some(StoredConfig {
            id: reg_id.clone(),
            config_id: Some(reg_id),
            name: name.to_owned(),
            template_id: Some(id.to_owned()),
            command: command.to_owned(),
            args,
            env: BTreeMap::new(),
            allow_terminal: false,
            icon: None,
            raw: Value::Null,
        });
    }
    if let Some(npx) = agent.pointer("/distribution/npx").filter(|v| v.is_object())
        && let Some(pkg) = npx.get("package").and_then(Value::as_str)
    {
        let mut args = vec!["-y".to_owned(), pkg.to_owned()];
        if let Some(extra) = npx.get("args").and_then(Value::as_array) {
            args.extend(extra.iter().filter_map(|v| v.as_str().map(str::to_owned)));
        }
        return Some(StoredConfig {
            id: reg_id.clone(),
            config_id: Some(reg_id),
            name: name.to_owned(),
            template_id: Some(id.to_owned()),
            command: "npx".to_owned(),
            args,
            env: BTreeMap::new(),
            allow_terminal: false,
            icon: None,
            raw: Value::Null,
        });
    }
    if let Some(uvx) = agent.pointer("/distribution/uvx").filter(|v| v.is_object())
        && let Some(pkg) = uvx.get("package").and_then(Value::as_str)
    {
        let mut args = vec![pkg.to_owned()];
        if let Some(extra) = uvx.get("args").and_then(Value::as_array) {
            args.extend(extra.iter().filter_map(|v| v.as_str().map(str::to_owned)));
        }
        return Some(StoredConfig {
            id: reg_id.clone(),
            config_id: Some(reg_id),
            name: name.to_owned(),
            template_id: Some(id.to_owned()),
            command: "uvx".to_owned(),
            args,
            env: BTreeMap::new(),
            allow_terminal: false,
            icon: None,
            raw: Value::Null,
        });
    }
    None
}
