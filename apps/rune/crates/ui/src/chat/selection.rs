//! `SelectionContextLayer`: text selected in a chat's messages becomes a selection context in
//! its composer. A finished pointer selection floats an "Add to context" button over it (under
//! it near the transcript's top); Cmd+L on macOS, Ctrl+L elsewhere, adds it from the keyboard,
//! and Cmd+C / Ctrl+C copies it to the system clipboard.

use rune::{El, KeyEvent, row, text};
use theme::Tokens;
use theme::icons as i;

use crate::type_::sans;

pub const BUTTON_HEIGHT: f32 = 32.0;
const BUTTON_GAP: f32 = 6.0;
/// About half the "Add to context | Save to Notes" bar's width plus a margin: keeps the
/// centred bar inside the list (`clampBarCentre`).
const EDGE_INSET: f32 = 200.0;

/// The shortcut as the button's hint shows it.
#[must_use]
pub fn shortcut_label(mac: bool) -> &'static str {
    if mac { "\u{2318}L" } else { "Ctrl+L" }
}

/// `isAddShortcut`: L with Cmd on macOS (Ctrl elsewhere), no Shift or Alt.
#[must_use]
pub fn is_add_shortcut(key: &KeyEvent, mac: bool) -> bool {
    selection_shortcut(key, mac, false, 'l')
}

/// `isSaveToNotesShortcut`: Cmd/Ctrl+Shift+L, no Alt.
#[must_use]
pub fn is_save_shortcut(key: &KeyEvent, mac: bool) -> bool {
    selection_shortcut(key, mac, true, 'l')
}

/// `isCopyShortcut`: C with Cmd on macOS (Ctrl elsewhere), no Shift or Alt.
/// Only reached for keys no control claimed, so editor and composer copy win.
#[must_use]
pub fn is_copy_shortcut(key: &KeyEvent, mac: bool) -> bool {
    selection_shortcut(key, mac, false, 'c')
}

fn selection_shortcut(key: &KeyEvent, mac: bool, shift: bool, letter: char) -> bool {
    let matches = match &key.key {
        rune::Key::Text(t) => t.eq_ignore_ascii_case(&letter.to_string()),
        rune::Key::Command(c) => c.eq_ignore_ascii_case(&letter),
        _ => false,
    };
    let m = key.mods;
    if !matches || m.shift != shift || m.alt {
        return false;
    }
    if mac { m.cmd && !m.ctrl } else { m.ctrl && !m.logo }
}

/// Where the button goes: the horizontal centre and the top edge, in window points, from the
/// selection's line boxes and the transcript's rect (`[x, y, w, h]` each). None when nothing
/// is selected or the selection scrolled out of the transcript.
#[must_use]
pub fn anchor(boxes: &[[f32; 4]], transcript: [f32; 4], height: f32) -> Option<(f32, f32)> {
    let first = boxes.first()?;
    let (mut left, mut top, mut right, mut bottom) = (first[0], first[1], first[0] + first[2], first[1] + first[3]);
    for b in &boxes[1..] {
        left = left.min(b[0]);
        top = top.min(b[1]);
        right = right.max(b[0] + b[2]);
        bottom = bottom.max(b[1] + b[3]);
    }
    let [lx, ly, lw, lh] = transcript;
    if bottom < ly || top > ly + lh {
        return None;
    }
    let centre = (left + right) / 2.0;
    // A list too narrow for the bar centres it (`clampBarCentre`).
    let x = if lw > EDGE_INSET * 2.0 { centre.clamp(lx + EDGE_INSET, lx + lw - EDGE_INSET) } else { lx + lw / 2.0 };
    let below = top - ly < height + BUTTON_GAP;
    let y = if below { bottom + BUTTON_GAP } else { top - height - BUTTON_GAP };
    Some((x, y))
}

/// The "Add to context" button, centred on `x` with its top at `y`. `hover` hears the pointer
/// enter and leave it: a press on it clears the text selection before its release lands.
pub fn button<S: 'static>(
    t: &'static Tokens,
    (x, y): (f32, f32),
    phone: bool,
    mac: bool,
    on_add: impl Fn(&mut S, &mut rune::Tx) + 'static,
    on_notes: impl Fn(&mut S, &mut rune::Tx) + 'static,
    hover: impl Fn(&mut S, bool) + 'static,
) -> El {
    let c = &t.colors;
    let shortcut = shortcut_label(mac);
    let save_shortcut = if mac { "\u{2318}\u{21e7}L" } else { "Ctrl+Shift+L" };
    let (size, line) = if phone { (15.0, 20.0) } else { (12.0, 16.0) };
    let chip = |key: &'static str, glyph: &'static rune::Icon, label: &'static str, keys: &'static str| {
        let mut e = row()
            .key(key)
            .role("button")
            .label(label)
            .help(format!("{label} ({keys})"))
            .h(if phone { 44.0 } else { BUTTON_HEIGHT })
            .gap(6.0)
            .px(10.0)
            .items_center()
            .radius(8.0)
            .focusable(true)
            .child(rune::icon(glyph, 14.0).color(c.muted_foreground).a11y_hidden())
            .child(text(label).font(sans(size, 500.0, line)).color(c.popover_foreground).single_line());
        if !phone {
            e = e.child(
                text(keys)
                    .font(sans(11.0, 500.0, 14.0))
                    .color(c.muted_foreground)
                    .px(4.0)
                    .radius(4.0)
                    .border(1.0, c.border)
                    .a11y_hidden(),
            );
        }
        e
    };
    let hover = std::rc::Rc::new(hover);
    let hover_add = hover.clone();
    let add = chip("chat-selection-add", &i::BLOCK_QUOTE, "Add to context", shortcut)
        .on_hover_change(move |s: &mut S, on: bool, _tx: &mut rune::Tx| hover_add(s, on))
        .on_press_tx(move |s: &mut S, tx: &mut rune::Tx| on_add(s, tx));
    let notes = chip("chat-selection-save-note", &i::NOTE, "Save to Notes", save_shortcut)
        .on_hover_change(move |s: &mut S, on: bool, _tx: &mut rune::Tx| hover(s, on))
        .on_press_tx(move |s: &mut S, tx: &mut rune::Tx| on_notes(s, tx));
    let bar = row()
        .key("chat-selection-actions")
        .gap(2.0)
        .padding(2.0)
        .radius(10.0)
        .border(1.0, c.border)
        .fill(c.popover)
        .child(add)
        .child(notes);
    let bar = crate::paint::shadows(bar, &t.shadows.shadow_control);
    row().pin(Some(x - EDGE_INSET), Some(y), None, None).w(EDGE_INSET * 2.0).justify_center().child(bar)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_button_floats_over_the_selection_and_stays_inside_the_list() {
        let list = [100.0, 50.0, 600.0, 400.0];
        // Two lines in the middle: centred over them, above the first.
        let at = anchor(&[[300.0, 200.0, 100.0, 16.0], [200.0, 216.0, 60.0, 16.0]], list, BUTTON_HEIGHT).unwrap();
        assert_eq!(at, (300.0, 200.0 - BUTTON_HEIGHT - 6.0));
        // Near the top: under the selection instead.
        assert_eq!(anchor(&[[300.0, 60.0, 20.0, 16.0]], list, BUTTON_HEIGHT), Some((310.0, 82.0)));
        // At the left edge: pulled in by the inset.
        assert_eq!(anchor(&[[100.0, 300.0, 10.0, 16.0]], list, BUTTON_HEIGHT).unwrap().0, 100.0 + EDGE_INSET);
        // A list narrower than the bar: centred in it.
        assert_eq!(anchor(&[[120.0, 300.0, 10.0, 16.0]], [100.0, 50.0, 300.0, 400.0], BUTTON_HEIGHT).unwrap().0, 250.0);
        // Scrolled away, or nothing selected.
        assert_eq!(anchor(&[[300.0, 500.0, 10.0, 16.0]], list, BUTTON_HEIGHT), None);
        assert_eq!(anchor(&[], list, BUTTON_HEIGHT), None);
    }

    #[test]
    fn the_shortcut_is_cmd_l_on_the_mac_and_ctrl_l_elsewhere() {
        let key = |ctrl: bool, cmd: bool, shift: bool| KeyEvent {
            key: rune::Key::Command('l'),
            mods: rune::Mods { ctrl, cmd, shift, ..rune::Mods::default() },
        };
        // macOS: Cmd+L, not Ctrl+L.
        assert!(is_add_shortcut(&key(false, true, false), true));
        assert!(!is_add_shortcut(&key(true, false, false), true));
        // Elsewhere Ctrl reports `cmd` with it.
        assert!(is_add_shortcut(&key(true, true, false), false));
        assert!(!is_add_shortcut(&key(true, true, true), false), "Shift+Ctrl+L is not it");
        assert!(!is_add_shortcut(&key(false, false, false), false));
        assert_eq!(shortcut_label(false), "Ctrl+L");
    }

    #[test]
    fn copy_is_cmd_c_on_the_mac_and_ctrl_c_elsewhere_without_shift_or_alt() {
        let key = |ctrl: bool, cmd: bool, shift: bool| KeyEvent {
            key: rune::Key::Command('c'),
            mods: rune::Mods { ctrl, cmd, shift, ..rune::Mods::default() },
        };
        assert!(is_copy_shortcut(&key(false, true, false), true));
        assert!(!is_copy_shortcut(&key(true, false, false), true), "macOS Ctrl+C is not copy");
        assert!(is_copy_shortcut(&key(true, true, false), false));
        assert!(!is_copy_shortcut(&key(true, true, true), false), "Shift+Ctrl+C is not copy");
        assert!(!is_copy_shortcut(&key(false, false, false), false));
    }
}
