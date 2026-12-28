//! Experimental Turbo Comu output shaping and input rewriting.
//!
//! When the app policy has `turbo_mode == false` the host never calls into
//! this module, so the default Computer Use path stays byte-for-byte unchanged.
//! When `turbo_mode == true` the host uses these pure helpers to:
//!
//! 1. Keep state responses visually complete: screenshots are never stripped and
//!    `comu_get_window_state` arguments are left exactly as the caller sent them.
//! 2. Compact whitespace, drop textless decorative UIA rows, and cap very large
//!    outputs while preserving the high-value head of the tree.
//! 3. Append a short v2 batch-first nudge to state responses.
//! 4. Attach compact Auto-Observe receipts after successful desktop actions.

use serde_json::Value;
use troupe_comu_engine::{ComuCallOutput, ComuContentBlock};

/// Short nudge attached to state responses in Turbo mode.
pub const TURBO_BATCH_HINT: &str = "[Turbo Comu active: v2 now auto-attaches a compact UIA receipt after every action, so do not re-call comu_get_window_state or comu_list_windows after each step. Prefer native window focus/move APIs over mouse dragging. Batch consecutive same-window actions into one comu_run_steps call (insert a comu_wait step when a dialog may appear). Only request a screenshot when the UIA tree is too unclear to act.]";

/// Marker + guidance prepended to action responses with an Auto-Observe receipt.
pub const TURBO_AUTO_OBSERVE_HINT: &str = "[Turbo v2 Auto-Observe: updated foreground window & UIA controls attached below — act directly on these element_tokens without an extra comu_get_window_state call unless you need a visual screenshot.]";

/// Auto-Observe marker used for idempotency checks.
const TURBO_AUTO_OBSERVE_MARKER: &str = "Turbo v2 Auto-Observe:";

/// Maximum characters kept in a single text block after Turbo compaction.
pub const TURBO_MAX_TEXT_CHARS: usize = 16_000;

const TRUNCATION_MARKER: &str = "Turbo Comu truncated output";

/// Public or raw state-observation tool names covered by Turbo output shaping.
#[must_use]
pub fn is_state_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "comu_get_window_state"
            | "get_window_state"
            | "comu_get_desktop_state"
            | "get_desktop_state"
    )
}

/// Turbo v2 keeps caller arguments untouched.
///
/// v1 blindly inserted `include_screenshot: false`, which left models blind in
/// WinUI/Notepad dialogs. v2 never rewrites state-tool arguments, so callers
/// keep full visual screenshots unless they explicitly opt out.
#[must_use]
pub fn rewrite_turbo_args(_tool_name: &str, args: Value) -> Value {
    args
}

/// True when `text` contains at least one valid UIA tree row carrying an
/// element index (e.g. `- [0] Button "Save"` or a `since` diff row `+ [2] ...`).
#[must_use]
pub fn text_has_uia_tree(text: &str) -> bool {
    text.lines().any(|line| {
        let mut trimmed = line.trim_start();
        if let Some(rest) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("+ "))
            .or_else(|| trimmed.strip_prefix("~ "))
        {
            trimmed = rest;
        }
        let Some(after) = trimmed.strip_prefix('[') else {
            return false;
        };
        let Some(close) = after.find(']') else {
            return false;
        };
        let index = &after[..close];
        if index.is_empty() || !index.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
        !after[close + 1..].trim().is_empty()
    })
}

/// Turbo v2 never strips screenshots from state responses: visual context is
/// preserved so models never operate blind in custom-drawn/WinUI dialogs.
#[must_use]
pub fn strip_redundant_images(_tool_name: &str, output: ComuCallOutput) -> ComuCallOutput {
    output
}

/// Pure Turbo output compaction: whitespace cleanup, decorative-row filtering,
/// and a character cap with a concise truncation note.
#[must_use]
pub fn compact_turbo_output(tool_name: &str, output: ComuCallOutput) -> ComuCallOutput {
    let filter_decorative = is_state_tool(tool_name);
    let blocks = output
        .blocks
        .into_iter()
        .map(|block| match block {
            ComuContentBlock::Text { text } => ComuContentBlock::Text {
                text: compact_turbo_text(&text, filter_decorative),
            },
            other => other,
        })
        .collect();
    ComuCallOutput { blocks, ..output }
}

fn compact_turbo_text(text: &str, filter_decorative: bool) -> String {
    if text.is_empty() {
        return String::new();
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = Vec::new();
    let mut previous_blank = false;
    for raw_line in normalized.lines() {
        if raw_line.trim().is_empty() {
            if !previous_blank && !lines.is_empty() {
                lines.push(String::new());
            }
            previous_blank = true;
            continue;
        }
        previous_blank = false;
        let compacted = compact_line(raw_line);
        if filter_decorative && is_decorative_placeholder_line(&compacted) {
            continue;
        }
        lines.push(compacted);
    }
    while lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    let joined = lines.join("\n");
    cap_text(&joined, TURBO_MAX_TEXT_CHARS)
}

fn compact_line(line: &str) -> String {
    let trimmed_end = line.trim_end();
    let leading_end = trimmed_end
        .find(|c: char| !c.is_whitespace())
        .unwrap_or(trimmed_end.len());
    let (leading, rest) = trimmed_end.split_at(leading_end);
    if rest.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(trimmed_end.len());
    out.push_str(leading);
    let mut in_quotes = false;
    let mut previous_space = false;
    for ch in rest.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
            previous_space = false;
            out.push(ch);
            continue;
        }
        if !in_quotes && (ch == ' ' || ch == '\t') {
            if !previous_space {
                out.push(' ');
                previous_space = true;
            }
            continue;
        }
        previous_space = false;
        out.push(ch);
    }
    out.trim_end().to_string()
}

fn is_decorative_placeholder_line(line: &str) -> bool {
    let Some(rest) = line.trim_start().strip_prefix("- ") else {
        return false;
    };
    let rest = rest.trim();
    if rest.is_empty() {
        return true;
    }
    // Any index/token, attributes, text, value, coordinates, or state signal
    // marks the row as meaningful and keeps it.
    if rest.contains('[')
        || rest.contains('=')
        || rest.contains(':')
        || rest.contains('@')
        || rest.chars().any(|c| c.is_ascii_digit())
        || quoted_text_is_nonempty(rest)
    {
        return false;
    }
    let role = rest.trim_end().trim_end_matches("\"\"").trim();
    if role.split_whitespace().count() != 1 {
        return false;
    }
    matches!(
        role.to_ascii_lowercase().as_str(),
        "pane" | "group" | "image" | "separator" | "custom" | "unknown"
    )
}

fn quoted_text_is_nonempty(text: &str) -> bool {
    let mut inside = false;
    let mut has_text = false;
    for ch in text.chars() {
        if ch == '"' {
            if inside && has_text {
                return true;
            }
            inside = !inside;
            has_text = false;
        } else if inside && !ch.is_whitespace() {
            has_text = true;
        }
    }
    false
}

fn cap_text(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let note = format!(
        "\n[{TRUNCATION_MARKER} at {max_chars} chars; re-read with a narrower query, max_elements, or max_depth.]"
    );
    let note_chars = note.chars().count();
    if max_chars <= note_chars {
        return note.chars().take(max_chars).collect();
    }
    let budget = max_chars - note_chars;
    let mut head = String::new();
    for (count, ch) in text.chars().enumerate() {
        if count >= budget {
            break;
        }
        head.push(ch);
    }
    if let Some(last_newline) = head.rfind('\n') {
        let cut_chars = head[..last_newline].chars().count();
        if cut_chars > budget / 2 {
            head.truncate(last_newline);
        }
    }
    let head = head.trim_end();
    format!("{head}{note}")
}

fn attach_batch_hint(output: &mut ComuCallOutput) {
    if output.blocks.iter().any(|block| match block {
        ComuContentBlock::Text { text } => text.contains("Turbo Comu active:"),
        ComuContentBlock::Image { .. } => false,
    }) {
        return;
    }
    if let Some(ComuContentBlock::Text { text }) = output
        .blocks
        .iter_mut()
        .rev()
        .find(|block| matches!(block, ComuContentBlock::Text { .. }))
    {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(TURBO_BATCH_HINT);
    } else {
        output.blocks.push(ComuContentBlock::Text {
            text: TURBO_BATCH_HINT.to_string(),
        });
    }
}

/// True when `tool_name` is an interface-modifying action that should get a
/// Turbo v2 Auto-Observe receipt after a successful call.
#[must_use]
pub fn is_action_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "comu_click"
            | "click"
            | "comu_double_click"
            | "double_click"
            | "comu_right_click"
            | "right_click"
            | "comu_type_text"
            | "type_text"
            | "comu_type"
            | "type"
            | "comu_press_key"
            | "press_key"
            | "comu_hotkey"
            | "hotkey"
            | "comu_scroll"
            | "scroll"
            | "comu_drag"
            | "drag"
            | "comu_launch_app"
            | "launch_app"
            | "comu_focus_window"
            | "focus_window"
            | "comu_move_window"
            | "move_window"
            | "comu_resize_window"
            | "resize_window"
            | "comu_bring_to_front"
            | "bring_to_front"
            | "comu_set_window_frame"
            | "set_window_frame"
            | "comu_set_value"
            | "set_value"
            | "comu_invoke_menu"
            | "invoke_menu"
            | "comu_kill_app"
            | "kill_app"
    )
}

/// True for host-level wait steps accepted inside `comu_run_steps` in Turbo v2.
#[must_use]
pub fn is_wait_step_name(step_tool: &str) -> bool {
    matches!(step_tool, "comu_wait" | "wait")
}

/// True when a step may open a modal dialog or switch focus (Ctrl+S / Alt+F4
/// hotkeys, Enter/Return key presses), so the executor adds a 200ms settle
/// buffer before the next step.
#[must_use]
pub fn is_dialog_risk_action(tool_name: &str, args: &Value) -> bool {
    match tool_name {
        "comu_hotkey" | "hotkey" => {
            let combo = hotkey_combination(args);
            combo.contains("ctrl+s")
                || combo.contains("control+s")
                || combo.contains("alt+f4")
                || combo.contains("cmd+s")
                || combo.contains("command+s")
                || combo.contains("meta+s")
        }
        "comu_press_key" | "press_key" => {
            let key = args
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            key == "enter" || key == "return"
        }
        _ => false,
    }
}

fn hotkey_combination(args: &Value) -> String {
    let raw = match args.get("keys") {
        Some(Value::Array(keys)) => keys
            .iter()
            .filter_map(Value::as_str)
            .map(|key| key.trim().to_ascii_lowercase())
            .collect::<Vec<_>>()
            .join("+"),
        Some(Value::String(keys)) => keys.trim().to_ascii_lowercase(),
        _ => args
            .get("hotkey")
            .or_else(|| args.get("key"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase(),
    };
    raw.replace(' ', "")
}

/// Append a compacted UIA observation receipt to an action output. The receipt
/// is skipped when the action already returned an image (no duplicate visuals)
/// or when the observation has no usable text.
pub fn attach_auto_observe(output: &mut ComuCallOutput, observation: ComuCallOutput) {
    if !observation.ok {
        return;
    }
    if output
        .blocks
        .iter()
        .any(|block| matches!(block, ComuContentBlock::Image { .. }))
    {
        return;
    }
    if output.blocks.iter().any(|block| match block {
        ComuContentBlock::Text { text } => text.contains(TURBO_AUTO_OBSERVE_MARKER),
        ComuContentBlock::Image { .. } => false,
    }) {
        return;
    }
    let compacted = compact_turbo_output("comu_get_window_state", observation);
    let observed_text = compacted
        .blocks
        .iter()
        .filter_map(|block| match block {
            ComuContentBlock::Text { text } => Some(text.trim()),
            ComuContentBlock::Image { .. } => None,
        })
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if observed_text.is_empty() {
        return;
    }
    let receipt = format!("{TURBO_AUTO_OBSERVE_HINT}\n{observed_text}");
    if let Some(ComuContentBlock::Text { text }) = output
        .blocks
        .iter_mut()
        .rev()
        .find(|block| matches!(block, ComuContentBlock::Text { .. }))
    {
        if !text.is_empty() {
            if !text.ends_with('\n') {
                text.push('\n');
            }
            text.push('\n');
        }
        text.push_str(&receipt);
    } else {
        output.blocks.push(ComuContentBlock::Text { text: receipt });
    }
}

/// Apply the Turbo v2 output pipeline: compact text and attach the state hint.
/// Screenshots are never stripped.
#[must_use]
pub fn apply_turbo_output(tool_name: &str, output: ComuCallOutput) -> ComuCallOutput {
    let mut compacted = compact_turbo_output(tool_name, output);
    if is_state_tool(tool_name) {
        attach_batch_hint(&mut compacted);
    }
    compacted
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text_block(text: &str) -> ComuContentBlock {
        ComuContentBlock::Text {
            text: text.to_string(),
        }
    }

    fn image() -> ComuContentBlock {
        ComuContentBlock::Image {
            data: "iVBORw0KGgo=".to_string(),
            mime_type: "image/png".to_string(),
        }
    }

    fn output(blocks: Vec<ComuContentBlock>) -> ComuCallOutput {
        ComuCallOutput {
            ok: true,
            blocks,
            structured: Some(json!({ "status": "completed" })),
        }
    }

    fn has_image(out: &ComuCallOutput) -> bool {
        out.blocks
            .iter()
            .any(|block| matches!(block, ComuContentBlock::Image { .. }))
    }

    fn joined_text(out: &ComuCallOutput) -> String {
        out.blocks
            .iter()
            .filter_map(|block| match block {
                ComuContentBlock::Text { text } => Some(text.as_str()),
                ComuContentBlock::Image { .. } => None,
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn rewrite_args_keeps_caller_arguments_untouched_in_v2() {
        let plain = json!({ "pid": 9, "window_id": 4 });
        assert_eq!(
            rewrite_turbo_args("comu_get_window_state", plain.clone()),
            plain
        );
        let explicit = json!({ "pid": 9, "window_id": 4, "include_screenshot": true });
        assert_eq!(
            rewrite_turbo_args("comu_get_window_state", explicit.clone()),
            explicit
        );
        let screenshot_only =
            json!({ "pid": 9, "window_id": 4, "include_accessibility_tree": false });
        assert_eq!(
            rewrite_turbo_args("comu_get_window_state", screenshot_only.clone()),
            screenshot_only
        );
        assert_eq!(
            rewrite_turbo_args("comu_get_desktop_state", json!({})),
            json!({})
        );
    }

    #[test]
    fn turbo_v2_never_strips_status_screenshots_even_with_valid_tree() {
        let tree = "window_id=4 pid=9 elements=1\n\n- [0] Button \"Save\"\n";
        let raw = output(vec![text_block(tree), image()]);
        assert!(has_image(&raw));
        // strip_redundant_images is an identity pass-through in v2.
        let kept = strip_redundant_images("comu_get_window_state", raw.clone());
        assert!(has_image(&kept));
        assert!(joined_text(&kept).contains("- [0] Button \"Save\""));
        // Full Turbo pipeline also keeps the image and compacted text.
        let applied = apply_turbo_output("comu_get_window_state", raw);
        assert!(has_image(&applied));
        assert!(joined_text(&applied).contains("- [0] Button \"Save\""));
    }

    #[test]
    fn compact_filters_blank_lines_and_decorative_rows_but_keeps_actionable_rows() {
        let raw = output(vec![text_block(
            "window_id=4 pid=9 elements=2   \r\n\r\n\r\n- Pane \"\"\r\n- Group\r\n  - [0] Button   \"Save\"   [actions=[invoke]]\r\n- Image\r\n- [1] Edit \"Name\" value=\"Ada\"   \r\n\r\n\r\nNote   with   spaces\r\n",
        )]);
        let out = compact_turbo_output("comu_get_window_state", raw);
        let text = joined_text(&out);
        assert_eq!(
            text,
            "window_id=4 pid=9 elements=2\n\n  - [0] Button \"Save\" [actions=[invoke]]\n- [1] Edit \"Name\" value=\"Ada\"\n\nNote with spaces"
        );
    }

    #[test]
    fn compact_caps_long_outputs_with_a_truncation_note_and_keeps_head() {
        let mut big = String::from("window_id=4 pid=9 elements=9999\n\n");
        for i in 0..5_000 {
            big.push_str(&format!("- [{i}] Button \"Action {i}\" [actions=[invoke]]\n"));
        }
        let out = compact_turbo_output("comu_get_window_state", output(vec![text_block(&big)]));
        let text = joined_text(&out);
        assert!(text.chars().count() <= TURBO_MAX_TEXT_CHARS);
        assert!(text.contains(TRUNCATION_MARKER));
        assert!(text.contains("- [0] Button \"Action 0\""));
        assert!(text.contains("window_id=4"));
    }

    #[test]
    fn apply_appends_batch_guidance_to_state_outputs_once() {
        let tree = "window_id=4 pid=9 elements=1\n\n- [0] Button \"Save\"\n";
        let out = apply_turbo_output(
            "comu_get_window_state",
            output(vec![text_block(tree), image()]),
        );
        assert!(has_image(&out));
        let text = joined_text(&out);
        assert!(text.contains(TURBO_BATCH_HINT));
        assert_eq!(text.matches("Turbo Comu active:").count(), 1);

        // Re-applying the pipeline must not duplicate the nudge.
        let again = apply_turbo_output("comu_get_window_state", out);
        assert_eq!(
            joined_text(&again).matches("Turbo Comu active:").count(),
            1
        );

        // Non-state action outputs get no Turbo nudge.
        let action = apply_turbo_output("comu_click", output(vec![text_block("executed comu_click")]));
        assert!(!joined_text(&action).contains("Turbo Comu active:"));
        assert_eq!(joined_text(&action), "executed comu_click");
    }

    #[test]
    fn desktop_state_with_image_keeps_image_and_gets_hint() {
        let out = apply_turbo_output(
            "comu_get_desktop_state",
            output(vec![text_block("desktop screenshot 1440x900 px"), image()]),
        );
        assert!(has_image(&out));
        let text = joined_text(&out);
        assert!(text.contains("desktop screenshot 1440x900 px"));
        assert!(text.contains(TURBO_BATCH_HINT));
    }

    #[test]
    fn attach_auto_observe_appends_compacted_receipt_and_skips_images_or_failures() {
        let obs_tree = "window_id=4 pid=9 elements=2\r\n\r\n- Pane \"\"\r\n- [0] Button   \"Save\"   [actions=[invoke]]\r\n";
        let observation = output(vec![text_block(obs_tree), image()]);

        let mut action = output(vec![text_block("executed comu_click")]);
        attach_auto_observe(&mut action, observation.clone());
        let text = joined_text(&action);
        assert!(text.starts_with("executed comu_click\n\n"));
        assert!(text.contains(TURBO_AUTO_OBSERVE_HINT));
        assert!(text.contains("- [0] Button \"Save\" [actions=[invoke]]"));
        assert!(!text.contains("- Pane \"\""));

        // Idempotent: a second receipt is ignored.
        attach_auto_observe(&mut action, observation.clone());
        assert_eq!(text.matches(TURBO_AUTO_OBSERVE_MARKER).count(), 1);

        // Image-bearing action outputs keep their image and skip duplicate text.
        let mut with_image = output(vec![text_block("executed comu_drag"), image()]);
        attach_auto_observe(&mut with_image, observation.clone());
        assert!(has_image(&with_image));
        assert!(!joined_text(&with_image).contains(TURBO_AUTO_OBSERVE_MARKER));

        // Failed observations are ignored silently.
        let mut failed_action = output(vec![text_block("executed comu_click")]);
        let mut failed_observation = observation;
        failed_observation.ok = false;
        attach_auto_observe(&mut failed_action, failed_observation);
        assert_eq!(joined_text(&failed_action), "executed comu_click");
    }

    #[test]
    fn action_and_dialog_risk_classification_covers_wait_and_modal_shortcuts() {
        assert!(is_action_tool("comu_click"));
        assert!(is_action_tool("comu_type_text"));
        assert!(is_action_tool("comu_bring_to_front"));
        assert!(!is_action_tool("comu_get_window_state"));
        assert!(!is_action_tool("comu_list_windows"));

        assert!(is_wait_step_name("comu_wait"));
        assert!(is_wait_step_name("wait"));
        assert!(!is_wait_step_name("comu_click"));

        assert!(is_dialog_risk_action(
            "comu_hotkey",
            &json!({ "keys": ["ctrl", "s"] })
        ));
        assert!(is_dialog_risk_action(
            "comu_hotkey",
            &json!({ "keys": ["alt", "f4"] })
        ));
        assert!(is_dialog_risk_action(
            "comu_press_key",
            &json!({ "key": "Enter" })
        ));
        assert!(!is_dialog_risk_action(
            "comu_hotkey",
            &json!({ "keys": ["ctrl", "c"] })
        ));
        assert!(!is_dialog_risk_action(
            "comu_press_key",
            &json!({ "key": "a" })
        ));
    }
}
