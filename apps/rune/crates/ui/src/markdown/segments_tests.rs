//! How a reply splits into prose, table and code runs.

use super::segments::{reference_definitions, with_definitions};
use super::{Segment, segments};

#[test]
fn an_unindented_fence_is_its_own_segment_and_a_list_items_fence_is_not() {
    let src = "Intro\n```rust\nlet a = 1;\n```\nAfter\n- item\n  ```\n  y\n  ```\n";
    assert_eq!(
        segments(src),
        vec![
            Segment::Prose("Intro\n".into()),
            Segment::Code("```rust\nlet a = 1;\n```\n".into()),
            Segment::Prose("After\n- item\n  ```\n  y\n  ```\n".into()),
        ]
    );
    // Still open while it streams: the code run grows to the end.
    assert_eq!(segments("Intro\n```\nx\n")[1], Segment::Code("```\nx\n".into()));
}

#[test]
fn a_backtick_run_with_a_backtick_after_it_is_inline_code_not_a_fence() {
    let src = "```a`b```\nstill prose\n| a | b |\n";
    assert_eq!(segments(src), vec![Segment::Prose("```a`b```\nstill prose\n".into()), Segment::Table("| a | b |\n".into())]);
}

#[test]
fn a_fence_indented_four_spaces_inside_code_does_not_close_it() {
    let src = "```md\n    ```\nmore code\n```\nprose\n";
    assert_eq!(
        segments(src),
        vec![Segment::Code("```md\n    ```\nmore code\n```\n".into()), Segment::Prose("prose\n".into())]
    );
}

#[test]
fn a_definition_reaches_the_runs_that_do_not_make_it() {
    let parts = segments("See [docs][r].\n\n```\n[x]: not a definition\n```\n\n[r]: https://example.com/\n[^1]: a footnote\n");
    let defs = reference_definitions(&parts);
    assert_eq!(defs, vec!["[r]: https://example.com/".to_owned()]);
    let Segment::Prose(first) = &parts[0] else { panic!("prose first: {parts:?}") };
    assert_eq!(with_definitions(first, &defs), "See [docs][r].\n\n[r]: https://example.com/\n");
    let Segment::Prose(last) = &parts[2] else { panic!("prose last: {parts:?}") };
    assert_eq!(&with_definitions(last, &defs), last, "a run that makes the definition is left as it is");
}
