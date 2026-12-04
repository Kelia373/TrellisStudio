//! The Rail chat row menu's actions (`use-chat-row-menu-actions.ts`): open the chat in a
//! split beside the active pane, show its folder in the system file manager, copy its path.
//! "Open terminal here" is `State::open_terminal_at`.

use model::workspace::{Event as WorkspaceEvent, Position};
use rune::Tx;
use ui::overlay::ToastKind;

use crate::State;

impl State {
    /// `openAgentChatPlaced(id, { paneId: activePane, zone: 'right' })`: the chat's tab opens
    /// in (or moves to) a new split right of the active pane. A chat of another project, or
    /// of none, does not open.
    pub(crate) fn open_chat_in_split(&mut self, session_id: &str) {
        self.leave_ssh_workspace_if_open();
        let owner = self.chats.get(session_id).and_then(|c| c.project_id.clone());
        let Some(owner) = owner else {
            log::info!("[rail] rejected placement of a chat with no project");
            self.toasts.push(self.now, ToastKind::Info, "A chat with no project cannot open in a pane.", None);
            return;
        };
        self.leave_quick_view("open-in-split");
        if self.workspace.project().is_some_and(|p| p != owner) {
            log::info!("[rail] rejected placement of another project's chat");
            self.toasts.push(self.now, ToastKind::Info, "That chat belongs to another project.", None);
            return;
        }
        let pane = self.workspace.tree().active_pane_id.clone();
        if model::workspace::find_leaf(self.workspace.root(), &pane).is_none() {
            self.workspace.step(WorkspaceEvent::AddAgentChatTab(session_id.to_owned(), None));
            return;
        }
        // Creates the tab in the target pane, or just activates it where it already is.
        self.workspace.step(WorkspaceEvent::AddAgentChatTab(session_id.to_owned(), Some(pane.clone())));
        let tab = format!("chat-{session_id}");
        let Some((source, count)) =
            model::workspace::find_pane_containing_tab(self.workspace.root(), &tab).map(|l| (l.id.clone(), l.tabs.len()))
        else {
            return;
        };
        // The only tab of a pane cannot be split off that same pane.
        if source == pane && count < 2 {
            return;
        }
        log::info!("[rail] open chat in split");
        self.workspace.step(WorkspaceEvent::MoveTabToNewSplit(tab, source, pane, Position::Right));
    }

    /// `onCopyPath`: the path on the clipboard, with a toast.
    pub(crate) fn copy_path(&mut self, path: &str, tx: &mut Tx) {
        tx.copy(path.to_owned());
        self.toasts.push(self.now, ToastKind::Success, "Path copied", Some(path));
    }

    /// `onOpenInFileExplorer`: the folder in the system file manager when the host is this
    /// machine (the desktop app on its own server); a browser, or a remote host whose folders
    /// are not here, copies the path instead (`WEB_UNSUPPORTED`).
    pub(crate) fn reveal_in_file_manager(&mut self, path: &str, tx: &mut Tx) {
        #[cfg(not(target_arch = "wasm32"))]
        if self.first_run.config.as_ref().is_some_and(|c| c.host_local.is_some()) {
            if let Err(e) = open_in_file_manager(path) {
                log::warn!("[rail-chats] reveal in file manager failed: {e}");
                self.toast_error("Could not open the folder", path);
            }
            return;
        }
        self.copy_path(path, tx);
    }
}

/// Starts the system file manager on `path`.
#[cfg(not(target_arch = "wasm32"))]
fn open_in_file_manager(path: &str) -> Result<(), String> {
    let program = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "windows") {
        "explorer"
    } else {
        "xdg-open"
    };
    std::process::Command::new(program).arg(opener_arg(path)).spawn().map(|_| ()).map_err(|e| format!("{program}: {}", e.kind()))
}

/// `path` as the opener's one argument: a path that starts with `-` gets `./` in front so it
/// never reads as an option. (`xdg-open` refuses a `--` separator as an unknown option.)
#[cfg(not(target_arch = "wasm32"))]
fn opener_arg(path: &str) -> String {
    if path.starts_with('-') { format!("./{path}") } else { path.to_owned() }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn a_dash_path_never_reads_as_an_option() {
    assert_eq!(opener_arg("/w/alpha"), "/w/alpha");
    assert_eq!(opener_arg("--help"), "./--help");
}
