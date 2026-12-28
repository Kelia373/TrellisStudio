//! The host's one secret vault, shared by every domain that keeps a
//! credential: automation `http` nodes, MCP server `env`/`headers` values and
//! (later) OpenCode provider keys.
//!
//! Values sit in the OS keychain under `{scope}:{owner}:{name}`, or, on a host
//! without one, in an owner-only file keyed the same way. A domain only ever
//! sees its own prefix. The renderer never receives a value: the `troupe-server`
//! routes expose names and a configured/not-configured flag, and the value is
//! read on the host at the moment it is needed.
//!
//! ```text
//! automation:<project_id>:<NAME>   http node credentials (unchanged)
//! mcp:<server_id>:<NAME>           MCP env / header values
//! mcp:global:<NAME>                an MCP value every server may read
//! provider:<provider_id>:api_key   OpenCode API provider key (PR-2)
//! ```
//!
//! Failures fail closed: a host with no reachable vault reports "not
//! configured" and refuses writes, and no path logs or returns a value.

mod service;
mod vault;

pub use service::{
    account, global_vault, install, install_in, validate_name, validate_owner, SecretScope,
    SecretService, MCP_GLOBAL_OWNER, PROVIDER_KEY_NAME,
};
pub use vault::{open_vault, SecretError, SecretVault, FILE_VAULT_NAME, MAX_NAME_LEN};
#[cfg(test)]
pub(crate) use vault::choose_vault;
#[cfg(all(test, not(windows)))]
pub(crate) use vault::lazy_vault;

#[cfg(test)]
mod tests;
