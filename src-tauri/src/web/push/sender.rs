use std::{net::{IpAddr, SocketAddr}, time::Duration};
use super::{crypto, vapid::VapidKey, Error};

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Delivered,
    Gone,
    RetryAfter(Duration),
    Rejected(u16),
}

pub fn validate_endpoint(endpoint: &str) -> Result<reqwest::Url, Error> {
    let url = reqwest::Url::parse(endpoint)?;
    if url.scheme() != "https" || url.port_or_known_default() != Some(443)
        || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("invalid push endpoint".into());
    }
    let host = url.host_str().ok_or("missing push host")?;
    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        if !public_address(ip) { return Err("non-public push endpoint".into()); }
    }
    Ok(url)
}

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a,b,_,_] = ip.octets();
            !ip.is_private() && !ip.is_loopback() && !ip.is_link_local()
                && !ip.is_unspecified() && !ip.is_multicast()
                && a != 0 && a < 240 && !(a == 100 && (64..128).contains(&b))
                && !(a == 192 && b == 0) && !ip.is_documentation()
                && !(a == 198 && (b == 18 || b == 19))
        }
        IpAddr::V6(ip) => {
            let s = ip.segments();
            s[0] & 0xe000 == 0x2000 && !(s[0] == 0x2001 && s[1] == 0xdb8)
                && !(s[0] == 0x2002) && !(s[0] == 0x2001 && s[1] == 0)
        }
    }
}

pub fn classify(status: u16, retry_after: Option<&str>) -> Outcome {
    match status {
        200..=299 => Outcome::Delivered,
        404 | 410 => Outcome::Gone,
        429 => Outcome::RetryAfter(Duration::from_secs(
            retry_after.and_then(|s| s.parse().ok().or_else(|| {
                chrono::DateTime::parse_from_rfc2822(s).ok().map(|date| {
                    (date.timestamp() - chrono::Utc::now().timestamp()).max(0) as u64
                })
            })).unwrap_or(60))),
        code => Outcome::Rejected(code),
    }
}

pub async fn send(endpoint: &str, public_key: &[u8], auth: &[u8], payload: &[u8],
    vapid: &VapidKey, ttl: u32) -> Result<Outcome, Error> {
    let url = validate_endpoint(endpoint)?;
    let host = url.host_str().ok_or("missing push host")?;
    let addresses: Vec<SocketAddr> = tokio::time::timeout(Duration::from_secs(10),
        tokio::net::lookup_host((host.trim_matches(['[', ']']), 443))).await??.collect();
    if addresses.is_empty() || addresses.iter().any(|a| !public_address(a.ip())) {
        tracing::warn!("push DNS rejected non-public destination");
        return Err("non-public push DNS result".into());
    }
    // Pin the checked DNS answers and disable proxies to prevent rebinding or bypass.
    let client = reqwest::Client::builder().no_proxy()
        .redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(20))
        .resolve_to_addrs(host, &addresses).build()?;
    let body = crypto::encrypt(payload, public_key, auth)?;
    let response = client.post(url.clone()).header("TTL", ttl.min(300).to_string())
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        .header("Authorization", vapid.authorization(&url)?).body(body).send().await?;
    let status = response.status().as_u16();
    tracing::info!(status, "push service response");
    Ok(classify(status, response.headers().get("retry-after").and_then(|v| v.to_str().ok())))
}
