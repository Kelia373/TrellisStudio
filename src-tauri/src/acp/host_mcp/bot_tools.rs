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

/// The bot item tool definitions. Every array declares typed items so strict
/// providers accept the schema.
#[must_use]
pub fn item_definitions() -> Vec<Value> {
    let ask_schema = json!({
        "type": "object",
        "properties": {
            "question": { "type": "string" },
            "options": { "type": "array", "items": { "type": "string" } },
            "recommended": { "type": "integer" }
        },
        "required": ["question"]
    });
    let link_schema = json!({
        "type": "object",
        "properties": {
            "label": { "type": "string" },
            "url": { "type": "string" }
        },
        "required": ["url"]
    });
    let status_enum = json!(["planned", "in_progress", "waiting", "needs_you", "done", "cancelled"]);
    vec![
        json!({
            "name": "bot_item_add",
            "description": "Create an item (task) in this bot's Home list. Use status needs_you with an ask when waiting on the owner.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "doneMeans": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string", "enum": status_enum },
                    "waitingNote": { "type": "string" },
                    "pendingAsk": ask_schema,
                    "links": { "type": "array", "items": link_schema },
                    "groupId": { "type": "string", "description": "Optional collaborative group id; group Home aggregates items carrying this id." },
                    "worktreePath": { "type": "string", "description": "Optional managed worktree path bound to this item." },
                    "worktreeBranch": { "type": "string", "description": "Optional worktree branch paired with worktreePath." }
                },
                "required": ["title"]
            }
        }),
        json!({
            "name": "bot_item_list",
            "description": "List this bot's items, open first then closed, newest activity first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "status": { "type": "string", "enum": status_enum }
                }
            }
        }),
        json!({
            "name": "bot_item_show",
            "description": "Show one item with its full event stream (comments, status changes, asks and answers).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" }
                },
                "required": ["id"]
            }
        }),
        json!({
            "name": "bot_item_comment",
            "description": "Append a comment to one of this bot's items.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "body": { "type": "string" }
                },
                "required": ["id", "body"]
            }
        }),
        json!({
            "name": "bot_item_set",
            "description": "Change an item's status. Moving to needs_you requires pendingAsk; other statuses clear the pending ask.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "status": { "type": "string", "enum": status_enum },
                    "waitingNote": { "type": "string" },
                    "pendingAsk": ask_schema,
                    "groupId": { "type": "string", "description": "Optional collaborative group id to attach the item to." },
                    "worktreePath": { "type": "string" },
                    "worktreeBranch": { "type": "string" }
                },
                "required": ["id", "status"]
            }
        }),
        json!({
            "name": "bot_item_done",
            "description": "Close an item as done. This also appends a dated closing line to the bot's monthly memory journal.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" }
                },
                "required": ["id"]
            }
        }),
        json!({
            "name": "bot_item_cancel",
            "description": "Cancel an open item without archiving it as done.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "note": { "type": "string" }
                },
                "required": ["id"]
            }
        }),
    ]
}

/// The three peer collaboration tools. Their fixed order is part of the
/// prompt-cache contract: `bot_list`, `bot_send`, then `bot_reply`.
#[must_use]
pub fn peer_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "bot_list",
            "description": "List the host's bots as compact summaries (slug, name, enabled, purpose). Never returns full files or instructions.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        }),
        json!({
            "name": "bot_send",
            "description": "Send asynchronous peer mail to another bot and return a mail_id immediately. Use for handoff, question or status; keep body under 2000 characters and pass paths, acceptance criteria or worktree pointers instead of logs or source dumps.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to_bot_slug": { "type": "string", "description": "Recipient bot slug from bot_list." },
                    "msg_type": { "type": "string", "enum": ["handoff", "question", "status"] },
                    "subject": { "type": "string" },
                    "body": { "type": "string", "maxLength": 2000 },
                    "item_id": { "type": "string" },
                    "thread_id": { "type": "string" },
                    "worktree_path": { "type": "string" },
                    "diff_only": { "type": "boolean" }
                },
                "required": ["to_bot_slug", "msg_type", "subject", "body"]
            }
        }),
        json!({
            "name": "bot_reply",
            "description": "Reply to a received peer mail by mail_id. The reply is stored durably and wakes the sender asynchronously.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "mail_id": { "type": "string" },
                    "body": { "type": "string", "maxLength": 2000 }
                },
                "required": ["mail_id", "body"]
            }
        }),
    ]
}

/// The tools exposed for a session with these bot flags.
#[must_use]
pub fn tool_set(bot_memory: bool, bot_items: bool) -> Vec<Tool> {
    let mut defs = Vec::new();
    if bot_memory {
        defs.extend(definitions());
    }
    if bot_items {
        defs.extend(item_definitions());
        defs.extend(peer_definitions());
    }
    parse_tool_definitions(defs)
}

/// Memory-only tool set, kept for callers that predate bot item tools.
#[must_use]
pub fn memory_tool_set() -> Vec<Tool> {
    parse_tool_definitions(definitions())
}

/// The `bot_memory_*` tools are listed for a session whose bot keeps its
/// memory in Trellis.
pub fn memory_enabled(bot: &SessionPackage) -> bool {
    bot.memory_mode == MemoryMode::Trellis
}

/// Execute one memory tool call against the parent host.
pub async fn call_tool(config: ChildConfig, name: String, arguments: Value) -> CallToolResult {
    let kind = if name.starts_with("bot_item_") {
        FrameKind::BotItem
    } else if matches!(name.as_str(), "bot_list" | "bot_send" | "bot_reply") {
        FrameKind::BotMail
    } else {
        FrameKind::BotMemory
    };
    let request = FrameRequest {
        token: config.token.clone(),
        session_id: config.session_id.clone(),
        kind,
        bot_tool: Some(name.clone()),
        bot_input: Some(arguments),
        ..FrameRequest::default()
    };
    match tokio::time::timeout(BOT_ROUND_TRIP, exchange(&config, request)).await {
        Err(_) => CallToolResult::error(vec![ContentBlock::text(
            "the bot memory call timed out waiting for the host",
        )]),
        Ok(Err(error)) => CallToolResult::error(vec![ContentBlock::text(format!(
            "the Trellis host is unreachable: {error}"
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

/// Answer one bot item tool call for `slug` against the host store.
pub fn item_reply(
    items: &crate::bots::items::BotItems,
    slug: &str,
    tool: &str,
    input: Value,
    now_ms: i64,
) -> Result<Value, String> {
    use crate::bots::items::{CreateItemRequest, ItemAuthorKind, ItemStatus, SetStatusRequest};
    let get = |key: &str| input.get(key).and_then(Value::as_str);
    let require = |key: &str| {
        get(key)
            .filter(|value| !value.trim().is_empty())
            .map(str::to_string)
            .ok_or_else(|| format!("{tool} needs a `{key}`"))
    };
    let to_json = |detail: crate::bots::items::BotItemDetail| {
        serde_json::to_value(detail).unwrap_or_else(|_| json!({}))
    };
    match tool {
        "bot_item_add" => {
            let request: CreateItemRequest = serde_json::from_value(input)
                .map_err(|error| format!("bot_item_add input: {error}"))?;
            let item = items
                .create(slug, request, ItemAuthorKind::Bot, now_ms)
                .map_err(|error| error.to_string())?;
            Ok(serde_json::to_value(item).unwrap_or_else(|_| json!({})))
        }
        "bot_item_list" => {
            let status = match get("status").map(str::trim).filter(|raw| !raw.is_empty()) {
                Some(raw) => Some(ItemStatus::parse(raw).map_err(|error| error.to_string())?),
                None => None,
            };
            let list = items
                .list(slug, status)
                .map_err(|error| error.to_string())?;
            // Compact summaries only: full event streams stay in bot_item_show.
            let summaries: Vec<Value> = list
                .into_iter()
                .map(|item| {
                    json!({
                        "id": item.id,
                        "title": item.title,
                        "status": item.status,
                        "waitingNote": item.waiting_note,
                        "updatedAt": item.updated_at,
                    })
                })
                .collect();
            Ok(Value::Array(summaries))
        }
        "bot_item_show" => {
            let id = require("id")?;
            let detail = items
                .get(slug, &id)
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("no item {id}"))?;
            Ok(to_json(detail))
        }
        "bot_item_comment" => {
            let id = require("id")?;
            let body = require("body")?;
            let detail = items
                .comment(slug, &id, &body, ItemAuthorKind::Bot, now_ms)
                .map_err(|error| error.to_string())?;
            Ok(to_json(detail))
        }
        "bot_item_set" => {
            let id = require("id")?;
            let status_raw = require("status")?;
            let status = ItemStatus::parse(&status_raw).map_err(|error| error.to_string())?;
            let pending_ask = match input.get("pendingAsk").filter(|value| !value.is_null()) {
                Some(value) => Some(
                    serde_json::from_value(value.clone())
                        .map_err(|error| format!("bot_item_set pendingAsk: {error}"))?,
                ),
                None => None,
            };
            let detail = items
                .set_status(
                    slug,
                    &id,
                    SetStatusRequest {
                        status,
                        waiting_note: get("waitingNote").map(str::to_string),
                        pending_ask,
                        group_id: get("groupId").map(str::to_string),
                        worktree_path: get("worktreePath").map(str::to_string),
                        worktree_branch: get("worktreeBranch").map(str::to_string),
                    },
                    ItemAuthorKind::Bot,
                    now_ms,
                )
                .map_err(|error| error.to_string())?;
            Ok(to_json(detail))
        }
        "bot_item_done" => {
            let id = require("id")?;
            let detail = items
                .done(slug, &id, ItemAuthorKind::Bot, now_ms)
                .map_err(|error| error.to_string())?;
            Ok(to_json(detail))
        }
        "bot_item_cancel" => {
            let id = require("id")?;
            let detail = items
                .cancel(
                    slug,
                    &id,
                    ItemAuthorKind::Bot,
                    now_ms,
                    get("note"),
                )
                .map_err(|error| error.to_string())?;
            Ok(to_json(detail))
        }
        other => Err(format!("unknown bot item tool: {other}")),
    }
}

/// Answer `bot_list`: compact bot summaries only, never full files.
pub fn list_reply(app_data: &std::path::Path) -> Result<Value, String> {
    let bots = crate::bots::Bots::new(app_data);
    let views = bots.list().map_err(|error| error.to_string())?;
    let rows: Vec<Value> = views
        .into_iter()
        .map(|view| {
            let slug = view.meta.slug.clone();
            let purpose = bots
                .folder_of(&slug)
                .ok()
                .and_then(|dir| std::fs::read_to_string(dir.join("SOUL.md")).ok())
                .and_then(|text| {
                    text.lines()
                        .map(str::trim)
                        .find(|line| !line.is_empty() && !line.starts_with("<!--"))
                        .map(|line| {
                            let line = line.trim_start_matches('#').trim();
                            if line.chars().count() > 200 {
                                line.chars().take(200).collect::<String>()
                            } else {
                                line.to_string()
                            }
                        })
                })
                .unwrap_or_default();
            json!({
                "slug": slug,
                "name": view.meta.name,
                "enabled": view.meta.enabled,
                "purpose": purpose,
            })
        })
        .collect();
    Ok(Value::Array(rows))
}

/// Answer `bot_send`: durable async enqueue, returning `mail_id` immediately.
pub fn peer_send(
    dispatch: &std::sync::Arc<crate::bots::dispatch::BotDispatch>,
    from_slug: &str,
    input: Value,
    now_ms: i64,
) -> Result<Value, String> {
    let request: crate::bots::mail::SendMailRequest =
        serde_json::from_value(input).map_err(|error| format!("bot_send input: {error}"))?;
    if !request.msg_type.is_bot_initiated() {
        return Err("bot_send accepts handoff, question or status".to_string());
    }
    let submission = dispatch
        .submit_mail(from_slug, request, now_ms)
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "mail_id": submission.mail.id,
        "thread_id": submission.mail.thread_id,
        "status": submission.mail.status,
        "queued": submission.queued,
        "escalated_item_id": submission.escalated_item_id,
    }))
}

/// Answer `bot_reply`: durable reply linked to the received mail.
pub fn peer_reply(
    dispatch: &std::sync::Arc<crate::bots::dispatch::BotDispatch>,
    from_slug: &str,
    input: Value,
    now_ms: i64,
) -> Result<Value, String> {
    let mail_id = input
        .get("mail_id")
        .and_then(Value::as_str)
        .or_else(|| input.get("mailId").and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "bot_reply needs a `mail_id`".to_string())?;
    let body = input
        .get("body")
        .and_then(Value::as_str)
        .ok_or_else(|| "bot_reply needs a `body`".to_string())?;
    let submission = dispatch
        .submit_reply(from_slug, mail_id, body, now_ms)
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "mail_id": submission.mail.id,
        "thread_id": submission.mail.thread_id,
        "reply_to_id": submission.mail.reply_to_id,
        "status": submission.mail.status,
        "queued": submission.queued,
        "escalated_item_id": submission.escalated_item_id,
    }))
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
        return Err("this bot does not keep its memory in Trellis".to_string());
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

