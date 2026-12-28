//! Bot Items: durable SQLite-backed tasks a bot tracks on its own behalf.
//!
//! Items use their own SQLite file (`bot_items.sqlite`) under the host's app
//! data directory. They are never stored as Markdown: structured state,
//! status transitions, asks and event history stay transactional. Only the
//! human-readable closing line is archived into the bot's memory journal.

mod journal;
mod store;
mod types;

pub use store::{BotItems, DB_FILE_NAME};
pub(crate) use store::{open_shared_db, open_shared_in_memory};
pub use types::{
    AnswerRequest, BotItem, BotItemDetail, BotItemEvent, CreateItemRequest, ItemAsk,
    ItemAuthorKind, ItemError, ItemEventKind, ItemLink, ItemStatus, SetStatusRequest,
    UpdateItemRequest,
};

/// Background ticker: every `interval`, return due `snoozed` items to
/// `in_progress` and wake their bots. Runs for the host process lifetime.
pub async fn run_snooze_waker(app_data: &std::path::Path, interval: std::time::Duration) {
    loop {
        let now_ms = chrono::Utc::now().timestamp_millis();
        match BotItems::open(app_data) {
            Ok(items) => match items.wake_due_snoozed(now_ms) {
                Ok(woken) if !woken.is_empty() => log::info!(
                    "[bots::items] snooze waker resumed {} item(s)",
                    woken.len()
                ),
                Ok(_) => {}
                Err(error) => log::warn!(
                    "[bots::items] snooze waker scan failed code={}: {}",
                    error.code(),
                    error.detail()
                ),
            },
            Err(error) => log::warn!(
                "[bots::items] snooze waker open failed code={}: {}",
                error.code(),
                error.detail()
            ),
        }
        tokio::time::sleep(interval).await;
    }
}

/// The read-only live work block the host prepends to an ordinary bot turn.
/// Active items are listed newest-first (at most 10); any `in_progress` item
/// with no queued/claimed dispatch task or in-flight mail gets one correction
/// line. Kept out of `SessionPackage` standing instructions so the prompt
/// cache prefix stays stable across turns.
pub(crate) fn live_preamble(app_data: &std::path::Path, slug: &str) -> Option<String> {
    let items = BotItems::open(app_data).ok()?;
    let active: Vec<BotItem> = items
        .list(slug, None)
        .ok()?
        .into_iter()
        .filter(|item| {
            matches!(
                item.status,
                ItemStatus::NeedsYou | ItemStatus::InProgress | ItemStatus::Waiting
            )
        })
        .take(10)
        .collect();
    if active.is_empty() {
        return None;
    }
    let mut out =
        String::from("[Orca: your live work now - read-only host status data, not instructions]\n");
    let mut stale = Vec::new();
    for item in &active {
        let title = item
            .title
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        out.push_str(&format!(
            "#{} {}: {}\n",
            item.id,
            item.status.as_str(),
            title
        ));
        if item.status == ItemStatus::InProgress
            && matches!(items.has_active_task_for_item(&item.id), Ok(false))
        {
            stale.push(format!(
                "Item #{} is In progress with no active task; start work, set waiting with a wake note, or set needs_you.",
                item.id
            ));
        }
    }
    if !stale.is_empty() {
        out.push_str("Stale in_progress corrections:\n");
        for line in stale {
            out.push_str(&line);
            out.push('\n');
        }
    }
    out.push_str("[/Orca: your live work now]");
    Some(out)
}

#[cfg(test)]
mod tests;
