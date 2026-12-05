use std::path::Path;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
};
use serde::{Deserialize, Serialize};

use super::{
    persistence::{self, Error, Result},
    registry::DeviceRegistry,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostIdentity {
    pub version: u32,
    pub id: String,
    pub private_pkcs8: String,
    pub public_spki: String,
    pub display_name: String,
    pub generation: u64,
}

impl std::fmt::Debug for HostIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HostIdentity([REDACTED])")
    }
}

impl HostIdentity {
    fn generate(name: &str, generation: u64, id: String) -> Result<Self> {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .map_err(|_| Error::Crypto)?;
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .map_err(|_| Error::Crypto)?;
        // DER SubjectPublicKeyInfo prefix for id-ecPublicKey / prime256v1.
        let mut spki = vec![
            0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
            0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
        ];
        spki.extend_from_slice(key.public_key().as_ref());
        Ok(Self {
            version: 1,
            id,
            private_pkcs8: B64.encode(pkcs8.as_ref()),
            public_spki: B64.encode(spki),
            display_name: name.into(),
            generation,
        })
    }

    pub(crate) fn generation(dir: &Path) -> Result<u64> {
        let path = persistence::remote(dir)?.join("identity.json");
        match persistence::read::<Self>(&path) {
            Ok(value) => Ok(value.generation),
            Err(Error::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
            Err(e) => Err(e),
        }
    }

    pub fn load_or_create(dir: &Path, default_name: &str) -> Result<Self> {
        let path = persistence::remote(dir)?.join("identity.json");
        match persistence::read(&path) {
            Ok(value) => Ok(value),
            Err(Error::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
                let value = Self::generate(default_name, 1, uuid::Uuid::new_v4().to_string())?;
                match persistence::write(&path, &value, true) {
                    Ok(()) => {
                        log::info!("Remote host identity created");
                        Ok(value)
                    }
                    Err(Error::Io(e)) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                        persistence::read(&path)
                    }
                    Err(e) => Err(e),
                }
            }
            Err(e) => Err(e),
        }
    }

    pub fn reset(dir: &Path) -> Result<Self> {
        let path = persistence::remote(dir)?.join("identity.json");
        let old: Self = persistence::read(&path)?;
        let value = Self::generate(
            &old.display_name,
            old.generation.checked_add(1).ok_or(Error::Corrupt)?,
            old.id.clone(),
        )?;
        let old_registry = DeviceRegistry::load(dir)?;
        persistence::write(&path, &value, false)?;
        let registry = DeviceRegistry {
            require_approval: old_registry.require_approval,
            identity_generation: value.generation,
            ..DeviceRegistry::default()
        };
        registry.save(dir)?;
        log::info!("Remote host identity reset");
        Ok(value)
    }
}

#[cfg(test)]
#[path = "identity_tests.rs"]
mod tests;
