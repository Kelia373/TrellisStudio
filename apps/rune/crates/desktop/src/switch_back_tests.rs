use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::{CHOICE_FILE, classic_exe, install, launch_pending, prepare, write_react};

fn dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("n3-switch-back-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn choice(dir: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(dir.join(CHOICE_FILE)).unwrap()).unwrap()
}

#[test]
fn switch_back_writes_react_and_launches_the_classic_exe() {
    let data = dir("flow");
    std::fs::write(
        data.join(CHOICE_FILE),
        r#"{"client":"rune","runeVersion":"0.6.117","failedStarts":1}"#,
    )
    .unwrap();
    let classic = data.join("Troupe");
    assert!(install(&data, Some(classic.clone())));

    prepare().unwrap();
    assert_eq!(
        choice(&data),
        json!({"client": "react", "runeVersion": "0.6.117", "failedStarts": 0})
    );

    let mut launched = Vec::new();
    launch_pending(|exe| {
        launched.push(exe.to_path_buf());
        Ok(())
    });
    assert_eq!(launched, vec![classic]);
    // Once: a second quit hook starts nothing.
    launch_pending(|_| panic!("launched twice"));

    // A repeat writes the same file.
    prepare().unwrap();
    assert_eq!(choice(&data)["client"], "react");
}

#[test]
fn switch_back_starts_from_a_missing_or_broken_file() {
    let data = dir("fresh");
    write_react(&data).unwrap();
    assert_eq!(choice(&data), json!({"client": "react", "failedStarts": 0}));
    std::fs::write(data.join(CHOICE_FILE), "[1,2]").unwrap();
    write_react(&data).unwrap();
    assert_eq!(choice(&data), json!({"client": "react", "failedStarts": 0}));
}

#[test]
fn switch_back_needs_an_absolute_classic_exe() {
    assert_eq!(classic_exe(|_| None), None);
    assert_eq!(classic_exe(|_| Some("  ".into())), None);
    assert_eq!(classic_exe(|_| Some("Troupe".into())), None);
    let abs = std::env::temp_dir().join("Troupe");
    assert_eq!(classic_exe(|_| Some(abs.display().to_string())), Some(abs));
}

/// The real launch starts the exe with the wait flag and without the classic exe variable.
#[cfg(unix)]
#[test]
fn switch_back_launch_starts_the_exe_detached() {
    use std::os::unix::fs::PermissionsExt;
    let data = dir("launch");
    let marker = data.join("started");
    let script = data.join("classic.sh");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\necho \"$TROUPE_RUNE_HANDOFF_WAIT:${{TROUPE_CLASSIC_EXE:-unset}}\" > '{}'\n",
            marker.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    super::launch(&script).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !std::fs::read_to_string(&marker).is_ok_and(|t| t.ends_with('\n'))
        && std::time::Instant::now() < deadline
    {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(std::fs::read_to_string(&marker).unwrap().trim(), "1:unset");
}
