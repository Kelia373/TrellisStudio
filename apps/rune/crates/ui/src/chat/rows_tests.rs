use std::rc::Rc;

use crate::composer::Pill;
use crate::markdown::{Hooks, LinkChipView};

use super::user_inline;

#[test]
fn urls_inside_composer_pill_labels_are_not_link_chips() {
    let pill = Pill::File { display: "https://inside-pill.dev/file".into(), abs_path: "/tmp/file".into() };
    let display = format!("{} https://outside.dev/ok", pill.token());
    let mut hooks = Hooks::<()>::default();
    hooks.link_chips = Some(Rc::new(|url, _| {
        Some(LinkChipView { label: format!("chip {url}"), icon: None })
    }));
    let (shown, _, links) = user_inline(theme::tokens("termul", true), &display, &hooks);
    assert_eq!(shown, "https://inside-pill.dev/file chip https://outside.dev/ok");
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].url, "https://outside.dev/ok");
}
