use super::Error;

pub fn encrypt(payload: &[u8], public_key: &[u8], auth: &[u8]) -> Result<Vec<u8>, Error> {
    if payload.len() > 3072 {
        return Err("push payload exceeds 3 KB".into());
    }
    let key = web_push_native::p256::PublicKey::from_sec1_bytes(public_key)?;
    let auth: [u8; 16] = auth.try_into()?;
    Ok(web_push_native::encrypt(payload.to_vec(), &key, &auth)?)
}
