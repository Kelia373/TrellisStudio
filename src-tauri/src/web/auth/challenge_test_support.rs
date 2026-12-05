use super::*;

pub(crate) fn signed_test_payload(dir: &std::path::Path, challenge: &Value) -> (Value, Value) {
    use ring::{rand::SystemRandom, signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING}};
    use crate::web::auth::registry::Access;
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
    let mut der = SPKI_PREFIX.to_vec();
    der.extend_from_slice(key.public_key().as_ref());
    let public = B64.encode(der);
    let mut registry = DeviceRegistry::load(dir).unwrap();
    registry.upsert(dir, Device { id: "signed-device".into(), name: "Device".into(), platform: "test".into(), first_seen: 0, last_seen: 0, access: Access::FullControl, approval: Approval::Approved, public_spki: public.clone(), credential_hash: B64.encode(Sha256::digest(b"known-credential")), revoked: false }).unwrap();
    let text = transcript(challenge["hostId"].as_str().unwrap(), challenge["carrier"].as_str().unwrap(), challenge["nonce"].as_str().unwrap(), "known-credential", &public);
    let signature = B64.encode(key.sign(&rng, text.as_bytes()).unwrap().as_ref());
    let payload = json!({"version":2,"protocolVersion":crate::web::ws::WS_PROTOCOL_VERSION,"deviceId":"signed-device","clientInstanceId":"signed-tab","credential":"known-credential","publicSpki":public,"signature":signature});
    let host = HostIdentity::load_or_create(dir, "Host").unwrap();
    let expected = json!({"version":2,"host":{"id":host.id,"displayName":host.display_name,"publicSpki":host.public_spki,"generation":host.generation},"device":{"id":"signed-device","approval":"approved","access":"full-control"}});
    (payload, expected)
}
