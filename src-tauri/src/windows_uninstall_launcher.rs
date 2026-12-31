//! Launcher installed as `uninstall.exe` by the NSIS POSTINSTALL hook.
//!
//! The NSIS uninstaller stub copies itself to `%TEMP%` before running its
//! script. On Windows, a copy placed in a Low-integrity temp directory (for
//! example a custom sandboxed `%TEMP%`) runs at Low integrity, where every
//! file, junction and registry delete against the user's Medium-integrity
//! install and profile is denied. NSIS builtins only log those failures to the
//! debug log, so the UI looks like it finished normally while nothing changed.
//!
//! This launcher keeps the real uninstaller next to itself as
//! `uninstall-helper.exe` and starts it with `TEMP`/`TMP` pointed at the
//! user's `%LOCALAPPDATA%\Temp` (a normal-integrity directory). The helper then
//! copies itself there and runs at the caller's integrity level, so the
//! generated NSIS uninstall logic, shortcuts, registry keys and junction
//! unlink code all work again.
//!
//! Arguments are forwarded verbatim, including `_?=<dir>` used by Tauri's
//! update flow, which requires waiting for the helper (`ExecWait`). Normal
//! uninstalls exit immediately like the stock NSIS uninstaller stub.

#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod windows {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    #[repr(C)]
    struct WideString {
        data: Vec<u16>,
    }

    impl WideString {
        fn new(value: &str) -> Self {
            Self {
                data: value.encode_utf16().chain(Some(0)).collect(),
            }
        }

        fn as_ptr(&self) -> *const u16 {
            self.data.as_ptr()
        }
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCommandLineW() -> *const u16;
    }

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut core::ffi::c_void,
            text: *const u16,
            caption: *const u16,
            flags: u32,
        ) -> i32;
    }

    fn show_error(message: &str) {
        let text = WideString::new(message);
        let caption = WideString::new("Trellis");
        // MB_OK | MB_ICONERROR
        unsafe {
            MessageBoxW(
                core::ptr::null_mut(),
                text.as_ptr(),
                caption.as_ptr(),
                0x0000_0010,
            );
        }
    }

    /// Everything after argv[0] from the raw Windows command line, so quoting
    /// for `_?=<install dir>` is preserved exactly as the caller passed it.
    fn raw_arguments_tail() -> OsString {
        unsafe {
            let ptr = GetCommandLineW();
            if ptr.is_null() {
                return OsString::new();
            }
            let mut len = 0usize;
            while *ptr.add(len) != 0 {
                len += 1;
            }
            let cmd = core::slice::from_raw_parts(ptr, len);
            let mut i = 0usize;
            while i < cmd.len() && (cmd[i] == b' ' as u16 || cmd[i] == b'\t' as u16) {
                i += 1;
            }
            if i < cmd.len() && cmd[i] == b'"' as u16 {
                i += 1;
                while i < cmd.len() && cmd[i] != b'"' as u16 {
                    i += 1;
                }
                if i < cmd.len() {
                    i += 1;
                }
            } else {
                while i < cmd.len() && cmd[i] != b' ' as u16 && cmd[i] != b'\t' as u16 {
                    i += 1;
                }
            }
            while i < cmd.len() && (cmd[i] == b' ' as u16 || cmd[i] == b'\t' as u16) {
                i += 1;
            }
            OsString::from_wide(&cmd[i..])
        }
    }

    fn normal_integrity_temp(install_dir: &Path) -> PathBuf {
        let local = std::env::var_os("LOCALAPPDATA")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .filter(|value| !value.is_empty())
                    .map(|value| PathBuf::from(value).join("AppData").join("Local"))
            })
            .unwrap_or_else(|| install_dir.to_path_buf());
        let temp = local.join("Temp");
        if std::fs::create_dir_all(&temp).is_ok() {
            temp
        } else {
            local
        }
    }

    pub fn run() -> ! {
        let exe = match std::env::current_exe() {
            Ok(path) => path,
            Err(error) => {
                show_error(&format!(
                    "Could not locate the Trellis uninstaller: {error}"
                ));
                std::process::exit(1);
            }
        };
        let install_dir = exe
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let helper = install_dir.join("uninstall-helper.exe");
        if !helper.is_file() {
            show_error(&format!(
                "The Trellis uninstaller is missing ({}). Reinstall Trellis to repair it.",
                helper.display()
            ));
            std::process::exit(1);
        }

        let temp = normal_integrity_temp(&install_dir);
        let tail = raw_arguments_tail();
        let wait_for_helper = tail.to_string_lossy().contains("_?=");

        let mut command = Command::new(&helper);
        command.env("TEMP", &temp).env("TMP", &temp);
        if !tail.is_empty() {
            command.raw_arg(tail);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                show_error(&format!("Could not start the Trellis uninstaller: {error}"));
                std::process::exit(1);
            }
        };

        if wait_for_helper {
            match child.wait() {
                Ok(status) => std::process::exit(status.code().unwrap_or(1)),
                Err(error) => {
                    show_error(&format!(
                        "Could not wait for the Trellis uninstaller: {error}"
                    ));
                    std::process::exit(1);
                }
            }
        }
        std::process::exit(0);
    }
}

fn main() {
    #[cfg(windows)]
    windows::run();
}
