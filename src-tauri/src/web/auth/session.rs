//! Memory-only HTTP challenge and device session authority.
use std::{collections::HashMap, sync::Arc};
use parking_lot::Mutex;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use subtle::ConstantTimeEq;
use super::{challenge::{Challenge, now}, principal::{RemoteAuth, state_refusal}, registry::Device};

struct Session {
    bearer: String,
    device_id: String,
    expires_at: u64,
    auth: Arc<RemoteAuth>,
}

#[derive(Default)]
pub struct Sessions {
    challenges: Mutex<HashMap<String, (std::net::IpAddr, Challenge)>>,
    sessions: Mutex<Vec<Session>>,
}
impl Sessions {
    fn check_challenge_capacity(challenges: &mut HashMap<String, (std::net::IpAddr, Challenge)>, peer: std::net::IpAddr) -> Result<(), &'static str> {
        challenges.retain(|_, (_, c)| c.payload()["expiresAt"].as_u64().unwrap_or(0) > now());
        if challenges.values().filter(|(ip, _)| *ip == peer).count() >= 32 { return Err("AUTH_RATE_LIMITED"); }
        if challenges.len() >= 1024 { return Err("AUTH_UNAVAILABLE"); }
        Ok(())
    }

    pub fn challenge(&self, dir: std::path::PathBuf) -> Result<serde_json::Value, &'static str> {
        self.challenge_for(dir, std::net::Ipv4Addr::LOCALHOST.into())
    }
    pub fn challenge_for(&self, dir: std::path::PathBuf, peer: std::net::IpAddr) -> Result<serde_json::Value, &'static str> {
        Self::check_challenge_capacity(&mut self.challenges.lock(), peer)?;
        crate::web::host_secrets::protect(&dir.join("remote"));
        let challenge = Challenge::new(dir, "http").map_err(|e| e.code())?;
        let payload = challenge.payload();
        let mut challenges = self.challenges.lock();
        Self::check_challenge_capacity(&mut challenges, peer)?;
        challenges.insert(payload["nonce"].as_str().unwrap().into(), (peer, challenge));
        Ok(serde_json::json!({"hostId":payload["hostId"],"nonce":payload["nonce"],"expiresAt":payload["expiresAt"]}))
    }
    pub fn issue(&self, payload: &serde_json::Value) -> Result<serde_json::Value, &'static str> {
        let nonce = payload["nonce"].as_str().ok_or("AUTH_REPLAY")?;
        let (_, mut challenge) = self.challenges.lock().remove(nonce).ok_or("AUTH_REPLAY")?;
        payload["deviceId"].as_str().filter(|id| !id.is_empty()).ok_or("AUTH_INVALID_REQUEST")?;
        let (device, _) = challenge.authenticate(payload).map_err(|e| match e {
            super::challenge::Error::Revoked => "DEVICE_REVOKED",
            super::challenge::Error::NotApproved => "DEVICE_REJECTED",
            _ => e.code(),
        })?;
        let auth = challenge.remote_auth();
        if let Some((code, _)) = state_refusal(auth.live_state(&device.id)) { return Err(code); }
        let mut bytes = [0; 32];
        getrandom::getrandom(&mut bytes).map_err(|_| "AUTH_UNAVAILABLE")?;
        let token = B64.encode(bytes);
        let expires = now() + 300_000;
        let mut sessions = self.sessions.lock();
        sessions.retain(|s| s.expires_at > now());
        if sessions.len() >= 4096 { return Err("AUTH_UNAVAILABLE"); }
        sessions.push(Session { bearer: token.clone(), device_id: device.id, expires_at: expires, auth });
        log::info!("Signed HTTP device session issued");
        Ok(serde_json::json!({"session":token,"expiresAt":expires}))
    }
    pub fn resolve(&self, token: &str) -> Result<Device, &'static str> {
        self.resolve_at(token, now())
    }
    fn resolve_at(&self, token: &str, time: u64) -> Result<Device, &'static str> {
        let sessions = self.sessions.lock();
        let entry = sessions.iter().find(|s| bool::from(s.bearer.as_bytes().ct_eq(token.as_bytes()))).ok_or("UNAUTHORIZED")?;
        if time >= entry.expires_at { return Err("AUTH_EXPIRED"); }
        entry.auth.with_registry(|registry| {
            let device = registry.devices.iter().find(|d| d.id == entry.device_id).ok_or("DEVICE_REVOKED")?;
            if device.revoked { return Err("DEVICE_REVOKED"); }
            match device.approval {
                super::registry::Approval::Approved => Ok(device.clone()),
                super::registry::Approval::Pending => Err("DEVICE_PENDING"),
                super::registry::Approval::Rejected => Err("DEVICE_REJECTED"),
            }
        })
    }
}



#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChallengeReply { pub host_id: String, pub nonce: String, pub expires_at: u64 }

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionRequest {
    pub device_id: String,
    pub credential: String,
    pub public_spki: String,
    pub signature: String,
    pub nonce: String,
}

#[derive(serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionReply { pub session: String, pub expires_at: u64 }

#[cfg(test)]
#[path = "session_tests.rs"]
mod tests;
