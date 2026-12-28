use super::build_windows_command_line;

fn cmdline(program: &str, args: &[&str]) -> String {
    let owned: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    build_windows_command_line(program, &owned)
}

/// #281: a spawned ConPTY child must be owned by a kill-on-close Job Object,
/// and dropping the returned handles must terminate the whole process tree
/// (the same mechanism that reaps children when the app process exits).
#[cfg(target_os = "windows")]
#[test]
fn spawn_conpty_assigns_job_and_kills_tree_on_close() {
    use super::spawn_conpty;
    use std::collections::HashMap;

    let mut env = HashMap::new();
    env.insert(
        "Path".to_string(),
        std::env::var("PATH").unwrap_or_default(),
    );

    let (reader, writer, pid, process_handle, job_handle, conpty_handles) =
        spawn_conpty("cmd.exe", None, 80, 24, &env).expect("spawn_conpty failed");

    assert_ne!(pid, 0, "expected a valid child pid");
    assert!(
        !job_handle.is_null(),
        "child must be assigned to a Job Object"
    );
    assert!(
        is_process_alive(pid),
        "child should be running immediately after spawn"
    );

    // Drop all owned handles. Closing the last job handle triggers
    // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, terminating the child tree.
    drop(reader);
    drop(writer);
    unsafe {
        winapi::um::handleapi::CloseHandle(process_handle);
    }
    drop(conpty_handles);
    unsafe {
        winapi::um::handleapi::CloseHandle(job_handle);
    }

    // Give the OS a brief moment to reap the tree.
    let mut alive = true;
    for _ in 0..50 {
        if !is_process_alive(pid) {
            alive = false;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(!alive, "child pid {} leaked after job handle close", pid);
}

#[cfg(target_os = "windows")]
mod conpty_interactive_tests {
    use super::super::{spawn_conpty, ConPtyHandles};
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::sync::mpsc::{self, Receiver, TryRecvError};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    const OUTPUT_TIMEOUT: Duration = Duration::from_secs(15);
    const EXIT_TIMEOUT: Duration = Duration::from_secs(10);

    /// Strip VT escape sequences so assertions can inspect the visible terminal
    /// text (prompts, echoed input, command output) independent of styling.
    fn plain_text(bytes: &[u8]) -> String {
        let raw = String::from_utf8_lossy(bytes);
        let mut out = String::new();
        let mut chars = raw.chars().peekable();
        while let Some(c) = chars.next() {
            if c != '\x1b' {
                out.push(c);
                continue;
            }
            match chars.next() {
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }

    struct ConPtySession {
        writer: Option<Box<dyn Write + Send>>,
        chunks: Receiver<Vec<u8>>,
        transcript: Vec<u8>,
        process_handle: *mut winapi::ctypes::c_void,
        job_handle: *mut winapi::ctypes::c_void,
        conpty_handles: Option<ConPtyHandles>,
        reader_thread: Option<JoinHandle<()>>,
        reader_closed: bool,
    }

    impl ConPtySession {
        fn spawn(command: &str, env: &HashMap<String, String>) -> Self {
            let cwd = std::env::current_dir()
                .expect("current dir")
                .to_string_lossy()
                .to_string();
            let (mut reader, writer, _pid, process_handle, job_handle, conpty_handles) =
                spawn_conpty(command, Some(&cwd), 120, 30, env).expect("spawn_conpty failed");
            let (tx, chunks) = mpsc::channel();
            let reader_thread = std::thread::spawn(move || {
                let mut buf = [0u8; 4096];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if tx.send(buf[..n].to_vec()).is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            Self {
                writer: Some(writer),
                chunks,
                transcript: Vec::new(),
                process_handle,
                job_handle,
                conpty_handles: Some(conpty_handles),
                reader_thread: Some(reader_thread),
                reader_closed: false,
            }
        }

        fn drain(&mut self) {
            loop {
                match self.chunks.try_recv() {
                    Ok(chunk) => self.transcript.extend_from_slice(&chunk),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        self.reader_closed = true;
                        break;
                    }
                }
            }
        }

        fn plain(&self) -> String {
            plain_text(&self.transcript)
        }

        fn wait_for<F>(&mut self, timeout: Duration, mut predicate: F) -> bool
        where
            F: FnMut(&str) -> bool,
        {
            let start = Instant::now();
            loop {
                self.drain();
                if predicate(&self.plain()) {
                    return true;
                }
                if self.reader_closed || start.elapsed() >= timeout {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        fn send(&mut self, data: &str) {
            let writer = self.writer.as_mut().expect("writer already taken");
            writer
                .write_all(data.as_bytes())
                .expect("write to ConPTY input");
            writer.flush().expect("flush ConPTY input");
        }

        fn wait_process_exit(&mut self, timeout: Duration) -> bool {
            let start = Instant::now();
            loop {
                let signaled = unsafe {
                    winapi::um::synchapi::WaitForSingleObject(self.process_handle, 0)
                        == winapi::um::winbase::WAIT_OBJECT_0
                };
                if signaled {
                    return true;
                }
                if start.elapsed() >= timeout {
                    return false;
                }
                self.drain();
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    impl Drop for ConPtySession {
        fn drop(&mut self) {
            drop(self.writer.take());
            unsafe {
                if !self.job_handle.is_null() {
                    winapi::um::jobapi2::TerminateJobObject(self.job_handle, 1);
                    winapi::um::handleapi::CloseHandle(self.job_handle);
                    self.job_handle = std::ptr::null_mut();
                }
                if !self.process_handle.is_null() {
                    winapi::um::handleapi::CloseHandle(self.process_handle);
                    self.process_handle = std::ptr::null_mut();
                }
            }
            // Closing the pseudoconsole closes ConPTY's pipe ends, so the
            // blocked reader thread observes EOF.
            drop(self.conpty_handles.take());
            let start = Instant::now();
            while !self.reader_closed && start.elapsed() < Duration::from_secs(2) {
                self.drain();
                std::thread::sleep(Duration::from_millis(10));
            }
            if self.reader_closed {
                if let Some(thread) = self.reader_thread.take() {
                    let _ = thread.join();
                }
            }
        }
    }

    fn env_map() -> HashMap<String, String> {
        std::env::vars().collect()
    }

    /// #179: real ConPTY + Windows default shell (COMSPEC = cmd.exe by
    /// `PtyManager::get_default_shell`). The shell must write its prompt into
    /// the ConPTY output pipe, actually execute a typed command, and exit.
    #[test]
    fn spawn_conpty_default_shell_shows_prompt_executes_command_and_exits() {
        let command = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string());
        let mut session = ConPtySession::spawn(&command, &env_map());

        assert!(
            session.wait_for(OUTPUT_TIMEOUT, |text| {
                !text.trim().is_empty() && text.contains('>')
            }),
            "default shell {} produced no prompt; transcript={:?}",
            command,
            session.plain()
        );

        // `^` splits the marker in the echoed input (`echo TRELLIS_PTY_^OK`)
        // while cmd's echo resolves it to the contiguous string, so seeing
        // `TRELLIS_PTY_OK` proves real command execution, not just input echo.
        session.send("echo TRELLIS_PTY_^OK\r");
        let executed = session.wait_for(OUTPUT_TIMEOUT, |text| {
            text.contains("TRELLIS_PTY_OK")
        });
        assert!(
            executed,
            "command output TRELLIS_PTY_OK was not produced (echo alone is not execution); transcript={:?}",
            session.plain()
        );

        session.send("exit\r");
        assert!(
            session.wait_process_exit(EXIT_TIMEOUT),
            "default shell did not exit after `exit`; transcript={:?}",
            session.plain()
        );
    }

    /// #179: Windows PowerShell `-NoLogo` — the command line the renderer
    /// produces when "System default" restores a terminal via
    /// `normalizeShellForStartup`.
    #[test]
    fn spawn_conpty_powershell_shows_prompt_executes_command_and_exits() {
        let ps = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
        assert!(
            std::path::Path::new(ps).exists(),
            "Windows PowerShell not found at {}",
            ps
        );
        let command = format!("{} -NoLogo", ps);
        let mut session = ConPtySession::spawn(&command, &env_map());

        assert!(
            session.wait_for(OUTPUT_TIMEOUT, |text| {
                !text.trim().is_empty() && text.contains('>')
            }),
            "PowerShell produced no prompt; transcript={:?}",
            session.plain()
        );

        // The echoed command contains only the two split string literals, so
        // the contiguous marker can only come from real command execution.
        session.send("Write-Output ('TRELLIS_' + 'PTY_OK')\r");
        let executed = session.wait_for(OUTPUT_TIMEOUT, |text| {
            text.lines()
                .any(|line| line.trim() == "TRELLIS_PTY_OK")
        });
        assert!(
            executed,
            "PowerShell command output TRELLIS_PTY_OK was not produced; transcript={:?}",
            session.plain()
        );

        session.send("exit\r");
        assert!(
            session.wait_process_exit(EXIT_TIMEOUT),
            "PowerShell did not exit after `exit`; transcript={:?}",
            session.plain()
        );
    }
}

#[cfg(target_os = "windows")]
fn is_process_alive(pid: u32) -> bool {
    unsafe {
        let handle = winapi::um::processthreadsapi::OpenProcess(
            winapi::um::winnt::PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        );
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = winapi::um::processthreadsapi::GetExitCodeProcess(handle, &mut code);
        winapi::um::handleapi::CloseHandle(handle);
        ok != 0 && code == winapi::um::minwinbase::STILL_ACTIVE
    }
}

#[cfg(target_os = "windows")]
#[test]
fn spawn_conpty_rejects_invalid_size_before_creating_pipes() {
    use super::spawn_conpty;
    use std::collections::HashMap;

    let env = HashMap::new();
    for (cols, rows, needle) in [(0, 24, "columns"), (80, 0, "rows"), (80, 32_768, "rows")] {
        let error = spawn_conpty("cmd.exe", None, cols, rows, &env)
            .err()
            .expect("invalid size must fail");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        assert!(error.to_string().contains(needle), "{error}");
    }
}

#[test]
fn no_args_returns_program_only() {
    assert_eq!(cmdline("claude", &[]), "claude");
}

#[test]
fn simple_arg_not_quoted() {
    assert_eq!(cmdline("claude", &["hello"]), "claude hello");
}

#[test]
fn arg_with_space_is_quoted() {
    assert_eq!(
        cmdline("claude", &["explain this project"]),
        "claude \"explain this project\""
    );
}

#[test]
fn empty_arg_is_quoted() {
    assert_eq!(cmdline("claude", &[""]), "claude \"\"");
}

#[test]
fn embedded_double_quote_is_escaped() {
    // Prompt: say "hi"  ->  "say \"hi\""
    assert_eq!(
        cmdline("claude", &["say \"hi\""]),
        "claude \"say \\\"hi\\\"\""
    );
}

#[test]
fn trailing_backslash_in_quoted_arg_is_doubled() {
    // Prompt: C:\path with space\  ->  the trailing backslash before the
    // closing quote must be doubled so it is not read as escaping the quote.
    assert_eq!(
        cmdline("claude", &["C:\\path with space\\"]),
        "claude \"C:\\path with space\\\\\""
    );
}

#[test]
fn backslashes_before_quote_are_doubled_plus_escaped_quote() {
    // Input: a\\"b  (two backslashes then a quote)
    // Expected inside quotes: a\\\\\"b -> four backslashes + escaped quote
    assert_eq!(cmdline("p", &["a\\\\\"b"]), "p \"a\\\\\\\\\\\"b\"");
}

#[test]
fn interior_backslashes_stay_literal_when_quoted() {
    // Backslashes not adjacent to a quote are literal even inside quotes.
    assert_eq!(cmdline("p", &["a\\b c"]), "p \"a\\b c\"");
}

#[test]
fn shell_metacharacters_are_not_interpreted_just_passed_through() {
    // No cmd.exe wrapper, so these stay literal. They contain no spaces/quotes,
    // so they are not even quoted — CreateProcessW never interprets them.
    assert_eq!(cmdline("claude", &["a&&b|c^d%e"]), "claude a&&b|c^d%e");
}

#[test]
fn dangerous_prompt_with_space_and_metachars_is_single_quoted_arg() {
    // The classic injection attempt becomes ONE quoted argument.
    let out = cmdline("claude", &["; rm -rf ~ #"]);
    assert_eq!(out, "claude \"; rm -rf ~ #\"");
}

#[test]
fn newline_in_arg_forces_quoting() {
    assert_eq!(cmdline("p", &["line1\nline2"]), "p \"line1\nline2\"");
}

#[test]
fn tab_in_arg_forces_quoting() {
    assert_eq!(cmdline("p", &["a\tb"]), "p \"a\tb\"");
}

#[test]
fn program_with_space_is_quoted() {
    assert_eq!(
        cmdline("C:\\Program Files\\agent.exe", &["go"]),
        "\"C:\\Program Files\\agent.exe\" go"
    );
}

#[test]
fn multiple_args_joined_with_single_spaces() {
    assert_eq!(
        cmdline("gemini", &["-i", "query text"]),
        "gemini -i \"query text\""
    );
}

#[test]
fn non_ascii_arg_passes_through() {
    assert_eq!(
        cmdline("p", &["caf\u{e9} \u{2014} test"]),
        "p \"caf\u{e9} \u{2014} test\""
    );
}
