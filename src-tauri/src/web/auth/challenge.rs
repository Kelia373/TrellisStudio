use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use super::{identity::HostIdentity, registry::{Approval, Credential, Device, DeviceRegistry}};

const SPKI_PREFIX: &[u8] = &[48,89,48,19,6,7,42,134,72,206,61,2,1,6,8,42,134,72,206,61,3,1,7,3,66,0];
#[derive(Debug, PartialEq, Eq)]
pub enum Error { Unavailable, Replay, Expired, InvalidSecret, PairingUnavailable, InvalidKey, InvalidSignature, UnknownCredential, Revoked, NotApproved, WrongKey }
impl Error {
    pub fn code(&self) -> &'static str { match self {
        Self::Unavailable => "AUTH_UNAVAILABLE", Self::Replay => "AUTH_REPLAY", Self::Expired => "AUTH_EXPIRED",
        Self::InvalidSecret => "AUTH_INVALID_SECRET", Self::PairingUnavailable => "PAIRING_NOT_AVAILABLE",
        Self::InvalidKey => "AUTH_INVALID_KEY", Self::InvalidSignature => "AUTH_INVALID_SIGNATURE",
        Self::UnknownCredential => "AUTH_UNKNOWN_CREDENTIAL", Self::Revoked => "AUTH_REVOKED",
        Self::NotApproved => "AUTH_NOT_APPROVED", Self::WrongKey => "AUTH_WRONG_KEY",
    } }
}
pub fn now() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }
pub fn transcript(host: &str, carrier: &str, nonce: &str, secret: &str, key: &str) -> String {
    format!("troupe-auth-v2\n{host}\n{carrier}\n{nonce}\n{}\n{}", B64.encode(Sha256::digest(secret.as_bytes())), B64.encode(Sha256::digest(key.as_bytes())))
}
pub struct Challenge { host: HostIdentity, dir: PathBuf, carrier: String, nonce: String, expires: u64, consumed: bool }
impl Challenge {
    pub fn new(dir: PathBuf, carrier: &str) -> Result<Self, Error> {
        let host = HostIdentity::load_or_create(&dir, "Troupe").map_err(|_| Error::Unavailable)?;
        let mut bytes = [0; 32];
        getrandom::getrandom(&mut bytes).map_err(|_| Error::Unavailable)?;
        Ok(Self { host, dir, carrier: carrier.into(), nonce: B64.encode(bytes), expires: now() + 30_000, consumed: false })
    }
    pub fn payload(&self) -> Value { json!({"version":2,"hostId":self.host.id,"publicSpki":self.host.public_spki,"nonce":self.nonce,"expiresAt":self.expires,"carrier":self.carrier}) }
    pub fn authenticate(&mut self, payload: &Value) -> Result<(Device, Value), Error> {
        let registry = DeviceRegistry::load(&self.dir).map_err(|_| Error::Unavailable)?;
        if registry.identity_generation != self.host.generation || registry.host_id != self.host.id { return Err(Error::Unavailable); }
        let device = self.verify(payload, &registry, now())?;
        let reply = json!({"version":2,"host":{"id":self.host.id,"displayName":self.host.display_name,"publicSpki":self.host.public_spki,"generation":self.host.generation},"device":{"id":device.id,"approval":device.approval,"access":device.access}});
        Ok((device, reply))
    }
    fn verify(&mut self, p: &Value, registry: &DeviceRegistry, time: u64) -> Result<Device, Error> {
        if self.consumed { return Err(Error::Replay); }
        if time > self.expires { return Err(Error::Expired); }
        if ["credential", "pairingCode", "token"].iter().filter(|k| p.get(**k).is_some()).count() != 1 { return Err(Error::InvalidSecret); }
        if p.get("pairingCode").is_some() { return Err(Error::PairingUnavailable); }
        let secret = p["credential"].as_str().filter(|s| !s.is_empty()).ok_or(Error::UnknownCredential)?;
        let device = registry.devices.iter().find(|d| Credential::verify(secret, &d.credential_hash)).ok_or(Error::UnknownCredential)?;
        if device.revoked { return Err(Error::Revoked); }
        if !matches!(device.approval, Approval::Approved) { return Err(Error::NotApproved); }
        let key = p["publicSpki"].as_str().ok_or(Error::InvalidKey)?;
        let der = B64.decode(key).map_err(|_| Error::InvalidKey)?;
        if der.len() != 91 || !der.starts_with(SPKI_PREFIX) || der[26] != 4 { return Err(Error::InvalidKey); }
        if key != device.public_spki || p["deviceId"].as_str().is_some_and(|id| id != device.id) { return Err(Error::WrongKey); }
        let sig = B64.decode(p["signature"].as_str().ok_or(Error::InvalidSignature)?).map_err(|_| Error::InvalidSignature)?;
        if sig.len() != 64 { return Err(Error::InvalidSignature); }
        self.consumed = true;
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &der[26..]).verify(transcript(&self.host.id, &self.carrier, &self.nonce, secret, key).as_bytes(), &sig).map_err(|_| Error::InvalidSignature)?;
        log::info!("Remote signed device challenge accepted");
        Ok(device.clone())
    }
}
#[cfg(test)]
#[path = "challenge_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "challenge_test_support.rs"]
mod test_support;
#[cfg(test)]
pub(crate) use test_support::signed_test_payload;
