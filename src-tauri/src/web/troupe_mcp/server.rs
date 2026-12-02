//! The Troupe MCP tools another AI app calls: read the projects, agents and
//! chats on this host and follow one chat's status and replies. Each call goes
//! through the host's [`ThreadControl`]. Results are JSON text; a refusal is
//! an error result whose text says what to do next.

use std::sync::Arc;
use std::time::Duration;

use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::{tool, tool_handler, tool_router, ServerHandler};
use serde::{Deserialize, Serialize};

use crate::acp::thread_control::{ThreadControl, ThreadControlError, MAX_STATUS_WAIT};

/// What a connecting AI reads first: how the tools fit together.
pub const INSTRUCTIONS: &str = "Troupe runs AI coding agents in chats grouped by project. \
Use list_projects to find a project and list_threads to see its chats. \
get_thread_status tells you whether a chat is working, needs the user (a permission request \
or question waiting in Troupe), idle, or stopped, plus the start of its newest reply; pass \
wait_seconds to wait for a working chat to settle instead of calling it in a loop. \
read_thread returns the whole transcript in pages. Keep answers to the user short: summarize \
the newest reply rather than reading whole transcripts aloud.";

#[derive(Debug, Clone, Default, Deserialize, schemars::JsonSchema)]
pub struct ListThreadsInput {
    /// Only chats of this project (a projectId from list_projects).
    #[serde(default)]
    pub project_id: Option<String>,
    /// How many chats, newest first: 20 by default, at most 50.
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
pub struct ThreadStatusInput {
    /// The chat's threadId.
    pub thread_id: String,
    /// Wait up to this many seconds (at most 25) for a working chat to
    /// finish or need the user before answering. 0, the default, answers now.
    #[serde(default)]
    pub wait_seconds: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, schemars::JsonSchema)]
pub struct ReadThreadInput {
    /// The chat's threadId.
    pub thread_id: String,
    /// How many messages to skip; 0, the default, starts at the oldest.
    #[serde(default)]
    pub offset: Option<u32>,
    /// How many messages to return: 50 by default, at most 200.
    #[serde(default)]
    pub limit: Option<u32>,
}

/// One connection's view of the tools. Cheap to clone: the factory makes one
/// per MCP session or stateless request.
#[derive(Clone)]
pub struct TroupeMcpServer {
    control: Arc<ThreadControl>,
    tool_router: ToolRouter<Self>,
}

fn json<T: Serialize>(value: &T) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| "null".to_string())
}

fn refusal(tool: &str, error: &ThreadControlError) -> String {
    log::info!("[troupe-mcp] {tool} refused ({})", error.code());
    error.message()
}

#[tool_router]
impl TroupeMcpServer {
    #[must_use]
    pub fn new(control: Arc<ThreadControl>) -> Self {
        Self {
            control,
            tool_router: Self::tool_router(),
        }
    }

    #[tool(
        name = "list_projects",
        description = "List the projects in Troupe: projectId, name, folder path and whether it is the default project.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn list_projects(&self) -> String {
        json(&serde_json::json!({ "projects": self.control.list_projects() }))
    }

    #[tool(
        name = "list_agents",
        description = "List the agents a new chat can run on: agentId and name.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn list_agents(&self) -> String {
        json(&serde_json::json!({ "agents": self.control.list_agents() }))
    }

    #[tool(
        name = "list_threads",
        description = "List chats, newest first, with threadId, projectId, title, status (working, needs_you, idle or stopped) and last activity time in milliseconds since the epoch.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn list_threads(
        &self,
        Parameters(input): Parameters<ListThreadsInput>,
    ) -> Result<String, String> {
        self.control
            .list_threads(input.project_id, input.limit.map(|limit| limit as usize))
            .await
            .map(|threads| json(&serde_json::json!({ "threads": threads })))
            .map_err(|error| refusal("list_threads", &error))
    }

    #[tool(
        name = "get_thread_status",
        description = "Get a chat's status (working, needs_you, idle or stopped), its title and the start of its newest reply. needs_you means a permission request or question waits for the user in Troupe. Pass wait_seconds (up to 25) to wait for a working chat to settle.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn get_thread_status(
        &self,
        Parameters(input): Parameters<ThreadStatusInput>,
    ) -> Result<String, String> {
        let wait = input
            .wait_seconds
            .map(|seconds| Duration::from_secs(u64::from(seconds)).min(MAX_STATUS_WAIT));
        self.control
            .status(input.thread_id, wait)
            .await
            .map(|report| json(&report))
            .map_err(|error| refusal("get_thread_status", &error))
    }

    #[tool(
        name = "read_thread",
        description = "Read a chat's transcript in pages: a header, then messages with their tool calls. Use offset and limit to page through long chats.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn read_thread(
        &self,
        Parameters(input): Parameters<ReadThreadInput>,
    ) -> Result<String, String> {
        self.control
            .read(input.thread_id, input.offset, input.limit)
            .await
            .map(|page| page.text)
            .map_err(|error| refusal("read_thread", &error))
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for TroupeMcpServer {
    fn get_info(&self) -> rmcp::model::ServerConfig {
        rmcp::model::ServerConfig::new(
            rmcp::model::ServerCapabilities::builder()
                .enable_tools()
                .build(),
        )
        .with_instructions(INSTRUCTIONS)
    }
}
