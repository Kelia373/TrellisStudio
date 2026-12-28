//! Data source A — Trellis' own persisted ACP sessions.
//!
//! Reads `<sessions_dir>/<storage_key>/metadata.json` and `messages.jsonl`
//! read-only. Every session contributes one slice: account/provider, project,
//! turns, working span, and token usage. `usage_update` records are preferred
//! as real usage; sessions without one fall back to a lightweight CJK/English
//! text estimate and are marked `estimated: true`.

use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::io::BufReader;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;

use super::{
    json_str, json_u64, ms_to_date_key, project_name_from_cwd, read_jsonl_line, JsonlLine,
    RawSession, TokenCounts, UsagePoint, MAX_JSONL_LINE_BYTES,
};

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StoredMetadata {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    stable_agent_namespace: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    created_at: Option<u64>,
    #[serde(default)]
    last_activity_at: Option<u64>,
    #[serde(default)]
    model_id: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    bot_slug: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRecord {
    #[serde(rename = "type")]
    type_: String,
    #[serde(default)]
    recorded_at: u64,
    #[serde(default)]
    payload: Value,
}

#[derive(Debug, Default, Clone, Copy)]
struct TextEstimate {
    cjk_chars: u64,
    other_chars: u64,
}

impl TextEstimate {
    fn add_str(&mut self, text: &str) {
        for ch in text.chars() {
            if is_cjk(ch) {
                self.cjk_chars = self.cjk_chars.saturating_add(1);
            } else if !ch.is_whitespace() {
                self.other_chars = self.other_chars.saturating_add(1);
            }
        }
    }

    fn tokens(&self) -> u64 {
        self.cjk_chars
            .saturating_add(self.other_chars.saturating_add(3) / 4)
    }
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30FF   // Hiragana / Katakana
            | 0x3400..=0x4DBF // CJK Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xAC00..=0xD7AF // Hangul
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
    )
}

fn add_content_text(value: &Value, estimate: &mut TextEstimate) {
    match value {
        Value::String(text) => estimate.add_str(text),
        Value::Array(items) => {
            for item in items {
                add_content_text(item, estimate);
            }
        }
        Value::Object(map) => {
            if let Some(Value::String(text)) = map.get("text") {
                estimate.add_str(text);
            } else if let Some(content) = map.get("content") {
                add_content_text(content, estimate);
            }
        }
        _ => {}
    }
}

/// Collect all sessions under `sessions_dir`. Missing directories, corrupt
/// metadata/logs, and unreadable entries are skipped with debug logs.
pub(crate) fn collect(sessions_dir: &Path) -> Vec<RawSession> {
    if !sessions_dir.is_dir() {
        log::debug!(
            "[usage-analytics] Trellis sessions directory unavailable: {}",
            sessions_dir.display()
        );
        return Vec::new();
    }
    let mut dirs: Vec<PathBuf> = match fs::read_dir(sessions_dir) {
        Ok(entries) => entries
            .flatten()
            .filter_map(|entry| {
                entry
                    .file_type()
                    .ok()
                    .filter(|file_type| file_type.is_dir())
                    .map(|_| entry.path())
            })
            .collect(),
        Err(error) => {
            log::debug!(
                "[usage-analytics] cannot list Trellis sessions directory {}: {error}",
                sessions_dir.display()
            );
            return Vec::new();
        }
    };
    dirs.sort();
    dirs.into_iter()
        .filter_map(|dir| collect_one(&dir))
        .collect()
}

fn collect_one(dir: &Path) -> Option<RawSession> {
    let metadata_path = dir.join("metadata.json");
    let metadata_bytes = match fs::read(&metadata_path) {
        Ok(bytes) => bytes,
        Err(error) => {
            log::debug!(
                "[usage-analytics] skipping session without readable metadata {}: {error}",
                metadata_path.display()
            );
            return None;
        }
    };
    let meta: StoredMetadata = match serde_json::from_slice(&metadata_bytes) {
        Ok(meta) => meta,
        Err(error) => {
            log::debug!(
                "[usage-analytics] skipping session with malformed metadata {}: {error}",
                metadata_path.display()
            );
            return None;
        }
    };
    let dir_stem = dir
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("unknown")
        .to_string();
    let session_id = meta
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(&dir_stem)
        .to_string();
    let (account_id, provider, account_label) = resolve_account(&meta);
    let project_name = resolve_project_name(&meta);
    let meta_model = meta
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .unwrap_or("unknown")
        .to_string();

    let mut active_dates = BTreeSet::new();
    let mut created_at = meta.created_at.unwrap_or(0);
    let mut last_activity = meta.last_activity_at.unwrap_or(0);
    if let Some(date) = ms_to_date_key(created_at) {
        active_dates.insert(date);
    }
    if let Some(date) = ms_to_date_key(last_activity) {
        active_dates.insert(date);
    }

    let mut input_estimate = TextEstimate::default();
    let mut output_estimate = TextEstimate::default();
    let mut thought_estimate = TextEstimate::default();
    let mut prompt_turns = 0u64;
    let mut prompt_turn_ids: HashSet<String> = HashSet::new();
    let mut complete_turn_ids: HashSet<String> = HashSet::new();
    let mut usage_points: Vec<UsagePoint> = Vec::new();
    let mut complete_usage_points: Vec<UsagePoint> = Vec::new();
    let mut usage_update_points: Vec<UsagePoint> = Vec::new();
    let mut complete_usage_turn_ids: HashSet<String> = HashSet::new();
    let mut complete_turn_timestamps: Vec<(Option<String>, u64)> = Vec::new();
    let mut turn_timestamps: Vec<u64> = Vec::new();
    let mut activity_timestamps: Vec<u64> = Vec::new();
    let mut min_record_ts = 0u64;
    let mut max_record_ts = 0u64;

    let messages_path = dir.join("messages.jsonl");
    if messages_path.is_file() {
        scan_records(&messages_path, |record| {
            let recorded_at = record.recorded_at;
            if recorded_at > 0 {
                if min_record_ts == 0 || recorded_at < min_record_ts {
                    min_record_ts = recorded_at;
                }
                if recorded_at > max_record_ts {
                    max_record_ts = recorded_at;
                }
                if let Some(date) = ms_to_date_key(recorded_at) {
                    active_dates.insert(date);
                }
                activity_timestamps.push(recorded_at);
            }
            let event_at = if recorded_at > 0 {
                recorded_at
            } else if last_activity > 0 {
                last_activity
            } else {
                created_at
            };
            let payload = &record.payload;
            let event_model = || {
                json_str(payload, &["model", "modelId", "model_id"])
                    .map(str::trim)
                    .filter(|model| !model.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| meta_model.clone())
            };
            match record.type_.as_str() {
                "user_prompt" => {
                    if let Some(turn_id) = json_str(payload, &["turnId", "turn_id"])
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                    {
                        if prompt_turn_ids.insert(turn_id.to_string()) {
                            prompt_turns = prompt_turns.saturating_add(1);
                            turn_timestamps.push(event_at);
                        }
                    } else {
                        prompt_turns = prompt_turns.saturating_add(1);
                        turn_timestamps.push(event_at);
                    }
                    if let Some(content) = payload.get("content") {
                        add_content_text(content, &mut input_estimate);
                    }
                    if let Some(Value::String(text)) = payload.get("text") {
                        input_estimate.add_str(text);
                    }
                }
                "prompt_complete" => {
                    let turn_id = json_str(payload, &["turnId", "turn_id"])
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .map(str::to_string);
                    if let Some(turn_id) = turn_id.as_deref() {
                        complete_turn_ids.insert(turn_id.to_string());
                    }
                    complete_turn_timestamps.push((turn_id.clone(), event_at));
                    let first_usage_for_turn = match turn_id.as_deref() {
                        Some(turn_id) => complete_usage_turn_ids.insert(turn_id.to_string()),
                        None => true,
                    };
                    if first_usage_for_turn {
                        if let Some(tokens) = extract_usage_tokens(payload) {
                            complete_usage_points.push(UsagePoint {
                                timestamp_ms: event_at,
                                model_id: event_model(),
                                tokens,
                            });
                        }
                    }
                }
                "message_chunk" => {
                    let role = json_str(payload, &["role"]).unwrap_or("agent");
                    let content = payload.get("content").unwrap_or(&Value::Null);
                    let is_thought = role == "thought"
                        || content.get("type").and_then(Value::as_str) == Some("thinking");
                    if is_thought {
                        add_content_text(content, &mut thought_estimate);
                    } else if role == "user" {
                        add_content_text(content, &mut input_estimate);
                    } else {
                        add_content_text(content, &mut output_estimate);
                    }
                }
                "usage_update" | "usageUpdate" => {
                    if let Some(tokens) = extract_usage_tokens(payload) {
                        usage_update_points.push(UsagePoint {
                            timestamp_ms: event_at,
                            model_id: event_model(),
                            tokens,
                        });
                    }
                }
                _ => {}
            }
        });
    } else {
        log::debug!(
            "[usage-analytics] session {} has no messages.jsonl",
            session_id
        );
    }

    if created_at == 0 {
        created_at = min_record_ts;
    }
    if last_activity == 0 {
        last_activity = max_record_ts.max(created_at);
    } else {
        last_activity = last_activity.max(max_record_ts).max(created_at);
    }
    if let Some(date) = ms_to_date_key(created_at) {
        active_dates.insert(date);
    }
    if let Some(date) = ms_to_date_key(last_activity) {
        active_dates.insert(date);
    }
    activity_timestamps.push(created_at);
    activity_timestamps.push(last_activity);

    let turns = if prompt_turns > 0 {
        prompt_turns
    } else {
        let mut seen_complete = HashSet::new();
        for (turn_id, at) in &complete_turn_timestamps {
            let counted = match turn_id.as_deref() {
                Some(turn_id) => seen_complete.insert(turn_id.to_string()),
                None => false,
            };
            if counted {
                turn_timestamps.push(*at);
            }
        }
        complete_turn_ids.len() as u64
    };

    let estimated = if !complete_usage_points.is_empty() {
        // Per-turn real usage from `prompt_complete.usage` is the most
        // trustworthy source; ignore the usage_update snapshot to avoid
        // double-counting the same conversation.
        usage_points.extend(complete_usage_points);
        false
    } else if !usage_update_points.is_empty() {
        usage_points.extend(usage_update_points);
        false
    } else {
        // A `usage_update` carrying only `used` (the context-window high-water
        // mark) is not per-turn billed input. Fall back to the honest text
        // estimate and keep `estimated: true` instead of charging the peak as
        // fresh input.
        let at = if last_activity > 0 {
            last_activity
        } else {
            created_at
        };
        usage_points.push(UsagePoint {
            timestamp_ms: at,
            model_id: meta_model.clone(),
            tokens: TokenCounts {
                cached: 0,
                fresh_input: input_estimate.tokens(),
                output: output_estimate.tokens(),
                reasoning: thought_estimate.tokens(),
            },
        });
        true
    };

    Some(RawSession {
        account_id,
        provider,
        account_label,
        session_id,
        project_name,
        started_at_ms: created_at,
        last_activity_at_ms: last_activity,
        turns,
        turn_timestamps_ms: turn_timestamps,
        activity_timestamps_ms: activity_timestamps,
        estimated,
        active_dates,
        usage: usage_points,
    })
}

fn scan_records(path: &Path, mut on_record: impl FnMut(&StoredRecord)) {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) => {
            log::debug!(
                "[usage-analytics] skipping unreadable session log {}: {error}",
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
                match serde_json::from_slice::<StoredRecord>(line) {
                    Ok(record) => on_record(&record),
                    Err(_) => malformed += 1,
                }
            }
            Err(error) => {
                log::debug!(
                    "[usage-analytics] stopped reading session log {} early: {error}",
                    path.display()
                );
                break;
            }
        }
    }
    if malformed > 0 {
        log::debug!(
            "[usage-analytics] skipped {malformed} malformed line(s) in {}",
            path.display()
        );
    }
}

fn extract_usage_tokens(payload: &Value) -> Option<TokenCounts> {
    let candidates = [
        payload.get("tokens"),
        payload.get("usage"),
        payload.pointer("/usage/tokens"),
    ];
    for candidate in candidates.into_iter().flatten() {
        if let Some(tokens) = parse_token_object(candidate) {
            return Some(tokens);
        }
    }
    parse_token_object(payload)
}

fn parse_token_object(value: &Value) -> Option<TokenCounts> {
    if !value.is_object() {
        return None;
    }
    let cached = json_u64(
        value,
        &[
            "cached",
            "cachedTokens",
            "cached_tokens",
            "cachedInputTokens",
            "cached_input_tokens",
            "cachedReadTokens",
            "cached_read_tokens",
            "cacheReadInputTokens",
            "cache_read_input_tokens",
            "cacheReadTokens",
        ],
    );
    let cache_creation = json_u64(
        value,
        &[
            "cacheCreationInputTokens",
            "cache_creation_input_tokens",
            "cachedWriteTokens",
            "cached_write_tokens",
            "cacheWriteTokens",
            "cache_write_tokens",
        ],
    );
    let fresh_explicit = json_u64(
        value,
        &[
            "freshInput",
            "fresh_input",
            "freshInputTokens",
            "fresh_input_tokens",
        ],
    );
    let input = json_u64(
        value,
        &[
            "input",
            "inputTokens",
            "input_tokens",
            "promptTokens",
            "prompt_tokens",
        ],
    );
    let output = json_u64(
        value,
        &[
            "output",
            "outputTokens",
            "output_tokens",
            "completionTokens",
            "completion_tokens",
        ],
    );
    let reasoning = json_u64(
        value,
        &[
            "reasoning",
            "reasoningTokens",
            "reasoning_tokens",
            "reasoningOutputTokens",
            "reasoning_output_tokens",
            "thoughtTokens",
            "thought_tokens",
        ],
    );
    if cached.is_none()
        && fresh_explicit.is_none()
        && input.is_none()
        && cache_creation.is_none()
        && output.is_none()
        && reasoning.is_none()
    {
        return None;
    }
    let cached = cached.unwrap_or(0);
    let cache_creation = cache_creation.unwrap_or(0);
    // Anthropic/Claude raw snake_case usage reports `input_tokens` as the
    // uncached input, with cache reads and writes as separate buckets. The
    // OpenAI-compatible/ACP shapes (`input_tokens`, `inputTokens`, `input`)
    // report the inclusive prompt total; cached reads are part of it while
    // writes remain fresh-input billed. ACP PromptUsage also names its
    // separate buckets `cachedReadTokens` / `cachedWriteTokens`.
    let anthropic_exclusive = value
        .as_object()
        .is_some_and(|object| {
            object.contains_key("cache_read_input_tokens")
                || object.contains_key("cache_creation_input_tokens")
                || object.contains_key("cacheReadInputTokens")
                || object.contains_key("cacheCreationInputTokens")
        });
    let fresh_input = if let Some(explicit) = fresh_explicit {
        explicit
    } else if let Some(input) = input {
        if anthropic_exclusive {
            input.saturating_add(cache_creation)
        } else if cached > input {
            // Inclusive invariant violated: the input side is actually the
            // uncached remainder. Never clamp to zero and fabricate 100%.
            input.saturating_add(cache_creation)
        } else {
            // Inclusive total: cached reads were included in `input`; subtract
            // only the cached-read share (cache writes stay fresh input).
            input.saturating_sub(cached)
        }
    } else {
        cache_creation
    };
    Some(TokenCounts {
        cached,
        fresh_input,
        output: output.unwrap_or(0),
        reasoning: reasoning.unwrap_or(0),
    })
}

fn resolve_account(meta: &StoredMetadata) -> (String, String, String) {
    let raw = meta
        .stable_agent_namespace
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    let config_id = raw.strip_prefix("config:").unwrap_or(raw).trim();
    let registry_id = config_id
        .strip_prefix("acp-registry:")
        .unwrap_or(config_id)
        .trim();
    let lower = registry_id.to_ascii_lowercase();

    if let Some((provider, label)) = canonical_provider(&lower) {
        return (provider.to_string(), provider.to_string(), label.to_string());
    }
    if !registry_id.is_empty() {
        if lower.starts_with("agent-safe:") {
            return (
                format!("custom:{registry_id}"),
                "custom".to_string(),
                "Custom agent".to_string(),
            );
        }
        return (
            format!("custom:{registry_id}"),
            registry_id.to_string(),
            registry_id.to_string(),
        );
    }
    // No stable namespace: fall back to a model-family hint, else unknown.
    let model_lower = meta
        .model_id
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if let Some((provider, label)) = canonical_provider(&model_lower) {
        return (provider.to_string(), provider.to_string(), label.to_string());
    }
    ("unknown".to_string(), "unknown".to_string(), "Unknown".to_string())
}

fn canonical_provider(lower: &str) -> Option<(&'static str, &'static str)> {
    if lower.contains("command-code")
        || lower.contains("commandcode")
        || lower.contains("command_code")
        || lower.contains("cmdc")
    {
        return Some(("command-code", "Command Code"));
    }
    if lower.contains("claude") {
        return Some(("claude", "Claude Code"));
    }
    if lower.contains("codex") {
        return Some(("codex", "Codex"));
    }
    if lower.contains("antigravity") {
        return Some(("antigravity", "Antigravity"));
    }
    if lower.contains("opencode") || lower.contains("opencode-v2") {
        return Some(("opencode", "OpenCode"));
    }
    if lower.contains("minimax") {
        return Some(("minimax", "MiniMax"));
    }
    if lower.contains("deepseek") {
        return Some(("deepseek", "DeepSeek"));
    }
    if lower.contains("gemini") {
        return Some(("gemini", "Gemini"));
    }
    None
}

fn resolve_project_name(meta: &StoredMetadata) -> String {
    if meta.kind.as_deref() == Some("quick") {
        return "Quick chat".to_string();
    }
    if let Some(name) = meta.cwd.as_deref().and_then(project_name_from_cwd) {
        return name;
    }
    if let Some(project_id) = meta
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty() && *id != "__unassigned__")
    {
        return project_id.to_string();
    }
    if let Some(slug) = meta
        .bot_slug
        .as_deref()
        .map(str::trim)
        .filter(|slug| !slug.is_empty())
    {
        return format!("bot:{slug}");
    }
    "Unassigned".to_string()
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
            "trellis-usage-source-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn write_session(
        root: &Path,
        dir: &str,
        metadata: Value,
        records: &[Value],
    ) -> PathBuf {
        let session_dir = root.join(dir);
        fs::create_dir_all(&session_dir).unwrap();
        fs::write(
            session_dir.join("metadata.json"),
            serde_json::to_vec(&metadata).unwrap(),
        )
        .unwrap();
        let body = records
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(session_dir.join("messages.jsonl"), body).unwrap();
        session_dir
    }

    #[test]
    fn token_parser_matches_each_real_field_shape_without_fabricating_100_percent() {
        // ACP PromptUsage camel shape: inputTokens total includes cached reads.
        let acp = parse_token_object(&json!({
            "inputTokens": 1_010,
            "cachedReadTokens": 1_000,
            "cachedWriteTokens": 0,
            "outputTokens": 20
        }))
        .unwrap();
        assert_eq!(acp.cached, 1_000);
        assert_eq!(acp.fresh_input, 10);

        // Anthropic raw snake shape: input_tokens excludes cache buckets.
        let anthropic = parse_token_object(&json!({
            "input_tokens": 10,
            "cache_read_input_tokens": 1_000,
            "cache_creation_input_tokens": 25,
            "output_tokens": 20
        }))
        .unwrap();
        assert_eq!(anthropic.cached, 1_000);
        assert_eq!(anthropic.fresh_input, 35);

        // Anthropic read-only shape without a creation key must still be
        // exclusive; previously this could make fresh input zero.
        let anthropic_read_only = parse_token_object(&json!({
            "input_tokens": 10,
            "cache_read_input_tokens": 1_000,
            "output_tokens": 20
        }))
        .unwrap();
        assert_eq!(anthropic_read_only.cached, 1_000);
        assert_eq!(anthropic_read_only.fresh_input, 10);

        // OpenAI/Codex inclusive shape with cached > input is malformed;
        // treat input as uncached instead of clamping fresh to zero.
        let malformed = parse_token_object(&json!({
            "input_tokens": 500,
            "cached_input_tokens": 900,
            "output_tokens": 10
        }))
        .unwrap();
        assert_eq!(malformed.cached, 900);
        assert_eq!(malformed.fresh_input, 500);
    }

    #[test]
    fn aggregates_sessions_turns_and_real_usage_update() {
        let root = temp_dir("usage-update");
        let created = 1_767_225_600_000_u64; // 2026-01-01T08:00:00Z
        let last = created + 90_000;
        write_session(
            &root,
            "storage-key-1",
            json!({
                "sessionId": "sess-1",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "projectId": "project-1",
                "cwd": "/work/MyProject",
                "createdAt": created,
                "lastActivityAt": last,
                "modelId": "claude-sonnet-4-5"
            }),
            &[
                json!({
                    "type": "user_prompt",
                    "recordedAt": created + 1000,
                    "payload": {"sessionId": "sess-1", "turnId": "t1", "content": [{"type": "text", "text": "hello"}]}
                }),
                json!({
                    "type": "message_chunk",
                    "recordedAt": created + 2000,
                    "payload": {"sessionId": "sess-1", "role": "agent", "content": {"type": "text", "text": "world"}}
                }),
                json!({
                    "type": "usage_update",
                    "recordedAt": last,
                    "payload": {
                        "sessionId": "sess-1",
                        "used": 4200,
                        "size": 200000,
                        "tokens": {
                            "cached": 1000,
                            "freshInput": 2000,
                            "output": 500,
                            "reasoning": 100
                        }
                    }
                }),
                json!({
                    "type": "prompt_complete",
                    "recordedAt": last,
                    "payload": {"sessionId": "sess-1", "turnId": "t1", "stopReason": "end_turn"}
                }),
            ],
        );
        // Corrupt session must be skipped without failing the scan.
        fs::create_dir_all(root.join("broken")).unwrap();
        fs::write(root.join("broken").join("metadata.json"), b"{oops").unwrap();

        let sessions = collect(&root);
        assert_eq!(sessions.len(), 1);
        let session = &sessions[0];
        assert_eq!(session.account_id, "claude");
        assert_eq!(session.provider, "claude");
        assert_eq!(session.account_label, "Claude Code");
        assert_eq!(session.session_id, "sess-1");
        assert_eq!(session.project_name, "MyProject");
        assert_eq!(session.turns, 1);
        assert!(!session.estimated);
        assert_eq!(session.working_span_ms(), 90_000);
        let tokens = session.usage[0].tokens;
        assert_eq!(tokens.cached, 1000);
        assert_eq!(tokens.fresh_input, 2000);
        assert_eq!(tokens.output, 500);
        assert_eq!(tokens.reasoning, 100);
        assert_eq!(tokens.total(), 3600);
        assert_eq!(session.usage[0].model_id, "claude-sonnet-4-5");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn session_without_usage_update_estimates_tokens_and_marks_estimated() {
        let root = temp_dir("estimated");
        let created = 1_767_225_600_000_u64;
        write_session(
            &root,
            "storage-key-2",
            json!({
                "sessionId": "sess-2",
                "stableAgentNamespace": "config:custom-minimax",
                "cwd": "/work/Bilingual",
                "createdAt": created,
                "lastActivityAt": created + 5000,
                "modelId": "MiniMax-M2"
            }),
            &[
                json!({
                    "type": "user_prompt",
                    "recordedAt": created + 100,
                    "payload": {"sessionId": "sess-2", "turnId": "t1", "content": [{"type": "text", "text": "你好世界 hello world"}]}
                }),
                json!({
                    "type": "message_chunk",
                    "recordedAt": created + 200,
                    "payload": {"sessionId": "sess-2", "role": "agent", "content": {"type": "text", "text": "好的，这是回答。"}}
                }),
            ],
        );
        let sessions = collect(&root);
        assert_eq!(sessions.len(), 1);
        let session = &sessions[0];
        assert_eq!(session.account_id, "minimax");
        assert_eq!(session.provider, "minimax");
        assert_eq!(session.project_name, "Bilingual");
        assert!(session.estimated);
        let tokens = session.usage[0].tokens;
        assert!(tokens.fresh_input > 0);
        assert!(tokens.output > 0);
        assert!(tokens.total() > 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn unknown_namespace_keeps_custom_provider_id_and_unknown_model_is_kept() {
        let root = temp_dir("custom");
        let created = 1_767_225_600_000_u64;
        write_session(
            &root,
            "storage-key-3",
            json!({
                "sessionId": "sess-3",
                "stableAgentNamespace": "config:custom-acme",
                "cwd": "/work/Acme",
                "createdAt": created,
                "lastActivityAt": created,
                "modelId": "acme-model-1"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": created,
                "payload": {"sessionId": "sess-3", "turnId": "t1", "content": "hi"}
            })],
        );
        let sessions = collect(&root);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].provider, "custom-acme");
        assert_eq!(sessions[0].account_id, "custom:custom-acme");
        assert_eq!(sessions[0].usage[0].model_id, "acme-model-1");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reads_prompt_complete_usage_per_turn_without_usage_update() {
        let root = temp_dir("complete-usage");
        let created = 1_767_225_600_000_u64;
        write_session(
            &root,
            "storage-key-complete",
            json!({
                "sessionId": "sess-complete",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Complete",
                "createdAt": created,
                "lastActivityAt": created + 60_000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[
                json!({
                    "type": "user_prompt",
                    "recordedAt": created + 1_000,
                    "payload": {"sessionId": "sess-complete", "turnId": "t1", "content": "hello"}
                }),
                json!({
                    "type": "prompt_complete",
                    "recordedAt": created + 60_000,
                    "payload": {
                        "sessionId": "sess-complete",
                        "turnId": "t1",
                        "stopReason": "end_turn",
                        "usage": {
                            "inputTokens": 1010,
                            "cachedReadTokens": 1000,
                            "cachedWriteTokens": 0,
                            "outputTokens": 20,
                            "thoughtTokens": 5
                        }
                    }
                }),
            ],
        );
        let sessions = collect(&root);
        assert_eq!(sessions.len(), 1);
        let session = &sessions[0];
        assert!(!session.estimated);
        assert_eq!(session.usage.len(), 1);
        let tokens = session.usage[0].tokens;
        assert_eq!(tokens.cached, 1000);
        assert_eq!(tokens.fresh_input, 10);
        assert_eq!(tokens.output, 20);
        assert_eq!(tokens.reasoning, 5);
        assert_eq!(session.usage[0].model_id, "claude-sonnet-4-5");
        assert_eq!(session.turn_timestamps_ms.len(), 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn used_only_usage_update_is_not_billed_as_real_fresh_input() {
        let root = temp_dir("used-only");
        let created = 1_767_225_600_000_u64;
        write_session(
            &root,
            "storage-key-used",
            json!({
                "sessionId": "sess-used",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Used",
                "createdAt": created,
                "lastActivityAt": created + 30_000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[
                json!({
                    "type": "user_prompt",
                    "recordedAt": created + 1_000,
                    "payload": {"sessionId": "sess-used", "turnId": "t1", "content": "hi"}
                }),
                json!({
                    "type": "usage_update",
                    "recordedAt": created + 30_000,
                    "payload": {"sessionId": "sess-used", "used": 42_000, "size": 200_000}
                }),
                json!({
                    "type": "prompt_complete",
                    "recordedAt": created + 30_000,
                    "payload": {"sessionId": "sess-used", "turnId": "t1", "stopReason": "end_turn"}
                }),
            ],
        );
        let sessions = collect(&root);
        assert_eq!(sessions.len(), 1);
        let session = &sessions[0];
        assert!(session.estimated, "used peak alone is not a real reading");
        let tokens = session.usage[0].tokens;
        assert_eq!(tokens.cached, 0);
        assert!(tokens.fresh_input > 0);
        assert!(tokens.fresh_input < 100, "used peak was charged as fresh input: {tokens:?}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_giant_session_log_line_is_skipped_and_later_records_still_parse() {
        let root = temp_dir("giant-record");
        let dir = root.join("storage-key-giant");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("messages.jsonl");
        let record = json!({
            "type": "usage_update",
            "recordedAt": 1_767_225_600_000_u64,
            "payload": {"tokens": {"cached": 10, "freshInput": 5, "output": 2}}
        })
        .to_string();
        let mut bytes = vec![b'x'; MAX_JSONL_LINE_BYTES + 32];
        bytes.push(b'\n');
        bytes.extend_from_slice(record.as_bytes());
        bytes.push(b'\n');
        fs::write(&file, bytes).unwrap();
        let mut records = 0usize;
        scan_records(&file, |_| records += 1);
        assert_eq!(records, 1, "the oversized line is skipped, the next record is read");
        let _ = fs::remove_dir_all(root);
    }
}
