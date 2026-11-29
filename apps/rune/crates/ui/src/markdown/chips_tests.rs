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

#[test]
fn www_and_gfm_autolink_edges_match_the_agent_markdown_parser() {
    let out = rewrite_chips("see www.example.com/x, or xhttps://no.dev/ or (https://yes.dev/a).", true, &mut lookup);
    assert!(out.contains("[chip http://www.example.com/x](<http://www.example.com/x>)"), "{out}");
    assert!(out.contains("xhttps://no.dev/"), "{out}");
    assert!(out.contains("([chip https://yes.dev/a](<https://yes.dev/a>))."), "{out}");
}

#[test]
fn a_non_ascii_path_and_angle_autolink_punctuation_stay_in_the_chip() {
    let out = rewrite_chips("Menu: https://example.com/café ok <https://x.dev/a,>", true, &mut lookup);
    assert!(out.contains("[chip https://example.com/café](<https://example.com/café>)"), "{out}");
    assert!(out.contains("[chip https://x.dev/a,](<https://x.dev/a,>)"), "{out}");
}

#[test]
fn uppercase_www_and_non_letter_protocol_boundaries_match_gfm() {
    let out = rewrite_chips("WWW.EXAMPLE.COM/x =https://eq.dev/a _https://under.dev/a", true, &mut lookup);
    assert!(out.contains("[chip http://WWW.EXAMPLE.COM/x](<http://WWW.EXAMPLE.COM/x>)"), "{out}");
    assert!(out.contains("=[chip https://eq.dev/a](<https://eq.dev/a>)"), "{out}");
    assert!(out.contains("_[chip https://under.dev/a](<https://under.dev/a>)"), "{out}");
}

#[test]
fn gfm_domains_are_permissive_except_late_underscores() {
    let out = rewrite_chips("https://user@example.com/x https://example-.com/x https://foo..com/x https://a_b.c/x", true, &mut lookup);
    assert!(out.contains("[chip https://user@example.com/x](<https://user@example.com/x>)"), "{out}");
    assert!(out.contains("[chip https://example-.com/x](<https://example-.com/x>)"), "{out}");
    assert!(out.contains("[chip https://foo..com/x](<https://foo..com/x>)"), "{out}");
    assert!(out.contains("https://a_b.c/x"), "{out}");
}

#[test]
fn image_sources_unwrap_the_explicit_link_hiding() {
    let out = rewrite_chips("![alt](https://img.dev/x.png)", true, &mut lookup);
    let hidden = "termul-explicit:https://img.dev/x.png";
    assert!(out.contains(hidden), "{out}");
    assert_eq!(image_source(hidden), "https://img.dev/x.png");
    assert_eq!(image_source("https://img.dev/x.png"), "https://img.dev/x.png");
}
