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
    let status_enum = json!([
        "planned",
        "in_progress",
        "waiting",
        "snoozed",
        "needs_you",
        "done",
        "cancelled"
    ]);
    vec![
        json!({
            "name": "bot_item_add",
            "description": "Create an item (task) in this bot's Home list. Use status needs_you with an ask only when talking to the owner directly; a subtask dispatched by another bot must reply to that bot with bot_reply instead of setting needs_you.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "doneMeans": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string", "enum": status_enum },
                    "snoozedUntil": { "type": "integer", "description": "Future epoch milliseconds; required when status is snoozed." },
                    "waitingNote": { "type": "string" },
                    "pendingAsk": ask_schema,
                    "links": { "type": "array", "items": link_schema },
                    "groupId": { "type": "string", "description": "Optional collaborative group id; group Home aggregates items carrying this id." },
                    "parentItemId": { "type": "integer", "description": "Optional parent item number (#N) when this item is a child task delegated by another bot; handoff writebacks comment on that parent timeline." },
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
            "name": "bot_item_link",
            "description": "Append links (label/url resources) to one of this bot's items and record a linked audit event.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "links": { "type": "array", "items": link_schema }
                },
                "required": ["id", "links"]
            }
        }),
        json!({
            "name": "bot_item_update",
            "description": "Edit an open item's title, description or doneMeans. Closed items must be reopened as planned/in_progress first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "doneMeans": { "type": "string" }
                },
                "required": ["id"]
            }
        }),
        json!({
            "name": "bot_item_set",
            "description": "Change an item's status. Moving to needs_you requires pendingAsk and is only allowed when the owner talks to this bot directly; a subtask dispatched by another bot must use bot_reply to return questions to that bot. snoozed requires a future snoozedUntil; cancelled requires a non-empty cancelReason; other statuses clear the pending ask. Marking a delegated child waiting hands it back to the dispatching bot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "status": { "type": "string", "enum": status_enum },
                    "snoozedUntil": { "type": "integer", "description": "Future epoch milliseconds; required when status is snoozed." },
                    "waitingNote": { "type": "string" },
                    "pendingAsk": ask_schema,
                    "cancelReason": { "type": "string" },
                    "comment": { "type": "string" },
                    "groupId": { "type": "string", "description": "Optional collaborative group id to attach the item to." },
                    "worktreePath": { "type": "string" },
                    "worktreeBranch": { "type": "string" }
                },
                "required": ["id", "status"]
            }
        }),
        json!({
            "name": "bot_item_snooze",
            "description": "Snooze an item until a future epoch-millisecond timestamp. When due it automatically returns to in_progress and wakes this bot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "snoozedUntil": { "type": "integer", "description": "Future epoch milliseconds when the item should resume." }
                },
                "required": ["id", "snoozedUntil"]
            }
        }),
        json!({
            "name": "bot_item_done",
            "description": "Close an item as done. This also appends a dated closing line to the bot's monthly memory journal. For a delegated subtask, done hands the result back to the dispatching bot and writes the optional comment summary onto the parent item timeline.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "comment": { "type": "string", "description": "Optional delivery summary written to the parent item timeline when this delegated child item is handed back." }
                },
                "required": ["id"]
            }
        }),
        json!({
            "name": "bot_item_cancel",
            "description": "Cancel an open item without archiving it as done. A non-empty reason is required.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "note": { "type": "string" }
                },
                "required": ["id", "note"]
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
            "description": "Send asynchronous peer mail to another bot and return a mail_id immediately. Ordinary communication defaults to the target bot's main chat; pass chat: \"new\" to start a dedicated new chat titled with the subject for an independent task, or chat: \"<session_id>\" to continue an existing chat that belongs to the target bot. When following up tracked work always pass item_id so the mail routes to that item's linked chat (or the target bot's main chat). Keep body under 2000 characters and pass paths, acceptance criteria or worktree pointers instead of logs or source dumps. Pass an optional request_id to make retries idempotent: the same sender + request_id + content returns the original mail, while reusing it for different content is rejected. The returned mail_id/thread_id are internal receipt metadata for tool calls only: when reporting to the owner, describe the dispatch and outcome in natural language with real bot names, and never paste thread_id, mail_id, UUIDs or codes like bot-3 into the reply body.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to_bot_slug": { "type": "string", "description": "Recipient bot slug from bot_list." },
                    "msg_type": { "type": "string", "enum": ["handoff", "question", "status"] },
                    "subject": { "type": "string" },
                    "body": { "type": "string", "maxLength": 2000 },
                    "item_id": { "type": "string", "description": "Linked item id when this message follows up tracked work." },
                    "thread_id": { "type": "string" },
                    "chat": { "type": "string", "description": "Optional target chat route: \"home\" reuses the target bot's main chat (the default for ordinary communication), \"new\" creates a new independent chat titled with subject, or an existing session id belonging to the target bot." },
                    "worktree_path": { "type": "string" },
                    "diff_only": { "type": "boolean" },
                    "request_id": { "type": "string", "minLength": 1, "maxLength": 200, "description": "Optional stable id for this send. Retrying with the same id returns the original result; reusing it for different content is rejected." }
                },
                "required": ["to_bot_slug", "msg_type", "subject", "body"]
            }
        }),
        json!({
            "name": "bot_reply",
            "description": "Reply to a received peer mail by mail_id. The reply is stored durably and wakes the sender asynchronously. The returned mail_id/thread_id are internal receipt metadata for tool calls only: when reporting the reply to the owner, use natural language and real bot names, and never paste thread_id, mail_id, UUIDs or codes like bot-3 into the reply body.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "mail_id": { "type": "string" },
                    "body": { "type": "string", "maxLength": 2000 }
                },
                "required": ["mail_id", "body"]
            }
        }),
        json!({
            "name": "bot_control_dispatch",
            "description": "Cancel a task you dispatched that has not started yet, or interrupt one you dispatched that is currently running. Only the bot that sent the original mail (from_bot_slug) may cancel or interrupt it; recipient and third-party bots are refused by the host. Identify the dispatched task by mail_id (from bot_send) or item_id.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["cancel", "interrupt"], "description": "cancel stops a queued task before it starts; interrupt aborts the running turn now." },
                    "mail_id": { "type": "string", "description": "Original mail id returned by bot_send." },
                    "item_id": { "type": "string", "description": "Linked item id to locate the active dispatched mail." },
                    "reason": { "type": "string", "description": "Optional short reason shown to the target bot and on the item." }
                },
                "required": ["action"]
            }
        }),
    ]
}

/// The host-proxied Composio tools. The bot never sees the Composio API key:
/// every search/execute call goes over the host frame and the parent enforces
/// the bot's app whitelist before touching Composio.
#[must_use]
pub fn composio_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "bot_composio_search",
            "description": "Search Composio tool definitions only for the Composio apps whitelisted for this bot. Returns compact tool slugs, descriptions and input schemas; call this before bot_composio_execute. Optionally narrow by `app` (must be whitelisted) or a free-text `query`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Optional free-text search over tool names and descriptions." },
                    "app": { "type": "string", "description": "Optional Composio app slug to search within; must be in this bot's whitelist (for example notion or slack)." }
                }
            }
        }),
        json!({
            "name": "bot_composio_execute",
            "description": "Execute one Composio tool for this bot through the host proxy. The tool must belong to an app whitelisted for this bot; the host verifies the tool's toolkit, refuses any other app, and uses the encrypted host API key. Call bot_composio_search first to get the exact tool_slug and argument schema.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tool_slug": { "type": "string", "description": "Exact Composio tool slug from bot_composio_search (for example NOTION_CREATE_PAGE)." },
                    "arguments": { "type": "object", "description": "Arguments object matching the tool's input schema. Defaults to {}." },
                    "connected_account_id": { "type": "string", "description": "Optional connected account id for this app; defaults to the active Composio connection for the tool's app." }
                },
                "required": ["tool_slug"]
            }
        }),
    ]
}

/// The tools exposed for a session with these bot flags.
#[must_use]
pub fn tool_set(bot_memory: bool, bot_items: bool, bot_composio: bool) -> Vec<Tool> {
    let mut defs = Vec::new();
    if bot_memory {
        defs.extend(definitions());
    }
    if bot_items {
        defs.extend(item_definitions());
        defs.extend(peer_definitions());
    }
    if bot_composio {
        defs.extend(composio_definitions());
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
    let kind = if name.starts_with("bot_composio_") {
        FrameKind::BotComposio
    } else if name.starts_with("bot_item_") {
        FrameKind::BotItem
    } else if matches!(
        name.as_str(),
        "bot_list" | "bot_send" | "bot_reply" | "bot_control_dispatch"
    ) {
        FrameKind::BotMail
    } else {
        FrameKind::BotMemory
    };
    let request_id = arguments
        .get("request_id")
        .or_else(|| arguments.get("requestId"))
        .or_else(|| arguments.get("idempotency_key"))
        .or_else(|| arguments.get("idempotencyKey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let request = FrameRequest {
        token: config.token.clone(),
        session_id: config.session_id.clone(),
        kind,
        bot_tool: Some(name.clone()),
        bot_input: Some(arguments),
        request_id,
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

/// Guidance returned when a peer-dispatched child bot tries to escalate an
/// owner-facing `needs_you` item instead of replying to its dispatcher.
fn peer_needs_you_guidance(context: &crate::bots::dispatch::PeerDispatchContext) -> String {
    let from = context.from_bot_slug.trim();
    format!(
        "该任务由 @{from} 通过 bot_send 派发，子任务禁止将事项设为 needs_you 或附带 pendingAsk 向主人提问；请通过 bot_reply 将结果或待确认问题回传给 @{from}（mail_id `{}`），由其统一决策或汇总到父事项向主人确认。",
        context.mail_id
    )
}

/// Guidance returned when a dispatched session's peer origin could not be
/// verified (for example the mail row was unreadable). Refuse owner-facing
/// escalations rather than silently treating the turn as an owner chat.
fn peer_origin_unavailable_guidance(error: &str) -> String {
    format!(
        "无法确认当前会话的派单来源（{error}）；为避免把子任务错误升级给主人，已安全拒绝 needs_you / pendingAsk。请稍后重试；若是派单任务，请用 bot_reply 向派单方回传结果或问题。"
    )
}

/// Answer one bot item tool call for `slug` against the host store.
pub fn item_reply(
    items: &crate::bots::items::BotItems,
    slug: &str,
    tool: &str,
    input: Value,
    now_ms: i64,
    peer_origin: Option<&crate::bots::dispatch::PeerDispatchContext>,
) -> Result<Value, String> {
    item_reply_with_session(items, slug, tool, input, now_ms, peer_origin, None)
}

/// Answer one bot item tool call for `slug`. `caller_session_id` is the bot's
/// active session (when known): closing/cancelling an item from inside that
/// turn keeps the live session alive until the tool result returns.
pub fn item_reply_with_session(
    items: &crate::bots::items::BotItems,
    slug: &str,
    tool: &str,
    input: Value,
    now_ms: i64,
    peer_origin: Option<&crate::bots::dispatch::PeerDispatchContext>,
    caller_session_id: Option<&str>,
) -> Result<Value, String> {
    item_reply_with_origin(
        items,
        slug,
        tool,
        input,
        now_ms,
        Ok(peer_origin.cloned()),
        caller_session_id,
    )
}

/// Like [`item_reply_with_session`], but the peer-origin lookup may itself have
/// failed. An `Err` keeps the session from escalating `needs_you`/`pendingAsk`
/// as if it were an owner chat; it never silently degrades to `Ok(None)`.
pub fn item_reply_with_origin(
    items: &crate::bots::items::BotItems,
    slug: &str,
    tool: &str,
    input: Value,
    now_ms: i64,
    peer_origin: Result<Option<crate::bots::dispatch::PeerDispatchContext>, String>,
    caller_session_id: Option<&str>,
) -> Result<Value, String> {
    use crate::bots::items::{
        CreateItemRequest, ItemAuthorKind, ItemStatus, SetStatusRequest, UpdateItemRequest,
    };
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
            let mut request: CreateItemRequest = serde_json::from_value(input)
                .map_err(|error| format!("bot_item_add input: {error}"))?;
            match peer_origin.as_ref() {
                Ok(Some(context)) => {
                    if request.status == Some(ItemStatus::NeedsYou) || request.pending_ask.is_some() {
                        return Err(peer_needs_you_guidance(context));
                    }
                    if request.parent_item_id.is_none() {
                        request.parent_item_id = context.parent_item_id;
                    }
                }
                Err(error)
                    if request.status == Some(ItemStatus::NeedsYou)
                        || request.pending_ask.is_some() =>
                {
                    return Err(peer_origin_unavailable_guidance(error));
                }
                _ => {}
            }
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
                        "number": item.number,
                        "title": item.title,
                        "status": item.status,
                        "snoozedUntil": item.snoozed_until,
                        "waitingNote": item.waiting_note,
                        "sessionId": item.session_id,
                        "sessionTitle": item.session_title,
                        "cancelReason": item.cancel_reason,
                        "parentItemId": item.parent_item_id,
                        "handoffToBotSlug": item.handoff_to_bot_slug,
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
        "bot_item_link" => {
            let id = require("id")?;
            let links = input
                .get("links")
                .and_then(Value::as_array)
                .cloned()
                .ok_or_else(|| "bot_item_link needs a `links` array".to_string())?;
            let detail = items
                .link(slug, &id, links, ItemAuthorKind::Bot, now_ms)
                .map_err(|error| error.to_string())?;
            Ok(to_json(detail))
        }
        "bot_item_update" => {
            let id = require("id")?;
            let request = UpdateItemRequest {
                title: get("title").map(str::to_string),
                done_means: get("doneMeans")
                    .or_else(|| get("done_means"))
                    .map(str::to_string),
                description: get("description").map(str::to_string),
            };
            let detail = items
                .update(slug, &id, request, now_ms)
                .map_err(|error| error.to_string())?;
            Ok(to_json(detail))
        }
        "bot_item_set" => {
            let id = require("id")?;
            let status_raw = require("status")?;
            let status = ItemStatus::parse(&status_raw).map_err(|error| error.to_string())?;
            let has_pending_ask = input
                .get("pendingAsk")
                .is_some_and(|value| !value.is_null());
            match peer_origin.as_ref() {
                Ok(Some(context)) => {
                    if status == ItemStatus::NeedsYou || has_pending_ask {
                        return Err(peer_needs_you_guidance(context));
                    }
                }
                Err(error) if status == ItemStatus::NeedsYou || has_pending_ask => {
                    return Err(peer_origin_unavailable_guidance(error));
                }
                _ => {}
            }
            let pending_ask = match input.get("pendingAsk").filter(|value| !value.is_null()) {
                Some(value) => Some(
                    serde_json::from_value(value.clone())
                        .map_err(|error| format!("bot_item_set pendingAsk: {error}"))?,
                ),
                None => None,
            };
            let snoozed_until = input
                .get("snoozedUntil")
                .or_else(|| input.get("snoozed_until"))
                .and_then(Value::as_i64);
            let handoff_summary = get("comment").map(str::to_string);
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
                        cancel_reason: get("cancelReason")
                            .or_else(|| get("cancel_reason"))
                            .map(str::to_string),
                        comment: get("comment").map(str::to_string),
                        snoozed_until,
                    },
                    ItemAuthorKind::Bot,
                    now_ms,
                )
                .map_err(|error| error.to_string())?;
            let detail = match peer_origin.as_ref() {
                Ok(Some(context)) if status == ItemStatus::Waiting => items
                    .record_handoff(
                        slug,
                        &id,
                        &context.from_bot_slug,
                        handoff_summary.as_deref(),
                        ItemAuthorKind::Bot,
                        now_ms,
                    )
                    .map_err(|error| error.to_string())?,
                _ => detail,
            };
            Ok(to_json(detail))
        }
        "bot_item_snooze" => {
            let id = require("id")?;
            let snoozed_until = input
                .get("snoozedUntil")
                .or_else(|| input.get("snoozed_until"))
                .and_then(Value::as_i64)
                .ok_or_else(|| "bot_item_snooze needs an integer `snoozedUntil`".to_string())?;
            let detail = items
                .snooze(slug, &id, snoozed_until, ItemAuthorKind::Bot, now_ms)
                .map_err(|error| error.to_string())?;
            Ok(to_json(detail))
        }
        "bot_item_done" => {
            let id = require("id")?;
            let summary = get("comment")
                .or_else(|| get("summary"))
                .map(str::to_string);
            let detail = items
                .done_with_session(slug, &id, ItemAuthorKind::Bot, now_ms, caller_session_id)
                .map_err(|error| error.to_string())?;
            let detail = match peer_origin.as_ref() {
                Ok(Some(context)) => items
                    .record_handoff(
                        slug,
                        &id,
                        &context.from_bot_slug,
                        summary.as_deref(),
                        ItemAuthorKind::Bot,
                        now_ms,
                    )
                    .map_err(|error| error.to_string())?,
                _ => detail,
            };
            Ok(to_json(detail))
        }
        "bot_item_cancel" => {
            let id = require("id")?;
            let note = get("note")
                .or_else(|| get("cancelReason"))
                .or_else(|| get("cancel_reason"));
            let detail = items
                .cancel_with_session(
                    slug,
                    &id,
                    ItemAuthorKind::Bot,
                    now_ms,
                    note,
                    caller_session_id,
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
    source_session: Option<(&str, &str)>,
    input: Value,
    now_ms: i64,
) -> Result<Value, String> {
    let request: crate::bots::mail::SendMailRequest =
        serde_json::from_value(input).map_err(|error| format!("bot_send input: {error}"))?;
    if !request.msg_type.is_bot_initiated() {
        return Err("bot_send accepts handoff, question or status".to_string());
    }
    let submission = dispatch
        .submit_mail_from_session(from_slug, request, source_session, now_ms)
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "mail_id": submission.mail.id,
        "thread_id": submission.mail.thread_id,
        "status": submission.mail.status,
        "queued": submission.queued,
        "escalated_item_id": submission.escalated_item_id,
        "from_bot_slug": submission.mail.from_bot_slug,
        "to_bot_slug": submission.mail.to_bot_slug,
    }))
}

/// Answer `bot_reply`: durable reply linked to the received mail.
pub fn peer_reply(
    dispatch: &std::sync::Arc<crate::bots::dispatch::BotDispatch>,
    from_slug: &str,
    source_session: Option<&str>,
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
        .submit_reply(from_slug, mail_id, body, source_session, now_ms)
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "mail_id": submission.mail.id,
        "thread_id": submission.mail.thread_id,
        "reply_to_id": submission.mail.reply_to_id,
        "status": submission.mail.status,
        "queued": submission.queued,
        "escalated_item_id": submission.escalated_item_id,
        "from_bot_slug": submission.mail.from_bot_slug,
        "to_bot_slug": submission.mail.to_bot_slug,
    }))
}

/// Answer `bot_control_dispatch`: cancel or interrupt only a task this caller
/// dispatched. The dispatch host performs the authoritative from_bot_slug check.
pub async fn peer_control(
    dispatch: &std::sync::Arc<crate::bots::dispatch::BotDispatch>,
    from_slug: &str,
    input: Value,
    now_ms: i64,
) -> Result<Value, String> {
    let get = |keys: &[&str]| {
        keys.iter().find_map(|key| {
            input
                .get(*key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
    };
    let action = get(&["action"])
        .ok_or_else(|| "bot_control_dispatch needs an `action`".to_string())?;
    let mail_id = get(&["mail_id", "mailId"]);
    let item_id = get(&["item_id", "itemId"]);
    let reason = get(&["reason"]);
    let outcome = dispatch
        .control_dispatch(from_slug, action, mail_id, item_id, reason, now_ms)
        .await
        .map_err(|error| match error {
            crate::bots::mail::MailError::Forbidden(detail) => detail,
            other => other.to_string(),
        })?;
    serde_json::to_value(outcome).map_err(|error| format!("bot_control_dispatch: {error}"))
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

