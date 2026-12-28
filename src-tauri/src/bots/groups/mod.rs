//! Collaborative bot groups: store, wire types and prompt construction.

mod mentions;
#[cfg(test)]
mod mentions_tests;
pub mod prompt;
pub mod store;
#[cfg(test)]
mod tests;
pub mod types;

pub use store::Groups;
pub use types::{
    BotGroup, BotGroupFailedDelivery, BotGroupHome, BotGroupMember, BotGroupMessage,
    CreateGroupRequest, GroupError, GroupSenderKind, RetryGroupMessageRequest,
    SendGroupMessageRequest, UpdateGroupRequest,
};

use std::sync::Arc;

use crate::bots::dispatch::BotDispatch;

/// Reject explicit recipients that are blank or no longer group members.
///
/// Body derived `@` tokens keep the historical ignore-non-members behavior;
/// explicit targets are an owner choice and must fail loudly instead of
/// silently narrowing or expanding the wake list.
pub fn validate_explicit_mentions(
    group: &BotGroup,
    explicit: &[String],
) -> Result<(), GroupError> {
    for value in explicit {
        let target = value.trim().trim_start_matches('@');
        if target.is_empty() {
            return Err(GroupError::InvalidInput(
                "an explicit mention target cannot be empty".to_string(),
            ));
        }
        if !group
            .members
            .iter()
            .any(|member| member.bot_slug.eq_ignore_ascii_case(target))
        {
            return Err(GroupError::InvalidInput(format!(
                "mention target @{target} is not a member of this group"
            )));
        }
    }
    Ok(())
}

/// Append an owner message to a group and wake its mentioned members.
///
/// Uses the installed asynchronous dispatcher when one exists; otherwise the
/// message is still persisted so the group timeline never loses an owner note.
pub fn post_owner_message(
    groups: &Groups,
    dispatch: Option<&Arc<BotDispatch>>,
    group_id_or_slug: &str,
    request: SendGroupMessageRequest,
    now_ms: i64,
) -> Result<BotGroupMessage, GroupError> {
    if let Some(dispatch) = dispatch {
        return dispatch.submit_group_message(group_id_or_slug, request, now_ms);
    }
    let group = groups
        .get(group_id_or_slug)?
        .ok_or_else(|| GroupError::NotFound(format!("no group {group_id_or_slug}")))?;
    validate_explicit_mentions(&group, &request.mentions)?;
    let mentions = groups.resolve_mentions(&group, &request.body, &request.mentions);
    groups.append_message(
        &group.id,
        GroupSenderKind::Owner,
        None,
        &request.body,
        &mentions,
        request.item_id.as_deref(),
        now_ms,
    )
}
