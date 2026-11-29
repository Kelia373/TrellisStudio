//! Link chips in agent prose (`chat-markdown-bare-links.ts` and `LinkChip.tsx`):
//! bare web URLs become Markdown links whose visible label is the preview title,
//! while explicit Markdown links keep their author's label and get no chip icon.
//!
//! rune-kit cannot tell the two link forms apart after parsing, so an explicit
//! link's destination is rewritten behind `termul-explicit:` here and unwrapped
//! in [`classify`](super::classify). That scheme is not `http(s)`, so rune-kit's
//! icon pass leaves the link alone.

use model::link_previews;
use pulldown_cmark::{Event, LinkType, Options, Parser, Tag, TagEnd};
use rune::Pixels;

/// The hidden destination scheme of an explicit Markdown web link.
pub const EXPLICIT_SCHEME: &str = "termul-explicit:";

/// What one bare URL's chip draws.
#[derive(Clone, Debug)]
pub struct LinkChipView {
    pub label: String,
    pub icon: Option<Pixels>,
}

/// The source an image should resolve after explicit-link hiding. Reference-style
/// images share their definition with links, so the hidden scheme can reach an
/// image even though only links use it to stay chipless.
pub(super) fn image_source(src: &str) -> &str {
    src.strip_prefix(EXPLICIT_SCHEME).unwrap_or(src)
}

struct Replacement {
    start: usize,
    end: usize,
    text: String,
}

/// `src` with bare web URLs rewritten as `[chip label](url)`. Markdown's own
/// parse decides what is prose: fences, indented code, inline code, explicit
/// links, reference labels and HTML keep their text byte for byte.
pub fn rewrite_chips(
    src: &str,
    resolve: bool,
    lookup: &mut dyn FnMut(&str, bool) -> Option<LinkChipView>,
) -> String {
    let mut replacements = reference_replacements(src);
    parser_replacements(src, resolve, lookup, &mut replacements);
    apply_replacements(src, replacements)
}

/// Every bare web URL prose would chip. Streaming replies are complete lines
/// only because their caller passes `resolve = false` for the tail; this scan
/// is for settled text.
pub fn bare_urls(src: &str) -> Vec<String> {
    let mut urls = Vec::new();
    rewrite_chips(src, true, &mut |url, _| {
        urls.push(url.to_owned());
        None
    });
    urls
}

/// Reference definitions are not parser events, so hide their destinations in
/// a separate line pass. Fence tracking keeps code samples byte for byte.
fn reference_replacements(src: &str) -> Vec<Replacement> {
    let mut out = Vec::new();
    let mut fence: Option<(u8, usize)> = None;
    let mut at = 0;
    for line in src.split_inclusive('\n') {
        let trimmed = line.trim_start();
        let marker = super::fences::fence_marker(trimmed);
        let before = fence;
        fence = match (fence, marker) {
            (None, Some(open)) => Some(open),
            (Some((ch, n)), Some((mch, m)))
                if ch == mch && m >= n && trimmed[m..].trim().is_empty() =>
            {
                None
            }
            (open, _) => open,
        };
        if before.is_none()
            && marker.is_none()
            && let Some(rewritten) = reference_definition(line)
        {
            out.push(Replacement {
                start: at,
                end: at + line.len(),
                text: rewritten,
            });
        }
        at += line.len();
    }
    out
}

/// Chip and explicit-link replacements, using pulldown's source offsets. Bare
/// GFM autolinks are not a pulldown link event (rune-kit implements that GFM
/// extension itself), so ordinary text events get the same small GFM scanner.
fn parser_replacements(
    src: &str,
    resolve: bool,
    lookup: &mut dyn FnMut(&str, bool) -> Option<LinkChipView>,
    replacements: &mut Vec<Replacement>,
) {
    let opts = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS;
    let mut linked = 0usize;
    let mut blocked = 0usize;
    for (event, range) in Parser::new_ext(src, opts).into_offset_iter() {
        match event {
            Event::Start(Tag::CodeBlock(_) | Tag::HtmlBlock) => {
                blocked += 1;
            }
            Event::End(TagEnd::CodeBlock | TagEnd::HtmlBlock) => {
                blocked = blocked.saturating_sub(1);
            }
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                ..
            })
            | Event::Start(Tag::Image {
                link_type,
                dest_url,
                ..
            }) => {
                if linked == 0 {
                    if link_type == LinkType::Autolink {
                        if link_previews::is_http_url(&dest_url)
                            && let Some(text) = chip_markdown(&dest_url, resolve, lookup)
                        {
                            replacements.push(Replacement {
                                start: range.start,
                                end: range.end,
                                text,
                            });
                        }
                    } else {
                        let raw = &src[range.start..range.end];
                        if let Some((end, rewritten, valid)) = explicit_link(raw, 0)
                            && valid
                        {
                            replacements.push(Replacement {
                                start: range.start,
                                end: range.start + end,
                                text: rewritten,
                            });
                        }
                    }
                }
                linked += 1;
            }
            Event::End(TagEnd::Link | TagEnd::Image) => {
                linked = linked.saturating_sub(1);
            }
            Event::Text(_) if linked == 0 && blocked == 0 => {
                for link in scan_gfm_links(src, range.start, range.end) {
                    if let Some(text) = chip_markdown(&link.dest, resolve, lookup) {
                        replacements.push(Replacement {
                            start: link.start,
                            end: link.end,
                            text,
                        });
                    }
                }
            }
            _ => {}
        }
    }
}

fn apply_replacements(src: &str, mut replacements: Vec<Replacement>) -> String {
    replacements.sort_by_key(|r| (r.start, r.end));
    let mut out = String::with_capacity(src.len());
    let mut at = 0;
    for replacement in replacements {
        if replacement.start < at || replacement.end > src.len() {
            continue;
        }
        out.push_str(&src[at..replacement.start]);
        out.push_str(&replacement.text);
        at = replacement.end;
    }
    out.push_str(&src[at..]);
    out
}

struct BareLink {
    start: usize,
    end: usize,
    dest: String,
}

fn scan_gfm_links(text: &str, seg_start: usize, seg_end: usize) -> Vec<BareLink> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = seg_start;
    while i < seg_end {
        let rest = &text[i..seg_end];
        let (prefix_len, www) = if rest
            .get(..8)
            .is_some_and(|s| s.eq_ignore_ascii_case("https://"))
        {
            (8, false)
        } else if rest
            .get(..7)
            .is_some_and(|s| s.eq_ignore_ascii_case("http://"))
        {
            (7, false)
        } else if rest
            .get(..4)
            .is_some_and(|s| s.eq_ignore_ascii_case("www."))
        {
            (4, true)
        } else {
            i += rest.chars().next().map_or(1, char::len_utf8);
            continue;
        };
        let valid_prev = if www {
            i == 0
                || matches!(
                    bytes[i - 1],
                    b' ' | b'\t' | b'\n' | b'\r' | b'(' | b'*' | b'_' | b'[' | b']' | b'~'
                )
        } else {
            i == 0 || !bytes[i - 1].is_ascii_alphabetic()
        };
        if !valid_prev {
            i += prefix_len;
            continue;
        }
        let raw_len = rest
            .find(|c: char| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>'))
            .unwrap_or(rest.len());
        let mut end = i + raw_len;
        trim_gfm_autolink(text, i, prefix_len, &mut end);
        let matched = &text[i..end];
        if valid_autolink_domain(&matched[prefix_len..]) {
            let dest = if www {
                format!("http://{matched}")
            } else {
                matched.to_owned()
            };
            out.push(BareLink {
                start: i,
                end,
                dest,
            });
            i = end;
        } else {
            i += prefix_len;
        }
    }
    out
}

fn trim_gfm_autolink(text: &str, start: usize, prefix_len: usize, end: &mut usize) {
    loop {
        let slice = &text[start..*end];
        if slice.len() <= prefix_len {
            break;
        }
        let Some(last) = slice.chars().next_back() else {
            break;
        };
        if matches!(
            last,
            '?' | '!' | '.' | ',' | ':' | '*' | '_' | '~' | '\'' | '"'
        ) {
            *end -= last.len_utf8();
            continue;
        }
        if last == ')' {
            let body = &slice[prefix_len..];
            let opens = body.bytes().filter(|&b| b == b'(').count();
            let closes = body.bytes().filter(|&b| b == b')').count();
            if closes > opens {
                *end -= 1;
                continue;
            }
            break;
        }
        if last == ']' {
            let body = &slice[prefix_len..];
            let opens = body.bytes().filter(|&b| b == b'[').count();
            let closes = body.bytes().filter(|&b| b == b']').count();
            if closes > opens {
                *end -= 1;
                continue;
            }
            break;
        }
        if last == ';' {
            let before_semi = &slice[..slice.len() - 1];
            if let Some(amp) = before_semi.rfind('&') {
                let entity = &before_semi[amp + 1..];
                if !entity.is_empty()
                    && entity.bytes().all(|b| b.is_ascii_alphanumeric())
                    && amp >= prefix_len
                {
                    *end = start + amp;
                    continue;
                }
            }
            *end -= 1;
            continue;
        }
        break;
    }
}

fn valid_autolink_domain(after_prefix: &str) -> bool {
    let len = after_prefix
        .char_indices()
        .find(|(_, c)| {
            !matches!(c, '-' | '.' | '_')
                && (c.is_whitespace() || c.is_control() || c.is_ascii_punctuation())
        })
        .map_or(after_prefix.len(), |(i, _)| i);
    let domain = &after_prefix[..len];
    if domain.is_empty() {
        return false;
    }
    let segments: Vec<&str> = domain.split('.').collect();
    !segments
        .iter()
        .rev()
        .take(2)
        .any(|segment| segment.contains('_'))
}

fn chip_markdown(
    dest: &str,
    resolve: bool,
    lookup: &mut dyn FnMut(&str, bool) -> Option<LinkChipView>,
) -> Option<String> {
    let chip = lookup(dest, resolve)?;
    let mut out = String::new();
    out.push('[');
    out.push_str(&label_escape(&chip.label));
    out.push_str("](<");
    out.push_str(dest);
    out.push_str(">)");
    Some(out)
}

fn label_escape(label: &str) -> String {
    let mut out = String::with_capacity(label.len());
    for c in label.chars() {
        if matches!(c, '\\' | '[' | ']' | '*' | '_' | '`') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// `(end, rewritten, valid)`. `valid` means the brackets formed an inline link;
/// an unfinished one still protects the rest of the span from bare-link scans.
fn explicit_link(line: &str, at: usize) -> Option<(usize, String, bool)> {
    let open = at + usize::from(line[at..].starts_with('!'));
    if !line[open..].starts_with('[') {
        return None;
    }
    let close = close_bracket(line, open)?;
    if !line[close + 1..].starts_with('(') {
        return None;
    }
    let paren = close + 1;
    let Some(endparen) = close_paren(line, paren) else {
        return Some((line.len(), line[at..].to_owned(), false));
    };
    let original = &line[at..endparen + 1];
    let inner_start = paren + 1;
    let inner_end = endparen;
    let inner = &line[inner_start..inner_end];
    let lead = inner.len() - inner.trim_start().len();
    let body = &inner[lead..];
    let (dest_rel, dest_len, angle) = if body.starts_with('<') {
        match body.find('>') {
            Some(n) => (1, n - 1, true),
            None => return Some((endparen + 1, original.to_owned(), true)),
        }
    } else {
        let len = body.find(char::is_whitespace).unwrap_or(body.len());
        (0, len, false)
    };
    let dest_start = inner_start + lead + dest_rel;
    let dest = &line[dest_start..dest_start + dest_len];
    if !link_previews::is_http_url(dest) {
        return Some((endparen + 1, original.to_owned(), true));
    }
    let hidden = format!("<{EXPLICIT_SCHEME}{dest}>");
    let token_start = inner_start + lead;
    let token_end = if angle {
        inner_start + lead + body.find('>').expect("angle destination") + 1
    } else {
        dest_start + dest_len
    };
    let mut rewritten = String::with_capacity(original.len() + EXPLICIT_SCHEME.len() + 2);
    rewritten.push_str(&line[at..token_start]);
    rewritten.push_str(&hidden);
    rewritten.push_str(&line[token_end..endparen + 1]);
    Some((endparen + 1, rewritten, true))
}

/// A link reference definition (`[id]: https://…`), rewritten like an explicit
/// inline link so its references keep their labels and get no chip icon.
fn reference_definition(line: &str) -> Option<String> {
    let indent = line.len() - line.trim_start().len();
    if indent > 3 {
        return None;
    }
    let start = indent;
    if !line[start..].starts_with('[') {
        return None;
    }
    let label_end = start + line[start..].find("]:")?;
    let rest_start = label_end + 2;
    let rest = &line[rest_start..];
    let lead = rest.len() - rest.trim_start().len();
    let body = &rest[lead..];
    if body.starts_with(|c: char| !c.is_ascii_alphanumeric() && c != '<' && c != '#') {
        return None;
    }
    let (dest_rel, dest_len, token_len) = if body.starts_with('<') {
        let close = body.find('>')?;
        (1, close - 1, close + 1)
    } else {
        let len = body.find(char::is_whitespace).unwrap_or(body.len());
        (0, len, len)
    };
    let dest = &body[dest_rel..dest_rel + dest_len];
    if !link_previews::is_http_url(dest) {
        return None;
    }
    let token_start = rest_start + lead;
    let token_end = rest_start + lead + token_len;
    let mut out = String::with_capacity(line.len() + EXPLICIT_SCHEME.len() + 2);
    out.push_str(&line[..token_start]);
    out.push_str(&format!("<{EXPLICIT_SCHEME}{dest}>"));
    out.push_str(&line[token_end..]);
    Some(out)
}

fn close_bracket(line: &str, open: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = open;
    while i < line.len() {
        let c = line[i..].chars().next()?;
        if c == '\\' {
            i += c.len_utf8();
            if i < line.len() {
                i += line[i..].chars().next()?.len_utf8();
            }
            continue;
        }
        if c == '[' {
            depth += 1;
        } else if c == ']' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += c.len_utf8();
    }
    None
}

fn close_paren(line: &str, open: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut angle = false;
    let mut i = open;
    while i < line.len() {
        let c = line[i..].chars().next()?;
        if c == '\\' {
            i += c.len_utf8();
            if i < line.len() {
                i += line[i..].chars().next()?.len_utf8();
            }
            continue;
        }
        match c {
            '<' => angle = true,
            '>' => angle = false,
            '(' if !angle => depth += 1,
            ')' if !angle => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += c.len_utf8();
    }
    None
}

#[cfg(test)]
#[path = "chips_tests.rs"]
mod tests;
