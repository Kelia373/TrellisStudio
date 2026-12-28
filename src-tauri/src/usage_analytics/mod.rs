//! Usage analytics aggregation for the settings "usage monitoring" view.
//!
//! Two read-only sources are merged into one per-account DTO:
//! - Trellis' own persisted ACP sessions (`trellis_source`)
//! - local Claude Code / Codex / OpenCode CLI logs (`cli_sources`)
//!
//! The base aggregation is cached in memory for 60 seconds. Pass `force=true`
//! to rescan immediately. Account preferences (`includedInOverview`) are stored
//! separately and applied when the response is built, so toggling them is
//! instant and does not require a rescan.

mod cli_sources;
mod preferences;
mod pricing;
mod trellis_source;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Days, Local, NaiveDate, TimeZone, Utc};
use parking_lot::Mutex;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use preferences::PreferencesStore;

/// How long a successful aggregation is reused unless `force=true`.
pub(crate) const CACHE_TTL: Duration = Duration::from_secs(60);

/// Maximum bytes read for one JSONL line. A longer line is treated as a
/// malformed record and skipped through its next newline instead of being
/// buffered in memory without bound.
pub(crate) const MAX_JSONL_LINE_BYTES: usize = 4 * 1024 * 1024;

/// One bounded JSONL line read outcome.
pub(crate) enum JsonlLine {
    Eof,
    Line,
    TooLong,
}

/// Read one line into `buffer` with a hard byte cap. When a line exceeds
/// `max_bytes`, its bytes are discarded and reading resumes at the next line,
/// so a corrupt giant line cannot exhaust memory or abort the file.
pub(crate) fn read_jsonl_line<R: std::io::BufRead>(
    reader: &mut R,
    buffer: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<JsonlLine> {
    buffer.clear();
    let mut too_long = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(if too_long {
                JsonlLine::TooLong
            } else if buffer.is_empty() {
                JsonlLine::Eof
            } else {
                JsonlLine::Line
            });
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(available.len(), |index| index + 1);
        if !too_long {
            if buffer.len().saturating_add(take) > max_bytes {
                too_long = true;
                buffer.clear();
            } else {
                buffer.extend_from_slice(&available[..take]);
            }
        }
        reader.consume(take);
        if newline.is_some() {
            return Ok(if too_long {
                JsonlLine::TooLong
            } else {
                JsonlLine::Line
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Public DTO contract (camelCase, shared with the renderer and OpenAPI)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum TimeRange {
    #[serde(rename = "7d")]
    Days7,
    #[serde(rename = "30d")]
    Days30,
    #[serde(rename = "90d")]
    Days90,
    #[serde(rename = "all")]
    All,
}

impl TimeRange {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "7d" => Some(Self::Days7),
            "30d" => Some(Self::Days30),
            "90d" => Some(Self::Days90),
            "all" => Some(Self::All),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Days7 => "7d",
            Self::Days30 => "30d",
            Self::Days90 => "90d",
            Self::All => "all",
        }
    }

    const fn days(self) -> Option<u64> {
        match self {
            Self::Days7 => Some(7),
            Self::Days30 => Some(30),
            Self::Days90 => Some(90),
            Self::All => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsResponse {
    pub updated_at_ms: u64,
    pub tracking_since: Option<String>,
    pub range: TimeRange,
    pub accounts: Vec<UsageAnalyticsAccount>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum AccountSource {
    Trellis,
    Cli,
    Merged,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageTokens {
    pub cached: u64,
    pub fresh_input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageCost {
    pub cached: f64,
    pub fresh_input: f64,
    pub output: f64,
    pub reasoning: f64,
    pub total: f64,
}

impl UsageCost {
    fn add_assign(&mut self, other: &Self) {
        self.cached += other.cached;
        self.fresh_input += other.fresh_input;
        self.output += other.output;
        self.reasoning += other.reasoning;
        self.total += other.total;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DailyUsagePoint {
    pub date: String,
    pub tokens: u64,
    pub cost: Option<f64>,
    pub sessions: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub model_id: String,
    pub tokens: u64,
    pub cache_hit_rate: Option<f64>,
    pub cost: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUsage {
    pub project_name: String,
    pub sessions: u64,
    pub turns: u64,
    pub tokens: u64,
    pub cost: Option<f64>,
    pub last_active_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsAccount {
    pub account_id: String,
    pub provider: String,
    pub account_label: String,
    pub source: AccountSource,
    pub included_in_overview: bool,
    pub sessions: u64,
    pub turns: u64,
    pub active_days: u64,
    pub working_duration_ms: u64,
    pub tokens: UsageTokens,
    pub cost: Option<UsageCost>,
    pub cache_saved_cost: Option<f64>,
    pub has_unknown_pricing: bool,
    pub estimated: bool,
    pub daily_series: Vec<DailyUsagePoint>,
    pub models: Vec<ModelUsage>,
    pub projects: Vec<ProjectUsage>,
}

/// Body of `PUT /api/usage-analytics/preferences` and its echoed result.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsPreference {
    pub account_id: String,
    pub included_in_overview: bool,
}

/// Body of `PUT /api/usage-analytics/preferences/batch`: several preference
/// updates applied atomically in one serialized read-modify-write.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsPreferencesBatch {
    pub preferences: Vec<UsageAnalyticsPreference>,
}

impl UsageTokens {
    fn from_counts(counts: TokenCounts) -> Self {
        Self {
            cached: counts.cached,
            fresh_input: counts.fresh_input,
            output: counts.output,
            reasoning: counts.reasoning,
            total: counts.total(),
        }
    }
}

// ---------------------------------------------------------------------------
// Internal aggregation types (shared by the two sources)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct TokenCounts {
    pub cached: u64,
    pub fresh_input: u64,
    pub output: u64,
    pub reasoning: u64,
}

impl TokenCounts {
    pub(crate) fn total(&self) -> u64 {
        self.cached
            .saturating_add(self.fresh_input)
            .saturating_add(self.output)
            .saturating_add(self.reasoning)
    }

    pub(crate) fn add_assign(&mut self, other: &Self) {
        self.cached = self.cached.saturating_add(other.cached);
        self.fresh_input = self.fresh_input.saturating_add(other.fresh_input);
        self.output = self.output.saturating_add(other.output);
        self.reasoning = self.reasoning.saturating_add(other.reasoning);
    }

    pub(crate) fn saturating_sub(&self, other: &Self) -> Self {
        Self {
            cached: self.cached.saturating_sub(other.cached),
            fresh_input: self.fresh_input.saturating_sub(other.fresh_input),
            output: self.output.saturating_sub(other.output),
            reasoning: self.reasoning.saturating_sub(other.reasoning),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct UsagePoint {
    pub timestamp_ms: u64,
    pub model_id: String,
    pub tokens: TokenCounts,
}

#[derive(Debug, Clone)]
pub(crate) struct RawSession {
    pub account_id: String,
    pub provider: String,
    pub account_label: String,
    pub session_id: String,
    pub project_name: String,
    pub started_at_ms: u64,
    pub last_activity_at_ms: u64,
    pub turns: u64,
    /// One timestamp per counted turn, for strict per-turn range filtering.
    pub turn_timestamps_ms: Vec<u64>,
    /// Conversation activity timestamps (prompts, chunks, completions, usage)
    /// used to clip working duration to a window and drop long idle gaps.
    pub activity_timestamps_ms: Vec<u64>,
    pub estimated: bool,
    pub active_dates: BTreeSet<String>,
    pub usage: Vec<UsagePoint>,
}

impl RawSession {
    #[cfg(test)]
    pub(crate) fn working_span_ms(&self) -> u64 {
        self.last_activity_at_ms
            .saturating_sub(self.started_at_ms)
    }
}

// ---------------------------------------------------------------------------
// Roots / host wiring
// ---------------------------------------------------------------------------

/// Every path the aggregator reads (and the preferences file it writes).
#[derive(Debug, Clone, Default)]
pub struct UsageAnalyticsRoots {
    pub sessions_dir: Option<PathBuf>,
    pub claude_projects_dir: Option<PathBuf>,
    pub codex_sessions_dir: Option<PathBuf>,
    pub opencode_message_dirs: Vec<PathBuf>,
    /// Command Code CLI project logs (`~/.commandcode/projects`).
    pub commandcode_projects_dir: Option<PathBuf>,
    pub preferences_path: Option<PathBuf>,
}

impl UsageAnalyticsRoots {
    /// Resolve the host's real paths from the app-data directory and the
    /// persistence root. Missing CLI directories are tolerated by the scanner.
    #[must_use]
    pub fn for_host(sessions_dir: Option<PathBuf>, app_data_dir: Option<PathBuf>) -> Self {
        let home = home_dir();
        let claude_projects_dir = home.as_ref().map(|home| home.join(".claude").join("projects"));
        let codex_sessions_dir = home.as_ref().map(|home| home.join(".codex").join("sessions"));
        let commandcode_projects_dir = home
            .as_ref()
            .map(|home| home.join(".commandcode").join("projects"));
        let mut opencode_message_dirs = Vec::new();
        let mut seen = HashSet::new();

        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from) {
            push_opencode_base(&xdg, &mut opencode_message_dirs, &mut seen);
        }
        if let Some(home) = home.as_ref() {
            push_opencode_base(
                &home.join(".local").join("share"),
                &mut opencode_message_dirs,
                &mut seen,
            );
            let dot_opencode = home.join(".opencode").join("storage").join("message");
            if dot_opencode.is_dir() && seen.insert(dot_opencode.clone()) {
                opencode_message_dirs.push(dot_opencode);
            }
        }
        #[cfg(windows)]
        {
            if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
                push_opencode_base(&local, &mut opencode_message_dirs, &mut seen);
            }
            if let Some(roaming) = std::env::var_os("APPDATA").map(PathBuf::from) {
                push_opencode_base(&roaming, &mut opencode_message_dirs, &mut seen);
            }
        }

        Self {
            sessions_dir,
            claude_projects_dir,
            codex_sessions_dir,
            opencode_message_dirs,
            commandcode_projects_dir,
            preferences_path: app_data_dir
                .map(|dir| dir.join(preferences::PREFERENCES_FILE_NAME)),
        }
    }

    fn cache_key(&self) -> String {
        let mut dirs = self.opencode_message_dirs.clone();
        dirs.sort();
        format!(
            "sessions={:?}|claude={:?}|codex={:?}|opencode={:?}|commandcode={:?}|prefs={:?}",
            self.sessions_dir,
            self.claude_projects_dir,
            self.codex_sessions_dir,
            dirs,
            self.commandcode_projects_dir,
            self.preferences_path
        )
    }
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn push_opencode_base(
    base: &std::path::Path,
    dirs: &mut Vec<PathBuf>,
    seen: &mut HashSet<PathBuf>,
) {
    let message = base.join("opencode").join("storage").join("message");
    let storage = base.join("opencode").join("storage");
    let candidate = if message.is_dir() {
        message
    } else if storage.is_dir() {
        storage
    } else {
        return;
    };
    if seen.insert(candidate.clone()) {
        dirs.push(candidate);
    }
}

// ---------------------------------------------------------------------------
// Small JSON / time helpers shared by the sources
// ---------------------------------------------------------------------------

pub(crate) fn json_str<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let object = value.as_object()?;
    for key in keys {
        if let Some(Value::String(text)) = object.get(*key) {
            return Some(text.as_str());
        }
    }
    None
}

pub(crate) fn json_u64(value: &Value, keys: &[&str]) -> Option<u64> {
    let object = value.as_object()?;
    for key in keys {
        if let Some(found) = object.get(*key).and_then(value_to_u64) {
            return Some(found);
        }
    }
    None
}

fn value_to_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number
            .as_u64()
            .or_else(|| number.as_i64().filter(|value| *value >= 0).map(|value| value as u64))
            .or_else(|| {
                number
                    .as_f64()
                    .filter(|value| value.is_finite() && *value >= 0.0)
                    .map(|value| value.round() as u64)
            }),
        Value::String(text) => text.trim().parse::<u64>().ok(),
        _ => None,
    }
}

/// Parse a timestamp from an epoch number (seconds or milliseconds), an
/// epoch-like string, an RFC 3339 string, or a plain UTC date-time string.
pub(crate) fn parse_timestamp_ms(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => {
            if let Some(seconds_or_ms) = number
                .as_u64()
                .or_else(|| number.as_i64().filter(|value| *value > 0).map(|value| value as u64))
            {
                let normalized = normalize_numeric_timestamp(seconds_or_ms);
                return (normalized > 0).then_some(normalized);
            }
            let float = number.as_f64()?;
            if !float.is_finite() || float <= 0.0 {
                return None;
            }
            let normalized = normalize_numeric_timestamp(float as u64);
            (normalized > 0).then_some(normalized)
        }
        Value::String(text) => {
            let text = text.trim();
            if text.is_empty() {
                return None;
            }
            if let Ok(numeric) = text.parse::<u64>() {
                let normalized = normalize_numeric_timestamp(numeric);
                return (normalized > 0).then_some(normalized);
            }
            if let Ok(parsed) = DateTime::parse_from_rfc3339(text) {
                let ms = parsed.timestamp_millis();
                return (ms > 0).then_some(ms as u64);
            }
            for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"] {
                if let Ok(parsed) = chrono::NaiveDateTime::parse_from_str(text, format) {
                    let ms = parsed.and_utc().timestamp_millis();
                    return (ms > 0).then_some(ms as u64);
                }
            }
            None
        }
        _ => None,
    }
}

fn normalize_numeric_timestamp(raw: u64) -> u64 {
    if raw >= 1_000_000_000_000 {
        raw
    } else if raw >= 100_000_000 {
        raw.saturating_mul(1000)
    } else {
        raw
    }
}

pub(crate) fn ms_to_date_key(ms: u64) -> Option<String> {
    if ms == 0 {
        return None;
    }
    let timestamp = i64::try_from(ms).ok()?;
    let utc = DateTime::<Utc>::from_timestamp_millis(timestamp)?;
    Some(utc.with_timezone(&Local).format("%Y-%m-%d").to_string())
}

fn today_date(now_ms: u64) -> NaiveDate {
    let timestamp = i64::try_from(now_ms).unwrap_or(0);
    DateTime::<Utc>::from_timestamp_millis(timestamp)
        .map(|utc| utc.with_timezone(&Local).date_naive())
        .unwrap_or_else(|| Local::now().date_naive())
}

pub(crate) fn current_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn project_name_from_cwd(cwd: &str) -> Option<String> {
    let normalized = cwd.trim().replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let name = trimmed.rsplit('/').next()?.trim();
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    Some(name.to_string())
}

// ---------------------------------------------------------------------------
// Aggregation base (cached)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct AccountData {
    account_id: String,
    provider: String,
    account_label: String,
    source: AccountSource,
    sessions: Vec<RawSession>,
}

#[derive(Debug, Clone, Default)]
struct BaseData {
    tracking_since: Option<String>,
    accounts: Vec<AccountData>,
}

struct AccountBuilder {
    provider: String,
    account_label: String,
    has_trellis: bool,
    has_cli: bool,
    sessions: Vec<RawSession>,
}

/// Ordering key for cross-source duplicate sessions: prefer real (not
/// estimated) usage, then records carrying real cache/detail tokens, then the
/// larger token detail.
fn session_completeness(session: &RawSession) -> (bool, bool, u64, u64, usize) {
    let cached: u64 = session
        .usage
        .iter()
        .map(|point| point.tokens.cached)
        .sum();
    let total: u64 = session
        .usage
        .iter()
        .map(|point| point.tokens.total())
        .sum();
    (
        !session.estimated,
        cached > 0,
        cached,
        total,
        session.usage.len(),
    )
}

fn build_base(roots: &UsageAnalyticsRoots) -> BaseData {
    let trellis_sessions = roots
        .sessions_dir
        .as_deref()
        .map(trellis_source::collect)
        .unwrap_or_default();
    let cli_roots = cli_sources::CliSourceRoots {
        claude_projects_dir: roots.claude_projects_dir.clone(),
        codex_sessions_dir: roots.codex_sessions_dir.clone(),
        opencode_message_dirs: roots.opencode_message_dirs.clone(),
        commandcode_projects_dir: roots.commandcode_projects_dir.clone(),
    };
    let cli_sessions = cli_sources::collect(&cli_roots);

    let mut trellis_sessions = trellis_sessions;

    // De-duplicate same-id conversations before merging. Keep the richer
    // record: a real (non-estimated) reading beats text estimation, and a
    // reading with real cached/detail tokens beats one without.
    let mut trellis_index: HashMap<String, usize> = HashMap::new();
    for (index, session) in trellis_sessions.iter().enumerate() {
        if !session.session_id.is_empty() {
            trellis_index.entry(session.session_id.clone()).or_insert(index);
        }
    }
    let mut replaced_by_cli: HashSet<String> = HashSet::new();
    let mut cli_only_sessions: Vec<RawSession> = Vec::new();
    for session in cli_sessions {
        if !session.session_id.is_empty() {
            if let Some(&index) = trellis_index.get(&session.session_id) {
                let existing = &trellis_sessions[index];
                if session_completeness(&session) > session_completeness(existing) {
                    log::debug!(
                        "[usage-analytics] keeping CLI session {} instead of less-complete Trellis record",
                        session.session_id
                    );
                    replaced_by_cli.insert(session.session_id.clone());
                    trellis_sessions[index] = session;
                } else {
                    log::debug!(
                        "[usage-analytics] de-duplicating CLI session {} against Trellis",
                        session.session_id
                    );
                }
                continue;
            }
        }
        cli_only_sessions.push(session);
    }

    let mut builders: HashMap<String, AccountBuilder> = HashMap::new();

    for session in trellis_sessions {
        let from_cli = replaced_by_cli.contains(&session.session_id);
        let account_id = session.account_id.clone();
        let builder = builders.entry(account_id).or_insert_with(|| AccountBuilder {
            provider: session.provider.clone(),
            account_label: session.account_label.clone(),
            has_trellis: false,
            has_cli: false,
            sessions: Vec::new(),
        });
        builder.has_trellis = true;
        if from_cli {
            builder.has_cli = true;
        }
        builder.sessions.push(session);
    }

    for session in cli_only_sessions {
        let account_id = session.account_id.clone();
        let builder = builders.entry(account_id).or_insert_with(|| AccountBuilder {
            provider: session.provider.clone(),
            account_label: session.account_label.clone(),
            has_trellis: false,
            has_cli: false,
            sessions: Vec::new(),
        });
        builder.has_cli = true;
        builder.sessions.push(session);
    }

    let mut tracking_since: Option<String> = None;
    let mut accounts = Vec::with_capacity(builders.len());
    for (account_id, builder) in builders {
        let source = match (builder.has_trellis, builder.has_cli) {
            (true, true) => AccountSource::Merged,
            (true, false) => AccountSource::Trellis,
            (false, true) => AccountSource::Cli,
            (false, false) => continue,
        };
        for session in &builder.sessions {
            for date in &session.active_dates {
                if tracking_since.as_deref().is_none_or(|current| date.as_str() < current) {
                    tracking_since = Some(date.clone());
                }
            }
        }
        accounts.push(AccountData {
            account_id,
            provider: builder.provider,
            account_label: builder.account_label,
            source,
            sessions: builder.sessions,
        });
    }
    accounts.sort_by(|left, right| left.account_id.cmp(&right.account_id));

    BaseData {
        tracking_since,
        accounts,
    }
}

// ---------------------------------------------------------------------------
// Service with 60s cache and force refresh
// ---------------------------------------------------------------------------

struct CachedBase {
    refreshed_at: Instant,
    updated_at_ms: u64,
    base: Arc<BaseData>,
}

pub struct UsageAnalyticsService {
    roots: UsageAnalyticsRoots,
    cache: Mutex<Option<CachedBase>>,
    cache_ttl: Duration,
}

impl UsageAnalyticsService {
    #[must_use]
    pub fn new(roots: UsageAnalyticsRoots) -> Self {
        Self {
            roots,
            cache: Mutex::new(None),
            cache_ttl: CACHE_TTL,
        }
    }

    #[cfg(test)]
    fn with_cache_ttl(roots: UsageAnalyticsRoots, cache_ttl: Duration) -> Self {
        Self {
            roots,
            cache: Mutex::new(None),
            cache_ttl,
        }
    }

    #[must_use]
    pub fn roots(&self) -> &UsageAnalyticsRoots {
        &self.roots
    }

    /// Persist one account's overview inclusion flag.
    pub fn set_preference(
        &self,
        account_id: &str,
        included_in_overview: bool,
    ) -> std::io::Result<UsageAnalyticsPreference> {
        PreferencesStore::new(self.roots.preferences_path.clone())
            .set(account_id, included_in_overview)?;
        Ok(UsageAnalyticsPreference {
            account_id: account_id.to_string(),
            included_in_overview,
        })
    }

    /// Persist several accounts' overview inclusion flags in one serialized
    /// read-modify-write, so a batch "restore all" cannot race and overwrite
    /// another account's binding.
    pub fn set_preferences(
        &self,
        preferences: &[UsageAnalyticsPreference],
    ) -> std::io::Result<Vec<UsageAnalyticsPreference>> {
        let updates: Vec<(String, bool)> = preferences
            .iter()
            .map(|preference| {
                (
                    preference.account_id.clone(),
                    preference.included_in_overview,
                )
            })
            .collect();
        PreferencesStore::new(self.roots.preferences_path.clone()).set_many(&updates)?;
        Ok(preferences.to_vec())
    }

    #[must_use]
    pub fn analytics(&self, range: TimeRange, force: bool) -> UsageAnalyticsResponse {
        self.analytics_at(range, force, current_time_ms())
    }

    pub(crate) fn analytics_at(
        &self,
        range: TimeRange,
        force: bool,
        now_ms: u64,
    ) -> UsageAnalyticsResponse {
        let (updated_at_ms, base) = self.base_for(now_ms, force);
        let preferences = PreferencesStore::new(self.roots.preferences_path.clone()).load_map();
        build_response(&base, range, updated_at_ms, now_ms, &preferences)
    }

    fn base_for(&self, now_ms: u64, force: bool) -> (u64, Arc<BaseData>) {
        if !force {
            let cache = self.cache.lock();
            if let Some(cached) = cache.as_ref() {
                if cached.refreshed_at.elapsed() < self.cache_ttl {
                    return (cached.updated_at_ms, Arc::clone(&cached.base));
                }
            }
        }
        let base = Arc::new(build_base(&self.roots));
        let mut cache = self.cache.lock();
        *cache = Some(CachedBase {
            refreshed_at: Instant::now(),
            updated_at_ms: now_ms,
            base: Arc::clone(&base),
        });
        (now_ms, base)
    }
}

/// Process-wide service per root set, so the HTTP routes share one cache.
pub fn shared_service(roots: UsageAnalyticsRoots) -> Arc<UsageAnalyticsService> {
    static SERVICES: OnceLock<Mutex<HashMap<String, Arc<UsageAnalyticsService>>>> = OnceLock::new();
    let services = SERVICES.get_or_init(|| Mutex::new(HashMap::new()));
    let key = roots.cache_key();
    let mut guard = services.lock();
    if let Some(service) = guard.get(&key) {
        return Arc::clone(service);
    }
    let service = Arc::new(UsageAnalyticsService::new(roots));
    guard.insert(key, Arc::clone(&service));
    service
}

// ---------------------------------------------------------------------------
// Range slicing + response building
// ---------------------------------------------------------------------------

fn date_in_range(date: &str, start: &str, today: &str) -> bool {
    date >= start && date <= today
}

fn range_start_date(range: TimeRange, today: NaiveDate, tracking_since: Option<&str>) -> NaiveDate {
    if let Some(days) = range.days() {
        return today
            .checked_sub_days(Days::new(days.saturating_sub(1)))
            .unwrap_or(today);
    }
    tracking_since
        .and_then(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
        .map(|date| date.min(today))
        .unwrap_or(today)
}

fn enumerate_days(start: NaiveDate, end: NaiveDate) -> Vec<NaiveDate> {
    let mut days = Vec::new();
    let mut cursor = start;
    while cursor <= end {
        days.push(cursor);
        let Some(next) = cursor.succ_opt() else {
            break;
        };
        cursor = next;
    }
    days
}

fn session_in_range(session: &RawSession, start: &str, today: &str) -> bool {
    session
        .active_dates
        .iter()
        .any(|date| date_in_range(date, start, today))
}

/// Gaps longer than this between consecutive activity events are treated as
/// idle time and excluded from working duration.
const WORKING_IDLE_GAP_MS: u64 = 5 * 60 * 1000;

fn local_day_start_ms(date: NaiveDate) -> Option<u64> {
    let naive = date.and_hms_opt(0, 0, 0)?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|datetime| datetime.timestamp_millis().max(0) as u64)
}

fn turns_in_window(session: &RawSession, start: &str, today: &str) -> u64 {
    if session.turn_timestamps_ms.is_empty() {
        return if session_in_range(session, start, today) {
            session.turns
        } else {
            0
        };
    }
    session
        .turn_timestamps_ms
        .iter()
        .filter(|timestamp_ms| {
            ms_to_date_key(**timestamp_ms)
                .is_some_and(|date| date_in_range(&date, start, today))
        })
        .count() as u64
}

fn working_duration_in_window(session: &RawSession, start_ms: u64, end_ms: u64) -> u64 {
    let mut stamps: Vec<u64> = session
        .activity_timestamps_ms
        .iter()
        .copied()
        .filter(|timestamp_ms| *timestamp_ms >= start_ms && *timestamp_ms < end_ms)
        .collect();
    if stamps.is_empty() {
        stamps = session
            .turn_timestamps_ms
            .iter()
            .copied()
            .filter(|timestamp_ms| *timestamp_ms >= start_ms && *timestamp_ms < end_ms)
            .collect();
    }
    stamps.sort_unstable();
    stamps.dedup();
    let mut total = 0u64;
    for pair in stamps.windows(2) {
        let gap = pair[1].saturating_sub(pair[0]);
        if gap <= WORKING_IDLE_GAP_MS {
            total = total.saturating_add(gap);
        }
    }
    total
}

fn cache_hit_rate(tokens: &TokenCounts) -> Option<f64> {
    let input_total = tokens.cached.saturating_add(tokens.fresh_input);
    (input_total > 0).then_some(tokens.cached as f64 / input_total as f64)
}

struct ProjectAccum {
    project_name: String,
    sessions: u64,
    turns: u64,
    tokens: TokenCounts,
    priced: bool,
    cost: UsageCost,
    last_active_at_ms: u64,
}

fn build_response(
    base: &BaseData,
    range: TimeRange,
    updated_at_ms: u64,
    now_ms: u64,
    preferences: &BTreeMap<String, bool>,
) -> UsageAnalyticsResponse {
    let today = today_date(now_ms);
    let start = range_start_date(range, today, base.tracking_since.as_deref());
    let start_key = start.format("%Y-%m-%d").to_string();
    let today_key = today.format("%Y-%m-%d").to_string();
    let window_start_ms = local_day_start_ms(start).unwrap_or(0);
    let window_end_ms = today
        .succ_opt()
        .and_then(local_day_start_ms)
        .unwrap_or_else(|| now_ms.saturating_add(86_400_000));
    let days = enumerate_days(start, today);

    let mut accounts = Vec::new();
    for account in &base.accounts {
        let included: Vec<&RawSession> = account
            .sessions
            .iter()
            .filter(|session| session_in_range(session, &start_key, &today_key))
            .collect();
        if included.is_empty() {
            continue;
        }

        let mut total_tokens = TokenCounts::default();
        let mut priced = true;
        let mut cost_total = UsageCost::default();
        let mut cache_saved_total = 0.0f64;
        let mut estimated = false;
        let mut active_dates: BTreeSet<String> = BTreeSet::new();
        let mut working_duration_ms = 0u64;
        let mut turns = 0u64;
        let mut model_tokens: BTreeMap<String, TokenCounts> = BTreeMap::new();
        let mut session_by_date: HashMap<String, HashSet<&str>> = HashMap::new();
        let mut daily_model_tokens: HashMap<String, BTreeMap<String, TokenCounts>> = HashMap::new();
        let mut projects_map: HashMap<String, ProjectAccum> = HashMap::new();

        for session in &included {
            let session_turns = turns_in_window(session, &start_key, &today_key);
            estimated |= session.estimated;
            working_duration_ms = working_duration_ms.saturating_add(
                working_duration_in_window(session, window_start_ms, window_end_ms),
            );
            turns = turns.saturating_add(session_turns);
            for date in &session.active_dates {
                if date_in_range(date, &start_key, &today_key) {
                    active_dates.insert(date.clone());
                    session_by_date
                        .entry(date.clone())
                        .or_default()
                        .insert(session.session_id.as_str());
                }
            }

            let project = projects_map
                .entry(session.project_name.clone())
                .or_insert_with(|| ProjectAccum {
                    project_name: session.project_name.clone(),
                    sessions: 0,
                    turns: 0,
                    tokens: TokenCounts::default(),
                    priced: true,
                    cost: UsageCost::default(),
                    last_active_at_ms: 0,
                });
            project.sessions = project.sessions.saturating_add(1);
            project.turns = project.turns.saturating_add(session_turns);
            project.last_active_at_ms = project
                .last_active_at_ms
                .max(session.last_activity_at_ms);

            for point in &session.usage {
                let Some(date) = ms_to_date_key(point.timestamp_ms) else {
                    continue;
                };
                if !date_in_range(&date, &start_key, &today_key) {
                    continue;
                }
                total_tokens.add_assign(&point.tokens);
                project.tokens.add_assign(&point.tokens);
                if let Some(priced_point) = pricing::compute_cost(&point.model_id, &point.tokens) {
                    cost_total.add_assign(&priced_point.cost);
                    cache_saved_total += priced_point.cache_saved_cost;
                    project.cost.add_assign(&priced_point.cost);
                } else {
                    priced = false;
                    project.priced = false;
                }
                model_tokens
                    .entry(point.model_id.clone())
                    .or_default()
                    .add_assign(&point.tokens);
                daily_model_tokens
                    .entry(date)
                    .or_default()
                    .entry(point.model_id.clone())
                    .or_default()
                    .add_assign(&point.tokens);
            }
        }

        let has_unknown_pricing = !priced;
        let cost = priced.then_some(cost_total);
        let cache_saved_cost = priced.then_some(cache_saved_total);

        let mut models: Vec<ModelUsage> = model_tokens
            .iter()
            .map(|(model_id, tokens)| ModelUsage {
                model_id: model_id.clone(),
                tokens: tokens.total(),
                cache_hit_rate: cache_hit_rate(tokens),
                cost: pricing::compute_cost(model_id, tokens).map(|priced| priced.cost.total),
            })
            .collect();
        models.sort_by(|left, right| {
            right
                .tokens
                .cmp(&left.tokens)
                .then_with(|| left.model_id.cmp(&right.model_id))
        });

        let mut projects: Vec<ProjectUsage> = projects_map
            .into_values()
            .map(|project| ProjectUsage {
                project_name: project.project_name,
                sessions: project.sessions,
                turns: project.turns,
                tokens: project.tokens.total(),
                cost: project.priced.then_some(project.cost.total),
                last_active_at_ms: project.last_active_at_ms,
            })
            .collect();
        projects.sort_by(|left, right| {
            right
                .tokens
                .cmp(&left.tokens)
                .then_with(|| left.project_name.cmp(&right.project_name))
        });

        let mut daily_series = Vec::with_capacity(days.len());
        for day in &days {
            let date_key = day.format("%Y-%m-%d").to_string();
            let mut day_tokens = TokenCounts::default();
            let mut day_priced = true;
            let mut day_cost = 0.0f64;
            if let Some(models) = daily_model_tokens.get(&date_key) {
                for (model_id, tokens) in models {
                    day_tokens.add_assign(tokens);
                    if let Some(priced_point) = pricing::compute_cost(model_id, tokens) {
                        day_cost += priced_point.cost.total;
                    } else {
                        day_priced = false;
                    }
                }
            }
            let sessions = session_by_date
                .get(&date_key)
                .map_or(0, |sessions| sessions.len() as u64);
            daily_series.push(DailyUsagePoint {
                date: date_key,
                tokens: day_tokens.total(),
                cost: day_priced.then_some(day_cost),
                sessions,
            });
        }

        accounts.push(UsageAnalyticsAccount {
            account_id: account.account_id.clone(),
            provider: account.provider.clone(),
            account_label: account.account_label.clone(),
            source: account.source,
            included_in_overview: preferences
                .get(&account.account_id)
                .copied()
                .unwrap_or(true),
            sessions: included.len() as u64,
            turns,
            active_days: active_dates.len() as u64,
            working_duration_ms,
            tokens: UsageTokens::from_counts(total_tokens),
            cost,
            cache_saved_cost,
            has_unknown_pricing,
            estimated,
            daily_series,
            models,
            projects,
        });
    }

    accounts.sort_by(|left, right| {
        right
            .tokens
            .total
            .cmp(&left.tokens.total)
            .then_with(|| left.account_id.cmp(&right.account_id))
    });

    UsageAnalyticsResponse {
        updated_at_ms,
        tracking_since: base.tracking_since.clone(),
        range,
        accounts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "trellis-usage-analytics-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn write_session(
        sessions_root: &std::path::Path,
        dir: &str,
        metadata: Value,
        records: &[Value],
    ) {
        let session_dir = sessions_root.join(dir);
        std::fs::create_dir_all(&session_dir).unwrap();
        std::fs::write(
            session_dir.join("metadata.json"),
            serde_json::to_vec(&metadata).unwrap(),
        )
        .unwrap();
        let body = records
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(session_dir.join("messages.jsonl"), body).unwrap();
    }

    fn basic_root(label: &str, sessions_dir: PathBuf) -> (PathBuf, UsageAnalyticsRoots) {
        let root = temp_dir(label);
        let roots = UsageAnalyticsRoots {
            sessions_dir: Some(sessions_dir),
            preferences_path: Some(root.join("usage-analytics.json")),
            ..Default::default()
        };
        (root, roots)
    }

    const CREATED: u64 = 1_767_225_600_000;

    #[test]
    fn cache_reuses_for_60s_and_force_bypasses_it() {
        assert_eq!(CACHE_TTL, Duration::from_secs(60));
        let root = temp_dir("cache");
        let sessions_dir = root.join("sessions");
        let (_pref_root, roots) = basic_root("cache-roots", sessions_dir.clone());
        write_session(
            &sessions_dir,
            "session-a",
            json!({
                "sessionId": "sess-a",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": CREATED,
                "lastActivityAt": CREATED + 10_000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": CREATED,
                "payload": {"sessionId": "sess-a", "turnId": "t1", "content": "hello"}
            })],
        );

        let service = UsageAnalyticsService::new(roots);
        let now1 = CREATED + 86_400_000;
        let first = service.analytics_at(TimeRange::All, false, now1);
        assert_eq!(first.updated_at_ms, now1);
        assert_eq!(first.accounts.len(), 1);
        assert_eq!(first.accounts[0].sessions, 1);
        assert_eq!(first.accounts[0].turns, 1);
        assert!(first.accounts[0].estimated);

        // Add a second session on disk; the cached response stays stale.
        write_session(
            &sessions_dir,
            "session-b",
            json!({
                "sessionId": "sess-b",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": CREATED,
                "lastActivityAt": CREATED + 20_000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": CREATED,
                "payload": {"sessionId": "sess-b", "turnId": "t1", "content": "world"}
            })],
        );
        let now2 = now1 + 10_000;
        let cached = service.analytics_at(TimeRange::All, false, now2);
        assert_eq!(cached.updated_at_ms, now1);
        assert_eq!(cached.accounts[0].sessions, 1);

        // force=true bypasses the cache and rescans.
        let refreshed = service.analytics_at(TimeRange::All, true, now2);
        assert_eq!(refreshed.updated_at_ms, now2);
        assert_eq!(refreshed.accounts[0].sessions, 2);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn expired_cache_ttl_recomputes_without_force() {
        let root = temp_dir("ttl");
        let sessions_dir = root.join("sessions");
        let (_pref_root, roots) = basic_root("ttl-roots", sessions_dir.clone());
        let metadata = json!({
            "sessionId": "sess-a",
            "stableAgentNamespace": "config:acp-registry:codex-acp",
            "cwd": "/work/Alpha",
            "createdAt": CREATED,
            "lastActivityAt": CREATED + 1000,
            "modelId": "gpt-5-codex"
        });
        write_session(
            &sessions_dir,
            "session-a",
            metadata.clone(),
            &[json!({
                "type": "user_prompt",
                "recordedAt": CREATED,
                "payload": {"sessionId": "sess-a", "turnId": "t1", "content": "hi"}
            })],
        );
        let service =
            UsageAnalyticsService::with_cache_ttl(roots, Duration::from_millis(5));
        let now1 = CREATED + 86_400_000;
        let first = service.analytics_at(TimeRange::All, false, now1);
        assert_eq!(first.accounts[0].sessions, 1);

        write_session(
            &sessions_dir,
            "session-b",
            metadata,
            &[json!({
                "type": "user_prompt",
                "recordedAt": CREATED,
                "payload": {"sessionId": "sess-b", "turnId": "t1", "content": "hi"}
            })],
        );
        std::thread::sleep(Duration::from_millis(20));
        let now2 = now1 + 1000;
        let second = service.analytics_at(TimeRange::All, false, now2);
        assert_eq!(second.updated_at_ms, now2);
        assert_eq!(second.accounts[0].sessions, 2);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn included_preference_is_persisted_and_applied_without_rescan() {
        let root = temp_dir("prefs");
        let sessions_dir = root.join("sessions");
        let (_pref_root, roots) = basic_root("prefs-roots", sessions_dir.clone());
        write_session(
            &sessions_dir,
            "session-a",
            json!({
                "sessionId": "sess-a",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": CREATED,
                "lastActivityAt": CREATED + 1000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": CREATED,
                "payload": {"sessionId": "sess-a", "turnId": "t1", "content": "hi"}
            })],
        );
        let service = UsageAnalyticsService::new(roots);
        let now = CREATED + 86_400_000;
        let before = service.analytics_at(TimeRange::All, false, now);
        assert!(before.accounts[0].included_in_overview);

        let saved = service.set_preference("claude", false).unwrap();
        assert!(!saved.included_in_overview);
        // No force: cached aggregation is reused, preference is read fresh.
        let after = service.analytics_at(TimeRange::All, false, now);
        assert_eq!(after.updated_at_ms, now);
        assert!(!after.accounts[0].included_in_overview);

        service.set_preference("claude", true).unwrap();
        let restored = service.analytics_at(TimeRange::All, false, now);
        assert!(restored.accounts[0].included_in_overview);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn merges_sources_and_dedupes_matching_session_ids() {
        let root = temp_dir("merged");
        let sessions_dir = root.join("sessions");
        let claude_dir = root.join("claude-projects");
        let project_dir = claude_dir.join("-work-Alpha");
        std::fs::create_dir_all(&project_dir).unwrap();
        let roots = UsageAnalyticsRoots {
            sessions_dir: Some(sessions_dir.clone()),
            claude_projects_dir: Some(claude_dir.clone()),
            preferences_path: Some(root.join("usage-analytics.json")),
            ..Default::default()
        };
        write_session(
            &sessions_dir,
            "session-a",
            json!({
                "sessionId": "shared-session",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": CREATED,
                "lastActivityAt": CREATED + 1000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": CREATED,
                "payload": {"sessionId": "shared-session", "turnId": "t1", "content": "hi"}
            })],
        );
        let claude_lines = [
            json!({
                "type": "assistant",
                "timestamp": "2026-01-01T08:00:00Z",
                "sessionId": "shared-session",
                "message": {
                    "id": "dup",
                    "role": "assistant",
                    "model": "claude-sonnet-4-5",
                    "usage": {"input_tokens": 100, "output_tokens": 20}
                }
            })
            .to_string(),
            json!({
                "type": "assistant",
                "timestamp": "2026-01-01T08:05:00Z",
                "sessionId": "cli-only-session",
                "cwd": "/work/Alpha",
                "message": {
                    "id": "cli-1",
                    "role": "assistant",
                    "model": "claude-sonnet-4-5",
                    "usage": {"input_tokens": 200, "output_tokens": 40}
                }
            })
            .to_string(),
        ];
        std::fs::write(
            project_dir.join("cli.jsonl"),
            claude_lines.join("\n"),
        )
        .unwrap();

        let service = UsageAnalyticsService::new(roots);
        let now = CREATED + 86_400_000;
        let response = service.analytics_at(TimeRange::All, true, now);
        assert_eq!(response.accounts.len(), 1);
        let account = &response.accounts[0];
        assert_eq!(account.account_id, "claude");
        assert_eq!(account.source, AccountSource::Merged);
        // One Trellis session (shared) + one CLI-only session. The duplicate
        // CLI session `shared-session` has real usage while the Trellis record
        // only has a text estimate, so the richer CLI record is kept.
        assert_eq!(account.sessions, 2);
        assert!(!account.estimated);
        assert_eq!(account.tokens.fresh_input, 300);
        assert_eq!(account.tokens.output, 60);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn priced_and_unpriced_accounts_expose_cost_and_unknown_flag() {
        let root = temp_dir("pricing");
        let sessions_dir = root.join("sessions");
        let (_pref_root, roots) = basic_root("pricing-roots", sessions_dir.clone());
        // Known model with an explicit usage_update breakdown.
        write_session(
            &sessions_dir,
            "session-known",
            json!({
                "sessionId": "known",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": CREATED,
                "lastActivityAt": CREATED + 30_000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[
                json!({
                    "type": "user_prompt",
                    "recordedAt": CREATED,
                    "payload": {"sessionId": "known", "turnId": "t1", "content": "hi"}
                }),
                json!({
                    "type": "usage_update",
                    "recordedAt": CREATED + 30_000,
                    "payload": {
                        "tokens": {
                            "cached": 1_000_000,
                            "freshInput": 2_000_000,
                            "output": 500_000,
                            "reasoning": 0
                        }
                    }
                }),
            ],
        );
        // Unknown model under a custom provider.
        write_session(
            &sessions_dir,
            "session-unknown",
            json!({
                "sessionId": "unknown",
                "stableAgentNamespace": "config:custom-acme",
                "cwd": "/work/Beta",
                "createdAt": CREATED,
                "lastActivityAt": CREATED + 10_000,
                "modelId": "acme-unknown-model"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": CREATED,
                "payload": {"sessionId": "unknown", "turnId": "t1", "content": "hi"}
            })],
        );

        let service = UsageAnalyticsService::new(roots);
        let now = CREATED + 86_400_000;
        let response = service.analytics_at(TimeRange::All, true, now);
        assert_eq!(response.accounts.len(), 2);

        let claude = response
            .accounts
            .iter()
            .find(|account| account.account_id == "claude")
            .unwrap();
        assert!(!claude.has_unknown_pricing);
        assert!(!claude.estimated);
        let cost = claude.cost.as_ref().expect("known model is priced");
        assert!((cost.cached - 0.3).abs() < 1e-9);
        assert!((cost.fresh_input - 6.0).abs() < 1e-9);
        assert!((cost.output - 7.5).abs() < 1e-9);
        assert!((cost.total - 13.8).abs() < 1e-9);
        assert!((claude.cache_saved_cost.unwrap() - 2.7).abs() < 1e-9);
        assert_eq!(claude.models.len(), 1);
        assert!((claude.models[0].cache_hit_rate.unwrap() - (1.0 / 3.0)).abs() < 1e-9);
        assert!(claude.models[0].cost.is_some());
        assert!(claude.daily_series.iter().any(|day| day.tokens == 3_500_000));
        assert!(claude.daily_series.iter().any(|day| day.cost.is_some()));
        assert_eq!(claude.projects[0].project_name, "Alpha");

        let unknown = response
            .accounts
            .iter()
            .find(|account| account.account_id == "custom:custom-acme")
            .unwrap();
        assert_eq!(unknown.provider, "custom-acme");
        assert!(unknown.has_unknown_pricing);
        assert!(unknown.cost.is_none());
        assert!(unknown.cache_saved_cost.is_none());
        assert_eq!(unknown.models[0].model_id, "acme-unknown-model");
        assert!(unknown.models[0].cost.is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn range_filter_limits_sessions_and_daily_series() {
        let root = temp_dir("range");
        let sessions_dir = root.join("sessions");
        let (_pref_root, roots) = basic_root("range-roots", sessions_dir.clone());
        let now = current_time_ms();
        let day_ms = 86_400_000u64;
        let recent = now.saturating_sub(day_ms);
        write_session(
            &sessions_dir,
            "recent",
            json!({
                "sessionId": "recent",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": recent,
                "lastActivityAt": recent + 1000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": recent,
                "payload": {"sessionId": "recent", "turnId": "t1", "content": "hi"}
            })],
        );
        write_session(
            &sessions_dir,
            "old",
            json!({
                "sessionId": "old",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": now.saturating_sub(day_ms * 40),
                "lastActivityAt": now.saturating_sub(day_ms * 40) + 1000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": now.saturating_sub(day_ms * 40),
                "payload": {"sessionId": "old", "turnId": "t1", "content": "hi"}
            })],
        );
        let service = UsageAnalyticsService::new(roots);
        let weekly = service.analytics_at(TimeRange::Days7, true, now);
        assert_eq!(weekly.accounts[0].sessions, 1);
        assert_eq!(weekly.accounts[0].daily_series.len(), 7);
        assert!(weekly.tracking_since.is_some());

        let monthly = service.analytics_at(TimeRange::Days30, true, now);
        assert_eq!(monthly.accounts[0].sessions, 1);
        let all = service.analytics_at(TimeRange::All, true, now);
        assert_eq!(all.accounts[0].sessions, 2);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn dedup_prefers_real_cli_cache_over_estimated_trellis_record() {
        let root = temp_dir("dedup-complete");
        let sessions_dir = root.join("sessions");
        let claude_dir = root.join("claude-projects");
        let project_dir = claude_dir.join("-work-Alpha");
        std::fs::create_dir_all(&project_dir).unwrap();
        let roots = UsageAnalyticsRoots {
            sessions_dir: Some(sessions_dir.clone()),
            claude_projects_dir: Some(claude_dir.clone()),
            preferences_path: Some(root.join("usage-analytics.json")),
            ..Default::default()
        };
        write_session(
            &sessions_dir,
            "session-shared",
            json!({
                "sessionId": "shared-id",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": CREATED,
                "lastActivityAt": CREATED + 1_000,
                "modelId": "claude-sonnet-4-5"
            }),
            &[json!({
                "type": "user_prompt",
                "recordedAt": CREATED,
                "payload": {"sessionId": "shared-id", "turnId": "t1", "content": "hi"}
            })],
        );
        std::fs::write(
            project_dir.join("cli.jsonl"),
            json!({
                "type": "assistant",
                "timestamp": "2026-01-01T08:00:00Z",
                "sessionId": "shared-id",
                "message": {
                    "id": "dup",
                    "role": "assistant",
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": 100,
                        "cache_read_input_tokens": 900,
                        "output_tokens": 20
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let service = UsageAnalyticsService::new(roots);
        let now = CREATED + 86_400_000;
        let response = service.analytics_at(TimeRange::All, true, now);
        assert_eq!(response.accounts.len(), 1);
        let account = &response.accounts[0];
        assert!(!account.estimated);
        assert_eq!(account.tokens.cached, 900);
        assert_eq!(account.tokens.fresh_input, 100);
        assert_eq!(account.tokens.output, 20);
        assert_eq!(account.sessions, 1);
        assert!(account.models[0].cache_hit_rate.unwrap() > 0.8);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn cross_month_continuation_filters_turns_and_clips_working_duration() {
        let root = temp_dir("cross-month");
        let sessions_dir = root.join("sessions");
        let (_pref_root, roots) = basic_root("cross-month-roots", sessions_dir.clone());
        let now = current_time_ms();
        let day_ms = 86_400_000u64;
        let old_at = now.saturating_sub(day_ms * 45);
        let mid_at = now.saturating_sub(day_ms * 3);
        let latest_at = now.saturating_sub(60_000);
        let last_activity = now.saturating_sub(1_000);
        write_session(
            &sessions_dir,
            "continued",
            json!({
                "sessionId": "continued",
                "stableAgentNamespace": "config:acp-registry:claude-acp",
                "cwd": "/work/Alpha",
                "createdAt": old_at,
                "lastActivityAt": last_activity,
                "modelId": "claude-sonnet-4-5"
            }),
            &[
                json!({
                    "type": "user_prompt",
                    "recordedAt": old_at,
                    "payload": {"sessionId": "continued", "turnId": "t1", "content": "old month"}
                }),
                json!({
                    "type": "prompt_complete",
                    "recordedAt": old_at + 60_000,
                    "payload": {"sessionId": "continued", "turnId": "t1", "stopReason": "end_turn"}
                }),
                json!({
                    "type": "user_prompt",
                    "recordedAt": mid_at,
                    "payload": {"sessionId": "continued", "turnId": "t2", "content": "three days ago"}
                }),
                json!({
                    "type": "prompt_complete",
                    "recordedAt": mid_at + 30_000,
                    "payload": {"sessionId": "continued", "turnId": "t2", "stopReason": "end_turn"}
                }),
                json!({
                    "type": "user_prompt",
                    "recordedAt": latest_at,
                    "payload": {"sessionId": "continued", "turnId": "t3", "content": "today"}
                }),
                json!({
                    "type": "prompt_complete",
                    "recordedAt": last_activity,
                    "payload": {"sessionId": "continued", "turnId": "t3", "stopReason": "end_turn"}
                }),
            ],
        );
        let service = UsageAnalyticsService::new(roots);
        let weekly = service.analytics_at(TimeRange::Days7, true, now);
        assert_eq!(weekly.accounts.len(), 1);
        let account = &weekly.accounts[0];
        assert_eq!(account.sessions, 1);
        assert_eq!(account.turns, 2, "only the two in-window turns count");
        assert_eq!(account.projects[0].turns, 2);
        assert!(
            account.working_duration_ms > 0
                && account.working_duration_ms < 5 * 60 * 1000,
            "long idle gap must be excluded, got {}",
            account.working_duration_ms
        );
        assert!(account.active_days <= 2);

        let all = service.analytics_at(TimeRange::All, true, now);
        assert_eq!(all.accounts[0].turns, 3);
        let _ = std::fs::remove_dir_all(root);
    }
}
