//! Private bot MCP config: a missing file is empty, save creates it
//! atomically, validation refuses unusable entries, and private entries win a
//! name clash without touching the global list.

use std::fs;

use serde_json::json;

use super::{
    config_path, count, load, load_for_session, merge_registry_values, save, PrivateMcpConfig,
    PrivateMcpServer, PrivateMcpTransport,
};

fn temp_bot() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}

#[test]
fn a_missing_file_reads_empty_and_creates_nothing() {
    let dir = temp_bot();

    let loaded = load(dir.path()).unwrap();
    assert!(loaded.is_empty());
    assert!(!config_path(dir.path()).exists());
    assert!(!dir.path().join(".trellis").exists());
    assert_eq!(count(dir.path()), 0);
}

#[test]
fn saving_creates_the_trellis_folder_and_round_trips_the_orca_shape() {
    let dir = temp_bot();
    let mut env = std::collections::BTreeMap::new();
    env.insert("DOCS_TOKEN".to_string(), "${DOCS_TOKEN}".to_string());
    let mut headers = std::collections::BTreeMap::new();
    headers.insert("Authorization".to_string(), "Bearer ${REMOTE_TOKEN}".to_string());
    let config = PrivateMcpConfig {
        servers: vec![
            PrivateMcpServer {
                name: " docs ".into(),
                command: Some(" npx ".into()),
                args: vec!["-y".into(), "docs-mcp".into()],
                url: None,
                transport: None,
                env,
                headers: Default::default(),
            },
            PrivateMcpServer {
                name: "remote".into(),
                command: None,
                args: Vec::new(),
                url: Some("https://mcp.example.com/mcp".into()),
                transport: Some(PrivateMcpTransport::Http),
                env: Default::default(),
                headers,
            },
        ],
    };

    let saved = save(dir.path(), config).unwrap();

    assert_eq!(saved.servers.len(), 2);
    assert_eq!(saved.servers[0].name, "docs");
    assert_eq!(saved.servers[0].command.as_deref(), Some("npx"));
    assert_eq!(saved.servers[0].resolved_transport(), Some(PrivateMcpTransport::Stdio));
    assert_eq!(saved.servers[1].resolved_transport(), Some(PrivateMcpTransport::Http));
    let path = dir.path().join(".trellis/bot-tools.json");
    assert!(path.is_file());
    let raw: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert!(raw["servers"].is_array());
    assert_eq!(raw["servers"][0]["name"], json!("docs"));
    assert_eq!(raw["servers"][0]["env"]["DOCS_TOKEN"], json!("${DOCS_TOKEN}"));
    assert_eq!(raw["servers"][1]["transport"], json!("http"));

    let reloaded = load(dir.path()).unwrap();
    assert_eq!(reloaded, saved);
    assert_eq!(count(dir.path()), 2);
}

#[test]
fn an_unusable_private_server_is_refused_without_secret_values_in_the_message() {
    let dir = temp_bot();
    let mut env = std::collections::BTreeMap::new();
    env.insert("SECRET".into(), "super-secret-value".into());
    let config = PrivateMcpConfig {
        servers: vec![PrivateMcpServer {
            name: "broken".into(),
            command: None,
            args: Vec::new(),
            url: None,
            transport: None,
            env,
            headers: Default::default(),
        }],
    };

    let error = save(dir.path(), config).unwrap_err();
    assert_eq!(error.code(), "BOT_INVALID_INPUT");
    assert!(!error.detail().contains("super-secret-value"), "{}", error.detail());
    assert!(!dir.path().join(".trellis").exists());

    let duplicate = PrivateMcpConfig {
        servers: vec![
            PrivateMcpServer {
                name: "Docs".into(),
                command: Some("a".into()),
                args: Vec::new(),
                url: None,
                transport: None,
                env: Default::default(),
                headers: Default::default(),
            },
            PrivateMcpServer {
                name: "docs".into(),
                command: Some("b".into()),
                args: Vec::new(),
                url: None,
                transport: None,
                env: Default::default(),
                headers: Default::default(),
            },
        ],
    };
    assert_eq!(save(dir.path(), duplicate).unwrap_err().code(), "BOT_INVALID_INPUT");
}

#[test]
fn malformed_file_reads_empty_for_a_session_and_counts_zero() {
    let dir = temp_bot();
    fs::create_dir_all(dir.path().join(".trellis")).unwrap();
    fs::write(dir.path().join(".trellis/bot-tools.json"), "{ not json").unwrap();

    assert!(load(dir.path()).is_err());
    assert!(load_for_session(dir.path()).is_empty());
    assert_eq!(count(dir.path()), 0);
}

#[test]
fn private_servers_merge_over_globals_by_name_and_leave_the_global_list_alone() {
    let dir = temp_bot();
    let config = save(
        dir.path(),
        PrivateMcpConfig {
            servers: vec![
                PrivateMcpServer {
                    name: "Docs".into(),
                    command: Some("private-docs".into()),
                    args: vec!["--fast".into()],
                    url: None,
                    transport: None,
                    env: Default::default(),
                    headers: Default::default(),
                },
                PrivateMcpServer {
                    name: "Local".into(),
                    command: None,
                    args: Vec::new(),
                    url: Some("https://local.example/mcp".into()),
                    transport: None,
                    env: Default::default(),
                    headers: Default::default(),
                },
            ],
        },
    )
    .unwrap();
    let global = vec![
        json!({ "id": "s1", "name": "Docs", "command": "global-docs" }),
        json!({ "id": "s2", "name": "Search", "command": "global-search" }),
    ];
    let before = global.clone();

    let merged = merge_registry_values(global.clone(), &config);

    assert_eq!(global, before, "the caller's global list is untouched");
    let names: Vec<&str> = merged
        .iter()
        .filter_map(|entry| entry.get("name").and_then(|name| name.as_str()))
        .collect();
    assert_eq!(names, vec!["Search", "Docs", "Local"]);
    assert_eq!(merged[1]["command"], json!("private-docs"));
    assert_eq!(merged[1]["args"], json!(["--fast"]));
    assert_eq!(merged[2]["url"], json!("https://local.example/mcp"));
    assert_eq!(merged[0]["id"], json!("s2"), "global entries stay as they were");
}
