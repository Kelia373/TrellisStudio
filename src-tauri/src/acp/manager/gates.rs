use agent_client_protocol::schema::v1::HttpHeader;

use super::*;
use crate::acp::mcp_probe::{vars, McpNameValuePair, McpServerConfig};
use crate::secrets::SecretService;

pub(super) fn stable_agent_namespace(config: &AgentConfig) -> Option<String> {
    if let Some(config_id) = config
        .config_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        return Some(format!("config:{config_id}"));
    }
    // Safe fallback identity: normalized display name + executable basename +
    // stable boolean flags. Never hash full paths, args, or env because those
    // frequently contain usernames, workspaces, credentials, and tokens.
    let name = config.name.split_whitespace().collect::<Vec<_>>().join(" ");
    let command = config.command.replace('\\', "/");
    let basename = command.rsplit('/').next().unwrap_or_default().trim();
    if name.is_empty() || basename.is_empty() || matches!(basename, "." | "..") {
        return None;
    }
    let identity = format!(
        "{}\0{}\0terminal={}",
        name.to_ascii_lowercase(),
        basename.to_ascii_lowercase(),
        config.allow_terminal
    );
    let mut hash = 0xcbf29ce484222325u64;
    for byte in identity.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Some(format!("agent-safe:{hash:016x}"))
}

/// The servers an agent with `capabilities` accepts, and the names of the rest.
///
/// The session keeps every server it can start: an agent that cannot speak HTTP
/// or SSE loses only those servers, with a warning naming each one, instead of
/// the whole chat failing to open. `session/new`, `session/load` and
/// `session/resume` all go through this, and the one-shot path
/// (`acp::oneshot`) uses the same split.
pub(crate) fn usable_mcp_servers(
    capabilities: &AgentCapabilities,
    servers: Vec<McpServer>,
) -> (Vec<McpServer>, Vec<String>) {
    let (usable, skipped): (Vec<_>, Vec<_>) = servers
        .into_iter()
        .partition(|server| gate_mcp_servers(capabilities, std::slice::from_ref(server)).is_ok());
    let names = skipped.iter().map(server_name_or_transport).collect();
    (usable, names)
}

/// A server's display name, for the warning a skip writes. Never a value.
/// Apply a bot's MCP posture to the client's wire server list. The
/// shared pure policy in `bots::mcp` maps stored ids to wire names; `inherit`
/// returns the input unchanged, while `isolated` keeps only selected servers
/// (an empty selection yields zero external MCP servers).
/// The servers a bot session actually gets: the global list through the bot's
/// posture, then the bot's own `.trellis/bot-tools.json` servers merged in
/// with private entries winning a same-name clash. The global registry is
/// never written to.
pub(super) fn bot_mcp_servers(
    bot: Option<&crate::bots::SessionPackage>,
    servers: Vec<McpServer>,
    stored_entries: &[Value],
) -> Vec<McpServer> {
    let filtered = filter_bot_mcp_servers(bot, servers, stored_entries);
    let Some(bot) = bot else {
        return filtered;
    };
    let private = crate::bots::private_mcp::load_for_session(&bot.bot_dir);
    merge_private_mcp_servers(filtered, &private)
}

/// Merge a bot's private servers over an already-filtered global list. A
/// private server with the same name as a global one replaces it; the result
/// keeps the globals' order first and appends the private entries in file
/// order. Malformed private entries are skipped.
pub(super) fn merge_private_mcp_servers(
    servers: Vec<McpServer>,
    private: &crate::bots::PrivateMcpConfig,
) -> Vec<McpServer> {
    use crate::bots::private_mcp::PrivateMcpTransport;
    use agent_client_protocol::schema::v1::{EnvVariable, HttpHeader, McpServerHttp, McpServerSse, McpServerStdio};
    let mut private_wire: Vec<McpServer> = Vec::new();
    for server in &private.servers {
        let name = server.name.trim();
        if name.is_empty() {
            continue;
        }
        let wire = match server.resolved_transport() {
            Some(PrivateMcpTransport::Stdio) => {
                let Some(command) = server
                    .command
                    .as_deref()
                    .map(str::trim)
                    .filter(|command| !command.is_empty())
                else {
                    continue;
                };
                let env: Vec<EnvVariable> = server
                    .env
                    .iter()
                    .map(|(key, value)| EnvVariable::new(key, value))
                    .collect();
                McpServer::Stdio(
                    McpServerStdio::new(name.to_string(), command)
                        .args(server.args.clone())
                        .env(env),
                )
            }
            Some(PrivateMcpTransport::Http | PrivateMcpTransport::Sse) => {
                let Some(url) = server
                    .url
                    .as_deref()
                    .map(str::trim)
                    .filter(|url| !url.is_empty())
                else {
                    continue;
                };
                let headers: Vec<HttpHeader> = server
                    .headers
                    .iter()
                    .map(|(key, value)| HttpHeader::new(key, value))
                    .collect();
                if matches!(
                    server.resolved_transport(),
                    Some(PrivateMcpTransport::Sse)
                ) {
                    McpServer::Sse(
                        McpServerSse::new(name.to_string(), url.to_string()).headers(headers),
                    )
                } else {
                    McpServer::Http(
                        McpServerHttp::new(name.to_string(), url.to_string()).headers(headers),
                    )
                }
            }
            None => continue,
        };
        private_wire.push(wire);
    }
    if private_wire.is_empty() {
        return servers;
    }
    let private_names: std::collections::HashSet<String> = private_wire
        .iter()
        .map(server_name_or_transport)
        .collect();
    let mut merged: Vec<McpServer> = servers
        .into_iter()
        .filter(|server| !private_names.contains(&server_name_or_transport(server)))
        .collect();
    merged.extend(private_wire);
    merged
}

pub(super) fn filter_bot_mcp_servers(
    bot: Option<&crate::bots::SessionPackage>,
    servers: Vec<McpServer>,
    stored_entries: &[Value],
) -> Vec<McpServer> {
    let Some(bot) = bot else {
        return servers;
    };
    match crate::bots::mcp::allowed_wire_names(bot.mcp_mode, &bot.mcp_server_ids, stored_entries)
    {
        None => servers,
        Some(allowed) => servers
            .into_iter()
            .filter(|server| allowed.contains(&server_name_or_transport(server)))
            .collect(),
    }
}

pub(super) fn server_name_or_transport(server: &McpServer) -> String {
    match server {
        McpServer::Http(http) => http.name.clone(),
        McpServer::Sse(sse) => sse.name.clone(),
        McpServer::Stdio(stdio) => stdio.name.clone(),
        _ => "(unknown transport)".to_string(),
    }
}

/// Validate project/session MCP transports against negotiated capabilities.
/// Stdio is mandatory in ACP; HTTP/SSE require their advertised flags.
pub(crate) fn gate_mcp_servers(
    caps: &AgentCapabilities,
    servers: &[McpServer],
) -> Result<(), String> {
    for server in servers {
        match server {
            McpServer::Stdio(_) => {}
            McpServer::Http(_) if caps.mcp_capabilities.http => {}
            McpServer::Sse(_) if caps.mcp_capabilities.sse => {}
            McpServer::Http(_) => {
                return Err("agent does not support HTTP MCP servers".to_string());
            }
            McpServer::Sse(_) => {
                return Err("agent does not support SSE MCP servers".to_string());
            }
            _ => return Err("agent does not support this MCP transport".to_string()),
        }
    }
    Ok(())
}

/// Expand `${VAR}` in every server's `env` / `headers` before it reaches the
/// agent, the same resolution the probe uses: the shared vault
/// (`mcp:<server_id>`, then `mcp:global`) first, the host environment second.
///
/// This is the session side of the vault: the settings form stores a value in
/// the vault and leaves `${NAME}` in the config, so without this step the agent
/// would receive the literal reference and fail with a 401 the probe never
/// showed. Expansion happens on the copy sent to the agent; the launch recipe
/// the host persists keeps its `${NAME}`, and no value is written back.
///
/// A server whose placeholders cannot be filled is dropped with a structured
/// warning naming it and the variables, so one broken server does not prevent
/// the chat from starting.
pub(crate) fn expand_mcp_secret_vars(servers: Vec<McpServer>) -> Vec<McpServer> {
    expand_mcp_secret_vars_with(servers, &SecretService::global(), |name| {
        crate::web::store::global()
            .and_then(|store| crate::web::mcp_registry::server_id_by_name(&store, name).ok().flatten())
    })
}

/// [`expand_mcp_secret_vars`] over an injected vault and id lookup, so a test
/// can pin the values that would be sent to an agent.
fn expand_mcp_secret_vars_with(
    servers: Vec<McpServer>,
    service: &SecretService,
    id_of_name: impl Fn(&str) -> Option<String>,
) -> Vec<McpServer> {
    let mut kept = Vec::with_capacity(servers.len());
    for server in servers {
        let Some(mut config) = probe_config_of(&server) else {
            kept.push(server);
            continue;
        };
        config.id = id_of_name(&config.name);
        let missing = vars::missing(&config, service);
        if !missing.is_empty() {
            log::warn!(
                "[mcp] not offering '{}' to the agent: no value for {}",
                config.name,
                missing.join(", ")
            );
            continue;
        }
        let resolved = vars::resolved(&config, service);
        kept.push(with_resolved(server, &resolved));
    }
    kept
}

/// The probe's view of an ACP server config, so both paths resolve variables
/// with one implementation.
fn probe_config_of(server: &McpServer) -> Option<McpServerConfig> {
    let (id, transport, command, args, env, url, headers) = match server {
        McpServer::Stdio(stdio) => (
            None,
            "stdio",
            Some(stdio.command.to_string_lossy().into_owned()),
            stdio.args.clone(),
            pairs(&stdio.env),
            None,
            Vec::new(),
        ),
        McpServer::Http(http) => (
            None,
            "http",
            None,
            Vec::new(),
            Vec::new(),
            Some(http.url.clone()),
            pairs(&http.headers),
        ),
        McpServer::Sse(sse) => (
            None,
            "sse",
            None,
            Vec::new(),
            Vec::new(),
            Some(sse.url.clone()),
            pairs(&sse.headers),
        ),
        _ => return None,
    };
    Some(McpServerConfig {
        id,
        r#type: Some(transport.to_string()),
        name: server_name(server)?.to_string(),
        command,
        args,
        env,
        url,
        headers,
    })
}

fn server_name(server: &McpServer) -> Option<&str> {
    match server {
        McpServer::Stdio(stdio) => Some(&stdio.name),
        McpServer::Http(http) => Some(&http.name),
        McpServer::Sse(sse) => Some(&sse.name),
        _ => None,
    }
}

/// The same server with its env/header values replaced by the resolved ones.
fn with_resolved(server: McpServer, resolved: &McpServerConfig) -> McpServer {
    match server {
        McpServer::Stdio(mut stdio) => {
            stdio.env = resolved
                .env
                .iter()
                .map(|pair| EnvVariable::new(pair.name.clone(), pair.value.clone()))
                .collect();
            McpServer::Stdio(stdio)
        }
        McpServer::Http(mut http) => {
            http.headers = resolved
                .headers
                .iter()
                .map(|pair| HttpHeader::new(pair.name.clone(), pair.value.clone()))
                .collect();
            McpServer::Http(http)
        }
        McpServer::Sse(mut sse) => {
            sse.headers = resolved
                .headers
                .iter()
                .map(|pair| HttpHeader::new(pair.name.clone(), pair.value.clone()))
                .collect();
            McpServer::Sse(sse)
        }
        other => other,
    }
}

fn pairs<T: HasPair>(items: &[T]) -> Vec<McpNameValuePair> {
    items
        .iter()
        .map(|item| McpNameValuePair {
            name: item.name().to_string(),
            value: item.value().to_string(),
        })
        .collect()
}

/// The name/value surface shared by the two pair types the schema uses.
trait HasPair {
    fn name(&self) -> &str;
    fn value(&self) -> &str;
}

impl HasPair for EnvVariable {
    fn name(&self) -> &str {
        &self.name
    }

    fn value(&self) -> &str {
        &self.value
    }
}

impl HasPair for HttpHeader {
    fn name(&self) -> &str {
        &self.name
    }

    fn value(&self) -> &str {
        &self.value
    }
}

/// Inject OAuth Bearer tokens into HTTP/SSE MCP server configs before `session/new`. The token is loaded from the file store (written by `acp_mcp_oauth_start`) and refreshed when it has expired. Only injects if the server has no existing Authorization header — never overrides a user-configured token.
pub(super) async fn inject_oauth_tokens(mcp_servers: Vec<McpServer>) -> Vec<McpServer> {
    let mut injected = Vec::with_capacity(mcp_servers.len());
    for server in mcp_servers {
        injected.push(match server {
            McpServer::Http(mut http) => {
                if let Some(header) = oauth_header(&http.url, &http.headers).await {
                    http.headers.push(header);
                }
                McpServer::Http(http)
            }
            McpServer::Sse(mut sse) => {
                if let Some(header) = oauth_header(&sse.url, &sse.headers).await {
                    sse.headers.push(header);
                }
                McpServer::Sse(sse)
            }
            other => other,
        });
    }
    injected
}

async fn oauth_header(
    url: &str,
    headers: &[agent_client_protocol::schema::v1::HttpHeader],
) -> Option<agent_client_protocol::schema::v1::HttpHeader> {
    if headers
        .iter()
        .any(|h| h.name.eq_ignore_ascii_case("Authorization"))
    {
        return None;
    }
    match crate::acp::mcp_oauth::get_valid_token(url).await {
        Ok(token) => token.map(|token| {
            agent_client_protocol::schema::v1::HttpHeader::new(
                "Authorization",
                format!("Bearer {token}"),
            )
        }),
        Err(e) => {
            log::warn!("[mcp-oauth] token lookup failed for MCP server (url redacted): {e}");
            None
        }
    }
}

/// The MCP server name the host injects for one session.
///
/// Plain sessions keep the historical `troupe` name. A bot-bound session gets
/// a token-scoped name so an engine that caches MCP children by server name
/// across sessions (a shared language server, for example) can never reuse a
/// bot session's child — with its bot-only tools — for a plain or quick chat,
/// or share one bot session's child with another session. The name is derived
/// from the session token, which is reused across a reopen of the same
/// session, so reopening keeps the same server identity.
#[must_use]
pub(super) fn internal_mcp_server_name(bot_bound: bool, token: &str) -> String {
    if !bot_bound {
        return "troupe".to_string();
    }
    let suffix: String = token
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .take(12)
        .collect();
    if suffix.is_empty() {
        "troupe_bot".to_string()
    } else {
        format!("troupe_bot_{suffix}")
    }
}

/// Build the internal `troupe` MCP server config (for the `plan` tool; stdio self-spawn) to
/// prepend into a session's `mcp_servers`. The agent spawns
/// `current_exe() --internal-mcp-plan-server` as a child; the child reads
/// `TERMUL_PLAN_PORT` / `_TOKEN` / `_SESSION_ID` / `_AGENT_ID` from env,
/// runs an rmcp MCP server over stdio, and forwards `plan` calls to
/// the parent TCP listener. The internal server is `McpServer::Stdio`, which
/// `gate_mcp_servers` accepts unconditionally (stdio is mandatory in ACP), so
/// no gate relaxation is needed.
pub(super) fn build_internal_plan_stdio(
    agent_id: &str,
    port: u16,
    token: &str,
    provisional_sid: &str,
    bot_memory: bool,
    bot_items: bool,
    bot_composio: bool,
) -> Vec<McpServer> {
    let exe = std::env::current_exe().unwrap_or_else(|e| {
        log::warn!("[host-mcp] current_exe() failed ({e}); falling back to PATH lookup");
        std::path::PathBuf::from("termul-manager")
    });
    let mut env = vec![
        EnvVariable::new(crate::acp::host_mcp::ENV_PORT, port.to_string()),
        EnvVariable::new(crate::acp::host_mcp::ENV_TOKEN, token.to_string()),
        EnvVariable::new(
            crate::acp::host_mcp::ENV_SESSION_ID,
            provisional_sid.to_string(),
        ),
        EnvVariable::new(crate::acp::host_mcp::ENV_AGENT_ID, agent_id.to_string()),
    ];
    if bot_memory {
        env.push(EnvVariable::new(
            crate::acp::host_mcp::ENV_BOT_MEMORY,
            "1",
        ));
    }
    if bot_items {
        env.push(EnvVariable::new(crate::acp::host_mcp::ENV_BOT_ITEMS, "1"));
    }
    if bot_composio {
        env.push(EnvVariable::new(
            crate::acp::host_mcp::ENV_BOT_COMPOSIO,
            "1",
        ));
    }
    let server_name = internal_mcp_server_name(bot_memory || bot_items || bot_composio, token);
    let stdio = McpServerStdio::new(server_name, exe)
        .args(vec![crate::acp::host_mcp::CHILD_ARG.to_string()])
        .env(env);
    vec![McpServer::Stdio(stdio)]
}

/// Map the agent's advertised `initialize` auth methods to the renderer-facing
/// [`AuthMethodInfo`] contract. Every method is forwarded — no agent-type
/// filtering — with the `type` discriminator (`'agent' | 'terminal' |
/// 'env_var'`) so the renderer decides how to present them (Sign-in button vs.
/// terminal tab vs. env-var prompt). `args`/`env` are populated only for
/// `terminal` methods (the command the renderer runs in a real terminal tab).
/// Extracted so the mapping can be unit-tested without a live connection.
pub(super) fn to_auth_method_infos(methods: &[AuthMethod]) -> Vec<AuthMethodInfo> {
    methods
        .iter()
        .map(|m| {
            let (r#type, args, env) = match m {
                AuthMethod::Terminal(t) => ("terminal", Some(t.args.clone()), Some(t.env.clone())),
                // `env_var` forwards `type` only — the renderer shows a
                // disabled "not supported" entry (respawn-with-env is out of
                // scope), so `vars`/`link` are not carried on the wire.
                AuthMethod::EnvVar(_) => ("env_var", None, None),
                // `AuthMethod` is `#[non_exhaustive]`; a future variant maps to
                // `agent` (the generic sign-in action) rather than being
                // dropped, keeping the `type` union closed.
                _ => ("agent", None, None),
            };
            AuthMethodInfo {
                id: m.id().to_string(),
                name: m.name().to_string(),
                description: m.description().map(str::to_string),
                r#type: r#type.to_string(),
                args,
                env,
                api_key: api_key_shape(m.meta()),
            }
        })
        .collect()
}

/// The key shape an advertised `_meta["api-key"]` asks for, from the provider
/// it names. An unknown provider gets none rather than a guessed shape.
fn api_key_shape(meta: Option<&Meta>) -> Option<ApiKeyShape> {
    match meta?.get("api-key")?.get("provider")?.as_str()? {
        "openai" => Some(ApiKeyShape::Object),
        "google" => Some(ApiKeyShape::Text),
        _ => None,
    }
}

/// Capability gate for `session/load`: requires the agent's `loadSession`
/// capability. Returns a typed error (without contacting the agent) when it is
/// absent. Extracted so the real gate can be unit-tested without an AppHandle.
pub(super) fn gate_load_session(caps: &AgentCapabilities) -> Result<(), String> {
    if caps.load_session {
        Ok(())
    } else {
        Err("agent does not support session/load (loadSession capability)".to_string())
    }
}

/// Capability gate for `session/resume`: requires `sessionCapabilities.resume`.
pub(super) fn gate_resume_session(caps: &AgentCapabilities) -> Result<(), String> {
    if caps.session_capabilities.resume.is_some() {
        Ok(())
    } else {
        Err("agent does not support session/resume".to_string())
    }
}

/// Capability gate for `session/close`: requires `sessionCapabilities.close`.
pub(super) fn gate_close_session(caps: &AgentCapabilities) -> Result<(), String> {
    if caps.session_capabilities.close.is_some() {
        Ok(())
    } else {
        Err("agent does not support session/close".to_string())
    }
}

/// Capability gate for `session/list`: requires `sessionCapabilities.list`.
/// Per the ACP spec: "If `sessionCapabilities.list` is not present … Clients
/// MUST NOT attempt to call `session/list`."
pub(super) fn gate_list_sessions(caps: &AgentCapabilities) -> Result<(), String> {
    if caps.session_capabilities.list.is_some() {
        Ok(())
    } else {
        Err("agent does not support session/list (sessionCapabilities.list)".to_string())
    }
}

/// Capability gate for `session/delete`.
pub(super) fn gate_delete_session(caps: &AgentCapabilities) -> Result<(), String> {
    if caps.session_capabilities.delete.is_some() {
        Ok(())
    } else {
        Err("agent does not support session/delete".to_string())
    }
}

/// Capability gate for `logout`.
pub(super) fn gate_logout(caps: &AgentCapabilities) -> Result<(), String> {
    if caps.auth.logout.is_some() {
        Ok(())
    } else {
        Err("agent does not support logout".to_string())
    }
}

/// Keep absolute roots that differ from `cwd` when the agent advertises
/// `additionalDirectories`. An absent capability yields an empty list.
pub(super) fn filter_additional_directories(
    caps: &AgentCapabilities,
    cwd: &str,
    extras: &[String],
) -> Vec<PathBuf> {
    if caps.session_capabilities.additional_directories.is_none() {
        return Vec::new();
    }
    let cwd_path = std::path::Path::new(cwd);
    let mut out = Vec::new();
    for raw in extras {
        let path = PathBuf::from(raw);
        if path.is_absolute() && path != cwd_path && !out.iter().any(|existing| existing == &path) {
            out.push(path);
        }
    }
    out
}

/// A session config value. Select options are strings. Boolean options are bools.
#[derive(Debug, Clone)]
pub(crate) enum ConfigOptionValue {
    Text(String),
    Bool(bool),
}

impl ConfigOptionValue {
    pub(crate) fn from_json(value: &Value) -> Result<Self, String> {
        match value {
            Value::Bool(flag) => Ok(Self::Bool(*flag)),
            Value::String(text) => Ok(Self::Text(text.clone())),
            _ => Err("config option value must be a string or a boolean".to_string()),
        }
    }
}

/// A key typed into Trellis for an API-key sign-in. Its `Debug` never prints
/// it, and it is never logged or stored.
#[derive(Clone)]
pub struct ApiKey(String);

impl ApiKey {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let key = raw.trim();
        if key.is_empty() {
            return Err("the API key is empty".to_string());
        }
        if key.chars().any(char::is_control) {
            return Err("the API key contains a control character".to_string());
        }
        Ok(Self(key.to_string()))
    }

    pub(super) fn secret(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey(<redacted>)")
    }
}

/// What a sign-in hands the agent beyond the method id.
#[derive(Debug, Clone)]
pub enum AuthCredential {
    Gateway(GatewayAuthInput),
    ApiKey(ApiKey),
}

impl AuthCredential {
    /// `text` with every copy of the carried key replaced: an agent's error
    /// may echo what it was given.
    pub(super) fn redact(&self, text: String) -> String {
        let secret = match self {
            Self::Gateway(gateway) => gateway.api_key.as_deref(),
            Self::ApiKey(key) => Some(key.secret()),
        };
        match secret.filter(|secret| !secret.is_empty()) {
            Some(secret) => text.replace(secret, "<redacted>"),
            None => text,
        }
    }
}

/// Optional gateway fields for Codex `authenticate` `_meta.gateway`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayAuthInput {
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
}

/// Send a command to a driver thread and await its `Send` oneshot reply.
pub(super) async fn send_command<T>(
    command_tx: &mpsc::UnboundedSender<AcpCommand>,
    make: impl FnOnce(oneshot::Sender<Result<T, String>>) -> AcpCommand,
) -> Result<T, String> {
    let (reply_tx, reply_rx) = oneshot::channel();
    command_tx
        .send(make(reply_tx))
        .map_err(|_| "agent thread is no longer running".to_string())?;
    reply_rx
        .await
        .map_err(|_| "agent thread dropped the reply".to_string())?
}

/// Join a driver thread without ever blocking the async runtime indefinitely.
///
/// The join runs on the blocking pool and is capped at [`JOIN_TIMEOUT`]; if a
/// wedged agent thread refuses to exit, we abandon the join (the OS reclaims
/// the thread at process exit) rather than hang the caller / app-exit path.
pub(super) async fn join_thread_bounded(handle: JoinHandle<()>) {
    let join = tokio::task::spawn_blocking(move || {
        let _ = handle.join();
    });
    if tokio::time::timeout(JOIN_TIMEOUT, join).await.is_err() {
        log::warn!("[acp] agent thread did not exit within {JOIN_TIMEOUT:?}; abandoning join");
    }
}

/// Story 8: finalize the durable record of a successfully closed session.
/// Backend-ephemeral sessions (un-promoted warm-pool seeds, one-shot
/// generations) were never registered, so finalizing them would surface a
/// spurious "history finalization failed" — they skip the call entirely.
pub(super) async fn finalize_closed_session_if_durable(
    persistence: Option<&Arc<SessionPersistence>>,
    session_id: &str,
    was_ephemeral: bool,
) -> Result<(), String> {
    if was_ephemeral {
        return Ok(());
    }
    let Some(persistence) = persistence else {
        return Ok(());
    };
    persistence
        .finalize_session(session_id, PersistedSessionStatus::Closed)
        .await
        .map_err(|error| format!("session closed but history finalization failed: {error}"))
}

/// Outcome of a successful promote: whether the session actually transitioned
/// (vs an idempotent no-op on an already-durable session) and, on a real
/// transition, the current title to echo in the `session_info_update` notify.
#[derive(Debug)]
pub(super) struct PromoteOutcome {
    pub(super) promoted: bool,
    pub(super) title: Option<String>,
}

/// Story 8 (ephemeral warm pool): promote a backend-ephemeral session to
/// durable — register the persistence metadata captured at `session/new`,
/// then clear the ephemeral mark. Register-then-unmark ordering means a
/// persistence failure leaves the session ephemeral (no half-promoted state).
/// Idempotent no-op for an already-durable session; `Err(unknown session)`
/// when the driver never created it.
#[cfg(test)]
pub(super) async fn promote_session_in_driver(
    driver_state: &Arc<Mutex<DriverState>>,
    persistence: Option<&Arc<SessionPersistence>>,
    agent_id: &AgentId,
    session_id: &SessionId,
    bot_home_txn: Option<String>,
) -> Result<PromoteOutcome, String> {
    promote_session_committed_in_driver(
        driver_state,
        persistence,
        agent_id,
        session_id,
        bot_home_txn,
        None,
        &[],
        None,
    )
    .await
}

/// `promote_session` with the optional strict hot-switch commit. When `commit`
/// is present, Home + binding + switch relation are applied under the host's
/// registration lock; any failure leaves the previous state untouched.
#[allow(clippy::too_many_arguments)]
pub(super) async fn promote_session_committed_in_driver(
    driver_state: &Arc<Mutex<DriverState>>,
    persistence: Option<&Arc<SessionPersistence>>,
    agent_id: &AgentId,
    session_id: &SessionId,
    bot_home_txn: Option<String>,
    commit: Option<super::PromoteCommit>,
    sinks: &[Arc<dyn crate::web::EventSink>],
    bindings: Option<&crate::routing::SessionBindings>,
) -> Result<PromoteOutcome, String> {
    // Hold the driver's session-lifecycle gate across the existence check,
    // commit and unmark. Close/dispose acquire the same gate, so the session
    // cannot disappear between validation and binding/Home/marker writes.
    let lifecycle = driver_state.lock().lifecycle_lock();
    let _lifecycle_guard = lifecycle.lock_owned().await;
    let (registration, carried_account_key, stored_binding) = {
        let state = driver_state.lock();
        if state.session_root(&session_id.0).is_none() {
            log::warn!(
                "[acp] {agent_id} session promotion failed: unknown session {}",
                crate::logging::redact_session_id(&session_id.0)
            );
            return Err(format!(
                "unknown session: {}",
                crate::logging::redact_session_id(&session_id.0)
            ));
        }
        if !state.is_ephemeral(&session_id.0) {
            // Already durable — promotion is an idempotent no-op.
            return Ok(PromoteOutcome {
                promoted: false,
                title: None,
            });
        }
        (
            state.promotable_registration(&session_id.0),
            state.ephemeral_account_key(&session_id.0),
            state.ephemeral_binding(&session_id.0),
        )
    };
    // The create-time temporary route binding lives only on the driver while
    // the session is ephemeral. Promotion is the one atomic entry that moves
    // it to the persisted SessionBindings transaction (inside
    // `commit_ephemeral_registration`); an explicit commit binding still wins.
    let mut effective_commit = commit;
    if let Some(binding) = stored_binding {
        match effective_commit.as_mut() {
            Some(existing) if existing.binding.is_some() => {}
            Some(existing) => existing.binding = Some(binding),
            None => {
                effective_commit = Some(super::PromoteCommit {
                    binding: Some(binding),
                    ..super::PromoteCommit::default()
                });
            }
        }
    }
    let writing_binding = effective_commit
        .as_ref()
        .and_then(|commit| commit.binding.as_ref())
        .is_some();
    let previous_binding = if writing_binding {
        let Some(store) = bindings else {
            return Err("session bindings store unavailable".to_string());
        };
        Some((
            store.clone(),
            store
                .get(&session_id.0)
                .map_err(|error| format!("failed to read the previous session binding: {error}"))?,
        ))
    } else {
        None
    };
    let restore_binding = || {
        if let Some((store, previous)) = previous_binding.as_ref() {
            let restored = match previous {
                Some(binding) => store.set(&session_id.0, binding.clone()).map(|_| ()),
                None => store.delete(&session_id.0).map(|_| ()),
            };
            if let Err(error) = restored {
                log::warn!(
                    "[acp] session {} promotion rollback could not restore session binding: {error}",
                    crate::logging::redact_session_id(&session_id.0)
                );
            }
        }
    };
    let Some(persistence) = persistence else {
        // No durable store attached (e.g. desktop without persistence): the
        // session stays ephemeral and chat remains non-durable.
        log::warn!(
            "[acp] {agent_id} session {} promotion failed: persistence unavailable",
            crate::logging::redact_session_id(&session_id.0)
        );
        return Err("session persistence unavailable".to_string());
    };
    // The NewSession arm marks + stashes together (single producer), so a
    // missing stash is a driver bug, not a recoverable case — fail loudly
    // rather than registering a cwd-only record that silently loses the
    // project/namespace/worktree metadata.
    let Some(registration) = registration else {
        log::warn!(
            "[acp] {agent_id} session {} promotion failed: ephemeral without a promotable registration (driver bug)",
            crate::logging::redact_session_id(&session_id.0)
        );
        return Err(format!(
            "session {} is ephemeral but has no promotable registration (driver bug)",
            crate::logging::redact_session_id(&session_id.0)
        ));
    };
    let metadata = commit_ephemeral_registration(
        persistence,
        registration,
        session_id,
        bot_home_txn,
        effective_commit,
        carried_account_key.as_deref(),
        sinks,
        bindings,
    )
    .await?;
    if let Err(error) = converge_promoted_session(driver_state, persistence, agent_id, session_id).await {
        // The session vanished mid-commit: roll the binding write back too so
        // no half-promoted binding is left on disk.
        restore_binding();
        return Err(error);
    }
    Ok(PromoteOutcome {
        promoted: true,
        title: metadata.title,
    })
}

/// Re-read the shared SQLite cooldown table inside the commit critical section
/// for the fixed real account and every alias key that can block it. A pause
/// or effective cooldown that landed while the hot switch waited for a lock
/// must abort before any Home, binding or marker write.
fn recheck_commit_account_cooldown(
    persistence: &SessionPersistence,
    commit: Option<&super::PromoteCommit>,
) -> Result<(), String> {
    let Some(binding) = commit.and_then(|commit| commit.binding.as_ref()) else {
        return Ok(());
    };
    let Some(account_key) = binding
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty())
    else {
        return Ok(());
    };
    let root = persistence.root();
    let app_data = root.parent().unwrap_or(root);
    let store = crate::routing::ProviderCooldownStore::open(app_data).map_err(|error| {
        format!(
            "ROUTE_TARGET_UNAVAILABLE: could not read account cooldown state: {}",
            error.message
        )
    })?;
    let cooldown = store.snapshot().map_err(|error| {
        format!(
            "ROUTE_TARGET_UNAVAILABLE: could not read account cooldown state: {}",
            error.message
        )
    })?;
    let mut keys = crate::routing::failure::cooldown_keys_for(account_key, None);
    let agent_id = binding.agent_id.trim();
    if !agent_id.is_empty() {
        for alias in [
            format!("agent:{agent_id}"),
            format!("agent:acp-registry:{agent_id}"),
        ] {
            if !keys.iter().any(|existing| existing == &alias) {
                keys.push(alias);
            }
        }
    }
    match crate::routing::failure::cooldown_availability_for_keys(
        &keys,
        &cooldown,
        crate::routing::provider_cooldown::now_ms(),
    ) {
        Some(crate::routing::SlotAvailability::Paused) => Err(format!(
            "ROUTE_TARGET_UNAVAILABLE: account {account_key} is paused"
        )),
        Some(crate::routing::SlotAvailability::Cooldown { until_ts }) => Err(format!(
            "ROUTE_TARGET_UNAVAILABLE: account {account_key} is cooling down until {until_ts}"
        )),
        _ => Ok(()),
    }
}

/// The host-side commit transaction for an ephemeral session: register it
/// (bot Home demotion included), persist its routing binding, and write the
/// switch relation (marker + `continued_from`) under the registration lock.
/// Any failure restores the previous binding/home state.
#[allow(clippy::too_many_arguments)]
pub(super) async fn commit_ephemeral_registration(
    persistence: &SessionPersistence,
    mut registration: crate::acp::session_persistence::SessionRegistration,
    session_id: &SessionId,
    bot_home_txn: Option<String>,
    commit: Option<super::PromoteCommit>,
    carried_account_key: Option<&str>,
    sinks: &[Arc<dyn crate::web::EventSink>],
    bindings: Option<&crate::routing::SessionBindings>,
) -> Result<crate::acp::session_persistence::SessionMetadata, String> {
    if bot_home_txn.is_some() {
        registration.bot_home_txn = bot_home_txn;
    }
    let Some(commit) = commit else {
        return persistence.register_session(registration).await.map_err(|error| {
            log::warn!(
                "[acp] session {} promotion failed: durable registration write failed: {error}",
                crate::logging::redact_session_id(&session_id.0)
            );
            format!("failed to persist promoted session: {error}")
        });
    };
    if let Some(binding) = commit.binding.as_ref() {
        let carried = carried_account_key
            .map(str::trim)
            .filter(|key| !key.is_empty());
        let requested = binding
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty());
        if requested != carried {
            return Err(format!(
                "ROUTE_TARGET_MISMATCH: temporary session carries account {} but the commit requested {}",
                carried.unwrap_or("<none>"),
                requested.unwrap_or("<none>")
            ));
        }
    }
    if let Some(bot_home) = commit.bot_home {
        registration.bot_home = Some(bot_home);
    }
    let guard = persistence.registration_guard().await;
    recheck_commit_account_cooldown(persistence, Some(&commit))?;
    let previous_binding = match (&commit.binding, bindings) {
        (Some(binding), Some(store)) => {
            let previous = store
                .get(&session_id.0)
                .map_err(|error| format!("failed to read the previous session binding: {error}"))?;
            if let Err(error) = store.set(&session_id.0, binding.clone()) {
                log::warn!(
                    "[acp] session {} hot-switch commit failed: binding persistence failed: {error}",
                    crate::logging::redact_session_id(&session_id.0)
                );
                return Err(format!(
                    "failed to persist the switched session binding: {error}"
                ));
            }
            Some(previous)
        }
        (Some(_), None) => {
            return Err("session bindings store unavailable".to_string());
        }
        (None, _) => None,
    };
    let restore_binding = || {
        if let (Some(previous), Some(store)) = (previous_binding.as_ref(), bindings) {
            match previous {
                Some(binding) => {
                    let _ = store.set(&session_id.0, binding.clone());
                }
                None => {
                    let _ = store.delete(&session_id.0);
                }
            }
        }
    };
    let slug = registration.bot_slug.clone();
    // Only a registration that actually demotes a Home records the previous
    // Home pins to restore. A non-Home hot switch must never invoke the Home
    // restore path (which would clear the bot's untouched existing Home).
    let home_restore = match (&registration.bot_home, slug.as_deref()) {
        (Some(true), Some(slug)) => Some((slug.to_string(), persistence.bot_home_ids(slug))),
        _ => None,
    };
    let switch_record = commit.switch_record.clone();
    let continued_from = match &switch_record {
        Some(record) => {
            if record.new_session_id != session_id.0 {
                restore_binding();
                return Err(
                    "switch record newSessionId does not match the promoted session".to_string(),
                );
            }
            Some(record.session_id.clone())
        }
        None => None,
    };
    let metadata = match persistence
        .register_session_locked(registration.clone(), None, continued_from)
        .await
    {
        Ok(metadata) => metadata,
        Err(error) => {
            restore_binding();
            log::warn!(
                "[acp] session {} promotion failed: durable registration write failed: {error}",
                crate::logging::redact_session_id(&session_id.0)
            );
            return Err(format!("failed to persist promoted session: {error}"));
        }
    };
    if let Some(record) = switch_record {
        let old_agent_id = persistence
            .metadata(&record.session_id)
            .ok()
            .and_then(|metadata| metadata.runtime_agent_id)
            .map(AgentId)
            .unwrap_or_default();
        if let Err(error) = super::history::record_agent_switch_marker_only(
            persistence,
            sinks,
            old_agent_id,
            record.session_id.clone(),
            record,
        )
        .await
        {
            let restore_home = home_restore
                .as_ref()
                .map(|(slug, previous_home_ids)| (slug.as_str(), previous_home_ids.as_slice()));
            if let Err(rollback_error) = persistence
                .rollback_registered_session_locked(&session_id.0, restore_home)
                .await
            {
                log::warn!(
                    "[acp] session {} hot-switch rollback failed: {rollback_error}",
                    crate::logging::redact_session_id(&session_id.0)
                );
            }
            restore_binding();
            return Err(format!("failed to commit the switch relation: {error}"));
        }
    }
    drop(guard);
    Ok(metadata)
}

/// Story 8: post-register convergence for a promoted session. The register
/// await dropped the driver-state lock, so a concurrent CloseSession /
/// DisposeEphemeralSession in the same driver may have removed the session
/// mid-promote (its close skipped finalization because the mark was still
/// ephemeral at that check). If the session is gone, finalize the just-written
/// record Closed so it cannot linger as a phantom Active entry, and report the
/// race. Otherwise clear the ephemeral mark — the session is now durable.
pub(super) async fn converge_promoted_session(
    driver_state: &Arc<Mutex<DriverState>>,
    persistence: &Arc<SessionPersistence>,
    agent_id: &AgentId,
    session_id: &SessionId,
) -> Result<(), String> {
    {
        let mut state = driver_state.lock();
        if state.session_root(&session_id.0).is_some() {
            state.unmark_ephemeral(&session_id.0);
            log::info!(
                "[acp] {agent_id} session {} promoted to durable",
                crate::logging::redact_session_id(&session_id.0)
            );
            return Ok(());
        }
    }
    if let Err(error) = persistence
        .finalize_session(&session_id.0, PersistedSessionStatus::Closed)
        .await
    {
        log::warn!("[acp] {agent_id} finalizing a promote-raced session failed: {error}");
    }
    Err(format!(
        "session {} closed during promotion",
        crate::logging::redact_session_id(&session_id.0)
    ))
}

/// The native system-prompt channel a bot's standing instructions travel
/// through for one agent. The channel is resolved from the launch config's id,
/// command/basename and arguments so a provider-bound or derived config id
/// still reaches the same engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SystemPromptChannel {
    /// OpenCode reads `AGENTS.md` from `OPENCODE_CONFIG_DIR` (existing overlay).
    OpenCode,
    /// `_meta.antigravity.systemPrompt.append` on `session/new`.
    Antigravity,
    /// `_meta.systemPrompt = { append }` on `session/new`.
    Claude,
    /// `_meta.jetbrains.air.customInstructions` on `session/new`.
    Codex,
    /// Isolated `HOME` with `.commandcode/AGENTS.md` (Command Code user memory).
    CommandCode,
    /// Isolated `PI_CODING_AGENT_DIR` with `APPEND_SYSTEM.md`.
    Pi,
    /// Isolated `GEMINI_CLI_HOME` with `.gemini/GEMINI.md`.
    Gemini,
    /// No native channel: the first-turn preamble fallback.
    Fallback,
}

impl SystemPromptChannel {
    /// The config-file overlay engine, when this channel needs one.
    pub(super) fn instruction_engine(self) -> Option<crate::acp::instruction_overlay::InstructionEngine> {
        use crate::acp::instruction_overlay::InstructionEngine;
        match self {
            Self::CommandCode => Some(InstructionEngine::CommandCode),
            Self::Pi => Some(InstructionEngine::Pi),
            Self::Gemini => Some(InstructionEngine::Gemini),
            _ => None,
        }
    }
}

fn normalized_config_id(config: &AgentConfig) -> String {
    config
        .config_id
        .as_deref()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

/// The executable stem of the launch command, lowercased, with common Windows
/// shim extensions stripped (e.g. `C:\...\cmdc.cmd` -> `cmdc`).
fn normalized_command_stem(config: &AgentConfig) -> String {
    let trimmed = config.command.trim().trim_matches('"');
    let leaf = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    let lower = leaf.to_ascii_lowercase();
    match lower.rsplit_once('.') {
        Some((stem, "exe" | "cmd" | "bat" | "ps1" | "com")) => stem.to_string(),
        _ => lower,
    }
}

fn normalized_args(config: &AgentConfig) -> Vec<String> {
    config
        .args
        .iter()
        .map(|arg| arg.to_ascii_lowercase())
        .collect()
}

/// Resolve which native system-prompt channel `config` belongs to. Id,
/// command stem and launch args are all consulted so derived ids such as
/// `bot:...` / `provider:<id>:claude-acp` and custom-agent launches still hit.
pub(super) fn system_prompt_channel(config: &AgentConfig) -> SystemPromptChannel {
    let id = normalized_config_id(config);
    let stem = normalized_command_stem(config);
    let args = normalized_args(config);
    let arg_has = |needle: &str| args.iter().any(|arg| arg.contains(needle));

    if super::bot_agent::is_opencode_agent_config(config) {
        return SystemPromptChannel::OpenCode;
    }
    if id == crate::acp::antigravity_agent::ANTIGRAVITY_ACP_CONFIG_ID
        || id.ends_with(":antigravity-acp")
        || id.contains("antigravity")
        || stem == "agy"
        || stem == "agy_acp_server"
        || arg_has("antigravity-acp")
        || arg_has("agy_acp_server")
    {
        return SystemPromptChannel::Antigravity;
    }
    if id == "acp-registry:claude-acp"
        || id.ends_with(":claude-acp")
        || id.contains("claude-acp")
        || id.contains("claude-agent-acp")
        || id.contains("claude-code-acp")
        || matches!(stem.as_str(), "claude-acp" | "claude-agent-acp" | "claude-code-acp")
        || arg_has("claude-acp")
        || arg_has("claude-agent-acp")
        || arg_has("claude-code-acp")
    {
        return SystemPromptChannel::Claude;
    }
    if id == "acp-registry:codex-acp"
        || id.ends_with(":codex-acp")
        || id.contains("codex-acp")
        || stem == "codex-acp"
        || arg_has("codex-acp")
    {
        return SystemPromptChannel::Codex;
    }
    if id == "command-code-acp"
        || id.contains("command-code-acp")
        || id.contains("commandcode")
        || id.contains("command-code")
        || matches!(stem.as_str(), "cmdc" | "commandcode" | "command-code")
        || arg_has("command-code")
        || arg_has("commandcode")
        || (stem == "cmd" && args.iter().any(|arg| arg == "acp"))
    {
        return SystemPromptChannel::CommandCode;
    }
    if id == "acp-registry:pi-acp"
        || id.ends_with(":pi-acp")
        || id.contains("pi-acp")
        || matches!(stem.as_str(), "pi" | "pi-acp")
        || arg_has("pi-acp")
        || arg_has("@earendil-works/pi-coding-agent")
    {
        return SystemPromptChannel::Pi;
    }
    if id == "acp-registry:gemini"
        || id == "acp-registry:gemini-cli"
        || id.contains("gemini")
        || matches!(stem.as_str(), "gemini" | "gemini-cli")
        || arg_has("@google/gemini-cli")
        || arg_has("gemini-cli")
    {
        return SystemPromptChannel::Gemini;
    }
    SystemPromptChannel::Fallback
}

/// Per-agent runtime behavior quirks, resolved ONCE at spawn from the
/// agent-identity predicate ([`crate::acp::factory_key::is_factory_droid`] —
/// the single source). Threading a bare bool through the driver made each
/// gated behavior easy to forget; the profile names them.
#[derive(Debug, Clone, Copy)]
pub(super) struct AgentRuntimeProfile {
    /// Factory Droid echoes environment values in its stdio trace: suppress
    /// the raw stdin/stdout JSON-RPC trace and log agent stderr length-only.
    pub(super) redact_output: bool,
    /// Droid acknowledges `session/set_config_option` with `{}` instead of the
    /// ACP-required full snapshot: parse its reply leniently
    /// (`factory_config_option_result`).
    pub(super) lenient_config_option_ack: bool,
    /// Replace crash/initialize failure messages with a generic Factory Droid
    /// string toward the renderer (agents may echo env values in errors).
    pub(super) mask_failure_details: bool,
    /// Claude Agent ACP omits reasoning text unless the session asks for a
    /// summarized thinking display. The chat already renders `agent_thought_chunk`
    /// as a Thought row.
    pub(super) summarize_thinking: bool,
    /// Claude and Codex ACP versions that send native subagent sessions (AIR
    /// draft or RFD form): advertise `subagents` so each subagent reports its
    /// real end and can be stopped. Gates only the advertisement; the router in
    /// `native_subagents.rs` handles subagent updates from any agent.
    pub(super) native_subagents: bool,
    /// How long the agent may take to answer `initialize`
    /// ([`initialize_timeout`]).
    pub(super) init_timeout: Duration,
    /// How long the agent may take to exit after its protocol ends
    /// ([`agent_exit_grace`]).
    pub(super) exit_grace: Duration,
    /// Optional bound on an `authenticate` round-trip (Antigravity uses it so
    /// a dropped browser login cannot pin the dedicated login process).
    pub(super) authenticate_timeout: Option<Duration>,
    /// The native system-prompt channel for a bot's standing instructions.
    pub(super) system_prompt: SystemPromptChannel,
}

/// True for the managed Claude ACP agent and for a process launched from the
/// `claude-agent-acp` package (including provider-bound bodies and derived
/// launch configs).
pub(super) fn requests_summarized_thinking(config: &AgentConfig) -> bool {
    system_prompt_channel(config) == SystemPromptChannel::Claude
}

/// `_meta.claudeCode.options.thinking` for Claude Agent ACP.
///
/// The adapter copies this object onto the Agent SDK query. `display:
/// "summarized"` is what makes current Claude models return reasoning text.
/// Without it, thinking blocks arrive empty and Trellis draws no Thought row.
pub(super) fn summarized_thinking_meta() -> Meta {
    Meta::from_iter([(
        "claudeCode".to_string(),
        serde_json::json!({
            "options": {
                "thinking": { "type": "adaptive", "display": "summarized" }
            }
        }),
    )])
}

/// `meta` plus a bot's standing instructions, for an engine that accepts a
/// system-prompt append on `session/new`.
///
/// The text is placed under `_meta.antigravity.systemPrompt.append`, which the
/// Antigravity ACP agent appends to its own system prompt once per session. A
/// bot with no instructions changes nothing.
pub(super) fn with_bot_instructions(meta: Option<Meta>, bot: &crate::bots::SessionPackage) -> Option<Meta> {
    if bot.instructions.trim().is_empty() {
        return meta;
    }
    let mut meta = meta.unwrap_or_default();
    meta.insert(
        "antigravity".to_string(),
        serde_json::json!({ "systemPrompt": { "append": bot.instructions } }),
    );
    Some(meta)
}

/// `meta` plus a bot's standing instructions as Claude Agent ACP's
/// `_meta.systemPrompt.append` (`{ mode, content }`-era clients also accept the
/// object form; the adapter forwards `{ append }` straight to the SDK preset).
pub(super) fn with_claude_instructions(
    meta: Option<Meta>,
    bot: &crate::bots::SessionPackage,
) -> Option<Meta> {
    if bot.instructions.trim().is_empty() {
        return meta;
    }
    let mut meta = meta.unwrap_or_default();
    meta.insert(
        "systemPrompt".to_string(),
        serde_json::json!({ "append": bot.instructions }),
    );
    Some(meta)
}

/// `meta` plus a bot's standing instructions as Codex ACP custom instructions,
/// which codex-acp passes to a new thread as `developerInstructions`
/// (`_meta.jetbrains.air.customInstructions`). Existing `jetbrains.air` fields
/// are preserved.
pub(super) fn with_codex_instructions(
    meta: Option<Meta>,
    bot: &crate::bots::SessionPackage,
) -> Option<Meta> {
    if bot.instructions.trim().is_empty() {
        return meta;
    }
    let mut meta = meta.unwrap_or_default();
    let mut jetbrains = meta
        .get("jetbrains")
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut air = jetbrains
        .get("air")
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    air.insert(
        "customInstructions".to_string(),
        serde_json::Value::String(bot.instructions.clone()),
    );
    jetbrains.insert("air".to_string(), serde_json::Value::Object(air));
    meta.insert(
        "jetbrains".to_string(),
        serde_json::Value::Object(jetbrains),
    );
    Some(meta)
}

/// The block an engine that takes no system prompt gets ahead of its first
/// user turn: the same text, in a fence that says where it came from.
pub(super) fn bot_preamble(bot: &crate::bots::SessionPackage) -> String {
    format!(
        "<standing-instructions bot=\"{}\">\n\n\
         The user set these when they created this bot, and only they can change them. \
         They are how you work in this chat.\n\n\
         {}\n\n\
         </standing-instructions>",
        bot.name, bot.instructions
    )
}

/// `content` with one text block ahead of it.
pub(super) fn prepend_preamble(
    content: Vec<agent_client_protocol::schema::v1::ContentBlock>,
    preamble: &str,
) -> Vec<agent_client_protocol::schema::v1::ContentBlock> {
    use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
    let mut blocks = Vec::with_capacity(content.len() + 1);
    blocks.push(ContentBlock::Text(TextContent::new(preamble)));
    blocks.extend(content);
    blocks
}

/// `meta` plus the Claude Agent ACP options of a headless session. Claude
/// Code reads, searches and runs some tools inside its cwd without asking,
/// so the host also limits its built-in tools to the ones `allowlist` names
/// and denies the protected paths in the flag settings tier. It loads no
/// settings files, so no saved allow rule, hook or sandbox auto-allow runs a
/// tool without asking the host, and it offers no bypass mode. Other agents
/// ignore `claudeCode`.
pub(super) fn with_headless_options(
    mut meta: Meta,
    allowlist: &crate::acp::session::ToolAllowlist,
) -> Meta {
    use agent_client_protocol::schema::v1::ToolKind;
    const CLAUDE_TOOLS: [(ToolKind, &[&str]); 5] = [
        (ToolKind::Read, &["Read"]),
        (ToolKind::Search, &["Grep", "Glob"]),
        (ToolKind::Edit, &["Edit", "Write", "NotebookEdit"]),
        (ToolKind::Execute, &["Bash", "BashOutput", "KillShell"]),
        (ToolKind::Fetch, &["WebFetch", "WebSearch"]),
    ];
    let tools: Vec<&str> = CLAUDE_TOOLS
        .iter()
        .filter(|(kind, _)| allowlist.allows(*kind))
        .flat_map(|(_, names)| names.iter().copied())
        .collect();
    let deny: Vec<String> = crate::acp::session::PROTECTED_DIRS
        .iter()
        .map(|dir| format!("**/{dir}/**"))
        .chain(
            crate::acp::session::PROTECTED_FILES
                .iter()
                .map(|file| format!("**/{file}")),
        )
        .chain(["**/.env*".to_string()])
        .flat_map(|pattern| [format!("Read({pattern})"), format!("Edit({pattern})")])
        .collect();
    let claude = meta
        .entry("claudeCode".to_string())
        .or_insert_with(|| serde_json::json!({}));
    if !claude.is_object() {
        *claude = serde_json::json!({});
    }
    let options = claude
        .as_object_mut()
        .map(|c| c.entry("options".to_string()).or_insert_with(|| serde_json::json!({})));
    if let Some(serde_json::Value::Object(options)) = options {
        options.insert("settingSources".to_string(), serde_json::json!([]));
        options.insert(
            "allowDangerouslySkipPermissions".to_string(),
            serde_json::json!(false),
        );
        options.insert("tools".to_string(), serde_json::json!(tools));
        options.insert(
            "settings".to_string(),
            serde_json::json!({ "permissions": { "deny": deny } }),
        );
    }
    meta
}

impl AgentRuntimeProfile {
    pub(super) fn resolve(config: &AgentConfig) -> Self {
        let factory_droid = crate::acp::factory_key::is_factory_droid(config);
        Self {
            redact_output: factory_droid,
            lenient_config_option_ack: factory_droid,
            mask_failure_details: factory_droid,
            summarize_thinking: requests_summarized_thinking(config),
            native_subagents: super::native_subagents::uses_native_subagents(config),
            init_timeout: super::initialize_timeout(config),
            exit_grace: super::agent_exit_grace(config),
            authenticate_timeout: super::authenticate_timeout(config),
            system_prompt: system_prompt_channel(config),
        }
    }

    /// Add a bot's standing instructions to a `session/new` meta for the
    /// session-meta engines; other channels leave the meta unchanged.
    pub(super) fn with_session_instructions(
        &self,
        meta: Option<Meta>,
        bot: &crate::bots::SessionPackage,
    ) -> Option<Meta> {
        match self.system_prompt {
            SystemPromptChannel::Antigravity => with_bot_instructions(meta, bot),
            SystemPromptChannel::Claude => with_claude_instructions(meta, bot),
            SystemPromptChannel::Codex => with_codex_instructions(meta, bot),
            _ => meta,
        }
    }

    /// True when `with_session_instructions` actually attaches instructions to
    /// `session/new` meta for this engine.
    pub(super) fn has_session_meta_channel(&self) -> bool {
        matches!(
            self.system_prompt,
            SystemPromptChannel::Antigravity
                | SystemPromptChannel::Claude
                | SystemPromptChannel::Codex
        )
    }

    /// The config-file overlay engine, when this agent needs an isolated
    /// per-bot process directory.
    pub(super) fn instruction_engine(
        &self,
    ) -> Option<crate::acp::instruction_overlay::InstructionEngine> {
        self.system_prompt.instruction_engine()
    }
}

/// The Linux pidfd reaper busy-loops on the agent thread when its fd stays
/// readable. That cfg is a rustc flag from `.cargo/config.toml`; a binary
/// built without it (repo-root `cargo build --manifest-path` before the root
/// config existed) still runs the spinning backend. Say so once, at the first
/// spawn.
pub(super) fn warn_if_pidfd_reaper() {
    #[cfg(all(unix, not(async_process_force_signal_backend)))]
    {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            log::warn!(
                "[acp] async-process is using the Linux pidfd reaper; an idle acp-agent thread can pin a CPU core. Rebuild with async_process_force_signal_backend set (.cargo/config.toml at the repo root and in src-tauri)"
            );
        });
    }
}

/// Droid acknowledges `session/set_config_option` with `{}` instead of the
/// ACP-required full snapshot. Do not mistake a malformed snapshot for an
/// acknowledgement, or replace the renderer's known options with an empty list.
pub(super) fn factory_config_option_result(
    value: Value,
) -> Result<Option<Vec<SessionConfigOption>>, String> {
    if value.as_object().is_some_and(|object| object.is_empty()) {
        return Ok(None);
    }
    // The schema's DefaultOnError would otherwise turn a malformed field into
    // an empty list, silently clearing all visible options.
    if !value.get("configOptions").is_some_and(Value::is_array) {
        return Err("Factory Droid returned invalid config options".to_string());
    }
    serde_json::from_value::<SetSessionConfigOptionResponse>(value)
        .map(|response| Some(response.config_options))
        .map_err(|_| "Factory Droid returned invalid config options".to_string())
}

#[cfg(test)]
#[path = "bot_mcp_filter_tests.rs"]
mod bot_mcp_filter_tests;
#[cfg(test)]
#[path = "gates_tests.rs"]
mod gates_tests;
#[cfg(test)]
#[path = "gates_capability_tests.rs"]
mod gates_capability_tests;

