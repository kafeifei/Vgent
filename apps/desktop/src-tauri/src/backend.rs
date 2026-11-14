use crate::server_log::ServerLog;
use serde::Deserialize;
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::Url;

/// `connection.json`, exactly as `packages/server/src/main.ts` writes it.
#[derive(Deserialize)]
struct ConnectionFile {
    url: String,
    token: String,
    pid: u32,
}

/// Mirrors `INSTANCE_LOCKED_EXIT_CODE` in `packages/server/src/instance-lock.ts`:
/// the server found another Vgent holding the data directory's `server.lock`.
/// Change both together.
const INSTANCE_LOCKED_EXIT_CODE: i32 = 75;

/// Mirrors `RESTART_TOKEN_ENV` in `packages/server/src/main.ts`: the token a
/// restarted server must keep, so the window that is already open stays signed
/// in. Change both together.
const RESTART_TOKEN_ENV: &str = "VGENT_RESTART_TOKEN";

#[derive(Clone)]
pub struct BackendReady {
    pub url: Url,
    pub token: String,
}

/// Why the backend never came up. Everything is a message for the native dialog;
/// only the "already running" case gets its own title and its own advice.
pub enum SpawnError {
    AlreadyRunning(String),
    Failed(String),
}

impl SpawnError {
    pub fn title(&self) -> &'static str {
        match self {
            Self::AlreadyRunning(_) => "Vgent 已在运行",
            Self::Failed(_) => "无法启动 Vgent",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::AlreadyRunning(message) | Self::Failed(message) => message,
        }
    }

    fn with_detail(self, detail: &str) -> Self {
        if detail.is_empty() {
            return self;
        }
        match self {
            Self::AlreadyRunning(message) => Self::AlreadyRunning(format!("{message}\n\n{detail}")),
            Self::Failed(message) => Self::Failed(format!("{message}\n\n{detail}")),
        }
    }
}

impl From<String> for SpawnError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl From<&str> for SpawnError {
    fn from(message: &str) -> Self {
        Self::Failed(message.into())
    }
}

pub struct Backend {
    child: Child,
    log: ServerLog,
    /// One message per pipe reader when its pipe closes, so the exit line can
    /// wait for the server's last words to land first.
    pipes_closed: mpsc::Receiver<()>,
    pipes_open: usize,
    exit_recorded: bool,
}

/// The server is only ours if the handshake file names the process we spawned;
/// a leftover file, or a `pnpm server` running in another window, is ignored.
fn validate_ready(connection: ConnectionFile, child_pid: u32) -> Result<BackendReady, String> {
    if connection.pid != child_pid {
        return Err("内置服务返回了不匹配的启动标识。".into());
    }
    let url = Url::parse(&connection.url).map_err(|_| "内置服务返回了无效地址。")?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("内置服务未绑定独立的本机端口。".into());
    }
    if !(32..=128).contains(&connection.token.len())
        || !connection
            .token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("内置服务返回了无效的连接凭证。".into());
    }
    Ok(BackendReady {
        url,
        token: connection.token,
    })
}

/// A Finder-launched app inherits `/usr/bin:/bin:/usr/sbin:/sbin`, which is not
/// enough for the agent's own shell tool (git, claude, pnpm). Ask the user's
/// login shell for the PATH they actually use; a shell that hangs is ignored.
fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let child = Command::new(shell)
        .args(["-lc", "printf %s \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = sender.send(child.wait_with_output());
    });
    let output = receiver.recv_timeout(Duration::from_secs(5)).ok()?.ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if path.is_empty() {
        None
    } else {
        Some(path)
    }
}

fn path_with(node_dir: Option<&Path>) -> Option<std::ffi::OsString> {
    let base = login_shell_path()
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    let mut entries: Vec<PathBuf> = node_dir
        .map(|dir| vec![dir.to_path_buf(), dir.join("bin")])
        .unwrap_or_default();
    entries.extend(std::env::split_paths(&base));
    std::env::join_paths(entries).ok()
}

impl Backend {
    /// Spawns the bundled Node on the bundled server and waits for the server's
    /// own `connection.json` to name this child. No side protocol: the desktop
    /// shell is just another client of the file the server always writes.
    pub fn spawn(
        node: &Path,
        script: &Path,
        web_dist: &Path,
        data_dir: &Path,
    ) -> Result<(Self, BackendReady), SpawnError> {
        Self::spawn_tracked(node, script, web_dist, data_dir, None)
    }

    pub fn spawn_tracked(
        node: &Path,
        script: &Path,
        web_dist: &Path,
        data_dir: &Path,
        tracker: Option<&crate::runtime::RuntimeState>,
    ) -> Result<(Self, BackendReady), SpawnError> {
        Self::start(node, script, web_dist, data_dir, tracker, None)
    }

    /// Starts the server again after it died under the app, on the port and with
    /// the token of the one that died. The window that is already open only
    /// knows those, and its page keeps trying them: it reconnects by itself,
    /// with nothing reloaded. A port that cannot be had again is a failed start.
    pub fn respawn(
        node: &Path,
        script: &Path,
        web_dist: &Path,
        data_dir: &Path,
        tracker: Option<&crate::runtime::RuntimeState>,
        previous: &BackendReady,
    ) -> Result<(Self, BackendReady), SpawnError> {
        Self::start(node, script, web_dist, data_dir, tracker, Some(previous))
    }

    fn start(
        node: &Path,
        script: &Path,
        web_dist: &Path,
        data_dir: &Path,
        tracker: Option<&crate::runtime::RuntimeState>,
        previous: Option<&BackendReady>,
    ) -> Result<(Self, BackendReady), SpawnError> {
        if !node.is_file() || !script.is_file() {
            return Err("应用缺少内置运行时或后端资源，请重新构建完整的 Vgent.app。".into());
        }
        let mut command = Command::new(node);
        command
            .arg("--enable-source-maps")
            // Node resolves symlinks in import.meta.url. Its direct-entry check
            // must receive the same path (not /tmp vs /private/tmp, or a linked
            // VGENT_DATA_DIR), otherwise the server silently exits without main.
            .arg(script.canonicalize().map_err(|e| format!("无法解析后端入口路径：{e}"))?)
            .arg("--port")
            .arg(
                previous
                    .and_then(|ready| ready.url.port())
                    .map_or_else(|| "0".to_string(), |port| port.to_string()),
            )
            .arg("--web-dist")
            .arg(web_dist)
            .current_dir(script.parent().ok_or("后端资源目录无效。")?)
            .env("VGENT_DESKTOP", "1")
            .env("VGENT_DATA_DIR", data_dir)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // A separate group lets shutdown target only this owned backend and the
        // bridge processes it started.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        // Only a restart names the token. Every other start mints its own,
        // whatever the environment this app was launched from happens to carry.
        match previous {
            Some(ready) => command.env(RESTART_TOKEN_ENV, &ready.token),
            None => command.env_remove(RESTART_TOKEN_ENV),
        };
        if let Some(value) = path_with(node.parent()) {
            command.env("PATH", value);
        }
        if let Some(root) = node.parent() {
            let pnpm_dir = root.join("bin");
            if pnpm_dir.join("pnpm").is_file() {
                command.env("VGENT_PNPM_DIR", pnpm_dir);
            }
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("无法启动内置服务：{e}"))?;
        let child_pid = child.id();
        let _tracked = tracker.map(|state| state.track(child_pid));
        let stdout = child.stdout.take().ok_or("无法建立内置服务的日志管道。")?;
        let stderr = child.stderr.take().ok_or("无法建立内置服务的日志管道。")?;
        let log = ServerLog::open(data_dir);
        match previous.and_then(|ready| ready.url.port()) {
            Some(port) => log.line(
                "desktop",
                &format!("重新启动内置服务，进程 {child_pid}，沿用端口 {port}"),
            ),
            None => log.line("desktop", &format!("启动内置服务，进程 {child_pid}")),
        }
        let errors = Arc::new(Mutex::new(VecDeque::<String>::new()));
        let error_tail = errors.clone();
        let (pipe_done, pipes_closed) = mpsc::channel();
        let stderr_log = log.clone();
        let stderr_done = pipe_done.clone();
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("[backend] {line}");
                stderr_log.line("stderr", &line);
                if let Ok(mut tail) = error_tail.lock() {
                    tail.push_back(line.chars().take(1000).collect());
                    while tail.len() > 8 {
                        tail.pop_front();
                    }
                }
            }
            let _ = stderr_done.send(());
        });
        let stdout_log = log.clone();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                // `VGENT_DESKTOP=1` keeps the token off stdout; belt and braces.
                if line.contains("#token=") {
                    continue;
                }
                eprintln!("[backend] {line}");
                stdout_log.line("stdout", &line);
            }
            let _ = pipe_done.send(());
        });

        let mut backend = Self {
            child,
            log,
            pipes_closed,
            pipes_open: 2,
            exit_recorded: false,
        };
        let connection_path = data_dir.join("connection.json");
        let deadline = Instant::now() + Duration::from_secs(30);
        let result = loop {
            match std::fs::read(&connection_path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<ConnectionFile>(&bytes).ok())
            {
                // A stale file from another instance keeps a foreign pid, so the
                // mismatch is not fatal: keep waiting for ours to land.
                Some(connection) if connection.pid == child_pid => {
                    break validate_ready(connection, child_pid).map_err(SpawnError::from)
                }
                _ => {}
            }
            match backend.child.try_wait() {
                // The server refused the data directory: another Vgent owns it.
                // Nothing will ever land in `connection.json`, so stop waiting now.
                Ok(Some(status)) if status.code() == Some(INSTANCE_LOCKED_EXIT_CODE) => {
                    break Err(SpawnError::AlreadyRunning(
                        "这个数据目录已被另一个 Vgent 占用（可能是 `pnpm start` 起的服务，或一个仍在运行的 Vgent）。请先退出它，再重新打开 Vgent。".into(),
                    ))
                }
                Ok(Some(status)) => break Err(format!("内置服务启动失败（{status}）。").into()),
                Err(error) => break Err(format!("无法读取内置服务状态：{error}").into()),
                _ => {}
            }
            if Instant::now() >= deadline {
                break Err("内置服务启动超时。".into());
            }
            thread::sleep(Duration::from_millis(100));
        };
        match result {
            Ok(ready) => Ok((backend, ready)),
            Err(error) => {
                // A fast startup failure can reach us before the stderr thread
                // has drained; recording the exit waits a bounded moment for the
                // closed pipes, which fills the tail below too.
                backend.shutdown();
                backend
                    .log
                    .line("desktop", &format!("启动失败：{}", error.message()));
                let detail = errors
                    .lock()
                    .map(|tail| tail.iter().cloned().collect::<Vec<_>>().join("\n"))
                    .unwrap_or_default();
                Err(error.with_detail(&detail))
            }
        }
    }

    pub fn exit_status(&mut self) -> Option<ExitStatus> {
        self.child.try_wait().ok().flatten()
    }

    /// The log this server's output goes to, for what the shell itself has to
    /// say about it once it is gone.
    pub fn log(&self) -> ServerLog {
        self.log.clone()
    }

    pub fn has_exited(&mut self) -> bool {
        self.exit_status().is_some()
    }

    /// Writes how the server ended as the log's last line: a crash (V8 out of
    /// memory, a native abort) shows up here as a signal. Waits a bounded moment
    /// for both pipes to close first, so nothing the server said lands after it.
    /// A bridge process still holding a pipe only costs that moment.
    ///
    /// Only the first call writes: the watcher's 意外退出 is not repeated by the
    /// `shutdown` that follows it.
    pub fn record_exit(&mut self, how: &str, status: ExitStatus) {
        if self.exit_recorded {
            return;
        }
        self.exit_recorded = true;
        let deadline = Instant::now() + Duration::from_millis(500);
        while self.pipes_open > 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if self.pipes_closed.recv_timeout(left).is_err() {
                break;
            }
            self.pipes_open -= 1;
        }
        self.log.line("desktop", &format!("{how}（{status}）"));
    }

    fn wait_for_exit(&mut self, duration: Duration) -> bool {
        let deadline = Instant::now() + duration;
        loop {
            if self.has_exited() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// SIGTERM is the server's own clean-shutdown path: it stops every run (up
    /// to 10s each so engines persist their resume state), closes the listener
    /// and removes `connection.json`. Only a server that ignores that gets killed.
    pub fn shutdown(&mut self) {
        if let Some(status) = self.exit_status() {
            self.record_exit("内置服务已退出", status);
            return;
        }
        self.log.line("desktop", "正在停止内置服务");
        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.child.id() as i32), libc::SIGTERM);
        }
        #[cfg(not(unix))]
        {
            let _ = self.child.kill();
        }
        if self.wait_for_exit(Duration::from_secs(20)) {
            self.record_stopped();
            return;
        }
        eprintln!("[desktop] 内置服务未及时退出，正在强制终止本应用拥有的进程组。");
        self.log
            .line("desktop", "内置服务未及时退出，强制终止进程组");
        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.child.id() as i32), libc::SIGKILL);
        }
        #[cfg(not(unix))]
        {
            let _ = self.child.kill();
        }
        if !self.wait_for_exit(Duration::from_secs(2)) {
            eprintln!("[desktop] 内置服务未确认退出；已发送强制终止信号。");
            self.log
                .line("desktop", "内置服务未确认退出；已发送强制终止信号");
            return;
        }
        self.record_stopped();
    }

    fn record_stopped(&mut self) {
        if let Some(status) = self.exit_status() {
            self.record_exit("内置服务已停止", status);
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn connection(url: &str) -> ConnectionFile {
        ConnectionFile {
            url: url.into(),
            token: "a".repeat(64),
            pid: 42,
        }
    }

    #[test]
    fn ready_requires_owned_pid_and_exact_loopback_origin() {
        assert!(validate_ready(connection("http://127.0.0.1:42001"), 42).is_ok());
        assert!(validate_ready(connection("http://127.0.0.1:42001"), 43).is_err());
        for url in [
            "https://example.com:42001",
            "http://localhost:42001",
            "http://127.0.0.1:42001/?token=secret",
            "http://127.0.0.1:42001/path",
            "http://127.0.0.1",
        ] {
            assert!(validate_ready(connection(url), 42).is_err(), "{url}");
        }
    }

    #[test]
    fn ready_rejects_missing_or_script_like_tokens() {
        let mut missing = connection("http://127.0.0.1:42001");
        missing.token.clear();
        assert!(validate_ready(missing, 42).is_err());
        let mut invalid = connection("http://127.0.0.1:42001");
        invalid.token = "</script>".repeat(8);
        assert!(validate_ready(invalid, 42).is_err());
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn scratch(name: &str) -> PathBuf {
        static NEXT_DIRECTORY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let sequence = NEXT_DIRECTORY.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let directory = std::env::temp_dir().join(format!(
            "vgent-rust-{}-{name}-{sequence}",
            std::process::id()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        directory
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn bundled_node() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
            "binaries/vgent-node-{}-apple-darwin",
            std::env::consts::ARCH
        ))
    }

    /// Needs the sidecar `scripts/prepare-desktop.mjs` fetches, so it is `ignore`d by
    /// default and reported as ignored — a silent early return used to report it as
    /// passed on every machine that had not run the script. Run it with `cargo test -- --ignored`.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn spawn_waits_for_our_own_connection_file_and_shuts_down_cleanly() {
        let node = bundled_node();
        assert!(
            node.is_file(),
            "未准备内置 Node（先跑 scripts/prepare-desktop.mjs）"
        );
        let directory = scratch("spawn");
        let data_dir = directory.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        // A stale handshake from another instance must not be mistaken for ours.
        std::fs::write(
            data_dir.join("connection.json"),
            r#"{"version":1,"url":"http://127.0.0.1:1","token":"stale","pid":1}"#,
        )
        .unwrap();
        let script = directory.join("main.js");
        // A stand-in for the real server: same handshake file, same SIGTERM contract.
        std::fs::write(
            &script,
            format!(
                r#"const fs = require('node:fs');
if (process.argv[1] !== fs.realpathSync(__filename)) process.exit(0);
const dataDir = {data_dir:?};
const file = dataDir + '/connection.json';
fs.writeFileSync(file, JSON.stringify({{version:1,url:'http://127.0.0.1:42001',token:'a'.repeat(64),pid:process.pid}}));
process.on('SIGTERM', () => {{ fs.writeFileSync(dataDir + '/stopped', 'clean'); fs.rmSync(file, {{force:true}}); process.exit(0); }});
setInterval(() => {{}}, 1000);
"#
            ),
        )
        .unwrap();

        let alias = directory.join("linked-main.js");
        std::os::unix::fs::symlink(&script, &alias).unwrap();
        let (mut backend, ready) = Backend::spawn(&node, &alias, &directory, &data_dir)
            .unwrap_or_else(|error| panic!("{}", error.message()));
        assert_eq!(ready.url.port(), Some(42001));
        backend.shutdown();
        assert!(backend.has_exited());
        assert_eq!(
            std::fs::read_to_string(data_dir.join("stopped")).unwrap(),
            "clean"
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_startup_failure_keeps_the_stderr_tail_for_the_native_dialog() {
        let node = bundled_node();
        assert!(
            node.is_file(),
            "未准备内置 Node（先跑 scripts/prepare-desktop.mjs）"
        );
        let directory = scratch("failure");
        let script = directory.join("main.js");
        std::fs::write(
            &script,
            "process.stderr.write('测试：数据目录已被另一个实例使用。\\n'); process.exit(2);",
        )
        .unwrap();
        let result = Backend::spawn(&node, &script, &directory, &directory);
        let error = result.err().unwrap();
        assert!(matches!(error, SpawnError::Failed(_)));
        assert!(error.message().contains("数据目录已被另一个实例使用"));
        // The same words reach the log, followed by how the process ended.
        let log = std::fs::read_to_string(directory.join("logs/server.log")).unwrap();
        let said = log
            .find("[stderr] 测试：数据目录已被另一个实例使用。")
            .unwrap();
        let ended = log
            .find("[desktop] 内置服务已退出（exit status: 2）")
            .unwrap();
        assert!(said < ended, "{log}");
        std::fs::remove_dir_all(directory).unwrap();
    }

    /// A server that dies under the app (V8 out of memory, a native abort) has no
    /// terminal to tell; its last words and the signal must be in the log.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn an_unexpected_death_ends_the_log_with_its_signal() {
        let node = bundled_node();
        assert!(
            node.is_file(),
            "未准备内置 Node（先跑 scripts/prepare-desktop.mjs）"
        );
        let directory = scratch("killed");
        let script = directory.join("main.js");
        std::fs::write(
            &script,
            format!(
                r#"const fs = require('node:fs');
fs.writeFileSync({directory:?} + '/connection.json', JSON.stringify({{version:1,url:'http://127.0.0.1:42001',token:'a'.repeat(64),pid:process.pid}}));
console.log('ready #token=secret');
setTimeout(() => {{ process.stderr.write('FATAL ERROR: 测试遗言\n', () => process.kill(process.pid, 'SIGKILL')); }}, 100);
setInterval(() => {{}}, 1000);
"#
            ),
        )
        .unwrap();
        let (mut backend, _) = Backend::spawn(&node, &script, &directory, &directory)
            .unwrap_or_else(|error| panic!("{}", error.message()));
        let deadline = Instant::now() + Duration::from_secs(10);
        let status = loop {
            if let Some(status) = backend.exit_status() {
                break status;
            }
            assert!(Instant::now() < deadline, "stand-in never died");
            thread::sleep(Duration::from_millis(20));
        };
        backend.record_exit("内置服务意外退出", status);
        backend.shutdown();
        let log = std::fs::read_to_string(directory.join("logs/server.log")).unwrap();
        let lines: Vec<_> = log.lines().collect();
        assert!(!log.contains("secret"), "{log}");
        assert!(
            lines[lines.len() - 2].ends_with("[stderr] FATAL ERROR: 测试遗言"),
            "{log}"
        );
        // Recorded once, by the watcher; the later `shutdown` adds nothing.
        assert!(
            lines[lines.len() - 1].ends_with("[desktop] 内置服务意外退出（signal: 9 (SIGKILL)）"),
            "{log}"
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    /// What the open window holds is the address and token of the server that
    /// died. The replacement is told both, and nothing else changes about a start.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_restart_asks_for_the_same_port_and_token_and_a_first_start_for_neither() {
        let node = bundled_node();
        assert!(
            node.is_file(),
            "未准备内置 Node（先跑 scripts/prepare-desktop.mjs）"
        );
        let directory = scratch("respawn");
        let script = directory.join("main.js");
        // A stand-in that does what the real server does with both: binds the
        // port it was given, and keeps the token it was handed.
        std::fs::write(
            &script,
            format!(
                r#"const fs = require('node:fs');
const http = require('node:http');
const asked = process.argv[process.argv.indexOf('--port') + 1];
const handed = process.env.VGENT_RESTART_TOKEN;
const server = http.createServer((_, res) => res.end('ok'));
server.listen(Number(asked), '127.0.0.1', () => {{
  fs.writeFileSync({directory:?} + '/asked', JSON.stringify({{ asked, handed: handed ?? null }}));
  fs.writeFileSync({directory:?} + '/connection.json', JSON.stringify({{version:1,url:'http://127.0.0.1:' + server.address().port,token:handed ?? 'b'.repeat(64),pid:process.pid}}));
}});
process.on('SIGTERM', () => process.exit(0));
"#
            ),
        )
        .unwrap();
        let asked = || std::fs::read_to_string(directory.join("asked")).unwrap();

        let (mut first, ready) = Backend::spawn(&node, &script, &directory, &directory)
            .unwrap_or_else(|error| panic!("{}", error.message()));
        assert_eq!(asked(), r#"{"asked":"0","handed":null}"#);
        assert_eq!(ready.token, "b".repeat(64));
        let port = ready.url.port().unwrap();
        unsafe {
            libc::kill(first.child.id() as i32, libc::SIGKILL);
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while !first.has_exited() {
            assert!(Instant::now() < deadline, "stand-in never died");
            thread::sleep(Duration::from_millis(20));
        }

        let previous = BackendReady {
            url: ready.url.clone(),
            token: "a".repeat(64),
        };
        let (mut second, again) =
            Backend::respawn(&node, &script, &directory, &directory, None, &previous)
                .unwrap_or_else(|error| panic!("{}", error.message()));
        assert_eq!(
            asked(),
            format!(r#"{{"asked":"{port}","handed":"{}"}}"#, "a".repeat(64))
        );
        assert_eq!(again.url, ready.url);
        assert_eq!(again.token, previous.token);
        second.shutdown();
        let log = std::fs::read_to_string(directory.join("logs/server.log")).unwrap();
        assert!(
            log.contains(&format!(
                "[desktop] 重新启动内置服务，进程 {}，沿用端口 {port}",
                second.child.id()
            )),
            "{log}"
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    /// The server's own refusal (`server.lock` held by a live process) must come
    /// back at once as its own error, not as a 30s wait for a handshake file
    /// that is never going to be written.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_locked_data_directory_fails_fast_as_already_running() {
        let node = bundled_node();
        assert!(
            node.is_file(),
            "未准备内置 Node（先跑 scripts/prepare-desktop.mjs）"
        );
        let directory = scratch("locked");
        let data_dir = directory.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        // The lock names this test process, which is very much alive.
        std::fs::write(
            data_dir.join("server.lock"),
            format!(
                r#"{{"pid":{},"nonce":"held","createdAt":"2026-01-01T00:00:00.000Z"}}"#,
                std::process::id()
            ),
        )
        .unwrap();
        let script = directory.join("main.js");
        // A stand-in for the real server's `acquireInstanceLock` refusal path.
        std::fs::write(
            &script,
            format!(
                r#"const fs = require('node:fs');
const lock = JSON.parse(fs.readFileSync({data_dir:?} + '/server.lock', 'utf8'));
try {{ process.kill(lock.pid, 0); }} catch {{ process.exit(0); }}
process.stderr.write(`Vgent 已在运行（进程 ${{lock.pid}}）。\n`);
process.exit(75);
"#
            ),
        )
        .unwrap();

        let started = Instant::now();
        let error = Backend::spawn(&node, &script, &directory, &data_dir)
            .err()
            .unwrap();
        assert!(matches!(error, SpawnError::AlreadyRunning(_)));
        assert_eq!(error.title(), "Vgent 已在运行");
        assert!(error.message().contains("已被另一个 Vgent 占用"));
        // The stderr tail carries the owner's pid into the dialog.
        assert!(error.message().contains(&std::process::id().to_string()));
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(!data_dir.join("connection.json").exists());
        std::fs::remove_dir_all(directory).unwrap();
    }
}
