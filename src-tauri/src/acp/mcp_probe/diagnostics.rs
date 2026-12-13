//! What a stdio MCP server wrote to stderr, filtered to the lines that explain
//! a failure.
//!
//! `npx`/`uvx`/`node` wrappers are chatty: `npm warn Unknown env config ...`,
//! `npm notice`, deprecated-package banners and node's experimental warnings
//! bury the one line that matters. A probe reports the cause — a missing
//! binary, a refused port, an HTTP status, a failed handshake — and at most a
//! handful of filtered lines, never the whole noise floor. Values are never
//! part of this: stderr is the server's own output, and paths/token echoes are
//! filtered out by the same noise rules the lines below name.

use std::sync::Arc;

use parking_lot::Mutex;
use tokio::io::{AsyncBufReadExt, BufReader};

/// Most raw stderr lines kept for the tail (oldest dropped first).
const MAX_RAW_LINES: usize = 40;
/// Most filtered lines a probe reports.
pub const MAX_REPORTED_LINES: usize = 6;
/// Longest reported line; a wrapper may print a whole command line.
const MAX_LINE_CHARS: usize = 240;

/// The last lines a child wrote to stderr, filtered on read.
#[derive(Clone, Default)]
pub(crate) struct StderrTail(Arc<Mutex<Vec<String>>>);

impl StderrTail {
    /// Drain `stderr` on a background task until the child closes it. The task
    /// ends with the stream, so a dropped child leaves nothing running.
    pub(crate) fn spawn(stderr: Option<tokio::process::ChildStderr>) -> Self {
        let tail = Self::default();
        let Some(stderr) = stderr else {
            return tail;
        };
        let sink = Arc::clone(&tail.0);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut kept = sink.lock();
                if kept.len() == MAX_RAW_LINES {
                    kept.remove(0);
                }
                kept.push(line);
            }
        });
        tail
    }

    /// The filtered lines worth showing, newest last.
    #[must_use]
    pub(crate) fn reported(&self) -> Vec<String> {
        let raw: Vec<String> = self.0.lock().clone();
        filtered(&raw)
    }

    /// The one-line cause a transport failure most likely had, when stderr
    /// says.
    #[must_use]
    pub(crate) fn hint(&self) -> Option<String> {
        let raw: Vec<String> = self.0.lock().clone();
        cause(&raw)
    }
}

/// Strip ANSI colour, drop noise, cap length and count.
#[must_use]
pub(crate) fn filtered(raw: &[String]) -> Vec<String> {
    let mut kept: Vec<String> = Vec::new();
    for line in raw {
        let line = strip_ansi(line).trim().to_string();
        if line.is_empty() || is_noise(&line) {
            continue;
        }
        kept.push(truncate(&line, MAX_LINE_CHARS));
    }
    if kept.len() > MAX_REPORTED_LINES {
        kept.drain(..kept.len() - MAX_REPORTED_LINES);
    }
    kept
}

/// The cause `raw` points at, phrased for a person. `None` when nothing
/// recognizable is there — the transport error then speaks for itself.
#[must_use]
pub(crate) fn cause(raw: &[String]) -> Option<String> {
    let text = raw
        .iter()
        .map(|line| strip_ansi(line))
        .collect::<Vec<_>>()
        .join("\n")
        .to_lowercase();
    let has = |needle: &str| text.contains(needle);
    if has("econnrefused") || has("connection refused") {
        return Some("the server refused the connection on that address".to_string());
    }
    if has("enotfound") || has("eai_again") || has("getaddrinfo") {
        return Some("the server's host name did not resolve".to_string());
    }
    if has("enoent")
        || has("command not found")
        || has("is not recognized as an internal or external command")
    {
        return Some("the launch command was not found on PATH".to_string());
    }
    if has("status code 401") || has("status code 403") || has("unauthorized") {
        return Some("the server rejected the credential".to_string());
    }
    if has("status code 5") {
        return Some("the server failed with a 5xx response".to_string());
    }
    if has("status code 404") {
        return Some("the server URL has no MCP endpoint (404)".to_string());
    }
    if has("protocol version") || has("handshake") {
        return Some("the MCP handshake failed; the server may speak another protocol".to_string());
    }
    None
}

/// `npm warn Unknown env config ...` and the rest of a wrapper's chatter.
fn is_noise(line: &str) -> bool {
    let lower = line.to_lowercase();
    const NOISE: &[&str] = &[
        "npm warn unknown env config",
        "npm warn unknown project config",
        "npm notice",
        "npm warn deprecated",
        "npm warn using",
        "npm warn config",
        "experimentalwarning",
        "deprecationwarning",
        "trace-warnings",
        "(use `node --trace",
        "for help, see: https://nodejs.org",
        "extra info",
        "debugger listening",
        "debugger attached",
        "waiting for the debugger",
        "added ",
        "changed ",
        "audited ",
        "found 0 vulnerabilities",
    ];
    NOISE.iter().any(|needle| lower.contains(needle))
        // npm's own script banner: `> server@1.0.0 start`.
        || lower.starts_with("> ")
        || lower.starts_with("$ ")
}

fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(character) = chars.next() {
        if character != '\u{1b}' {
            out.push(character);
            continue;
        }
        // ESC [ ... <final byte in @..~>, or ESC <one byte>.
        match chars.next() {
            Some('[') => {
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            Some(_) => {}
            None => break,
        }
    }
    out
}

fn truncate(line: &str, max: usize) -> String {
    if line.chars().count() <= max {
        return line.to_string();
    }
    let mut kept: String = line.chars().take(max.saturating_sub(1)).collect();
    kept.push('…');
    kept
}
