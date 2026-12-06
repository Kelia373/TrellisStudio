//! Trusted host addresses. Request headers never participate in discovery.
use std::net::{IpAddr, SocketAddr};
use std::sync::OnceLock;
use tokio::sync::watch;
use troupe_protocol::ws::{Route, RouteKind, RouteSource};

fn channel() -> &'static watch::Sender<Vec<Route>> {
    static CHANNEL: OnceLock<watch::Sender<Vec<Route>>> = OnceLock::new();
    CHANNEL.get_or_init(|| watch::channel(Vec::new()).0)
}
pub fn current() -> Vec<Route> { channel().borrow().clone() }
pub fn subscribe() -> watch::Receiver<Vec<Route>> { channel().subscribe() }
pub fn publish_source(key: usize, routes: Vec<Route>) {
    static SOURCES: OnceLock<std::sync::Mutex<std::collections::BTreeMap<usize, Vec<Route>>>> = OnceLock::new();
    let mut sources = SOURCES.get_or_init(Default::default).lock().unwrap();
    if routes.is_empty() { sources.remove(&key); } else { sources.insert(key, routes); }
    let mut routes: Vec<Route> = sources.values().flatten().cloned().collect();
    routes.sort_by(|a, b| a.url.cmp(&b.url));
    routes.dedup();
    channel().send_if_modified(|old| {
        if *old == routes { false } else {
            log::info!("Remote advertised routes changed ({} addresses)", routes.len());
            *old = routes;
            true
        }
    });
}
pub fn normalized(raw: &str, kind: RouteKind) -> Option<Route> {
    let url = url::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() { return None; }
    Some(Route { url: url.origin().ascii_serialization(), kind, source: RouteSource::Advertised })
}
pub fn lan(addr: SocketAddr, interfaces: impl IntoIterator<Item = IpAddr>) -> Vec<Route> {
    let ips = if addr.ip().is_unspecified() { interfaces.into_iter().collect() } else { vec![addr.ip()] };
    let mut routes = Vec::new();
    for ip in ips {
        if ip.is_loopback() || ip.is_unspecified() || match ip {
            IpAddr::V4(v) => v.is_link_local(),
            IpAddr::V6(v) => (v.segments()[0] & 0xffc0) == 0xfe80,
        } { continue; }
        let tailnet = match ip {
            IpAddr::V4(v) => (u32::from(v) & 0xffc00000) == 0x64400000,
            IpAddr::V6(v) => v.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
        };
        let kind = if tailnet { RouteKind::Tailnet } else { RouteKind::Lan };
        if let Some(route) = normalized(&format!("http://{}", SocketAddr::new(ip, addr.port())), kind) {
            if !routes.contains(&route) { routes.push(route); }
        }
    }
    routes.sort_by(|a, b| a.url.cmp(&b.url));
    routes
}

pub fn interfaces() -> Vec<IpAddr> {
    let mut ips = Vec::new();
    #[cfg(unix)]
    unsafe {
        let mut head = std::ptr::null_mut();
        if libc::getifaddrs(&mut head) == 0 {
            let mut item = head;
            while !item.is_null() {
                let addr = (*item).ifa_addr;
                if !addr.is_null() {
                    match (*addr).sa_family as i32 {
                        libc::AF_INET => {
                            let v = &*(addr as *const libc::sockaddr_in);
                            ips.push(IpAddr::V4(std::net::Ipv4Addr::from(v.sin_addr.s_addr.to_ne_bytes())));
                        }
                        libc::AF_INET6 => {
                            let v = &*(addr as *const libc::sockaddr_in6);
                            ips.push(IpAddr::V6(std::net::Ipv6Addr::from(v.sin6_addr.s6_addr)));
                        }
                        _ => {}
                    }
                }
                item = (*item).ifa_next;
            }
            libc::freeifaddrs(head);
        }
    }
    #[cfg(not(unix))]
    if let Some(ip) = crate::server_qr::detect_lan_ipv4() { ips.push(ip); }
    ips
}

pub fn permitted(principal: Option<&super::principal::DevicePrincipal>, auth: Option<&super::principal::RemoteAuth>) -> bool {
    matches!((principal.and_then(|p| p.signed_device()), auth),
        (Some((id, _, super::registry::Approval::Approved)), Some(auth))
        if auth.live_state(id) == super::principal::LiveDeviceState::Approved)
}
