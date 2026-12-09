//! Level-2 provider detail flyout for the Rail quota popover (`QuotaFlyoutPanel.tsx`):
//! header with provider tile, plan badge, relative freshness and refresh trigger,
//! recessed active-account meter card, saved accounts section, and Manage accounts
//! footer.

use model::settings::accounts::{self as rules, Provider, UsageTone};
use model::settings::quota::{self, AccountSummary, DisplayMode};
use rune::{El, col, el, icon, row, text};
use theme::Tokens;
use ui::base::spinner::Spinner;
use ui::type_::sans;

use crate::State;
use crate::settings_accounts::{dot, percent_color};

use super::{glyph, provider_tile, quota_bar, separator};

fn oldest_checked(active: Option<&AccountSummary>, saved: &[AccountSummary]) -> Option<f64> {
    active
        .into_iter()
        .chain(saved.iter())
        .filter_map(|a| a.checked_at)
        .reduce(f64::min)
}

pub(super) fn flyout_body(
    s: &State,
    t: &'static Tokens,
    p: Provider,
    with_back: bool,
    now: f64,
) -> El {
    let c = &t.colors;
    let g = s.account_group(p);
    let (active, saved) = quota::summarize_accounts(p, g.snapshot.as_ref(), &g.usage, g.loading);
    let mode = s.quota_popover.mode;
    let status = quota::provider_status_label(g.loading, g.error.is_some(), active.as_ref());
    let checked = oldest_checked(active.as_ref(), &saved);

    let mut head_left = row().min_w(0.0).grow(1.0).gap(8.0).items_center();
    if with_back {
        head_left = head_left.child(
            row()
                .key("quota-back")
                .role("button")
                .label("Back to all agents")
                .size(24.0, 24.0)
                .center()
                .radius(6.0)
                .hover(c.foreground.alpha(0.06))
                .focusable(true)
                .focus_ring(2.0, 0.0, c.focus_ring)
                .child(icon(glyph("ChevronLeft"), 14.0).color(c.muted_foreground))
                .on_press(|s: &mut State| s.quota_popover.drilldown = None),
        );
    }
    head_left = head_left
        .child(provider_tile(s, t, p))
        .child(
            text(p.heading())
                .font(sans(12.0, 500.0, 16.0))
                .color(c.foreground)
                .single_line()
                .truncate()
                .min_w(0.0),
        );
    if let Some(plan) = active.as_ref().and_then(|a| a.plan.as_deref()) {
        head_left = head_left.child(
            text(plan.to_owned())
                .font(sans(10.0, 500.0, 12.0))
                .color(c.secondary_foreground)
                .px(6.0)
                .py(2.0)
                .radius(4.0)
                .fill(c.muted),
        );
    }

    let mut head_right = row().shrink().gap(6.0).items_center();
    if g.refreshing {
        head_right = head_right
            .child(Spinner::new().size(11.0).decorative().build(c.muted_foreground, false))
            .child(
                text("Updating…")
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground)
                    .single_line(),
            );
    } else if let Some(at) = checked {
        head_right = head_right.child(
            text(rules::format_checked(at, now))
                .font(sans(12.0, 400.0, 16.0))
                .color(c.muted_foreground)
                .single_line(),
        );
    }
    head_right = head_right.child(
        ui::quiet_icon_button(t, glyph("RefreshCw"), format!("Refresh {} usage", p.heading()), 20.0, 12.0)
            .key(format!("quota-refresh-{}", p.id()))
            .disabled(g.refreshing)
            .on_press(move |s: &mut State| s.quota_refresh_provider(p)),
    );

    let header = row()
        .w_full()
        .px(12.0)
        .pt(10.0)
        .pb(8.0)
        .gap(8.0)
        .items_center()
        .child(head_left)
        .child(head_right);

    let mut card = col()
        .w_full()
        .padding(10.0)
        .radius(8.0)
        .fill(c.card.alpha(0.8))
        .border(0.5, c.border)
        .gap(10.0);

    if let Some(ref account) = active {
        let mut who = row().min_w(0.0).grow(1.0).gap(6.0).items_center().child(
            text(account.name.clone())
                .font(sans(12.0, 500.0, 16.0))
                .color(c.foreground)
                .single_line()
                .truncate()
                .min_w(0.0),
        );
        if account.is_default && rules::shows_default_pill(&account.name) {
            who = who.child(
                text("Default")
                    .font(sans(10.0, 500.0, 12.0))
                    .color(c.secondary_foreground)
                    .px(6.0)
                    .py(2.0)
                    .radius(4.0)
                    .fill(c.muted),
            );
        }
        let mode_btn = row()
            .key("quota-l2-mode-toggle")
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
            .fill(c.foreground.alpha(0.04))
            .hover(c.foreground.alpha(0.08))
            .focusable(true)
            .focus_ring(2.0, 0.0, c.focus_ring)
            .child(
                text(mode.label())
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.secondary_foreground)
                    .single_line(),
            )
            .child(icon(glyph("ChevronsDownUp"), 11.0).color(c.muted_foreground).a11y_hidden())
            .on_press(|s: &mut State| s.quota_toggle_mode());

        card = card.child(row().w_full().gap(8.0).items_center().child(who).child(mode_btn));

        if account.meters.is_empty() {
            card = card.child(
                text(account.status_label)
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground),
            );
        } else {
            let mut meters_col = col().w_full().gap(10.0);
            for (idx, m) in account.meters.iter().enumerate() {
                let tone = rules::usage_tone(m.percent);
                let pct = quota::display_percent(m.percent, mode);
                let reset_ms = m.resets_at.as_deref().and_then(crate::git_history::parse_iso);
                let reset = quota::sentence_reset(reset_ms, now);
                let label_color = match tone {
                    UsageTone::Critical => c.destructive,
                    UsageTone::Warning => c.warning,
                    UsageTone::Normal => c.foreground,
                };
                let mut left = row().min_w(0.0).grow(1.0).gap(4.0).items_center().child(
                    text(quota::full_label(p, &m.label))
                        .font(sans(12.0, 500.0, 16.0))
                        .color(label_color)
                        .single_line()
                        .truncate()
                        .min_w(0.0),
                );
                if let Some(reset_str) = reset {
                    left = left.child(
                        text(format!("· {reset_str}"))
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.muted_foreground)
                            .single_line(),
                    );
                }
                let meter_row = col()
                    .w_full()
                    .gap(6.0)
                    .child(
                        row()
                            .w_full()
                            .gap(8.0)
                            .items_center()
                            .child(left)
                            .child(
                                text(format!("{pct}%"))
                                    .font(sans(12.0, 600.0, 16.0))
                                    .color(percent_color(t, tone))
                                    .single_line(),
                            ),
                    )
                    .child(quota_bar(t, format!("l2-bar-{}-{idx}", p.id()), m, mode, None));
                meters_col = meters_col.child(meter_row);
            }
            card = card.child(meters_col);
        }
    } else {
        card = card.child(
            text(status)
                .font(sans(12.0, 400.0, 16.0))
                .color(c.muted_foreground),
        );
    }

    let mut body = col()
        .key(format!("quota-flyout-{}", p.id()))
        .w_full()
        .child(header)
        .child(el().w_full().px(8.0).pb(8.0).child(card));

    if !saved.is_empty() {
        let mut section = col().w_full().px(4.0).pb(6.0).gap(2.0);
        section = section.child(
            row()
                .w_full()
                .px(8.0)
                .py(4.0)
                .gap(8.0)
                .items_center()
                .child(
                    text(format!("Saved {} accounts", p.heading()))
                        .font(sans(12.0, 400.0, 16.0))
                        .color(c.muted_foreground)
                        .single_line()
                        .truncate()
                        .min_w(0.0)
                        .grow(1.0),
                )
                .child(
                    text(mode.label())
                        .font(sans(12.0, 400.0, 16.0))
                        .color(c.muted_foreground)
                        .single_line(),
                )
                .child(
                    text("Reset")
                        .font(sans(12.0, 400.0, 16.0))
                        .color(c.muted_foreground)
                        .single_line(),
                ),
        );
        for account in &saved {
            let mut left = col().min_w(0.0).grow(1.0).gap(2.0).child(
                text(account.name.clone())
                    .font(sans(12.0, 500.0, 16.0))
                    .color(c.secondary_foreground)
                    .single_line()
                    .truncate()
                    .min_w(0.0),
            );
            if account.primary.is_none() {
                left = left.child(
                    text(account.status_label)
                        .font(sans(12.0, 400.0, 16.0))
                        .color(c.muted_foreground)
                        .single_line()
                        .truncate()
                        .min_w(0.0),
                );
            }
            let mut saved_row = row()
                .w_full()
                .min_h(32.0)
                .px(8.0)
                .py(6.0)
                .gap(8.0)
                .radius(6.0)
                .items_center()
                .hover(c.foreground.alpha(0.06))
                .child(dot(t, account.tone))
                .child(left);
            if let Some(ref primary) = account.primary {
                let tone = rules::usage_tone(primary.percent);
                let pct = quota::display_percent(primary.percent, mode);
                let reset_ms = primary.resets_at.as_deref().and_then(crate::git_history::parse_iso);
                let reset_str = quota::sentence_reset(reset_ms, now).unwrap_or_else(|| "—".into());
                saved_row = saved_row
                    .child(
                        text(format!("{pct}%"))
                            .font(sans(12.0, 500.0, 16.0))
                            .color(percent_color(t, tone))
                            .single_line(),
                    )
                    .child(
                        text(reset_str)
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.muted_foreground)
                            .single_line(),
                    );
            }
            section = section.child(saved_row);
        }
        body = body.child(section);
    }

    body.child(separator(t)).child(
        el().w_full().padding(4.0).child(
            row()
                .key("quota-l2-manage-accounts")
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
        ),
    )
}
