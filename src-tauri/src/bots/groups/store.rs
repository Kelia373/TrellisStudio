//! SQLite persistence for collaborative bot groups, members and messages.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, OptionalExtension, Row};
use uuid::Uuid;

use super::mentions::contains_mention;
use super::types::{
    BotGroup, BotGroupFailedDelivery, BotGroupHome, BotGroupMember, BotGroupMessage,
    CreateGroupRequest, GroupError, GroupSenderKind, UpdateGroupRequest,
};
use crate::bots::items::{open_shared_db, open_shared_in_memory, BotItems};
use crate::bots::{BotSlug, Bots};

pub struct Groups {
    db: Mutex<Connection>,
    app_data: PathBuf,
}

fn normalize_list(values: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for value in values {
        let value = value.trim();
        if value.is_empty() || out.iter().any(|existing| existing == value) {
            continue;
        }
        out.push(value.to_string());
    }
    out
}

impl Groups {
    pub fn open(app_data: &Path) -> Result<Self, GroupError> {
        let db = open_shared_db(app_data)?;
        Ok(Self {
            db: Mutex::new(db),
            app_data: app_data.to_path_buf(),
        })
    }

    pub fn open_in_memory(app_data: &Path) -> Result<Self, GroupError> {
        let db = open_shared_in_memory()?;
        Ok(Self {
            db: Mutex::new(db),
            app_data: app_data.to_path_buf(),
        })
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>, GroupError> {
        self.db
            .lock()
            .map_err(|_| GroupError::Db("bot group store lock poisoned".to_string()))
    }

    fn bots(&self) -> Bots {
        Bots::new(&self.app_data)
    }

    fn validate_member(&self, slug: &str) -> Result<String, GroupError> {
        let slug = BotSlug::parse(slug.trim())
            .map_err(|error| GroupError::InvalidInput(error.to_string()))?;
        let slug = slug.to_string();
        if !self.app_data.join(crate::bots::BOTS_DIR).join(&slug).is_dir() {
            return Err(GroupError::NotFound(format!("no bot named {slug}")));
        }
        Ok(slug)
    }

    fn slug_taken(conn: &Connection, slug: &str) -> Result<bool, GroupError> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM bot_group WHERE slug = ?1",
            params![slug],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    fn unique_slug(conn: &Connection, requested: &str, name: &str) -> Result<String, GroupError> {
        let base = if requested.trim().is_empty() {
            match BotSlug::from_name(name) {
                Ok(slug) => slug,
                // A name with no usable ASCII (pure Chinese, for example) still
                // gets a legal slug: the next free `group-<n>`, while the
                // display name stays exactly as the owner wrote it.
                Err(_) => return Self::free_numbered_slug(conn, "group"),
            }
        } else {
            BotSlug::parse(requested.trim())
                .map_err(|error| GroupError::InvalidInput(error.to_string()))?
        };
        let base_text = base.to_string();
        if !Self::slug_taken(conn, &base_text)? {
            return Ok(base_text);
        }
        for number in 2..=9_999u32 {
            let suffix = format!("-{number}");
            let room = BotSlug::MAX_LEN.saturating_sub(suffix.len());
            let head = base_text
                .chars()
                .take(room)
                .collect::<String>()
                .trim_end_matches('-')
                .to_string();
            if head.is_empty() {
                break;
            }
            let candidate = format!("{head}{suffix}");
            if BotSlug::parse(&candidate).is_ok() && !Self::slug_taken(conn, &candidate)? {
                return Ok(candidate);
            }
        }
        Err(GroupError::Exists(format!(
            "a group with slug {base_text} already exists"
        )))
    }

    /// Lowest free `<prefix>-<n>` slug for a name with no ASCII letters or digits.
    fn free_numbered_slug(conn: &Connection, prefix: &str) -> Result<String, GroupError> {
        for number in 1..=9_999u32 {
            let candidate = format!("{prefix}-{number}");
            if BotSlug::parse(&candidate).is_ok() && !Self::slug_taken(conn, &candidate)? {
                return Ok(candidate);
            }
        }
        Err(GroupError::Exists(format!(
            "no free group slug for prefix {prefix}"
        )))
    }

    pub fn list(&self) -> Result<Vec<BotGroup>, GroupError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT * FROM bot_group ORDER BY lower(name), id")?;
        let rows = stmt.query_map([], read_group)?;
        let mut groups = Vec::new();
        for row in rows {
            let group = row??;
            groups.push(self.with_members(&conn, group)?);
        }
        Ok(groups)
    }

    pub fn get(&self, id_or_slug: &str) -> Result<Option<BotGroup>, GroupError> {
        let key = id_or_slug.trim();
        if key.is_empty() {
            return Ok(None);
        }
        let conn = self.conn()?;
        let group = conn
            .query_row(
                "SELECT * FROM bot_group WHERE id = ?1 OR slug = ?1",
                params![key],
                read_group,
            )
            .optional()?
            .transpose()?;
        match group {
            Some(group) => Ok(Some(self.with_members(&conn, group)?)),
            None => Ok(None),
        }
    }

    fn with_members(&self, conn: &Connection, mut group: BotGroup) -> Result<BotGroup, GroupError> {
        group.members = members_for(conn, &group.id)?;
        Ok(group)
    }

    pub fn create(
        &self,
        request: CreateGroupRequest,
        now_ms: i64,
    ) -> Result<BotGroup, GroupError> {
        let name = request.name.trim();
        if name.is_empty() || name.chars().count() > 120 {
            return Err(GroupError::InvalidInput(
                "a group needs a name of 1-120 characters".to_string(),
            ));
        }
        let description = request.description.trim();
        if description.chars().count() > 2000 {
            return Err(GroupError::InvalidInput(
                "a group description is at most 2000 characters".to_string(),
            ));
        }
        let mut members = Vec::new();
        for slug in &request.bot_slugs {
            let slug = self.validate_member(slug)?;
            if !members.contains(&slug) {
                members.push(slug);
            }
        }
        let project_ids = normalize_list(&request.project_ids);
        let id = Uuid::new_v4().to_string();
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let slug = Self::unique_slug(&tx, request.slug.as_deref().unwrap_or(""), name)?;
        let projects_json = serde_json::to_string(&project_ids)?;
        tx.execute(
            "INSERT INTO bot_group (id, slug, name, description, project_ids_json,
                created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params![id, slug, name, description, projects_json, now_ms],
        )?;
        for member in &members {
            tx.execute(
                "INSERT INTO bot_group_member (group_id, bot_slug, joined_at, last_seen_message_id)
                 VALUES (?1, ?2, ?3, NULL)",
                params![id, member, now_ms],
            )?;
        }
        tx.commit()?;
        drop(conn);
        self.get(&id)?
            .ok_or_else(|| GroupError::Db("inserted group disappeared".to_string()))
    }

    pub fn update(
        &self,
        id_or_slug: &str,
        request: UpdateGroupRequest,
        now_ms: i64,
    ) -> Result<BotGroup, GroupError> {
        let existing = self
            .get(id_or_slug)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {id_or_slug}")))?;
        let name = match request.name {
            Some(name) => {
                let name = name.trim();
                if name.is_empty() || name.chars().count() > 120 {
                    return Err(GroupError::InvalidInput(
                        "a group needs a name of 1-120 characters".to_string(),
                    ));
                }
                name.to_string()
            }
            None => existing.name.clone(),
        };
        let description = match request.description {
            Some(description) => {
                let description = description.trim();
                if description.chars().count() > 2000 {
                    return Err(GroupError::InvalidInput(
                        "a group description is at most 2000 characters".to_string(),
                    ));
                }
                description.to_string()
            }
            None => existing.description.clone(),
        };
        let project_ids = match request.project_ids {
            Some(ids) => normalize_list(&ids),
            None => existing.project_ids.clone(),
        };
        let new_members = match request.bot_slugs {
            Some(slugs) => {
                let mut out = Vec::new();
                for slug in &slugs {
                    let slug = self.validate_member(slug)?;
                    if !out.contains(&slug) {
                        out.push(slug);
                    }
                }
                Some(out)
            }
            None => None,
        };
        let projects_json = serde_json::to_string(&project_ids)?;
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE bot_group SET name = ?1, description = ?2, project_ids_json = ?3,
                updated_at = ?4 WHERE id = ?5",
            params![name, description, projects_json, now_ms, existing.id],
        )?;
        if let Some(slugs) = new_members {
            for member in &existing.members {
                if !slugs.contains(&member.bot_slug) {
                    tx.execute(
                        "DELETE FROM bot_group_member WHERE group_id = ?1 AND bot_slug = ?2",
                        params![existing.id, member.bot_slug],
                    )?;
                }
            }
            for slug in &slugs {
                if existing.members.iter().any(|m| &m.bot_slug == slug) {
                    continue;
                }
                tx.execute(
                    "INSERT INTO bot_group_member (group_id, bot_slug, joined_at, last_seen_message_id)
                     VALUES (?1, ?2, ?3, NULL)",
                    params![existing.id, slug, now_ms],
                )?;
            }
        }
        tx.commit()?;
        drop(conn);
        self.get(&existing.id)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {}", existing.id)))
    }

    pub fn delete(&self, id_or_slug: &str) -> Result<bool, GroupError> {
        let Some(group) = self.get(id_or_slug)? else {
            return Ok(false);
        };
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE bot_item SET group_id = NULL WHERE group_id = ?1",
            params![group.id],
        )?;
        let changed = tx.execute("DELETE FROM bot_group WHERE id = ?1", params![group.id])?;
        tx.commit()?;
        Ok(changed > 0)
    }

    /// Resolve explicit `mentions` plus `@slug` / `@BotName` tokens in `body`
    /// against the group's member list. Non-members are never mentioned.
    pub fn resolve_mentions(
        &self,
        group: &BotGroup,
        body: &str,
        explicit: &[String],
    ) -> Vec<String> {
        let lower_body = body.to_lowercase();
        let bots = self.bots();
        let mut out = Vec::new();
        for member in &group.members {
            let slug = &member.bot_slug;
            if out.contains(slug) {
                continue;
            }
            let explicitly = explicit
                .iter()
                .any(|value| value.trim().trim_start_matches('@').eq_ignore_ascii_case(slug));
            if explicitly || contains_mention(&lower_body, slug) {
                out.push(slug.clone());
                continue;
            }
            if let Ok(view) = bots.get(slug) {
                let name = view.meta.name.trim();
                if !name.is_empty() && contains_mention(&lower_body, name) {
                    out.push(slug.clone());
                }
            }
        }
        out
    }

    /// Append one durable group message.
    #[allow(clippy::too_many_arguments)]
    pub fn append_message(
        &self,
        group_id: &str,
        sender_kind: GroupSenderKind,
        sender_slug: Option<&str>,
        body: &str,
        mentions: &[String],
        item_id: Option<&str>,
        now_ms: i64,
    ) -> Result<BotGroupMessage, GroupError> {
        let group = self
            .get(group_id)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {group_id}")))?;
        let body = body.trim();
        if body.is_empty() {
            return Err(GroupError::InvalidInput(
                "a group message needs a body".to_string(),
            ));
        }
        if body.chars().count() > 8000 {
            return Err(GroupError::InvalidInput(
                "a group message is at most 8000 characters".to_string(),
            ));
        }
        if sender_kind == GroupSenderKind::Bot {
            let sender = sender_slug.unwrap_or("").trim();
            if sender.is_empty()
                || !group.members.iter().any(|member| member.bot_slug == sender)
            {
                return Err(GroupError::InvalidInput(format!(
                    "bot {sender:?} is not a member of this group"
                )));
            }
        }
        let mentions = normalize_list(mentions)
            .into_iter()
            .map(|mention| mention.trim_start_matches('@').to_string())
            .filter(|mention| {
                group
                    .members
                    .iter()
                    .any(|member| &member.bot_slug == mention)
            })
            .collect::<Vec<_>>();
        let item_id = item_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let conn = self.conn()?;
        let message = insert_message_raw(
            &conn,
            &group.id,
            sender_kind,
            sender_slug,
            body,
            &mentions,
            item_id.as_deref(),
            now_ms,
        )?;
        drop(conn);
        Ok(message)
    }

    pub fn message(&self, id: &str) -> Result<Option<BotGroupMessage>, GroupError> {
        let conn = self.conn()?;
        conn.query_row(
            "SELECT * FROM bot_group_message WHERE id = ?1",
            params![id],
            read_message,
        )
        .optional()?
        .transpose()
    }

    pub fn messages(
        &self,
        group_id: &str,
        limit: Option<usize>,
    ) -> Result<Vec<BotGroupMessage>, GroupError> {
        let group = self
            .get(group_id)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {group_id}")))?;
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT * FROM bot_group_message WHERE group_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map(params![group.id], read_message)?;
        let mut messages = Vec::new();
        for row in rows {
            messages.push(row??);
        }
        if let Some(limit) = limit {
            if messages.len() > limit {
                messages = messages.split_off(messages.len() - limit);
            }
        }
        Ok(messages)
    }

    /// New messages for `bot_slug` since its cursor, excluding its own posts.
    pub fn incremental_feed(
        &self,
        group_id: &str,
        bot_slug: &str,
    ) -> Result<Vec<BotGroupMessage>, GroupError> {
        let group = self
            .get(group_id)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {group_id}")))?;
        let Some(member) = group.members.iter().find(|m| m.bot_slug == bot_slug) else {
            return Ok(Vec::new());
        };
        let all = self.messages(&group.id, None)?;
        let start = match member.last_seen_message_id.as_deref() {
            Some(last_seen) => all
                .iter()
                .position(|message| message.id == last_seen)
                .map(|index| index + 1)
                .unwrap_or(0),
            None => 0,
        };
        Ok(all
            .into_iter()
            .skip(start)
            .filter(|message| {
                !(message.sender_kind == GroupSenderKind::Bot
                    && message.sender_slug.as_deref() == Some(bot_slug))
            })
            .collect())
    }

    pub fn mark_seen(&self, group_id: &str, bot_slug: &str, message_id: &str) -> Result<(), GroupError> {
        let group = self
            .get(group_id)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {group_id}")))?;
        let conn = self.conn()?;
        let changed = conn.execute(
            "UPDATE bot_group_member SET last_seen_message_id = ?1
             WHERE group_id = ?2 AND bot_slug = ?3",
            params![message_id, group.id, bot_slug],
        )?;
        if changed == 0 {
            return Err(GroupError::NotFound(format!(
                "bot {bot_slug} is not a member of group {}",
                group.id
            )));
        }
        Ok(())
    }

    pub fn home(&self, id_or_slug: &str) -> Result<BotGroupHome, GroupError> {
        let group = self
            .get(id_or_slug)?
            .ok_or_else(|| GroupError::NotFound(format!("no group {id_or_slug}")))?;
        let items = BotItems::open(&self.app_data)?.list_by_group(&group.id)?;
        let messages = self.messages(&group.id, None)?;
        let conn = self.conn()?;
        let failed_deliveries = failed_group_deliveries(&conn, &group.id)?;
        drop(conn);
        Ok(BotGroupHome {
            group,
            items,
            messages,
            failed_deliveries,
        })
    }
}

/// Group the persistent failed group queue rows by their original message.
/// The queue table is authoritative: a queued/claimed retry no longer appears
/// here, and a failed retry appears again after it is marked failed.
fn failed_group_deliveries(
    conn: &Connection,
    group_id: &str,
) -> Result<Vec<BotGroupFailedDelivery>, GroupError> {
    let mut stmt = conn.prepare(
        "SELECT q.mail_id, q.target_bot_slug
         FROM bot_dispatch_queue q
         JOIN bot_group_message m ON m.id = q.mail_id
         WHERE m.group_id = ?1
           AND q.status = 'failed'
           AND q.kind IN ('group', 'group_retry')
         ORDER BY q.created_at ASC, q.rowid ASC",
    )?;
    let rows = stmt.query_map(params![group_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut deliveries: Vec<BotGroupFailedDelivery> = Vec::new();
    for row in rows {
        let (source_message_id, target) = row?;
        if let Some(existing) = deliveries
            .iter_mut()
            .find(|delivery| delivery.source_message_id == source_message_id)
        {
            if !existing.target_bot_slugs.contains(&target) {
                existing.target_bot_slugs.push(target);
            }
        } else {
            deliveries.push(BotGroupFailedDelivery {
                source_message_id,
                target_bot_slugs: vec![target],
            });
        }
    }
    Ok(deliveries)
}

/// Insert one already-validated group message inside the caller's database
/// transaction. Used by escalation answers so the answer event, the group
/// note and the queued wakes share one commit boundary.
#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_message_raw(
    conn: &Connection,
    group_id: &str,
    sender_kind: GroupSenderKind,
    sender_slug: Option<&str>,
    body: &str,
    mentions: &[String],
    item_id: Option<&str>,
    now_ms: i64,
) -> Result<BotGroupMessage, GroupError> {
    let id = Uuid::new_v4().to_string();
    let mentions_json = serde_json::to_string(mentions)?;
    conn.execute(
        "INSERT INTO bot_group_message (id, group_id, sender_kind, sender_slug, body,
            mentions_json, item_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            id,
            group_id,
            sender_kind.as_str(),
            sender_slug,
            body,
            mentions_json,
            item_id,
            now_ms,
        ],
    )?;
    Ok(BotGroupMessage {
        id,
        group_id: group_id.to_string(),
        sender_kind,
        sender_slug: sender_slug.map(str::to_string),
        body: body.to_string(),
        mentions: mentions.to_vec(),
        item_id: item_id.map(str::to_string),
        created_at: now_ms,
    })
}

fn members_for(conn: &Connection, group_id: &str) -> Result<Vec<BotGroupMember>, GroupError> {
    let mut stmt = conn.prepare(
        "SELECT * FROM bot_group_member WHERE group_id = ?1
         ORDER BY joined_at ASC, bot_slug ASC",
    )?;
    let rows = stmt.query_map(params![group_id], read_member)?;
    let mut members = Vec::new();
    for row in rows {
        members.push(row??);
    }
    Ok(members)
}

fn read_group(row: &Row<'_>) -> rusqlite::Result<Result<BotGroup, GroupError>> {
    let id: String = row.get("id")?;
    let slug: String = row.get("slug")?;
    let name: String = row.get("name")?;
    let description: String = row.get("description")?;
    let project_ids_json: String = row.get("project_ids_json")?;
    let created_at: i64 = row.get("created_at")?;
    let updated_at: i64 = row.get("updated_at")?;
    let project_ids = serde_json::from_str::<Vec<String>>(&project_ids_json).unwrap_or_default();
    Ok(Ok(BotGroup {
        id,
        slug,
        name,
        description,
        project_ids,
        created_at,
        updated_at,
        members: Vec::new(),
    }))
}

fn read_member(row: &Row<'_>) -> rusqlite::Result<Result<BotGroupMember, GroupError>> {
    let group_id: String = row.get("group_id")?;
    let bot_slug: String = row.get("bot_slug")?;
    let joined_at: i64 = row.get("joined_at")?;
    let last_seen_message_id: Option<String> = row.get("last_seen_message_id")?;
    Ok(Ok(BotGroupMember {
        group_id,
        bot_slug,
        joined_at,
        last_seen_message_id,
    }))
}

fn read_message(row: &Row<'_>) -> rusqlite::Result<Result<BotGroupMessage, GroupError>> {
    let id: String = row.get("id")?;
    let group_id: String = row.get("group_id")?;
    let sender_kind: String = row.get("sender_kind")?;
    let sender_slug: Option<String> = row.get("sender_slug")?;
    let body: String = row.get("body")?;
    let mentions_json: String = row.get("mentions_json")?;
    let item_id: Option<String> = row.get("item_id")?;
    let created_at: i64 = row.get("created_at")?;
    Ok((|| {
        let sender_kind = GroupSenderKind::parse(&sender_kind)?;
        let mentions = serde_json::from_str::<Vec<String>>(&mentions_json).unwrap_or_default();
        Ok(BotGroupMessage {
            id,
            group_id,
            sender_kind,
            sender_slug,
            body,
            mentions,
            item_id,
            created_at,
        })
    })())
}
