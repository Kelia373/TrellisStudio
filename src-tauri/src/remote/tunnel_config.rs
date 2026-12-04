//! Persistent public tunnel selection. Credentials remain in the operator's file.
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum TunnelMode {
    #[default]
    Quick,
    Named { tunnel_id: String, credentials_file: String, hostname: String },
    External { url: String },
}

impl TunnelMode {
    pub fn public_url(&self) -> Result<Option<String>, String> {
        let value = match self {
            Self::Quick => return Ok(None),
            Self::Named { tunnel_id, credentials_file, hostname } => {
                if tunnel_id.is_empty() || credentials_file.is_empty() || hostname.is_empty()
                    || !hostname.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-') {
                    return Err("invalid named tunnel configuration".into());
                }
                format!("https://{hostname}")
            }
            Self::External { url } => url.clone(),
        };
        let parsed = reqwest::Url::parse(&value).map_err(|_| "invalid public URL")?;
        if parsed.scheme() != "https" || parsed.host_str().is_none()
            || !parsed.username().is_empty() || parsed.password().is_some()
            || parsed.query().is_some() || parsed.fragment().is_some()
            || value.split("://").nth(1).unwrap_or_default().split('/').next().unwrap_or_default().contains('@') {
            return Err("public URL requires HTTPS without userinfo, query or fragment".into());
        }
        Ok(Some(value))
    }

    pub fn load(state: &Path) -> Result<Self, String> {
        let path = state.join("remote/routes.json");
        match std::fs::read(path) {
            Ok(bytes) => {
                let saved: Routes = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                if saved.version != 1 { return Err("unsupported routes version".into()); }
                saved.tunnel.public_url()?;
                Ok(saved.tunnel)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::Quick),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn save(&self, state: &Path) -> Result<(), String> {
        use std::io::Write;
        self.public_url()?;
        let dir = state.join("remote");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let temp = dir.join(format!("routes-{}.tmp", uuid::Uuid::new_v4()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let result = (|| {
            let mut file = options.open(&temp)?;
            file.write_all(&serde_json::to_vec(&Routes { version: 1, tunnel: self.clone() })?)?;
            file.sync_all()?;
            std::fs::rename(&temp, dir.join("routes.json"))?;
            Ok::<_, Box<dyn std::error::Error>>(())
        })();
        let _ = std::fs::remove_file(temp);
        result.map_err(|e| e.to_string())
    }
}

#[derive(Serialize, Deserialize)]
struct Routes { version: u32, tunnel: TunnelMode }

#[cfg(test)]
#[path = "tunnel_config_tests.rs"]
mod tests;
