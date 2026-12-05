//! Running subagents' timers in the chats on screen (`subagent_tick`): a quiet chat still
//! repaints each turnover; Quick Chat covers the workspace; every split pane's chat counts;
//! and an agent with no icon wears `Bot`.

use client::ws::Output;
use model::acp::Event;
use model::workspace::Tab;
use rune::Runtime;
use serde_json::{Value, json};

use crate::State;

fn chat_at(size: (f32, f32)) -> Runtime<State> {
    let mut s = crate::tests::showing_alpha();
    s.apply(Output::Reply { call: 7, result: Ok(None) });
    s.apply(Output::Reply { call: 8, result: Ok(None) });
    let mut rt = Runtime::new(s, crate::view, size, rune::Env::new(true, 1.0));
    rt.frame(0.0);
    rt.update_if(|s, _| {
        s.install_new_chat("chat-1", "agent-1");
        s.workspace.step(model::workspace::Event::AddAgentChatTab("chat-1".into(), None));
        true
    });
    rt.frame(0.05);
    rt
}

fn ask(rt: &mut Runtime<State>, event: Value) {
    rt.update_if(|s, _| {
        s.acp_step(serde_json::from_value::<Event>(event.clone()).expect("an event"));
        true
    });
    rt.frame(0.1);
    rt.frame(0.15);
}

fn prompt(session: &str) -> Value {
    json!({ "_onUserPrompt": [{ "agentId": "agent-1", "sessionId": session, "turnId": "t1", "blocks": [{ "type": "text", "text": "go" }] }, 19] })
}

/// A live-progress subagent of `session` that started `ago` milliseconds back.
fn running(session: &str, id: &str, ago: f64) -> Value {
    let record = json!({
        "id": id,
        "rootSessionId": session,
        "dispatchToolCallId": format!("call-{id}"),
        "source": "acp-rfd",
        "title": "Explore the router",
        "background": false,
        "startedAt": ui::chat::subagents::now_ms() - ago,
        "caps": { "stop": null, "transcript": "live", "liveProgress": true, "usage": false },
        "activity": "running",
    });
    json!({ "_onToolCall": [{
        "agentId": "agent-1",
        "sessionId": session,
        "toolCall": { "toolCallId": format!("call-{id}"), "title": "Explore", "status": "in_progress", "_meta": { "termul/subagent": record } },
    }, 20] })
}

fn elapsed(rt: &Runtime<State>, id: &str) -> Option<String> {
    let key = format!("subagent-elapsed-call-{id}");
    rt.elements().into_iter().find(|e| !e.exiting && e.key.as_deref() == Some(key.as_str())).and_then(|e| e.text)
}

fn poll(rt: &mut Runtime<State>, now: f64) -> bool {
    rt.update_if(|s, tx| crate::poll(s, now, tx))
}

/// Milliseconds until chat-1's next timer turnover.
fn turnover(rt: &Runtime<State>) -> u64 {
    ui::chat::subagents::clock(&rt.state.chat.acp, "chat-1", ui::chat::subagents::now_ms()).1.expect("a ticking timer") as u64
}

#[test]
fn a_quiet_chat_repaints_its_running_subagents_elapsed_time_each_second() {
    let mut rt = chat_at((1280.0, 800.0));
    ask(&mut rt, prompt("chat-1"));
    ask(&mut rt, running("chat-1", "a", 2_000.0));
    assert_eq!(rt.state.drawn_chats(), ["chat-1"]);
    // Start just past a turnover, so the quiet poll below cannot straddle one.
    std::thread::sleep(std::time::Duration::from_millis(turnover(&rt) + 20));
    poll(&mut rt, 1.0);
    rt.frame(0.2);
    let before = elapsed(&rt, "a").expect("the row shows its elapsed time");
    assert!(!poll(&mut rt, 1.01), "nothing turned over: no repaint");
    let wake = rt.state.subagent_clock_tick(1.02).1.expect("a wake at the next turnover");
    assert!(wake > 1.02 && wake <= 2.03, "the wake lands on the next second: {wake}");
    std::thread::sleep(std::time::Duration::from_millis(turnover(&rt) + 20));
    assert!(poll(&mut rt, 2.03), "the elapsed second turned over: the poll reports a change");
    rt.frame(0.3);
    let after = elapsed(&rt, "a").expect("still shown");
    assert_ne!(after, before, "the rebuilt row reads the new second");
}

#[test]
fn quick_chat_covers_the_workspace_chats_timers() {
    let mut rt = chat_at((1280.0, 800.0));
    ask(&mut rt, prompt("chat-1"));
    ask(&mut rt, running("chat-1", "a", 2_000.0));
    assert!(rt.state.subagent_clock_tick(1.0).1.is_some(), "the workspace chat's timer ticks");
    rt.update_if(|s, _| {
        s.install_new_chat("chat-q", "agent-1");
        s.new_chat.quick = Some(crate::new_chat::QuickView::Chat("chat-q".into()));
        true
    });
    rt.frame(0.2);
    assert_eq!(rt.state.drawn_chats(), ["chat-q"], "only the quick chat is drawn");
    assert_eq!(rt.state.subagent_clock_tick(2.0).1, None, "the covered chat's timer does not wake the app");
}

#[test]
fn every_split_panes_chat_ticks_not_only_the_active_panes() {
    let mut rt = chat_at((1280.0, 800.0));
    ask(&mut rt, prompt("chat-1"));
    ask(&mut rt, running("chat-1", "a", 2_000.0));
    rt.update_if(|s, _| {
        s.install_new_chat("chat-2", "agent-1");
        let pane = s.workspace.tree().active_pane_id.clone();
        let tab = Tab::AgentChat { id: "chat-chat-2".into(), session_id: "chat-2".into(), mount_key: None };
        s.workspace.step(model::workspace::Event::SplitPane(pane, model::workspace::Direction::Horizontal, tab, None, None));
        true
    });
    rt.frame(0.2);
    let active = rt.state.workspace.tree().active_pane_id.clone();
    let shows_two = model::workspace::find_leaf(rt.state.workspace.root(), &active)
        .and_then(|leaf| leaf.active_tab_id.clone())
        .is_some_and(|tab| tab == "chat-chat-2");
    assert!(shows_two, "the new pane, showing chat-2, is active");
    let mut drawn = rt.state.drawn_chats();
    drawn.sort();
    assert_eq!(drawn, ["chat-1", "chat-2"], "the inactive pane's chat is drawn too");
    assert!(rt.state.subagent_clock_tick(1.0).1.is_some(), "so its running subagent's timer ticks");
}

#[test]
fn a_subagent_whose_agent_has_no_icon_wears_bot_not_a_letter() {
    let mut rt = chat_at((1280.0, 800.0));
    ask(&mut rt, prompt("chat-1"));
    ask(&mut rt, running("chat-1", "a", 2_000.0));
    let row = rt
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some("subagent-row-call-a"))
        .expect("the subagent row");
    let [x, y, w, h] = row.rect;
    let letters: Vec<String> = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.rect[0] >= x && e.rect[1] >= y && e.rect[0] + e.rect[2] <= x + w && e.rect[1] + e.rect[3] <= y + h)
        .filter_map(|e| e.text)
        .filter(|t| t.chars().count() == 1)
        .collect();
    assert!(letters.is_empty(), "no letter tile for the unknown agent-1: {letters:?}");
}
