//! Pure quota-popover view rules (`components/shell/quota/quota-summary.ts`):
//! display mode (Remaining vs Used), density (Detailed vs Compact), provider
//! ordering, compact window labels, sentence-case reset labels, and tightest
//! trigger aggregation across Antigravity, Claude Code and Codex.

use serde_json::Value;

use crate::settings::accounts::{
    self as rules, AccountTone, Meter, Provider, Readiness, UsageTone,
};

/// Provider order in the Level-1 menu (matches React `use-quota-overview.ts`).
pub const PROVIDERS: [Provider; 3] = [Provider::Antigravity, Provider::Claude, Provider::Codex];

/// Whether percentages and bar fills show remaining quota or used quota.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DisplayMode {
    #[default]
    Remaining,
    Used,
}

impl DisplayMode {
    #[must_use]
    pub fn toggle(self) -> Self {
        match self {
            Self::Remaining => Self::Used,
            Self::Used => Self::Remaining,
        }
    }

    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::Remaining => "Remaining",
            Self::Used => "Used",
        }
    }
}

/// Level-1 overview row density.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Density {
    #[default]
    Detailed,
    Compact,
}

impl Density {
    #[must_use]
    pub fn index(self) -> usize {
        match self {
            Self::Detailed => 0,
            Self::Compact => 1,
        }
    }

    #[must_use]
    pub fn from_index(i: usize) -> Self {
        match i {
            1 => Self::Compact,
            _ => Self::Detailed,
        }
    }
}

/// Convert host used% (0–100) to the displayed percentage for Remaining or Used mode.
#[must_use]
pub fn display_percent(used_percent: f64, mode: DisplayMode) -> i64 {
    let clamped = used_percent.round().clamp(0.0, 100.0) as i64;
    match mode {
        DisplayMode::Remaining => 100 - clamped,
        DisplayMode::Used => clamped,
    }
}

/// Width fraction (0.0–1.0) for a quota progress bar. Any non-zero displayed
/// value retains a small visible sliver (2%).
#[must_use]
pub fn bar_fill_fraction(used_percent: f64, mode: DisplayMode) -> f32 {
    let value = display_percent(used_percent, mode);
    if value <= 0 {
        0.0
    } else {
        (value.clamp(2, 100) as f32) / 100.0
    }
}

/// Sentence-case reset label ("Resets in 4h 42m").
#[must_use]
pub fn sentence_reset(at_ms: Option<f64>, now_ms: f64) -> Option<String> {
    let raw = rules::format_reset(at_ms, now_ms)?;
    let mut chars = raw.chars();
    Some(chars.next().map_or_else(String::new, |c| c.to_uppercase().collect::<String>() + chars.as_str()))
}

/// Compact window label for the Level-1 two-column mini-bar grid.
#[must_use]
pub fn short_label(provider: Provider, label: &str) -> String {
    match provider {
        Provider::Claude | Provider::Codex => match label {
            "5-hour" => "5h".to_owned(),
            "Weekly" => "Weekly".to_owned(),
            other => other
                .strip_prefix("Weekly · ")
                .map_or_else(|| other.to_owned(), |scope| format!("{scope} Wk")),
        },
        Provider::Antigravity => {
            let cleaned = label
                .replace(" Models", "")
                .replace(" Model", "")
                .replace(" Limit Remaining", "")
                .replace(" Remaining", "")
                .replace(" · ", " ")
                .replace("Weekly", "Wk")
                .replace("5-hour", "5h");
            let trimmed = cleaned.trim();
            if trimmed.is_empty() {
                label.to_owned()
            } else {
                trimmed.to_owned()
            }
        }
    }
}

/// Full label for the Level-2 detail flyout (strips redundant "Limit Remaining").
#[must_use]
pub fn full_label(provider: Provider, label: &str) -> String {
    if provider != Provider::Antigravity {
        return label.to_owned();
    }
    let cleaned = label
        .replace(" Limit Remaining", "")
        .replace(" Remaining", "");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        label.to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// One normalized account entry for the quota flyout.
#[derive(Clone, Debug, PartialEq)]
pub struct AccountSummary {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub plan: Option<String>,
    pub tone: AccountTone,
    pub status_label: &'static str,
    pub meters: Vec<Meter>,
    pub primary: Option<Meter>,
    pub checked_at: Option<f64>,
}

/// Tightest quota reading across all providers for the Rail footer trigger.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TriggerSummary {
    pub percent: Option<i64>,
    pub provider_name: Option<&'static str>,
    pub tone: Option<UsageTone>,
}

/// Pick the most-used meter in `meters`.
#[must_use]
pub fn tightest_meter(meters: &[Meter]) -> Option<Meter> {
    meters
        .iter()
        .max_by(|a, b| a.percent.total_cmp(&b.percent))
        .cloned()
}

/// Build the normalized active account and saved accounts for `provider`.
#[must_use]
pub fn summarize_accounts(
    provider: Provider,
    snapshot: Option<&Value>,
    usage_by_id: &std::collections::BTreeMap<String, Value>,
    loading: bool,
) -> (Option<AccountSummary>, Vec<AccountSummary>) {
    let default_id = snapshot
        .and_then(|s| s.get("defaultAccountId"))
        .and_then(Value::as_str);
    let Some(accounts) = snapshot.and_then(|s| s.get("accounts")).and_then(Value::as_array) else {
        return (None, Vec::new());
    };

    let mut list: Vec<AccountSummary> = accounts
        .iter()
        .map(|account| {
            let id = account.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
            let name = account.get("name").and_then(Value::as_str).unwrap_or_default().to_owned();
            let is_default = default_id == Some(id.as_str());
            let usage = usage_by_id.get(&id);
            let readiness = Readiness::of(account, usage);
            let status_str = usage.and_then(|u| u.get("status")).and_then(Value::as_str);

            let meters = if readiness == Readiness::SignedOut {
                Vec::new()
            } else {
                rules::meters(provider, usage)
            };
            let primary = tightest_meter(&meters);
            let tone = if readiness == Readiness::SignedOut {
                AccountTone::SignedOut
            } else if readiness == Readiness::Unconfirmed {
                AccountTone::Unknown
            } else if let Some(ref p) = primary {
                match rules::usage_tone(p.percent) {
                    UsageTone::Critical => AccountTone::Critical,
                    UsageTone::Warning => AccountTone::Warning,
                    UsageTone::Normal => AccountTone::Ok,
                }
            } else {
                AccountTone::Ok
            };

            let status_label = if readiness == Readiness::SignedOut {
                "Signed out"
            } else {
                match status_str {
                    Some("ok") if !meters.is_empty() => "Signed in",
                    Some("ok") => "No usage yet",
                    Some("not_checked") => "Usage unknown: not checked yet",
                    Some("unavailable") => "No plan limits",
                    Some("error") => "Usage unavailable",
                    None if loading => "Loading…",
                    None if provider == Provider::Antigravity => "Usage unknown: not checked yet",
                    _ => "No plan limits",
                }
            };

            let plan_key = if provider == Provider::Claude { "subscriptionType" } else { "planType" };
            let plan = rules::plan_label(usage.and_then(|u| u.get(plan_key)).and_then(Value::as_str));
            let checked_at = usage
                .and_then(|u| u.get("checkedAt"))
                .and_then(Value::as_f64)
                .filter(|v| *v > 0.0);

            AccountSummary {
                id,
                name,
                is_default,
                plan,
                tone,
                status_label,
                meters,
                primary,
                checked_at,
            }
        })
        .collect();

    if list.is_empty() {
        return (None, Vec::new());
    }
    let active_idx = list.iter().position(|a| a.is_default).unwrap_or(0);
    let active = list.remove(active_idx);
    (Some(active), list)
}

/// Short status label shown on a Level-1 row when there are no active windows.
#[must_use]
pub fn provider_status_label(
    loading: bool,
    has_error: bool,
    active: Option<&AccountSummary>,
) -> &'static str {
    if loading {
        return "Loading…";
    }
    if has_error {
        return "Unavailable";
    }
    let Some(account) = active else {
        return "No accounts";
    };
    match account.status_label {
        "Usage unknown: not checked yet" => "Not checked yet",
        "No plan limits" => "No subscription",
        other => other,
    }
}

/// Compute the Rail footer trigger summary from the tightest active meter
/// across all providers.
#[must_use]
pub fn trigger_summary(
    primaries: &[(Provider, Option<&Meter>)],
    mode: DisplayMode,
) -> TriggerSummary {
    let mut best: Option<(Provider, f64)> = None;
    for &(provider, meter) in primaries {
        let Some(m) = meter else { continue };
        if best.is_none_or(|(_, top)| m.percent > top) {
            best = Some((provider, m.percent));
        }
    }
    match best {
        None => TriggerSummary::default(),
        Some((provider, used)) => TriggerSummary {
            percent: Some(display_percent(used, mode)),
            provider_name: Some(provider.heading()),
            tone: Some(rules::usage_tone(used)),
        },
    }
}

#[cfg(test)]
#[path = "quota_tests.rs"]
mod tests;
