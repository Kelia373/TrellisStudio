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
};

#[cfg(test)]
mod tests;
