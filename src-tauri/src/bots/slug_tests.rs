//! A slug is the one user-controlled path component, so these are the cases
//! that must not get through.

use super::slug::BotSlug;
use super::BotError;

#[test]
fn plain_lowercase_names_are_accepted() {
    for raw in ["bot", "dev-bot", "a1", "my-second-bot", "a"] {
        assert_eq!(BotSlug::parse(raw).unwrap().as_str(), raw);
    }
}

#[test]
fn anything_that_could_escape_a_directory_is_refused() {
    for raw in [
        "",
        "-bot",
        "bot-",
        "a--b",
        "Bot",
        "a/b",
        "a\\b",
        "..",
        "../etc",
        "a b",
        "a.b",
        "a\u{00e4}",
        "bot\n",
    ] {
        assert!(
            matches!(BotSlug::parse(raw), Err(BotError::InvalidSlug(_))),
            "{raw:?} must be refused"
        );
    }
}

#[test]
fn a_slug_longer_than_the_limit_is_refused() {
    let long = "a".repeat(BotSlug::MAX_LEN);
    assert!(BotSlug::parse(&long).is_ok());
    let too_long = "a".repeat(BotSlug::MAX_LEN + 1);
    assert!(BotSlug::parse(&too_long).is_err());
}

#[test]
fn a_name_becomes_one_dash_separated_slug() {
    assert_eq!(
        BotSlug::from_name("  Release  Notes!! ").unwrap().as_str(),
        "release-notes"
    );
    assert_eq!(BotSlug::from_name("dev").unwrap().as_str(), "dev");
    assert_eq!(
        BotSlug::from_name("Bot #2 (fast)").unwrap().as_str(),
        "bot-2-fast"
    );
}

#[test]
fn a_name_with_no_letters_or_digits_is_refused() {
    assert!(matches!(
        BotSlug::from_name("!!!"),
        Err(BotError::InvalidSlug(_))
    ));
}

#[test]
fn a_numbered_fallback_slug_is_the_lowest_free_one() {
    let first = BotSlug::free_numbered(|_| false).unwrap();
    assert_eq!(first.as_str(), "bot-1");

    let skipping_one = BotSlug::free_numbered(|slug| slug.as_str() == "bot-1").unwrap();
    assert_eq!(skipping_one.as_str(), "bot-2");

    let skipping_two =
        BotSlug::free_numbered(|slug| matches!(slug.as_str(), "bot-1" | "bot-2")).unwrap();
    assert_eq!(skipping_two.as_str(), "bot-3");
}

#[test]
fn a_very_long_name_is_cut_to_a_valid_slug() {
    let slug = BotSlug::from_name(&"x".repeat(200)).unwrap();
    assert_eq!(slug.as_str().len(), BotSlug::MAX_LEN);
    let trailing = BotSlug::from_name(&format!("{} tail", "y".repeat(62))).unwrap();
    assert!(!trailing.as_str().ends_with('-'), "{trailing}");
}
