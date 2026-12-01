//! Starting a chat from the launcher's composer (`AgentLauncher.launch`): spawn the picked
//! agent for the project, create a session in the project's folder, open its tab, then send
//! the draft through `model::acp` as a chat's composer does. The model's launch slice (warm
//! sessions, configs) is a later R6a unit; until then the app runs these three commands.

use model::acp::Event;
use model::acp::prompt::SendOptions;
use serde_json::{Value, json};
use troupe_protocol::ws::{WsError, WsRequestType};
use ui::composer::Send;
use ui::composer::field;

use crate::State;
use crate::composer::Host;
use crate::new_chat::{QUICK, QuickView};
use crate::sync::Pending;

/// A launch in flight: the draft's send, waiting for its session.
#[derive(Clone, Debug, PartialEq)]
pub struct Launch {
    pub project_id: String,
    /// The stored config's id: the new chat's chip names it before its history says.
    pub config_id: String,
    pub cwd: String,
    pub send: Send,
    /// The pane the launcher covered: the new chat's tab lands there.
    pub pane: Option<String>,
}

impl Launch {
    /// A quick chat: no project, a folder the host mints.
    pub fn quick(&self) -> bool {
        self.project_id == QUICK
    }
}

impl State {
    pub(crate) fn launch_from(&mut self, host: &Host) {
        let Host::Launcher(project_id) = host else { return };
        if self.composer.launching.is_some() || !self.launcher_ready(project_id) {
            return;
        }
        let Some(draft) = self.draft(host) else { return };
        let doc = field::doc_of(&draft.edit);
        let send = match ui::composer::compose(&doc, &[], None, &draft.attachments) {
            Ok(Some(send)) => send,
            Ok(None) => return,
            Err(e) => {
                self.toast_error(&e.to_string(), "");
                return;
            }
        };
        let picked = self.composer.picked.clone();
        let agents = &self.composer.agents;
        let Some((config_id, config)) = picked
            .and_then(|id| agents.iter().find(|a| a.id == id))
            .or_else(|| agents.first())
            .map(|a| (a.id.clone(), spawn_config(&a.raw)))
        else {
            self.toast_error("No agent to start", "Add an agent in Settings first.");
            return;
        };
        let cwd = self
            .projects
            .store
            .projects
            .iter()
            .find(|p| &p.id == project_id)
            .and_then(|p| p.path.clone())
            .unwrap_or_default();
        log::info!("[launch] starting {config_id} in {project_id}");
        let quick = project_id == QUICK;
        let pane = (!quick).then(|| {
            self.workspace
                .launcher_pane()
                .map_or_else(|| self.workspace.tree().active_pane_id.clone(), str::to_owned)
        });
        self.composer.launching = Some(Launch {
            project_id: project_id.clone(),
            config_id,
            cwd,
            send,
            pane,
        });
        // A quick chat's agent is keyed by no project (`QUICK_CHAT_AGENT_CWD`).
        let spawn = if quick {
            json!({ "config": config })
        } else {
            json!({ "config": config, "projectId": project_id })
        };
        if quick && self.new_chat.quick == Some(QuickView::Launcher) {
            // The quick view moves to the starting chat, as `launchChat` opens its placeholder.
            self.new_chat.quick = Some(QuickView::Starting);
        }
        self.composer.launch_seq += 1;
        self.command(WsRequestType::SpawnAgent, spawn, Pending::LaunchSpawn(self.composer.launch_seq));
    }

    /// The user called the launch off before its chat started (`LaunchAbort`): its draft stays,
    /// and its late replies are dropped, the agent they name killed
    /// ([`Self::cancelled_launch_replied`]).
    pub(crate) fn cancel_launch(&mut self, reason: &str) {
        if self.composer.launching.take().is_none() {
            return;
        }
        self.composer.launch_seq += 1;
        log::info!("[launch] reason={reason} cancelled a launch that had not started");
    }

    /// A reply of a cancelled launch: the agent it spawned, or the one its session was created
    /// on, is killed so it does not keep running with no chat.
    pub(crate) fn cancelled_launch_replied(&mut self, agent_id: Option<String>, result: Result<Option<Value>, WsError>) {
        let agent_id = agent_id.or_else(|| {
            result
                .as_ref()
                .ok()
                .and_then(|reply| reply.as_ref()?.get("agentId")?.as_str().map(str::to_owned))
        });
        match agent_id {
            Some(agent_id) => {
                log::info!("[launch] killed the agent of a cancelled launch");
                self.acp_step(Event::KillAgent(agent_id));
            }
            None => log::info!("[launch] dropped the reply of a cancelled launch"),
        }
    }

    /// A launch needs the saved agent read, and `project_id`'s own workspace tree showing, so
    /// the new tab lands in that project.
    pub(crate) fn launcher_ready(&self, project_id: &str) -> bool {
        self.composer.picked_read && (project_id == QUICK || self.workspace.project() == Some(project_id))
    }

    fn launch_failed(&mut self, step: &str, e: &WsError) {
        log::warn!("[launch] {step} failed: {}: {}", e.code, e.message);
        self.launch_ended();
        self.toast_error("Could not start the chat", &e.message);
    }

    /// A launch that did not start a chat: a quick chat's placeholder goes back to its
    /// launcher, where the draft still is (`rollbackLaunchPlaceholder`).
    fn launch_ended(&mut self) {
        self.composer.launching = None;
        if self.new_chat.quick == Some(QuickView::Starting) {
            self.new_chat.quick = Some(QuickView::Launcher);
        }
    }

    pub(crate) fn launch_spawned(&mut self, result: Result<Option<Value>, WsError>) {
        let reply = match result {
            Ok(reply) => reply.unwrap_or(Value::Null),
            Err(e) => return self.launch_failed("spawning the agent", &e),
        };
        let (Some(agent_id), Some(launch)) = (
            reply.get("agentId").and_then(Value::as_str).map(str::to_owned),
            self.composer.launching.clone(),
        ) else {
            self.launch_ended();
            return log::warn!("[launch] the spawn reply names no agent");
        };
        // The spawn reply is the agent's registration (CAP-4): its capabilities decide images.
        match serde_json::from_value::<model::acp::agents::AgentSpawnedEvent>(reply.clone()) {
            Ok(spawned) => self.acp_step(Event::AgentSpawned(spawned)),
            Err(e) => log::warn!("[launch] unreadable spawn reply for {agent_id}: {e}"),
        }
        let image_capable = reply.pointer("/capabilities/promptCapabilities/image").and_then(Value::as_bool) == Some(true);
        if sends_image(&launch.send) && !image_capable {
            log::warn!("[launch] {agent_id} takes no images; the draft stays");
            // The agent was spawned for this chat only: it does not stay running with none.
            self.acp_step(Event::KillAgent(agent_id));
            self.launch_ended();
            self.toast_error(crate::composer_agents::NO_IMAGES, "");
            return;
        }
        // `kind: "quick"` asks the host for the chat's folder; the client sends none.
        let create = if launch.quick() {
            json!({ "agentId": agent_id, "kind": "quick" })
        } else {
            json!({ "agentId": agent_id, "cwd": launch.cwd, "projectId": launch.project_id })
        };
        self.command(WsRequestType::CreateSession, create, Pending::LaunchSession(agent_id, self.composer.launch_seq));
    }

    pub(crate) fn launch_created(&mut self, agent_id: String, result: Result<Option<Value>, WsError>) {
        let reply = match result {
            Ok(reply) => reply.unwrap_or(Value::Null),
            Err(e) => return self.launch_failed("creating the session", &e),
        };
        let Some(session_id) = reply.get("sessionId").and_then(Value::as_str).map(str::to_owned) else {
            self.acp_step(Event::KillAgent(agent_id));
            self.launch_ended();
            return log::warn!("[launch] the session reply names no session");
        };
        let Some(launch) = self.composer.launching.take() else {
            return;
        };
        log::info!("[launch] chat {session_id} on agent {agent_id}");
        self.install_launched_chat(&session_id, &agent_id, &launch);
        // The modes, models and options the agent advertised with the session.
        let created = json!({
            "agentId": agent_id,
            "sessionId": session_id,
            "modes": reply.get("modes"),
            "models": reply.get("models"),
            "configOptions": reply.get("configOptions"),
        });
        match serde_json::from_value(created) {
            Ok(created) => self.acp_step(model::acp::Event::SessionCreated(created)),
            Err(e) => log::warn!("[launch] the session reply's options are unreadable: {e}"),
        }
        // The model and options the launcher's selector picked (`applyPendingLauncherOptions`).
        if let Some(picks) = self.take_launcher_picks(&launch.project_id, &launch.config_id) {
            match serde_json::from_value(picks) {
                Ok(picks) => self.acp_step(Event::ApplyPendingLauncherOptions(session_id.clone(), Some(picks), 0)),
                Err(e) => log::warn!("[launch] unreadable launcher picks: {e}"),
            }
        }
        if launch.quick() {
            self.composer.namespaces.insert(session_id.clone(), format!("config:{}", launch.config_id));
            return self.quick_launched(session_id, launch);
        }
        // One chat per project carries the shared id, so the newest launch is the one matched.
        self.composer.morphed.retain(|_, project| *project != launch.project_id);
        self.composer
            .morphed
            .insert(session_id.clone(), launch.project_id.clone());
        self.composer
            .namespaces
            .insert(session_id.clone(), format!("config:{}", launch.config_id));
        self.composer.launched.insert(
            session_id.clone(),
            crate::composer::Launched { project_id: launch.project_id.clone(), cwd: launch.cwd.clone() },
        );
        if self.workspace.project() != Some(launch.project_id.as_str()) {
            // Another project came on screen while the agent spawned: open the chat in its own
            // project, as the web client's route to the new chat does.
            self.select_project(&launch.project_id);
        }
        let host = Host::Launcher(launch.project_id.clone());
        let draft = self.draft_mut(&host);
        draft.edit.clear();
        draft.attachments.clear();
        if self.workspace.project() == Some(launch.project_id.as_str()) {
            self.workspace
                .step(model::workspace::Event::AddAgentChatTab(session_id.clone(), launch.pane.clone()));
        } else {
            log::warn!("[launch] {} is not on screen; chat {session_id} opens from the rail", launch.project_id);
        }
        self.send_launch(session_id, launch.send);
    }

    /// A quick chat started: it opens in the quick chat view, where its launcher was.
    fn quick_launched(&mut self, session_id: String, launch: Launch) {
        let draft = self.draft_mut(&Host::Launcher(QUICK.to_owned()));
        draft.edit.clear();
        draft.attachments.clear();
        if self.new_chat.quick == Some(QuickView::Starting) {
            self.new_chat.quick = Some(QuickView::Chat(session_id.clone()));
        } else {
            log::info!("[launch] the quick chat view closed; quick chat {session_id} opens from the rail");
        }
        self.send_launch(session_id, launch.send);
    }

    fn send_launch(&mut self, session_id: String, send: Send) {
        let event = match send {
            Send::Text { text } => Event::SendPrompt(session_id, text),
            Send::Blocks { wire, display } => Event::SendPromptBlocks(
                session_id,
                wire,
                Some(SendOptions {
                    display_blocks: display,
                }),
            ),
        };
        self.acp_step(event);
    }
}

fn sends_image(send: &Send) -> bool {
    match send {
        Send::Text { .. } => false,
        Send::Blocks { wire, .. } => wire.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("image")),
    }
}

/// The `spawn_agent` config of a stored agent (`StoredAgentConfig` to `AgentConfig`): the host
/// takes `configId`, `name`, `command`, `args`, `env` and `allowTerminal`, nothing else.
fn spawn_config(stored: &Value) -> Value {
    let mut config = serde_json::Map::new();
    config.insert("configId".into(), stored.get("id").cloned().unwrap_or(Value::Null));
    for field in ["name", "command", "args", "env", "allowTerminal"] {
        if let Some(v) = stored.get(field) {
            config.insert(field.into(), v.clone());
        }
    }
    Value::Object(config)
}
