use std::{fs::{self, OpenOptions}, io::Write, path::Path, time::{SystemTime, UNIX_EPOCH}};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use p256::{ecdsa::{signature::Signer, Signature, SigningKey}, pkcs8::{DecodePrivateKey, EncodePrivateKey}, elliptic_curve::rand_core::OsRng};
use serde::{Deserialize, Serialize};
use super::Error;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored { version: u32, private_pkcs8: String, subject: String }

pub struct VapidKey { key: SigningKey, subject: String }

impl VapidKey {
    pub fn public_key(&self) -> String {
        B64.encode(self.key.verifying_key().to_encoded_point(false).as_bytes())
    }

    pub fn load_or_create(state: &Path, subject: &str) -> Result<Self, Error> {
        let contact = reqwest::Url::parse(subject)?;
        if !matches!(contact.scheme(), "mailto" | "https") { return Err("invalid VAPID subject".into()); }
        let dir = state.join("remote");
        fs::create_dir_all(&dir)?;
        let path = dir.join("vapid.json");
        if !path.exists() {
            let key = SigningKey::random(&mut OsRng);
            let stored = Stored { version: 1, private_pkcs8: B64.encode(key.to_pkcs8_der()?.as_bytes()), subject: subject.into() };
            let temp = dir.join(format!(".vapid-{}.tmp", B64.encode(key.verifying_key().to_encoded_point(false).as_bytes())));
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)] {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            #[cfg(not(unix))]
            return Err("owner-only VAPID persistence is not implemented on this platform".into());
            let mut file = opts.open(&temp)?;
            let result = (|| -> Result<(), Error> {
                file.write_all(&serde_json::to_vec(&stored)?)?;
                file.sync_all()?;
                // Hard-link publication is atomic and never replaces a concurrent winner.
                match fs::hard_link(&temp, &path) {
                    Ok(()) => tracing::info!("created host VAPID key"),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {},
                    Err(e) => return Err(e.into()),
                }
                fs::File::open(&dir)?.sync_all()?;
                Ok(())
            })();
            let _ = fs::remove_file(temp);
            result?;
        }
        let metadata = fs::symlink_metadata(&path)?;
        if !metadata.is_file() { return Err("unsafe VAPID file".into()); }
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o077 != 0 { return Err("unsafe VAPID permissions".into()); }
        }
        let stored: Stored = serde_json::from_slice(&fs::read(path)?)?;
        if stored.version != 1 { return Err("unsupported VAPID version".into()); }
        Ok(Self { key: SigningKey::from_pkcs8_der(&B64.decode(stored.private_pkcs8)?)?, subject: stored.subject })
    }

    pub fn authorization(&self, endpoint: &reqwest::Url) -> Result<String, Error> {
        let header = B64.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let claims = B64.encode(serde_json::to_vec(&serde_json::json!({"aud": endpoint.origin().ascii_serialization(), "exp": now + 3600, "sub": self.subject}))?);
        let input = format!("{header}.{claims}");
        let signature: Signature = self.key.sign(input.as_bytes());
        Ok(format!("vapid t={input}.{}, k={}", B64.encode(signature.to_bytes()), self.public_key()))
    }
}
