//! The set of peer-mail targets accepted during one group prompt.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use super::{BotDispatch, MailSubmission, SlotStatus};
use crate::bots::mail::{MailError, SendMailRequest};

#[derive(Debug)]
pub(super) struct GroupDelegation {
    // None means the prompt ended. A separate lock lets the dispatcher finish
    // the prompt without racing an in-flight durable tool submission.
    targets: Mutex<Option<HashSet<String>>>,
}

impl GroupDelegation {
    pub(super) fn new() -> Self {
        Self {
            targets: Mutex::new(Some(HashSet::new())),
        }
    }

    pub(super) fn close(&self) -> HashSet<String> {
        self.targets
            .lock()
            .ok()
            .and_then(|mut targets| targets.take())
            .unwrap_or_default()
    }
}

impl BotDispatch {
    /// Record successful tool delegation against the authenticated active group turn.
    pub fn submit_mail_from_session(
        self: &Arc<Self>,
        from_slug: &str,
        request: SendMailRequest,
        source: Option<(&str, &str)>,
        now: i64,
    ) -> Result<MailSubmission, MailError> {
        let origin_session_id = source
            .map(|(_, session_id)| session_id.trim())
            .filter(|session_id| !session_id.is_empty())
            .map(str::to_string)
            .or_else(|| self.driver.home_chat_session_id(from_slug));
        let group_delegation = if let Some((agent_id, session_id)) = source {
            let state = self
                .state
                .lock()
                .map_err(|_| MailError::Db("dispatch state lock poisoned".to_string()))?;
            state.slots.iter().find_map(|slot| {
                let session = slot.session.as_ref()?;
                (slot.status == SlotStatus::Running
                    && slot.bot_slug == from_slug
                    && session.agent_id.0 == agent_id
                    && session.session_id.0 == session_id)
                    .then_some(())?;
                slot.group_delegation.clone()
            })
        } else {
            None
        };

        if let Some(delegation) = group_delegation {
            // The dispatcher state guard is no longer held. Only this turn's
            // close waits for the queue acceptance and target registration.
            let mut targets = delegation
                .targets
                .lock()
                .map_err(|_| MailError::Db("group delegation lock poisoned".to_string()))?;
            let submission = self.submit_mail_with_origin(
                from_slug,
                request,
                origin_session_id.as_deref(),
                now,
            )?;
            if submission.queued && !submission.replayed {
                if let Some(targets) = targets.as_mut() {
                    targets.insert(submission.mail.to_bot_slug.clone());
                }
            }
            return Ok(submission);
        }
        self.submit_mail_with_origin(from_slug, request, origin_session_id.as_deref(), now)
    }
}
