use std::time::Duration;

use serde_json::json;

use super::{QuotaKind, QuotaStatus, deepseek, fetch_quota_with_timeout, minimax, moonshot, openrouter, quota_client, siliconflow};

#[test]
fn minimax_parses_5h_and_weekly_windows_with_reset_info() {
    let payload = json!({
        "model_remains": [{
            "current_interval_total_count": 100,
            "current_interval_usage_count": 25,
            "current_interval_remaining_count": 75,
            "end_time": 1_700_003_600_000i64,
            "current_week_total_count": 1000,
            "current_week_usage_count": 400,
            "weekly_end_time": 1_700_500_000_000i64,
            "remains_time": 3_600_000
        }]
    });
    let reading = minimax::parse(&payload, 1_700_000_000_000).unwrap();
    let windows = reading.windows.unwrap();
    assert_eq!(windows.len(), 2);
    assert_eq!(windows[0].label, "5-hour");
    assert!((windows[0].used_percent - 25.0).abs() < 0.001);
    assert_eq!(windows[0].resets_at, Some(1_700_003_600_000));
    assert_eq!(windows[0].reset_text.as_deref(), Some("1h"));
    assert_eq!(windows[1].label, "Weekly");
    assert!((windows[1].used_percent - 40.0).abs() < 0.001);
    assert!(reading.balance.is_none());
}

#[test]
fn balance_adapters_parse_their_provider_shapes() {
    let deepseek = deepseek::parse(&json!({
        "balance_infos": [{ "currency": "CNY", "total_balance": "12.50" }]
    }))
    .unwrap()
    .balance
    .unwrap();
    assert_eq!(deepseek.amount, 12.5);
    assert_eq!(deepseek.currency, "CNY");

    let openrouter_reading = openrouter::parse(&json!({
        "data": { "limit": 100.0, "limit_remaining": 75.0, "usage": 25.0, "limit_reset": "monthly" }
    }))
    .unwrap();
    let openrouter_balance = openrouter_reading.balance.unwrap();
    assert_eq!(openrouter_balance.amount, 75.0);
    assert_eq!(openrouter_balance.currency, "USD");
    let windows = openrouter_reading.windows.unwrap();
    assert!((windows[0].used_percent - 25.0).abs() < 0.001);
    assert_eq!(windows[0].reset_text.as_deref(), Some("monthly"));

    let moonshot_balance = moonshot::parse(&json!({
        "data": { "available_balance": 8.25 }
    }))
    .unwrap()
    .balance
    .unwrap();
    assert_eq!(moonshot_balance.amount, 8.25);
    let silicon_balance = siliconflow::parse(&json!({
        "data": { "totalBalance": "3.75" }
    }))
    .unwrap()
    .balance
    .unwrap();
    assert_eq!(silicon_balance.amount, 3.75);
}

#[tokio::test]
async fn bailian_token_plan_is_unsupported_with_clear_message_without_a_probe() {
    for base_url in [
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
        "https://bailian.aliyuncs.com/v1",
        "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic",
        "https://coding.dashscope.aliyuncs.com/v1",
        "https://maas.aliyuncs.com/v1",
        "https://custom.bailian.aliyuncs.com/v1",
    ] {
        let quota =
            fetch_quota_with_timeout(base_url, "sk-secret", Duration::from_millis(10)).await;
        assert_eq!(quota.status, QuotaStatus::Unsupported, "{base_url}: {quota:?}");
        assert_eq!(quota.kind, None);
        assert!(quota.windows.is_none());
        assert!(quota.balance.is_none());
        assert_eq!(
            quota.message.as_deref(),
            Some("该服务暂不支持自动查额度"),
            "{base_url}"
        );
    }
}

#[test]
fn bailian_host_suffix_matching_does_not_accept_lookalikes() {
    assert!(super::is_known_unsupported_quota_host(
        "token-plan.cn-beijing.maas.aliyuncs.com"
    ));
    assert!(super::is_known_unsupported_quota_host(
        "coding.dashscope.aliyuncs.com"
    ));
    assert!(!super::is_known_unsupported_quota_host(
        "evilmaas.aliyuncs.com"
    ));
    assert!(!super::is_known_unsupported_quota_host(
        "maas.aliyuncs.com.evil.example"
    ));
}

#[tokio::test]
async fn unknown_domains_are_unsupported_without_a_request() {
    let quota = fetch_quota_with_timeout("https://example.com/v1", "sk-secret", Duration::from_millis(10)).await;
    assert_eq!(quota.status, QuotaStatus::Unsupported);
    assert_eq!(quota.kind, None);
    assert!(quota.message.is_none());
}

#[test]
fn minimax_parses_percent_string_and_number_fields_with_reset_info() {
    let payload = json!({
        "model_remains": [{
            "current_interval_used_percent": "0%",
            "current_weekly_used_percent": 12.5,
            "end_time": 1_700_003_600_000i64,
            "weekly_end_time": 1_700_500_000_000i64,
            "remains_time": 3_600_000
        }]
    });
    let reading = minimax::parse(&payload, 1_700_000_000_000).unwrap();
    let windows = reading.windows.unwrap();
    assert_eq!(windows.len(), 2);
    assert_eq!(windows[0].label, "5-hour");
    assert!((windows[0].used_percent - 0.0).abs() < 0.001);
    assert_eq!(windows[0].resets_at, Some(1_700_003_600_000));
    assert_eq!(windows[0].reset_text.as_deref(), Some("1h"));
    assert_eq!(windows[1].label, "Weekly");
    assert!((windows[1].used_percent - 12.5).abs() < 0.001);
    assert_eq!(windows[1].resets_at, Some(1_700_500_000_000));
}

#[test]
fn minimax_falls_back_to_the_public_host_for_official_api_origins() {
    let expected = "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains";
    assert_eq!(minimax::fallback_url("https://api.minimax.cn"), expected);
    assert_eq!(minimax::fallback_url("https://api.minimaxi.com"), expected);
    assert_eq!(
        minimax::fallback_url("http://127.0.0.1:4321"),
        "http://127.0.0.1:4321/v1/api/openplatform/coding_plan/remains"
    );
}

async fn serve_sequence(
    responses: Vec<(u16, &'static str)>,
) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        for (status, body) in responses {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let reason = if status == 200 { "OK" } else { "Not Found" };
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });
    (format!("http://{addr}"), handle)
}

#[tokio::test]
async fn generic_relay_probes_billing_subscription_and_usage_then_user_balance() {
    let (origin, handle) = serve_sequence(vec![
        (200, r#"{"hard_limit_usd":10}"#),
        (200, r#"{"total_usage":250}"#),
    ])
    .await;
    let quota = fetch_quota_with_timeout(&origin, "sk-relay", Duration::from_secs(2)).await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(quota.kind, Some(QuotaKind::Balance));
    let balance = quota.balance.unwrap();
    assert!((balance.amount - 7.5).abs() < 0.001);
    assert_eq!(balance.currency, "USD");
    handle.await.unwrap();

    let (origin, handle) = serve_sequence(vec![
        (404, ""),
        (
            200,
            r#"{"data":{"balance_infos":[{"currency":"CNY","total_balance":"8.50"}]}}"#,
        ),
    ])
    .await;
    let quota = fetch_quota_with_timeout(&origin, "sk-relay", Duration::from_secs(2)).await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(quota.kind, Some(QuotaKind::Balance));
    let balance = quota.balance.unwrap();
    assert!((balance.amount - 8.5).abs() < 0.001);
    assert_eq!(balance.currency, "CNY");
    handle.await.unwrap();
}

#[tokio::test]
async fn generic_relay_misses_are_silently_unsupported() {
    let (origin, handle) = serve_sequence(vec![(404, ""), (404, "")]).await;
    let quota = fetch_quota_with_timeout(&origin, "sk-relay", Duration::from_secs(2)).await;
    assert_eq!(quota.status, QuotaStatus::Unsupported);
    assert_eq!(quota.kind, None);
    assert!(quota.balance.is_none());
    assert!(quota.message.is_none());
    handle.await.unwrap();
}

#[tokio::test]
async fn missing_key_is_a_structured_error_and_never_echoes_a_key() {
    let quota = fetch_quota_with_timeout("https://api.deepseek.com", "   ", Duration::from_millis(10)).await;
    assert_eq!(quota.status, QuotaStatus::Error);
    assert_eq!(quota.kind, None);
    assert!(quota.message.unwrap().to_ascii_lowercase().contains("no api key"));
    let parsed = minimax::parse(&json!({ "model_remains": [] }), 0);
    assert!(parsed.is_err());
    assert_eq!(QuotaKind::Balance, QuotaKind::Balance);
}

#[test]
fn minimax_candidate_order_prefers_public_mainland_route_only_for_official_origins() {
    assert_eq!(
        minimax::candidate_urls("https://api.minimax.cn"),
        vec![
            "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains".to_string(),
            "https://api.minimax.cn/v1/token_plan/remains".to_string(),
            "https://api.minimax.cn/v1/api/openplatform/coding_plan/remains".to_string(),
        ]
    );
    assert_eq!(
        minimax::candidate_urls("https://api.minimaxi.com"),
        vec![
            "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains".to_string(),
            "https://api.minimaxi.com/v1/token_plan/remains".to_string(),
            "https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains".to_string(),
        ]
    );
    assert_eq!(
        minimax::candidate_urls("http://127.0.0.1:4321"),
        vec![
            "http://127.0.0.1:4321/v1/token_plan/remains".to_string(),
            "http://127.0.0.1:4321/v1/api/openplatform/coding_plan/remains".to_string(),
        ]
    );
}

#[tokio::test]
async fn minimax_fetch_continues_after_http_failure_and_parse_failure() {
    let (origin, handle) = serve_sequence(vec![(404, ""), (404, "")]).await;
    let client = quota_client(Duration::from_secs(2)).unwrap();
    let error = minimax::fetch(
        &client,
        &origin,
        "sk-secret",
        Duration::from_secs(2),
        1_700_000_000_000,
    )
    .await
    .unwrap_err();
    assert!(!error.contains("sk-secret"), "{error}");
    handle.await.unwrap();

    let valid = r#"{"model_remains":[{"current_interval_total_count":10,"current_interval_usage_count":2,"current_week_total_count":100,"current_week_usage_count":10}]}"#;
    // The local origin has two candidates: a parse failure on the first must
    // continue to the second candidate instead of returning early.
    let (origin, handle) = serve_sequence(vec![
        (200, r#"{"base_resp":{"status_code":1004,"status_msg":"parse this later"}}"#),
        (200, valid),
    ])
    .await;
    let client = quota_client(Duration::from_secs(2)).unwrap();
    let (reading, _) = minimax::fetch(
        &client,
        &origin,
        "sk-secret",
        Duration::from_secs(2),
        1_700_000_000_000,
    )
    .await
    .unwrap();
    assert_eq!(reading.windows.unwrap().len(), 2);
    handle.await.unwrap();
}

#[tokio::test]
async fn minimax_fetch_continues_after_unusable_json_and_succeeds_on_next_candidate() {
    let valid = r#"{"model_remains":[{"current_interval_total_count":10,"current_interval_usage_count":2,"current_week_total_count":100,"current_week_usage_count":10}]}"#;
    let (origin, handle) = serve_sequence(vec![
        (404, ""),
        (200, valid),
    ])
    .await;
    let client = quota_client(Duration::from_secs(2)).unwrap();
    let (reading, _) = minimax::fetch(
        &client,
        &origin,
        "sk-secret",
        Duration::from_secs(2),
        1_700_000_000_000,
    )
    .await
    .unwrap();
    let windows = reading.windows.unwrap();
    assert_eq!(windows.len(), 2);
    assert!((windows[0].used_percent - 20.0).abs() < 0.001);
    handle.await.unwrap();
}

#[test]
fn minimax_parses_remaining_percentage_fields_from_the_live_coding_plan_shape() {
    let payload = json!({
        "model_remains": [{
            "current_interval_total_count": 0,
            "current_interval_usage_count": 0,
            "model_name": "general",
            "current_weekly_total_count": 0,
            "current_weekly_usage_count": 0,
            "end_time": 1_798_242_699_080i64,
            "weekly_end_time": 1_798_829_499_080i64,
            "remains_time": 17_150_962,
            "current_interval_remaining_percent": 99,
            "current_weekly_remaining_percent": "97.5%"
        }],
        "base_resp": { "status_code": 0, "status_msg": "success" }
    });
    let reading = minimax::parse(&payload, 1_798_224_699_080).unwrap();
    let windows = reading.windows.unwrap();
    assert_eq!(windows.len(), 2);
    assert_eq!(windows[0].label, "5-hour");
    assert!((windows[0].used_percent - 1.0).abs() < 0.001);
    assert_eq!(windows[0].resets_at, Some(1_798_242_699_080));
    assert_eq!(windows[0].reset_text.as_deref(), Some("5h"));
    assert_eq!(windows[1].label, "Weekly");
    assert!((windows[1].used_percent - 2.5).abs() < 0.001);
    assert_eq!(windows[1].resets_at, Some(1_798_829_499_080));
}
