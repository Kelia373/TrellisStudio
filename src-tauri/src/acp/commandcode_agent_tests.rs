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
        codex_cli: None,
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

#[cfg(windows)]
#[test]
fn windows_system_cmd_exe_is_never_treated_as_the_command_code_cli() {
    let dir = tempfile::tempdir().unwrap();
    let system = dir.path().join("system32");
    std::fs::create_dir_all(&system).unwrap();
    std::fs::write(system.join("cmd.exe"), b"MZ").unwrap();
    let path = system.to_string_lossy().into_owned();
    assert_eq!(resolve_installed_command_from_path(&path), None);
}

#[cfg(windows)]
#[test]
fn later_npm_cmd_shim_is_found_even_when_system_cmd_exe_comes_first_on_path() {
    let dir = tempfile::tempdir().unwrap();
    let system = dir.path().join("system32");
    let npm = dir.path().join("npm");
    std::fs::create_dir_all(&system).unwrap();
    std::fs::create_dir_all(&npm).unwrap();
    std::fs::write(system.join("cmd.exe"), b"MZ").unwrap();
    let shim = npm.join("cmd.cmd");
    std::fs::write(
        &shim,
        b"@ECHO off\r\n\"%dp0%\\node.exe\" \"%dp0%\\node_modules\\command-code\\dist\\index.mjs\" %*\r\n",
    )
    .unwrap();
    let path = std::env::join_paths([&system, &npm])
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert_eq!(resolve_installed_command_from_path(&path), Some(shim));
}

#[cfg(windows)]
#[test]
fn commandcode_acp_spawn_rewrites_npm_cmd_shim_to_node_and_keeps_acp_arg() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("node.exe"), b"MZ").unwrap();
    let bin = dir
        .path()
        .join("node_modules")
        .join("command-code")
        .join("dist");
    std::fs::create_dir_all(&bin).unwrap();
    let script = bin.join("index.mjs");
    std::fs::write(&script, b"").unwrap();
    let shim = dir.path().join("cmdc.cmd");
    let shim_content = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\command-code\\dist\\index.mjs\" %*\r\n";
    std::fs::write(&shim, shim_content).unwrap();

    let config = crate::acp::config::AgentConfig {
        trusted_base_config_id: None,
        config_id: Some(AGENT_ID.to_string()),
        name: AGENT_NAME.to_string(),
        command: shim.to_string_lossy().into_owned(),
        args: vec!["acp".to_string()],
        env: std::collections::HashMap::new(),
        allow_terminal: false,
    };
    match config.to_mcp_server(None) {
        agent_client_protocol::schema::v1::McpServer::Stdio(stdio) => {
            assert!(
                stdio
                    .command
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .ends_with("node.exe"),
                "expected resolved node.exe, got: {}",
                stdio.command.display()
            );
            assert_eq!(stdio.args.len(), 2);
            assert!(
                stdio.args[0]
                    .to_ascii_lowercase()
                    .ends_with("node_modules\\command-code\\dist\\index.mjs"),
                "expected script path first, got: {:?}",
                stdio.args
            );
            assert_eq!(stdio.args[1], "acp");
        }
        _ => panic!("expected stdio server"),
    }
}

#[cfg(not(windows))]
#[test]
fn unix_command_code_shim_resolves_from_path() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let shim = dir.path().join("cmdc");
    std::fs::write(&shim, b"#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = dir.path().to_string_lossy().into_owned();
    assert_eq!(resolve_installed_command_from_path(&path), Some(shim));
}
