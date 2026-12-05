//! The phone's message actions sheet and select-text mode, and dragging Save to Notes onto
//! the Notes panel.

use rune::Runtime;
use serde_json::json;

use super::{MESSAGE_SELECT, MESSAGE_SHEET};
use crate::State;
use crate::composer_accounts_tests::{claude_chat, settle};
use crate::tests::{present, runtime_with, showing_alpha, tap};
use ui::chat::MessageSheet;

const PHONE: (f32, f32) = (390.0, 844.0);
const CHAT: &str = "chat-1";

fn sheet(edit: bool) -> MessageSheet {
    MessageSheet {
        session: "c1".into(),
        message_id: "m1".into(),
        reply: !edit,
        text: "hello".into(),
        edit: edit.then(|| "hello".into()),
        retry: !edit,
    }
}

#[test]
fn the_sheet_lists_copy_select_text_and_edit_and_select_text_starts_the_mode() {
    let mut rt = runtime_with(showing_alpha(), PHONE);
    rt.update_if(|s, _| {
        s.open_message_sheet(sheet(true));
        true
    });
    settle(&mut rt);
    for key in ["message-sheet-copy", "message-sheet-select", "message-sheet-edit"] {
        assert!(present(&rt, key), "{key} row");
    }
    assert!(!present(&rt, "message-sheet-retry"), "the user's message has no Retry");
    tap(&mut rt, "message-sheet-select");
    assert_eq!(rt.state.chat.reader.selecting(), Some("m1"));
    assert!(!rt.state.overlays.is_open(MESSAGE_SHEET), "the sheet closes");
    assert!(rt.state.overlays.is_open(MESSAGE_SELECT), "the mode is on the overlay stack");
    assert!(rt.state.close_top(), "Escape and back close it");
    assert_eq!(rt.state.chat.reader.selecting(), None);
    assert!(rt.state.chat.selection.sheet.is_none());
}

#[test]
fn a_reply_sheet_offers_retry_instead_of_edit() {
    let mut rt = runtime_with(showing_alpha(), PHONE);
    rt.update_if(|s, _| {
        s.open_message_sheet(sheet(false));
        true
    });
    settle(&mut rt);
    assert!(present(&rt, "message-sheet-retry"));
    assert!(!present(&rt, "message-sheet-edit"));
}

/// The chat on desktop with its Notes panel open, two notes in it and its reply selected.
fn noted_chat() -> Runtime<State> {
    let mut rt = claude_chat();
    rt.update_if(|s, _| {
        s.layout.status = model::shell_layout::Status::Ready;
        let session = s.chat.acp.sessions.get_mut(CHAT).expect("the chat");
        session.rest.insert("projectId".into(), json!("p-a"));
        let message = json!({ "id": "m1", "role": "agent", "streaming": false, "timestamp": 1.0, "seq": 1.0,
            "blocks": [{ "type": "text", "text": "Dragged into the notes." }] });
        s.chat.acp.messages.insert(CHAT.into(), vec![serde_json::from_value(message).unwrap()]);
        s.chat.loaded.insert(CHAT.into());
        s.save_message_note(CHAT, "older", None);
        s.save_message_note(CHAT, "newer", None);
        true
    });
    settle(&mut rt);
    // A double-click selects a word of the reply, as a reader does.
    let (x, y) = rt
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.text.as_deref().is_some_and(|t| t.starts_with("Dragged")))
        .map(|e| (e.rect[0] + 20.0, e.rect[1] + e.rect[3] / 2.0))
        .expect("the reply shows");
    for _ in 0..2 {
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
    }
    settle(&mut rt);
    rt
}

fn excerpts(s: &State) -> Vec<String> {
    s.notes_of(CHAT).iter().map(|n| n.excerpt.clone().unwrap_or_default()).collect()
}

#[test]
fn dragging_save_to_notes_onto_the_panel_drops_the_excerpt_where_it_lands() {
    let mut rt = noted_chat();
    assert!(rt.state.chat.selection.held.is_some(), "the reply is selected");
    let (cx, cy) = rt.find("chat-selection-save-note").expect("the floating bar's Save to Notes");
    let list = rt.elements().into_iter().find(|e| e.key.as_deref() == Some(&format!("notes-list-{CHAT}"))).expect("the Notes list").rect;
    let (tx, ty) = (list[0] + list[2] / 2.0, list[1] + list[3] - 20.0);
    rt.pointer_move(cx, cy);
    rt.pointer_down(cx, cy);
    for n in 1..=10 {
        let f = n as f32 / 10.0;
        rt.pointer_move(cx + (tx - cx) * f, cy + (ty - cy) * f);
        rt.frame(1.0 / 60.0);
    }
    assert_eq!(rt.state.note_drop_slot(CHAT), Some(2), "under both cards");
    assert!(present(&rt, "notes-drop-line-2"), "the drop line shows where it lands");
    rt.pointer_up(tx, ty);
    settle(&mut rt);
    assert_eq!(excerpts(&rt.state), ["newer", "older", "Dragged"], "the double-clicked word lands last");
    assert!(rt.state.chat.selection.held.is_none());
}

#[test]
fn a_drag_released_off_the_panel_saves_nothing() {
    let mut rt = noted_chat();
    let (cx, cy) = rt.find("chat-selection-save-note").expect("Save to Notes");
    rt.pointer_move(cx, cy);
    rt.pointer_down(cx, cy);
    for n in 1..=5 {
        rt.pointer_move(cx - 20.0 * n as f32, cy - 30.0 * n as f32);
        rt.frame(1.0 / 60.0);
    }
    rt.pointer_up(cx - 100.0, cy - 150.0);
    settle(&mut rt);
    assert_eq!(excerpts(&rt.state), ["newer", "older"]);
    assert_eq!(rt.state.note_drop_slot(CHAT), None);
}

#[test]
fn select_text_holds_the_whole_message_so_save_to_notes_has_it() {
    let mut rt = noted_chat();
    let sheet = MessageSheet { session: CHAT.into(), message_id: "m1".into(), reply: true, text: "Dragged into the notes.".into(), edit: None, retry: false };
    rt.update_if(|s, tx| {
        s.open_message_sheet(sheet.clone());
        s.start_message_select(&sheet, tx);
        true
    });
    let held = rt.state.chat.selection.held.clone().expect("the message is held");
    assert_eq!(held.context.text, "Dragged into the notes.");
    assert_eq!(held.source.map(|s| s.message_id).as_deref(), Some("m1"));
}
