//! "Switch back to the classic app": the way back from a handoff (`src-tauri/src/rune_handoff`).
//! The classic app starts this one with its own exe in `TROUPE_CLASSIC_EXE`. The switch writes
//! `client: "react"` into `<data dir>/ui-choice.json`, keeping the file's other fields, quits,
//! and once the server has stopped (it holds the data-dir lock the classic app takes) starts
//! the classic exe. It is in the macOS app menu and in Settings, About.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

use rune::Tx;
use serde_json::{Map, Value};
use troupe_app::State;

pub const CHOICE_FILE: &str = "ui-choice.json";
pub const CLASSIC_EXE_ENV: &str = "TROUPE_CLASSIC_EXE";
/// Tells the classic app to wait until this app's server lets go of the data dir.
pub const WAIT_UNLOCK_ENV: &str = "TROUPE_RUNE_HANDOFF_WAIT";
pub const LABEL: &str = "Switch back to the classic app";

/// The classic app's exe, when it opened this one.
pub fn classic_exe(env: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    let path = PathBuf::from(env(CLASSIC_EXE_ENV).filter(|v| !v.trim().is_empty())?);
    path.is_absolute().then_some(path)
}

/// Sets `client: "react"` and clears the failed starts, keeping the file's other fields. The
/// file is written whole through a rename, so a repeat is harmless.
pub fn write_react(data_dir: &Path) -> std::io::Result<()> {
    let path = data_dir.join(CHOICE_FILE);
    let mut choice = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|v| match v {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_else(Map::new);
    choice.insert("client".into(), Value::from("react"));
    choice.insert("failedStarts".into(), Value::from(0));
    std::fs::create_dir_all(data_dir)?;
    let tmp = data_dir.join(format!("{CHOICE_FILE}.{}.tmp", std::process::id()));
    std::fs::write(
        &tmp,
        serde_json::to_vec_pretty(&Value::Object(choice)).map_err(std::io::Error::other)?,
    )?;
    std::fs::rename(&tmp, &path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// Where the switch writes and what it starts, set once at startup.
struct Target {
    data_dir: PathBuf,
    classic_exe: PathBuf,
}

static TARGET: Mutex<Option<Target>> = Mutex::new(None);
/// The classic exe to start once the app has quit and its server stopped.
static PENDING: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Offers the switch when the classic app opened this one. True when it is offered.
pub fn install(data_dir: &Path, classic_exe: Option<PathBuf>) -> bool {
    let Some(classic_exe) = classic_exe else {
        return false;
    };
    *TARGET.lock().unwrap_or_else(|e| e.into_inner()) = Some(Target {
        data_dir: data_dir.to_path_buf(),
        classic_exe,
    });
    troupe_app::set_switch_back(switch_back);
    true
}

/// Whether `install` offered the switch.
pub fn offered() -> bool {
    TARGET.lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

/// Writes the choice and queues the classic exe; the caller quits.
pub fn prepare() -> Result<(), String> {
    let target = TARGET.lock().unwrap_or_else(|e| e.into_inner());
    let Some(target) = target.as_ref() else {
        return Err("the classic app did not open Rune".into());
    };
    write_react(&target.data_dir).map_err(|e| format!("cannot save the choice: {e}"))?;
    *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = Some(target.classic_exe.clone());
    log::info!("[switch-back] the classic app opens after quit");
    Ok(())
}

/// The menu item's and the About button's action.
pub fn switch_back(s: &mut State, tx: &mut Tx) {
    match prepare() {
        Ok(()) => tx.quit(),
        Err(e) => s.toast_error("Could not switch back", &e),
    }
}

/// Starts the queued classic exe, once; called after the server stopped.
pub fn launch_pending(launch: impl FnOnce(&Path) -> std::io::Result<()>) {
    let Some(exe) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take() else {
        return;
    };
    match launch(&exe) {
        Ok(()) => log::info!("[switch-back] started the classic app"),
        Err(e) => log::error!("[switch-back] cannot start the classic app: {e}"),
    }
}

/// Starts `exe` detached, telling it to wait for the data dir.
pub fn launch(exe: &Path) -> std::io::Result<()> {
    Command::new(exe)
        .env(WAIT_UNLOCK_ENV, "1")
        .env_remove(CLASSIC_EXE_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
}

#[cfg(test)]
#[path = "switch_back_tests.rs"]
mod tests;
