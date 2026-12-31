//! Host-side launch target application: before the first prompt of a routed
//! session, the host sets AND verifies the target model and reasoning level
//! advertised by the agent. A rejected / unavailable target fails the launch
//! instead of silently falling back to the agent default.

use super::*;

use crate::acp::events::SessionModelState;
use agent_client_protocol::schema::v1::{
    SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelect,
    SessionConfigSelectOptions,
};

/// Result of one host `session/set_model` exchange.
#[derive(Debug, Clone, Default)]
pub(crate) struct SessionModelUpdate {
    pub config_options: Option<Vec<SessionConfigOption>>,
    pub models: Option<SessionModelState>,
}

/// The option snapshot a session advertises right after creation / reopen.
#[derive(Debug, Clone, Default)]
pub(crate) struct SessionLaunchSnapshot {
    pub models: Option<SessionModelState>,
    pub config_options: Option<Vec<SessionConfigOption>>,
}

fn select_values(select: &SessionConfigSelect) -> Vec<String> {
    match &select.options {
        SessionConfigSelectOptions::Ungrouped(items) => items
            .iter()
            .map(|item| item.value.0.as_ref().to_string())
            .collect(),
        SessionConfigSelectOptions::Grouped(groups) => groups
            .iter()
            .flat_map(|group| group.options.iter())
            .map(|item| item.value.0.as_ref().to_string())
            .collect(),
        _ => Vec::new(),
    }
}

fn option_values(option: &SessionConfigOption) -> Vec<String> {
    match &option.kind {
        SessionConfigKind::Select(select) => select_values(select),
        SessionConfigKind::Boolean(boolean) => vec![boolean.current_value.to_string()],
        _ => Vec::new(),
    }
}

fn option_current(option: &SessionConfigOption) -> Option<String> {
    match &option.kind {
        SessionConfigKind::Select(select) => Some(select.current_value.0.as_ref().to_string()),
        SessionConfigKind::Boolean(boolean) => Some(boolean.current_value.to_string()),
        _ => None,
    }
}

fn model_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    options
        .iter()
        .find(|option| option.category == Some(SessionConfigOptionCategory::Model))
}

fn thought_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    options.iter().find(|option| {
        option.category == Some(SessionConfigOptionCategory::ThoughtLevel)
            || option.id.0.as_ref() == "thought_level"
    })
}

fn advertised_models(snapshot: &SessionLaunchSnapshot) -> Option<Vec<String>> {
    if let Some(options) = snapshot.config_options.as_deref() {
        if let Some(option) = model_option(options) {
            return Some(option_values(option));
        }
    }
    snapshot.models.as_ref().map(|models| {
        models
            .available_models
            .iter()
            .map(|model| model.model_id.clone())
            .collect()
    })
}

fn current_model(snapshot: &SessionLaunchSnapshot) -> Option<String> {
    if let Some(options) = snapshot.config_options.as_deref() {
        if let Some(option) = model_option(options) {
            if let Some(current) = option_current(option) {
                if !current.trim().is_empty() {
                    return Some(current);
                }
            }
        }
    }
    snapshot
        .models
        .as_ref()
        .map(|models| models.current_model_id.clone())
        .filter(|model| !model.trim().is_empty())
}

/// Mirror the renderer's `matchModelId`: exact id, or the single bare/prefixed
/// counterpart on a `/` boundary.
fn resolve_model_id(candidates: &[String], wanted: &str) -> Option<String> {
    let target = wanted.trim();
    if target.is_empty() {
        return None;
    }
    if candidates.iter().any(|id| id == target) {
        return Some(target.to_string());
    }
    if target.contains('/') {
        let bare: Vec<&String> = candidates
            .iter()
            .filter(|id| !id.contains('/') && target.ends_with(&format!("/{id}")))
            .collect();
        if bare.len() == 1 {
            return Some(bare[0].clone());
        }
    } else {
        let prefixed: Vec<&String> = candidates
            .iter()
            .filter(|id| id.contains('/') && id.ends_with(&format!("/{target}")))
            .collect();
        if prefixed.len() == 1 {
            return Some(prefixed[0].clone());
        }
    }
    None
}

fn model_matches(actual: &str, expected: &str) -> bool {
    actual == expected
        || resolve_model_id(std::slice::from_ref(&actual.to_string()), expected).as_deref()
            == Some(actual)
        || resolve_model_id(std::slice::from_ref(&expected.to_string()), actual).as_deref()
            == Some(expected)
}

impl AcpManager {
    pub(crate) async fn set_model_with_options(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        model_id: String,
    ) -> Result<SessionModelUpdate, String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::SetModel {
            session_id,
            model_id,
            reply,
        })
        .await
    }

    /// Apply and verify the target model + reasoning level on a session before
    /// its first routed prompt. Both model and thinking level are verified
    /// against the session's advertised options; an unavailable or rejected
    /// target returns `Err` so the caller never persists the plan or sends the
    /// first prompt.
    pub(crate) async fn apply_and_verify_launch_target(
        &self,
        agent_id: &AgentId,
        session_id: &SessionId,
        mut snapshot: SessionLaunchSnapshot,
        model_id: Option<&str>,
        thinking_level: Option<&str>,
    ) -> Result<SessionLaunchSnapshot, String> {
        let mut resolved_model: Option<String> = None;
        if let Some(wanted) = model_id.map(str::trim).filter(|model| !model.is_empty()) {
            let advertised = advertised_models(&snapshot);
            let resolved = match advertised.as_deref() {
                Some(list) if !list.is_empty() => resolve_model_id(list, wanted).ok_or_else(|| {
                    log::warn!(
                        "[acp] launch target model {wanted} is not offered by session {}",
                        crate::logging::redact_session_id(&session_id.0)
                    );
                    format!("MODEL_NOT_AVAILABLE: model {wanted} is not offered by this session")
                })?,
                _ => wanted.to_string(),
            };
            resolved_model = Some(resolved.clone());
            let already = current_model(&snapshot)
                .as_deref()
                .is_some_and(|actual| model_matches(actual, &resolved));
            if !already {
                let update = self
                    .set_model_with_options(agent_id, session_id.clone(), resolved.clone())
                    .await
                    .map_err(|error| {
                        format!("MODEL_NOT_APPLIED: model {resolved} was rejected: {error}")
                    })?;
                let received_snapshot =
                    update.config_options.is_some() || update.models.is_some();
                if update.config_options.is_some() {
                    snapshot.config_options = update.config_options;
                }
                if update.models.is_some() {
                    snapshot.models = update.models;
                }
                if received_snapshot {
                    let actual = current_model(&snapshot);
                    if !actual
                        .as_deref()
                        .is_some_and(|actual| model_matches(actual, &resolved))
                    {
                        return Err(format!(
                            "MODEL_NOT_APPLIED: model {resolved} was not applied (session reports {})",
                            actual.as_deref().unwrap_or("<none>")
                        ));
                    }
                }
            }
        }

        if let Some(wanted) = thinking_level
            .map(str::trim)
            .filter(|level| !level.is_empty())
        {
            let options = snapshot.config_options.as_deref().ok_or_else(|| {
                format!(
                    "THINKING_LEVEL_NOT_AVAILABLE: session advertises no thinking level (wanted {wanted})"
                )
            })?;
            let option = thought_option(options).ok_or_else(|| {
                format!(
                    "THINKING_LEVEL_NOT_AVAILABLE: session advertises no thinking level (wanted {wanted})"
                )
            })?;
            let offered = option_values(option);
            if !offered.iter().any(|value| value == wanted) {
                return Err(format!(
                    "THINKING_LEVEL_NOT_AVAILABLE: thinking level {wanted} is not offered by this session"
                ));
            }
            if option_current(option).as_deref() != Some(wanted) {
                let config_id = option.id.0.as_ref().to_string();
                let value = match &option.kind {
                    SessionConfigKind::Boolean(_) => ConfigOptionValue::Bool(
                        wanted
                            .parse::<bool>()
                            .map_err(|_| {
                                format!(
                                    "THINKING_LEVEL_NOT_AVAILABLE: thinking level {wanted} is not boolean"
                                )
                            })?,
                    ),
                    _ => ConfigOptionValue::Text(wanted.to_string()),
                };
                let updated = self
                    .set_config_option(agent_id, session_id.clone(), config_id, value)
                    .await
                    .map_err(|error| {
                        format!(
                            "THINKING_LEVEL_NOT_APPLIED: thinking level {wanted} was rejected: {error}"
                        )
                    })?;
                let Some(updated) = updated else {
                    return Err(format!(
                        "THINKING_LEVEL_NOT_APPLIED: thinking level {wanted} could not be verified (no options snapshot)"
                    ));
                };
                snapshot.models = events::models_from_config_options(Some(updated.as_slice()));
                snapshot.config_options = Some(updated);
                let actual = snapshot
                    .config_options
                    .as_deref()
                    .and_then(thought_option)
                    .and_then(option_current);
                if actual.as_deref() != Some(wanted) {
                    return Err(format!(
                        "THINKING_LEVEL_NOT_APPLIED: thinking level {wanted} was not applied (session reports {})",
                        actual.as_deref().unwrap_or("<none>")
                    ));
                }
            }
            // Replacing the snapshot with the thought-level update can also
            // change the advertised model (an agent may reset the model to its
            // default). Verify model + thinking jointly before the first prompt.
            if let Some(expected_model) = resolved_model.as_deref() {
                let actual_model = current_model(&snapshot);
                if !actual_model
                    .as_deref()
                    .is_some_and(|actual| model_matches(actual, expected_model))
                {
                    return Err(format!(
                        "MODEL_NOT_APPLIED: model {expected_model} was not applied after setting thinking level (session reports {})",
                        actual_model.as_deref().unwrap_or("<none>")
                    ));
                }
            }
        }
        Ok(snapshot)
    }

    /// Roll back a session whose target model/thinking (or binding write)
    /// failed: ephemeral sessions are disposed; durable sessions are closed,
    /// removed from history and the now-idle agent reclaimed.
    pub(crate) async fn rollback_created_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        ephemeral: bool,
    ) {
        if ephemeral {
            let _ = self.dispose_ephemeral_session(agent_id, session_id).await;
            return;
        }
        let sid = session_id.0.clone();
        let _ = self.close_session(agent_id, session_id).await;
        if let Some(persistence) = self.persistence() {
            let _ = self.delete_persisted_session(&persistence, &sid).await;
        }
        self.reclaim_agent_if_sessionless(agent_id, "routed launch failed and rolled back")
            .await;
    }
}
