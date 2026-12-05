//! The phone shell (`MobileChatShell`): the header with the drawer button, the title and the
//! project line, New chat and More; the full-screen drawer (`MobileShellDrawer`) with its view
//! tabs, chat search, recents and footer; and the bottom sheets the header and the recents open
//! (`MobileHeaderMoreSheet`, the project sheet, `MobileRecentsActionsSheet`). Each sheet and the
//! drawer is one key on the back stack, so system back closes one per press.

use model::chats::Chat;
use rune::{El, TextEdit, col, el, icon, row, text, text_input};
use theme::Tokens;
use ui::mobile::{self, TOUCH};
use ui::overlay::{MobileSheet, SheetDrag};
use ui::type_::sans;

use crate::phone_terminals::Section;
use crate::{DRAWER, State, ids, rail, rail_menus};

/// The header's ⋯ sheet.
pub const MORE: &str = "phone-more";
/// The project sheet the header's project line opens.
pub const PROJECTS: &str = "phone-projects";
/// A recents row's ⋯ sheet.
pub const RECENTS: &str = "phone-recents";

#[derive(Default)]
pub struct PhoneUi {
    pub drag: SheetDrag,
    /// The drawer's chat search.
    pub query: TextEdit,
    /// The chat a recents sheet acts on.
    pub chat: Option<String>,
    /// The file a Files row's ⋯ sheet acts on.
    pub file: Option<String>,
    /// What the drawer's list shows.
    pub section: crate::phone_terminals::Section,
    /// The terminal the drawer renames, and its field.
    pub rename: Option<(String, TextEdit)>,
}

fn glyph(name: &str) -> &'static rune::Icon {
    theme::icons::named(name).unwrap_or(&theme::icons::X)
}

/// The branch a project shows: its git branch, or `main` as the web client prints for a
/// checkout whose branch it has not read.
fn branch(p: &model::projects::Project) -> &str {
    p.client
        .git_branch
        .as_deref()
        .filter(|b| !b.is_empty())
        .unwrap_or("main")
}

/// The project line: `alpha · main`.
fn project_line(s: &State) -> String {
    match s.active_project() {
        Some(p) => format!("{} · {}", p.name, branch(p)),
        None => String::new(),
    }
}

/// The phone frame: header, main area, and the drawer when open.
pub fn frame(s: &State, t: &'static Tokens, main: El) -> El {
    let c = &t.colors;
    let header = row()
        .key("phone-header")
        .w_full()
        .h(mobile::HEADER)
        .items_center()
        .px(8.0)
        .gap(4.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], c.border)
        .child(
            mobile::icon_button(t, glyph("Menu"), "Open menu")
                .key("phone-menu")
                .on_press(|s: &mut State| s.open_drawer()),
        )
        .child(mobile::header_title(
            t,
            &header_title(s),
            {
                let (line, label) = header_subtitle(s);
                mobile::header_subtitle(t, &line, &label)
            }
            .key("phone-project-line")
            .on_press(|s: &mut State| s.overlays.open(PROJECTS)),
        ))
        .child(new_button(s, t))
        .child(
            mobile::icon_button(t, glyph("MoreHorizontal"), "More")
                .key("phone-more-button")
                .on_press(|s: &mut State| s.overlays.open(MORE)),
        );
    let mut frame = col().w_full().h_full().child(header).child(main);
    if s.overlays.is_open(DRAWER) {
        frame = frame.child(drawer(s, t));
    }
    frame
}

/// The header's subtitle and its label: the project line, or "Quick chat" while the quick
/// chat view (a chat with no project, or its launcher) covers the panes.
fn header_subtitle(s: &State) -> (String, String) {
    if s.new_chat.quick.is_some() {
        return ("Quick chat".to_owned(), "Quick chat, no project, switch project".to_owned());
    }
    (project_line(s), format!("{}, switch project", project_line(s)))
}

/// The header's new button (`MobileShellHeader`): New terminal over a terminal, else New chat,
/// which opens the launcher over the active pane.
fn new_button(s: &State, t: &'static Tokens) -> El {
    let on_terminal = matches!(
        model::workspace::query(&s.workspace.store, model::workspace::Query::GetActiveTab),
        model::workspace::Reply::Tab(Some(model::workspace::Tab::Terminal { .. }))
    ) && s.new_chat.quick.is_none()
        && s.workspace.tree().agent_launcher_pane_id.is_none();
    if on_terminal {
        return mobile::icon_button(t, glyph("MessageSquarePlus"), "New terminal")
            .key("phone-new-chat")
            .on_press(|s: &mut State| s.new_terminal(None));
    }
    mobile::icon_button(t, glyph("MessageSquarePlus"), "New chat")
        .key("phone-new-chat")
        .on_press(|s: &mut State| s.open_new_chat(None, None, "menu"))
}

/// `MobileChatShell`'s `headerTitle`: a chat shows its own title ("Agent Chat" before it has
/// one), a file its name; everything else still reads "Troupe".
fn header_title(s: &State) -> String {
    if let Some(tab) = s.quick_chat_tab() {
        return crate::chat_view::tab_title(s, &tab).unwrap_or_else(|| "Agent Chat".to_owned());
    }
    if s.new_chat.quick.is_some() {
        return "New chat".to_owned();
    }
    let active = model::workspace::query(&s.workspace.store, model::workspace::Query::GetActiveTab);
    match active {
        model::workspace::Reply::Tab(Some(tab @ model::workspace::Tab::AgentChat { .. })) => {
            crate::chat_view::tab_title(s, &tab).unwrap_or_else(|| "Agent Chat".to_owned())
        }
        model::workspace::Reply::Tab(Some(tab @ model::workspace::Tab::Terminal { .. })) => {
            crate::terminal_view::tab_title(s, &tab).unwrap_or_else(|| "Terminal".to_owned())
        }
        model::workspace::Reply::Tab(Some(model::workspace::Tab::Editor { file_path, .. })) => {
            file_path.rsplit(['/', '\\']).next().unwrap_or(&file_path).to_owned()
        }
        model::workspace::Reply::Tab(Some(model::workspace::Tab::Canvas { doc_path, .. })) => {
            doc_path.rsplit(['/', '\\']).next().unwrap_or(&doc_path).to_owned()
        }
        _ => "Troupe".to_owned(),
    }
}

/// The agent chat the phone header shows, if it shows one.
fn header_chat(s: &State) -> Option<String> {
    let tab = match s.quick_chat_tab() {
        Some(tab) => tab,
        None => match model::workspace::query(&s.workspace.store, model::workspace::Query::GetActiveTab) {
            model::workspace::Reply::Tab(Some(tab)) => tab,
            _ => return None,
        },
    };
    match tab {
        model::workspace::Tab::AgentChat { session_id, .. } => Some(session_id),
        _ => None,
    }
}

/// The full-screen drawer.
fn drawer(s: &State, t: &'static Tokens) -> El {
    let c = &t.colors;
    let project = s.active_project();
    let name = project
        .map(|p| p.name.clone())
        .unwrap_or_else(|| "Troupe".to_owned());
    let badge = project.map_or_else(el, |p| crate::project_icons::view(s, t, p, 20.0));
    let branch = project.map_or("main", branch);
    let head = row()
        .key("drawer-head")
        .w_full()
        .h(64.0)
        .pl(20.0)
        .pr(8.0)
        .gap(8.0)
        .items_center()
        .child(badge)
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .child(
                    text(name)
                        .font(sans(16.0, 500.0, 24.0))
                        .color(c.foreground)
                        .single_line()
                        .truncate(),
                )
                .child(
                    text(format!("{branch} · Local"))
                        .font(sans(16.0, 400.0, 24.0))
                        .color(c.muted_foreground)
                        .single_line()
                        .truncate(),
                ),
        )
        .child(
            mobile::icon_button(t, glyph("ChevronDown"), "Switch project")
                .key("drawer-switch-project")
                .on_press(|s: &mut State| s.overlays.open(PROJECTS)),
        )
        .child(
            mobile::icon_button(t, glyph("X"), "Close navigation")
                .key("drawer-close")
                .on_press(|s: &mut State| s.close(DRAWER)),
        );
    let terminals = s.phone.section == Section::Terminals;
    let tab = |name: &str, label: &str, on: bool| {
        let mut e = row()
            .role("tab")
            .label(label.to_owned())
            .focus_selected(on)
            .grow(1.0)
            .h(44.0)
            .center()
            .radius(22.0)
            .child(icon(glyph(name), 16.0).color(c.foreground));
        if on {
            e = e.fill(c.background);
        }
        e
    };
    let tabs = row()
        .key("drawer-tabs")
        .role("tablist")
        .label("Views")
        .mx(8.0)
        .padding(4.0)
        .radius(26.0)
        .fill(c.secondary)
        .child(tab("MessageSquare", "Chats", !terminals).key("drawer-tab-chats").on_press(|s: &mut State| s.drawer_section(Section::Chats)))
        .child(tab("TerminalSquare", "Terminals", terminals).key("drawer-tab-terminals").on_press(|s: &mut State| s.drawer_section(Section::Terminals)))
        .child(tab("FileCode", "Files", false).on_press(|s: &mut State| {
            s.close(DRAWER);
            s.open_files();
        }))
        .child(tab("Github", "GitHub", false).on_press(|s: &mut State| {
            s.close(DRAWER);
            s.overlays.open(crate::github::GITHUB_SHEET);
        }));
    let search = el()
        .key("drawer-search")
        .mx(8.0)
        .mt(12.0)
        .child(
            text_input(&s.phone.query, sans(16.0, 400.0, 24.0))
                .single_line()
                .label("Search chats")
                .placeholder("Search chats...".to_owned(), c.muted_foreground)
                .color(c.foreground)
                .w_full()
                .py(10.0)
                .pl(32.0)
                .pr(12.0)
                .radius(22.0)
                .fill(c.secondary)
                .on_edit(|s: &mut State| &mut s.phone.query),
        )
        .child(
            el().absolute(12.0, 15.0)
                .a11y_hidden()
                .child(icon(glyph("Search"), 14.0).color(c.muted_foreground)),
        );
    let query = s.phone.query.text.trim().to_lowercase();
    let hit = |chat: &&Chat| query.is_empty() || chat.label().to_lowercase().contains(&query);
    let mut list = col()
        .key("drawer-list")
        .role("list")
        .label("Recents")
        .w_full()
        .pt(8.0);
    let recents: Vec<&Chat> = project
        .map(|p| s.chats.of_project(&p.id).filter(hit).collect())
        .unwrap_or_default();
    let spaced = !recents.is_empty();
    if spaced {
        list = list.child(mobile::section(t, "Today", None));
        for chat in recents {
            list = list.child(recents_row(s, t, chat));
        }
    }
    let new_quick = mobile::icon_button(t, glyph("Plus"), "New quick chat")
        .key("drawer-new-quick")
        .on_press(|s: &mut State| s.open_new_quick_chat("mobile-drawer-quick"));
    list = list.child(
        mobile::section(t, "Quick chats", Some(new_quick)).mt(if spaced { 12.0 } else { 0.0 }),
    );
    for chat in s.chats.quick().filter(hit) {
        list = list.child(recents_row(s, t, chat));
    }
    // `ImportChatsButton`: none without a working copy; a read-only server shows it off,
    // with the reason.
    if s.import_target().is_some() {
        let admitted = s.writes_admitted();
        let button = row()
            .key("drawer-import")
            .role("button")
            .label("Import chats")
            .w_full()
            .h(TOUCH + 8.0)
            .px(28.0)
            .gap(16.0)
            .items_center()
            .child(icon(glyph("Download"), 16.0).color(c.foreground).a11y_hidden())
            .child(text("Import chats").font(sans(16.0, 500.0, 24.0)).color(c.foreground));
        let button = if admitted {
            // The drawer goes first, so the dialog never sits over it.
            button.on_press(|s: &mut State| {
                s.close(crate::DRAWER);
                s.open_import_chats();
            })
        } else {
            button.disabled(true).opacity(0.5)
        };
        list = list.child(ui::write_gate(t, !admitted, button).w_full());
    }
    let foot = |name: &str, label: &str, what: &'static str| {
        mobile::icon_button(t, glyph(name), label)
            .on_press(move |s: &mut State| s.toast_later(what))
    };
    // The section's primary pill: New chat, or New terminal on the Terminals list.
    let (pill_key, pill_label) = if terminals { ("drawer-new-terminal", "New terminal") } else { ("drawer-new-chat", "New chat") };
    let new_chat = row()
        .h(36.0)
        .px(14.0)
        .gap(8.0)
        .items_center()
        .radius(6.0)
        .fill(c.primary)
        .child(
            icon(glyph("Plus"), 16.0)
                .color(c.primary_foreground)
                .a11y_hidden(),
        )
        .child(
            text(pill_label)
                .font(sans(16.0, 500.0, 24.0))
                .color(c.primary_foreground),
        );
    // The pill draws at 36 px; its press area is the 44 px touch floor (React's `::after`
    // hit-slop).
    let new_chat = row().key(pill_key).role("button").label(pill_label).h(TOUCH).items_center().child(new_chat);
    let new_chat = if !terminals {
        new_chat.on_press(|s: &mut State| s.open_new_chat(None, None, "menu"))
    } else if project.is_some() {
        new_chat.on_press(|s: &mut State| s.drawer_new_terminal())
    } else {
        new_chat.disabled(true).opacity(0.5)
    };
    let list = if terminals { crate::phone_terminals::list(s, t) } else { list };
    let footer = row()
        .key("drawer-footer")
        .w_full()
        .h(60.0)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .justify_between()
        .border_sides([1.0, 0.0, 0.0, 0.0], c.border)
        .child(mobile::icon_button(t, glyph("Settings"), "Settings").key("drawer-settings").on_press(|s: &mut State| {
            s.close(DRAWER);
            s.open_settings(None);
        }))
        .child(mobile::icon_button(t, glyph("Camera"), "Snapshots").key("drawer-snapshots").on_press(|s: &mut State| s.open_snapshots()))
        .child(foot("History", "Git history", "Git history"))
        .child(
            mobile::icon_button(t, glyph("CalendarClock"), "Automations")
                .key("drawer-automations")
                .on_press(|s: &mut State| {
                    s.open_automations();
                    s.close(DRAWER);
                }),
        )
        .child(new_chat);
    col()
        .key(DRAWER)
        .role("dialog")
        .label("Navigation")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .fill(c.background)
        .child(head)
        .child(tabs)
        .child(if terminals { el() } else { search })
        .child(
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .child(list)
                .scroll(rune::ScrollSpec {
                    stick_bottom: false,
                }),
        )
        .child(footer)
        .modal(true, |s: &mut State| s.close(DRAWER))
}

/// A recents row (`MobileRecentsList`): the agent glyph (or stack), the title, the live status
/// (`RecentsStatus`: running, Needs you or New), the time, and ⋯.
fn recents_row(s: &State, t: &'static Tokens, chat: &Chat) -> El {
    let c = &t.colors;
    let id = chat.session_id.clone();
    let open = chat.session_id.clone();
    let facts = crate::rail_live_view::chat_facts(s, chat);
    let time = ids::clock_time(chat.last_activity_at);
    let status = ui::shell::phone_chat_status(t, facts.state).map(|e| e.key("recent-status"));
    row()
        .key(format!("recent-{}", chat.session_id))
        .w_full()
        .h(TOUCH)
        .pl(24.0)
        .pr(8.0)
        .gap(12.0)
        .items_center()
        .child(crate::rail_live_view::chat_icon(s, t, chat, c.background, 14.0, true))
        .child(
            text(chat.label().to_owned())
                .font(sans(16.0, 400.0, 24.0))
                .color(c.foreground)
                .single_line()
                .truncate()
                .min_w(0.0)
                .grow(1.0)
                .role("button")
                .label(crate::rail_live_view::phone_label(chat, &facts, &time))
                .on_press(move |s: &mut State| {
                    s.close(DRAWER);
                    s.open_chat(&open);
                }),
        )
        .children(status)
        .child(
            text(time)
                .font(sans(16.0, 400.0, 24.0))
                .color(c.muted_foreground),
        )
        .child(
            mobile::icon_button(
                t,
                glyph("MoreHorizontal"),
                &format!("More actions for {}", chat.label()),
            )
            .key("actions")
            .on_press(move |s: &mut State| {
                s.phone.chat = Some(id.clone());
                s.overlays.open(RECENTS);
            }),
        )
}

/// A sheet's rows, flush (the sheet body spaces its children 8 px apart).
fn stack(rows: Vec<El>, gap: f32) -> El {
    col().w_full().gap(gap).items_stretch().children(rows)
}

/// The open phone sheets, bottom-most first.
pub fn sheets(s: &State, t: &'static Tokens, window: (f32, f32), layer: &mut Vec<El>) {
    for key in s.overlays.keys().iter().map(String::as_str) {
        match key {
            MORE => more_sheet(s, t, window, layer),
            PROJECTS => projects_sheet(s, t, window, layer),
            RECENTS => recents_sheet(s, t, window, layer),
            crate::composer_sheet::ADD_SHEET => crate::composer_sheet::add_sheet(s, t, window, layer),
            crate::model_sheet::MODEL_SHEET => crate::model_sheet::model_sheet(s, t, window, layer),
            ui::explorer::FILES => crate::phone_files::files_sheet(s, t, window, layer),
            crate::phone_files::FILE_ACTIONS => crate::phone_files::actions_sheet(s, t, window, layer),
            crate::github::GITHUB_SHEET => {
                sheet(crate::github::GITHUB_SHEET, "GitHub".to_owned(), s)
                    .child(col().w_full().h((window.1 * 0.9 - 72.0).max(320.0)).child(crate::github_view::panel(s, t, true, layer)))
                    .build(t, window, layer);
            }
            // The desktop draws these two as a popover and a menu.
            crate::github::PICKER if window.0 <= ui::shell::PHONE_MAX_WIDTH => crate::github_view::picker_sheet(s, t, window, layer),
            crate::github::ITEM_MENU if window.0 <= ui::shell::PHONE_MAX_WIDTH => crate::github_item_view::item_sheet(s, t, window, layer),
            crate::notes_view::NOTES_SHEET => {
                // The quick chat view draws over the workspace: its chat is the one shown.
                let chat = match &s.new_chat.quick {
                    Some(crate::new_chat::QuickView::Chat(session_id)) => Some(session_id.clone()),
                    _ => crate::view::active_chat_session(s),
                };
                sheet(crate::notes_view::NOTES_SHEET, "Notes".to_owned(), s)
                    .child(crate::notes_view::panel(s, t, chat.as_deref(), true))
                    .build(t, window, layer)
            }
            crate::git::GIT_SHEET => {
                sheet(crate::git::GIT_SHEET, "Git changes".to_owned(), s)
                    .child(crate::git_view::phone_panel(s, t, window, layer))
                    .build(t, window, layer);
            }
            _ => {}
        }
    }
}

pub(crate) fn sheet(key: &'static str, title: String, s: &State) -> MobileSheet {
    MobileSheet::new(key, title)
        .open(true)
        .drag(if s.overlays.top() == Some(key) {
            s.phone.drag
        } else {
            SheetDrag::default()
        })
        .on_drag(
            |s: &mut State| &mut s.phone.drag,
            move |s: &mut State| s.close(key),
        )
        .on_close(move |s: &mut State| s.close(key))
}

fn more_sheet(s: &State, t: &'static Tokens, window: (f32, f32), layer: &mut Vec<El>) {
    // A quick chat has no project: no Git, Files, terminal or project settings.
    let project = s.new_chat.quick.is_none();
    let mut rows = vec![mobile::sheet_subtitle(t, &header_subtitle(s).0)];
    if project {
        rows.push(mobile::sheet_row(t, glyph("GitBranch"), "Git changes", false).key("more-git").on_press(|s: &mut State| {
            s.close(MORE);
            s.open_git_sheet(None);
        }));
        rows.push(mobile::sheet_row(t, glyph("FolderOpen"), "Files", false).key("more-files").on_press(|s: &mut State| {
            s.close(MORE);
            s.open_files();
        }));
    }
    if crate::view::active_chat_session(s).is_some() {
        rows.push(mobile::sheet_row(t, glyph("Note"), "Notes", false).key("more-notes").on_press(|s: &mut State| {
            s.overlays.close(MORE);
            s.overlays.open(crate::notes_view::NOTES_SHEET);
        }));
    }
    rows.push(mobile::sheet_row(t, glyph("Search"), "Command palette", false).on_press(|s: &mut State| {
        s.close(MORE);
        s.open_palette(true);
    }));
    if project {
        rows.push(mobile::sheet_row(t, glyph("TerminalSquare"), "New terminal", false).key("more-terminal").on_press(|s: &mut State| {
            s.close(MORE);
            s.new_terminal(None);
        }));
        rows.push(mobile::sheet_row(t, glyph("Settings"), "Project settings", false).key("more-project-settings").on_press(|s: &mut State| {
            s.close(MORE);
            s.open_project_settings(None, None);
        }));
    }
    if let Some(session) = header_chat(s) {
        // `MobileHeaderMoreSheet`'s Reload: a touch has no hover, so a disabled row says why
        // under its label.
        let blocked = s.chat.acp.reload_blocked_reason(&session);
        let mut reload = mobile::sheet_row(t, glyph("RefreshCw"), "Reload this chat", false).key("more-reload-chat");
        reload = match blocked {
            Some(reason) => rune::col()
                .key("more-reload-chat-row")
                .w_full()
                .opacity(0.7)
                .child(reload.disabled(true))
                .child(rune::text(reason).font(ui::type_::sans(13.0, 400.0, 18.0)).color(t.colors.muted_foreground).wrap().px(36.0).pb(8.0)),
            None => reload.on_press(move |s: &mut State| {
                s.close(MORE);
                s.reload_chat(&session);
            }),
        };
        rows.push(reload);
    }
    rows.push(mobile::sheet_row(t, glyph("Bug"), "Report a bug", false).on_press(|s: &mut State| {
        s.close(MORE);
        s.open_bug_report();
    }));
    sheet(MORE, "Troupe".to_owned(), s).child(stack(rows, 0.0)).build(t, window, layer);
}

fn projects_sheet(s: &State, t: &'static Tokens, window: (f32, f32), layer: &mut Vec<El>) {
    let c = &t.colors;
    let active = s.active_project().map(|p| p.id.clone());
    let mut rows = Vec::new();
    for project in s
        .projects
        .store
        .projects
        .iter()
        .filter(|p| p.is_archived != Some(true))
    {
        let current = active.as_deref() == Some(project.id.as_str());
        let default = project.is_default == Some(true);
        let mut line = row()
            .key(format!("sheet-project-{}", project.id))
            .role("button")
            .label(project.name.clone())
            .grow(1.0)
            .min_w(0.0)
            .min_h(TOUCH)
            .px(12.0)
            .gap(10.0)
            .items_center()
            .radius(10.0)
            .child(crate::project_icons::view(s, t, project, 16.0))
            .child(
                text(project.name.clone())
                    .font(sans(16.0, 400.0, 24.0))
                    .color(c.foreground)
                    .grow(1.0)
                    .truncate(),
            );
        if default {
            line = line
                .child(
                    icon(glyph("Home"), 14.0)
                        .color(c.muted_foreground)
                        .a11y_hidden(),
                )
                .child(
                    text("Default")
                        .font(sans(16.0, 400.0, 24.0))
                        .color(c.muted_foreground),
                );
        }
        if current {
            line = line.fill(c.muted).child(
                text("Current")
                    .font(sans(16.0, 400.0, 24.0))
                    .color(c.muted_foreground),
            );
        }
        let id = project.id.clone();
        line = line.on_press(move |s: &mut State| {
            s.close(PROJECTS);
            s.select_project(&id);
        });
        let mut actions = row().gap(4.0).items_center();
        // Project settings act on the active project only, so the gear sits on its row.
        if current {
            let target = project.id.clone();
            actions = actions.child(
                mobile::icon_button(t, glyph("Settings"), &format!("\"{}\" project settings", project.name)).on_press(move |s: &mut State| {
                    s.close(PROJECTS);
                    s.open_project_settings(Some(&target), None);
                }),
            );
        }
        // Set as host default: hidden on the default and on a project with no folder (the
        // host would refuse it).
        if !default && project.path.as_deref().is_some_and(|p| !p.is_empty()) {
            let target = project.id.clone();
            let busy = s.sync.defaulting.is_some();
            let setting = s.sync.defaulting.as_deref() == Some(project.id.as_str());
            let mut button = mobile::icon_button(t, glyph("Home"), &format!("Set \"{}\" as host default", project.name));
            if setting {
                button = button.disabled(true).description("Setting as host default…");
            } else if busy {
                button = button.disabled(true).opacity(0.5);
            } else {
                button = button.on_press(move |s: &mut State| s.set_default_project(&target));
            }
            actions = actions.child(button);
        }
        rows.push(row().w_full().gap(4.0).items_center().child(line).child(actions));
    }
    sheet(PROJECTS, "Projects".to_owned(), s)
        .child(stack(rows, 2.0))
        .child(el().w_full().h(0.5).fill(c.border).my(4.0))
        .child(
            mobile::sheet_row(t, glyph("Plus"), "Add project", false)
                .key("sheet-add-project")
                .on_press(|s: &mut State| {
                    s.close(PROJECTS);
                    s.close(DRAWER);
                    s.overlays.open(rail::NEW_PROJECT);
                }),
        )
        .build(t, window, layer);
}

fn recents_sheet(s: &State, t: &'static Tokens, window: (f32, f32), layer: &mut Vec<El>) {
    let Some(chat) = s.phone.chat.as_ref().and_then(|id| s.chats.get(id)) else {
        return;
    };
    let c = &t.colors;
    let id = chat.session_id.clone();
    let reference = rail_menus::chat_reference(s, &id);
    let delete_id = id.clone();
    sheet(RECENTS, chat.label().to_owned(), s)
        .child(
            mobile::sheet_row(t, glyph("Copy"), "Copy chat reference", false)
                .key("recents-copy")
                .on_press_tx(move |s: &mut State, tx: &mut rune::Tx| {
                    tx.copy(reference.clone());
                    s.close(RECENTS);
                    s.toasts.push(
                        s.now,
                        ui::overlay::ToastKind::Success,
                        "Chat reference copied",
                        Some(&id),
                    );
                }),
        )
        .child(el().w_full().h(0.5).fill(c.border).my(4.0))
        .child(
            mobile::sheet_row(t, glyph("Trash2"), "Delete chat", true)
                .key("recents-delete")
                .on_press(move |s: &mut State| {
                    s.close(RECENTS);
                    s.rail.chat = Some(delete_id.clone());
                    s.overlays.open(rail::DELETE_CHAT);
                }),
        )
        .build(t, window, layer);
}
