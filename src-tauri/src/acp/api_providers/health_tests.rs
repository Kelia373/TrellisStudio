//! Health handshake: normal 2xx, auth failure (401), timeout, and that the key
//! never leaks into a reply, a message or a debug line.

use std::time::Duration;

use super::{
    ApiProviderHealth, ApiProviderKind, CheckApiProviderHealthRequest, check_health_with_timeout,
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

fn ok_response(body: &str) -> String {
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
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
    };
    let shown = format!("{request:?}");
    assert!(!shown.contains("sk-request-secret"), "{shown}");
    assert!(shown.contains("<redacted>"), "{shown}");
}
