//! Build identity compiled into the binary.
//!
//! `bun run dev` builds a debug binary using `tauri.conf.dev.json`
//! (`com.trellis-studio.app.dev`, product `Trellis Dev`); an installed release
//! uses `com.trellis-studio.app`. Tauri derives data/config/log/cache paths and
//! the single-instance mutex from the identifier. Keep the few paths that live
//! outside `app_data_dir` (home-dir `.troupe` state, OAuth token files, the
//! default Trellis MCP port, diagnostics log lookup) on the same split so a
//! dev build and an installed build can run side by side without sharing data
//! or racing for ports. There is no migration between the two.

#[cfg(debug_assertions)]
pub const APP_IDENTIFIER: &str = "com.trellis-studio.app.dev";
#[cfg(not(debug_assertions))]
pub const APP_IDENTIFIER: &str = "com.trellis-studio.app";

/// Directory under the user's home for quick-chat folders and the MCP helper.
#[cfg(debug_assertions)]
pub const HOME_STATE_DIR: &str = ".troupe-dev";
#[cfg(not(debug_assertions))]
pub const HOME_STATE_DIR: &str = ".troupe";

/// Default port for the desktop's local Trellis MCP listener.
#[cfg(debug_assertions)]
pub const MCP_DEFAULT_PORT: u16 = 47921;
#[cfg(not(debug_assertions))]
pub const MCP_DEFAULT_PORT: u16 = 47821;

/// `true` when this process is a debug (`bun run dev` / `tauri dev`) build.
#[must_use]
pub const fn is_dev_build() -> bool {
    cfg!(debug_assertions)
}
