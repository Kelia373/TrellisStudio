//! Annotation overlay control for server-hosted browser panes.
//!
//! The desktop client injects the same Shadow-DOM annotation bundle into a
//! native webview. The browser host has no webview object, so these routes run
//! that bundle inside the tab's isolated CDP world and speak to it through a
//! small DOM event bridge on the overlay host element. Commands are typed and
//! bounded here; no route accepts script source. Outbox entries must quote the
//! host's per-process bridge nonce (compared in constant time), and page data
//! is reduced to the fields the client's copy queue needs before it crosses
//! `/ws`. Logs name only the request outcome, never a tab id, URL, selector,
//! annotation text or nonce.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;

use crate::browser_host::BrowserHost;
use crate::commands::browser::BrowserAnnotationCommand;

use super::{drivable_tab, known_tab, parse, HandlerEnv, PaneResult, WsErrorCode};

const MAX_TAB_REF: usize = 128;
const MAX_SCOPE_REF: usize = 256;
const MAX_COMMAND_PAYLOAD_BYTES: usize = 4096;
const MAX_CLEAR_IDS: usize = 32;
const MAX_OUTBOX_ITEMS: usize = 64;
const MAX_OUTBOX_ITEM_BYTES: usize = 32 * 1024;
const MAX_SHORT_TEXT: usize = 1024;
const MAX_COMMENT: usize = 4096;
const MAX_SELECTOR: usize = 512;
const MAX_OUTPUT_BYTES: usize = 16 * 1024;
const MAX_GUIDES: usize = 64;
const MAX_REMOVED_IDS: usize = 128;
const MAX_COORD: f64 = 100_000.0;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AnnotationPayload {
    tab_id: String,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AnnotationCommandPayload {
    tab_id: String,
    command: BrowserAnnotationCommand,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
}

pub(super) async fn dispatch(
    host: &Arc<BrowserHost>,
    type_: &str,
    payload: &Value,
    env: &HandlerEnv,
) -> PaneResult {
    match type_ {
        "browser_tab_annotation_inject" => inject(host, parse(payload), env).await,
        "browser_tab_annotation_cmd" => command(host, payload, env).await,
        "browser_tab_annotation_outbox" => outbox(host, parse(payload), env).await,
        _ => Err((
            WsErrorCode::Unsupported,
            "unknown browser annotation request".to_string(),
        )),
    }
}

fn validate_refs(
    tab_id: &str,
    session_id: Option<&str>,
    project_id: Option<&str>,
) -> Result<(), (WsErrorCode, String)> {
    let valid = |value: Option<&str>, max| {
        value.is_none_or(|v| !v.is_empty() && v.len() <= max && !v.chars().any(char::is_control))
    };
    if tab_id.is_empty()
        || tab_id.len() > MAX_TAB_REF
        || tab_id.chars().any(char::is_control)
        || !valid(session_id, MAX_SCOPE_REF)
        || !valid(project_id, MAX_SCOPE_REF)
    {
        return Err((
            WsErrorCode::Unsupported,
            "invalid browser annotation reference".to_string(),
        ));
    }
    Ok(())
}

fn validate_command(command: &BrowserAnnotationCommand) -> Result<(), (WsErrorCode, String)> {
    if let BrowserAnnotationCommand::Clear { ids: Some(ids) } = command {
        if ids.len() > MAX_CLEAR_IDS
            || ids.iter().any(|id| {
                id.is_empty() || id.len() > MAX_TAB_REF || id.chars().any(char::is_control)
            })
        {
            return Err((
                WsErrorCode::Unsupported,
                "invalid annotation clear set".to_string(),
            ));
        }
    }
    Ok(())
}

fn annotate_gate(tab_id: &str) -> Result<(), (WsErrorCode, String)> {
    if !crate::host_perimeter::agentation_allowed(tab_id) {
        return Err((
            WsErrorCode::Forbidden,
            "annotation overlay is not available in agent tabs".to_string(),
        ));
    }
    Ok(())
}

async fn inject(
    host: &Arc<BrowserHost>,
    payload: Result<AnnotationPayload, (WsErrorCode, String)>,
    env: &HandlerEnv,
) -> PaneResult {
    let payload = payload?;
    validate_refs(
        &payload.tab_id,
        payload.session_id.as_deref(),
        payload.project_id.as_deref(),
    )?;
    annotate_gate(&payload.tab_id)?;
    let tabs = drivable_tab(
        host,
        &payload.tab_id,
        payload.session_id.as_deref(),
        payload.project_id.as_deref(),
        env,
    )?;
    let script = injection_script(&payload.tab_id, host.annotation_bridge_nonce());
    let out = super::controls::isolated_eval(&tabs, &payload.tab_id, &script, json!({})).await?;
    if out.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err((
            WsErrorCode::Unsupported,
            "annotation overlay injection failed".to_string(),
        ));
    }
    Ok(json!({ "ok": true }))
}

async fn command(host: &Arc<BrowserHost>, raw_payload: &Value, env: &HandlerEnv) -> PaneResult {
    if raw_payload.to_string().len() > MAX_COMMAND_PAYLOAD_BYTES {
        return Err((
            WsErrorCode::Unsupported,
            "annotation command is too large".to_string(),
        ));
    }
    let payload: AnnotationCommandPayload = parse(raw_payload)?;
    validate_refs(
        &payload.tab_id,
        payload.session_id.as_deref(),
        payload.project_id.as_deref(),
    )?;
    validate_command(&payload.command)?;
    annotate_gate(&payload.tab_id)?;
    let tabs = drivable_tab(
        host,
        &payload.tab_id,
        payload.session_id.as_deref(),
        payload.project_id.as_deref(),
        env,
    )?;
    let command = serde_json::to_value(&payload.command).map_err(|_| {
        (
            WsErrorCode::Unsupported,
            "malformed annotation command".to_string(),
        )
    })?;
    send_overlay_command(&tabs, &payload.tab_id, command).await
}

async fn send_overlay_command(
    tabs: &Arc<crate::browser_automation::engine::chromium::Tabs>,
    tab_id: &str,
    command: Value,
) -> PaneResult {
    let out = super::controls::isolated_eval(
        tabs,
        tab_id,
        OVERLAY_COMMAND,
        json!({ "command": command }),
    )
    .await?;
    if out.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(json!({}))
    } else {
        Err((
            WsErrorCode::NotFound,
            "annotation overlay is not injected".to_string(),
        ))
    }
}

async fn outbox(
    host: &Arc<BrowserHost>,
    payload: Result<AnnotationPayload, (WsErrorCode, String)>,
    env: &HandlerEnv,
) -> PaneResult {
    let payload = payload?;
    validate_refs(
        &payload.tab_id,
        payload.session_id.as_deref(),
        payload.project_id.as_deref(),
    )?;
    annotate_gate(&payload.tab_id)?;
    let tabs = known_tab(
        host,
        &payload.tab_id,
        payload.session_id.as_deref(),
        payload.project_id.as_deref(),
        env,
    )?;
    let raw_items = crate::browser_automation::drain_annotation_outbox(&payload.tab_id)
        .await
        .map_err(|_| {
            (
                WsErrorCode::Unsupported,
                "annotation outbox drain failed".to_string(),
            )
        })?;
    let mut items = Vec::new();
    let mut acks = Vec::new();
    for (index, raw) in raw_items.into_iter().enumerate() {
        // Every drained entry must be answered: the overlay retries a
        // negatively acknowledged post, but one dropped silently is lost.
        if index >= MAX_OUTBOX_ITEMS || raw.to_string().len() > MAX_OUTBOX_ITEM_BYTES {
            if let Some(ack) = overflow_ack(&raw, host.annotation_bridge_nonce()) {
                acks.push(ack);
            }
            continue;
        }
        let Some((ack, item)) = process_outbox_item(raw, host.annotation_bridge_nonce()) else {
            continue;
        };
        if let Some(item) = item {
            items.push(item);
        }
        acks.push(ack);
    }
    let mut ack_failures = 0usize;
    for ack in acks {
        if send_overlay_command(&tabs, &payload.tab_id, ack)
            .await
            .is_err()
        {
            ack_failures += 1;
        }
    }
    if ack_failures > 0 {
        log::warn!("[ws] browser_tab_annotation_outbox ack delivery failed count={ack_failures}");
    }
    Ok(json!({ "items": items }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxEnvelope {
    req_id: String,
    nonce: String,
    kind: String,
    #[serde(default)]
    payload: Value,
}

/// A negative acknowledgement for an entry this drain could not process, so
/// the overlay keeps it and retries instead of losing it silently. Entries
/// that fail the nonce check get nothing, exactly like invalid ones.
fn overflow_ack(raw: &Value, expected_nonce: &str) -> Option<Value> {
    let env: OutboxEnvelope = serde_json::from_value(raw.clone()).ok()?;
    if env.req_id.is_empty()
        || env.req_id.len() > MAX_TAB_REF
        || expected_nonce.is_empty()
        || !bool::from(env.nonce.as_bytes().ct_eq(expected_nonce.as_bytes()))
    {
        return None;
    }
    Some(json!({
        "type": "outbox_ack",
        "reqId": env.req_id,
        "ok": false,
        "error": "Host outbox overflow; retry",
    }))
}

fn process_outbox_item(raw: Value, expected_nonce: &str) -> Option<(Value, Option<Value>)> {
    let env: OutboxEnvelope = serde_json::from_value(raw).ok()?;
    if env.req_id.is_empty()
        || env.req_id.len() > MAX_TAB_REF
        || expected_nonce.is_empty()
        || !bool::from(env.nonce.as_bytes().ct_eq(expected_nonce.as_bytes()))
    {
        return None;
    }
    let (ok, id, item) = match env.kind.as_str() {
        "annotation" => {
            let id = uuid::Uuid::new_v4().simple().to_string();
            match sanitize_annotation(&env.payload, &id) {
                Some(annotation) => (
                    true,
                    Some(id.clone()),
                    Some(json!({ "kind": "annotation", "annotation": annotation })),
                ),
                None => (false, None, None),
            }
        }
        "action" => match sanitize_action(&env.payload) {
            Some(action) => (
                true,
                None,
                Some(json!({ "kind": "action", "action": action })),
            ),
            None => (false, None, None),
        },
        _ => (false, None, None),
    };
    let mut ack = json!({
        "type": "outbox_ack",
        "reqId": env.req_id,
        "ok": ok,
    });
    if let Some(id) = id {
        ack["id"] = json!(id);
    }
    if !ok {
        ack["error"] = json!("Invalid annotation payload");
    }
    Some((ack, item))
}

fn finite_number(value: &Value, min: f64, max: f64) -> Option<f64> {
    value
        .as_f64()
        .filter(|n| n.is_finite() && (min..=max).contains(n))
}

fn free_text_chars_allowed(s: &str) -> bool {
    s.chars()
        .all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
}

fn free_text_field(value: &Value, key: &str, max: usize) -> Option<String> {
    value
        .get(key)?
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= max && free_text_chars_allowed(s))
        .map(str::to_owned)
}

fn string_field(value: &Value, key: &str, max: usize) -> Option<String> {
    value
        .get(key)?
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control))
        .map(str::to_owned)
}

fn opt_string_field(value: &Value, key: &str, max: usize) -> Option<String> {
    value.get(key).and_then(|v| {
        v.as_str()
            .filter(|s| !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control))
            .map(str::to_owned)
    })
}

fn number_field(value: &Value, key: &str, min: f64, max: f64) -> Option<f64> {
    value.get(key).and_then(|v| finite_number(v, min, max))
}

fn sanitize_rect(value: &Value) -> Option<Value> {
    let x = number_field(value, "x", -MAX_COORD, MAX_COORD)?;
    let y = number_field(value, "y", -MAX_COORD, MAX_COORD)?;
    let width = number_field(value, "width", 0.0, MAX_COORD)?;
    let height = number_field(value, "height", 0.0, MAX_COORD)?;
    (width > 0.0 && height > 0.0)
        .then(|| json!({ "x": x, "y": y, "width": width, "height": height }))
}

fn sanitize_axis(value: &Value) -> Option<&str> {
    match value.as_str() {
        Some("horizontal") => Some("horizontal"),
        Some("vertical") => Some("vertical"),
        _ => None,
    }
}

fn sanitize_measurement(value: &Value) -> Option<Value> {
    let axis = value.get("axis").and_then(sanitize_axis)?;
    let mut out = json!({ "axis": axis });
    for key in ["positionPx", "deltaPx", "gapPx"] {
        if let Some(n) = number_field(value, key, -MAX_COORD, MAX_COORD) {
            out[key] = json!(n);
        }
    }
    if let Some(selector) = opt_string_field(value, "toSelector", MAX_SELECTOR) {
        out["toSelector"] = json!(selector);
    }
    Some(out)
}

fn sanitize_annotation(payload: &Value, id: &str) -> Option<Value> {
    let x = number_field(payload, "x", -MAX_COORD, MAX_COORD)?;
    let y = number_field(payload, "y", -MAX_COORD, MAX_COORD)?;
    let comment = free_text_field(payload, "comment", MAX_COMMENT)?;
    let element = string_field(payload, "element", MAX_SHORT_TEXT)?;
    let element_path = string_field(payload, "elementPath", MAX_SELECTOR)?;
    let kind = match payload.get("kind").and_then(Value::as_str) {
        Some("rectangle") => "rectangle",
        Some("guide") => "guide",
        Some("measurement") => "measurement",
        _ => "feedback",
    };
    let viewport_width = number_field(payload, "viewportWidth", 1.0, 10_000.0);
    let mut out = json!({
        "id": id,
        "x": x,
        "y": y,
        "comment": comment,
        "element": element,
        "elementPath": element_path,
        "kind": kind,
    });
    if let Some(width) = viewport_width {
        out["viewportWidth"] = json!(width);
    }
    if let Some(rect) = payload.get("boundingBox").and_then(sanitize_rect) {
        out["boundingBox"] = rect;
    }
    if let Some(measurement) = payload.get("measurement").and_then(sanitize_measurement) {
        out["measurement"] = measurement;
    }
    Some(out)
}

fn sanitize_action(payload: &Value) -> Option<Value> {
    let output = payload.get("output")?.as_str()?;
    if output.len() > MAX_OUTPUT_BYTES {
        return None;
    }
    let parsed: Value = serde_json::from_str(output).ok()?;
    match parsed.get("kind").and_then(Value::as_str)? {
        "screenshot_area" => {
            let rect = parsed.get("rect").and_then(sanitize_rect)?;
            let mut out = json!({ "kind": "screenshot_area", "rect": rect });
            if let Some(dpr) = number_field(&parsed, "dpr", 0.1, 10.0) {
                out["dpr"] = json!(dpr);
            }
            if let Some(width) = number_field(&parsed, "viewportWidth", 1.0, 10_000.0) {
                out["viewportWidth"] = json!(width);
            }
            Some(out)
        }
        "screenshot_area_cancelled" => Some(json!({ "kind": "screenshot_area_cancelled" })),
        "annotations_removed" => {
            let ids = parsed.get("ids")?.as_array()?;
            if ids.len() > MAX_REMOVED_IDS {
                return None;
            }
            let ids: Vec<String> = ids
                .iter()
                .filter_map(|id| {
                    id.as_str().filter(|s| {
                        !s.is_empty() && s.len() <= MAX_TAB_REF && !s.chars().any(char::is_control)
                    })
                })
                .map(str::to_owned)
                .collect();
            (!ids.is_empty()).then(|| json!({ "kind": "annotations_removed", "ids": ids }))
        }
        "guides_changed" => {
            let stream = opt_string_field(&parsed, "stream", 64)?;
            let revision = number_field(&parsed, "revision", 0.0, 1_000_000_000.0)?;
            let guides = parsed.get("guides")?.as_array()?;
            if guides.len() > MAX_GUIDES {
                return None;
            }
            let mut clean = Vec::with_capacity(guides.len());
            for guide in guides {
                let id = string_field(guide, "id", MAX_TAB_REF)?;
                let axis = guide.get("axis").and_then(sanitize_axis)?;
                let position = number_field(guide, "positionPx", 0.0, MAX_COORD)?;
                let mut item = json!({
                    "id": id,
                    "axis": axis,
                    "positionPx": position,
                    "commented": guide.get("commented").and_then(Value::as_bool).unwrap_or(false),
                });
                if let Some(delta) = number_field(guide, "deltaPx", -MAX_COORD, MAX_COORD) {
                    item["deltaPx"] = json!(delta);
                }
                if let Some(selector) = opt_string_field(guide, "targetSelector", MAX_SELECTOR) {
                    item["targetSelector"] = json!(selector);
                }
                clean.push(item);
            }
            let mut out = json!({
                "kind": "guides_changed",
                "stream": stream,
                "revision": revision,
                "guides": clean,
            });
            if let Some(height) = number_field(&parsed, "viewportHeight", 1.0, 10_000.0) {
                out["viewportHeight"] = json!(height);
            }
            Some(out)
        }
        _ => None,
    }
}

/// Dispatch one typed command through the overlay host element. The injection
/// owns the listener in whichever isolated world mounted the overlay, so this
/// also works when Chromium hands a later `createIsolatedWorld` call a fresh
/// context. The command itself travels as a native CDP argument object.
const OVERLAY_COMMAND: &str = r#"function(p) {
  var host = document.getElementById('termul-agentation-host');
  if (!host || !p || !p.command) return { ok: false };
  try {
    host.setAttribute('data-troupe-command', JSON.stringify(p.command));
    host.dispatchEvent(new Event('troupe-annotate-command'));
    return { ok: true };
  } catch (_) {
    return { ok: false };
  }
}"#;

fn injection_script(tab_id: &str, nonce: &str) -> String {
    let toolbar = include_str!("../../../resources/agentation-toolbar.js");
    let wrapped = crate::browser_tab_manager::wrap_agentation_toolbar_script(toolbar, Some(nonce));
    let tab = serde_json::to_string(tab_id).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"function() {{
  if (document.getElementById('termul-agentation-host')) return {{ ok: true, already: true }};
  if (!document.body) return {{ ok: false }};
  window.__TERMUL_TAB_ID__ = {tab};
  window.__TERMUL_ANNOTATION_MODE__ = true;
{wrapped}
  var host = document.getElementById('termul-agentation-host');
  if (!host || !window.__TROUPE_ANNOTATE__) return {{ ok: false }};
  host.addEventListener('troupe-annotate-command', function() {{
    var raw = host.getAttribute('data-troupe-command');
    host.removeAttribute('data-troupe-command');
    if (!raw) return;
    try {{
      var cmd = JSON.parse(raw);
      if (window.__TROUPE_ANNOTATE__ && typeof window.__TROUPE_ANNOTATE__.dispatch === 'function') {{
        window.__TROUPE_ANNOTATE__.dispatch(cmd);
      }}
    }} catch (_) {{}}
  }});
  return {{ ok: true, already: false }};
}}"#
    )
}

#[cfg(test)]
#[path = "browser_pane_annotate_tests.rs"]
mod tests;
