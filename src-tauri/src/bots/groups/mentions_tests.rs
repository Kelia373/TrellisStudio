use super::mentions::contains_mention;

#[test]
fn ignores_examples_and_quoted_handoffs() {
    for body in [
        "`@arch`",
        "> @arch\nsummary",
        "```text\n@arch\n```",
        "~~~\n@arch\n~~~",
        "    @arch",
        "person@arch.example",
        "ask @architect",
        "\\@arch",
    ] {
        assert!(!contains_mention(body, "arch"), "{body}");
    }
}

#[test]
fn keeps_real_mentions_after_examples() {
    for body in [
        "@arch，请检查",
        "> @writer\n@arch review",
        "`@arch` and @arch",
        "```\n@arch\n```\n@arch",
        "请 @arch 处理",
        "请@arch 处理",
    ] {
        assert!(contains_mention(body, "arch"), "{body}");
    }
}
