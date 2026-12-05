//! How a reply splits into prose, table and code runs.

use super::segments::shared_definitions;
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
fn each_run_gets_the_definitions_made_in_other_runs() {
    // A multi-line definition, a duplicate label (the first wins), a label with no destination
    // and a definition-like line inside a paragraph or a code block are the parser's call.
    let src = "See [docs][r] and [x].\n\n```\n[x]: https://code.example/\n```\n\n[r]:\n  https://example.com/\n  \"Docs\"\n\n[R]: https://later.example/\n\nText\n[p]: https://para.example/\n\n[e]:\n";
    let parts = segments(src);
    let defs = shared_definitions(src, &parts);
    assert_eq!(parts.len(), 3, "{parts:?}");
    assert_eq!(defs[0], "[r]:\n  https://example.com/\n  \"Docs\"\n\n");
    assert_eq!(defs[1], "", "code runs take none");
    assert_eq!(defs[2], "", "the run that makes the definition keeps its own");
}
