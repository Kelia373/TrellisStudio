//! Collaborative bot groups: store, wire types and prompt construction.

pub mod prompt;
pub mod store;
#[cfg(test)]
mod tests;
pub mod types;

pub use store::Groups;
pub use types::{
    BotGroup, BotGroupHome, BotGroupMember, BotGroupMessage, CreateGroupRequest, GroupError,
    GroupSenderKind, SendGroupMessageRequest, UpdateGroupRequest,
};

use std::sync::Arc;

use crate::bots::dispatch::BotDispatch;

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
