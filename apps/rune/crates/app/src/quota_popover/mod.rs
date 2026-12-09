//! Rail footer quota trigger and two-level popover (`components/shell/quota/`):
//! clicking the quota button beside Shortcuts opens the Level-1 multi-provider
//! overview; hovering a provider row reveals the Level-2 detail flyout to the
//! right with its bottom edge aligned flush with Level-1. On narrow/phone
//! screens, tapping a provider row drills down inline with a Back button.

mod flyout;

use model::settings::accounts::{self as rules, Meter, Provider, UsageTone};
use model::settings::quota::{
    self, AccountSummary, Density, DisplayMode, TriggerSummary,
};
use rune::{El, Tx, col, el, icon, row, text};
use theme::Tokens;
use ui::base::panel_styles::Segmented;
use ui::base::spinner::Spinner;
use ui::shell::COLLAPSED_RAIL;
use ui::type_::sans;

use crate::State;
use crate::settings_accounts::{PAGE as ACCOUNTS_PAGE, percent_color, provider_data};

/// Overlay stack key for the Level-1 quota popover (and its Level-2 flyout).
pub const KEY: &str = "quota-popover";

const L1_WIDTH: f32 = 348.0;
const L2_WIDTH: f32 = 340.0;
const FLYOUT_GAP: f32 = 8.0;
const NARROW_MAX_WIDTH: f32 = 740.0;
const MAX_L1_WINDOWS: usize = 4;

/// A row the popover lists: the three account-group providers plus Command
/// Code, which keeps its Account list outside `account_group`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuotaTarget {
    Provider(Provider),
    CommandCode,
}

impl QuotaTarget {
    /// Every row, in menu order (matches the React `use-quota-overview.ts`).
    pub const ALL: [Self; 4] = [
        Self::Provider(Provider::Antigravity),
        Self::Provider(Provider::Claude),
        Self::Provider(Provider::Codex),
        Self::CommandCode,
    ];

    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Self::Provider(p) => p.id(),
            Self::CommandCode => "commandcode",
        }
    }

    #[must_use]
    pub fn heading(self) -> &'static str {
        match self {
            Self::Provider(p) => p.heading(),
            Self::CommandCode => "Command Code",
        }
    }

    pub(crate) fn group(self, s: &State) -> &crate::settings_accounts::Group {
        match self {
            Self::Provider(p) => s.account_group(p),
            Self::CommandCode => &s.accounts_ui.commandcode,
        }
    }

    /// Read this row's usage again.
    fn refresh_usage(self, s: &mut State, force: bool) {
        match self {
            Self::Provider(p) => s.accounts_usage(p, force),
            Self::CommandCode => s.accounts_commandcode_usage(force),
        }
    }

    fn summarize(
        self,
        g: &crate::settings_accounts::Group,
    ) -> (Option<AccountSummary>, Vec<AccountSummary>) {
        match self {
            Self::Provider(p) => quota::summarize_accounts(p, g.snapshot.as_ref(), &g.usage, g.loading),
            Self::CommandCode => quota::summarize_commandcode(g.snapshot.as_ref(), &g.usage, g.loading),
        }
    }

    /// The row's compact window label.
    fn short_label(self, label: &str) -> String {
        match self {
            Self::Provider(p) => quota::short_label(p, label),
            Self::CommandCode => label.to_owned(),
        }
    }

    /// The row's full window label for the detail flyout.
    fn full_label(self, label: &str) -> String {
        match self {
            Self::Provider(p) => quota::full_label(p, label),
            Self::CommandCode => label.to_owned(),
        }
    }

    fn icon(self) -> ui::agent_icon::AgentIconData {
        match self {
            Self::Provider(p) => provider_data(p),
            Self::CommandCode => commandcode_data(),
        }
    }

    /// True when the row has an account worth listing.
    fn activated(self, s: &State) -> bool {
        let (active, saved) = self.summarize(self.group(s));
        quota::is_activated(active.as_ref(), &saved)
    }
}

fn commandcode_data() -> ui::agent_icon::AgentIconData {
    ui::agent_icon::AgentIconData {
        agent_id: None,
        template_id: Some("command-code-acp".to_owned()),
        name: Some("Command Code".to_owned()),
        icon: None,
        definition_icon: None,
    }
}

/// UI state owned by the quota popover.
#[derive(Default)]
pub struct QuotaPopoverUi {
    pub mode: DisplayMode,
    pub density: Density,
    /// Desktop: provider row currently hovered / inspected in the Level-2 flyout.
    pub hovered: Option<QuotaTarget>,
    /// Phone / narrow: provider drilled into inline.
    pub drilldown: Option<QuotaTarget>,
}

pub(super) fn glyph(name: &str) -> &'static rune::Icon {
    theme::icons::named(name).unwrap_or(&theme::icons::X)
}

fn overlay_surface(t: &'static Tokens, key: &str) -> El {
    let c = &t.colors;
    col()
        .key(key.to_owned())
        .radius(10.0)
        .fill(c.popover)
        .border(0.5, c.popover_edge)
        .shadow(4.0, 16.0, rune::Color::BLACK.alpha(0.16))
}

pub(super) fn provider_tile(s: &State, t: &'static Tokens, p: QuotaTarget) -> El {
    row()
        .size(20.0, 20.0)
        .shrink()
        .center()
        .radius(6.0)
        .fill(t.colors.foreground.alpha(0.06))
        .a11y_hidden()
        .child(crate::agent_icons::view(s, t, &p.icon(), 14.0))
}

pub(super) fn quota_bar(
    t: &'static Tokens,
    key: String,
    m: &Meter,
    mode: DisplayMode,
    width: Option<f32>,
) -> El {
    let c = &t.colors;
    let fill = quota::bar_fill_fraction(m.percent, mode);
    let ink = match rules::usage_tone(m.percent) {
        UsageTone::Normal => c.primary,
        UsageTone::Warning => c.warning,
        UsageTone::Critical => c.destructive,
    };
    let mut track = row()
        .key(key)
        .role("progressbar")
        .label(format!("{} {}", m.label, mode.label().to_lowercase()))
        .h(4.0)
        .radius(2.0)
        .fill(c.muted)
        .child(el().key("fill").w_frac(fill).h_full().radius(2.0).fill(ink));
    track = match width {
        Some(w) => track.w(w).shrink(),
        None => track.w_full(),
    };
    track
}

pub(super) fn separator(t: &Tokens) -> El {
    el().w_full().h(0.5).fill(t.colors.border)
}

fn ring_color(t: &Tokens, tone: Option<UsageTone>) -> rune::Color {
    let c = &t.colors;
    match tone {
        Some(UsageTone::Normal) => c.primary,
        Some(UsageTone::Warning) => c.warning,
        Some(UsageTone::Critical) => c.destructive,
        None => c.muted_foreground.alpha(0.6),
    }
}

/// Compute the current Rail footer trigger reading across the activated rows.
pub(crate) fn trigger_for(s: &State) -> TriggerSummary {
    let summaries: Vec<(&'static str, Option<Meter>)> = QuotaTarget::ALL
        .iter()
        .filter(|target| target.activated(s))
        .map(|&target| {
            let (active, _) = target.summarize(target.group(s));
            (target.heading(), active.and_then(|a| a.primary))
        })
        .collect();
    let refs: Vec<(&'static str, Option<&Meter>)> = summaries
        .iter()
        .map(|(name, m)| (*name, m.as_ref()))
        .collect();
    quota::trigger_summary(&refs, s.quota_popover.mode)
}

/// The Rail footer quota trigger button, placed directly after Shortcuts.
pub(crate) fn trigger_button(s: &State, t: &'static Tokens, collapsed: bool) -> El {
    let c = &t.colors;
    let open = s.overlays.is_open(KEY);
    let trig = trigger_for(s);
    let ring = el()
        .key("quota-ring")
        .size(14.0, 14.0)
        .shrink()
        .radius(7.0)
        .border(1.75, ring_color(t, trig.tone))
        .a11y_hidden();

    let mut btn = row()
        .key("rail-quota")
        .role("button")
        .label("Usage and quota")
        .help("Usage & quota")
        .expanded(open)
        .h(28.0)
        .radius(8.0)
        .items_center()
        .justify_center()
        .focusable(true)
        .focus_ring(2.0, 0.0, c.focus_ring)
        .hover(c.foreground.alpha(0.03))
        .on_press(|s: &mut State| s.toggle_quota_popover());

    if open {
        btn = ui::paint::shadows(btn.fill(c.keycap_fill), &t.shadows.keycap_shadow);
    }

    if collapsed {
        btn.w(28.0).child(ring)
    } else {
        let mut pill = btn.px(7.0).gap(5.0).child(ring);
        if let Some(pct) = trig.percent {
            let ink = match trig.tone {
                Some(UsageTone::Critical) => c.destructive,
                Some(UsageTone::Warning) => c.warning,
                _ if open => c.foreground,
                _ => c.secondary_foreground,
            };
            pill = pill.child(
                text(format!("{pct}%"))
                    .font(sans(12.0, 500.0, 16.0))
                    .color(ink)
                    .single_line(),
            );
        }
        pill
    }
}

fn earliest_reset(active: Option<&AccountSummary>, now: f64) -> Option<String> {
    let account = active?;
    let mut best_ms: Option<f64> = None;
    for m in &account.meters {
        let Some(ms) = m.resets_at.as_deref().and_then(crate::git_history::parse_iso) else {
            continue;
        };
        if best_ms.is_none_or(|b| ms < b) {
            best_ms = Some(ms);
        }
    }
    quota::sentence_reset(best_ms, now)
}

fn provider_row(
    s: &State,
    t: &'static Tokens,
    p: QuotaTarget,
    use_drilldown: bool,
    now: f64,
) -> El {
    let c = &t.colors;
    let g = p.group(s);
    let (active, _saved) = p.summarize(g);
    let mode = s.quota_popover.mode;
    let density = s.quota_popover.density;
    let is_active = !use_drilldown && s.quota_popover.hovered == Some(p);
    let status = quota::provider_status_label(g.loading, g.error.is_some(), active.as_ref());
    let reset = earliest_reset(active.as_ref(), now);

    let mut base = col()
        .key(format!("quota-row-{}", p.id()))
        .role("button")
        .label(p.heading())
        .expanded(is_active)
        .w_full()
        .px(8.0)
        .py(if density == Density::Compact { 6.0 } else { 8.0 })
        .radius(8.0)
        .focusable(true)
        .focus_ring(2.0, 0.0, c.focus_ring)
        .hover(c.foreground.alpha(0.06))
        .on_hover_change(move |s: &mut State, on: bool, _tx: &mut Tx| {
            if !use_drilldown && on {
                s.quota_popover.hovered = Some(p);
            }
        })
        .on_press(move |s: &mut State| {
            if use_drilldown {
                s.quota_popover.drilldown = Some(p);
            } else {
                s.quota_popover.hovered = Some(p);
            }
        });

    if is_active {
        base = base.fill(c.foreground.alpha(0.06));
    }

    if density == Density::Compact {
        let primary = active.as_ref().and_then(|a| a.primary.as_ref());
        let mut line = row()
            .w_full()
            .min_h(20.0)
            .gap(8.0)
            .items_center()
            .child(provider_tile(s, t, p))
            .child(
                text(p.heading())
                    .font(sans(12.0, 500.0, 16.0))
                    .color(c.foreground)
                    .single_line()
                    .truncate()
                    .min_w(0.0)
                    .grow(1.0),
            );
        if let Some(m) = primary {
            let tone = rules::usage_tone(m.percent);
            let shown = quota::display_percent(m.percent, mode);
            line = line
                .child(quota_bar(t, format!("compact-bar-{}", p.id()), m, mode, Some(52.0)))
                .child(
                    text(format!("{shown}%"))
                        .font(sans(12.0, 500.0, 16.0))
                        .color(percent_color(t, tone))
                        .single_line(),
                );
        } else {
            line = line.child(
                text(status)
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground)
                    .single_line(),
            );
        }
        line = line.child(icon(glyph("ChevronRight"), 13.0).color(c.muted_foreground).a11y_hidden());
        return base.child(line);
    }

    let sub = reset.unwrap_or_else(|| status.to_owned());
    let header_line = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .child(provider_tile(s, t, p))
        .child(
            text(p.heading())
                .font(sans(12.0, 500.0, 16.0))
                .color(c.foreground)
                .single_line(),
        )
        .child(
            text(sub)
                .font(sans(12.0, 400.0, 16.0))
                .color(c.muted_foreground)
                .single_line()
                .truncate()
                .min_w(0.0)
                .grow(1.0),
        )
        .child(icon(glyph("ChevronRight"), 13.0).color(c.muted_foreground).a11y_hidden());

    base = base.child(header_line);

    if let Some(ref account) = active
        && !account.meters.is_empty()
    {
        let mut grid = col().w_full().pl(28.0).pr(16.0).mt(8.0).gap(8.0);
        let shown: Vec<&Meter> = account.meters.iter().take(MAX_L1_WINDOWS).collect();
        for pair in shown.chunks(2) {
            let mut grid_row = row().w_full().gap(12.0);
            for (idx, m) in pair.iter().enumerate() {
                let tone = rules::usage_tone(m.percent);
                let pct = quota::display_percent(m.percent, mode);
                let cell = col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(4.0)
                    .child(
                        row()
                            .w_full()
                            .gap(6.0)
                            .items_center()
                            .child(
                                text(p.short_label(&m.label))
                                    .font(sans(12.0, 400.0, 16.0))
                                    .color(c.muted_foreground)
                                    .single_line()
                                    .truncate()
                                    .min_w(0.0)
                                    .grow(1.0),
                            )
                            .child(
                                text(format!("{pct}%"))
                                    .font(sans(12.0, 500.0, 16.0))
                                    .color(percent_color(t, tone))
                                    .single_line(),
                            ),
                    )
                    .child(quota_bar(t, format!("l1-bar-{}-{idx}", p.id()), m, mode, None));
                grid_row = grid_row.child(cell);
            }
            if pair.len() == 1 {
                grid_row = grid_row.child(el().grow(1.0).min_w(0.0));
            }
            grid = grid.child(grid_row);
        }
        base = base.child(grid);
    }

    base
}

/// Mount the Level-1 quota popover and (on desktop) its bottom-aligned Level-2 flyout.
pub fn build(s: &State, t: &'static Tokens, phone: bool, window: (f32, f32), layer: &mut Vec<El>) {
    if !s.overlays.is_open(KEY) {
        return;
    }
    let c = &t.colors;
    let now = crate::editor_host::epoch_ms();
    let use_drilldown = phone || window.0 <= NARROW_MAX_WIDTH;
    let refreshing = QuotaTarget::ALL.iter().any(|&p| p.group(s).refreshing);
    let mode = s.quota_popover.mode;
    let density = s.quota_popover.density;

    let l1_panel = if let Some(drill) = s.quota_popover.drilldown.filter(|_| use_drilldown) {
        overlay_surface(t, "quota-popover-l1")
            .role("dialog")
            .label("Usage and quota")
            .child(flyout::flyout_body(s, t, drill, true, now))
    } else {
        let refresh_btn = if refreshing {
            row()
                .key("quota-refresh-all")
                .size(20.0, 20.0)
                .center()
                .child(Spinner::new().size(12.0).decorative().build(c.muted_foreground, false))
        } else {
            ui::quiet_icon_button(t, glyph("RefreshCw"), "Refresh all usage", 20.0, 12.0)
                .key("quota-refresh-all")
                .on_press(|s: &mut State| s.quota_refresh_all())
        };

        let header = row()
            .w_full()
            .px(12.0)
            .pt(10.0)
            .pb(8.0)
            .gap(8.0)
            .items_center()
            .child(
                row()
                    .min_w(0.0)
                    .grow(1.0)
                    .gap(6.0)
                    .items_center()
                    .child(
                        text("Usage")
                            .font(sans(12.0, 500.0, 16.0))
                            .color(c.foreground)
                            .single_line(),
                    )
                    .child(
                        text("·")
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.muted_foreground)
                            .a11y_hidden(),
                    )
                    .child(
                        text("All agents")
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.muted_foreground)
                            .single_line(),
                    )
                    .child(refresh_btn),
            )
            .child(
                row()
                    .key("quota-mode-toggle")
                    .role("button")
                    .label(if mode == DisplayMode::Remaining {
                        "Switch to used percentage"
                    } else {
                        "Switch to remaining percentage"
                    })
                    .h(24.0)
                    .px(6.0)
                    .gap(4.0)
                    .radius(6.0)
                    .items_center()
                    .hover(c.foreground.alpha(0.06))
                    .focusable(true)
                    .focus_ring(2.0, 0.0, c.focus_ring)
                    .child(
                        text(mode.label())
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.secondary_foreground)
                            .single_line(),
                    )
                    .child(icon(glyph("ChevronsDownUp"), 11.0).color(c.muted_foreground).a11y_hidden())
                    .on_press(|s: &mut State| s.quota_toggle_mode()),
            );

        let segmented = el().w_full().px(8.0).pb(8.0).child(
            Segmented::new("Usage detail level", &["Detailed", "Compact"], density.index())
                .build(t, "quota-density", false, |s: &mut State, idx| {
                    s.quota_set_density(Density::from_index(idx));
                })
                .w_full(),
        );

        let mut list = col().w_full().padding(4.0).gap(2.0);
        for p in QuotaTarget::ALL {
            if !p.activated(s) {
                continue;
            }
            list = list.child(provider_row(s, t, p, use_drilldown, now));
        }

        let manage = el().w_full().padding(4.0).child(
            row()
                .key("quota-manage-accounts")
                .role("button")
                .label("Manage accounts…")
                .w_full()
                .min_h(32.0)
                .px(8.0)
                .py(6.0)
                .radius(8.0)
                .items_center()
                .hover(c.foreground.alpha(0.06))
                .focusable(true)
                .focus_ring(2.0, 0.0, c.focus_ring)
                .child(
                    text("Manage accounts…")
                        .font(sans(12.0, 400.0, 16.0))
                        .color(c.secondary_foreground)
                        .grow(1.0),
                )
                .child(icon(glyph("ChevronRight"), 13.0).color(c.muted_foreground).a11y_hidden())
                .on_press(|s: &mut State| s.quota_manage_accounts()),
        );

        overlay_surface(t, "quota-popover-l1")
            .role("dialog")
            .label("Usage and quota")
            .child(header)
            .child(segmented)
            .child(separator(t))
            .child(list)
            .child(separator(t))
            .child(manage)
    };

    let collapsed = !phone && !s.layout.record.rail_expanded;
    let l1_left = if use_drilldown {
        12.0
    } else if collapsed {
        COLLAPSED_RAIL + FLYOUT_GAP
    } else {
        12.0
    };
    let bottom = if use_drilldown {
        16.0
    } else if collapsed {
        12.0
    } else {
        52.0
    };

    // Transparent dismiss backdrop behind L1 and L2 so clicks inside either
    // panel stay open while clicks anywhere outside dismiss both.
    let scrim = el()
        .key("quota-popover-scrim")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .on_press(|s: &mut State| s.close(KEY));

    let placed_l1 = if use_drilldown {
        l1_panel.pin(Some(12.0), None, Some(12.0), Some(bottom))
    } else {
        l1_panel.pin(Some(l1_left), None, None, Some(bottom)).w(L1_WIDTH)
    };

    let mut container = el()
        .key("quota-popover-layer")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .child(scrim)
        .child(placed_l1);

    // Desktop Level-2 flyout: pinned with the exact same `bottom` inset as
    // Level-1 so their bottom edges stay strictly flush-aligned.
    if !use_drilldown
        && let Some(hovered) = s.quota_popover.hovered
    {
        let l2_left = l1_left + L1_WIDTH + FLYOUT_GAP;
        let l2_panel = overlay_surface(t, "quota-flyout-panel")
            .role("dialog")
            .label(format!("{} usage details", hovered.heading()))
            .child(flyout::flyout_body(s, t, hovered, false, now))
            .pin(Some(l2_left), None, None, Some(bottom))
            .w(L2_WIDTH);
        container = container.child(l2_panel);
    }

    layer.push(container);
}

impl State {
    pub fn toggle_quota_popover(&mut self) {
        if self.overlays.is_open(KEY) {
            self.close(KEY);
        } else {
            self.open_quota_popover();
        }
    }

    pub fn open_quota_popover(&mut self) {
        log::info!("[quota] open popover");
        self.quota_popover.hovered = None;
        self.quota_popover.drilldown = None;
        self.overlays.open(KEY);
        self.accounts_opened();
    }

    pub(crate) fn quota_popover_closed(&mut self) {
        self.quota_popover.hovered = None;
        self.quota_popover.drilldown = None;
    }

    pub fn quota_toggle_mode(&mut self) {
        self.quota_popover.mode = self.quota_popover.mode.toggle();
        log::info!("[quota] mode={:?}", self.quota_popover.mode);
    }

    pub fn quota_set_density(&mut self, density: Density) {
        self.quota_popover.density = density;
        log::info!("[quota] density={density:?}");
    }

    pub fn quota_refresh_all(&mut self) {
        log::info!("[quota] refresh all providers (force=true)");
        for p in QuotaTarget::ALL {
            p.refresh_usage(self, true);
        }
    }

    pub fn quota_refresh_provider(&mut self, p: QuotaTarget) {
        log::info!("[quota] refresh provider={} (force=true)", p.id());
        p.refresh_usage(self, true);
    }

    pub fn quota_manage_accounts(&mut self) {
        log::info!("[quota] manage accounts");
        self.close(KEY);
        self.open_settings(Some(ACCOUNTS_PAGE));
    }
}

#[cfg(test)]
mod tests;
