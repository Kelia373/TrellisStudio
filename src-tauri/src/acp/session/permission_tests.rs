use super::*;

fn modes(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_string()).collect()
}

#[test]
fn unknown_and_unverified_modes_never_become_full_access() {
    for id in ["auto", "turbo", "build", "something-new", "", "draft"] {
        assert!(
            !is_full_access_mode(id),
            "{id} must not be a verified full-access mode"
        );
        assert_eq!(
            native_mode_tier(id),
            PermissionTier::Ask,
            "{id} must classify conservatively"
        );
    }
    let mut state = SessionPermission::default();
    state.observe_native_mode("build");
    assert_eq!(state.effective_tier(), PermissionTier::Ask);
    assert!(!state.is_full_access());
    assert!(state.dto().desired_tier.is_none());
    assert!(state.dto().confirmed);
}

#[test]
fn verified_modes_classify_without_guessing() {
    for id in [
        "bypassPermissions",
        "dontAsk",
        "full-access",
        "yolo",
        "agent-full-access",
    ] {
        assert!(is_full_access_mode(id), "{id}");
        assert_eq!(native_mode_tier(id), PermissionTier::FullAccess);
    }
    assert_eq!(native_mode_tier("acceptEdits"), PermissionTier::AcceptEdits);
    assert_eq!(
        native_mode_tier("workspace-write"),
        PermissionTier::AcceptEdits
    );
    assert_eq!(native_mode_tier("plan"), PermissionTier::Ask);
}

#[test]
fn host_override_wins_over_native_mode_and_clears_on_confirmed_native_switch() {
    let mut state = SessionPermission::default();
    state.observe_native_mode("build");
    state.apply_host_tier(PermissionTier::FullAccess);
    assert!(state.is_full_access());
    assert_eq!(state.selected_mode_id(), HOST_FULL_ACCESS_MODE_ID);

    // Native mode notifications never discard the explicit host override.
    state.observe_native_mode("plan");
    assert!(state.is_full_access());
    assert_eq!(state.native_mode(), Some("plan"));

    // A confirmed native downgrade yields the host override in the same step.
    state.confirm_native_mode("plan");
    assert_eq!(state.effective_tier(), PermissionTier::Ask);
    assert!(!state.is_full_access());
    assert_eq!(state.dto().host_override, None);
    assert_eq!(state.native_mode(), Some("plan"));
}

#[test]
fn clearing_host_full_access_never_fakes_ask_while_native_is_full_access() {
    let mut state = SessionPermission::default();
    state.observe_native_mode("bypassPermissions");
    state.apply_host_tier(PermissionTier::FullAccess);
    state.clear_host_full_access();
    // Host switch is off, but the native executor is still verified full
    // access: the effective tier stays truthful.
    assert_eq!(state.effective_tier(), PermissionTier::FullAccess);
    assert!(state.is_full_access());
    assert_eq!(state.dto().host_override, None);

    // Once the native mode is confirmed downgraded, the session is Ask.
    state.confirm_native_mode("default");
    assert_eq!(state.effective_tier(), PermissionTier::Ask);
    assert!(!state.is_full_access());
}

#[test]
fn failed_downgrade_blocks_auto_approval_and_prompts_until_reconfirmed() {
    let mut state = SessionPermission::default();
    state.observe_native_mode("bypassPermissions");
    assert!(state.is_full_access());

    state.mark_downgrade_failed("agent rejected set_mode(default)".to_string());
    assert!(state.is_blocked());
    assert!(!state.is_full_access());
    assert!(!state.host_allows_edits());
    let dto = state.dto();
    assert!(!dto.confirmed);
    assert_eq!(
        dto.blocked_reason.as_deref(),
        Some("agent rejected set_mode(default)")
    );
    assert_eq!(dto.effective_tier, PermissionTier::FullAccess);

    // A later confirmed host tier clears the block and takes effect.
    state.apply_host_tier(PermissionTier::Ask);
    assert!(!state.is_blocked());
    assert_eq!(state.effective_tier(), PermissionTier::Ask);
    assert!(!state.is_full_access());
}

#[test]
fn dto_serializes_camel_case_tiers_and_scope() {
    let mut state = SessionPermission::default();
    state.observe_native_mode("build");
    state.apply_host_tier(PermissionTier::FullAccess);
    let value = serde_json::to_value(state.dto()).unwrap();
    assert_eq!(
        value,
        serde_json::json!({
            "desiredTier": "full-access",
            "nativeMode": "build",
            "effectiveTier": "full-access",
            "hostOverride": "full-access",
            "confirmed": true,
            "scope": "session"
        })
    );
}

#[test]
fn unified_native_mode_selection_matches_renderer_tiers_for_every_engine() {
    // OpenCode: native ask only; accept-edits and full-access are host-managed.
    let opencode = modes(&["plan", "build"]);
    assert_eq!(
        native_mode_for_tier(&opencode, PermissionTier::Ask),
        Some("build")
    );
    assert_eq!(
        native_mode_for_tier(&opencode, PermissionTier::AcceptEdits),
        None
    );
    assert_eq!(
        native_mode_for_tier(&opencode, PermissionTier::FullAccess),
        None
    );
    // Claude: all three tiers exist natively, full access prefers bypass.
    let claude = modes(&["plan", "default", "bypassPermissions", "acceptEdits"]);
    assert_eq!(
        native_mode_for_tier(&claude, PermissionTier::Ask),
        Some("default")
    );
    assert_eq!(
        native_mode_for_tier(&claude, PermissionTier::AcceptEdits),
        Some("acceptEdits")
    );
    assert_eq!(
        native_mode_for_tier(&claude, PermissionTier::FullAccess),
        Some("bypassPermissions")
    );
    // Antigravity: no native full access -> host-managed tier.
    let antigravity = modes(&["plan", "default", "acceptEdits"]);
    assert_eq!(
        native_mode_for_tier(&antigravity, PermissionTier::FullAccess),
        None
    );
    // Unknown/unverified aliases never become full access.
    let aliases = modes(&["turbo", "auto", "build", "plan"]);
    assert_eq!(
        native_mode_for_tier(&aliases, PermissionTier::FullAccess),
        None
    );
    assert_eq!(native_mode_for_tier(&aliases, PermissionTier::Ask), None);
}

#[test]
fn conservative_native_fallback_is_deterministic_and_rejects_full_modes() {
    let forward = modes(&["turbo", "bypassPermissions", "standard", "default", "plan"]);
    let reversed: Vec<String> = forward.iter().rev().cloned().collect();
    assert_eq!(
        conservative_native_mode(&forward, PermissionTier::Ask),
        Some("default")
    );
    assert_eq!(
        conservative_native_mode(&reversed, PermissionTier::Ask),
        Some("default")
    );
    assert_eq!(
        conservative_native_mode(&modes(&["bypassPermissions"]), PermissionTier::Ask),
        None
    );
    assert_eq!(
        conservative_native_mode(
            &modes(&["edit", "acceptEdits"]),
            PermissionTier::AcceptEdits
        ),
        Some("acceptEdits")
    );
    assert_eq!(
        conservative_native_mode(&modes(&["build"]), PermissionTier::FullAccess),
        None
    );
}
