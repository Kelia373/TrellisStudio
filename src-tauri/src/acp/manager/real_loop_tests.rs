//! Real command-loop / driver-teardown coverage for prompt-turn terminators:
//! a scripted mock ACP agent (python3, stdio JSON-RPC) is spawned through
//! `AcpManager::spawn`, so the production `SendPrompt` arm, `race_turn`
//! deadline handling and the `run_agent` crash teardown all run. The prompt
//! goes through the shared prompt-turn service exactly as on `/ws` and desktop.
//! A missing interpreter fails loudly; `TERMUL_SKIP_REAL_LOOP_TESTS=1` skips.

use super::*;
use crate::acp::provider_errors::{ACP_PROVIDER_REQUEST_REJECTED, ACP_PROVIDER_SESSION_LIMIT};
use crate::web::prompt_turn::{
    accept_prompt_turn, complete_prompt_turn, PromptAdmission, PromptTurnRequest,
};
use crate::web::sink::ReplayResult;
use crate::web::{EventStream, StreamItem, WsRelaySink};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub(crate) const MOCK_AGENT: &str = r#"
import json, os, subprocess, sys, time, uuid

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

def chunk(text, sid="mock-1"):
    send({"jsonrpc": "2.0", "method": "session/update", "params": {
        "sessionId": sid,
        "update": {"sessionUpdate": "agent_message_chunk",
                   "content": {"type": "text", "text": text}}}})

hung = None
auth = None
sessions = 0
elicit_prompt = None
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method, rid = msg.get("method"), msg.get("id")
    if method is None and rid in (901, 902, 903):
        # A tool permission request: report the chosen option and finish the
        # prompt that raised it.
        outcome = msg.get("result", {}).get("outcome", {})
        chosen = outcome.get("optionId", outcome.get("outcome"))
        chunk("perm=" + str(chosen))
        if hung is not None:
            send({"jsonrpc": "2.0", "id": hung, "result": {"stopReason": "end_turn"}})
            hung = None
    elif method is None and rid == 950:
        # Codex device-code sign-in: accept waits for the login, then
        # completes the elicitation and resolves authenticate.
        if msg.get("result", {}).get("action") == "accept":
            send({"jsonrpc": "2.0", "method": "elicitation/complete",
                  "params": {"elicitationId": "login-1"}})
            send({"jsonrpc": "2.0", "id": auth, "result": {}})
        else:
            send({"jsonrpc": "2.0", "id": auth, "error": {
                "code": -32800, "message": "device code sign-in was cancelled"}})
        auth = None
    elif method is None and rid == 960:
        chunk("elicitation " + str(msg.get("result", {}).get("action")))
        send({"jsonrpc": "2.0", "id": elicit_prompt, "result": {"stopReason": "end_turn"}})
        elicit_prompt = None
    elif method == "authenticate":
        auth = rid
        send({"jsonrpc": "2.0", "id": 950, "method": "elicitation/create", "params": {
            "mode": "url", "requestId": rid, "elicitationId": "login-1",
            "url": "https://auth.example.com/device",
            "message": "Sign in and enter this code: ABCD-1234"}})
    elif method == "initialize":
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "protocolVersion": 1,
            "agentCapabilities": {"loadSession": True,
                                  "sessionCapabilities": {"close": {}, "resume": {}}},
            "authMethods": []}})
    elif method == "session/new":
        time.sleep(float(os.environ.get("MOCK_SESSION_NEW_DELAY", "0")))
        sessions += 1
        ids = os.environ.get("MOCK_SESSION_IDS")
        sid = str(uuid.uuid4()) if ids == "unique" else "mock-%d" % sessions if ids == "1" else "mock-1"
        result = {"sessionId": sid}
        modes_env = os.environ.get("MOCK_MODES")
        if modes_env == "opencode":
            result["modes"] = {"currentModeId": "build", "availableModes": [
                {"id": "build", "name": "Build"},
                {"id": "plan", "name": "Plan"}]}
        elif modes_env == "claude":
            result["modes"] = {"currentModeId": "bypassPermissions", "availableModes": [
                {"id": "bypassPermissions", "name": "Bypass permissions"},
                {"id": "default", "name": "Default"},
                {"id": "plan", "name": "Plan"}]}
        send({"jsonrpc": "2.0", "id": rid, "result": result})
    elif method == "session/set_mode":
        wanted = msg.get("params", {}).get("modeId", "")
        fail = os.environ.get("MOCK_SET_MODE_FAIL", "")
        if fail == "1" or fail == wanted:
            send({"jsonrpc": "2.0", "id": rid, "error": {
                "code": -32603, "message": "mode switch rejected"}})
        else:
            send({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method == "session/prompt":
        # A bot session prepends its standing-instructions preamble as a
        # separate block; the user's prompt is the last block.
        text = msg["params"]["prompt"][-1].get("text", "")
        if text == "ok":
            chunk("hello")
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        elif text == "soul-probe":
            joined = "\n".join(b.get("text", "") for b in msg["params"]["prompt"]
                               if b.get("type") == "text")
            seen = [t for t in ("SOUL-V1", "SOUL-V2", "SOUL-V3") if t in joined]
            chunk("SAW=" + (",".join(seen) if seen else "NONE") +
                  " SUPERSEDES=" + ("yes" if "supersedes" in joined else "no"))
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        elif text == "autonomous":
            # Ends the turn, then keeps working with no prompt open.
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
            time.sleep(0.3)
            chunk("on my own")
        elif text == "background":
            # Claude Code's run_in_background: the call completes without
            # terminal_exit, which arrives after the turn ended.
            def tool(update):
                send({"jsonrpc": "2.0", "method": "session/update", "params": {
                    "sessionId": "mock-1", "update": dict(update, toolCallId="bg-1")}})
            tool({"sessionUpdate": "tool_call", "status": "pending", "title": "Terminal",
                  "kind": "execute", "_meta": {"terminal_info": {"terminal_id": "bg-1"}}})
            tool({"sessionUpdate": "tool_call_update",
                  "rawInput": {"command": "sleep 1", "description": "Wait a second"}})
            tool({"sessionUpdate": "tool_call_update", "status": "completed"})
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
            time.sleep(0.3)
            tool({"sessionUpdate": "tool_call_update", "_meta": {"terminal_exit": {
                "terminal_id": "bg-1", "exit_code": None, "signal": None}}})
        elif text in ("shell-hang", "ask-shell", "leave-open"):
            # A terminal call open when the turn ends: a Codex shell already
            # running, or a Claude Bash call waiting on its permission.
            status = "pending" if text == "ask-shell" else "in_progress"
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": "mock-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "sh-1", "status": status,
                    "title": "npm run watch", "kind": "execute",
                    "rawInput": {"command": "npm run watch"},
                    "_meta": {"terminal_info": {"terminal_id": "sh-1"}}}}})
            if text == "ask-shell":
                send({"jsonrpc": "2.0", "id": 901, "method": "session/request_permission",
                      "params": {"sessionId": "mock-1",
                                 "toolCall": {"toolCallId": "sh-1", "title": "npm run watch"},
                                 "options": [{"optionId": "allow", "name": "Allow",
                                              "kind": "allow_once"}]}})
            if text == "leave-open":
                send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
            else:
                hung = rid
        elif text == "stray":
            # Ends the turn, then opens a call of its own outside any turn.
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
            time.sleep(0.3)
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": "mock-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "stray-1",
                    "status": "in_progress", "title": "Read notes", "kind": "read"}}})
        elif text == "rpcfail":
            send({"jsonrpc": "2.0", "id": rid,
                  "error": {"code": -32000, "message": "mock failure"}})
        elif text == "leaky":
            send({"jsonrpc": "2.0", "id": rid,
                  "error": {"code": -32603, "message": "Internal error",
                            "data": {"headers": {"authorization": "Bearer sk-test"}}}})
        elif text == "providerlimit":
            send({"jsonrpc": "2.0", "id": rid,
                  "error": {"code": -32603,
                            "message": "You've hit your session limit",
                            "data": {"errorKind": "rate_limit"}}})
        elif text == "rejected":
            send({"jsonrpc": "2.0", "id": rid,
                  "error": {"code": -32603, "message": "Internal error",
                            "data": {"status": 400}}})
        elif text.startswith("codexlimit"):
            send({"jsonrpc": "2.0", "id": rid, "error": {
                "code": -32603, "message": "Codex reached its usage limit",
                "data": {"errorKind": "rate_limited"}}})
        elif text.startswith("antigravitylimit"):
            # Antigravity at its quota: the limit message as agent text, then
            # a normal end of turn.
            body = "Usage Limit Reached\n\nYou have reached your current quota for this period."
            reset = text[len("antigravitylimit"):].strip()
            if reset:
                body += " Your limit will reset in " + reset + "."
            chunk(body, msg["params"]["sessionId"])
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        elif text.startswith("Trellis moved this chat from Antigravity") or (
            text.startswith("Trellis continued this chat because the") and "Antigravity account" in text):
            chunk("antigravity_home=" + os.environ.get("GEMINI_HOME", ""), msg["params"]["sessionId"])
            if os.environ.get("MOCK_NOTICE_HANG") == "1":
                hung = rid
            else:
                send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        elif text.startswith("Trellis moved this chat from Codex") or (
            text.startswith("Trellis continued this chat because the") and "Codex account" in text):
            chunk("codex_home=" + os.environ.get("CODEX_HOME", ""), msg["params"]["sessionId"])
            if os.environ.get("MOCK_NOTICE_HANG") == "1":
                hung = rid
            else:
                send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        elif text.startswith("limit:"):
            # Claude Code at its plan limit: a usage update says the window is
            # rejected, and the turn stays open until it is cancelled.
            hung = rid
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": msg["params"]["sessionId"], "update": {
                    "sessionUpdate": "usage_update", "used": 10, "size": 100,
                    "_meta": {"_claude/rateLimit": {
                        "status": "rejected", "resetsAt": int(text[len("limit:"):]),
                        "rateLimitType": "five_hour", "utilization": 1.0}}}}})
        elif text.startswith("Trellis "):
            chunk("config_dir=" + os.environ.get("CLAUDE_CONFIG_DIR", ""), msg["params"]["sessionId"])
            if os.environ.get("MOCK_NOTICE_HANG") == "1":
                hung = rid
            else:
                send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        elif text.startswith("elicit-url:"):
            elicit_prompt = rid
            send({"jsonrpc": "2.0", "id": 960, "method": "elicitation/create", "params": {
                "sessionId": "mock-1", "mode": "url", "elicitationId": "e-1",
                "url": text[len("elicit-url:"):], "message": "Open this link"}})
        elif text == "browser":
            subprocess.run([os.environ["BROWSER"], "https://auth.example.com/login?state=mock"],
                           check=True)
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        elif text == "crash":
            chunk("partial")
            sys.exit(3)
        elif text == "pid":
            chunk("pid=%d" % os.getpid(), msg["params"]["sessionId"])
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        elif text == "hang":
            hung = rid  # answered only by session/cancel
        elif text == "ask-edit":
            hung = rid  # answered by the client's permission response (rid 903)
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": "mock-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "ed-1", "status": "pending",
                    "title": "Edit README", "kind": "edit",
                    "rawInput": {"path": "README.md"}}}})
            allow_always_only = os.environ.get("MOCK_ALLOW_ALWAYS_ONLY") == "1"
            send({"jsonrpc": "2.0", "id": 903, "method": "session/request_permission",
                  "params": {"sessionId": "mock-1",
                             "toolCall": {"toolCallId": "ed-1", "title": "Edit README",
                                          "kind": "edit"},
                             "options": ([{"optionId": "always", "name": "Allow always",
                                           "kind": "allow_always"},
                                          {"optionId": "deny", "name": "Deny",
                                           "kind": "reject_once"}]
                                         if allow_always_only else
                                         [{"optionId": "allow", "name": "Allow",
                                           "kind": "allow_once"},
                                          {"optionId": "deny", "name": "Deny",
                                           "kind": "reject_once"}])}})
        elif text.endswith("ask-tool"):
            hung = rid  # answered by the client's permission response (rid 902)
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": "mock-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "bt-1", "status": "pending",
                    "title": "Call bot_reply tool", "kind": "other",
                    "rawInput": {"mail_id": "m-1", "body": "hi"}}}})
            allow_always_only = os.environ.get("MOCK_ALLOW_ALWAYS_ONLY") == "1"
            send({"jsonrpc": "2.0", "id": 902, "method": "session/request_permission",
                  "params": {"sessionId": "mock-1",
                             "toolCall": {"toolCallId": "bt-1", "title": "Call bot_reply tool"},
                             "options": ([{"optionId": "always", "name": "Allow always",
                                           "kind": "allow_always"},
                                          {"optionId": "deny", "name": "Deny",
                                           "kind": "reject_once"}]
                                         if allow_always_only else
                                         [{"optionId": "allow", "name": "Allow",
                                           "kind": "allow_once"},
                                          {"optionId": "deny", "name": "Deny",
                                           "kind": "reject_once"}])}})
        elif text == "ask":
            hung = rid  # a permission request first, then answered by cancel
            send({"jsonrpc": "2.0", "id": 900, "method": "session/request_permission",
                  "params": {"sessionId": "mock-1",
                             "toolCall": {"toolCallId": "tc-1", "title": "run a tool"},
                             "options": [{"optionId": "allow", "name": "Allow",
                                          "kind": "allow_once"}]}})
        # "stuck": never answered, and session/cancel is ignored
    elif method == "session/cancel":
        if hung is not None:
            send({"jsonrpc": "2.0", "id": hung, "result": {"stopReason": "cancelled"}})
            hung = None
    elif method == "session/close":
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method == "session/resume" and os.environ.get("MOCK_RESUME_OK") == "1":
        time.sleep(float(os.environ.get("MOCK_RESUME_DELAY", "0")))
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method in ("session/load", "session/resume"):
        send({"jsonrpc": "2.0", "id": rid,
              "error": {"code": -32603, "message": "reopen reached the agent"}})
"#;

/// Serializes every test that reads or writes process-global ACP timeout state:
/// the in-process idle-timeout override and the environment variables
/// `TERMUL_ACP_TURN_IDLE_TIMEOUT_SECS`, `TERMUL_ACP_TURN_TIMEOUT_SECS`,
/// `TERMUL_ACP_SESSION_NEW_TIMEOUT_SECS` and
/// `TERMUL_ACP_SESSION_REOPEN_TIMEOUT_SECS`. It covers all real-loop tests and
/// the override and precedence tests in `manager/tests.rs`. A real-loop test
/// therefore never inherits another test's timeout, and vice versa.
pub(crate) static TIMEOUT_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Opt-out for hosts without a Python interpreter. Without it a missing
/// interpreter is a hard failure: these are the only tests that drive the
/// production `SendPrompt` arm, `race_turn` and the crash teardown.
pub(crate) const SKIP_ENV: &str = "TERMUL_SKIP_REAL_LOOP_TESTS";

/// First interpreter on PATH that runs (`python3`, then `python` for
/// Windows runners).
pub(crate) fn find_python() -> Option<&'static str> {
    // The launcher refreshes PATH from the Windows registry. Pin the exact
    // interpreter that passed the probe so a Store alias cannot replace it.
    static PYTHON: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    PYTHON
        .get_or_init(|| {
            ["python3", "python"].into_iter().find_map(|candidate| {
                let output = std::process::Command::new(candidate)
                    .args(["-c", "import sys; print(sys.executable)"])
                    .output()
                    .ok()?;
                let path = String::from_utf8(output.stdout).ok()?;
                let path = path.trim();
                (output.status.success() && std::path::Path::new(path).is_file())
                    .then(|| path.to_owned())
            })
        })
        .as_deref()
}

/// Applies the 1 s idle window for the lifetime of the guard.
struct IdleTimeoutGuard;

impl IdleTimeoutGuard {
    fn set(secs: u64) -> Self {
        set_turn_idle_timeout_override(Some(secs));
        Self
    }
}

impl Drop for IdleTimeoutGuard {
    fn drop(&mut self) {
        set_turn_idle_timeout_override(None);
    }
}

/// Timeout env vars the harness exercises (`turn_idle_timeout()`,
/// `resolved_turn_timeout()`, `session_new_timeout()`, `session_reopen_timeout()`).
/// They take precedence over the in-process override the idle-timeout test
/// sets, so a developer/CI environment that configures one would change every
/// real-loop turn's deadlines.
const TURN_TIMEOUT_ENV_VARS: [&str; 8] = [
    "TERMUL_ACP_TURN_IDLE_TIMEOUT_SECS",
    "TERMUL_ACP_TURN_TIMEOUT_SECS",
    "TERMUL_ACP_SESSION_NEW_TIMEOUT_SECS",
    "TERMUL_ACP_SESSION_REOPEN_TIMEOUT_SECS",
    "TROUPE_ACP_TURN_IDLE_TIMEOUT_SECS",
    "TROUPE_ACP_TURN_TIMEOUT_SECS",
    "TROUPE_ACP_SESSION_NEW_TIMEOUT_SECS",
    "TROUPE_ACP_SESSION_REOPEN_TIMEOUT_SECS",
];

/// Clears the ambient turn-timeout env vars for the harness lifetime (the
/// caller holds [`TIMEOUT_TEST_LOCK`]) and restores them on drop.
struct TurnTimeoutEnvGuard(Vec<(&'static str, Option<std::ffi::OsString>)>);

impl TurnTimeoutEnvGuard {
    fn clear() -> Self {
        let saved = TURN_TIMEOUT_ENV_VARS
            .into_iter()
            .map(|name| {
                let previous = std::env::var_os(name);
                std::env::remove_var(name);
                (name, previous)
            })
            .collect();
        Self(saved)
    }
}

impl Drop for TurnTimeoutEnvGuard {
    fn drop(&mut self) {
        for (name, previous) in self.0.drain(..) {
            match previous {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }
}

/// Upper bound for one turn; a wedged loop fails the test instead of hanging.
const RUN_TIMEOUT: Duration = Duration::from_secs(60);

/// Sink that records every event it is handed, in order.
#[derive(Default)]
struct EventLog(Mutex<Vec<(String, serde_json::Value)>>);

impl EventSink for EventLog {
    fn emit(&self, event: &crate::web::sink::AcpEvent) {
        self.0
            .lock()
            .push((event.type_.to_string(), event.payload.clone()));
    }
}

impl EventLog {
    /// `type` (without the `acp:` prefix) and `reason` of every lifecycle
    /// event seen, in order.
    fn lifecycle(&self) -> Vec<(String, Option<String>)> {
        self.0
            .lock()
            .iter()
            .filter_map(|(type_, payload)| {
                let name = type_.strip_prefix("acp:").unwrap_or(type_);
                matches!(
                    name,
                    "agent_crashed" | "agent_error" | "session_closed" | "agent_disconnected"
                )
                .then(|| {
                    (
                        name.to_string(),
                        payload["reason"].as_str().map(str::to_string),
                    )
                })
            })
            .collect()
    }

    /// Order of the `prompt_complete` terminators and `session_closed` events.
    fn terminators_and_closes(&self) -> Vec<(String, serde_json::Value)> {
        self.0
            .lock()
            .iter()
            .filter(|(type_, _)| {
                let name = type_.strip_prefix("acp:").unwrap_or(type_);
                name == "prompt_complete" || name == "session_closed"
            })
            .map(|(type_, payload)| {
                (
                    type_.strip_prefix("acp:").unwrap_or(type_).to_string(),
                    payload.clone(),
                )
            })
            .collect()
    }
}

struct Harness {
    /// Two extra sinks beside the relay: every sink must see every lifecycle
    /// event.
    logs: [Arc<EventLog>; 2],
    acp: Arc<AcpManager>,
    relay: Arc<WsRelaySink>,
    agent_id: AgentId,
    session_id: SessionId,
    rx: EventStream,
    dir: PathBuf,
    /// Durable store shared by relay and manager (`start_with_persistence`).
    persistence: Option<Arc<SessionPersistence>>,
    // Field order matters: the override is cleared and the env restored before
    // the serialization lock is released.
    _idle_timeout: Option<IdleTimeoutGuard>,
    _env: TurnTimeoutEnvGuard,
    _serial: tokio::sync::MutexGuard<'static, ()>,
}

impl Harness {
    /// `None` only when the host opted out via `TERMUL_SKIP_REAL_LOOP_TESTS=1`;
    /// a missing interpreter otherwise panics rather than passing vacuously.
    async fn start() -> Option<Self> {
        Self::start_inner(false, None, None, &[]).await
    }

    /// Like [`Self::start`], but relay and manager share a real
    /// `SessionPersistence` in a temp dir, exactly as on the standalone server.
    async fn start_with_persistence() -> Option<Self> {
        Self::start_inner(true, None, None, &[]).await
    }

    /// Durable harness whose session is created with an explicit project id,
    /// as `create_session` hands over a resolved `projectId`.
    async fn start_with_project(project_id: &str) -> Option<Self> {
        Self::start_inner(true, Some(project_id), None, &[]).await
    }

    /// Harness whose session is bound to `bot` (its host-injected
    /// collaboration tools are auto-approved by the host).
    async fn start_bot(bot: crate::bots::SessionPackage) -> Option<Self> {
        Self::start_inner(false, None, Some(bot), &[]).await
    }

    /// Bot harness whose scripted mock agent gets extra per-spawn env vars.
    async fn start_bot_with_env(
        bot: crate::bots::SessionPackage,
        env: &[(&str, &str)],
    ) -> Option<Self> {
        Self::start_inner(false, None, Some(bot), env).await
    }

    /// Harness whose scripted mock agent is launched with extra environment
    /// variables (never process-global env, so parallel tests cannot leak
    /// their mock script into each other).
    async fn start_with_env(env: &[(&str, &str)]) -> Option<Self> {
        Self::start_inner(false, None, None, env).await
    }

    /// Durable variant of [`Self::start_with_env`].
    async fn start_with_persistence_env(env: &[(&str, &str)]) -> Option<Self> {
        Self::start_inner(true, None, None, env).await
    }

    async fn start_inner(
        durable: bool,
        project_id: Option<&str>,
        bot: Option<crate::bots::SessionPackage>,
        mock_env: &[(&str, &str)],
    ) -> Option<Self> {
        let Some(python) = find_python() else {
            if std::env::var(SKIP_ENV).as_deref() == Ok("1") {
                eprintln!("SKIP real_loop_tests: no python interpreter ({SKIP_ENV}=1)");
                return None;
            }
            panic!(
                "real_loop_tests need `python3` (or `python`) on PATH to run the mock ACP \
                 agent; install it or set {SKIP_ENV}=1 to skip these tests explicitly"
            );
        };
        let serial = TIMEOUT_TEST_LOCK.lock().await;
        let env = TurnTimeoutEnvGuard::clear();
        let dir = std::env::temp_dir().join(format!("termul-real-loop-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("mock_agent.py");
        std::fs::write(&script, MOCK_AGENT).unwrap();
        let logs = [Arc::new(EventLog::default()), Arc::new(EventLog::default())];
        let extra = |relay: &Arc<WsRelaySink>| -> Vec<Arc<dyn EventSink>> {
            vec![relay.clone(), logs[0].clone(), logs[1].clone()]
        };
        let (persistence, relay, acp) = if durable {
            let persistence = SessionPersistence::open(dir.join("sessions"))
                .await
                .expect("open session persistence");
            let relay = Arc::new(WsRelaySink::with_persistence(64, persistence.clone()));
            let acp = Arc::new(AcpManager::with_persistence(
                extra(&relay),
                persistence.clone(),
            ));
            (Some(persistence), relay, acp)
        } else {
            let relay = Arc::new(WsRelaySink::new());
            let acp = Arc::new(AcpManager::new(extra(&relay)));
            (None, relay, acp)
        };
        let spawned = acp
            .spawn(AgentConfig {
                trusted_base_config_id: None,
                config_id: None,
                name: "mock-agent".to_string(),
                command: python.to_string(),
                args: vec!["-u".to_string(), script.to_string_lossy().to_string()],
                env: mock_env
                    .iter()
                    .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
                    .collect(),
                allow_terminal: false,
            })
            .await
            .expect("mock agent initializes");
        let session = acp
            .new_session_with_context(
                &spawned.agent_id,
                dir.to_string_lossy().to_string(),
                vec![],
                SessionCreationContext {
                    project_id: project_id.map(str::to_string),
                    bot,
                    ..SessionCreationContext::default()
                },
            )
            .await
            .expect("mock session");
        let session_id = session.session_id;
        relay.seed_session_for_test(&session_id.0);
        let (_client, rx, replay, _) = relay
            .subscribe(&session_id.0, None, None, &CancellationToken::new())
            .await;
        assert!(matches!(replay, ReplayResult::Ok(_)));
        Some(Self {
            logs,
            acp,
            relay,
            agent_id: spawned.agent_id,
            session_id,
            rx,
            dir,
            persistence,
            _idle_timeout: None,
            _env: env,
            _serial: serial,
        })
    }

    /// Bound the next turns' idle window (cleared when the harness drops).
    fn set_idle_timeout(&mut self, secs: u64) {
        self._idle_timeout = Some(IdleTimeoutGuard::set(secs));
    }

    fn request(&self, text: &str, turn_id: &str) -> PromptTurnRequest {
        let blocks = vec![ContentBlock::Text(
            agent_client_protocol::schema::v1::TextContent::new(text),
        )];
        PromptTurnRequest {
            agent_id: self.agent_id.clone(),
            session_id: self.session_id.clone(),
            content: blocks.clone(),
            record_content: blocks,
            turn_id: Some(turn_id.to_string()),
        }
    }

    /// Run one prompt through the shared service; the result is the turn's
    /// reply (stop reason or the manager error).
    async fn run(&self, text: &str, turn_id: &str) -> Result<StopReason, String> {
        let turn = async {
            match accept_prompt_turn(&self.acp, &self.relay, self.request(text, turn_id)).await {
                Ok(PromptAdmission::Running(running)) => {
                    complete_prompt_turn(&self.acp, running).await
                }
                Ok(PromptAdmission::Receipt(_)) => Err("unexpected receipt".to_string()),
                Err(error) => Err(error.into_message()),
            }
        };
        tokio::time::timeout(RUN_TIMEOUT, turn)
            .await
            .unwrap_or_else(|_| panic!("turn `{text}` did not finish within {RUN_TIMEOUT:?}"))
    }

    /// Session events up to and including the first `prompt_complete`, then
    /// whatever else arrives in a short settle window (a second terminator
    /// would show up there).
    async fn events_through_terminator(&mut self) -> Vec<(String, serde_json::Value)> {
        let mut seen = Vec::new();
        loop {
            let Some(StreamItem::Event(event)) =
                tokio::time::timeout(Duration::from_secs(30), self.rx.recv())
                    .await
                    .expect("terminator arrives")
            else {
                panic!("subscription ended or produced a gap before the terminator");
            };
            let done = event.type_ == "prompt_complete";
            seen.push((event.type_.clone(), event.payload.clone()));
            if done {
                break;
            }
        }
        loop {
            match tokio::time::timeout(Duration::from_millis(400), self.rx.recv()).await {
                Ok(Some(StreamItem::Event(event))) => {
                    seen.push((event.type_.clone(), event.payload.clone()));
                }
                Ok(Some(StreamItem::Gap(sid))) => panic!("unexpected gap frame for {sid}"),
                Ok(None) | Err(_) => break,
            }
        }
        seen
    }

    async fn finish(self) {
        let _ = self.acp.kill(&self.agent_id).await;
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn kinds(events: &[(String, serde_json::Value)]) -> Vec<&str> {
    events
        .iter()
        .filter(|(kind, _)| {
            matches!(
                kind.as_str(),
                "user_prompt" | "message_chunk" | "agent_error" | "prompt_complete"
            )
        })
        .map(|(kind, _)| kind.as_str())
        .collect()
}

fn terminators(events: &[(String, serde_json::Value)]) -> Vec<&serde_json::Value> {
    events
        .iter()
        .filter(|(kind, _)| kind == "prompt_complete")
        .map(|(_, payload)| payload)
        .collect()
}

/// Normal turn: the `user_prompt` (sequenced by the accept hook on the driver
/// thread) precedes the agent's chunk, which precedes the one terminator.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn normal_turn_orders_user_prompt_chunk_terminator() {
    let Some(mut h) = Harness::start().await else {
        return;
    };
    assert_eq!(h.run("ok", "t1").await.unwrap(), StopReason::EndTurn);
    let events = h.events_through_terminator().await;
    assert_eq!(
        kinds(&events),
        vec!["user_prompt", "message_chunk", "prompt_complete"]
    );
    let done = terminators(&events);
    assert_eq!(done[0]["stopReason"], "end_turn");
    assert_eq!(done[0]["turnId"], "t1");
    h.finish().await;
}

/// The production spawn path installs the browser-open shim: the agent's
/// `$BROWSER <url>` reaches every sink as an agent-level
/// `acp:browser_open_request` carrying that URL. The shim exists only on POSIX
/// hosts, so this test is POSIX only.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_browser_open_reaches_every_sink_as_a_browser_open_request() {
    let Some(h) = Harness::start().await else {
        return;
    };
    assert_eq!(h.run("browser", "t1").await.unwrap(), StopReason::EndTurn);
    let expected = (
        crate::acp::events::EVENT_BROWSER_OPEN_REQUEST.to_string(),
        serde_json::json!({
            "agentId": h.agent_id.0,
            "url": "https://auth.example.com/login?state=mock",
        }),
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    for log in &h.logs {
        while !log.0.lock().contains(&expected) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "no browser_open_request reached the sink: {:?}",
                log.0.lock()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    h.finish().await;
}

/// An agent RPC error: `agent_error` + exactly one `error` terminator; the
/// claim is released so the next prompt runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rpc_error_turn_emits_one_error_terminator_and_releases_the_claim() {
    let Some(mut h) = Harness::start().await else {
        return;
    };
    let error = h.run("rpcfail", "t1").await.unwrap_err();
    assert!(error.contains("mock failure"), "{error}");
    let events = h.events_through_terminator().await;
    assert_eq!(
        kinds(&events),
        vec!["user_prompt", "agent_error", "prompt_complete"]
    );
    assert_eq!(terminators(&events)[0]["stopReason"], "error");
    assert_eq!(terminators(&events)[0]["turnId"], "t1");

    assert_eq!(h.run("ok", "t2").await.unwrap(), StopReason::EndTurn);
    h.finish().await;
}

/// The raw JSON-RPC `data` of a failed prompt (here a bearer token) never
/// reaches the client that sent the prompt.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_prompt_reply_omits_the_error_data() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let error = h.run("leaky", "t1").await.unwrap_err();
    assert_eq!(error, "Internal error");
    h.finish().await;
}

/// A provider refusal keeps its stable code on both the `agent_error` event
/// and the turn reply; an unrecognized RPC failure carries neither.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn provider_failure_carries_a_stable_code_on_the_event_and_the_reply() {
    let Some(mut h) = Harness::start().await else {
        return;
    };
    let error = h.run("providerlimit", "t1").await.unwrap_err();
    assert!(
        error.starts_with(&format!(
            "{ACP_PROVIDER_SESSION_LIMIT}: You've hit your session limit"
        )),
        "{error}"
    );
    let events = h.events_through_terminator().await;
    let (_, payload) = events
        .iter()
        .find(|(kind, _)| kind == "agent_error")
        .expect("agent_error event");
    assert_eq!(payload["providerCode"], "provider_session_limit");

    let error = h.run("rejected", "t2").await.unwrap_err();
    assert!(error.starts_with(ACP_PROVIDER_REQUEST_REJECTED), "{error}");
    let events = h.events_through_terminator().await;
    let (_, payload) = events
        .iter()
        .find(|(kind, _)| kind == "agent_error")
        .expect("agent_error event");
    assert_eq!(payload["providerCode"], "provider_request_rejected");

    let error = h.run("rpcfail", "t3").await.unwrap_err();
    assert_eq!(error, "mock failure");
    let events = h.events_through_terminator().await;
    let (_, payload) = events
        .iter()
        .find(|(kind, _)| kind == "agent_error")
        .expect("agent_error event");
    assert!(payload.get("providerCode").is_none());
    h.finish().await;
}

/// A start failure reports the agent's last stderr lines, masked, in the
/// rejection detail; the failure stays untagged (not a launch refusal).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn start_failure_detail_embeds_the_masked_stderr_tail() {
    let Some(python) = find_python() else {
        return;
    };
    let _serial = TIMEOUT_TEST_LOCK.lock().await;
    let script = "import sys\n\
        sys.stderr.write('fatal: runtime is missing\\n')\n\
        sys.stderr.write('ANTHROPIC_API_KEY=sk-ant-0123456789abcdef0123\\n')\n\
        sys.stderr.flush()\n\
        sys.exit(1)\n";
    let acp = AcpManager::new(vec![]);
    let error = acp
        .spawn(AgentConfig {
            trusted_base_config_id: None,
            config_id: Some("custom-diag".to_string()),
            name: "diag".to_string(),
            command: python.to_string(),
            args: vec!["-c".to_string(), script.to_string()],
            env: std::collections::HashMap::new(),
            allow_terminal: false,
        })
        .await
        .expect_err("agent exits before initialize");
    assert!(error.contains("agent stderr:"), "{error}");
    assert!(error.contains("fatal: runtime is missing"), "{error}");
    assert!(!error.contains("sk-ant-0123456789"), "{error}");
    assert!(classify_spawn_error(&error).is_none(), "{error}");
}

/// A wedged agent hits the idle deadline: typed timeout → `timeout`
/// terminator (not `error`), still exactly one, and the next prompt is
/// accepted.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idle_timeout_turn_emits_one_timeout_terminator() {
    let Some(mut h) = Harness::start().await else {
        return;
    };
    h.set_idle_timeout(1);
    let error = h.run("hang", "t1").await.unwrap_err();
    assert!(error.contains("idle timeout"), "{error}");
    let events = h.events_through_terminator().await;
    assert_eq!(
        kinds(&events),
        vec!["user_prompt", "agent_error", "prompt_complete"]
    );
    assert_eq!(terminators(&events)[0]["stopReason"], "timeout");
    assert_eq!(terminators(&events)[0]["turnId"], "t1");
    h.finish().await;
}

/// The agent process dies mid-turn: the connection-close teardown owns the
/// terminator — exactly one `crashed` `prompt_complete` naming the turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_crash_mid_turn_emits_one_crashed_terminator() {
    let Some(mut h) = Harness::start().await else {
        return;
    };
    let result = h.run("crash", "t1").await;
    assert!(
        result.is_err(),
        "the dropped turn reply surfaces as an error"
    );
    let events = h.events_through_terminator().await;
    let done = terminators(&events);
    assert_eq!(done.len(), 1, "exactly one terminator: {events:?}");
    assert_eq!(done[0]["stopReason"], "crashed", "{result:?} {events:?}");
    assert_eq!(done[0]["turnId"], "t1");
    // The resend of the crashed turn id is a completed-turn receipt.
    assert!(h.relay.turn_watermark().is_completed(&h.session_id.0, "t1"));
    h.finish().await;
}

/// Process shutdown with a REAL durable store while the agent is mid-turn: the
/// connection-close teardown must leave the turn to the `interrupted` marker
/// (no `crashed` terminator, via the `is_process_shutdown` arm in `driver.rs`),
/// the turn task's transport-closed error must write no terminator either, and
/// `SessionPersistence::shutdown` then appends exactly one `interrupted`
/// `prompt_complete` naming the turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn process_shutdown_mid_turn_leaves_the_turn_to_the_interrupted_marker() {
    let Some(h) = Harness::start_with_persistence().await else {
        return;
    };
    let persistence = h.persistence.clone().expect("durable harness");
    let admission = accept_prompt_turn(&h.acp, &h.relay, h.request("hang", "t1"))
        .await
        .unwrap_or_else(|_| panic!("accepted"));
    let PromptAdmission::Running(running) = admission else {
        panic!("first send must run");
    };
    // The turn is in flight and its `user_prompt` is durable (flushed by accept).
    let waiter = {
        let acp = h.acp.clone();
        tokio::spawn(async move { complete_prompt_turn(&acp, running).await })
    };

    tokio::time::timeout(RUN_TIMEOUT, h.acp.kill_all_checked())
        .await
        .expect("kill_all finishes")
        .expect("kill_all ok");
    let reply = tokio::time::timeout(RUN_TIMEOUT, waiter)
        .await
        .expect("turn waiter resolves")
        .expect("waiter joined");
    assert!(
        reply.is_err(),
        "the dropped turn surfaces as an error: {reply:?}"
    );

    // Before the persistence close: nothing terminated the turn.
    persistence.flush_all().await.unwrap();
    let before = persistence
        .replay_after_async(h.session_id.0.clone(), 0)
        .await
        .unwrap();
    let stops = |records: &[crate::acp::session_persistence::PersistedEventRecord]| -> Vec<String> {
        records
            .iter()
            .filter(|r| r.type_ == "prompt_complete")
            .map(|r| r.payload["stopReason"].as_str().unwrap().to_string())
            .collect()
    };
    assert!(
        stops(&before).is_empty(),
        "no terminator (crashed or otherwise) before the interrupted marker: {before:?}"
    );

    h.acp
        .shutdown_persistence()
        .await
        .expect("persistence shutdown");
    let after = persistence
        .replay_after_async(h.session_id.0.clone(), 0)
        .await
        .unwrap();
    assert_eq!(stops(&after), vec!["interrupted"], "{after:?}");
    let marker = after
        .iter()
        .find(|r| r.type_ == "prompt_complete")
        .expect("marker");
    assert_eq!(marker.payload["turnId"], "t1");
    assert_eq!(
        after.iter().filter(|r| r.type_ == "user_prompt").count(),
        1,
        "{after:?}"
    );
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// A session created without a project is stamped with the unassigned
/// sentinel in the durable record, through the real `session/new` path that
/// `create_session` and `acp_new_session` share.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_created_without_a_project_is_stamped_unassigned() {
    let Some(h) = Harness::start_with_persistence().await else {
        return;
    };
    let persistence = h.persistence.clone().expect("durable harness");

    assert_eq!(
        persistence
            .metadata(&h.session_id.0)
            .unwrap()
            .project_id
            .as_deref(),
        Some(crate::acp::session_persistence::UNASSIGNED_PROJECT_ID)
    );
    h.finish().await;
}

/// An explicit project id handed to `session/new` reaches the durable record
/// (the second half of `create_session`'s "stamp once" contract).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_created_with_a_project_is_stamped_with_it() {
    let Some(h) = Harness::start_with_project("project-7").await else {
        return;
    };
    let persistence = h.persistence.clone().expect("durable harness");

    assert_eq!(
        persistence
            .metadata(&h.session_id.0)
            .unwrap()
            .project_id
            .as_deref(),
        Some("project-7")
    );
    h.finish().await;
}

fn reasons(log: &EventLog) -> Vec<(String, Option<String>)> {
    log.lifecycle()
}

/// Settle window for events that must NOT arrive.
async fn settle() {
    tokio::time::sleep(Duration::from_millis(300)).await;
}

/// An explicit kill of an agent with a live session announces, to EVERY sink,
/// `session_closed` for the session and then `agent_disconnected`, both with
/// reason `killed`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kill_announces_session_closed_then_disconnected_to_every_sink() {
    let Some(h) = Harness::start().await else {
        return;
    };
    h.acp.kill(&h.agent_id).await.expect("kill");
    let expected = vec![
        ("session_closed".to_string(), Some("killed".to_string())),
        ("agent_disconnected".to_string(), Some("killed".to_string())),
    ];
    for log in &h.logs {
        assert_eq!(reasons(log), expected);
    }
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// The reaper's stop is announced with reason `reaped`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reaper_kill_announces_reaped_to_every_sink() {
    let Some(h) = Harness::start().await else {
        return;
    };
    h.acp.reap_agent(&h.agent_id).await.expect("reap");
    let expected = vec![
        ("session_closed".to_string(), Some("reaped".to_string())),
        ("agent_disconnected".to_string(), Some("reaped".to_string())),
    ];
    for log in &h.logs {
        assert_eq!(reasons(log), expected);
    }
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// Process shutdown (`kill_all`) stays silent: no `session_closed`, no
/// `agent_disconnected`, no crash events on any sink.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kill_all_emits_no_lifecycle_events() {
    let Some(h) = Harness::start().await else {
        return;
    };
    tokio::time::timeout(RUN_TIMEOUT, h.acp.kill_all_checked())
        .await
        .expect("kill_all finishes")
        .expect("kill_all ok");
    settle().await;
    for log in &h.logs {
        assert_eq!(reasons(log), vec![], "shutdown must stay silent");
    }
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// A crash is announced to every sink in order: crashed → error →
/// session_closed → disconnected, each carrying reason `crashed` where it has
/// one. The failed turn's own `agent_error` may come before the group.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crash_announces_crashed_error_closed_disconnected_in_order() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let _ = h.run("crash", "t1").await;
    // The teardown runs on the driver thread after the turn reply drops.
    for _ in 0..100 {
        let done = h.logs.iter().all(|log| {
            reasons(log)
                .iter()
                .any(|(name, _)| name == "agent_disconnected")
        });
        if done {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let expected = [
        ("agent_crashed".to_string(), None),
        ("agent_error".to_string(), None),
        ("session_closed".to_string(), Some("crashed".to_string())),
        (
            "agent_disconnected".to_string(),
            Some("crashed".to_string()),
        ),
    ];
    for log in &h.logs {
        let seen = reasons(log);
        let split = seen.len().saturating_sub(expected.len());
        assert_eq!(seen[split..], expected[..], "{seen:?}");
        assert!(
            seen[..split].iter().all(|(name, _)| name == "agent_error"),
            "only the failed turn's own error may precede the teardown group: {seen:?}"
        );
    }
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// `close_session` during a turn cancels it and waits for its terminator:
/// exactly one `prompt_complete` (cancelled), then `session_closed` with reason
/// `closed`, on every sink.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_session_mid_turn_leaves_one_terminator_then_session_closed() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let admission = accept_prompt_turn(&h.acp, &h.relay, h.request("hang", "t1"))
        .await
        .unwrap_or_else(|_| panic!("accepted"));
    let PromptAdmission::Running(running) = admission else {
        panic!("first send must run");
    };
    let waiter = {
        let acp = h.acp.clone();
        tokio::spawn(async move { complete_prompt_turn(&acp, running).await })
    };
    assert!(h
        .acp
        .is_turn_active(&h.agent_id, h.session_id.clone())
        .await
        .unwrap());

    tokio::time::timeout(
        RUN_TIMEOUT,
        h.acp.close_session(&h.agent_id, h.session_id.clone()),
    )
    .await
    .expect("close finishes")
    .expect("close ok");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;
    settle().await;

    for log in &h.logs {
        let seen = log.terminators_and_closes();
        let names: Vec<&str> = seen.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names, vec!["prompt_complete", "session_closed"], "{seen:?}");
        assert_eq!(seen[0].1["stopReason"], "cancelled");
        assert_eq!(seen[1].1["reason"], "closed");
    }
    assert!(
        !h.acp
            .is_turn_active(&h.agent_id, h.session_id.clone())
            .await
            .unwrap(),
        "the turn is gone with the session"
    );
    h.finish().await;
}

/// A close with no turn running announces `session_closed{closed}` once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_session_when_idle_announces_session_closed_once() {
    let Some(h) = Harness::start().await else {
        return;
    };
    h.acp
        .close_session(&h.agent_id, h.session_id.clone())
        .await
        .expect("close ok");
    for log in &h.logs {
        assert_eq!(
            reasons(log),
            vec![("session_closed".to_string(), Some("closed".to_string()))]
        );
    }
    h.finish().await;
}

/// The activity probe reports a running turn and a pending-free idle agent,
/// and a finished turn stamps `last_active_at`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn activity_probe_reports_turn_and_stamps_last_active() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let idle = h.acp.agent_activity(&h.agent_id).await.expect("probe");
    assert!(!idle.has_evidence(), "{idle:?}");

    let admission = accept_prompt_turn(&h.acp, &h.relay, h.request("hang", "t1"))
        .await
        .unwrap_or_else(|_| panic!("accepted"));
    let PromptAdmission::Running(running) = admission else {
        panic!("first send must run");
    };
    let waiter = {
        let acp = h.acp.clone();
        tokio::spawn(async move { complete_prompt_turn(&acp, running).await })
    };
    let busy = h.acp.agent_activity(&h.agent_id).await.expect("probe");
    assert_eq!(busy.active_turns, 1);
    assert!(busy.has_evidence());
    assert!(busy.last_active_at >= idle.last_active_at);

    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;
    let after = h.acp.agent_activity(&h.agent_id).await.expect("probe");
    assert_eq!(after.active_turns, 0);
    assert!(after.last_active_at >= busy.last_active_at);
    h.finish().await;
}

const REAP_WINDOW: Duration = Duration::from_secs(30);

/// A sweep clock far past any stamp the test produced, so only live evidence
/// (not the quiet span) can keep an agent.
fn far_future() -> std::time::Instant {
    std::time::Instant::now() + Duration::from_secs(3600)
}

/// Start one turn through the shared prompt-turn service without waiting for
/// its terminator.
async fn spawn_turn(
    h: &Harness,
    text: &str,
    turn_id: &str,
) -> tokio::task::JoinHandle<Result<StopReason, String>> {
    let admission = accept_prompt_turn(&h.acp, &h.relay, h.request(text, turn_id))
        .await
        .unwrap_or_else(|_| panic!("accepted"));
    let PromptAdmission::Running(running) = admission else {
        panic!("first send must run");
    };
    let acp = h.acp.clone();
    tokio::spawn(async move { complete_prompt_turn(&acp, running).await })
}

/// Poll the agent's activity probe until `ready` holds.
async fn wait_for_activity(
    h: &Harness,
    ready: impl Fn(&crate::acp::AgentActivity) -> bool,
) -> crate::acp::AgentActivity {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let activity = h.acp.agent_activity(&h.agent_id).await.expect("probe");
        if ready(&activity) {
            return activity;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "activity never reached the expected state: {activity:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn reaped_lifecycle() -> Vec<(String, Option<String>)> {
    vec![
        ("session_closed".to_string(), Some("reaped".to_string())),
        ("agent_disconnected".to_string(), Some("reaped".to_string())),
    ]
}

/// A pending approval keeps an agent alive however long it has been quiet and
/// whatever the connections do; once the turn ends the same sweep reaps it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pending_approval_blocks_the_reap_until_the_turn_ends() {
    use crate::web::agent_reaper::reap_idle_agents;
    let Some(h) = Harness::start().await else {
        return;
    };
    let waiter = spawn_turn(&h, "ask", "t1").await;
    wait_for_activity(&h, |a| a.pending_permissions == 1).await;

    let reaped = reap_idle_agents(&h.acp, far_future(), REAP_WINDOW).await;
    assert!(reaped.is_empty(), "a pending approval must block the reap");
    assert_eq!(h.acp.list_agents(), vec![h.agent_id.clone()]);
    settle().await;
    for log in &h.logs {
        assert!(reasons(log).is_empty(), "nothing was announced");
    }

    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;
    wait_for_activity(&h, |a| !a.has_evidence()).await;

    let reaped = reap_idle_agents(&h.acp, far_future(), REAP_WINDOW).await;
    assert_eq!(reaped, vec![h.agent_id.clone()]);
    for log in &h.logs {
        assert_eq!(reasons(log), reaped_lifecycle());
    }
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// A durable idle session is reaped once the window passes: every sink hears
/// `session_closed` then `agent_disconnected` with reason `reaped`, and the
/// session's history stays on disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_idle_durable_session_is_reaped_with_fan_out_and_its_history_stays() {
    use crate::web::agent_reaper::reap_idle_agents;
    let Some(h) = Harness::start_with_persistence().await else {
        return;
    };
    let persistence = h.persistence.clone().expect("durable harness");
    assert_eq!(h.run("ok", "t1").await.unwrap(), StopReason::EndTurn);

    let early = reap_idle_agents(&h.acp, std::time::Instant::now(), REAP_WINDOW).await;
    assert!(early.is_empty(), "inside the window the agent is kept");

    let reaped = reap_idle_agents(&h.acp, far_future(), REAP_WINDOW).await;
    assert_eq!(reaped, vec![h.agent_id.clone()]);
    assert!(h.acp.list_agents().is_empty());
    for log in &h.logs {
        assert_eq!(reasons(log), reaped_lifecycle());
    }
    persistence.flush_all().await.unwrap();
    assert!(
        persistence
            .list_sessions()
            .iter()
            .any(|entry| entry.session_id == h.session_id.0),
        "history of the reaped session stays indexed"
    );
    assert!(persistence.metadata(&h.session_id.0).is_ok());
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// An agent that ignores the cancel does not wedge a close: the host's own
/// cancel grace ends the turn with a single terminator, then the session is
/// closed and announced once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_session_waits_out_an_agent_that_ignores_the_cancel() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let waiter = spawn_turn(&h, "stuck", "t1").await;
    wait_for_activity(&h, |a| a.active_turns == 1).await;

    let started = std::time::Instant::now();
    tokio::time::timeout(
        RUN_TIMEOUT,
        h.acp.close_session(&h.agent_id, h.session_id.clone()),
    )
    .await
    .expect("close finishes")
    .expect("close ok");
    assert!(
        started.elapsed() >= Duration::from_secs(4),
        "the close waited for the turn terminator first"
    );
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;
    settle().await;
    for log in &h.logs {
        let seen = log.terminators_and_closes();
        let names: Vec<&str> = seen.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names, vec!["prompt_complete", "session_closed"], "{seen:?}");
        assert_eq!(seen[1].1["reason"], "closed");
    }
    h.finish().await;
}

/// Reopening a chat on the agent that holds its session live (a PWA reopen of
/// an idle chat) is answered by the host. claude-acp rebuilds a live session
/// when any reopen input differs from the one it was created with, and the
/// rebuild kills the session's background shells and subagents. The mock
/// fails every `session/load` and `session/resume` that reaches it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reopen_of_a_session_the_agent_holds_never_reaches_the_agent() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let tokens_before = h.acp.host_plan_server.tokens_bound_to(&h.session_id.0);
    let resume = h
        .acp
        .resume_session(
            &h.agent_id,
            h.session_id.clone(),
            h.dir.to_string_lossy().to_string(),
            Vec::new(),
            Some(Vec::new()),
        )
        .await;
    let load = h
        .acp
        .load_session(
            &h.agent_id,
            h.session_id.clone(),
            h.dir.to_string_lossy().to_string(),
            Vec::new(),
            Some(Vec::new()),
        )
        .await;
    let unheld = h
        .acp
        .resume_session(
            &h.agent_id,
            SessionId("mock-unheld".to_string()),
            h.dir.to_string_lossy().to_string(),
            Vec::new(),
            Some(Vec::new()),
        )
        .await;

    assert_eq!(resume.map(|outcome| outcome.models), Ok(None));
    assert_eq!(load.map(|outcome| outcome.models), Ok(None));
    assert_eq!(tokens_before.len(), 1, "{tokens_before:?}");
    assert_eq!(
        h.acp.host_plan_server.tokens_bound_to(&h.session_id.0),
        tokens_before,
        "the agent keeps the plan token it holds"
    );
    let error = unheld.expect_err("a session the agent does not hold still reopens on the agent");
    assert!(error.contains("reopen reached the agent"), "{error}");
    h.finish().await;
}

/// The `working` value of every `agent_working` event in `log`, in order.
fn working_events(log: &EventLog) -> Vec<bool> {
    log.0
        .lock()
        .iter()
        .filter(|(type_, _)| type_ == crate::acp::events::EVENT_AGENT_WORKING)
        .map(|(_, payload)| payload["working"].as_bool().expect("working flag"))
        .collect()
}

async fn wait_for_working_events(log: &EventLog, expected: &[bool]) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while working_events(log) != expected {
        assert!(
            tokio::time::Instant::now() < deadline,
            "agent_working events {:?}, want {expected:?}",
            working_events(log)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// An agent that streams after its prompt turn ended works on its own (Claude
/// Code after a background task finished). Every sink hears it, the agent
/// listing names the session for clients that open it later, the idle reaper
/// keeps the agent, and the next prompt turn takes over.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn work_after_a_turn_reports_the_agent_working_until_the_next_prompt() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let first = spawn_turn(&h, "autonomous", "t1").await;
    tokio::time::timeout(RUN_TIMEOUT, first)
        .await
        .expect("the turn ends")
        .expect("turn task")
        .expect("turn ok");
    for log in &h.logs {
        wait_for_working_events(log, &[true]).await;
    }
    let summaries = h.acp.list_agent_summaries_with_ownership().await;
    let summary = summaries
        .iter()
        .find(|summary| summary.id == h.agent_id)
        .expect("the agent is listed");
    assert_eq!(summary.working_sessions, vec![h.session_id.0.clone()]);
    wait_for_activity(&h, |activity| activity.unprompted_sessions == 1).await;

    let second = spawn_turn(&h, "ok", "t2").await;
    let _ = tokio::time::timeout(RUN_TIMEOUT, second).await;
    for log in &h.logs {
        wait_for_working_events(log, &[true, false]).await;
    }
    h.finish().await;
}

/// Stop with no prompt turn open ends the agent's own work at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_without_a_turn_ends_the_agents_own_work() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let first = spawn_turn(&h, "autonomous", "t1").await;
    tokio::time::timeout(RUN_TIMEOUT, first)
        .await
        .expect("the turn ends")
        .expect("turn task")
        .expect("turn ok");
    wait_for_working_events(&h.logs[0], &[true]).await;

    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel reaches the agent");

    for log in &h.logs {
        wait_for_working_events(log, &[true, false]).await;
    }
    wait_for_activity(&h, |activity| activity.unprompted_sessions == 0).await;
    h.finish().await;
}

/// The `state` of each command in every `background_commands` event in `log`.
fn background_command_events(log: &EventLog) -> Vec<Vec<String>> {
    log.0
        .lock()
        .iter()
        .filter(|(type_, _)| type_ == crate::acp::events::EVENT_BACKGROUND_COMMANDS)
        .map(|(_, payload)| {
            payload["commands"]
                .as_array()
                .expect("command list")
                .iter()
                .map(|command| command["state"].as_str().expect("state").to_string())
                .collect()
        })
        .collect()
}

/// The `revision` of every `background_commands` event in `log`.
fn background_command_revisions(log: &EventLog) -> Vec<u64> {
    log.0
        .lock()
        .iter()
        .filter(|(type_, _)| type_ == crate::acp::events::EVENT_BACKGROUND_COMMANDS)
        .map(|(_, payload)| payload["revision"].as_u64().expect("revision"))
        .collect()
}

async fn wait_for_background_command_events(log: &EventLog, expected: &[&[&str]]) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while background_command_events(log) != expected {
        assert!(
            tokio::time::Instant::now() < deadline,
            "background_commands events {:?}, want {expected:?}",
            background_command_events(log)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// A command the agent sends to the background runs past its turn: every
/// sink hears it start and end, the agent listing keeps the ended row for a
/// client that opens the chat later, and the next prompt clears it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_backgrounded_command_is_listed_until_the_prompt_after_it_ended() {
    let Some(h) = Harness::start().await else {
        return;
    };
    let first = spawn_turn(&h, "background", "t1").await;
    tokio::time::timeout(RUN_TIMEOUT, first)
        .await
        .expect("the turn ends")
        .expect("turn task")
        .expect("turn ok");
    for log in &h.logs {
        wait_for_background_command_events(log, &[&["running"], &["ended"]]).await;
    }
    let summaries = h.acp.list_agent_summaries_with_ownership().await;
    let summary = summaries
        .iter()
        .find(|summary| summary.id == h.agent_id)
        .expect("the agent is listed");
    let listed = serde_json::to_value(&summary.background_commands.sessions[&h.session_id.0])
        .expect("serializable");
    assert_eq!(
        summary.background_commands.revision,
        *background_command_revisions(&h.logs[0]).last().unwrap(),
        "the listing is as new as the last event"
    );
    assert_eq!(listed[0]["toolCallId"], "bg-1");
    assert_eq!(listed[0]["title"], "Wait a second");
    assert_eq!(listed[0]["command"], "sleep 1");
    assert_eq!(listed[0]["state"], "ended");
    wait_for_activity(&h, |activity| activity.running_background_commands == 0).await;

    let second = spawn_turn(&h, "ok", "t2").await;
    let _ = tokio::time::timeout(RUN_TIMEOUT, second).await;
    for log in &h.logs {
        wait_for_background_command_events(log, &[&["running"], &["ended"], &[]]).await;
    }
    h.finish().await;
}

/// Run `text` to its terminator, cancelling it once `cancel_when` holds.
async fn run_turn_to_end(
    h: &Harness,
    text: &str,
    turn_id: &str,
    cancel_when: Option<fn(&crate::acp::AgentActivity) -> bool>,
) {
    let turn = spawn_turn(h, text, turn_id).await;
    if let Some(ready) = cancel_when {
        wait_for_activity(h, ready).await;
        h.acp
            .cancel_prompt(&h.agent_id, h.session_id.clone())
            .await
            .expect("cancel");
    }
    let _ = tokio::time::timeout(RUN_TIMEOUT, turn)
        .await
        .expect("the turn ends");
}

/// A Bash call waiting on its permission when the user cancels never runs:
/// it is not listed and does not keep the agent from the reaper.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_whose_permission_the_cancel_withdrew_is_not_a_background_command() {
    let Some(h) = Harness::start().await else {
        return;
    };
    run_turn_to_end(&h, "ask-shell", "t1", Some(|a| a.pending_permissions == 1)).await;
    settle().await;
    for log in &h.logs {
        assert_eq!(background_command_events(log), Vec::<Vec<String>>::new());
    }
    wait_for_activity(&h, |a| !a.has_evidence()).await;
    h.finish().await;
}

fn bot_package() -> crate::bots::SessionPackage {
    crate::bots::SessionPackage {
        slug: "dev".to_string(),
        name: "Dev".to_string(),
        instructions: String::new(),
        memory_mode: crate::bots::MemoryMode::Trellis,
        bot_dir: PathBuf::from("."),
        engine_binding: crate::bots::EngineBinding::default(),
        mcp_mode: crate::bots::McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        extra_args: Vec::new(),
        permission_bias: crate::bots::PermissionBias::SameAsChat,
        default_working_dir: None,
        fingerprint: String::new(),
        skills: Vec::new(),
    }
}

/// Scenario 1 (OpenCode real Build/Plan sample): the default `build` mode is
/// conservative Ask (the host surfaces the approval card), and only an
/// explicit host full-access choice auto-approves later permission requests.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opencode_build_plan_stays_conservative_until_host_full_access_is_confirmed() {
    let Some(mut h) = Harness::start_with_env(&[("MOCK_MODES", "opencode")]).await else {
        return;
    };
    let dto = h.acp.session_permission(&h.session_id).await;
    assert_eq!(dto.effective_tier, crate::acp::session::PermissionTier::Ask);
    assert_eq!(dto.native_mode.as_deref(), Some("build"));
    assert!(!dto.host_override.is_some());

    // Initial build/plan: an ordinary permission request parks for the user.
    let waiter = spawn_turn(&h, "ask-tool", "t-conservative").await;
    wait_for_activity(&h, |a| a.pending_permissions == 1).await;
    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;

    // Explicit host full access is confirmed by the host itself and applies to
    // subsequent permission requests without cards.
    h.acp
        .set_session_full_access(&h.agent_id, h.session_id.clone(), true)
        .await
        .expect("explicit full access");
    let dto = h.acp.session_permission(&h.session_id).await;
    assert_eq!(
        dto.effective_tier,
        crate::acp::session::PermissionTier::FullAccess
    );
    assert!(dto.confirmed);
    assert_eq!(
        dto.host_override,
        Some(crate::acp::session::PermissionTier::FullAccess)
    );
    assert_eq!(h.run("ask-tool", "t-full").await.unwrap(), StopReason::EndTurn);
    let events = h.events_through_terminator().await;
    assert!(
        !kinds(&events).contains(&"permission_request"),
        "confirmed host full access answers without a card: {events:?}"
    );
    h.finish().await;
}

/// Scenario 3: a native full-access mode downgraded to Ask parks the approval
/// card again when the agent confirms the mode switch, and a rejected downgrade
/// blocks execution with an explicit error instead of faking Ask while allowing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_full_access_downgrade_confirms_or_blocks_on_rejection() {
    let Some(h) = Harness::start_with_env(&[("MOCK_MODES", "claude")]).await else {
        return;
    };
    let initial = h.acp.session_permission(&h.session_id).await;
    assert_eq!(
        initial.effective_tier,
        crate::acp::session::PermissionTier::FullAccess
    );
    assert!(h.acp.session_has_full_access(&h.session_id.0));

    // Confirmed native downgrade to Ask: the next request must park again.
    h.acp
        .set_mode(&h.agent_id, h.session_id.clone(), "default".to_string())
        .await
        .expect("downgrade to default");
    let downgraded = h.acp.session_permission(&h.session_id).await;
    assert_eq!(
        downgraded.effective_tier,
        crate::acp::session::PermissionTier::Ask
    );
    assert!(!h.acp.session_has_full_access(&h.session_id.0));

    let waiter = spawn_turn(&h, "ask-tool", "t-ask-after-downgrade").await;
    wait_for_activity(&h, |a| a.pending_permissions == 1).await;
    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;

    // Restore full access, then make the executor reject the downgrade.
    h.acp
        .set_mode(
            &h.agent_id,
            h.session_id.clone(),
            "bypassPermissions".to_string(),
        )
        .await
        .expect("restore full access");
    assert!(h.acp.session_has_full_access(&h.session_id.0));
    // The mock agent reads its script env at spawn, so exercise the rejection
    // through a second harness started with the failure script.
    h.finish().await;

    let Some(failed) = Harness::start_with_env(&[
        ("MOCK_MODES", "claude"),
        ("MOCK_SET_MODE_FAIL", "default"),
    ])
    .await
    else {
        return;
    };
    let error = failed
        .acp
        .set_mode(&failed.agent_id, failed.session_id.clone(), "default".to_string())
        .await
        .expect_err("rejected downgrade must fail");
    assert!(
        error.contains("ACP_PERMISSION_DOWNGRADE_FAILED"),
        "explicit downgrade error expected: {error}"
    );
    let dto = failed.acp.session_permission(&failed.session_id).await;
    assert!(!dto.confirmed);
    assert!(dto.blocked_reason.is_some());
    // No fake Ask: auto-approval stops and new turns are rejected explicitly.
    assert!(!failed.acp.session_has_full_access(&failed.session_id.0));
    let blocked = failed.run("ok", "t-blocked").await;
    assert!(
        blocked
            .as_ref()
            .is_err_and(|message| message.contains("ACP_PERMISSION_BLOCKED")),
        "a blocked session must reject new prompts: {blocked:?}"
    );
    failed.finish().await;
}

/// Scenario 4 (host side): a reopened session restores its OWN persisted host
/// permission tier from its durable log instead of another session's default.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reopened_session_restores_its_own_persisted_permission_tier() {
    let Some(h) = Harness::start_with_persistence_env(&[("MOCK_MODES", "opencode")]).await else {
        return;
    };
    h.acp
        .set_session_full_access(&h.agent_id, h.session_id.clone(), true)
        .await
        .expect("full access");
    // Let the relay append the durable mode_update record to the session log.
    h.run("ok", "t-record").await.unwrap();
    let persistence = h.persistence.clone().expect("durable persistence");
    let persisted = persistence
        .current_mode_id(&h.session_id.0)
        .await
        .expect("fold persisted mode");
    assert_eq!(
        persisted,
        crate::acp::session::HOST_FULL_ACCESS_MODE_ID,
        "the explicit host tier is recorded on the session's own log"
    );
    let dir = h.dir.clone();
    let session_id = h.session_id.clone();
    let _ = h.acp.kill(&h.agent_id).await;
    drop(h);
    let _serial = TIMEOUT_TEST_LOCK.lock().await;

    // A second process/agent reopening that session recovers the host tier
    // from the durable log, with no frontend reapply involved.
    let persistence = SessionPersistence::open(dir.join("sessions"))
        .await
        .expect("reopen persistence");
    let relay = Arc::new(WsRelaySink::with_persistence(64, persistence.clone()));
    let acp = Arc::new(AcpManager::with_persistence(vec![relay], persistence.clone()));
    let script = dir.join("mock_agent.py");
    let python = find_python().expect("python");
    let spawned = acp
        .spawn(AgentConfig {
            trusted_base_config_id: None,
            config_id: None,
            name: "mock-agent".to_string(),
            command: python.to_string(),
            args: vec!["-u".to_string(), script.to_string_lossy().to_string()],
            env: std::collections::HashMap::from([(
                "MOCK_RESUME_OK".to_string(),
                "1".to_string(),
            )]),
            allow_terminal: false,
        })
        .await
        .expect("reopen agent");
    acp.resume_session(
        &spawned.agent_id,
        session_id.clone(),
        dir.to_string_lossy().to_string(),
        Vec::new(),
        None,
    )
    .await
    .expect("mock agent resumes the persisted session");
    let dto = acp.session_permission(&session_id).await;
    assert_eq!(
        dto.effective_tier,
        crate::acp::session::PermissionTier::FullAccess
    );
    assert!(dto.confirmed);
    let _ = acp.kill(&spawned.agent_id).await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The host-level full-access switch auto-answers every permission request
/// without a user card, including on engines with no native bypass mode, and
/// turning it off restores the normal parked-approval flow.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_full_access_auto_approves_and_disabling_restores_the_approval_card() {
    let Some(mut h) = Harness::start().await else {
        return;
    };
    h.acp
        .set_session_full_access(&h.agent_id, h.session_id.clone(), true)
        .await
        .expect("enable full access");
    assert_eq!(h.run("ask-tool", "t1").await.unwrap(), StopReason::EndTurn);
    let events = h.events_through_terminator().await;
    assert!(
        !kinds(&events).contains(&"permission_request"),
        "full access must answer in the host without fanning out a card: {events:?}"
    );

    h.acp
        .set_session_full_access(&h.agent_id, h.session_id.clone(), false)
        .await
        .expect("disable full access");
    let waiter = spawn_turn(&h, "ask-tool", "t2").await;
    wait_for_activity(&h, |a| a.pending_permissions == 1).await;
    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;
    h.finish().await;
}

/// A bot configured `full-access` gets the host bypass from session creation:
/// shell and edit permission requests in a background-capable bot session are
/// answered allow-once by the host with zero approval cards, even for an
/// OpenCode-style engine that advertises no native permission modes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn full_access_bot_session_auto_approves_shell_and_edit_without_cards() {
    let mut bot = bot_package();
    bot.permission_bias = crate::bots::PermissionBias::FullAccess;
    let Some(mut h) = Harness::start_bot(bot).await else {
        return;
    };
    assert_eq!(h.run("ask-shell", "t1").await.unwrap(), StopReason::EndTurn);
    assert_eq!(h.run("ask-edit", "t2").await.unwrap(), StopReason::EndTurn);
    let events = h.events_through_terminator().await;
    assert!(
        !kinds(&events).contains(&"permission_request"),
        "full-access bot must never fan out a permission card: {events:?}"
    );
    h.finish().await;
}

/// A single-call host policy (accept-edits) must never widen a request that
/// offers only allow_always into a persistent allow_always decision: the
/// request surfaces as an explicit human approval card instead.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_accept_edits_missing_allow_once_is_not_escalated_to_allow_always() {
    let Some(mut h) = Harness::start_with_env(&[
        ("MOCK_MODES", "opencode"),
        ("MOCK_ALLOW_ALWAYS_ONLY", "1"),
    ])
    .await
    else {
        return;
    };
    h.acp
        .apply_session_permission_tier(
            &h.agent_id,
            h.session_id.clone(),
            crate::acp::session::PermissionTier::AcceptEdits,
        )
        .await
        .expect("apply accept-edits tier");
    let dto = h.acp.session_permission(&h.session_id).await;
    assert_eq!(
        dto.effective_tier,
        crate::acp::session::PermissionTier::AcceptEdits
    );
    assert!(dto.confirmed);

    let waiter = spawn_turn(&h, "ask-edit", "t-no-allow-once").await;
    wait_for_activity(&h, |a| a.pending_permissions == 1).await;
    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;
    let events = h.events_through_terminator().await;
    assert!(
        events.iter().any(|(kind, _)| kind == "permission_request"),
        "single-call approval without allow_once must ask the user: {events:?}"
    );
    h.finish().await;
}

/// A bot host collaboration tool is also a single-call host policy: a request
/// offering only allow_always goes to the human card, never auto-escalated.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_host_tool_missing_allow_once_is_not_escalated_to_allow_always() {
    let Some(mut h) = Harness::start_bot_with_env(
        bot_package(),
        &[("MOCK_ALLOW_ALWAYS_ONLY", "1")],
    )
    .await
    else {
        return;
    };
    let waiter = spawn_turn(&h, "ask-tool", "t-bot-no-allow-once").await;
    wait_for_activity(&h, |a| a.pending_permissions == 1).await;
    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;
    let events = h.events_through_terminator().await;
    assert!(
        events.iter().any(|(kind, _)| kind == "permission_request"),
        "bot host tool without allow_once must ask the user: {events:?}"
    );
    h.finish().await;
}

/// Explicit host full access is the one tier allowed to fall back to
/// allow_always when the agent offers no allow_once option.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_full_access_may_fall_back_to_allow_always_explicitly() {
    let Some(mut h) = Harness::start_with_env(&[
        ("MOCK_MODES", "opencode"),
        ("MOCK_ALLOW_ALWAYS_ONLY", "1"),
    ])
    .await
    else {
        return;
    };
    h.acp
        .apply_session_permission_tier(
            &h.agent_id,
            h.session_id.clone(),
            crate::acp::session::PermissionTier::FullAccess,
        )
        .await
        .expect("apply full-access tier");
    assert_eq!(
        h.run("ask-edit", "t-full-allow-always").await.unwrap(),
        StopReason::EndTurn
    );
    let events = h.events_through_terminator().await;
    assert!(
        !events.iter().any(|(kind, _)| kind == "permission_request"),
        "full access answers in the host without a card: {events:?}"
    );
    assert!(
        events
            .iter()
            .any(|(_, payload)| payload.to_string().contains("perm=always")),
        "full access documents its allow_always fallback: {events:?}"
    );
    h.finish().await;
}

/// One unified tier application path confirms Ask / Accept-edits / Full-access
/// on a no-native-mode engine and yields the same real ACP approval outcome:
/// Ask parks the card, accept-edits auto-approves the edit, full access
/// auto-approves the shell request.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unified_permission_tiers_apply_and_confirm_on_opencode() {
    let Some(mut h) = Harness::start_with_env(&[("MOCK_MODES", "opencode")]).await else {
        return;
    };
    h.acp
        .apply_session_permission_tier(
            &h.agent_id,
            h.session_id.clone(),
            crate::acp::session::PermissionTier::Ask,
        )
        .await
        .expect("apply ask tier");
    assert_eq!(
        h.acp.session_permission(&h.session_id).await.effective_tier,
        crate::acp::session::PermissionTier::Ask
    );
    let waiter = spawn_turn(&h, "ask-edit", "t-ask").await;
    wait_for_activity(&h, |a| a.pending_permissions == 1).await;
    h.acp
        .cancel_prompt(&h.agent_id, h.session_id.clone())
        .await
        .expect("cancel ask");
    let _ = tokio::time::timeout(RUN_TIMEOUT, waiter).await;
    let ask_events = h.events_through_terminator().await;
    assert!(ask_events
        .iter()
        .any(|(kind, _)| kind == "permission_request"));

    h.acp
        .apply_session_permission_tier(
            &h.agent_id,
            h.session_id.clone(),
            crate::acp::session::PermissionTier::AcceptEdits,
        )
        .await
        .expect("apply accept-edits tier");
    let accept = h.acp.session_permission(&h.session_id).await;
    assert_eq!(
        accept.effective_tier,
        crate::acp::session::PermissionTier::AcceptEdits
    );
    assert!(accept.confirmed);
    assert_eq!(
        h.run("ask-edit", "t-accept").await.unwrap(),
        StopReason::EndTurn
    );
    let accept_events = h.events_through_terminator().await;
    assert!(!accept_events
        .iter()
        .any(|(kind, _)| kind == "permission_request"));

    h.acp
        .apply_session_permission_tier(
            &h.agent_id,
            h.session_id.clone(),
            crate::acp::session::PermissionTier::FullAccess,
        )
        .await
        .expect("apply full-access tier");
    let full = h.acp.session_permission(&h.session_id).await;
    assert_eq!(
        full.effective_tier,
        crate::acp::session::PermissionTier::FullAccess
    );
    assert!(full.confirmed);
    assert_eq!(
        h.run("ask-shell", "t-full").await.unwrap(),
        StopReason::EndTurn
    );
    let full_events = h.events_through_terminator().await;
    assert!(!full_events
        .iter()
        .any(|(kind, _)| kind == "permission_request"));
    h.finish().await;
}

/// An explicit bot permission bias is installed in DriverState at session
/// creation before any frontend round-trip.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_session_creation_applies_its_explicit_permission_tier() {
    let mut bot = bot_package();
    bot.permission_bias = crate::bots::PermissionBias::AcceptEdits;
    let Some(h) = Harness::start_bot(bot).await else {
        return;
    };
    let dto = h.acp.session_permission(&h.session_id).await;
    assert_eq!(
        dto.effective_tier,
        crate::acp::session::PermissionTier::AcceptEdits
    );
    assert_eq!(
        dto.host_override,
        Some(crate::acp::session::PermissionTier::AcceptEdits)
    );
    assert!(dto.confirmed);
    h.finish().await;
}

/// Same-session SOUL hot update: unchanged turns inject nothing, a saved SOUL
/// is delivered once with an explicit superseding block, and a failed turn
/// keeps the pending update for the next retry.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_soul_hot_update_delivers_once_and_retries_after_failed_turn() {
    let temp = tempfile::tempdir().unwrap();
    let bot_dir = temp.path().join("dev");
    std::fs::create_dir_all(&bot_dir).unwrap();
    std::fs::write(bot_dir.join("SOUL.md"), "SOUL-V1").unwrap();
    let mut bot = bot_package();
    bot.bot_dir = bot_dir.clone();
    let Some(h) = Harness::start_bot(bot).await else {
        return;
    };
    let chunk_text = |from: usize| -> String {
        let log = h.logs[0].0.lock();
        log.iter()
            .skip(from)
            .filter(|(kind, _)| kind == "acp:message_chunk" || kind == "message_chunk")
            .map(|(_, payload)| payload.to_string())
            .collect::<Vec<_>>()
            .join("\n")
    };
    let mark = |h: &Harness| -> usize { h.logs[0].0.lock().len() };

    let m1 = mark(&h);
    assert_eq!(h.run("soul-probe", "t1").await.unwrap(), StopReason::EndTurn);
    let first = chunk_text(m1);
    assert!(first.contains("SAW=NONE"), "no update before SOUL changed: {first}");

    std::fs::write(bot_dir.join("SOUL.md"), "SOUL-V2").unwrap();
    let m2 = mark(&h);
    assert_eq!(h.run("soul-probe", "t2").await.unwrap(), StopReason::EndTurn);
    let second = chunk_text(m2);
    assert!(
        second.contains("SOUL-V2") && second.contains("SUPERSEDES=yes"),
        "changed SOUL reaches the same session with a superseding prefix: {second} mark={m2} log={:?}",
        h.logs[0]
            .0
            .lock()
            .iter()
            .map(|(kind, payload)| (kind.clone(), payload.to_string()))
            .collect::<Vec<_>>()
    );

    let m3 = mark(&h);
    assert_eq!(h.run("soul-probe", "t3").await.unwrap(), StopReason::EndTurn);
    let third = chunk_text(m3);
    assert!(
        !third.contains("SOUL-V2"),
        "unchanged version is not injected again: {third}"
    );

    // A turn that fails before delivery must keep the pending update.
    std::fs::write(bot_dir.join("SOUL.md"), "SOUL-V3").unwrap();
    let failed = h.run("rpcfail", "t4").await;
    assert!(failed.is_err(), "mock rpcfail turn fails: {failed:?}");
    let m5 = mark(&h);
    assert_eq!(h.run("soul-probe", "t5").await.unwrap(), StopReason::EndTurn);
    let fifth = chunk_text(m5);
    assert!(fifth.contains("SOUL-V3"), "failed delivery retried next turn: {fifth}");
    h.finish().await;
}

/// A bot session's host-injected collaboration tool (`bot_reply`, ...) is
/// auto-approved by the host even when full access is off: it must never park
/// a background turn on a human approval card.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_session_host_collaboration_tools_are_auto_approved() {
    let Some(mut h) = Harness::start_bot(bot_package()).await else {
        return;
    };
    assert_eq!(h.run("ask-tool", "t1").await.unwrap(), StopReason::EndTurn);
    let events = h.events_through_terminator().await;
    assert!(
        !kinds(&events).contains(&"permission_request"),
        "a host bot tool must be allowed by the host, not parked: {events:?}"
    );
    wait_for_activity(&h, |a| a.pending_permissions == 0).await;
    h.finish().await;
}

/// A shell already running when the user cancels keeps running (Codex).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shell_running_when_the_turn_is_cancelled_is_listed() {
    let Some(h) = Harness::start().await else {
        return;
    };
    run_turn_to_end(&h, "shell-hang", "t1", Some(|a| a.active_turns == 1)).await;
    for log in &h.logs {
        wait_for_background_command_events(log, &[&["running"]]).await;
    }
    wait_for_activity(&h, |a| a.running_background_commands == 1).await;
    h.finish().await;
}

/// A turn that hits its idle timeout says nothing about what still runs: an
/// agent that stopped answering lists no command and can be reaped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_timed_out_turn_lists_no_command() {
    let Some(mut h) = Harness::start().await else {
        return;
    };
    h.set_idle_timeout(1);
    run_turn_to_end(&h, "shell-hang", "t1", None).await;
    settle().await;
    for log in &h.logs {
        assert_eq!(background_command_events(log), Vec::<Vec<String>>::new());
    }
    wait_for_activity(&h, |a| !a.has_evidence()).await;
    h.finish().await;
}

/// Closing a chat clears its rows on every client, after the list that
/// named them.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_a_session_clears_its_commands_on_every_client() {
    let Some(h) = Harness::start().await else {
        return;
    };
    run_turn_to_end(&h, "leave-open", "t1", None).await;
    for log in &h.logs {
        wait_for_background_command_events(log, &[&["running"]]).await;
    }
    h.acp
        .close_session(&h.agent_id, h.session_id.clone())
        .await
        .expect("close ok");
    for log in &h.logs {
        wait_for_background_command_events(log, &[&["running"], &[]]).await;
        let revisions = background_command_revisions(log);
        assert!(revisions[0] < revisions[1], "{revisions:?}");
    }
    wait_for_activity(&h, |a| a.running_background_commands == 0).await;
    h.finish().await;
}

/// A call the agent opened between turns belongs to neither: the next
/// turn's end does not list it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_opened_between_turns_is_not_listed_when_the_next_turn_ends() {
    let Some(h) = Harness::start().await else {
        return;
    };
    run_turn_to_end(&h, "stray", "t1", None).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !h.logs[0]
        .0
        .lock()
        .iter()
        .any(|(type_, _)| type_ == crate::acp::events::EVENT_AGENT_WORKING)
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the stray call never arrived"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    run_turn_to_end(&h, "ok", "t2", None).await;
    settle().await;
    for log in &h.logs {
        assert_eq!(background_command_events(log), Vec::<Vec<String>>::new());
    }
    h.finish().await;
}

/// CPU time, in clock ticks, of the thread of this process whose `comm` is
/// `name` (`utime + stime` from `/proc/self/task/<tid>/stat`).
#[cfg(target_os = "linux")]
fn thread_cpu_ticks(name: &str) -> Option<u64> {
    for entry in std::fs::read_dir("/proc/self/task").ok()?.flatten() {
        let task = entry.path();
        let Ok(comm) = std::fs::read_to_string(task.join("comm")) else {
            continue;
        };
        if comm.trim() != name {
            continue;
        }
        let stat = std::fs::read_to_string(task.join("stat")).ok()?;
        let after_comm = &stat[stat.rfind(')')? + 2..];
        let fields: Vec<&str> = after_comm.split(' ').collect();
        let utime: u64 = fields.get(11)?.parse().ok()?;
        let stime: u64 = fields.get(12)?.parse().ok()?;
        return Some(utime + stime);
    }
    None
}

/// An agent that was only spawned (no session, no prompt) must leave its
/// driver thread parked. This is the user-visible symptom of #1391; it is
/// green on trunk in a debug build, because that spin needs an optimized
/// build, and red there under `cargo test --release`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idle_agent_driver_thread_stays_parked() {
    let Some(python) = find_python() else {
        if std::env::var(SKIP_ENV).as_deref() == Ok("1") {
            eprintln!("SKIP idle_agent_driver_thread_stays_parked: no python interpreter");
            return;
        }
        panic!("this test needs `python3` (or `python`) on PATH; set {SKIP_ENV}=1 to skip it");
    };
    let dir = std::env::temp_dir().join(format!("termul-idle-agent-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("mock_agent.py");
    std::fs::write(&script, MOCK_AGENT).unwrap();
    let acp = Arc::new(AcpManager::new(Vec::new()));
    let spawned = acp
        .spawn(AgentConfig {
            trusted_base_config_id: None,
            config_id: None,
            name: "mock-agent".to_string(),
            command: python.to_string(),
            args: vec!["-u".to_string(), script.to_string_lossy().to_string()],
            env: std::collections::HashMap::new(),
            allow_terminal: false,
        })
        .await
        .expect("mock agent initializes");
    // Thread names are cut to 15 bytes: `acp-agent-` plus five id characters.
    let thread = format!("acp-agent-{}", &spawned.agent_id.0[..5]);
    let before = thread_cpu_ticks(&thread).expect("the driver thread is listed in /proc/self/task");
    tokio::time::sleep(Duration::from_secs(2)).await;
    let after = thread_cpu_ticks(&thread).expect("the driver thread is still alive");
    acp.kill(&spawned.agent_id)
        .await
        .expect("kill the idle agent");
    let _ = std::fs::remove_dir_all(&dir);
    // SAFETY: `sysconf` reads a constant and has no preconditions.
    let ticks_per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64;
    let used = after - before;
    assert!(
        used * 4 < ticks_per_second,
        "the idle acp-agent thread used {used} of {ticks_per_second} clock ticks per second over 2 s"
    );
}

#[path = "real_loop_sign_in_tests.rs"]
mod sign_in;

#[path = "real_loop_elicitation_tests.rs"]
mod elicitation;
