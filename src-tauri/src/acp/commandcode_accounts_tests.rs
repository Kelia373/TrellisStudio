use super::*;
use serde_json::json;

#[test]
fn names_are_trimmed_and_bounded() {
    assert_eq!(validate_name(" Work ").unwrap(), "Work");
    assert!(validate_name("   ").is_err());
    assert!(validate_name(&"x".repeat(MAX_NAME_CHARS + 1)).is_err());
    assert!(validate_name("bad\nname").is_err());
}

#[test]
fn credits_usage_is_a_percentage_of_plan_and_purchased_credits() {
    let credits = json!({
        "credits": {
            "monthlyCredits": 80.0,
            "purchasedCredits": 20.0,
            "freeCredits": 0.0,
            "planId": "goat"
        }
    });
    let subscription = json!({
        "data": {
            "planId": "goat",
            "currentPeriodStart": "2025-12-01T00:00:00Z",
            "currentPeriodEnd": "2026-01-01T00:00:00Z"
        }
    });
    let summary = json!({ "totalCost": 50.0 });
    let entry = usage_entry(
        "default",
        Some(&credits),
        Some(&subscription),
        Some(&summary),
    );
    assert_eq!(entry["accountId"], "default");
    assert_eq!(entry["status"], "ok");
    assert_eq!(entry["planType"], "goat");
    let percent = entry["windows"][0]["percent"].as_f64().unwrap();
    assert!((percent - 50.0).abs() < f64::EPSILON);
    assert_eq!(entry["windows"][0]["resetsAt"], "2026-01-01T00:00:00Z");
}

#[test]
fn no_credits_means_zero_percent() {
    let credits = json!({ "credits": { "monthlyCredits": 0.0 } });
    let entry = usage_entry("default", Some(&credits), None, Some(&json!({ "totalCost": 5.0 })));
    assert_eq!(entry["windows"][0]["percent"], 0.0);
    assert_eq!(entry["planType"], Value::Null);
}
