//! Lightweight model pricing for usage analytics.
//!
//! Prices are USD per 1M tokens. The table is intentionally small and
//! approximate: it covers the common models the host sees, and returns `None`
//! for anything it does not know. Callers must treat an unknown model as
//! unpriced (`cost: null`, `hasUnknownPricing: true`) instead of inventing a
//! number.

use crate::usage_analytics::{TokenCounts, UsageCost};

/// One model's input / cache-read / output prices in USD per 1M tokens.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ModelPrice {
    pub input: f64,
    pub cached_input: f64,
    pub output: f64,
}

impl ModelPrice {
    const fn new(input: f64, cached_input: f64, output: f64) -> Self {
        Self {
            input,
            cached_input,
            output,
        }
    }
}

/// The priced result for one token breakdown.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PricedUsage {
    pub cost: UsageCost,
    pub cache_saved_cost: f64,
}

/// Look up a model by case-insensitive substring match over the common
/// families. Unknown ids return `None` — never a guessed price.
pub(crate) fn lookup_model_price(model_id: &str) -> Option<ModelPrice> {
    let model = model_id.trim().to_ascii_lowercase();
    if model.is_empty() {
        return None;
    }

    // Claude (Anthropic)
    if model.contains("claude-opus-4-5") || model.contains("claude-opus-4.5") {
        return Some(ModelPrice::new(5.0, 0.5, 25.0));
    }
    if model.contains("claude-opus") || model.contains("opus-4") {
        return Some(ModelPrice::new(15.0, 1.5, 75.0));
    }
    if model.contains("claude-sonnet-4-5")
        || model.contains("claude-sonnet-4.5")
        || model.contains("claude-sonnet")
        || model.contains("claude-3-5-sonnet")
        || model.contains("claude-3.5-sonnet")
    {
        return Some(ModelPrice::new(3.0, 0.3, 15.0));
    }
    if model.contains("claude-haiku-4-5") || model.contains("claude-haiku-4.5") {
        return Some(ModelPrice::new(1.0, 0.1, 5.0));
    }
    if model.contains("claude-3-5-haiku") || model.contains("claude-3.5-haiku") {
        return Some(ModelPrice::new(0.8, 0.08, 4.0));
    }
    if model.contains("claude-haiku") {
        return Some(ModelPrice::new(1.0, 0.1, 5.0));
    }
    if model.contains("claude") {
        return Some(ModelPrice::new(3.0, 0.3, 15.0));
    }

    // GPT-5 / Codex (OpenAI)
    if model.contains("gpt-5-codex")
        || model.contains("gpt-5.1-codex")
        || model.contains("gpt-5.2-codex")
        || model.contains("codex")
    {
        if model.contains("codex-mini") || model.contains("mini") {
            return Some(ModelPrice::new(1.5, 0.375, 6.0));
        }
        return Some(ModelPrice::new(1.25, 0.125, 10.0));
    }
    if model.contains("gpt-5-nano") {
        return Some(ModelPrice::new(0.05, 0.005, 0.4));
    }
    if model.contains("gpt-5-mini") {
        return Some(ModelPrice::new(0.25, 0.025, 2.0));
    }
    if model.contains("gpt-5") {
        return Some(ModelPrice::new(1.25, 0.125, 10.0));
    }
    if model.contains("gpt-4.1-mini") || model.contains("gpt-4.1-nano") {
        return Some(ModelPrice::new(0.4, 0.1, 1.6));
    }
    if model.contains("gpt-4.1") {
        return Some(ModelPrice::new(2.0, 0.5, 8.0));
    }
    if model.contains("gpt-4o-mini") {
        return Some(ModelPrice::new(0.15, 0.075, 0.6));
    }
    if model.contains("gpt-4o") {
        return Some(ModelPrice::new(2.5, 1.25, 10.0));
    }

    // Gemini (Google)
    if model.contains("gemini-2.5-pro") {
        return Some(ModelPrice::new(1.25, 0.31, 10.0));
    }
    if model.contains("gemini-2.5-flash") {
        return Some(ModelPrice::new(0.3, 0.075, 2.5));
    }
    if model.contains("gemini-2.0-flash") || model.contains("gemini-2-flash") {
        return Some(ModelPrice::new(0.1, 0.025, 0.4));
    }
    if model.contains("gemini-1.5-pro") {
        return Some(ModelPrice::new(1.25, 0.3125, 5.0));
    }
    if model.contains("gemini-1.5-flash") {
        return Some(ModelPrice::new(0.075, 0.01875, 0.3));
    }
    if model.contains("gemini") {
        return Some(ModelPrice::new(1.25, 0.31, 10.0));
    }

    // DeepSeek
    if model.contains("deepseek-reasoner") || model.contains("deepseek-r1") {
        return Some(ModelPrice::new(0.55, 0.14, 2.19));
    }
    if model.contains("deepseek") {
        return Some(ModelPrice::new(0.27, 0.07, 1.1));
    }

    // MiniMax
    if model.contains("minimax") {
        return Some(ModelPrice::new(0.3, 0.03, 1.2));
    }

    None
}

/// Convert a token breakdown into USD costs, or `None` when the model has no
/// price in the table. `reasoning` is billed at the output rate; `cached` is
/// billed at the cache-read rate and its savings are measured against the
/// fresh-input rate.
pub(crate) fn compute_cost(model_id: &str, tokens: &TokenCounts) -> Option<PricedUsage> {
    let price = lookup_model_price(model_id)?;
    let per_million = |count: u64, unit: f64| count as f64 / 1_000_000.0 * unit;

    let cached = per_million(tokens.cached, price.cached_input);
    let fresh_input = per_million(tokens.fresh_input, price.input);
    let output = per_million(tokens.output, price.output);
    let reasoning = per_million(tokens.reasoning, price.output);
    let total = cached + fresh_input + output + reasoning;
    let cache_saved_cost =
        per_million(tokens.cached, (price.input - price.cached_input).max(0.0));

    Some(PricedUsage {
        cost: UsageCost {
            cached,
            fresh_input,
            output,
            reasoning,
            total,
        },
        cache_saved_cost,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_model_costs_and_cache_savings_use_the_rate_card() {
        let tokens = TokenCounts {
            cached: 1_000_000,
            fresh_input: 2_000_000,
            output: 500_000,
            reasoning: 250_000,
        };
        let price = lookup_model_price("claude-sonnet-4-5").expect("known model");
        assert_eq!(price, ModelPrice::new(3.0, 0.3, 15.0));

        let priced = compute_cost("anthropic/claude-sonnet-4-5", &tokens).expect("priced");
        assert!((priced.cost.cached - 0.3).abs() < 1e-9);
        assert!((priced.cost.fresh_input - 6.0).abs() < 1e-9);
        assert!((priced.cost.output - 7.5).abs() < 1e-9);
        assert!((priced.cost.reasoning - 3.75).abs() < 1e-9);
        assert!((priced.cost.total - 17.55).abs() < 1e-9);
        // 1M cached tokens save (input 3.0 - cached 0.3) = $2.70.
        assert!((priced.cache_saved_cost - 2.7).abs() < 1e-9);
    }

    #[test]
    fn unknown_model_is_unpriced_never_guessed() {
        assert!(lookup_model_price("totally-unknown-model").is_none());
        assert!(compute_cost("totally-unknown-model", &TokenCounts::default()).is_none());
        assert!(lookup_model_price("").is_none());
    }

    #[test]
    fn reasoning_is_billed_at_output_rate_and_common_families_are_covered() {
        let tokens = TokenCounts {
            cached: 0,
            fresh_input: 0,
            output: 0,
            reasoning: 1_000_000,
        };
        let priced = compute_cost("gpt-5-codex", &tokens).expect("priced");
        assert!((priced.cost.reasoning - 10.0).abs() < 1e-9);
        assert!((priced.cost.total - 10.0).abs() < 1e-9);

        for model in [
            "claude-opus-4-5",
            "claude-sonnet-4-5",
            "gpt-5",
            "gpt-5-codex",
            "gemini-2.5-pro",
            "deepseek-chat",
            "MiniMax-M2",
        ] {
            assert!(
                lookup_model_price(model).is_some(),
                "expected a price for {model}"
            );
        }
    }
}
