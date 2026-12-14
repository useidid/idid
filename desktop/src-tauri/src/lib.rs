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
const STARTUP_TIMEOUT_SECS: u64 = 25;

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

fn build_runtime_path() -> String {
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut dirs: Vec<String> = Vec::new();

    if let Some(existing) = env::var_os("PATH") {
        for part in env::split_paths(&existing) {
            if let Some(s) = part.to_str() {
                if !s.is_empty() && !dirs.iter().any(|d| d == s) {
                    dirs.push(s.to_string());
                }
            }
        }
    }

    // Finder-launched macOS .app bundles inherit a minimal PATH (/usr/bin:/bin); add common CLI install dirs
    // so local AI agents (claude, codex, agy, opencode, pi, dsh), git, and ssh are discoverable.
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = env::var_os("HOME").and_then(|h| h.into_string().ok()) {
            let home_extras = [
                format!("{home}/.local/bin"),
                format!("{home}/.npm-global/bin"),
                format!("{home}/.cargo/bin"),
                format!("{home}/.bun/bin"),
            ];
            for dir in home_extras {
                if !dirs.iter().any(|d| d == &dir) {
                    dirs.push(dir);
                }
            }
        }
        for sys_dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            if !dirs.iter().any(|d| d == sys_dir) {
                dirs.push(sys_dir.to_string());
            }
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
    .current_dir(&app_cwd)
    .env("IDID_DESKTOP", "1")
    .env("PATH", build_runtime_path())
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
            for line in reader.lines().map_while(Result::ok) {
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
            if !ready_ref.load(Ordering::SeqCst) {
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
    use super::clean_windows_path;
    use std::path::PathBuf;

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
