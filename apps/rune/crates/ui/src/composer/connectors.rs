//! The desktop foot row's Connectors button and its menu (`ComposerConnectorsButton`, Paper
//! "5.1 Connectors / Menu open"): the project's MCP servers with a switch each, Sign in when the
//! probe asks for one, Manage, and what a change does to this chat.

use std::rc::Rc;

use rune::{El, icon, row, text};
use theme::Tokens;
use theme::icons as i;

use crate::overlay::{Menu, MenuItem, Placement};
use crate::type_::sans;

/// One MCP server in the menu (`ConnectorRow`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectorRow {
    pub id: String,
    pub name: String,
    pub on: bool,
    /// The probe answered `authRequired`: the row also offers Sign in.
    pub needs_sign_in: bool,
}

/// What a change does, under the rows (`ConnectorsFootnote`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Footnote {
    #[default]
    None,
    /// The launcher: the chat it starts takes the list.
    NextChat,
    /// A chat started on another list: Reload, unless `blocked` says why not.
    ReloadChat { blocked: Option<String> },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Connectors {
    pub rows: Vec<ConnectorRow>,
    pub footnote: Footnote,
    pub open: bool,
}

impl Connectors {
    pub fn on_count(&self) -> usize {
        self.rows.iter().filter(|r| r.on).count()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConnectorsAct {
    Open(bool),
    /// Switch a server, by id, to the given state.
    Toggle(String, bool),
    /// Manage MCP servers, or a row's Sign in: the MCP settings.
    Manage,
    Reload,
}

pub type OnConnectors<S> = Rc<dyn Fn(&mut S, ConnectorsAct)>;

/// Logos on the button before the rest are summed up (`MAX_FOOT_LOGOS`).
const MAX_FOOT_LOGOS: usize = 3;

/// A server's first letter on a 14-point muted tile, the tile of a server with no known logo.
fn tile(t: &Tokens, name: &str) -> El {
    let c = &t.colors;
    let initial = name.trim().chars().next().map_or_else(|| "?".to_owned(), |ch| ch.to_uppercase().collect());
    row()
        .w(14.0)
        .h(14.0)
        .center()
        .radius(4.0)
        .fill(c.muted)
        .a11y_hidden()
        .child(text(initial).font(sans(12.0, 600.0, 14.0)).color(c.muted_foreground))
}

pub(super) fn button<S: 'static>(t: &Tokens, key: &str, model: &Connectors, on: &OnConnectors<S>, layer: &mut Vec<El>) -> El {
    let c = &t.colors;
    let key = format!("{key}-connectors");
    let lit: Vec<&ConnectorRow> = model.rows.iter().filter(|r| r.on).collect();
    let mut trigger = row()
        .key(key.clone())
        .role("button")
        .label(format!("Connectors, {} on", lit.len()))
        .focusable(true)
        .h(24.0)
        .px(8.0)
        .gap(10.0)
        .items_center()
        .radius(6.0)
        .hover(c.muted)
        .child(text("Connectors").font(sans(12.0, 400.0, 16.0)).color(c.muted_foreground));
    if !lit.is_empty() {
        let mut logos = row().gap(6.0).items_center().children(lit.iter().take(MAX_FOOT_LOGOS).map(|r| tile(t, &r.name)));
        if lit.len() > MAX_FOOT_LOGOS {
            logos = logos.child(text(format!("+{}", lit.len() - MAX_FOOT_LOGOS)).font(sans(12.0, 400.0, 16.0)).color(c.muted_foreground));
        }
        trigger = trigger.child(logos);
    }
    let trigger = trigger.child(icon(&i::CHEVRON_DOWN, 12.0).color(c.muted_foreground).ml(-4.0)).on_press({
        let (on, next) = (on.clone(), !model.open);
        move |s: &mut S| on(s, ConnectorsAct::Open(next))
    });
    let act = |a: ConnectorsAct| {
        let on = on.clone();
        move |s: &mut S| on(s, a.clone())
    };
    let mut menu = Menu::new(key.clone())
        .name("Connectors")
        .width(288.0)
        .placement(Placement::TopEnd)
        .label(format!("MCP servers · {} on", lit.len()));
    if model.rows.is_empty() {
        menu = menu.label("No connectors yet");
    }
    for r in &model.rows {
        menu = menu.item(MenuItem::new(r.name.clone()).switch(r.on).on_select(act(ConnectorsAct::Toggle(r.id.clone(), !r.on))));
        if r.needs_sign_in {
            menu = menu.item(MenuItem::new("Needs sign-in").shortcut("Sign in").on_select(act(ConnectorsAct::Manage)));
        }
    }
    menu = menu.separator().item(
        MenuItem::new("Manage MCP servers")
            .icon(theme::icons::named("Settings2").expect("bundled icon"))
            .on_select(act(ConnectorsAct::Manage)),
    );
    match &model.footnote {
        Footnote::None => {}
        Footnote::NextChat => menu = menu.label("Changes apply to the next chat you start."),
        Footnote::ReloadChat { blocked } => {
            let mut reload = MenuItem::new("Reload this chat")
                .icon(theme::icons::named("RefreshCw").expect("bundled icon"))
                .disabled(blocked.is_some());
            if let Some(reason) = blocked {
                reload = reload.help(reason.clone());
            }
            menu = menu.label("This chat still uses the previous servers.").item(reload.on_select(act(ConnectorsAct::Reload)));
        }
    }
    menu.open(model.open).on_close(act(ConnectorsAct::Open(false))).build(t, layer, trigger)
}
