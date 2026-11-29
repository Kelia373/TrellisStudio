//! `SelectorPanelV2` popover and its composer trigger pill (`AgentModelSelector.tsx`,
//! `SelectorPanelV2.tsx`, `AgentTabStrip.tsx`).

use model::selector::{
    AgentGroup, AgentTab, PanelView, agent_tab_selected, entry_disable_reason, favorite_id,
    favorite_key, favorite_row_name,
};
use rune::{El, KeyEvent, Tx, col, el, icon, row, text, text_input};
use theme::Tokens;
use theme::icons as i;

use super::rows::{
    DenseRowArgs, agent_glyph, agent_row, busy_block, context_summary, dense_model_row, divider,
    hint_row, inset_divider, install_state, list_message, section_label, session_options,
    setup_view, sign_in_actions, status_actions,
};
use super::{SelectorAct, SelectorHooks, SelectorSpec};
use crate::overlay::{Placement, Popover};
use crate::type_::sans;
use crate::{Button, ButtonSize, ButtonVariant};

/// The composer's agent/model trigger pill, its `SelectorPanelV2` popover (or phone sheet
/// opener), and the cancel button when a mid-chat switch is armed.
pub fn selector_chip<S: 'static>(
    t: &'static Tokens,
    spec: &SelectorSpec<'_>,
    hooks: &SelectorHooks<S>,
    on_close: impl Fn(&mut S) + Clone + 'static,
    layer: &mut Vec<El>,
) -> El {
    let c = &t.colors;
    let ink = if spec.armed {
        c.foreground
    } else {
        c.muted_foreground
    };

    let trigger = if spec.phone_sheet {
        let on = hooks.act.clone();
        let mut pill = row()
            .key(format!("{}-agent", spec.key))
            .role("button")
            .label(spec.pill_aria.clone())
            .h(44.0)
            .my(-4.0)
            .pl(4.0)
            .pr(6.0)
            .gap(6.0)
            .items_center()
            .min_w(0.0)
            .radius(10.0)
            .hover(c.foreground.alpha(0.06))
            .disabled(spec.disabled)
            .child(agent_glyph(t, 14.0, false))
            .child(
                text(spec.pill_label.clone())
                    .font(sans(14.0, 400.0, 20.0))
                    .color(ink)
                    .single_line()
                    .truncate()
                    .min_w(0.0),
            );
        if !spec.armed
            && let Some(effort) = &spec.effort_name
        {
            pill = pill.child(
                text(effort.clone())
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground)
                    .single_line(),
            );
        }
        if !spec.disabled {
            pill = pill.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on(s, SelectorAct::OpenSheet, tx);
            });
        }
        pill
    } else {
        let on = hooks.act.clone();
        let next_open = !spec.open;
        let mut pill = row()
            .key(format!("{}-agent", spec.key))
            .role("button")
            .label(spec.pill_aria.clone())
            .h(28.0)
            .px(6.0)
            .gap(6.0)
            .items_center()
            .min_w(0.0)
            .max_w(240.0)
            .radius(8.0)
            .hover(c.foreground.alpha(0.06))
            .disabled(spec.disabled)
            .child(agent_glyph(t, 13.0, false))
            .child(
                text(spec.pill_label.clone())
                    .font(sans(12.0, 400.0, 16.0))
                    .color(ink)
                    .single_line()
                    .truncate()
                    .min_w(0.0),
            );
        if !spec.armed
            && let Some(effort) = &spec.effort_name
        {
            pill = pill.child(
                text(effort.clone())
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground)
                    .single_line(),
            );
        }
        if !spec.armed {
            pill = pill.child(icon(&i::CHEVRON_DOWN, 12.0).color(c.muted_foreground).a11y_hidden());
        }
        if !spec.disabled {
            pill = pill.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on(s, SelectorAct::Open(next_open), tx);
            });
        }
        Popover::new(format!("{}-agent-menu", spec.key), pill)
            .label("Agent and model selector")
            .width(300.0)
            .padding(0.0)
            .placement(Placement::TopEnd)
            .open(spec.open)
            .child(selector_panel(t, spec, hooks))
            .on_close(on_close)
            .build(t, layer)
    };

    if !spec.armed {
        return trigger;
    }
    let on_cancel = hooks.act.clone();
    let reach = if spec.touch { 11.0 } else { 0.0 };
    let cancel = row()
        .key(format!("{}-agent-switch-cancel", spec.key))
        .w(22.0 + 2.0 * reach)
        .h(22.0 + 2.0 * reach)
        .mx(-reach)
        .my(-reach)
        .center()
        .role("button")
        .label("Cancel agent switch")
        .child(
            row()
                .w(22.0)
                .h(22.0)
                .center()
                .radius(4.0)
                .hover(c.foreground.alpha(0.1))
                .child(icon(&i::X, 10.0).color(c.muted_foreground).a11y_hidden()),
        )
        .on_press_tx(move |s: &mut S, tx: &mut Tx| {
            on_cancel(s, SelectorAct::CancelSwitch, tx);
        });
    row()
        .gap(2.0)
        .items_center()
        .min_w(0.0)
        .child(trigger)
        .child(cancel)
}

/// The `SelectorPanelV2` surface: search bar, horizontal agent tab strip, scrollable body,
/// context summary, pinned current model row (when active model is not in list), footer
/// session options, and other-agent hint.
pub fn selector_panel<S: 'static>(
    t: &'static Tokens,
    spec: &SelectorSpec<'_>,
    hooks: &SelectorHooks<S>,
) -> El {
    let c = &t.colors;
    let p = &spec.projection;
    let key = &spec.key;

    let search_band = search_bar(t, spec, hooks);
    let tab_strip = tab_strip(t, spec, hooks);
    let body = panel_body(t, spec, hooks);

    let list = col()
        .key(format!("{key}-selector-list"))
        .w_full()
        .max_h(288.0)
        .px(if spec.touch { 12.0 } else { 4.0 })
        .py(4.0)
        .scroll(rune::ScrollSpec { stick_bottom: false })
        .child(body);

    let mut panel = col()
        .key(format!("{key}-selector-panel"))
        .w_full()
        .child(search_band);

    if let Some(tabs) = tab_strip {
        panel = panel.child(tabs);
    }
    panel = panel.child(list);

    if !p.searching
        && let Some(usage) = &spec.context_summary
    {
        panel = panel
            .child(divider(t))
            .child(context_summary(t, usage, spec.touch));
    }

    let active_shown = spec.model_value.as_deref().is_some_and(|mv| match &p.view {
        PanelView::Effective { catalog: Some(cat), .. } => {
            cat.options.iter().any(|m| m.value == mv)
        }
        PanelView::Search { own, .. } => own.iter().any(|m| m.value == mv),
        _ => false,
    });
    if p.own_footer && !active_shown && !spec.edit_sections.is_empty() {
        let pinned = col()
            .key(format!("{key}-selector-pinned"))
            .w_full()
            .px(if spec.touch { 12.0 } else { 4.0 })
            .pb(4.0)
            .child(section_label(t, "Current model"))
            .child(dense_model_row(
                t,
                DenseRowArgs {
                    key: format!("{key}-pinned-row"),
                    name: spec.pinned_name.clone(),
                    agent_name: None,
                    selected: true,
                    highlighted: false,
                    disabled: spec.disabled,
                    touch: spec.touch,
                    in_favorites: false,
                    favorite_key: None,
                    starred: false,
                    edit_sections: Some(&spec.edit_sections),
                    flyout_open: spec.open_flyout.as_deref() == Some("edit"),
                    pick_config: p.effective_id.clone(),
                    pick_model: spec.model_value.clone().unwrap_or_default(),
                    pick_values: None,
                },
                hooks,
            ));
        panel = panel.child(pinned);
    }

    if p.own_footer
        && let Some(opts) = session_options(
            t,
            key,
            &spec.rest_sections,
            spec.open_flyout.as_deref(),
            spec.disabled,
            spec.touch,
            hooks,
        )
    {
        panel = panel.child(opts);
    }

    if let Some(other) = &p.other_hint_tab {
        panel = panel.child(divider(t)).child(
            row()
                .w_full()
                .min_h(if spec.touch { 48.0 } else { 36.0 })
                .px(if spec.touch { 20.0 } else { 12.0 })
                .items_center()
                .child(
                    text(format!(
                        "Choose a model to set Thinking and Fast mode for {}.",
                        other.name
                    ))
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground)
                    .wrap(),
                ),
        );
    }

    panel
}

fn search_bar<S: 'static>(
    t: &'static Tokens,
    spec: &SelectorSpec<'_>,
    hooks: &SelectorHooks<S>,
) -> El {
    let c = &t.colors;
    let edit_access = hooks.search_edit.clone();
    let on_change = hooks.act.clone();
    let on_key = hooks.act.clone();
    let input = text_input(
        spec.search_edit,
        sans(if spec.touch { 16.0 } else { 12.0 }, 400.0, 16.0),
    )
    .key(format!("{}-selector-search", spec.key))
    .label("Search models and agents")
    .placeholder("Search models…", c.muted_foreground)
    .color(c.foreground)
    .w_full()
    .on_edit(rune::edit_access(move |s: &mut S| edit_access(s)))
    .on_input_change(move |s: &mut S, tx: &mut Tx| {
        on_change(s, SelectorAct::SearchChanged, tx);
    })
    .on_input_key(move |s: &mut S, k: &KeyEvent, tx: &mut Tx| {
        if matches!(
            k.key,
            rune::Key::Enter | rune::Key::ArrowDown | rune::Key::ArrowUp | rune::Key::Escape
        ) {
            on_key(s, SelectorAct::SearchKey(k.clone()), tx);
            return true;
        }
        false
    });

    let mut bar = row()
        .key(format!("{}-selector-search-band", spec.key))
        .w_full()
        .h(if spec.touch { 48.0 } else { 36.0 })
        .px(if spec.touch { 20.0 } else { 12.0 })
        .gap(8.0)
        .items_center()
        .border_sides([0.0, 0.0, 0.5, 0.0], c.border)
        .child(
            icon(&i::SEARCH, if spec.touch { 16.0 } else { 14.0 })
                .color(c.muted_foreground)
                .a11y_hidden(),
        )
        .child(col().grow(1.0).min_w(0.0).child(input));

    if let PanelView::Search { count, .. } = &spec.projection.view {
        bar = bar.child(
            text(count.to_string())
                .font(sans(12.0, 400.0, 16.0))
                .color(c.muted_foreground),
        );
    }
    bar
}

fn tab_strip<S: 'static>(
    t: &'static Tokens,
    spec: &SelectorSpec<'_>,
    hooks: &SelectorHooks<S>,
) -> Option<El> {
    let p = &spec.projection;
    let has_more = !p.tabs.overflow.is_empty();
    let count = p.tabs.visible.len() + usize::from(has_more);
    if p.searching || (count <= 1 && !has_more) {
        return None;
    }
    let c = &t.colors;
    let tab_w = if spec.touch { 44.0 } else { 36.0 };
    let tab_h = if spec.touch { 44.0 } else { 32.0 };
    let mut strip = row()
        .key(format!("{}-selector-tabs", spec.key))
        .role("tablist")
        .label("Agents")
        .w_full()
        .px(if spec.touch { 12.0 } else { 4.0 })
        .items_center()
        .border_sides([0.0, 0.0, 0.5, 0.0], c.border);

    for tab in &p.tabs.visible {
        let selected = !p.showing_more && agent_tab_selected(tab, p.view_id.as_deref());
        let on = hooks.act.clone();
        let cid = tab.config_id.clone();
        let mut btn = col()
            .key(format!("{}-tab-{}", spec.key, tab.config_id))
            .role("tab")
            .label(tab.name.clone())
            .w(tab_w)
            .h(tab_h)
            .items_center()
            .justify_center()
            .radius(6.0)
            .hover(c.foreground.alpha(0.06))
            .focusable(!spec.disabled)
            .disabled(spec.disabled)
            .child(agent_glyph(t, 15.0, selected));
        if selected {
            btn = btn.child(
                el().key("indicator")
                    .w(tab_w - 16.0)
                    .h(2.0)
                    .radius(1.0)
                    .fill(c.foreground)
                    .pin(None, Some(0.0), None, None),
            );
        }
        if !spec.disabled {
            btn = btn.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on(s, SelectorAct::SelectTab(cid.clone()), tx);
            });
        }
        strip = strip.child(btn);
    }

    if has_more {
        let selected = p.showing_more || p.view_in_overflow;
        let on = hooks.act.clone();
        let mut more_btn = col()
            .key(format!("{}-tab-more", spec.key))
            .role("tab")
            .label("More agents")
            .w(tab_w)
            .h(tab_h)
            .items_center()
            .justify_center()
            .radius(6.0)
            .hover(c.foreground.alpha(0.06))
            .focusable(!spec.disabled)
            .disabled(spec.disabled)
            .child(
                icon(&i::MORE_HORIZONTAL, 16.0)
                    .color(if selected {
                        c.foreground
                    } else {
                        c.muted_foreground
                    })
                    .a11y_hidden(),
            );
        if selected {
            more_btn = more_btn.child(
                el().key("indicator")
                    .w(tab_w - 16.0)
                    .h(2.0)
                    .radius(1.0)
                    .fill(c.foreground)
                    .pin(None, Some(0.0), None, None),
            );
        }
        if !spec.disabled {
            more_btn = more_btn.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on(s, SelectorAct::ShowMore, tx);
            });
        }
        strip = strip.child(el().grow(1.0)).child(more_btn);
    }

    Some(strip)
}

fn tab_of<'a>(all: &'a [AgentTab], config_id: Option<&str>) -> Option<&'a AgentTab> {
    let cid = config_id?;
    all.iter()
        .find(|t| t.config_id == cid)
        .or_else(|| all.iter().find(|t| agent_tab_selected(t, Some(cid))))
}

fn name_of(all: &[AgentTab], config_id: Option<&str>) -> String {
    tab_of(all, config_id)
        .map(|t| t.name.clone())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "this agent".to_owned())
}

fn panel_body<S: 'static>(
    t: &'static Tokens,
    spec: &SelectorSpec<'_>,
    hooks: &SelectorHooks<S>,
) -> El {
    let key = &spec.key;
    if let Some(setup) = &spec.setup {
        return setup_view(t, key, setup, spec.disabled, spec.touch, hooks);
    }

    let p = &spec.projection;
    let mut out = col().w_full().gap(1.0);

    let agent_row_el = |tab: &AgentTab,
                        row_key: String,
                        badge: Option<&str>,
                        highlighted: bool,
                        clear_query: bool|
     -> El {
        let on = hooks.act.clone();
        let cid = tab.config_id.clone();
        let is_setup = spec.not_set_up.contains(&tab.config_id);
        agent_row(
            t,
            row_key,
            tab,
            badge,
            highlighted,
            spec.disabled,
            spec.touch,
            move |s: &mut S, tx: &mut Tx| {
                let _ = clear_query;
                if is_setup {
                    on(s, SelectorAct::OpenSetup(cid.clone()), tx);
                } else {
                    on(s, SelectorAct::SelectTab(cid.clone()), tx);
                }
            },
        )
    };

    match &p.view {
        PanelView::Search {
            own,
            others,
            agents,
            count,
        } => {
            if *count == 0 {
                return list_message(
                    t,
                    "No models or agents match.".to_owned(),
                    Some("Try another name."),
                    false,
                );
            }
            let mut idx = 0usize;
            for model in own {
                let selected = spec.model_value.as_deref() == Some(model.value.as_str());
                let fk = p
                    .effective_id
                    .as_ref()
                    .map(|cid| (cid.clone(), model.value.clone(), None));
                let starred = fk.as_ref().is_some_and(|(cid, mid, opts)| {
                    spec.starred_ids
                        .contains(&favorite_id(&favorite_key(cid.clone(), mid.clone(), opts.clone())))
                });
                out = out.child(dense_model_row(
                    t,
                    DenseRowArgs {
                        key: format!("{key}-search-own-{}", model.value),
                        name: model.name.clone(),
                        agent_name: None,
                        selected,
                        highlighted: idx == spec.highlight,
                        disabled: spec.disabled,
                        touch: spec.touch,
                        in_favorites: false,
                        favorite_key: fk,
                        starred,
                        edit_sections: selected.then_some(spec.edit_sections.as_slice()),
                        flyout_open: selected && spec.open_flyout.as_deref() == Some("edit"),
                        pick_config: p.effective_id.clone(),
                        pick_model: model.value.clone(),
                        pick_values: None,
                    },
                    hooks,
                ));
                idx += 1;
            }
            for hit in others {
                let agent_name = tab_of(&p.all_tabs, Some(&hit.config_id)).map(|t| t.name.clone());
                let fk = Some((hit.config_id.clone(), hit.model.value.clone(), None));
                let starred = spec.starred_ids.contains(&favorite_id(&favorite_key(
                    hit.config_id.clone(),
                    hit.model.value.clone(),
                    None,
                )));
                out = out.child(dense_model_row(
                    t,
                    DenseRowArgs {
                        key: format!("{key}-search-other-{}-{}", hit.config_id, hit.model.value),
                        name: hit.model.name.clone(),
                        agent_name,
                        selected: false,
                        highlighted: idx == spec.highlight,
                        disabled: spec.disabled,
                        touch: spec.touch,
                        in_favorites: false,
                        favorite_key: fk,
                        starred,
                        edit_sections: None,
                        flyout_open: false,
                        pick_config: Some(hit.config_id.clone()),
                        pick_model: hit.model.value.clone(),
                        pick_values: None,
                    },
                    hooks,
                ));
                idx += 1;
            }
            for tab in agents {
                let badge = spec.badges.get(&tab.config_id).map(String::as_str);
                out = out.child(agent_row_el(
                    tab,
                    format!("{key}-search-agent-{}", tab.config_id),
                    badge,
                    idx == spec.highlight,
                    true,
                ));
                idx += 1;
            }
        }
        PanelView::More { groups } => {
            for (g_idx, group) in groups.iter().enumerate() {
                if g_idx > 0 {
                    out = out.child(inset_divider(t));
                }
                if group.group != AgentGroup::Ready {
                    out = out.child(section_label(t, group.label.clone()));
                }
                for tab in &group.tabs {
                    let badge = if group.group == AgentGroup::Setup {
                        None
                    } else {
                        spec.badges.get(&tab.config_id).map(String::as_str)
                    };
                    out = out.child(agent_row_el(
                        tab,
                        format!("{key}-more-{}", tab.config_id),
                        badge,
                        false,
                        false,
                    ));
                }
            }
        }
        PanelView::Install {
            tab,
            entry,
            installing,
            install_blocked,
            can_install,
        } => {
            return install_state(
                t,
                key,
                tab,
                entry.id.clone(),
                entry_disable_reason(entry),
                *installing,
                *install_blocked,
                *can_install,
                hooks,
            );
        }
        PanelView::Effective {
            catalog,
            favorites,
            stale,
        } => {
            if let Some(cat) = catalog {
                if !favorites.is_empty() {
                    out = out.child(section_label(t, "Favorites"));
                    for fav in favorites {
                        let same_eff = p.effective_id.as_deref() == Some(fav.config_id.as_str());
                        let agent_name = (!same_eff)
                            .then(|| tab_of(&p.all_tabs, Some(&fav.config_id)).map(|t| t.name.clone()))
                            .flatten();
                        let selected = fav.active;
                        out = out.child(dense_model_row(
                            t,
                            DenseRowArgs {
                                key: format!("{key}-fav-{}", favorite_id(&fav.favorite)),
                                name: favorite_row_name(&fav.model.name, fav.label.as_deref()),
                                agent_name,
                                selected,
                                highlighted: false,
                                disabled: spec.disabled,
                                touch: spec.touch,
                                in_favorites: true,
                                favorite_key: Some((
                                    fav.favorite.config_id.clone(),
                                    fav.favorite.model_id.clone(),
                                    fav.favorite.options.clone(),
                                )),
                                starred: true,
                                edit_sections: (same_eff && selected)
                                    .then_some(spec.edit_sections.as_slice()),
                                flyout_open: same_eff
                                    && selected
                                    && spec.open_flyout.as_deref() == Some("edit"),
                                pick_config: Some(fav.config_id.clone()),
                                pick_model: fav.model.value.clone(),
                                pick_values: fav.favorite.options.clone(),
                            },
                            hooks,
                        ));
                    }
                    let heading = p
                        .view_tab
                        .as_ref()
                        .map_or_else(|| "Models".to_owned(), |tab| tab.name.clone());
                    out = out.child(section_label(t, heading));
                }
                for model in &cat.options {
                    let selected = spec.model_value.as_deref() == Some(model.value.as_str());
                    let fk = p
                        .effective_id
                        .as_ref()
                        .map(|cid| (cid.clone(), model.value.clone(), None));
                    let starred = fk.as_ref().is_some_and(|(cid, mid, opts)| {
                        spec.starred_ids.contains(&favorite_id(&favorite_key(
                            cid.clone(),
                            mid.clone(),
                            opts.clone(),
                        )))
                    });
                    out = out.child(dense_model_row(
                        t,
                        DenseRowArgs {
                            key: format!("{key}-model-{}", model.value),
                            name: model.name.clone(),
                            agent_name: None,
                            selected,
                            highlighted: false,
                            disabled: spec.disabled,
                            touch: spec.touch,
                            in_favorites: false,
                            favorite_key: fk,
                            starred,
                            edit_sections: selected.then_some(spec.edit_sections.as_slice()),
                            flyout_open: selected && spec.open_flyout.as_deref() == Some("edit"),
                            pick_config: p.effective_id.clone(),
                            pick_model: model.value.clone(),
                            pick_values: None,
                        },
                        hooks,
                    ));
                }
                if let Some(st) = stale
                    && let Some(err) = &st.error
                {
                    out = out.child(status_actions(
                        t,
                        key,
                        format!("{}. These models are from the last session.", err.label),
                        Some(&err.detail),
                        st,
                        true,
                        hooks,
                    ));
                }
            } else {
                out = out.child(list_message(
                    t,
                    "This agent gives no model choice.".to_owned(),
                    spec.capabilities.as_deref(),
                    false,
                ));
            }
        }
        PanelView::Current { catalog } => {
            if let Some(cat) = catalog {
                for model in &cat.options {
                    let fk = p
                        .view_id
                        .as_ref()
                        .map(|cid| (cid.clone(), model.value.clone(), None));
                    let starred = fk.as_ref().is_some_and(|(cid, mid, opts)| {
                        spec.starred_ids.contains(&favorite_id(&favorite_key(
                            cid.clone(),
                            mid.clone(),
                            opts.clone(),
                        )))
                    });
                    out = out.child(dense_model_row(
                        t,
                        DenseRowArgs {
                            key: format!("{key}-cur-{}", model.value),
                            name: model.name.clone(),
                            agent_name: None,
                            selected: false,
                            highlighted: false,
                            disabled: spec.disabled,
                            touch: spec.touch,
                            in_favorites: false,
                            favorite_key: fk,
                            starred,
                            edit_sections: None,
                            flyout_open: false,
                            pick_config: p.view_id.clone(),
                            pick_model: model.value.clone(),
                            pick_values: None,
                        },
                        hooks,
                    ));
                }
            } else {
                out = out.child(list_message(
                    t,
                    format!("{} gives no model choice.", name_of(&p.all_tabs, p.view_id.as_deref())),
                    spec.capabilities.as_deref(),
                    false,
                ));
            }
            out = out.child(hint_row(
                t,
                format!(
                    "Keeps {} and cancels the switch to {}.",
                    name_of(&p.all_tabs, p.view_id.as_deref()),
                    name_of(&p.all_tabs, p.effective_id.as_deref())
                ),
            ));
        }
        PanelView::Other {
            catalog,
            confirming,
        } => {
            for model in &catalog.options {
                let fk = p
                    .view_id
                    .as_ref()
                    .map(|cid| (cid.clone(), model.value.clone(), None));
                let starred = fk.as_ref().is_some_and(|(cid, mid, opts)| {
                    spec.starred_ids.contains(&favorite_id(&favorite_key(
                        cid.clone(),
                        mid.clone(),
                        opts.clone(),
                    )))
                });
                out = out.child(dense_model_row(
                    t,
                    DenseRowArgs {
                        key: format!("{key}-other-{}", model.value),
                        name: model.name.clone(),
                        agent_name: None,
                        selected: false,
                        highlighted: false,
                        disabled: spec.disabled,
                        touch: spec.touch,
                        in_favorites: false,
                        favorite_key: fk,
                        starred,
                        edit_sections: None,
                        flyout_open: false,
                        pick_config: p.view_id.clone(),
                        pick_model: model.value.clone(),
                        pick_values: None,
                    },
                    hooks,
                ));
            }
            if *confirming {
                out = out.child(busy_block(
                    t,
                    key,
                    &spec.current_agent_name,
                    spec.turn_busy,
                    hooks,
                ));
            } else {
                let target = name_of(&p.all_tabs, p.view_id.as_deref());
                let words = if spec.empty_chat {
                    format!("Starts this chat on {target}.")
                } else {
                    format!("Switches to {target} on the next send.")
                };
                out = out.child(hint_row(t, words));
            }
        }
        PanelView::Error {
            title,
            detail,
            status,
            can_retry,
            ..
        } => {
            if let Some(st) = status {
                out = out.child(status_actions(
                    t,
                    key,
                    title.clone(),
                    detail.as_deref(),
                    st,
                    false,
                    hooks,
                ));
            } else {
                out = out.child(list_message(t, title.clone(), detail.as_deref(), false));
                if let Some(sign) = &spec.other_sign_in {
                    out = out.child(col().w_full().px(4.0).pb(4.0).child(sign_in_actions(
                        t,
                        &format!("{key}-other"),
                        sign,
                        spec.disabled,
                        SelectorAct::RetryModels,
                        hooks,
                    )));
                } else if *can_retry {
                    let on = hooks.act.clone();
                    out = out.child(
                        row().w_full().px(4.0).pb(4.0).child(
                            Button::new("Try again")
                                .variant(ButtonVariant::Secondary)
                                .size(ButtonSize::Xs)
                                .build(t)
                                .key(format!("{key}-retry"))
                                .w_full()
                                .on_press_tx(move |s: &mut S, tx: &mut Tx| {
                                    on(s, SelectorAct::RetryModels, tx);
                                }),
                        ),
                    );
                }
            }
        }
        PanelView::Loading { title } => {
            out = out.child(list_message(t, title.clone(), None, true));
        }
    }

    out
}
