//! The bot memory tools (`bot_memory_save`, `bot_memory_forget`) in the host
//! `troupe` MCP child.
//!
//! They exist only for a session bound to a bot whose memory mode is
//! `trellis`: the parent answers `DescribeBot` with an empty list otherwise,
//! so an unbound chat never sees them. A call travels over `FrameKind::BotMemory`
//! and is answered by [`crate::bots::memory`] against the bot's own directory.
//!
//! The tools are deliberately narrow. A save appends one dated line (or moves
//! the date of an identical one); a forget removes the lines it matched.
//! Neither takes a whole file body, so an agent cannot rewrite history it did
//! not intend to touch.

use rmcp::model::{CallToolResult, ContentBlock, Tool};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

use super::child::ChildConfig;
use super::comu_tools::parse_tool_definitions;
use super::{FrameKind, FrameReply, FrameRequest};
use crate::bots::{memory, MemoryMode, SessionPackage};

/// How long a memory call may take: it is a local file edit.
pub const BOT_ROUND_TRIP: std::time::Duration = std::time::Duration::from_secs(10);
/// A memory reply is a line or two; anything larger is a fault.
const MAX_BOT_REPLY_BYTES: u64 = 1024 * 1024;

/// The two tool definitions, as the parent serves them.
#[must_use]
pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "bot_memory_save",
            "description": "Remember one fact for this bot across chats. Saves a single dated line \
                            to the bot's MEMORY.md; pass `topic` to keep the detailed version in \
                            memory/<topic>.md. Send the fact itself, not a whole file. Credentials \
                            are refused: they belong in the host vault.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fact": { "type": "string", "description": "The one fact to remember, a short sentence." },
                    "topic": { "type": "string", "description": "Optional kebab-case topic name; the detail goes to memory/<topic>.md." },
                    "detail": { "type": "string", "description": "Optional longer explanation for the topic file." }
                },
                "required": ["fact"]
            }
        }),
        json!({
            "name": "bot_memory_forget",
            "description": "Forget the memories that match a phrase. Removes every MEMORY.md line \
                            containing `needle` (at least 3 characters, case-insensitive) and \
                            reports how many went. Other lines are left alone.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "needle": { "type": "string", "description": "Phrase to match against saved memory lines." }
                },
                "required": ["needle"]
            }
        }),
    ]
}

/// The two tools as the child's router takes them. The child builds this from
/// its spawn flag, so listing them costs no round trip.
#[must_use]
pub fn tool_set() -> Vec<Tool> {
    parse_tool_definitions(definitions())
}

/// The `bot_memory_*` tools are listed for a session whose bot keeps its
/// memory in Trellis.
pub fn memory_enabled(bot: &SessionPackage) -> bool {
    bot.memory_mode == MemoryMode::Trellis
}

/// Execute one memory tool call against the parent host.
pub async fn call_tool(config: ChildConfig, name: String, arguments: Value) -> CallToolResult {
    let request = FrameRequest {
        token: config.token.clone(),
        session_id: config.session_id.clone(),
        kind: FrameKind::BotMemory,
        bot_tool: Some(name.clone()),
        bot_input: Some(arguments),
        ..FrameRequest::default()
    };
    match tokio::time::timeout(BOT_ROUND_TRIP, exchange(&config, request)).await {
        Err(_) => CallToolResult::error(vec![ContentBlock::text(
            "the bot memory call timed out waiting for the host",
        )]),
        Ok(Err(error)) => CallToolResult::error(vec![ContentBlock::text(format!(
            "the Troupe host is unreachable: {error}"
        ))]),
        Ok(Ok(reply)) => {
            if reply.ok {
                let text = reply
                    .result
                    .as_ref()
                    .map(|value| match value {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_else(|| "ok".to_string());
                CallToolResult::success(vec![ContentBlock::text(text)])
            } else {
                CallToolResult::error(vec![ContentBlock::text(
                    reply
                        .error
                        .unwrap_or_else(|| "the memory call failed".to_string()),
                )])
            }
        }
    }
}

/// Answer one memory call for `package`. The parent only serves these tools on
/// a `trellis`-memory bot, and this repeats the check: a call is refused even
/// if it arrives on a session that has none.
pub fn memory_reply(
    package: &SessionPackage,
    tool: &str,
    input: Value,
    today: &str,
) -> Result<Value, String> {
    if package.memory_mode != MemoryMode::Trellis {
        return Err("this bot does not keep its memory in Troupe".to_string());
    }
    match tool {
        "bot_memory_save" => {
            let fact = input
                .get("fact")
                .and_then(Value::as_str)
                .ok_or_else(|| "bot_memory_save needs a `fact`".to_string())?;
            let topic = input.get("topic").and_then(Value::as_str);
            let detail = input.get("detail").and_then(Value::as_str);
            let saved = memory::save(&package.bot_dir, fact, topic, detail, today)
                .map_err(|error| error.to_string())?;
            Ok(serde_json::to_value(saved).unwrap_or_else(|_| json!({})))
        }
        "bot_memory_forget" => {
            let needle = input
                .get("needle")
                .and_then(Value::as_str)
                .ok_or_else(|| "bot_memory_forget needs a `needle`".to_string())?;
            let removed =
                memory::forget(&package.bot_dir, needle).map_err(|error| error.to_string())?;
            Ok(json!({ "removed": removed }))
        }
        other => Err(format!("unknown bot memory tool: {other}")),
    }
}

async fn exchange(config: &ChildConfig, request: FrameRequest) -> Result<FrameReply, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", config.port))
        .await
        .map_err(|error| format!("connect to parent failed: {error}"))?;
    let mut buf = serde_json::to_vec(&request).map_err(|error| format!("encode frame: {error}"))?;
    buf.push(b'\n');
    stream
        .write_all(&buf)
        .await
        .map_err(|error| format!("write frame: {error}"))?;
    let mut reader = BufReader::new(stream.take(MAX_BOT_REPLY_BYTES));
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .await
        .map_err(|error| format!("read reply: {error}"))?;
    serde_json::from_str(&line).map_err(|error| format!("decode reply: {error}"))
}
