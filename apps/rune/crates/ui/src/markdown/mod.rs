//! Troupe's chat Markdown (`components/chat/chat-agent-prose.tsx` and its `chat-markdown-*`
//! plugins) on rune-kit's streaming [`Markdown`]: prose in the chat's type, code fences in a
//! framed card with Download and Copy, GFM tables in a framed card with Copy, Download and a
//! full-window view, images from the app's cache, bare file paths that open the file, and
//! `termul-plan` fences hidden.
//!
//! A reply renders as segments: runs of prose, runs of table lines and top-level code
//! fences (which never fade in while the reply streams), each its own
//! `Markdown` keyed by its index. A stream only grows the last segment or adds one after it,
//! so earlier segments keep their keys, and a byte-at-a-time stream ends on the same element
//! tree as the whole reply drawn at once (`stream_tests.rs`).

mod chips;
mod fences;
mod highlight;
mod links;
mod style;
mod table;

#[cfg(test)]
mod fences_tests;
#[cfg(test)]
mod links_tests;
#[cfg(test)]
mod reveal_tests;
#[cfg(test)]
mod stream_tests;
#[cfg(test)]
mod seam_tests;

use std::rc::Rc;

use rune::{El, Image, col, el, row, text};
use rune_kit::Markdown;
use theme::Tokens;
use theme::icons as i;

pub use chips::{EXPLICIT_SCHEME, LinkChipView, bare_urls, rewrite_chips};
pub use fences::{PLAN_LANGUAGE, agent_prose, normalize_plan_fence_boundary, strip_empty_fences, strip_plan_fences};
pub use highlight::{highlighter, recut};
pub use links::{FILE_SCHEME, LinkTarget, classify, find_paths, link_file_paths};
pub use style::{markdown_style, syntax_colour, syntax_theme};
pub use table::{TABLE_ZOOM, table_zoom};

use crate::type_::mono;
use crate::{IconActionButton, IconActionSize, icon_action_group};

/// A press on a link: a file to open, a URL or a fragment.
pub type OnLink<S> = Rc<dyn Fn(&mut S, LinkTarget, &mut rune::Tx)>;
/// A request for a table's full-window view, with the table's Markdown.
pub type OnTableZoom<S> = Rc<dyn Fn(&mut S, String)>;
/// The app's picture for an image source, if it has one.
pub type Images = Rc<dyn Fn(&str) -> Option<Image>>;
/// The chip view for one bare web URL, or None to leave it a plain link.
pub type LinkChips = Rc<dyn Fn(&str, bool) -> Option<LinkChipView>>;
/// Reports one rendered chat message for link scanning (session, message,
/// whether the report is part of the visible-row snapshot).
pub type LinkScan = Rc<dyn Fn(&str, &model::acp::types::ChatMessage, bool)>;

/// What a reply's Markdown hands back to the app.
pub struct Hooks<S> {
    pub on_link: OnLink<S>,
    pub on_table_zoom: OnTableZoom<S>,
    pub images: Images,
    /// Link-chip lookup. Chat replies set it; Markdown outside chat leaves it None.
    pub link_chips: Option<LinkChips>,
    /// Rendered-message report for link scanning. Chat transcripts set it.
    pub link_scan: Option<LinkScan>,
}

impl<S> Clone for Hooks<S> {
    fn clone(&self) -> Self {
        Hooks {
            on_link: self.on_link.clone(),
            on_table_zoom: self.on_table_zoom.clone(),
            images: self.images.clone(),
            link_chips: self.link_chips.clone(),
            link_scan: self.link_scan.clone(),
        }
    }
}

impl<S> Default for Hooks<S> {
    fn default() -> Self {
        Hooks {
            on_link: Rc::new(|_, _, _| {}),
            on_table_zoom: Rc::new(|_, _| {}),
            images: Rc::new(|_| None),
            link_chips: None,
            link_scan: None,
        }
    }
}

/// One run of a reply: prose, the lines of one GFM table, or one top-level fenced code block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Segment {
    Prose(String),
    Table(String),
    /// A fence opened at the line's start, through its closing fence (or the end, while it is
    /// still open). Its own run so its text never fades in: Streamdown's animate plugin leaves
    /// text under `pre` alone. A fence indented under a list item stays in its prose run.
    Code(String),
}

/// Splits a reply into prose, table and code runs. A line inside a fence is prose (or code,
/// for a fence that opened unindented); a line that starts with `|` outside one is a table
/// line. Blank runs are dropped.
pub fn segments(src: &str) -> Vec<Segment> {
    let mut out: Vec<Segment> = Vec::new();
    // The open fence, and whether it opened unindented (a code run of its own).
    let mut fence: Option<((u8, usize), bool)> = None;
    for line in src.split_inclusive('\n') {
        let trimmed = line.trim_start();
        let marker = fences::fence_marker(trimmed);
        let opens = fence.is_none() && marker.is_some();
        let in_code = match fence {
            Some((_, top)) => top,
            None => opens && fences::fence_marker(line).is_some(),
        };
        fence = match (fence, marker) {
            (None, Some(open)) => Some((open, in_code)),
            (Some(((ch, n), _)), Some((mch, m))) if ch == mch && m >= n && trimmed[m..].trim().is_empty() => None,
            (open, _) => open,
        };
        if in_code {
            match out.last_mut() {
                Some(Segment::Code(buf)) if !opens => buf.push_str(line),
                _ => out.push(Segment::Code(line.to_owned())),
            }
            continue;
        }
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

/// The space a code run and the prose beside it would have had as one document: the toolkit
/// collapses a block's margins only inside one `Markdown`, and Troupe's code blocks have none
/// of their own (`code_margin(0, 0)`; the card carries its `my-4`), so the seam takes the
/// prose's last bottom margin above a fence, or its first top margin below one.
fn seam_margin(prev: Option<&Segment>, part: &Segment) -> f32 {
    match (prev, part) {
        (Some(Segment::Prose(p)), Segment::Code(_)) => edge_margin(p.lines().rev(), false),
        (Some(Segment::Code(_)), Segment::Prose(p)) => edge_margin(p.lines(), true),
        _ => 0.0,
    }
}

/// rune-kit's margin (`markdown::render::margins`) for the block that starts (`top`) or ends a
/// prose run, read from its first or last non-blank line.
fn edge_margin<'a>(mut lines: impl Iterator<Item = &'a str>, top: bool) -> f32 {
    let Some(line) = lines.find(|l| !l.trim().is_empty()) else { return 0.0 };
    let line = line.trim_start();
    let hashes = line.bytes().take_while(|&b| b == b'#').count();
    let rule = line.len() >= 3
        && [b'-', b'*', b'_'].iter().any(|&m| line.bytes().all(|b| b == m || b == b' ') && line.bytes().filter(|&b| b == m).count() >= 3);
    let list = line.starts_with(['-', '*', '+']) && line[1..].starts_with(' ')
        || line.split_once(['.', ')']).is_some_and(|(n, rest)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) && rest.starts_with(' '));
    let (mt, mb) = if (1..=6).contains(&hashes) && line[hashes..].starts_with(' ') {
        match hashes {
            1 => (28.0, 12.0),
            2 => (24.0, 10.0),
            _ => (20.0, 8.0),
        }
    } else if rule {
        (32.0, 32.0)
    } else if line.starts_with('>') {
        (16.0, 16.0)
    } else if line.starts_with("![") && line.ends_with(')') {
        (24.0, 24.0)
    } else if list {
        (8.0, 12.0)
    } else {
        (0.0, 12.0)
    };
    if top { mt } else { mb }
}

/// An agent reply's prose: `raw` is the message text as the store holds it (plan fences and
/// all); `streaming` while the reply is still arriving. `key` names this reply's root.
pub fn prose<S: 'static>(t: &'static Tokens, key: &str, raw: &str, streaming: bool, hooks: &Hooks<S>) -> El {
    let base = link_file_paths(&agent_prose(raw, streaming));
    let src = match &hooks.link_chips {
        Some(chips) => {
            let chips = chips.clone();
            rewrite_chips(&base, !streaming, &mut move |url, resolve| chips(url, resolve))
        }
        None => base,
    };
    let parts = segments(&src);
    let last = parts.len().saturating_sub(1);
    let mut prev: Option<Segment> = None;
    let blocks = parts.into_iter().enumerate().map(|(n, part)| {
        // Only the last segment is still being written, but every segment of a streaming reply
        // keeps its reveal, so words still fading as a new segment opens finish their fade.
        let live = Live { parse: streaming && n == last, fade: streaming };
        let top = seam_margin(prev.as_ref(), &part);
        let block = match &part {
            Segment::Prose(src) => prose_run(t, src.clone(), live, hooks),
            Segment::Table(src) => table::framed(t, src, live, hooks),
            // `pre` text never fades (Streamdown's animate plugin skips it).
            Segment::Code(src) => prose_run(t, src.clone(), Live { fade: false, ..live }, hooks),
        };
        prev = Some(part);
        let block = block.key(format!("seg{n}"));
        if top > 0.0 { block.mt(top) } else { block }
    });
    col().key(key.to_owned()).w_full().min_w(0.0).children(blocks)
}

/// A thought's markdown (`.thought-markdown`): 12-point muted text, bold in the foreground
/// ink, headings at the body's size, code in a plain frame. `raw` is already shaped by
/// `thoughtMarkdown`.
pub fn thought_prose<S: 'static>(t: &'static Tokens, key: &str, raw: &str, streaming: bool, hooks: &Hooks<S>) -> El {
    let c = &t.colors;
    let body = crate::type_::sans(12.0, 400.0, 16.0);
    let heading = crate::type_::sans(12.0, 600.0, 16.0);
    let style = markdown_style(t)
        .text(c.muted_foreground)
        .body_font(body)
        .heading_font(1, heading)
        .heading_font(2, heading)
        .heading_font(3, heading)
        .inline_code_bg(c.muted.alpha(0.45))
        .code_block_font(crate::type_::mono(12.0, 400.0, 16.0))
        .code_block_text(c.muted_foreground)
        .table_font(body);
    let md = markdown(t, link_file_paths(raw), streaming, hooks).render(&style);
    col().key(key.to_owned()).w_full().min_w(0.0).child(md)
}

/// How one segment of a reply is still arriving.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Live {
    /// The segment's source is still growing: parse its unfinished tail (`parseIncompleteMarkdown`).
    pub parse: bool,
    /// The reply is streaming: its new words fade in (`isAnimating`).
    pub fade: bool,
}

/// Streamdown's `fadeIn` (`STREAMDOWN_ANIMATED` in `chat-agent-prose.tsx`): while a reply
/// streams, each word that arrives fades in over `--stream-fade`, one word after another. A
/// settled reply carries no reveal, so it never replays. Under reduced motion there is no
/// reveal at all (`animated={reduced ? false : ...}`): the toolkit would only shorten the fade.
pub(crate) fn stream_reveal(t: &Tokens, md: Markdown, live: Live) -> Markdown {
    if live.fade && !crate::base::shimmer_text::reduced_motion() { md.reveal(t.numbers.stream_fade / 1000.0) } else { md }
}

/// The rune-kit `Markdown` for one prose run, with Troupe's hooks.
pub(crate) fn markdown<S: 'static>(t: &'static Tokens, src: String, streaming: bool, hooks: &Hooks<S>) -> Markdown {
    let link = hooks.on_link.clone();
    let images = hooks.images.clone();
    let mut md = Markdown::new(src)
        .streaming(streaming)
        .on_link_tx(move |s: &mut S, url: &str, tx: &mut rune::Tx| {
            if tx.button() != rune::PointerButton::Middle {
                link(s, classify(url), tx);
            }
        })
        .images(move |src| images(chips::image_source(src)))
        .highlighter(highlighter());
    if let Some(chips) = &hooks.link_chips {
        let chips = chips.clone();
        let accent = t.colors.primary;
        md = md
            .link_favicon(move |url| chips(url, true).and_then(|chip| chip.icon))
            .link_help(move |url| model::link_previews::is_http_url(url).then(|| url.to_owned()))
            .link_style(move |url| {
                if !model::link_previews::is_http_url(url) {
                    return None;
                }
                let span = rune::Span::new(0, 0).color(accent).underline(accent).weight(500.0);
                Some((span, rune::LinkPaint::new().color(accent).underline(accent)))
            });
    }
    md
}

fn prose_run<S: 'static>(t: &'static Tokens, src: String, live: Live, hooks: &Hooks<S>) -> El {
    let mut style = markdown_style(t);
    if hooks.link_chips.is_some() {
        style = style.link_icons(14.0, 4.0);
    }
    // Selectable as one selection with the rest of the transcript (`SelectionContextLayer`).
    stream_reveal(t, markdown(t, src, live.parse, hooks), live)
        .selectable(true)
        .code_frame(move |card, frame| {
            if frame.language == Some(PLAN_LANGUAGE) {
                return el().a11y_hidden();
            }
            code_card::<S>(t, card, frame.index, frame.language.unwrap_or(""), frame.source.to_owned(), frame.open)
        })
        .diagram_frame(move |card, frame| code_card::<S>(t, card, frame.index, "mermaid", frame.source.to_owned(), frame.open))
        .render(&style)
}

/// A press that copies `text` to the clipboard.
pub(crate) fn copies<S: 'static>(text: String) -> impl Fn(&mut S, &mut rune::Tx) + 'static {
    move |_: &mut S, tx: &mut rune::Tx| tx.copy(text.clone())
}

/// Streamdown's `CodeBlock`: a rounded card with the language and the Download and Copy
/// buttons over the code (or a diagram), which sits in its own inset panel.
fn code_card<S: 'static>(
    t: &'static Tokens,
    code: El,
    index: usize,
    language: &str,
    source: String,
    open: bool,
) -> El {
    let c = &t.colors;
    let buttons = vec![
        IconActionButton::new(&i::DOWNLOAD, "Download")
            .size(IconActionSize::Sm)
            .disabled(open)
            .build(t),
        IconActionButton::new(&i::COPY, "Copy")
            .size(IconActionSize::Sm)
            .disabled(open)
            .build(t)
            .on_press_tx(copies::<S>(source)),
    ];
    col()
        .w_full()
        .my(16.0)
        .radius(12.0)
        .fill(c.card)
        .border(1.0, c.border)
        .padding(8.0)
        .child(
            row()
                .h(32.0)
                .pl(4.0)
                .items_center()
                .child(
                    text(if language.is_empty() { "text".to_owned() } else { language.to_owned() })
                        .font(mono(12.0, 400.0, 16.0))
                        .color(c.muted_foreground)
                        .grow(1.0),
                )
                .child(icon_action_group(t, false, buttons)),
        )
        .child(el().h(8.0))
        .child(col().key(code_key(index, language)).w_full().radius(6.0).fill(c.background).border(1.0, c.border).clip_rounded(6.0).child(code))
}

/// The key of a code block's inset panel: its place and its language, so a text selection
/// inside one block can tell its language from its path ([`code_language`]).
fn code_key(index: usize, language: &str) -> String {
    let language: String = language.chars().filter(|c| c.is_ascii_alphanumeric() || "_+#.-".contains(*c)).collect();
    format!("{CODE_KEY}{index}~{language}")
}

const CODE_KEY: &str = "code-";

/// The language of the one code block holding every path, or None when a path sits outside
/// code blocks or the paths span two blocks (`readMessageSelection`'s code body check).
pub fn code_language<'a>(paths: impl IntoIterator<Item = &'a str>) -> Option<String> {
    let mut found: Option<(&str, &str)> = None;
    for path in paths {
        let block = code_block_of(path)?;
        match found {
            None => found = Some(block),
            Some((prefix, _)) if prefix == block.0 => {}
            Some(_) => return None,
        }
    }
    found.map(|(_, language)| language.to_owned())
}

/// The path up to a code block's panel and its language.
fn code_block_of(path: &str) -> Option<(&str, &str)> {
    let mut at = 0;
    for segment in path.split('/') {
        let end = at + segment.len();
        if let Some((_, language)) = segment.strip_prefix(CODE_KEY).and_then(|rest| rest.split_once('~')) {
            return Some((&path[..end], language));
        }
        at = end + 1;
    }
    None
}
