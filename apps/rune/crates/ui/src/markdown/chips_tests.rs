use super::*;

fn lookup(url: &str, resolve: bool) -> Option<LinkChipView> {
    assert!(resolve);
    Some(LinkChipView {
        label: format!("chip {url}"),
        icon: None,
    })
}

#[test]
fn a_bare_url_becomes_a_link_with_the_chip_label() {
    assert_eq!(
        rewrite_chips("see https://example.com/a, ok", true, &mut lookup),
        "see [chip https://example.com/a](<https://example.com/a>), ok"
    );
}

#[test]
fn code_fences_explicit_links_and_html_keep_their_text() {
    let src = "```\nhttps://in-fence.dev/\n```\n`https://code.dev/` [mine](https://explicit.dev/x) <span title=\"https://x.dev\">x</span>";
    let out = rewrite_chips(src, true, &mut lookup);
    assert!(out.contains("https://in-fence.dev/"));
    assert!(out.contains("`https://code.dev/`"));
    assert!(
        out.contains("[mine](<termul-explicit:https://explicit.dev/x>)"),
        "{out}"
    );
    assert!(out.contains("<span title=\"https://x.dev\">x</span>"));
}

#[test]
fn angle_autolinks_chip_but_reference_links_do_not_collect_bare_urls() {
    assert_eq!(
        bare_urls("go <https://angle.dev/x>\n[mine][r]\n\n[r]: https://ref.dev/"),
        ["https://angle.dev/x"]
    );
}

#[test]
fn markdown_metacharacters_in_a_title_are_escaped() {
    let out = rewrite_chips("https://example.com/", true, &mut |_, _| {
        Some(LinkChipView {
            label: "a *[x]*".into(),
            icon: None,
        })
    });
    assert_eq!(out, "[a \\*\\[x\\]\\*](<https://example.com/>)");
}
