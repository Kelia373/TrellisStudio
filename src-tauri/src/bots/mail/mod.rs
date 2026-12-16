//! Peer-to-peer bot mail: durable messages between bots in one shared
//! `bot_items.sqlite` database.

mod store;
mod types;

pub use store::{MailStore, NewSystemMail};
pub use types::{
    BotMail, BotMailThread, DEFAULT_MAX_HOPS, MailError, MailFilter, MailMessageType, MailStatus,
    SendMailRequest, MAX_MAIL_BODY_CHARS,
};

#[cfg(test)]
mod tests;
