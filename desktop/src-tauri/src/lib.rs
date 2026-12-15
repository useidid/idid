use std::env;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use tauri::{AppHandle, Manager, RunEvent, Url};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const READY_PREFIX: &str = "IDID_READY_URL=";
const EXIT_FOR_UPDATE_MARKER: &str = "IDID_DESKTOP_EXIT_FOR_UPDATE";
const STARTUP_TIMEOUT_SECS: u64 = 25;

fn is_exit_for_update_line(line: &str) -> bool {
    line.trim() == EXIT_FOR_UPDATE_MARKER
}
#[cfg(any(target_os = "macos", test))]
const ENV_START_MARKER: &[u8] = b"__IDID_ENV_START__";
#[cfg(any(target_os = "macos", test))]
const ENV_END_MARKER: &[u8] = b"__IDID_ENV_END__";

struct SidecarState {
    child: Arc<Mutex<Option<Child>>>,
}

impl SidecarState {
    fn new() -> Self {
        Self {
            child: Arc::new(Mutex::new(None)),
        }
    }

    fn shutdown(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                terminate_child(&mut child);
            }
        }
    }
}

impl Drop for SidecarState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn terminate_child(child: &mut Child) {
    let pid = child.id();

    #[cfg(unix)]
    {
        // Ask Node to run its SIGTERM handler (flush SQLite WAL + stop scheduler cleanly).
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        let deadline = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    }

    #[cfg(windows)]
    {
        // Kill the whole process tree so no orphaned Node/MCP process survives closing the app.
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Strips Windows verbatim path prefixes (`\\?\C:\...` -> `C:\...`, `\\?\UNC\server\share` -> `\\server\share`).
/// Tauri's `resource_dir()` on Windows returns `\\?\`-prefixed paths, which cause Node.js `fs.realpathSync`
/// to throw `EISDIR` on startup.
fn clean_windows_path(path: PathBuf) -> PathBuf {
    let Some(raw) = path.to_str() else {
        return path;
    };
    let Some(rest) = raw.strip_prefix(r"\\?\") else {
        return path;
    };
    if let Some(prefix) = rest.get(..4) {
        if prefix.eq_ignore_ascii_case(r"UNC\") {
            return PathBuf::from(format!(r"\\{}", &rest[4..]));
        }
    }
    let bytes = rest.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return PathBuf::from(rest);
    }
    path
}

fn resolve_node_binary() -> PathBuf {
    let sidecar_name = if cfg!(windows) {
        "idid-node.exe"
    } else {
        "idid-node"
    };

    // Tauri 2 places `bundle.externalBin` binaries directly alongside the main executable
    // (Contents/MacOS/idid-node on macOS; next to idid.exe on Windows) with +x preserved.
    if let Ok(exe) = env::current_exe() {
        let exe = clean_windows_path(exe);
        if let Some(exe_dir) = exe.parent() {
            let bundled = exe_dir.join(sidecar_name);
            if bundled.is_file() {
                return clean_windows_path(bundled);
            }
        }
    }

    // Local dev fallback: look for staged sidecar under `src-tauri/binaries/`.
    let binaries_dir = clean_windows_path(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries"));
    if let Ok(entries) = std::fs::read_dir(&binaries_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with("idid-node") {
                        return clean_windows_path(path);
                    }
                }
            }
        }
    }

    PathBuf::from("node")
}

fn resolve_runtime_paths(app: &AppHandle) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let node_bin = clean_windows_path(resolve_node_binary());
    let mut candidate_roots: Vec<PathBuf> = Vec::new();

    // Prefer `<exe_dir>/resources` first so Windows portable `.zip` unpacks cleanly anywhere
    // without relying on installer registry/resource metadata.
    if let Ok(exe) = env::current_exe() {
        let exe = clean_windows_path(exe);
        if let Some(exe_dir) = exe.parent() {
            candidate_roots.push(exe_dir.join("resources"));
        }
    }

    if let Ok(res_dir) = app.path().resource_dir() {
        let res_dir = clean_windows_path(res_dir);
        candidate_roots.push(res_dir.join("resources"));
        candidate_roots.push(res_dir);
    }

    // Local dev fallback: `<repo>/desktop/src-tauri/resources`
    let manifest_dir = clean_windows_path(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    candidate_roots.push(manifest_dir.join("resources"));

    for root in &candidate_roots {
        let cli_js = root.join("app").join("dist").join("cli.js");
        if cli_js.is_file() {
            return Ok((
                clean_windows_path(node_bin),
                clean_windows_path(cli_js),
                clean_windows_path(root.join("app")),
            ));
        }
    }

    // Repo checkout dev fallback (`desktop/src-tauri` -> `../../dist/cli.js`)
    if let Some(repo_root) = manifest_dir.parent().and_then(|p| p.parent()) {
        let repo_cli = repo_root.join("dist").join("cli.js");
        if repo_cli.is_file() {
            return Ok((
                clean_windows_path(node_bin),
                clean_windows_path(repo_cli),
                clean_windows_path(repo_root.to_path_buf()),
            ));
        }
    }

    Err(
        "Bundled idid runtime (app/dist/cli.js) was not found. Rebuild the desktop bundle with prepare-sidecar."
            .to_string(),
    )
}

#[cfg(any(target_os = "macos", test))]
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[cfg(any(target_os = "macos", test))]
fn should_forward_shell_env_key(key: &str) -> bool {
    if key.is_empty() || key == "PATH" {
        return false;
    }
    let upper = key.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "HTTP_PROXY" | "HTTPS_PROXY" | "ALL_PROXY" | "NO_PROXY" | "SSL_CERT_FILE" | "NODE_EXTRA_CA_CERTS"
    ) {
        return true;
    }
    const PREFIXES: &[&str] = &[
        "CLAUDE_",
        "ANTHROPIC_",
        "OPENAI_",
        "CODEX_",
        "DEEPSEEK_",
        "OPENCODE_",
        "PI_",
        "ANTIGRAVITY_",
        "GEMINI_",
        "GOOGLE_",
        "XDG_",
    ];
    if PREFIXES.iter().any(|p| upper.starts_with(p)) {
        return true;
    }
    const SUFFIXES: &[&str] = &["_API_KEY", "_BASE_URL", "_HOST"];
    SUFFIXES.iter().any(|s| upper.ends_with(s))
}

#[cfg(any(target_os = "macos", test))]
fn extract_marked_shell_env(raw: &[u8]) -> Option<(Option<String>, Vec<(String, String)>)> {
    let start = find_subslice(raw, ENV_START_MARKER)? + ENV_START_MARKER.len();
    let rest = &raw[start..];
    let end = find_subslice(rest, ENV_END_MARKER)?;
    let body = &rest[..end];

    let mut shell_path: Option<String> = None;
    let mut forwarded: Vec<(String, String)> = Vec::new();
    for entry in body.split(|&b| b == 0) {
        if entry.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(entry);
        let Some((key, val)) = text.split_once('=') else {
            continue;
        };
        if key == "PATH" {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                shell_path = Some(trimmed.to_string());
            }
        } else if should_forward_shell_env_key(key) && !val.is_empty() {
            forwarded.push((key.to_string(), val.to_string()));
        }
    }
    Some((shell_path, forwarded))
}

#[cfg(target_os = "macos")]
fn probe_macos_shell_env() -> (Option<String>, Vec<(String, String)>) {
    let shell = env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_string());
    // Use interactive login shell (`-i -l -c`) so macOS zsh sources `~/.zshrc` (nvm/fnm/proxy/API keys).
    let script = "printf '__IDID_ENV_START__'; env -0; printf '__IDID_ENV_END__'";
    let Ok(mut child) = Command::new(&shell)
        .args(["-i", "-l", "-c", script])
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return (None, Vec::new());
    };

    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return (None, Vec::new());
    };
    let reader_handle = thread::spawn(move || {
        use std::io::Read;
        let mut buf: Vec<u8> = Vec::new();
        let mut handle = stdout.take(256 * 1024);
        let _ = handle.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + Duration::from_millis(2000);
    let exited_ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break false;
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };

    let output = reader_handle.join().unwrap_or_default();
    if !exited_ok {
        return (None, Vec::new());
    }
    extract_marked_shell_env(&output).unwrap_or((None, Vec::new()))
}

fn build_runtime_path(shell_path: Option<&str>) -> String {
    let _ = shell_path;
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut dirs: Vec<String> = Vec::new();
    let mut push_dir = |candidate: String| {
        if candidate.is_empty() {
            return;
        }
        let exists = if cfg!(windows) {
            dirs.iter().any(|d| d.eq_ignore_ascii_case(&candidate))
        } else {
            dirs.iter().any(|d| d == &candidate)
        };
        if !exists {
            dirs.push(candidate);
        }
    };

    if let Some(existing) = env::var_os("PATH") {
        for part in env::split_paths(&existing) {
            if let Some(s) = part.to_str() {
                push_dir(s.to_string());
            }
        }
    }

    // Finder-launched macOS .app bundles inherit a minimal PATH (/usr/bin:/bin); merge the user's
    // interactive login shell PATH and append common CLI / Node version manager directories.
    #[cfg(target_os = "macos")]
    {
        if let Some(sp) = shell_path {
            for part in env::split_paths(sp) {
                if let Some(s) = part.to_str() {
                    push_dir(s.to_string());
                }
            }
        }
        if let Some(home) = env::var_os("HOME").and_then(|h| h.into_string().ok()) {
            let home_extras = [
                format!("{home}/.local/bin"),
                format!("{home}/.local/bin/node/bin"),
                format!("{home}/.opencode/bin"),
                format!("{home}/.npm-global/bin"),
                format!("{home}/.volta/bin"),
                format!("{home}/.bun/bin"),
                format!("{home}/.cargo/bin"),
                format!("{home}/.local/share/mise/shims"),
                format!("{home}/.asdf/shims"),
                format!("{home}/Library/pnpm"),
                format!("{home}/.local/share/pnpm"),
                format!("{home}/Library/Application Support/fnm/aliases/default/bin"),
                format!("{home}/.local/share/fnm/aliases/default/bin"),
            ];
            for dir in home_extras {
                push_dir(dir);
            }
        }
        for sys_dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            push_dir(sys_dir.to_string());
        }
    }

    // Windows processes launched from an older desktop/shell session may not yet see newly installed
    // HKCU/HKLM PATH entries; append common user/system CLI install directories as fallbacks.
    #[cfg(target_os = "windows")]
    {
        if let Some(local_app_data) = env::var_os("LOCALAPPDATA").and_then(|v| v.into_string().ok()) {
            push_dir(format!(r"{local_app_data}\agy\bin"));
            push_dir(format!(r"{local_app_data}\Programs\Antigravity\bin"));
            push_dir(format!(r"{local_app_data}\pnpm"));
            push_dir(format!(r"{local_app_data}\Volta\bin"));
            push_dir(format!(r"{local_app_data}\Programs"));
        }
        if let Some(app_data) = env::var_os("APPDATA").and_then(|v| v.into_string().ok()) {
            push_dir(format!(r"{app_data}\npm"));
        }
        let program_data = env::var_os("ProgramData")
            .or_else(|| env::var_os("PROGRAMDATA"))
            .and_then(|v| v.into_string().ok())
            .unwrap_or_else(|| r"C:\ProgramData".to_string());
        push_dir(format!(r"{program_data}\chocolatey\bin"));
        if let Some(profile) = env::var_os("USERPROFILE").and_then(|v| v.into_string().ok()) {
            push_dir(format!(r"{profile}\scoop\shims"));
            push_dir(format!(r"{profile}\.local\bin"));
            push_dir(format!(r"{profile}\.gemini\antigravity\bin"));
            push_dir(format!(r"{profile}\.opencode\bin"));
            push_dir(format!(r"{profile}\.bun\bin"));
            push_dir(format!(r"{profile}\.cargo\bin"));
        }
    }

    dirs.join(sep)
}

fn report_startup_error(app: &AppHandle, message: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let encoded = serde_json::to_string(message).unwrap_or_else(|_| "\"Startup failed\"".to_string());
        let _ = window.eval(&format!("window.__ididShowError && window.__ididShowError({encoded});"));
    }
}

fn launch_sidecar(app: &AppHandle, state: &SidecarState) -> Result<(), String> {
    let (node_bin, cli_js, app_cwd) = resolve_runtime_paths(app)?;

    #[cfg(target_os = "macos")]
    let (shell_path, forwarded_env) = probe_macos_shell_env();
    #[cfg(not(target_os = "macos"))]
    let (shell_path, forwarded_env): (Option<String>, Vec<(String, String)>) = (None, Vec::new());

    let mut cmd = Command::new(&node_bin);
    cmd.args([
        cli_js.to_string_lossy().as_ref(),
        "serve",
        "--port",
        "0",
        "--bind",
        "127.0.0.1",
        "--no-open",
    ])
    .current_dir(&app_cwd);

    for (key, val) in forwarded_env {
        if env::var_os(&key).is_none() {
            cmd.env(key, val);
        }
    }

    if let Ok(exe) = env::current_exe() {
        cmd.env("IDID_DESKTOP_EXE", clean_windows_path(exe));
    }

    cmd.env("IDID_DESKTOP", "1")
        .env("IDID_DESKTOP_PID", std::process::id().to_string())
        .env("PATH", build_runtime_path(shell_path.as_deref()))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn bundled Node ({}): {e}", node_bin.display()))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    if let Ok(mut guard) = state.child.lock() {
        *guard = Some(child);
    }

    let stderr_tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    if let Some(err_stream) = stderr {
        let tail_ref = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(err_stream);
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim().to_string();
                if trimmed.is_empty() || trimmed.contains("ExperimentalWarning") {
                    continue;
                }
                if let Ok(mut buf) = tail_ref.lock() {
                    buf.push(trimmed);
                    if buf.len() > 12 {
                        buf.remove(0);
                    }
                }
            }
        });
    }

    let ready_flag = Arc::new(AtomicBool::new(false));

    if let Some(out_stream) = stdout {
        let app_handle = app.clone();
        let ready_ref = Arc::clone(&ready_flag);
        let tail_ref = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(out_stream);
            let mut updating = false;
            for line in reader.lines().map_while(Result::ok) {
                if is_exit_for_update_line(&line) {
                    updating = true;
                    ready_ref.store(true, Ordering::SeqCst);
                    app_handle.exit(0);
                    break;
                }
                if !ready_ref.load(Ordering::SeqCst) {
                    if let Some(raw_url) = line.trim().strip_prefix(READY_PREFIX) {
                        if let Ok(url) = Url::parse(raw_url.trim()) {
                            ready_ref.store(true, Ordering::SeqCst);
                            if let Some(window) = app_handle.get_webview_window("main") {
                                let _ = window.navigate(url);
                            }
                        }
                    }
                }
            }
            if !ready_ref.load(Ordering::SeqCst) && !updating {
                let tail = tail_ref
                    .lock()
                    .map(|v| v.join("\n"))
                    .unwrap_or_default();
                let msg = if tail.is_empty() {
                    "Local idid server exited before becoming ready.".to_string()
                } else {
                    format!("Local idid server exited before becoming ready:\n{tail}")
                };
                report_startup_error(&app_handle, &msg);
            }
        });
    }

    // Timeout guard in case the local server stalls during startup.
    let timeout_app = app.clone();
    let timeout_ready = Arc::clone(&ready_flag);
    let timeout_tail = Arc::clone(&stderr_tail);
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(STARTUP_TIMEOUT_SECS));
        if !timeout_ready.load(Ordering::SeqCst) {
            let tail = timeout_tail
                .lock()
                .map(|v| v.join("\n"))
                .unwrap_or_default();
            let msg = if tail.is_empty() {
                format!("Timed out after {STARTUP_TIMEOUT_SECS}s waiting for the local idid server.")
            } else {
                format!("Timed out waiting for the local idid server:\n{tail}")
            };
            report_startup_error(&timeout_app, &msg);
        }
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let sidecar = SidecarState::new();
    let child_for_exit = Arc::clone(&sidecar.child);

    let app = tauri::Builder::default()
        .manage(sidecar)
        .setup(|app| {
            let handle = app.handle().clone();
            let state = app.state::<SidecarState>();
            if let Err(err) = launch_sidecar(&handle, &state) {
                report_startup_error(&handle, &err);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building idid desktop application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            if let Ok(mut guard) = child_for_exit.lock() {
                if let Some(mut child) = guard.take() {
                    terminate_child(&mut child);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{clean_windows_path, extract_marked_shell_env, is_exit_for_update_line};
    use std::path::PathBuf;

    #[test]
    fn exit_for_update_line_matches_control_marker() {
        assert!(is_exit_for_update_line("IDID_DESKTOP_EXIT_FOR_UPDATE"));
        assert!(is_exit_for_update_line("  IDID_DESKTOP_EXIT_FOR_UPDATE\r\n"));
        assert!(!is_exit_for_update_line("IDID_READY_URL=http://127.0.0.1:3777"));
        assert!(!is_exit_for_update_line("prefix IDID_DESKTOP_EXIT_FOR_UPDATE"));
    }

    #[test]
    fn extract_marked_shell_env_parses_nul_env_and_filters_keys() {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"motd noise\n__IDID_ENV_START__");
        for entry in [
            "PATH=/opt/homebrew/bin:/Users/alice/.nvm/versions/node/v22.24.0/bin",
            "HTTP_PROXY=http://127.0.0.1:7890",
            "https_proxy=http://127.0.0.1:7890",
            "NO_PROXY=localhost,127.0.0.1",
            "OPENAI_API_KEY=demo-key",
            "CUSTOM_BASE_URL=https://api.example.com/v1",
            "CLAUDE_CONFIG_DIR=/Users/alice/.claude",
            "XDG_CONFIG_HOME=/Users/alice/.config",
            "PS1=%n@%m %1~ %#",
            "SHLVL=2",
        ] {
            raw.extend_from_slice(entry.as_bytes());
            raw.push(0);
        }
        raw.extend_from_slice(b"__IDID_ENV_END__\nbye\n");

        let (path, forwarded) = extract_marked_shell_env(&raw).expect("markers should match");
        assert_eq!(
            path.as_deref(),
            Some("/opt/homebrew/bin:/Users/alice/.nvm/versions/node/v22.24.0/bin"),
        );
        let keys: Vec<&str> = forwarded.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(
            keys,
            vec![
                "HTTP_PROXY",
                "https_proxy",
                "NO_PROXY",
                "OPENAI_API_KEY",
                "CUSTOM_BASE_URL",
                "CLAUDE_CONFIG_DIR",
                "XDG_CONFIG_HOME",
            ],
        );
        assert!(extract_marked_shell_env(b"no markers here").is_none());
    }

    #[test]
    fn clean_windows_path_strips_drive_verbatim_prefix() {
        assert_eq!(
            clean_windows_path(PathBuf::from(r"\\?\C:\Users\alice\AppData\Local\idid\resources\app\dist\cli.js")),
            PathBuf::from(r"C:\Users\alice\AppData\Local\idid\resources\app\dist\cli.js"),
        );
        assert_eq!(
            clean_windows_path(PathBuf::from(r"\\?\d:\portable\idid")),
            PathBuf::from(r"d:\portable\idid"),
        );
    }

    #[test]
    fn clean_windows_path_normalizes_unc_verbatim_prefix() {
        assert_eq!(
            clean_windows_path(PathBuf::from(r"\\?\UNC\fileserver\share\idid\cli.js")),
            PathBuf::from(r"\\fileserver\share\idid\cli.js"),
        );
        assert_eq!(
            clean_windows_path(PathBuf::from(r"\\?\unc\host\share\app")),
            PathBuf::from(r"\\host\share\app"),
        );
    }

    #[test]
    fn clean_windows_path_preserves_regular_and_special_paths() {
        assert_eq!(
            clean_windows_path(PathBuf::from(r"C:\Users\alice\idid")),
            PathBuf::from(r"C:\Users\alice\idid"),
        );
        assert_eq!(
            clean_windows_path(PathBuf::from("/Applications/idid.app/Contents/Resources")),
            PathBuf::from("/Applications/idid.app/Contents/Resources"),
        );
        assert_eq!(
            clean_windows_path(PathBuf::from(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\foo")),
            PathBuf::from(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\foo"),
        );
        assert_eq!(
            clean_windows_path(PathBuf::from(r"\\?\中文\path")),
            PathBuf::from(r"\\?\中文\path"),
        );
    }
}
