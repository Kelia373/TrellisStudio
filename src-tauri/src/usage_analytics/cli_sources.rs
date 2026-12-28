//! Read-only aggregation of local CLI session logs.
//!
//! Three sources are supported:
//! - Claude Code: `~/.claude/projects/**/*.jsonl` assistant `usage`
//! - Codex: `~/.codex/sessions/**/*.jsonl` `token_count` events
//! - OpenCode: local OpenCode message store (`tokens` objects), when present
//!
//! Everything is best-effort and read-only. A missing directory, a file we
//! cannot open, or a malformed JSONL line is skipped with a debug log and
//! never aborts the rest of the aggregation. No network access happens here.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::BufReader;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{
    json_str, json_u64, ms_to_date_key, parse_timestamp_ms, project_name_from_cwd, read_jsonl_line,
    JsonlLine, RawSession, TokenCounts, UsagePoint, MAX_JSONL_LINE_BYTES,
};

/// Explicit CLI log roots. `None`/empty disables a source (tests pass temp
/// directories instead of touching the real user profile).
#[derive(Debug, Clone, Default)]
pub(crate) struct CliSourceRoots {
    pub claude_projects_dir: Option<PathBuf>,
    pub codex_sessions_dir: Option<PathBuf>,
    pub opencode_message_dirs: Vec<PathBuf>,
    pub commandcode_projects_dir: Option<PathBuf>,
}

/// Collect all CLI usage sessions. Sessions are grouped by
/// `(provider, session_id)` so multiple log lines/messages roll up into one
/// session contribution.
pub(crate) fn collect(roots: &CliSourceRoots) -> Vec<RawSession> {
    let mut sessions: HashMap<String, RawSession> = HashMap::new();
    if let Some(root) = roots.claude_projects_dir.as_deref() {
        collect_claude(root, &mut sessions);
    }
    if let Some(root) = roots.codex_sessions_dir.as_deref() {
        collect_codex(root, &mut sessions);
    }
    if !roots.opencode_message_dirs.is_empty() {
        collect_opencode(&roots.opencode_message_dirs, &mut sessions);
    }
    if let Some(root) = roots.commandcode_projects_dir.as_deref() {
        collect_commandcode(root, &mut sessions);
    }
    sessions.into_values().collect()
}

fn collect_claude(root: &Path, sessions: &mut HashMap<String, RawSession>) {
    if !root.is_dir() {
        log::debug!(
            "[usage-analytics] Claude projects directory unavailable: {}",
            root.display()
        );
        return;
    }
    let mut seen_message_ids: HashSet<String> = HashSet::new();
    for file in walk_files(root, &["jsonl"]) {
        let file_stem = file
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("claude-session")
            .to_string();
        let folder_project = claude_project_folder(&file, root);
        scan_jsonl(&file, |value| {
            let message = value.get("message").unwrap_or(value);
            let top_type = json_str(value, &["type"]);
            if let Some(kind) = top_type {
                if kind != "assistant" {
                    return;
                }
            }
            if let Some(role) = json_str(message, &["role"]) {
                if role != "assistant" {
                    return;
                }
            }
            let Some(usage) = message
                .get("usage")
                .or_else(|| value.get("usage"))
                .filter(|usage| usage.is_object())
            else {
                return;
            };
            let Some(timestamp_ms) = value
                .get("timestamp")
                .or_else(|| value.get("time"))
                .or_else(|| message.get("timestamp"))
                .or_else(|| value.get("createdAt"))
                .and_then(parse_timestamp_ms)
            else {
                log::debug!(
                    "[usage-analytics] skipping a Claude assistant line without a timestamp in {}",
                    file.display()
                );
                return;
            };
            let session_id = json_str(value, &["sessionId", "session_id"])
                .or_else(|| json_str(message, &["sessionId", "session_id"]))
                .unwrap_or(&file_stem)
                .to_string();
            // Claude Code can repeat a message snapshot; dedupe by message id
            // when the log carries one.
            if let Some(id) = json_str(message, &["id"]).or_else(|| json_str(value, &["uuid", "id"]))
            {
                if !seen_message_ids.insert(format!("{session_id}:{id}")) {
                    return;
                }
            }
            let model = json_str(message, &["model"])
                .or_else(|| json_str(value, &["model"]))
                .map(str::trim)
                .filter(|model| !model.is_empty())
                .unwrap_or("unknown");
            let project = json_str(value, &["cwd"])
                .or_else(|| json_str(message, &["cwd"]))
                .and_then(project_name_from_cwd)
                .unwrap_or_else(|| folder_project.clone());

            let input = json_u64(
                usage,
                &["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"],
            )
            .unwrap_or(0);
            let cache_creation = json_u64(
                usage,
                &["cache_creation_input_tokens", "cacheCreationInputTokens"],
            )
            .unwrap_or(0);
            let cached = json_u64(
                usage,
                &[
                    "cache_read_input_tokens",
                    "cacheReadInputTokens",
                    "cached_input_tokens",
                    "cachedInputTokens",
                ],
            )
            .unwrap_or(0);
            let output = json_u64(
                usage,
                &["output_tokens", "outputTokens", "completion_tokens", "completionTokens"],
            )
            .unwrap_or(0);
            // Anthropic's `input_tokens` excludes cache reads/creation; cache
            // writes are fresh input, cache reads are the cached bucket.
            let tokens = TokenCounts {
                cached,
                fresh_input: input.saturating_add(cache_creation),
                output,
                reasoning: 0,
            };
            if tokens.total() == 0 {
                return;
            }
            add_usage(
                sessions,
                "claude",
                "claude",
                "Claude Code",
                &session_id,
                Some(&project),
                &folder_project,
                timestamp_ms,
                model,
                tokens,
            );
        });
    }
}

fn collect_codex(root: &Path, sessions: &mut HashMap<String, RawSession>) {
    if !root.is_dir() {
        log::debug!(
            "[usage-analytics] Codex sessions directory unavailable: {}",
            root.display()
        );
        return;
    }
    for file in walk_files(root, &["jsonl"]) {
        let file_stem = file
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("codex-session")
            .to_string();
        let mut current_model = String::new();
        let mut current_project = String::new();
        let mut session_id = file_stem.clone();
        let mut last_total = TokenCounts::default();

        scan_jsonl(&file, |value| {
            let payload = value
                .get("payload")
                .filter(|payload| payload.is_object())
                .unwrap_or(value);

            if let Some(model) = json_str(value, &["model"]).or_else(|| json_str(payload, &["model"]))
            {
                let trimmed = model.trim();
                if !trimmed.is_empty() {
                    current_model = trimmed.to_string();
                }
            }
            if let Some(cwd) = json_str(value, &["cwd"]).or_else(|| json_str(payload, &["cwd"])) {
                if let Some(name) = project_name_from_cwd(cwd) {
                    current_project = name;
                }
            }

            let top_type = json_str(value, &["type"]).unwrap_or("");
            let payload_type = json_str(payload, &["type"]).unwrap_or("");
            if top_type == "session_meta" || payload_type == "session_meta" {
                if let Some(id) = json_str(payload, &["id", "session_id", "sessionId"])
                    .or_else(|| json_str(value, &["session_id", "sessionId", "id"]))
                {
                    if !id.trim().is_empty() {
                        session_id = id.trim().to_string();
                    }
                }
            }

            if top_type != "token_count" && payload_type != "token_count" {
                return;
            }
            let Some(timestamp_ms) = value
                .get("timestamp")
                .or_else(|| payload.get("timestamp"))
                .or_else(|| value.get("time"))
                .and_then(parse_timestamp_ms)
            else {
                log::debug!(
                    "[usage-analytics] skipping a Codex token_count line without a timestamp in {}",
                    file.display()
                );
                return;
            };

            let info = payload.get("info").filter(|info| info.is_object());
            let last_usage = info
                .and_then(|info| info.get("last_token_usage"))
                .or_else(|| payload.get("last_token_usage"))
                .or_else(|| value.get("last_token_usage"))
                .filter(|usage| usage.is_object());
            let total_usage = info
                .and_then(|info| info.get("total_token_usage"))
                .or_else(|| payload.get("total_token_usage"))
                .or_else(|| value.get("total_token_usage"))
                .filter(|usage| usage.is_object());
            let direct_usage = [info, Some(payload), Some(value)]
                .into_iter()
                .flatten()
                .find(|candidate| has_codex_token_fields(candidate));

            let tokens = if let Some(usage) = last_usage {
                parse_codex_tokens(usage)
            } else if let Some(usage) = total_usage {
                // Cumulative-only logs: add the delta against the previous
                // cumulative snapshot so repeated totals are not double-counted.
                let raw = parse_codex_tokens(usage);
                let delta = raw.saturating_sub(&last_total);
                last_total = raw;
                delta
            } else if let Some(usage) = direct_usage {
                parse_codex_tokens(usage)
            } else {
                return;
            };
            if tokens.total() == 0 {
                return;
            }

            let model = json_str(payload, &["model"])
                .or_else(|| json_str(value, &["model"]))
                .map(str::trim)
                .filter(|model| !model.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if current_model.is_empty() {
                        "unknown".to_string()
                    } else {
                        current_model.clone()
                    }
                });
            let event_session_id = json_str(payload, &["session_id", "sessionId"])
                .or_else(|| json_str(value, &["session_id", "sessionId"]))
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .unwrap_or(&session_id)
                .to_string();
            let project = if current_project.is_empty() {
                "Codex".to_string()
            } else {
                current_project.clone()
            };
            add_usage(
                sessions,
                "codex",
                "codex",
                "Codex",
                &event_session_id,
                Some(&project),
                "Codex",
                timestamp_ms,
                &model,
                tokens,
            );
        });
    }
}

fn has_codex_token_fields(value: &Value) -> bool {
    json_u64(
        value,
        &["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"],
    )
    .is_some()
        || json_u64(
            value,
            &["output_tokens", "outputTokens", "completion_tokens", "completionTokens"],
        )
        .is_some()
        || json_u64(
            value,
            &["cached_input_tokens", "cachedInputTokens", "cache_read_input_tokens"],
        )
        .is_some()
}

fn parse_codex_tokens(value: &Value) -> TokenCounts {
    let input = json_u64(
        value,
        &["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"],
    )
    .unwrap_or(0);
    let cached_raw = json_u64(
        value,
        &[
            "cached_input_tokens",
            "cachedInputTokens",
            "cache_read_input_tokens",
            "cacheReadInputTokens",
        ],
    )
    .unwrap_or(0);
    let output_total = json_u64(
        value,
        &["output_tokens", "outputTokens", "completion_tokens", "completionTokens"],
    )
    .unwrap_or(0);
    let reasoning = json_u64(
        value,
        &[
            "reasoning_output_tokens",
            "reasoningOutputTokens",
            "reasoning_tokens",
            "reasoningTokens",
        ],
    )
    .unwrap_or(0)
    .min(output_total);
    // Codex/OpenAI `input_tokens` is the total prompt size and INCLUDES the
    // cached subset (verified against real rollout files). Subtract it once.
    // If a malformed/proxy log reports more cached tokens than input, its
    // input field cannot be the inclusive total; treat it as uncached input
    // instead of clamping to zero (which would fabricate a 100% hit rate).
    let (cached, fresh_input) = if cached_raw <= input {
        (cached_raw, input.saturating_sub(cached_raw))
    } else {
        (cached_raw, input)
    };
    // Codex's `output_tokens` includes reasoning tokens. Split them into the
    // separate `output` and `reasoning` buckets so the total is not inflated.
    TokenCounts {
        cached,
        fresh_input,
        output: output_total.saturating_sub(reasoning),
        reasoning,
    }
}

fn collect_opencode(roots: &[PathBuf], sessions: &mut HashMap<String, RawSession>) {
    for root in roots {
        if !root.is_dir() {
            log::debug!(
                "[usage-analytics] OpenCode message directory unavailable: {}",
                root.display()
            );
            continue;
        }
        for file in walk_files(root, &["json"]) {
            let bytes = match fs::read(&file) {
                Ok(bytes) => bytes,
                Err(error) => {
                    log::debug!(
                        "[usage-analytics] skipping unreadable OpenCode file {}: {error}",
                        file.display()
                    );
                    continue;
                }
            };
            if bytes.len() > 16 * 1024 * 1024 {
                log::debug!(
                    "[usage-analytics] skipping oversized OpenCode file {}",
                    file.display()
                );
                continue;
            }
            let parsed: Value = match serde_json::from_slice(&bytes) {
                Ok(value) => value,
                Err(error) => {
                    log::debug!(
                        "[usage-analytics] skipping malformed OpenCode JSON {}: {error}",
                        file.display()
                    );
                    continue;
                }
            };
            let items: Vec<&Value> = match &parsed {
                Value::Array(items) => items.iter().collect(),
                Value::Object(_) => vec![&parsed],
                _ => continue,
            };
            for message in items {
                if json_str(message, &["role"]).is_some_and(|role| role != "assistant") {
                    continue;
                }
                if json_str(message, &["type"]).is_some_and(|kind| kind == "user") {
                    continue;
                }
                let Some(token_obj) = message.get("tokens").filter(|tokens| tokens.is_object())
                else {
                    continue;
                };
                let input = json_u64(token_obj, &["input", "input_tokens", "inputTokens"])
                    .unwrap_or(0);
                let output = json_u64(token_obj, &["output", "output_tokens", "outputTokens"])
                    .unwrap_or(0);
                let reasoning = json_u64(
                    token_obj,
                    &["reasoning", "reasoning_tokens", "reasoningTokens"],
                )
                .unwrap_or(0);
                let cache = token_obj.get("cache");
                let cached = cache
                    .and_then(|cache| json_u64(cache, &["read"]))
                    .or_else(|| json_u64(token_obj, &["cacheRead", "cached_input_tokens"]))
                    .unwrap_or(0);
                let cache_write = cache
                    .and_then(|cache| json_u64(cache, &["write"]))
                    .unwrap_or(0);
                let tokens = TokenCounts {
                    cached,
                    fresh_input: input.saturating_add(cache_write),
                    output,
                    reasoning,
                };
                if tokens.total() == 0 {
                    continue;
                }
                let timestamp_ms = message
                    .get("time")
                    .and_then(|time| {
                        if time.is_object() {
                            time.get("created").or_else(|| time.get("completed"))
                        } else {
                            Some(time)
                        }
                    })
                    .or_else(|| message.get("timestamp"))
                    .or_else(|| message.get("createdAt"))
                    .and_then(parse_timestamp_ms);
                let Some(timestamp_ms) = timestamp_ms else {
                    log::debug!(
                        "[usage-analytics] skipping OpenCode message without a timestamp in {}",
                        file.display()
                    );
                    continue;
                };
                let model = json_str(message, &["modelID", "modelId", "model_id"])
                    .or_else(|| {
                        message.get("model").and_then(|model| {
                            model
                                .as_str()
                                .or_else(|| model.get("id").and_then(Value::as_str))
                        })
                    })
                    .map(str::trim)
                    .filter(|model| !model.is_empty())
                    .unwrap_or("unknown");
                let session_id = json_str(message, &["sessionID", "sessionId", "session_id"])
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        file.parent()
                            .and_then(Path::file_name)
                            .and_then(|name| name.to_str())
                            .filter(|name| *name != "message" && *name != "messages")
                            .map(str::to_string)
                    })
                    .unwrap_or_else(|| {
                        file.file_stem()
                            .and_then(|name| name.to_str())
                            .unwrap_or("opencode-session")
                            .to_string()
                    });
                let project = json_str(message, &["cwd"])
                    .or_else(|| {
                        message
                            .get("path")
                            .and_then(|path| path.get("cwd"))
                            .and_then(Value::as_str)
                    })
                    .and_then(project_name_from_cwd)
                    .unwrap_or_else(|| "OpenCode".to_string());
                add_usage(
                    sessions,
                    "opencode",
                    "opencode",
                    "OpenCode",
                    &session_id,
                    Some(&project),
                    "OpenCode",
                    timestamp_ms,
                    model,
                    tokens,
                );
            }
        }
    }
}

fn collect_commandcode(root: &Path, sessions: &mut HashMap<String, RawSession>) {
    if !root.is_dir() {
        log::debug!(
            "[usage-analytics] Command Code projects directory unavailable: {}",
            root.display()
        );
        return;
    }
    for file in walk_files(root, &["jsonl"]) {
        let file_stem = file
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("commandcode-session")
            .to_string();
        let mut session_id = file_stem;
        let mut current_project = String::new();
        let mut current_model = String::new();
        scan_jsonl(&file, |value| {
            let record_type = json_str(value, &["type"]).unwrap_or("");
            if record_type == "session" {
                if let Some(id) = json_str(value, &["id"]) {
                    let trimmed = id.trim();
                    if !trimmed.is_empty() {
                        session_id = trimmed.to_string();
                    }
                }
                if let Some(cwd) = json_str(value, &["cwd"]).and_then(project_name_from_cwd) {
                    current_project = cwd;
                }
                return;
            }
            if !record_type.is_empty() && record_type != "message" {
                return;
            }
            let message = value.get("message").unwrap_or(value);
            if json_str(message, &["role"]) != Some("assistant") {
                return;
            }
            let Some(usage) = value
                .get("usage")
                .or_else(|| message.get("usage"))
                .filter(|usage| usage.is_object())
            else {
                return;
            };
            let Some(timestamp_ms) = value
                .get("timestamp")
                .or_else(|| message.get("timestamp"))
                .or_else(|| value.get("createdAt"))
                .and_then(parse_timestamp_ms)
            else {
                log::debug!(
                    "[usage-analytics] skipping a Command Code assistant line without a timestamp in {}",
                    file.display()
                );
                return;
            };
            if let Some(cwd) = json_str(value, &["cwd"])
                .or_else(|| json_str(message, &["cwd"]))
                .and_then(project_name_from_cwd)
            {
                current_project = cwd;
            }
            if let Some(model) = json_str(value, &["model"]).or_else(|| json_str(message, &["model"])) {
                let trimmed = model.trim();
                if !trimmed.is_empty() {
                    current_model = trimmed.to_string();
                }
            }
            let tokens = parse_commandcode_tokens(usage);
            if tokens.total() == 0 {
                return;
            }
            let model = if current_model.is_empty() {
                "unknown"
            } else {
                current_model.as_str()
            };
            let project = if current_project.is_empty() {
                "Command Code"
            } else {
                current_project.as_str()
            };
            add_usage(
                sessions,
                "command-code",
                "command-code",
                "Command Code",
                &session_id,
                Some(project),
                "Command Code",
                timestamp_ms,
                model,
                tokens,
            );
        });
    }
}

fn parse_commandcode_tokens(usage: &Value) -> TokenCounts {
    let input = json_u64(
        usage,
        &[
            "inputTokens",
            "input_tokens",
            "promptTokens",
            "prompt_tokens",
        ],
    )
    .unwrap_or(0);
    let cached_read = json_u64(
        usage,
        &[
            "cacheReadTokens",
            "cache_read_tokens",
            "cache_read_input_tokens",
            "cacheReadInputTokens",
            "cached_input_tokens",
            "cachedInputTokens",
        ],
    )
    .unwrap_or(0);
    let cached_write = json_u64(
        usage,
        &[
            "cacheWriteTokens",
            "cache_write_tokens",
            "cache_creation_input_tokens",
            "cacheCreationInputTokens",
        ],
    )
    .unwrap_or(0);
    let output = json_u64(
        usage,
        &["outputTokens", "output_tokens", "completionTokens", "completion_tokens"],
    )
    .unwrap_or(0);
    let reasoning = json_u64(
        usage,
        &[
            "reasoningTokens",
            "reasoning_tokens",
            "reasoningOutputTokens",
            "reasoning_output_tokens",
            "thoughtTokens",
            "thought_tokens",
        ],
    )
    .unwrap_or(0)
    .min(output);
    // Command Code's usage uses `inputTokens` as the inclusive prompt total
    // (real log sample: inputTokens 123182, cacheReadTokens 102144). Cache
    // writes stay fresh-input billed; cache reads are the cached bucket.
    // When cache reads exceed the reported input, the input field is the
    // uncached side instead — never clamp fresh input to zero.
    let (cached, fresh_input) = if cached_read <= input {
        (cached_read, input.saturating_sub(cached_read))
    } else {
        (cached_read, input.saturating_add(cached_write))
    };
    TokenCounts {
        cached,
        fresh_input,
        output: output.saturating_sub(reasoning),
        reasoning,
    }
}

/// Roll one usage event into its `(account, session)` contribution.
#[allow(clippy::too_many_arguments)]
fn add_usage(
    sessions: &mut HashMap<String, RawSession>,
    account_id: &str,
    provider: &str,
    account_label: &str,
    session_id: &str,
    project: Option<&str>,
    fallback_project: &str,
    timestamp_ms: u64,
    model_id: &str,
    tokens: TokenCounts,
) {
    let date = ms_to_date_key(timestamp_ms);
    let key = format!("{account_id}\0{session_id}");
    let point = UsagePoint {
        timestamp_ms,
        model_id: model_id.to_string(),
        tokens,
    };
    if let Some(session) = sessions.get_mut(&key) {
        session.started_at_ms = session.started_at_ms.min(timestamp_ms);
        session.last_activity_at_ms = session.last_activity_at_ms.max(timestamp_ms);
        session.turns = session.turns.saturating_add(1);
        session.turn_timestamps_ms.push(timestamp_ms);
        session.activity_timestamps_ms.push(timestamp_ms);
        if session.project_name == fallback_project {
            if let Some(project) = project.filter(|project| !project.is_empty()) {
                session.project_name = project.to_string();
            }
        }
        if let Some(date) = date {
            session.active_dates.insert(date);
        }
        session.usage.push(point);
        return;
    }
    let mut active_dates = BTreeSet::new();
    if let Some(date) = date {
        active_dates.insert(date);
    }
    sessions.insert(
        key,
        RawSession {
            account_id: account_id.to_string(),
            provider: provider.to_string(),
            account_label: account_label.to_string(),
            session_id: session_id.to_string(),
            project_name: project
                .filter(|project| !project.is_empty())
                .unwrap_or(fallback_project)
                .to_string(),
            started_at_ms: timestamp_ms,
            last_activity_at_ms: timestamp_ms,
            turns: 1,
            turn_timestamps_ms: vec![timestamp_ms],
            activity_timestamps_ms: vec![timestamp_ms],
            estimated: false,
            active_dates,
            usage: vec![point],
        },
    );
}

fn claude_project_folder(file: &Path, root: &Path) -> String {
    if let Ok(relative) = file.strip_prefix(root) {
        if relative.components().count() > 1 {
            if let Some(first) = relative.components().next() {
                let name = first.as_os_str().to_string_lossy();
                if !name.is_empty() && name != "." && name != ".." {
                    return name.into_owned();
                }
            }
        }
    }
    "Claude Code".to_string()
}

/// Recursive file walk with extension filter. Errors and symlinks are skipped.
fn walk_files(root: &Path, extensions: &[&str]) -> Vec<PathBuf> {
    fn visit(dir: &Path, extensions: &[&str], depth: usize, out: &mut Vec<PathBuf>) {
        if depth > 16 {
            return;
        }
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(error) => {
                log::debug!(
                    "[usage-analytics] cannot list {}: {error}",
                    dir.display()
                );
                return;
            }
        };
        for entry in entries.flatten() {
            let file_type = match entry.file_type() {
                Ok(file_type) => file_type,
                Err(error) => {
                    log::debug!(
                        "[usage-analytics] cannot stat {}: {error}",
                        entry.path().display()
                    );
                    continue;
                }
            };
            // Do not follow symlinks: logs are local files, and a symlink loop
            // must never hang the scanner.
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() {
                visit(&path, extensions, depth + 1, out);
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            if let Some(ext) = path.extension().and_then(|ext| ext.to_str()) {
                let ext = ext.to_ascii_lowercase();
                if extensions.iter().any(|wanted| *wanted == ext) {
                    out.push(path);
                }
            }
        }
    }

    let mut files = Vec::new();
    if root.is_dir() {
        visit(root, extensions, 0, &mut files);
    }
    files.sort();
    files
}

/// Read a JSONL file line by line, skipping malformed lines without failing.
fn scan_jsonl(path: &Path, mut on_value: impl FnMut(&Value)) {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) => {
            log::debug!(
                "[usage-analytics] skipping unreadable JSONL file {}: {error}",
                path.display()
            );
            return;
        }
    };
    let mut reader = BufReader::new(file);
    let mut buffer = Vec::new();
    let mut malformed = 0usize;
    loop {
        match read_jsonl_line(&mut reader, &mut buffer, MAX_JSONL_LINE_BYTES) {
            Ok(JsonlLine::Eof) => break,
            Ok(JsonlLine::TooLong) => {
                malformed += 1;
            }
            Ok(JsonlLine::Line) => {
                let mut line: &[u8] = &buffer;
                if let Some(stripped) = line.strip_suffix(b"\n") {
                    line = stripped;
                }
                if let Some(stripped) = line.strip_suffix(b"\r") {
                    line = stripped;
                }
                if line.iter().all(|byte| byte.is_ascii_whitespace()) {
                    continue;
                }
                match serde_json::from_slice::<Value>(line) {
                    Ok(value) => on_value(&value),
                    Err(_) => malformed += 1,
                }
            }
            Err(error) => {
                log::debug!(
                    "[usage-analytics] stopped reading {} early: {error}",
                    path.display()
                );
                break;
            }
        }
    }
    if malformed > 0 {
        log::debug!(
            "[usage-analytics] skipped {malformed} malformed JSONL line(s) in {}",
            path.display()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "trellis-usage-cli-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn claude_jsonl_parses_usage_cache_and_skips_bad_lines() {
        let root = temp_dir("claude");
        let project_dir = root.join("projects").join("-work-Demo");
        fs::create_dir_all(&project_dir).unwrap();
        let lines = [
            json!({
                "type": "assistant",
                "timestamp": "2026-01-01T10:00:00Z",
                "sessionId": "sess-claude",
                "cwd": "/work/Demo",
                "message": {
                    "id": "msg-1",
                    "role": "assistant",
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": 100,
                        "output_tokens": 50,
                        "cache_read_input_tokens": 200,
                        "cache_creation_input_tokens": 10
                    }
                }
            })
            .to_string(),
            "{ this line is broken".to_string(),
            json!({
                "type": "user",
                "timestamp": "2026-01-01T10:00:30Z",
                "sessionId": "sess-claude",
                "message": {"role": "user", "content": "hello"}
            })
            .to_string(),
            json!({
                "type": "assistant",
                "timestamp": "2026-01-01T10:01:00Z",
                "sessionId": "sess-claude",
                "cwd": "/work/Demo",
                "message": {
                    "id": "msg-2",
                    "role": "assistant",
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": 20,
                        "output_tokens": 5,
                        "cache_read_input_tokens": 0,
                        "cache_creation_input_tokens": 0
                    }
                }
            })
            .to_string(),
            // Repeated snapshot of msg-1 must not double count.
            json!({
                "type": "assistant",
                "timestamp": "2026-01-01T10:01:10Z",
                "sessionId": "sess-claude",
                "cwd": "/work/Demo",
                "message": {
                    "id": "msg-1",
                    "role": "assistant",
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": 100,
                        "output_tokens": 50,
                        "cache_read_input_tokens": 200,
                        "cache_creation_input_tokens": 10
                    }
                }
            })
            .to_string(),
        ];
        fs::write(project_dir.join("sess-claude.jsonl"), lines.join("\n")).unwrap();

        let roots = CliSourceRoots {
            claude_projects_dir: Some(root.join("projects")),
            ..Default::default()
        };
        let sessions = collect(&roots);
        assert_eq!(sessions.len(), 1);
        let session = &sessions[0];
        assert_eq!(session.account_id, "claude");
        assert_eq!(session.provider, "claude");
        assert_eq!(session.session_id, "sess-claude");
        assert_eq!(session.turns, 2);
        assert_eq!(session.project_name, "Demo");
        assert!(!session.estimated);
        assert_eq!(session.usage.len(), 2);

        let mut totals = TokenCounts::default();
        for point in &session.usage {
            assert_eq!(point.model_id, "claude-sonnet-4-5");
            totals.add_assign(&point.tokens);
        }
        assert_eq!(totals.cached, 200);
        assert_eq!(totals.fresh_input, 130);
        assert_eq!(totals.output, 55);
        assert_eq!(totals.reasoning, 0);
        assert_eq!(totals.total(), 385);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn codex_token_count_events_parse_cache_reasoning_and_skip_bad_lines() {
        let root = temp_dir("codex");
        let sessions_dir = root.join("sessions").join("2026").join("01");
        fs::create_dir_all(&sessions_dir).unwrap();
        let lines = [
            json!({
                "timestamp": "2026-01-01T10:00:00Z",
                "type": "session_meta",
                "payload": {"id": "sess-codex", "cwd": "/work/CodexProject"}
            })
            .to_string(),
            json!({
                "timestamp": "2026-01-01T10:00:01Z",
                "type": "turn_context",
                "payload": {"model": "gpt-5-codex", "cwd": "/work/CodexProject"}
            })
            .to_string(),
            json!({
                "timestamp": "2026-01-01T10:01:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "last_token_usage": {
                            "input_tokens": 1000,
                            "cached_input_tokens": 400,
                            "output_tokens": 200,
                            "reasoning_output_tokens": 50,
                            "total_tokens": 1200
                        }
                    }
                }
            })
            .to_string(),
            "not-json-at-all".to_string(),
            json!({
                "timestamp": "2026-01-01T10:02:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "last_token_usage": {
                            "input_tokens": 100,
                            "cached_input_tokens": 0,
                            "output_tokens": 20,
                            "reasoning_output_tokens": 0
                        }
                    }
                }
            })
            .to_string(),
        ];
        fs::write(sessions_dir.join("rollout-sess-codex.jsonl"), lines.join("\n")).unwrap();

        let roots = CliSourceRoots {
            codex_sessions_dir: Some(root.join("sessions")),
            ..Default::default()
        };
        let sessions = collect(&roots);
        assert_eq!(sessions.len(), 1);
        let session = &sessions[0];
        assert_eq!(session.account_id, "codex");
        assert_eq!(session.provider, "codex");
        assert_eq!(session.session_id, "sess-codex");
        assert_eq!(session.turns, 2);
        assert_eq!(session.project_name, "CodexProject");
        assert_eq!(session.usage.len(), 2);

        let mut totals = TokenCounts::default();
        for point in &session.usage {
            assert_eq!(point.model_id, "gpt-5-codex");
            totals.add_assign(&point.tokens);
        }
        assert_eq!(totals.cached, 400);
        assert_eq!(totals.fresh_input, 700);
        assert_eq!(totals.output, 170);
        assert_eq!(totals.reasoning, 50);
        assert_eq!(totals.total(), 1320);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn missing_roots_and_corrupt_files_do_not_block_collection() {
        let root = temp_dir("corrupt");
        let broken_dir = root.join("broken");
        fs::create_dir_all(&broken_dir).unwrap();
        fs::write(broken_dir.join("bad.jsonl"), b"{broken\n").unwrap();
        fs::create_dir_all(root.join("claude").join("proj")).unwrap();
        fs::write(root.join("claude").join("proj").join("bad.jsonl"), b"{broken\n").unwrap();

        let roots = CliSourceRoots {
            claude_projects_dir: Some(root.join("claude")),
            codex_sessions_dir: Some(root.join("does-not-exist")),
            opencode_message_dirs: vec![root.join("also-missing")],
            ..Default::default()
        };
        assert!(collect(&roots).is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn opencode_message_json_tokens_are_parsed_when_present() {
        let root = temp_dir("opencode");
        let session_dir = root.join("storage").join("message").join("opencode-session-1");
        fs::create_dir_all(&session_dir).unwrap();
        let message = json!({
            "id": "msg-1",
            "role": "assistant",
            "sessionID": "opencode-session-1",
            "modelID": "claude-sonnet-4-5",
            "time": {"created": 1767261600000_u64},
            "tokens": {
                "input": 100,
                "output": 30,
                "reasoning": 10,
                "cache": {"read": 50, "write": 5}
            }
        });
        fs::write(
            session_dir.join("msg-1.json"),
            serde_json::to_vec(&message).unwrap(),
        )
        .unwrap();
        let roots = CliSourceRoots {
            opencode_message_dirs: vec![root.join("storage").join("message")],
            ..Default::default()
        };
        let sessions = collect(&roots);
        assert_eq!(sessions.len(), 1);
        let totals = sessions[0].usage[0].tokens;
        assert_eq!(totals.cached, 50);
        assert_eq!(totals.fresh_input, 105);
        assert_eq!(totals.output, 30);
        assert_eq!(totals.reasoning, 10);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn commandcode_real_message_usage_treats_input_tokens_as_inclusive_cache_total() {
        let root = temp_dir("commandcode");
        let project_dir = root.join("projects").join("e-project-demo");
        fs::create_dir_all(&project_dir).unwrap();
        let lines = [
            json!({
                "type": "session",
                "version": 3,
                "id": "cc-session-1",
                "timestamp": "2026-12-10T00:30:51.892Z",
                "cwd": "E:\\Project\\TrellisStudio"
            })
            .to_string(),
            json!({
                "type": "message",
                "id": "a1",
                "timestamp": "2026-12-10T00:31:51.528Z",
                "message": {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
                "usage": {
                    "inputTokens": 123182,
                    "outputTokens": 373,
                    "cacheReadTokens": 102144,
                    "cacheWriteTokens": 0,
                    "costUsd": 0.003685932
                },
                "model": "deepseek/deepseek-v4.1-flash"
            })
            .to_string(),
            json!({
                "type": "message",
                "id": "u1",
                "timestamp": "2026-12-10T00:32:00.000Z",
                "message": {"role": "user", "content": "hi"}
            })
            .to_string(),
        ];
        fs::write(project_dir.join("cc-session-1.jsonl"), lines.join("\n")).unwrap();
        let roots = CliSourceRoots {
            commandcode_projects_dir: Some(root.join("projects")),
            ..Default::default()
        };
        let sessions = collect(&roots);
        assert_eq!(sessions.len(), 1);
        let session = &sessions[0];
        assert_eq!(session.account_id, "command-code");
        assert_eq!(session.provider, "command-code");
        assert_eq!(session.session_id, "cc-session-1");
        assert_eq!(session.project_name, "TrellisStudio");
        let tokens = session.usage[0].tokens;
        assert_eq!(tokens.cached, 102_144);
        assert_eq!(tokens.fresh_input, 21_038);
        assert_eq!(tokens.output, 373);
        assert_eq!(tokens.total(), 123_555);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn codex_cached_greater_than_input_does_not_zero_fresh_input() {
        // Defensive: a proxy/custom log that reports input as the uncached side
        // must not clamp fresh input to zero and fabricate 100% cache hits.
        let tokens = parse_codex_tokens(&json!({
            "input_tokens": 500,
            "cached_input_tokens": 900,
            "output_tokens": 10
        }));
        assert_eq!(tokens.cached, 900);
        assert_eq!(tokens.fresh_input, 500);
        assert_eq!(tokens.total(), 1_410);
    }

    #[test]
    fn claude_real_usage_with_huge_cache_read_keeps_small_fresh_input() {
        // Real Anthropic shape: input_tokens excludes cache reads/creation.
        let root = temp_dir("claude-huge-cache");
        let project_dir = root.join("projects").join("-work-Demo");
        fs::create_dir_all(&project_dir).unwrap();
        let line = json!({
            "type": "assistant",
            "timestamp": "2026-01-01T10:00:00Z",
            "sessionId": "sess-claude-cache",
            "message": {
                "id": "msg-cache",
                "role": "assistant",
                "model": "claude-sonnet-4-5",
                "usage": {
                    "input_tokens": 3,
                    "output_tokens": 120,
                    "cache_read_input_tokens": 120_000,
                    "cache_creation_input_tokens": 0
                }
            }
        });
        fs::write(
            project_dir.join("sess-claude-cache.jsonl"),
            line.to_string(),
        )
        .unwrap();
        let roots = CliSourceRoots {
            claude_projects_dir: Some(root.join("projects")),
            ..Default::default()
        };
        let sessions = collect(&roots);
        let tokens = sessions[0].usage[0].tokens;
        assert_eq!(tokens.cached, 120_000);
        assert_eq!(tokens.fresh_input, 3, "input_tokens must not absorb cache reads");
        let rate = tokens.cached as f64 / (tokens.cached + tokens.fresh_input) as f64;
        assert!(rate < 1.0, "rate is 99.9975%, not exactly 1.0");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_giant_jsonl_line_is_skipped_and_later_lines_still_parse() {
        let root = temp_dir("giant-line");
        let file = root.join("giant.jsonl");
        let mut bytes = vec![b'x'; MAX_JSONL_LINE_BYTES + 32];
        bytes.push(b'\n');
        bytes.extend_from_slice(br#"{"ok":true}"#);
        bytes.push(b'\n');
        fs::write(&file, bytes).unwrap();
        let mut values = 0usize;
        scan_jsonl(&file, |_| values += 1);
        assert_eq!(values, 1, "the oversized line is skipped, the next one is read");
        let _ = fs::remove_dir_all(root);
    }
}
