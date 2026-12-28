// Group routing reads visible prose only. Leave the stored body untouched for replay.
pub(crate) fn contains_mention(lower_body: &str, needle: &str) -> bool {
    let name = needle.trim().trim_start_matches('@');
    if name.is_empty() {
        return false;
    }
    let token = format!("@{}", name.to_lowercase());
    let mut fence = None;
    for raw in lower_body.lines() {
        let line = raw.trim_start();
        let delimiter = line.as_bytes().first().copied();
        let width = line.bytes().take_while(|b| Some(*b) == delimiter).count();
        if let Some((marker, min_width)) = fence {
            if delimiter == marker && width >= min_width && line[width..].trim().is_empty() {
                fence = None;
            }
            continue;
        }
        if raw.starts_with("    ") || raw.starts_with('\t') || line.starts_with('>') {
            continue;
        }
        if matches!(delimiter, Some(b'`' | b'~')) && width >= 3 {
            fence = Some((delimiter, width));
            continue;
        }
        if prose_mentions(line, &token) {
            return true;
        }
    }
    false
}

fn prose_mentions(line: &str, token: &str) -> bool {
    let mut code_width = 0;
    let mut ticks = 0;
    for (i, ch) in line.char_indices() {
        if ch == '`' {
            ticks += 1;
            continue;
        }
        if ticks > 0 {
            if code_width == 0 {
                code_width = ticks;
            } else if ticks == code_width {
                code_width = 0;
            }
            ticks = 0;
        }
        if code_width != 0 || ch != '@' {
            continue;
        }
        let before = line[..i].chars().next_back();
        if before.is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | '\\'))
        {
            continue;
        }
        if let Some(rest) = line[i..].strip_prefix(token) {
            if rest
                .chars()
                .next()
                .is_none_or(|c| !c.is_alphanumeric() && c != '_' && c != '-')
            {
                return true;
            }
        }
    }
    false
}
