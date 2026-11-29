//! Link chips in agent prose (`chat-markdown-bare-links.ts` and `LinkChip.tsx`):
//! bare web URLs become Markdown links whose visible label is the preview title,
//! while explicit Markdown links keep their author's label and get no chip icon.
//!
//! rune-kit cannot tell the two link forms apart after parsing, so an explicit
//! link's destination is rewritten behind `termul-explicit:` here and unwrapped
//! in [`classify`](super::classify). That scheme is not `http(s)`, so rune-kit's
//! icon pass leaves the link alone.

use model::link_previews::{self, LinkSegment};
use rune::Pixels;

/// The hidden destination scheme of an explicit Markdown web link.
pub const EXPLICIT_SCHEME: &str = "termul-explicit:";

/// What one bare URL's chip draws.
#[derive(Clone, Debug)]
pub struct LinkChipView {
    pub label: String,
    pub icon: Option<Pixels>,
}

/// `src` with bare web URLs rewritten as `[chip label](url)`. Fences, inline
/// code, explicit links and HTML tags keep their text byte for byte.
pub fn rewrite_chips(
    src: &str,
    resolve: bool,
    lookup: &mut dyn FnMut(&str, bool) -> Option<LinkChipView>,
) -> String {
    let mut out = String::with_capacity(src.len());
    let mut fence: Option<(u8, usize)> = None;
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
        if before.is_none() && marker.is_none() {
            out.push_str(&rewrite_line(line, resolve, lookup));
        } else {
            out.push_str(line);
        }
    }
    out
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

fn rewrite_line(
    line: &str,
    resolve: bool,
    lookup: &mut dyn FnMut(&str, bool) -> Option<LinkChipView>,
) -> String {
    if let Some(definition) = reference_definition(line) {
        return definition;
    }
    let mut out = String::with_capacity(line.len());
    let mut plain = 0;
    let mut i = 0;
    while i < line.len() {
        let c = line[i..].chars().next().expect("in bounds");
        let width = c.len_utf8();
        if c == '\\' {
            i += width;
            if i < line.len() {
                i += line[i..].chars().next().expect("in bounds").len_utf8();
            }
            continue;
        }
        if c == '`' {
            let run = line[i..].bytes().take_while(|&b| b == b'`').count();
            let close = line[i + run..]
                .find(&"`".repeat(run))
                .map(|n| i + run + n + run);
            push_plain(&mut out, &line[plain..i], resolve, lookup);
            match close {
                Some(end) => {
                    out.push_str(&line[i..end]);
                    i = end;
                    plain = i;
                }
                None => {
                    out.push_str(&line[i..]);
                    return out;
                }
            }
            continue;
        }
        if c == '<' {
            if let Some(end) = angle_link_end(line, i) {
                let url = trim_angle_url(&line[i + 1..end]);
                push_plain(&mut out, &line[plain..i], resolve, lookup);
                if link_previews::is_http_url(&url) {
                    push_chip(&mut out, &url, resolve, lookup);
                } else {
                    out.push_str(&line[i..end + 1]);
                }
                i = end + 1;
                plain = i;
                continue;
            }
            if let Some(end) = line[i..].find('>').map(|n| i + n) {
                push_plain(&mut out, &line[plain..i], resolve, lookup);
                out.push_str(&line[i..end + 1]);
                i = end + 1;
                plain = i;
            } else {
                push_plain(&mut out, &line[plain..i], resolve, lookup);
                out.push_str(&line[i..]);
                return out;
            }
            continue;
        }
        if c == '[' || (c == '!' && line[i + 1..].starts_with('[')) {
            if let Some((end, rewritten, _valid)) = explicit_link(line, i) {
                push_plain(&mut out, &line[plain..i], resolve, lookup);
                out.push_str(&rewritten);
                i = end;
                plain = i;
                continue;
            }
            if looks_like_unfinished_link(line, i) {
                push_plain(&mut out, &line[plain..i], resolve, lookup);
                out.push_str(&line[i..]);
                return out;
            }
        }
        i += width;
    }
    push_plain(&mut out, &line[plain..], resolve, lookup);
    out
}

fn push_plain(
    out: &mut String,
    plain: &str,
    resolve: bool,
    lookup: &mut dyn FnMut(&str, bool) -> Option<LinkChipView>,
) {
    if plain.is_empty() {
        return;
    }
    for part in link_previews::split_links(plain) {
        match part {
            LinkSegment::Text(text) => out.push_str(&text),
            LinkSegment::Link(url) => push_chip(out, &url, resolve, lookup),
        }
    }
}

fn push_chip(
    out: &mut String,
    url: &str,
    resolve: bool,
    lookup: &mut dyn FnMut(&str, bool) -> Option<LinkChipView>,
) {
    if let Some(chip) = lookup(url, resolve) {
        out.push('[');
        out.push_str(&label_escape(&chip.label));
        out.push_str("](<");
        out.push_str(url);
        out.push_str(">)");
    } else {
        out.push_str(url);
    }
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

fn angle_link_end(line: &str, at: usize) -> Option<usize> {
    let rel = line[at..].find('>')?;
    let end = at + rel;
    let inner = &line[at + 1..end];
    (!inner.chars().any(char::is_whitespace) && inner.len() > "https://".len()).then_some(end)
}

fn trim_angle_url(inner: &str) -> String {
    link_previews::trim_url_candidate(inner)
}

/// `(end, rewritten, valid)`. `valid` means the brackets formed an inline link;
/// an unfinished one still protects the rest of the line from bare-link scans.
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

fn looks_like_unfinished_link(line: &str, at: usize) -> bool {
    line[at..].contains("](")
}

#[cfg(test)]
#[path = "chips_tests.rs"]
mod tests;
