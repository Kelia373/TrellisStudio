//! Prompt construction for a bot turn in a collaborative group chat.

use super::types::{BotGroup, BotGroupMessage, GroupSenderKind};
use crate::bots::Bots;

const MAX_PROMPT_BODY_CHARS: usize = 4000;

/// Build the minimal incremental prompt for `bot_slug`: group roster, mounted
/// project ids, and only the messages the bot has not seen yet.
#[must_use]
pub fn turn_prompt(
    group: &BotGroup,
    bot_slug: &str,
    feed: &[BotGroupMessage],
    app_data: &std::path::Path,
) -> String {
    let bots = Bots::new(app_data);
    let members = group
        .members
        .iter()
        .map(|member| {
            let name = bots
                .get(&member.bot_slug)
                .map(|view| view.meta.name.trim().to_string())
                .unwrap_or_default();
            if name.is_empty() || name.eq_ignore_ascii_case(&member.bot_slug) {
                format!("@{}", member.bot_slug)
            } else {
                format!("@{} ({})", member.bot_slug, name)
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let projects = if group.project_ids.is_empty() {
        "(none)".to_string()
    } else {
        group.project_ids.join(", ")
    };
    let mut prompt = String::new();
    prompt.push_str(&format!(
        "Group chat: {} (group id {}).\nYou are bot @{} in this group.\n",
        group.name, group.id, bot_slug
    ));
    if !group.description.trim().is_empty() {
        prompt.push_str(&format!("Description: {}\n", group.description.trim()));
    }
    prompt.push_str(&format!("Members: {members}\n"));
    prompt.push_str(&format!("Mounted projects: {projects}\n\n"));
    prompt.push_str("Messages since you last read this group:\n");
    if feed.is_empty() {
        prompt.push_str("(no new messages)\n");
    } else {
        for message in feed {
            let sender = match message.sender_kind {
                GroupSenderKind::Owner => "owner".to_string(),
                GroupSenderKind::Bot => format!(
                    "@{}",
                    message.sender_slug.as_deref().unwrap_or("bot")
                ),
                GroupSenderKind::System => "system".to_string(),
            };
            let body = truncate_chars(message.body.trim(), MAX_PROMPT_BODY_CHARS);
            prompt.push_str(&format!("[{sender}] {body}\n"));
        }
    }
    prompt.push_str(&format!(
        "\nReply with your final message as your group answer. Mention another member with \
         @slug when you want them to respond; only mentioned members are woken. Do not \
         impersonate other members. If something truly needs the owner, say so clearly and use \
         your item tools to open a needs_you item tied to this group (pass groupId `{}` to \
         bot_item_add).",
        group.id
    ));
    prompt
}

/// Prompt for a manually retried group delivery. It contains only the original
/// failed message — never later messages or the member's incremental cursor.
#[must_use]
pub fn retry_prompt(
    group: &BotGroup,
    bot_slug: &str,
    original: &BotGroupMessage,
    app_data: &std::path::Path,
) -> String {
    let mut prompt = String::from(
        "Retrying a failed delivery of the original group message below. Respond only to this \
         original message; later group activity is intentionally not replayed.\n",
    );
    prompt.push_str(&turn_prompt(
        group,
        bot_slug,
        std::slice::from_ref(original),
        app_data,
    ));
    prompt
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(max).collect();
        out.push('…');
        out
    }
}
