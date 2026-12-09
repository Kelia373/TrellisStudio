use super::*;

fn runtimes(npx: bool) -> CatalogRuntimeAvailability {
    CatalogRuntimeAvailability {
        npx,
        uvx: false,
        node: true,
        bun: false,
        python3: false,
        npm: true,
        node_major: Some(22),
        claude_cli: false,
        unavailable_reason: None,
    }
}

#[test]
fn the_row_is_a_native_command_code_entry() {
    let entry = catalog_entry(&runtimes(true));
    assert_eq!(entry.id, AGENT_ID);
    assert_eq!(entry.name, "Command Code");
    assert_eq!(entry.source, CatalogSource::Native);
    assert_eq!(
        entry.distribution["npx"]["package"].as_str(),
        Some(NPM_PACKAGE)
    );
    assert_eq!(
        entry.distribution["npx"]["args"],
        serde_json::json!(["acp"]),
        "the fallback launches ACP mode"
    );
}

#[test]
fn without_the_cli_or_npx_the_row_asks_for_a_manual_install() {
    // A host with neither the shim nor npx still lists the row, with the copy
    // that tells the user what to install.
    let entry = catalog_entry(&runtimes(false));
    if installed_command().is_none() {
        assert_eq!(entry.status, SupportedAcpAgentStatus::ManualInstall);
        assert!(entry.installed.is_none());
    }
}
