//! Health handshake: normal 2xx, auth failure (401), timeout, and that the key
//! never leaks into a reply, a message or a debug line.

use std::time::Duration;

use super::{
    ApiProviderHealth, ApiProviderKind, CheckApiProviderHealthRequest,
    check_health_auto_detect_with_timeout, check_health_with_timeout, preferred_kind,
};

async fn serve_once(response: String) -> (String, tokio::task::JoinHandle<String>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 8192];
        let read = stream.read(&mut buf).await.unwrap_or(0);
        let request = String::from_utf8_lossy(&buf[..read]).to_string();
        stream.write_all(response.as_bytes()).await.unwrap();
        let _ = stream.shutdown().await;
        request
    });
    (format!("http://{addr}"), handle)
}

async fn serve_sequence(responses: Vec<String>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let mut seen = Vec::new();
        for response in responses {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 16384];
            let read = stream.read(&mut buf).await.unwrap_or(0);
            seen.push(String::from_utf8_lossy(&buf[..read]).to_string());
            stream.write_all(response.as_bytes()).await.unwrap();
            let _ = stream.shutdown().await;
        }
        seen
    });
    (format!("http://{addr}"), handle)
}

fn ok_response(body: &str) -> String {
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn status_response(code: u16, reason: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

#[tokio::test]
async fn a_healthy_openai_compatible_provider_returns_ok_and_counts_models() {
    let response = ok_response(r#"{"data":[{"id":"gpt-5"},{"id":"gpt-5-mini"}]}"#);
    let (base_url, handle) = serve_once(response).await;
    let key = "sk-health-secret";

    let health: ApiProviderHealth = check_health_with_timeout(
        ApiProviderKind::OpenAiCompatible,
        &base_url,
        key,
        Duration::from_secs(2),
    )
    .await;

    assert!(health.ok, "{health:?}");
    assert_eq!(health.status_code, Some(200));
    assert_eq!(health.model_count, Some(2));
    assert_eq!(health.models, vec!["gpt-5", "gpt-5-mini"]);
    assert!(health.message.contains("succeeded"), "{}", health.message);
    assert!(!health.message.contains(key), "{}", health.message);
    let request = handle.await.unwrap();
    assert!(request.starts_with("GET /models "), "{request}");
    assert!(
        request.to_ascii_lowercase().contains("authorization: bearer sk-health-secret"),
        "{request}"
    );
}

#[tokio::test]
async fn a_healthy_anthropic_provider_uses_v1_models_and_anthropic_headers() {
    let response = ok_response(r#"{"data":[{"id":"claude-sonnet"}]}"#);
    let (base_url, handle) = serve_once(response).await;

    let health = check_health_with_timeout(
        ApiProviderKind::Anthropic,
        &base_url,
        "sk-ant-secret",
        Duration::from_secs(2),
    )
    .await;

    assert!(health.ok, "{health:?}");
    assert_eq!(health.model_count, Some(1));
    let request = handle.await.unwrap();
    let lower = request.to_ascii_lowercase();
    assert!(lower.starts_with("get /v1/models "), "{request}");
    assert!(lower.contains("x-api-key: sk-ant-secret"), "{request}");
    assert!(lower.contains("anthropic-version: 2023-06-01"), "{request}");
}

#[tokio::test]
async fn a_401_is_a_structured_failure_and_never_echoes_the_key() {
    let (base_url, handle) = serve_once(
        "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
    )
    .await;
    let key = "sk-do-not-print";

    let health = check_health_with_timeout(
        ApiProviderKind::OpenAiCompatible,
        &base_url,
        key,
        Duration::from_secs(2),
    )
    .await;

    assert!(!health.ok);
    assert_eq!(health.status_code, Some(401));
    assert_eq!(health.model_count, None);
    assert!(health.message.contains("401"), "{}", health.message);
    let shown = format!("{health:?}");
    assert!(!shown.contains(key), "{shown}");
    assert!(!health.message.contains(key), "{}", health.message);
    let wire = serde_json::to_string(&health).unwrap();
    assert!(!wire.contains(key), "{wire}");
    assert!(wire.contains("\"ok\":false"), "{wire}");
    handle.await.unwrap();
}

#[tokio::test]
async fn a_silent_provider_times_out_with_a_structured_failure() {
    use tokio::io::AsyncReadExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 128];
        let _ = stream.read(&mut buf).await;
        // Hold the socket open without answering until the client gives up.
        tokio::time::sleep(Duration::from_secs(2)).await;
    });

    let started = std::time::Instant::now();
    let key = "sk-timeout-secret";
    let health = check_health_with_timeout(
        ApiProviderKind::OpenAiCompatible,
        &format!("http://{addr}"),
        key,
        Duration::from_millis(120),
    )
    .await;

    assert!(!health.ok);
    assert_eq!(health.status_code, None);
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "the probe must respect its timeout"
    );
    assert!(health.message.to_ascii_lowercase().contains("timed out"), "{}", health.message);
    assert!(!health.message.contains(key), "{}", health.message);
    server.abort();
}

#[tokio::test]
async fn a_missing_key_is_a_structured_failure_not_a_request() {
    let health = check_health_with_timeout(
        ApiProviderKind::OpenAiCompatible,
        "http://127.0.0.1:9/v1",
        "   ",
        Duration::from_millis(100),
    )
    .await;
    assert!(!health.ok);
    assert_eq!(health.status_code, None);
    assert!(health.message.to_ascii_lowercase().contains("no api key"), "{}", health.message);
}

#[test]
fn the_health_request_debug_line_never_carries_the_key() {
    let request = CheckApiProviderHealthRequest {
        provider_id: Some("apip-1".into()),
        kind: Some(ApiProviderKind::Anthropic),
        base_url: Some("https://api.example.com".into()),
        api_key: Some("sk-request-secret".into()),
        auto_detect: true,
    };
    let shown = format!("{request:?}");
    assert!(!shown.contains("sk-request-secret"), "{shown}");
    assert!(shown.contains("<redacted>"), "{shown}");
}

#[tokio::test]
async fn anthropic_models_404_falls_back_to_a_tiny_messages_probe() {
    let (base_url, handle) = serve_sequence(vec![
        status_response(404, "Not Found", r#"{"error":"missing"}"#),
        status_response(400, "Bad Request", r#"{"error":"model not specified"}"#),
    ])
    .await;
    let key = "sk-ant-fallback-secret";

    let health = check_health_with_timeout(
        ApiProviderKind::Anthropic,
        &format!("{base_url}/apps/anthropic"),
        key,
        Duration::from_secs(2),
    )
    .await;

    assert!(health.ok, "{health:?}");
    assert_eq!(health.status_code, Some(400));
    assert_eq!(health.model_count, None);
    assert!(health.models.is_empty());
    assert_eq!(health.detected_kind, Some(ApiProviderKind::Anthropic));
    assert!(health.message.contains("model list"), "{}", health.message);
    assert!(health.message.contains("manual"), "{}", health.message);
    assert!(!health.message.contains(key), "{}", health.message);

    let requests = handle.await.unwrap();
    assert_eq!(requests.len(), 2);
    assert!(
        requests[0].starts_with("GET /apps/anthropic/v1/models "),
        "{}",
        requests[0]
    );
    let probe = &requests[1];
    assert!(
        probe.starts_with("POST /apps/anthropic/v1/messages "),
        "{probe}"
    );
    let lower = probe.to_ascii_lowercase();
    assert!(lower.contains(&format!("x-api-key: {key}")), "{probe}");
    assert!(lower.contains("anthropic-version: 2023-06-01"), "{probe}");
    assert!(lower.contains("content-type: application/json"), "{probe}");
    assert!(lower.contains("\"max_tokens\":1"), "{probe}");
}

#[tokio::test]
async fn anthropic_messages_fallback_401_is_reported_as_an_auth_failure() {
    let (base_url, handle) = serve_sequence(vec![
        status_response(404, "Not Found", "{}"),
        status_response(401, "Unauthorized", r#"{"error":"bad key"}"#),
    ])
    .await;
    let key = "sk-ant-bad-fallback-secret";

    let health = check_health_with_timeout(
        ApiProviderKind::Anthropic,
        &base_url,
        key,
        Duration::from_secs(2),
    )
    .await;

    assert!(!health.ok);
    assert_eq!(health.status_code, Some(401));
    assert!(
        health.message.contains("Authentication failed"),
        "{}",
        health.message
    );
    assert!(health.message.contains("401"), "{}", health.message);
    assert!(health.detected_kind.is_none());
    assert!(!health.message.contains(key), "{}", health.message);
    assert!(!format!("{health:?}").contains(key));
    handle.await.unwrap();
}

#[tokio::test]
async fn anthropic_models_and_messages_both_404_report_a_missing_endpoint() {
    let (base_url, handle) = serve_sequence(vec![
        status_response(404, "Not Found", "{}"),
        status_response(404, "Not Found", "{}"),
    ])
    .await;

    let health = check_health_with_timeout(
        ApiProviderKind::Anthropic,
        &base_url,
        "sk-ant-missing",
        Duration::from_secs(2),
    )
    .await;

    assert!(!health.ok);
    assert_eq!(health.status_code, Some(404));
    assert!(
        health.message.contains("Endpoint not found"),
        "{}",
        health.message
    );
    assert!(health.message.contains("404"), "{}", health.message);
    handle.await.unwrap();
}

#[tokio::test]
async fn openai_compatible_models_404_falls_back_to_chat_completions() {
    let (base_url_404, handle_404) = serve_sequence(vec![
        status_response(404, "Not Found", "{}"),
        ok_response(r#"{"choices":[]}"#),
    ])
    .await;

    let key = "sk-openai-fallback-secret";
    let health = check_health_with_timeout(
        ApiProviderKind::OpenAiCompatible,
        &base_url_404,
        key,
        Duration::from_secs(2),
    )
    .await;

    assert!(health.ok, "{health:?}");
    assert_eq!(health.status_code, Some(200));
    assert_eq!(health.model_count, None);
    assert!(health.models.is_empty());
    assert_eq!(
        health.detected_kind,
        Some(ApiProviderKind::OpenAiCompatible)
    );
    assert!(health.message.contains("model list"), "{}", health.message);
    assert!(health.message.contains("manual"), "{}", health.message);
    let requests = handle_404.await.unwrap();
    assert!(requests[0].starts_with("GET /models "), "{}", requests[0]);
    let probe = &requests[1];
    assert!(probe.starts_with("POST /chat/completions "), "{probe}");
    let lower = probe.to_ascii_lowercase();
    assert!(
        lower.contains(&format!("authorization: bearer {key}")),
        "{probe}"
    );
    assert!(lower.contains("\"max_tokens\":1"), "{probe}");
}

#[tokio::test]
async fn openai_compatible_fallback_404_reports_endpoint_not_found_and_422_succeeds() {
    let (base_url, handle) = serve_sequence(vec![
        status_response(404, "Not Found", "{}"),
        status_response(404, "Not Found", "{}"),
    ])
    .await;
    let health = check_health_with_timeout(
        ApiProviderKind::OpenAiCompatible,
        &base_url,
        "sk-missing",
        Duration::from_secs(2),
    )
    .await;
    assert!(!health.ok);
    assert_eq!(health.status_code, Some(404));
    assert!(
        health.message.contains("Endpoint not found"),
        "{}",
        health.message
    );
    handle.await.unwrap();

    let (base_url, handle) = serve_sequence(vec![
        status_response(405, "Method Not Allowed", "{}"),
        status_response(422, "Unprocessable Entity", r#"{"error":"invalid model"}"#),
    ])
    .await;
    let health = check_health_with_timeout(
        ApiProviderKind::OpenAiCompatible,
        &base_url,
        "sk-ok",
        Duration::from_secs(2),
    )
    .await;
    assert!(health.ok, "{health:?}");
    assert_eq!(health.status_code, Some(422));
    assert_eq!(
        health.detected_kind,
        Some(ApiProviderKind::OpenAiCompatible)
    );
    assert!(health.message.contains("model list"), "{}", health.message);
    handle.await.unwrap();
}

#[test]
fn url_heuristic_prefers_anthropic_only_for_anthropic_urls() {
    assert_eq!(
        preferred_kind("https://api.anthropic.com"),
        ApiProviderKind::Anthropic
    );
    assert_eq!(
        preferred_kind("https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic"),
        ApiProviderKind::Anthropic
    );
    assert_eq!(
        preferred_kind("https://api.deepseek.com/v1"),
        ApiProviderKind::OpenAiCompatible
    );
    assert_eq!(
        preferred_kind("https://api.example.com/v1"),
        ApiProviderKind::OpenAiCompatible
    );
}

#[tokio::test]
async fn auto_detect_uses_the_url_heuristic_and_returns_detected_kind() {
    let (base_url, handle) = serve_sequence(vec![
        status_response(404, "Not Found", "{}"),
        status_response(
            422,
            "Unprocessable Entity",
            r#"{"type":"error","error":{"type":"invalid_request_error"}}"#,
        ),
    ])
    .await;
    let health = check_health_auto_detect_with_timeout(
        &format!("{base_url}/apps/anthropic"),
        "sk-auto-ant",
        Duration::from_secs(2),
    )
    .await;

    assert!(health.ok, "{health:?}");
    assert_eq!(health.detected_kind, Some(ApiProviderKind::Anthropic));
    let requests = handle.await.unwrap();
    assert_eq!(requests.len(), 2, "only the Anthropic dialect is tried");
    assert!(
        requests[0].starts_with("GET /apps/anthropic/v1/models "),
        "{}",
        requests[0]
    );
    assert!(
        requests[1].starts_with("POST /apps/anthropic/v1/messages "),
        "{}",
        requests[1]
    );
}

#[tokio::test]
async fn auto_detect_falls_back_from_openai_to_anthropic_on_a_generic_url() {
    let (base_url, handle) = serve_sequence(vec![
        status_response(404, "Not Found", "{}"),
        status_response(404, "Not Found", "{}"),
        ok_response(r#"{"data":[{"id":"claude-sonnet"}]}"#),
    ])
    .await;
    let health =
        check_health_auto_detect_with_timeout(&base_url, "sk-auto-generic", Duration::from_secs(2))
            .await;

    assert!(health.ok, "{health:?}");
    assert_eq!(health.detected_kind, Some(ApiProviderKind::Anthropic));
    assert_eq!(health.models, vec!["claude-sonnet"]);
    let requests = handle.await.unwrap();
    assert_eq!(requests.len(), 3);
    assert!(requests[0].starts_with("GET /models "), "{}", requests[0]);
    assert!(
        requests[1].starts_with("POST /chat/completions "),
        "{}",
        requests[1]
    );
    assert!(
        requests[2].starts_with("GET /v1/models "),
        "{}",
        requests[2]
    );
}

#[tokio::test]
async fn auto_detect_keeps_openai_compatible_when_it_answers_first() {
    let (base_url, handle) = serve_once(ok_response(r#"{"data":[{"id":"deepseek-chat"}]}"#)).await;
    let health =
        check_health_auto_detect_with_timeout(&base_url, "sk-auto-openai", Duration::from_secs(2))
            .await;

    assert!(health.ok, "{health:?}");
    assert_eq!(
        health.detected_kind,
        Some(ApiProviderKind::OpenAiCompatible)
    );
    assert_eq!(health.models, vec!["deepseek-chat"]);
    let request = handle.await.unwrap();
    assert!(request.starts_with("GET /models "), "{request}");
}

#[tokio::test]
async fn a_200_html_page_is_reachable_but_does_not_confirm_the_protocol() {
    let (base_url, handle) = serve_once(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 18\r\nConnection: close\r\n\r\n<html>hello</html>"
            .to_string(),
    )
    .await;
    let health = check_health_with_timeout(
        ApiProviderKind::OpenAiCompatible,
        &base_url,
        "sk-html",
        Duration::from_secs(2),
    )
    .await;
    assert!(health.ok, "the host is reachable: {health:?}");
    assert_eq!(health.status_code, Some(200));
    assert_eq!(health.detected_kind, None);
    assert_eq!(health.model_count, None);
    assert!(health.message.contains("not confirmed"), "{}", health.message);
    handle.await.unwrap();
}

#[tokio::test]
async fn auto_detect_does_not_switch_on_an_unconfirmed_200_but_confirms_the_other_dialect() {
    // The preferred dialect answers 200 with HTML; the other dialect's model
    // endpoint returns a recognized Anthropic JSON payload.
    let (base_url, handle) = serve_sequence(vec![
        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 18\r\nConnection: close\r\n\r\n<html>hello</html>"
            .to_string(),
        ok_response(r#"{"data":[{"id":"claude-sonnet"}]}"#),
    ])
    .await;
    let health =
        check_health_auto_detect_with_timeout(&base_url, "sk-auto-html", Duration::from_secs(2))
            .await;
    assert!(health.ok, "{health:?}");
    assert_eq!(health.detected_kind, Some(ApiProviderKind::Anthropic));
    assert_eq!(health.models, vec!["claude-sonnet"]);
    let requests = handle.await.unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].starts_with("GET /models "), "{}", requests[0]);
    assert!(requests[1].starts_with("GET /v1/models "), "{}", requests[1]);
}
