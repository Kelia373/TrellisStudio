//! A reply's segments: runs of prose, runs of GFM table lines, and top-level fenced code
//! blocks, each drawn as its own rune-kit `Markdown`. Code is a run of its own so its text
//! never fades in (Streamdown's animate plugin leaves text under `pre` alone), and the seams
//! keep what one document would have had: the margins the toolkit collapses between blocks,
//! and reference-link definitions made in another run.

use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag};

use super::fences::{self, Fence};

/// One run of a reply: prose, the lines of one GFM table, or one top-level fenced code block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Segment {
    Prose(String),
    Table(String),
    /// A top-level CommonMark fence (indented 0-3 spaces, outside any list item or block
    /// quote), through its closing fence (or the end, while it is still open). A fence inside a
    /// list item or a block quote stays in its prose run.
    Code(String),
}

/// Where a line sits: in prose, inside a fence of a prose run (the marker run only), or inside
/// a top-level code run.
#[derive(Clone, Copy)]
enum Open {
    Loose((u8, usize)),
    Code(Fence),
}

/// Splits a reply into prose, table and code runs. A line inside a fence is prose (or code,
/// for a top-level fence, [`blocks`]); a line that starts with `|` outside one is a
/// table line. Blank runs
/// are dropped.
pub fn segments(src: &str) -> Vec<Segment> {
    let (starts, indented) = blocks(src);
    let mut out: Vec<Segment> = Vec::new();
    let mut fence: Option<Open> = None;
    let mut at = 0;
    // The indented code blocks come in source order; `next` is the first not yet behind us.
    let mut next = 0;
    for line in src.split_inclusive('\n') {
        let line_start = at;
        at += line.len();
        while indented.get(next).is_some_and(|r| r.end <= line_start) {
            next += 1;
        }
        match fence {
            Some(Open::Code(open)) => {
                if let Some(Segment::Code(buf)) = out.last_mut() {
                    buf.push_str(line);
                }
                if fences::closes(line, open) {
                    fence = None;
                }
                continue;
            }
            _ if starts.binary_search(&line_start).is_ok() => {
                if let Some((open, _)) = fences::parse_fence(line) {
                    fence = Some(Open::Code(open));
                    out.push(Segment::Code(line.to_owned()));
                    continue;
                }
            }
            _ => {}
        }
        let trimmed = line.trim_start();
        // A line of an indented code block is code text: a fence marker there opens nothing.
        let in_indented = indented.get(next).is_some_and(|r| at > r.start);
        let marker = fences::fence_marker(trimmed)
            .filter(|&(ch, n)| !in_indented && (ch != b'`' || !trimmed[n..].contains('`')));
        fence = match (fence, marker) {
            (None, Some(open)) => Some(Open::Loose(open)),
            (Some(Open::Loose((ch, n))), Some((mch, m))) if ch == mch && m >= n && trimmed[m..].trim().is_empty() => None,
            (open, _) => open,
        };
        let table = fence.is_none() && marker.is_none() && trimmed.starts_with('|');
        match (out.last_mut(), table) {
            (Some(Segment::Table(buf)), true) | (Some(Segment::Prose(buf)), false) => buf.push_str(line),
            (_, true) => out.push(Segment::Table(line.to_owned())),
            (_, false) => out.push(Segment::Prose(line.to_owned())),
        }
    }
    out.retain(|s| match s {
        Segment::Prose(t) | Segment::Table(t) | Segment::Code(t) => !t.trim().is_empty(),
    });
    out
}

/// The parser options rune-kit's `Markdown` renders with.
fn options() -> Options {
    Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS
}

/// The byte offsets of the lines that open a top-level fenced code block, ascending, and the
/// byte ranges of every indented code block. The toolkit's parser decides, as one document
/// would: a fence may sit 0-3 spaces in, and one in a list item, a block quote or an HTML
/// block is not top level; four spaces in (past any list item's own indent) make an indented
/// code block, whose lines never open or close a fence.
fn blocks(src: &str) -> (Vec<usize>, Vec<std::ops::Range<usize>>) {
    let mut depth = 0usize;
    let mut out = Vec::new();
    let mut indented = Vec::new();
    for (event, range) in Parser::new_ext(src, options()).into_offset_iter() {
        match event {
            Event::Start(Tag::CodeBlock(CodeBlockKind::Indented)) => {
                indented.push(range);
                depth += 1;
            }
            Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(_))) if depth == 0 => {
                out.push(src[..range.start].rfind('\n').map_or(0, |n| n + 1));
                depth += 1;
            }
            Event::Start(_) => depth += 1,
            Event::End(_) => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    (out, indented)
}

/// For each run, the reference-link definitions (`[label]: destination`) the reply makes in
/// other runs, as Markdown to put before the run's own source. Each run parses only its own
/// source, so a link defined across a fence would draw as literal text without them. The
/// toolkit's own parser (pulldown-cmark, same options) decides what a definition is and keeps
/// the first of a label, as one document would; each is copied byte for byte from the reply,
/// in reply order. Before the run, never after it: a run that ends inside an open fence would
/// take them as code, and a live run only grows at its end. Code runs get none. A definition
/// inside a block quote or list item is written out from its parsed label, destination and
/// title instead: its own lines carry the container's `>` or marker.
pub(super) fn shared_definitions(src: &str, parts: &[Segment]) -> Vec<String> {
    let parser = Parser::new_ext(src, options());
    let mut defs: Vec<(std::ops::Range<usize>, String)> = parser
        .reference_definitions()
        .iter()
        .filter_map(|(label, d)| {
            let line = src[..d.span.start].rfind('\n').map_or(0, |n| n + 1);
            let text = if src[line..d.span.start].trim().is_empty() {
                src.get(d.span.clone())?.trim().to_owned()
            } else {
                written_definition(label, &d.dest, d.title.as_deref())
            };
            Some((d.span.clone(), text))
        })
        .collect();
    defs.sort_by_key(|(r, _)| r.start);
    let mut at = 0;
    parts
        .iter()
        .map(|part| {
            let (Segment::Prose(run) | Segment::Table(run) | Segment::Code(run)) = part;
            let start = src[at..].find(run.as_str()).map_or(at, |i| at + i);
            let range = start..start + run.len();
            at = range.end;
            if matches!(part, Segment::Code(_)) {
                return String::new();
            }
            let mut out = String::new();
            for (_, text) in defs.iter().filter(|(d, _)| !range.contains(&d.start)) {
                out.push_str(text);
                out.push('\n');
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out
        })
        .collect()
}

/// `[label]: <dest> "title"`, escaped so it parses back to the same definition.
fn written_definition(label: &str, dest: &str, title: Option<&str>) -> String {
    let escape = |text: &str, special: &[char]| {
        text.chars().fold(String::new(), |mut out, ch| {
            if ch == '\\' || special.contains(&ch) {
                out.push('\\');
            }
            out.push(ch);
            out
        })
    };
    let mut out = format!("[{label}]: <{}>", escape(dest, &['<', '>']));
    if let Some(title) = title {
        out.push_str(&format!(" \"{}\"", escape(title, &['"'])));
    }
    out
}

/// The space a code run and the prose beside it would have had as one document: the toolkit
/// collapses a block's margins only inside one `Markdown`, and Troupe's code blocks have none
/// of their own (`code_margin(0, 0)`; the card carries its `my-4`), so the seam takes the
/// prose's last bottom margin above a fence, or its first top margin below one.
pub(super) fn seam_margin(prev: Option<&Segment>, part: &Segment) -> f32 {
    match (prev, part) {
        (Some(Segment::Prose(p)), Segment::Code(_)) => edge_margin(p, false),
        (Some(Segment::Code(_)), Segment::Prose(p)) => edge_margin(p, true),
        _ => 0.0,
    }
}

/// The kind of block a line starts, as far as its margins go.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Heading(usize),
    Rule,
    Quote,
    Image,
    List,
    Para,
}

fn kind(line: &str) -> Kind {
    let line = line.trim_start();
    let hashes = line.bytes().take_while(|&b| b == b'#').count();
    let rule = b"-*_".iter().any(|&m| line.bytes().all(|b| b == m || b == b' ') && line.bytes().filter(|&b| b == m).count() >= 3);
    let list = line.starts_with(['-', '*', '+']) && line[1..].starts_with(' ')
        || line.split_once(['.', ')']).is_some_and(|(n, rest)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) && rest.starts_with(' '));
    if (1..=6).contains(&hashes) && line[hashes..].starts_with(' ') {
        Kind::Heading(hashes)
    } else if rule {
        Kind::Rule
    } else if line.starts_with('>') {
        Kind::Quote
    } else if line.starts_with("![") && line.ends_with(')') {
        Kind::Image
    } else if list {
        Kind::List
    } else {
        Kind::Para
    }
}

/// A Setext underline's heading level: `=` makes an `h1`, `-` an `h2`.
fn setext(line: &str) -> Option<usize> {
    let t = line.trim();
    if !t.is_empty() && t.bytes().all(|b| b == b'=') {
        Some(1)
    } else if !t.is_empty() && t.bytes().all(|b| b == b'-') {
        Some(2)
    } else {
        None
    }
}

/// rune-kit's margin (`markdown::render::margins`) for the block that starts (`top`) or ends a
/// prose run. A paragraph line followed by a Setext underline is a heading, not a rule. A
/// reference definition draws no block, so its lines are passed over.
fn edge_margin(src: &str, top: bool) -> f32 {
    let defs: Vec<std::ops::Range<usize>> =
        Parser::new_ext(src, options()).reference_definitions().iter().map(|(_, d)| d.span.clone()).collect();
    let mut at = 0;
    let lines: Vec<&str> = src
        .split_inclusive('\n')
        .filter_map(|l| {
            let start = at;
            at += l.len();
            let in_def = defs.iter().any(|d| start < d.end && at > d.start);
            (!in_def && !l.trim().is_empty()).then(|| l.trim_end_matches(['\n', '\r']))
        })
        .collect();
    let block = if top {
        match (lines.first(), lines.get(1)) {
            (None, _) => return 0.0,
            (Some(&l), Some(&next)) if kind(l) == Kind::Para && src.contains(&format!("{l}\n{next}")) => {
                setext(next).map_or(kind(l), Kind::Heading)
            }
            (Some(&l), _) => kind(l),
        }
    } else {
        match (lines.len().checked_sub(2).map(|i| lines[i]), lines.last()) {
            (_, None) => return 0.0,
            (Some(prev), Some(&l)) if kind(prev) == Kind::Para && src.contains(&format!("{prev}\n{l}")) => {
                setext(l).map_or(kind(l), Kind::Heading)
            }
            (_, Some(&l)) => kind(l),
        }
    };
    let (mt, mb) = match block {
        Kind::Heading(1) => (28.0, 12.0),
        Kind::Heading(2) => (24.0, 10.0),
        Kind::Heading(_) => (20.0, 8.0),
        Kind::Rule => (32.0, 32.0),
        Kind::Quote => (16.0, 16.0),
        Kind::Image => (24.0, 24.0),
        Kind::List => (8.0, 12.0),
        Kind::Para => (0.0, 12.0),
    };
    if top { mt } else { mb }
}
