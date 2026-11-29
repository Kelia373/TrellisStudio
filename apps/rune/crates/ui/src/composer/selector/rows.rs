//! Rows, option flyouts, status blocks, agent setup and sign-in widgets for the
//! desktop `SelectorPanelV2` (`DenseModelRow.tsx`, `SelectorRows.tsx`,
//! `SelectorOptionRows.tsx`, `PanelAgentSetup.tsx`, `SignInActions.tsx`).

use std::collections::BTreeMap;

use model::selector::{
    AgentTab, ChoiceSection, ModelStatus, SetupPhase, edit_button_accessible_name,
    row_accessible_name, sections_label, thinking_label,
};
use rune::{El, Tx, col, el, icon, row, text, text_input};
use theme::Tokens;
use theme::icons as i;

use super::{ContextSummaryView, SelectorAct, SelectorHooks, SetupView, SignInView};
use crate::base::switch::{Switch, SwitchSize};
use crate::composer::controls::token_count;
use crate::type_::sans;
use crate::{Button, ButtonSize, ButtonVariant, Spinner};

pub(super) fn section_label(t: &Tokens, label: impl Into<String>) -> El {
    let label = label.into();
    row()
        .w_full()
        .h(28.0)
        .px(8.0)
        .items_center()
        .child(
            text(label)
                .font(sans(11.0, 500.0, 14.0))
                .color(t.colors.muted_foreground)
                .single_line()
                .truncate(),
        )
}

pub(super) fn divider(t: &Tokens) -> El {
    el().w_full().h(0.5).fill(t.colors.border)
}

pub(super) fn inset_divider(t: &Tokens) -> El {
    el().mx(8.0).my(4.0).h(0.5).fill(t.colors.border)
}

/// Placeholder agent glyph; swapped to `ui::agent_icon` once `rune/agent-logos` merges.
pub(super) fn agent_glyph(t: &Tokens, size: f32, active: bool) -> El {
    let color = if active {
        t.colors.foreground
    } else {
        t.colors.muted_foreground
    };
    icon(&i::BOT, size).color(color).a11y_hidden()
}

/// Parameters for one [`dense_model_row`].
pub(super) struct DenseRowArgs<'a> {
    pub key: String,
    pub name: String,
    pub agent_name: Option<String>,
    pub selected: bool,
    pub highlighted: bool,
    pub disabled: bool,
    pub touch: bool,
    pub in_favorites: bool,
    pub favorite_key: Option<(String, String, Option<BTreeMap<String, String>>)>,
    pub starred: bool,
    pub edit_sections: Option<&'a [ChoiceSection]>,
    pub flyout_open: bool,
    pub pick_config: Option<String>,
    pub pick_model: String,
    pub pick_values: Option<BTreeMap<String, String>>,
}

/// `DenseModelRow`: 28px (44px touch) model row with agent glyph, name, star toggle,
/// and inline Edit button + expandable flyout for Thinking / Context / Fast mode.
pub(super) fn dense_model_row<S: 'static>(
    t: &'static Tokens,
    args: DenseRowArgs<'_>,
    hooks: &SelectorHooks<S>,
) -> El {
    let c = &t.colors;
    let h = if args.touch { 44.0 } else { 28.0 };
    let label = row_accessible_name(&args.name, args.agent_name.as_deref());
    let editable = args.edit_sections.is_some_and(|s| !s.is_empty());
    let thinking = args.edit_sections.and_then(thinking_label);

    let on_pick = hooks.act.clone();
    let pick_act = SelectorAct::PickModel {
        config_id: args.pick_config,
        model_id: args.pick_model,
        values: args.pick_values,
    };
    let mut main_btn = row()
        .key(format!("{}-btn", args.key))
        .role("button")
        .label(label)
        .grow(1.0)
        .min_w(0.0)
        .h(h)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .radius(6.0)
        .focusable(!args.disabled)
        .disabled(args.disabled)
        .child(row().w(16.0).center().child(agent_glyph(t, 14.0, args.selected)))
        .child(
            text(args.name.trim().to_owned())
                .font(sans(12.0, 400.0, 16.0))
                .color(c.foreground)
                .single_line()
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        );
    if let Some(agent_name) = &args.agent_name {
        main_btn = main_btn.child(
            text(agent_name.clone())
                .font(sans(11.0, 400.0, 14.0))
                .color(c.muted_foreground)
                .single_line()
                .truncate()
                .max_w(84.0),
        );
    }
    if !args.disabled {
        main_btn = main_btn.on_press_tx(move |s: &mut S, tx: &mut Tx| {
            on_pick(s, pick_act.clone(), tx);
        });
    }

    let mut box_row = row()
        .key(args.key.clone())
        .w_full()
        .min_h(h)
        .items_center()
        .radius(6.0)
        .hover(c.foreground.alpha(0.06))
        .hover_group()
        .child(main_btn);

    if args.selected {
        box_row = box_row.fill(c.foreground.alpha(0.10));
    } else if args.highlighted {
        box_row = box_row.fill(c.foreground.alpha(0.06));
    }

    if let Some((cfg, mid, opts)) = args.favorite_key {
        let on_fav = hooks.act.clone();
        let fav_act = SelectorAct::ToggleFavorite {
            config_id: cfg,
            model_id: mid,
            options: opts,
            in_favorites: args.in_favorites,
        };
        let star_w = if args.touch { 40.0 } else { 22.0 };
        let star_ink = if args.starred {
            c.warning
        } else {
            c.muted_foreground
        };
        let mut star = row()
            .key(format!("{}-star", args.key))
            .role("button")
            .label(if args.starred {
                "Remove from favorites"
            } else {
                "Add to favorites"
            })
            .w(star_w)
            .h(h)
            .center()
            .radius(6.0)
            .focusable(!args.disabled)
            .disabled(args.disabled)
            .hover(c.foreground.alpha(0.08))
            .child(icon(&i::STAR, 13.0).color(star_ink).a11y_hidden());
        if !args.starred && !args.touch {
            star = star.group_opacity(0.0, 1.0);
        }
        if !args.disabled {
            star = star.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on_fav(s, fav_act.clone(), tx);
            });
        }
        box_row = box_row.child(star);
    }

    if editable {
        let sections = args.edit_sections.unwrap_or(&[]);
        let sec_label = sections_label(sections);
        let aria = edit_button_accessible_name(
            &args.name,
            thinking.as_deref(),
            &sec_label,
            args.in_favorites,
        );
        let face = thinking.unwrap_or_else(|| "Edit".to_owned());
        let on_fly = hooks.act.clone();
        let next_fly = if args.flyout_open {
            None
        } else {
            Some("edit".to_owned())
        };
        let mut edit_btn = row()
            .key(format!("{}-edit", args.key))
            .role("button")
            .label(aria)
            .h(if args.touch { 36.0 } else { 22.0 })
            .px(6.0)
            .mr(4.0)
            .gap(4.0)
            .center()
            .radius(5.0)
            .fill(if args.flyout_open {
                c.foreground.alpha(0.14)
            } else {
                c.foreground.alpha(0.07)
            })
            .hover(c.foreground.alpha(0.12))
            .focusable(!args.disabled)
            .disabled(args.disabled)
            .child(
                text(face)
                    .font(sans(11.0, 500.0, 14.0))
                    .color(c.foreground)
                    .single_line(),
            )
            .child(icon(&i::CHEVRON_DOWN, 11.0).color(c.muted_foreground).a11y_hidden());
        if !args.disabled {
            edit_btn = edit_btn.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on_fly(s, SelectorAct::ToggleFlyout(next_fly.clone()), tx);
            });
        }
        box_row = box_row.child(edit_btn);
    } else if args.selected {
        box_row = box_row.child(
            row()
                .w(20.0)
                .pr(4.0)
                .center()
                .child(icon(&i::CHECK, 13.0).color(c.foreground).a11y_hidden()),
        );
    }

    if editable && args.flyout_open {
        let sections = args.edit_sections.unwrap_or(&[]);
        col()
            .key(format!("{}-wrap", args.key))
            .w_full()
            .gap(2.0)
            .child(box_row)
            .child(choice_list(t, &format!("{}-flyout", args.key), sections, args.disabled, args.touch, hooks))
    } else {
        box_row
    }
}

/// `ChoiceList`: inline drawer for the active model's Edit options or a footer radio option.
pub(super) fn choice_list<S: 'static>(
    t: &'static Tokens,
    key: &str,
    sections: &[ChoiceSection],
    disabled: bool,
    touch: bool,
    hooks: &SelectorHooks<S>,
) -> El {
    let c = &t.colors;
    let row_h = if touch { 40.0 } else { 26.0 };
    let mut box_el = col()
        .key(key.to_owned())
        .role("menu")
        .label("Model options")
        .w_full()
        .padding(4.0)
        .gap(2.0)
        .radius(8.0)
        .fill(c.muted.alpha(0.6))
        .border(0.5, c.border);

    for (idx, section) in sections.iter().enumerate() {
        if idx > 0 {
            box_el = box_el.child(el().w_full().h(0.5).my(2.0).fill(c.border));
        }
        match section {
            ChoiceSection::Radio {
                id,
                option_id,
                label,
                value,
                choices,
            } => {
                if sections.len() > 1 {
                    box_el = box_el.child(
                        text(label.clone())
                            .font(sans(11.0, 500.0, 14.0))
                            .color(c.muted_foreground)
                            .px(6.0)
                            .py(2.0),
                    );
                }
                for choice in choices {
                    let selected = value.as_deref() == Some(choice.value.as_str());
                    let on = hooks.act.clone();
                    let opt_id = option_id.clone();
                    let val = choice.value.clone();
                    let mut item = row()
                        .key(format!("{key}-{id}-{}", choice.value))
                        .role("menuitemradio")
                        .label(choice.name.clone())
                        .w_full()
                        .min_h(row_h)
                        .px(6.0)
                        .gap(6.0)
                        .items_center()
                        .radius(5.0)
                        .hover(c.foreground.alpha(0.06))
                        .focusable(!disabled && !choice.unavailable)
                        .disabled(disabled || choice.unavailable)
                        .child(
                            text(choice.name.clone())
                                .font(sans(12.0, 400.0, 16.0))
                                .color(if choice.unavailable {
                                    c.muted_foreground
                                } else {
                                    c.foreground
                                })
                                .single_line()
                                .truncate()
                                .grow(1.0)
                                .min_w(0.0),
                        );
                    if choice.unavailable {
                        item = item.child(
                            text("Not available")
                                .font(sans(10.0, 400.0, 14.0))
                                .color(c.muted_foreground),
                        );
                    } else if selected {
                        item = item
                            .fill(c.foreground.alpha(0.10))
                            .child(icon(&i::CHECK, 12.0).color(c.foreground).a11y_hidden());
                    }
                    if !disabled && !choice.unavailable {
                        item = item.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                            on(
                                s,
                                SelectorAct::SetOption {
                                    option_id: opt_id.clone(),
                                    value: val.clone(),
                                },
                                tx,
                            );
                        });
                    }
                    box_el = box_el.child(item);
                }
            }
            ChoiceSection::Toggle {
                id,
                option_id,
                label,
                checked,
            } => {
                let on = hooks.act.clone();
                let opt_id = option_id.clone();
                let next = !*checked;
                let sw = Switch::new(*checked)
                    .size(SwitchSize::Sm)
                    .disabled(disabled)
                    .label(label.clone())
                    .build(t);
                let mut item = row()
                    .key(format!("{key}-{id}"))
                    .role("menuitemcheckbox")
                    .label(label.clone())
                    .w_full()
                    .min_h(row_h)
                    .px(6.0)
                    .gap(6.0)
                    .items_center()
                    .radius(5.0)
                    .hover(c.foreground.alpha(0.06))
                    .focusable(!disabled)
                    .disabled(disabled)
                    .child(
                        text(label.clone())
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.foreground)
                            .grow(1.0)
                            .min_w(0.0),
                    );
                if id == "fast" {
                    item = item.child(
                        icon(&i::ZAP, 12.0)
                            .color(if *checked {
                                c.warning
                            } else {
                                c.muted_foreground
                            })
                            .a11y_hidden(),
                    );
                }
                item = item.child(sw);
                if !disabled {
                    item = item.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                        on(
                            s,
                            SelectorAct::ToggleOption {
                                option_id: opt_id.clone(),
                                checked: next,
                            },
                            tx,
                        );
                    });
                }
                box_el = box_el.child(item);
            }
        }
    }
    box_el
}

/// Footer `SessionOptions` for generic non-edit options (`rest_sections`).
pub(super) fn session_options<S: 'static>(
    t: &'static Tokens,
    key: &str,
    sections: &[ChoiceSection],
    open_flyout: Option<&str>,
    disabled: bool,
    touch: bool,
    hooks: &SelectorHooks<S>,
) -> Option<El> {
    if sections.is_empty() {
        return None;
    }
    let c = &t.colors;
    let row_h = if touch { 44.0 } else { 28.0 };
    let mut out = col()
        .key(format!("{key}-options"))
        .w_full()
        .padding(4.0)
        .gap(2.0)
        .border_sides([0.5, 0.0, 0.0, 0.0], c.border);

    for section in sections {
        match section {
            ChoiceSection::Toggle {
                id,
                option_id,
                label,
                checked,
            } => {
                let on = hooks.act.clone();
                let opt_id = option_id.clone();
                let next = !*checked;
                let sw = Switch::new(*checked)
                    .size(SwitchSize::Sm)
                    .disabled(disabled)
                    .label(label.clone())
                    .build(t);
                let mut r = row()
                    .key(format!("{key}-opt-{id}"))
                    .role("button")
                    .label(label.clone())
                    .w_full()
                    .min_h(row_h)
                    .px(8.0)
                    .gap(8.0)
                    .items_center()
                    .radius(6.0)
                    .hover(c.foreground.alpha(0.06))
                    .child(
                        text(label.clone())
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.foreground)
                            .grow(1.0)
                            .min_w(0.0),
                    )
                    .child(sw);
                if !disabled {
                    r = r.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                        on(
                            s,
                            SelectorAct::ToggleOption {
                                option_id: opt_id.clone(),
                                checked: next,
                            },
                            tx,
                        );
                    });
                }
                out = out.child(r);
            }
            ChoiceSection::Radio {
                id,
                label,
                value,
                choices,
                ..
            } => {
                let is_open = open_flyout == Some(id.as_str());
                let current_name = value
                    .as_deref()
                    .and_then(|v| choices.iter().find(|ch| ch.value == v))
                    .map(|ch| ch.name.clone())
                    .unwrap_or_default();
                let on = hooks.act.clone();
                let next = if is_open { None } else { Some(id.clone()) };
                let mut r = row()
                    .key(format!("{key}-opt-{id}"))
                    .role("button")
                    .label(format!("{label}: {current_name}"))
                    .w_full()
                    .min_h(row_h)
                    .px(8.0)
                    .gap(8.0)
                    .items_center()
                    .radius(6.0)
                    .hover(c.foreground.alpha(0.06))
                    .child(
                        text(label.clone())
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.foreground)
                            .grow(1.0)
                            .min_w(0.0),
                    )
                    .child(
                        text(current_name)
                            .font(sans(12.0, 400.0, 16.0))
                            .color(c.muted_foreground)
                            .single_line()
                            .truncate(),
                    )
                    .child(icon(&i::CHEVRON_RIGHT, 12.0).color(c.muted_foreground).a11y_hidden());
                if !disabled {
                    r = r.on_press_tx(move |s: &mut S, tx: &mut Tx| {
                        on(s, SelectorAct::ToggleFlyout(next.clone()), tx);
                    });
                }
                out = out.child(r);
                if is_open {
                    out = out.child(choice_list(
                        t,
                        &format!("{key}-opt-flyout-{id}"),
                        std::slice::from_ref(section),
                        disabled,
                        touch,
                        hooks,
                    ));
                }
            }
        }
    }
    Some(out)
}

/// `AgentRow`: an agent in "More" or search results.
pub(super) fn agent_row<S: 'static>(
    t: &'static Tokens,
    key: String,
    tab: &AgentTab,
    badge: Option<&str>,
    highlighted: bool,
    disabled: bool,
    touch: bool,
    on_pick: impl Fn(&mut S, &mut Tx) + 'static,
) -> El {
    let c = &t.colors;
    let h = if touch { 44.0 } else { 28.0 };
    let mut r = row()
        .key(key)
        .role("button")
        .label(tab.name.clone())
        .w_full()
        .min_h(h)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .radius(6.0)
        .hover(c.foreground.alpha(0.06))
        .focusable(!disabled)
        .disabled(disabled)
        .child(row().w(16.0).center().child(agent_glyph(t, 14.0, false)))
        .child(
            text(tab.name.clone())
                .font(sans(12.0, 400.0, 16.0))
                .color(c.foreground)
                .single_line()
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        );
    if highlighted {
        r = r.fill(c.foreground.alpha(0.06));
    }
    if let Some(badge) = badge {
        r = r.child(
            row()
                .h(20.0)
                .px(8.0)
                .center()
                .radius(10.0)
                .fill(c.muted)
                .child(
                    text(badge.to_owned())
                        .font(sans(11.0, 400.0, 14.0))
                        .color(c.muted_foreground)
                        .single_line(),
                ),
        );
    }
    if !disabled {
        r = r.on_press_tx(on_pick);
    }
    r
}

pub(super) fn hint_row(t: &Tokens, words: String) -> El {
    row()
        .w_full()
        .px(8.0)
        .pt(6.0)
        .pb(4.0)
        .gap(6.0)
        .items_center()
        .child(icon(&i::ARROW_RIGHT_LEFT, 12.0).color(t.colors.muted_foreground).a11y_hidden())
        .child(
            text(words)
                .font(sans(12.0, 400.0, 16.0))
                .color(t.colors.muted_foreground)
                .wrap()
                .grow(1.0)
                .min_w(0.0),
        )
}

pub(super) fn list_message(t: &Tokens, title: String, detail: Option<&str>, loading: bool) -> El {
    let c = &t.colors;
    let mut lead = row().gap(6.0).items_center();
    if loading {
        lead = lead.child(Spinner::new().size(14.0).decorative().build(c.muted_foreground, false));
    }
    lead = lead.child(
        text(title)
            .font(sans(12.0, 400.0, 16.0))
            .color(c.foreground)
            .wrap(),
    );
    let mut box_el = col()
        .role("status")
        .w_full()
        .min_h(64.0)
        .justify_center()
        .gap(2.0)
        .px(8.0)
        .py(6.0)
        .child(lead);
    if let Some(detail) = detail.filter(|d| !d.is_empty()) {
        box_el = box_el.child(
            text(detail.to_owned())
                .font(sans(12.0, 400.0, 16.0))
                .color(c.muted_foreground)
                .wrap(),
        );
    }
    box_el
}

pub(super) fn busy_block<S: 'static>(
    t: &'static Tokens,
    key: &str,
    agent_name: &str,
    can_cancel: bool,
    hooks: &SelectorHooks<S>,
) -> El {
    let c = &t.colors;
    let status = if can_cancel {
        format!("{agent_name} is working on a turn.")
    } else {
        "This chat is busy. Wait for the queued prompts or the open request to finish.".to_owned()
    };
    let on_wait = hooks.act.clone();
    let wait_btn = Button::new("Wait")
        .variant(ButtonVariant::Secondary)
        .size(ButtonSize::Xs)
        .build(t)
        .key(format!("{key}-busy-wait"))
        .grow(if can_cancel { 2.0 } else { 5.0 })
        .on_press_tx(move |s: &mut S, tx: &mut Tx| on_wait(s, SelectorAct::Wait, tx));
    let mut actions = row().w_full().gap(8.0).px(4.0).child(wait_btn);
    if can_cancel {
        let on_cancel = hooks.act.clone();
        let cancel_btn = Button::new("Cancel turn and switch")
            .variant(ButtonVariant::Default)
            .size(ButtonSize::Xs)
            .build(t)
            .key(format!("{key}-busy-cancel"))
            .grow(3.0)
            .on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on_cancel(s, SelectorAct::CancelTurnAndSwitch, tx);
            });
        actions = actions.child(cancel_btn);
    }
    col()
        .key(format!("{key}-busy"))
        .w_full()
        .gap(8.0)
        .pt(6.0)
        .pb(4.0)
        .child(
            row()
                .role("status")
                .px(8.0)
                .gap(6.0)
                .items_center()
                .child(Spinner::new().size(14.0).decorative().build(c.muted_foreground, false))
                .child(
                    text(status)
                        .font(sans(12.0, 400.0, 16.0))
                        .color(c.muted_foreground)
                        .wrap()
                        .grow(1.0)
                        .min_w(0.0),
                ),
        )
        .child(actions)
}

pub(super) fn install_state<S: 'static>(
    t: &'static Tokens,
    key: &str,
    tab: &AgentTab,
    entry_id: String,
    reason: Option<String>,
    installing: bool,
    blocked: bool,
    can_install: bool,
    hooks: &SelectorHooks<S>,
) -> El {
    if reason.is_some() || !can_install {
        return list_message(
            t,
            format!("{} is not available", tab.name),
            Some(reason.as_deref().unwrap_or("Set it up in Settings to use it here.")),
            false,
        );
    }
    let on_install = hooks.act.clone();
    let label = if installing {
        "Installing…".to_owned()
    } else {
        format!("Install {}", tab.name)
    };
    let mut btn = Button::new(label)
        .variant(ButtonVariant::Default)
        .size(ButtonSize::Xs)
        .disabled(installing || blocked)
        .build(t)
        .key(format!("{key}-install-{}", tab.config_id))
        .w_full();
    if !installing && !blocked {
        btn = btn.on_press_tx(move |s: &mut S, tx: &mut Tx| {
            on_install(s, SelectorAct::Install(entry_id.clone()), tx);
        });
    }
    col()
        .w_full()
        .gap(8.0)
        .pb(4.0)
        .child(list_message(
            t,
            format!("{} is not installed", tab.name),
            Some("Install it to use its models in this chat."),
            false,
        ))
        .child(row().w_full().px(4.0).child(btn))
}

pub(super) fn status_actions<S: 'static>(
    t: &'static Tokens,
    key: &str,
    title: String,
    detail: Option<&str>,
    status: &ModelStatus,
    compact: bool,
    hooks: &SelectorHooks<S>,
) -> El {
    let c = &t.colors;
    let mut out = col().w_full().gap(if compact { 6.0 } else { 8.0 }).pb(4.0);
    if compact {
        let mut msg = col().w_full().gap(2.0).px(8.0).pt(6.0).child(
            text(title)
                .font(sans(12.0, 400.0, 16.0))
                .color(c.muted_foreground)
                .wrap(),
        );
        if let Some(d) = detail.filter(|s| !s.is_empty()) {
            msg = msg.child(
                text(d.to_owned())
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground)
                    .wrap(),
            );
        }
        out = out.child(msg);
    } else {
        out = out.child(list_message(t, title, detail, false));
    }
    let mut btns = row().w_full().gap(8.0).px(4.0);
    let mut has_btn = false;
    if status.can_sign_in {
        has_btn = true;
        let on = hooks.act.clone();
        let label = status.sign_in_label.clone().unwrap_or_else(|| "Sign in".to_owned());
        btns = btns.child(
            Button::new(label)
                .variant(ButtonVariant::Default)
                .size(ButtonSize::Xs)
                .build(t)
                .key(format!("{key}-status-signin"))
                .grow(1.0)
                .on_press_tx(move |s: &mut S, tx: &mut Tx| on(s, SelectorAct::StatusSignIn, tx)),
        );
    }
    if status.can_retry {
        has_btn = true;
        let on = hooks.act.clone();
        btns = btns.child(
            Button::new("Try again")
                .variant(ButtonVariant::Secondary)
                .size(ButtonSize::Xs)
                .build(t)
                .key(format!("{key}-status-retry"))
                .grow(1.0)
                .on_press_tx(move |s: &mut S, tx: &mut Tx| on(s, SelectorAct::RetryModels, tx)),
        );
    }
    if has_btn {
        out = out.child(btns);
    }
    out
}

pub(super) fn context_summary(t: &Tokens, usage: &ContextSummaryView, touch: bool) -> El {
    let c = &t.colors;
    let h = if touch { 44.0 } else { 32.0 };
    row()
        .w_full()
        .min_h(h)
        .px(12.0)
        .gap(8.0)
        .items_center()
        .justify_between()
        .child(
            text("Context")
                .font(sans(12.0, 400.0, 16.0))
                .color(c.muted_foreground),
        )
        .child(
            row()
                .gap(4.0)
                .items_center()
                .child(
                    text(format!(
                        "{} / {}",
                        token_count(usage.conversation_used),
                        token_count(usage.conversation_size)
                    ))
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground),
                )
                .child(
                    text(format!("· {}%", usage.percent.round() as i64))
                        .font(sans(12.0, 500.0, 16.0))
                        .color(c.foreground),
                ),
        )
}

/// `SignInActions`: runnable agent/terminal buttons, API-key input (masked), gateway form,
/// and guidance notes. Secrets are never logged.
pub(super) fn sign_in_actions<S: 'static>(
    t: &'static Tokens,
    key: &str,
    sign: &SignInView<'_>,
    disabled: bool,
    retry_act: SelectorAct,
    hooks: &SelectorHooks<S>,
) -> El {
    let c = &t.colors;
    let mut out = col().w_full().gap(8.0);
    if let Some(mid) = &sign.signing_in_method {
        let name = sign
            .methods
            .iter()
            .find(|m| &m.id == mid)
            .map_or(mid.as_str(), |m| m.name.as_str());
        return out.child(
            Button::new(format!("Signing in with {name}…"))
                .variant(ButtonVariant::Default)
                .size(ButtonSize::Sm)
                .disabled(true)
                .build(t)
                .w_full(),
        );
    }

    let runnable: Vec<_> = sign
        .methods
        .iter()
        .filter(|m| matches!(m.kind.as_str(), "agent" | "terminal"))
        .collect();
    let api_keys: Vec<_> = sign.methods.iter().filter(|m| m.kind == "api-key").collect();
    let gateway = sign.methods.iter().find(|m| m.kind == "gateway");
    let guidance: Vec<_> = sign.methods.iter().filter(|m| m.kind == "guidance").collect();

    for (idx, method) in runnable.iter().enumerate() {
        let on = hooks.act.clone();
        let cid = sign.config_id.clone();
        let mid = method.id.clone();
        out = out.child(
            Button::new(method.name.clone())
                .variant(if idx == 0 {
                    ButtonVariant::Default
                } else {
                    ButtonVariant::Secondary
                })
                .size(ButtonSize::Sm)
                .disabled(disabled)
                .build(t)
                .key(format!("{key}-auth-{}", method.id))
                .w_full()
                .on_press_tx(move |s: &mut S, tx: &mut Tx| {
                    on(
                        s,
                        SelectorAct::SignInMethod {
                            config_id: cid.clone(),
                            method_id: mid.clone(),
                        },
                        tx,
                    );
                }),
        );
    }

    for (idx, method) in api_keys.iter().enumerate() {
        let edit_access = hooks.api_key_edit.clone();
        let on = hooks.act.clone();
        let cid = sign.config_id.clone();
        let mid = method.id.clone();
        let input = text_input(sign.api_key_edit, sans(12.0, 400.0, 16.0))
            .key(format!("{key}-apikey-{}", method.id))
            .label("API key")
            .placeholder("API key", c.muted_foreground)
            .color(c.foreground)
            .w_full()
            .h(30.0)
            .px(8.0)
            .radius(6.0)
            .fill(c.input)
            .border(0.5, c.border)
            .on_edit(rune::edit_access(move |s: &mut S| edit_access(s)));
        let btn = Button::new(method.name.clone())
            .variant(if runnable.is_empty() && idx == 0 {
                ButtonVariant::Default
            } else {
                ButtonVariant::Secondary
            })
            .size(ButtonSize::Sm)
            .disabled(disabled)
            .build(t)
            .key(format!("{key}-apikey-submit-{}", method.id))
            .w_full()
            .on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on(
                    s,
                    SelectorAct::SignInApiKey {
                        config_id: cid.clone(),
                        method_id: mid.clone(),
                    },
                    tx,
                );
            });
        out = out.child(col().w_full().gap(6.0).child(input).child(btn));
    }

    if let Some(gw) = gateway {
        let url_access = hooks.gateway_url_edit.clone();
        let key_access = hooks.gateway_key_edit.clone();
        let on = hooks.act.clone();
        let cid = sign.config_id.clone();
        let mid = gw.id.clone();
        let url_input = text_input(sign.gateway_url_edit, sans(12.0, 400.0, 16.0))
            .key(format!("{key}-gw-url"))
            .label("Gateway base URL")
            .placeholder("Gateway base URL", c.muted_foreground)
            .color(c.foreground)
            .w_full()
            .h(30.0)
            .px(8.0)
            .radius(6.0)
            .fill(c.input)
            .border(0.5, c.border)
            .on_edit(rune::edit_access(move |s: &mut S| url_access(s)));
        let key_input = text_input(sign.gateway_key_edit, sans(12.0, 400.0, 16.0))
            .key(format!("{key}-gw-key"))
            .label("Gateway API key")
            .placeholder("API key (optional)", c.muted_foreground)
            .color(c.foreground)
            .w_full()
            .h(30.0)
            .px(8.0)
            .radius(6.0)
            .fill(c.input)
            .border(0.5, c.border)
            .on_edit(rune::edit_access(move |s: &mut S| key_access(s)));
        let can_submit = !disabled && !sign.gateway_url_edit.text.trim().is_empty();
        let btn = Button::new(gw.name.clone())
            .variant(if runnable.is_empty() && api_keys.is_empty() {
                ButtonVariant::Default
            } else {
                ButtonVariant::Secondary
            })
            .size(ButtonSize::Sm)
            .disabled(!can_submit)
            .build(t)
            .key(format!("{key}-gw-submit"))
            .w_full()
            .on_press_tx(move |s: &mut S, tx: &mut Tx| {
                on(
                    s,
                    SelectorAct::SignInGateway {
                        config_id: cid.clone(),
                        method_id: mid.clone(),
                    },
                    tx,
                );
            });
        out = out.child(
            col()
                .w_full()
                .gap(6.0)
                .child(url_input)
                .child(key_input)
                .child(btn),
        );
    }

    if runnable.is_empty() && api_keys.is_empty() && gateway.is_none() {
        let on = hooks.act.clone();
        out = out.child(
            Button::new("Try again")
                .variant(ButtonVariant::Default)
                .size(ButtonSize::Sm)
                .disabled(disabled)
                .build(t)
                .key(format!("{key}-auth-retry"))
                .w_full()
                .on_press_tx(move |s: &mut S, tx: &mut Tx| on(s, retry_act.clone(), tx)),
        );
    }

    for g in guidance {
        if let Some(desc) = g.description.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            out = out.child(note(t, desc.to_owned()));
        }
    }
    if let Some(first) = runnable.first() {
        let copy = if first.kind == "terminal" {
            "Opens a sign-in terminal on this server.".to_owned()
        } else {
            format!(
                "{} opens its sign-in page. Come back here when you are done.",
                sign.agent_name
            )
        };
        out = out.child(note(t, copy));
    }
    out
}

fn note(t: &Tokens, copy: String) -> El {
    row().w_full().px(12.0).justify_center().child(
        text(copy)
            .font(sans(11.0, 400.0, 15.0))
            .color(t.colors.muted_foreground)
            .wrap(),
    )
}

/// `PanelAgentSetup`: in-picker agent setup flow.
pub(super) fn setup_view<S: 'static>(
    t: &'static Tokens,
    key: &str,
    setup: &SetupView<'_>,
    disabled: bool,
    touch: bool,
    hooks: &SelectorHooks<S>,
) -> El {
    let c = &t.colors;
    let on_back = hooks.act.clone();
    let back = row()
        .key(format!("{key}-setup-back"))
        .role("button")
        .label("Back to agents")
        .w_full()
        .min_h(if touch { 44.0 } else { 28.0 })
        .px(8.0)
        .gap(8.0)
        .items_center()
        .radius(6.0)
        .hover(c.foreground.alpha(0.06))
        .child(icon(&i::CHEVRON_LEFT, 14.0).color(c.muted_foreground).a11y_hidden())
        .child(
            text("Back to agents")
                .font(sans(12.0, 400.0, 16.0))
                .color(c.muted_foreground),
        )
        .on_press_tx(move |s: &mut S, tx: &mut Tx| on_back(s, SelectorAct::SetupBack, tx));

    let hero = |title: String, detail: Option<String>| -> El {
        let mut h = col()
            .role("status")
            .w_full()
            .items_center()
            .gap(4.0)
            .px(12.0)
            .pt(4.0)
            .child(
                row()
                    .w(40.0)
                    .h(40.0)
                    .center()
                    .radius(12.0)
                    .fill(c.foreground.alpha(0.06))
                    .child(agent_glyph(t, 18.0, true)),
            )
            .child(
                text(title)
                    .font(sans(14.0, 500.0, 18.0))
                    .color(c.foreground),
            );
        if let Some(d) = detail.filter(|s| !s.is_empty()) {
            h = h.child(
                text(d)
                    .font(sans(12.0, 400.0, 16.0))
                    .color(c.muted_foreground)
                    .wrap(),
            );
        }
        h
    };

    let (hero_el, actions_el) = match &setup.phase {
        SetupPhase::Confirm => {
            let on_start = hooks.act.clone();
            let mut act_col = col().w_full().gap(8.0).child(
                Button::new(format!("Set up {}", setup.tab.name))
                    .variant(ButtonVariant::Default)
                    .size(ButtonSize::Sm)
                    .disabled(disabled || setup.command.is_none())
                    .build(t)
                    .key(format!("{key}-setup-start"))
                    .w_full()
                    .on_press_tx(move |s: &mut S, tx: &mut Tx| {
                        on_start(s, SelectorAct::SetupStart, tx);
                    }),
            );
            if let Some(cmd) = &setup.command {
                act_col = act_col.child(note(t, format!("Runs with {cmd}.")));
            }
            (
                hero(
                    format!("Set up {}", setup.tab.name),
                    Some("Add it to your agents, then pick a model.".to_owned()),
                ),
                act_col,
            )
        }
        SetupPhase::Saving => (
            hero(format!("Set up {}", setup.tab.name), None),
            Button::new("Setting up…")
                .variant(ButtonVariant::Default)
                .size(ButtonSize::Sm)
                .disabled(true)
                .build(t)
                .w_full(),
        ),
        SetupPhase::Starting | SetupPhase::Ready => (
            hero(
                format!("Starting {}", setup.tab.name),
                Some("Reading its models.".to_owned()),
            ),
            Button::new("Starting…")
                .variant(ButtonVariant::Default)
                .size(ButtonSize::Sm)
                .disabled(true)
                .build(t)
                .w_full(),
        ),
        SetupPhase::SignIn { error } => {
            let actions = match &setup.sign_in {
                Some(sign) => sign_in_actions(
                    t,
                    &format!("{key}-setup"),
                    sign,
                    disabled,
                    SelectorAct::SetupRetry,
                    hooks,
                ),
                None => {
                    let on = hooks.act.clone();
                    Button::new("Try again")
                        .variant(ButtonVariant::Default)
                        .size(ButtonSize::Sm)
                        .disabled(disabled)
                        .build(t)
                        .key(format!("{key}-setup-retry"))
                        .w_full()
                        .on_press_tx(move |s: &mut S, tx: &mut Tx| {
                            on(s, SelectorAct::SetupRetry, tx);
                        })
                }
            };
            (
                hero(
                    format!("Sign in to {}", setup.tab.name),
                    Some(error.detail.clone()),
                ),
                actions,
            )
        }
        SetupPhase::Failed { title, detail } => {
            let on = hooks.act.clone();
            (
                hero(title.clone(), Some(detail.clone())),
                Button::new("Try again")
                    .variant(ButtonVariant::Default)
                    .size(ButtonSize::Sm)
                    .disabled(disabled)
                    .build(t)
                    .key(format!("{key}-setup-retry"))
                    .w_full()
                    .on_press_tx(move |s: &mut S, tx: &mut Tx| {
                        on(s, SelectorAct::SetupRetry, tx);
                    }),
            )
        }
    };

    col()
        .key(format!("{key}-setup"))
        .w_full()
        .gap(8.0)
        .pb(8.0)
        .child(back)
        .child(hero_el)
        .child(col().w_full().px(8.0).gap(8.0).child(actions_el))
}
