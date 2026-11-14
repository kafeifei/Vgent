#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod notify;
mod restart;
mod runtime;
mod server_log;
mod unfinished;

use backend::{Backend, BackendReady};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem, Submenu},
    webview::NewWindowResponse,
    Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

#[derive(Clone, Default)]
struct Lifecycle {
    backend: Arc<Mutex<Option<Backend>>>,
    /// Loopback origin and token, kept so a quit can ask which sessions are still open.
    connection: Arc<Mutex<Option<BackendReady>>>,
    closing: Arc<AtomicBool>,
    /// A quit confirmation is already on screen. A second ⌘Q must not stack another.
    confirming: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
}

/// Clears `confirming` even if the quit check panics, so a later ⌘Q can ask again.
struct ResetConfirm(Arc<AtomicBool>);

impl Drop for ResetConfirm {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl Lifecycle {
    fn shutdown(&self) {
        if let Ok(mut slot) = self.backend.lock() {
            if let Some(mut backend) = slot.take() {
                backend.shutdown();
            }
        }
        self.stopped.store(true, Ordering::SeqCst);
    }

    fn request_exit(&self, app: &tauri::AppHandle, code: i32) {
        if self.closing.swap(true, Ordering::SeqCst) {
            return;
        }
        app.state::<runtime::RuntimeState>().cancel();
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_title("Vgent · 正在停止任务…");
        }
        let lifecycle = self.clone();
        let app = app.clone();
        // Stopping runs can take seconds; the UI thread must not block on it.
        thread::spawn(move || {
            lifecycle.shutdown();
            app.exit(code);
        });
    }

    /// ⌘Q / Quit menu / AppleEvent. Stop immediately when nothing is mid-turn;
    /// otherwise ask. The dialog blocks a worker thread — `blocking_show` on the
    /// UI thread deadlocks, because the plugin hops the alert back onto it.
    fn confirm_then_exit(&self, app: &tauri::AppHandle, code: i32) {
        if self.closing.load(Ordering::SeqCst) || self.confirming.swap(true, Ordering::SeqCst) {
            return;
        }
        let lifecycle = self.clone();
        let app = app.clone();
        thread::spawn(move || {
            let _reset = ResetConfirm(lifecycle.confirming.clone());
            let sessions = lifecycle.connection.lock().ok().and_then(|slot| {
                slot.as_ref()
                    .map(|ready| unfinished::fetch_open_sessions(&ready.url, &ready.token))
            });
            let proceed = match sessions {
                Some(Ok(open)) if !open.is_empty() => ask_to_quit(&app, &open),
                Some(Err(error)) => {
                    eprintln!("[desktop] 退出前没能确认任务状态（{error}），继续退出。");
                    true
                }
                _ => true,
            };
            if proceed {
                lifecycle.request_exit(&app, code);
            }
        });
    }
}

/// True only when the user explicitly chose 退出. The first button is 取消, so
/// Return stays in the app; closing the alert any other way does too.
fn ask_to_quit(app: &tauri::AppHandle, sessions: &[unfinished::OpenSession]) -> bool {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    let result = app
        .dialog()
        .message(unfinished::quit_warning(sessions))
        .title("还有任务没完成")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "取消".into(),
            "退出".into(),
        ))
        .blocking_show_with_result();
    matches!(result, MessageDialogResult::Custom(label) if label == "退出")
}

/// The workbench this launch runs: Node, `server/`, `web/` and the bundled pnpm
/// under one root. A dev run has no `.app`, so it uses the tree
/// `scripts/prepare-desktop.mjs` just wrote; an App runs its own private clone.
fn locate_workbench(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if tauri::is_dev() {
        return Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/workbench"));
    }
    let workbench = app
        .path()
        .resource_dir()
        .map_err(|e| format!("找不到应用资源目录：{e}"))?
        .join("workbench");
    Ok(runtime::snapshot(&workbench, &data_dir()?))
}

/// Mirrors `resolveDataDir` in `packages/server/src/paths.ts`: the shell has to
/// look for `connection.json` exactly where the server will write it.
fn data_dir() -> Result<PathBuf, String> {
    if let Some(explicit) = std::env::var_os("VGENT_DATA_DIR") {
        return Ok(PathBuf::from(explicit));
    }
    let home = std::env::var_os("HOME").ok_or("找不到用户主目录。")?;
    Ok(PathBuf::from(home).join(".vgent"))
}

fn is_internal_navigation(url: &Url, server: &Url) -> bool {
    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (matches!(url.scheme(), "http" | "https") && url.origin() == server.origin())
}

fn open_external(url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        if let Err(error) = open::that_detached(url.as_str()) {
            eprintln!("[desktop] 无法打开默认浏览器：{error}");
        }
    }
}

fn create_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    let lifecycle = app.state::<Lifecycle>().inner().clone();
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Vgent")
        .inner_size(1280.0, 860.0)
        .min_inner_size(900.0, 600.0)
        .decorations(true)
        .devtools(true);
    // The page has no window bar of its own: its columns run to the top edge and
    // their 35px strips are the title bar (`data-tauri-drag-region`). On macOS the
    // native bar is laid over the page, with the traffic lights centred on that strip.
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(14.0, 18.0));
    builder
        .on_navigation(move |url| {
            let internal = (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                || lifecycle
                    .connection
                    .lock()
                    .ok()
                    .and_then(|slot| {
                        slot.as_ref()
                            .map(|ready| is_internal_navigation(url, &ready.url))
                    })
                    .unwrap_or(false);
            if internal {
                true
            } else {
                open_external(url);
                false
            }
        })
        .on_new_window(move |url, _features| {
            open_external(&url);
            NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

#[tauri::command]
fn runtime_status(
    state: tauri::State<'_, runtime::RuntimeState>,
) -> Result<runtime::Status, String> {
    state
        .status
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "无法读取启动状态".into())
}
#[tauri::command]
fn runtime_retry(app: tauri::AppHandle) {
    start_runtime(&app);
}

/// Node startup happens away from the native UI thread. Retry is local-only, and
/// an atomic guard prevents overlapping backends.
fn start_runtime(app: &tauri::AppHandle) {
    let state = app.state::<runtime::RuntimeState>().inner().clone();
    let lifecycle = app.state::<Lifecycle>().inner().clone();
    if lifecycle.closing.load(Ordering::SeqCst) || state.busy.swap(true, Ordering::SeqCst) {
        return;
    }
    if lifecycle
        .connection
        .lock()
        .map(|slot| slot.is_some())
        .unwrap_or(true)
    {
        state.busy.store(false, Ordering::SeqCst);
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            let root = locate_workbench(&app)?;
            if state.cancelled.load(Ordering::SeqCst) {
                return Err("启动已取消。".into());
            }
            state.update("starting", "正在启动工作台…");
            let data = data_dir()?;
            let mut slot = lifecycle.backend.lock().map_err(|_| "无法记录服务进程")?;
            let (mut backend, ready) = Backend::spawn_tracked(
                &root.join("node"),
                &root.join("server/dist/main.js"),
                &root.join("web"),
                &data,
                Some(&state),
            )
            .map_err(|e| e.message().to_string())?;
            // Hold the backend slot across checking closing and publishing; quit
            // cannot miss a process started while the handshake was in progress.
            if lifecycle.closing.load(Ordering::SeqCst) {
                backend.shutdown();
                return Err("启动已取消。".into());
            }
            *lifecycle
                .connection
                .lock()
                .map_err(|_| "无法记录服务地址")? = Some(ready.clone());
            *slot = Some(backend);
            drop(slot);
            let mut location = ready.url;
            location.set_fragment(Some(&format!("token={}", ready.token)));
            app.get_webview_window("main")
                .ok_or("工作台窗口不存在")?
                .navigate(location)
                .map_err(|e| e.to_string())?;
            state.update("ready", "工作台已就绪");
            let workbench = Workbench {
                build: runtime::build_id(&root),
                root: root.clone(),
                data: data.clone(),
            };
            // The server now holds the data directory's lock: no other Vgent
            // server can be running from an earlier launch's copy.
            thread::spawn(move || runtime::prune(&data, &root));
            let app_handle = app.clone();
            let lifecycle = lifecycle.clone();
            let state = state.clone();
            thread::spawn(move || {
                let show = |location: Url| {
                    app_handle
                        .get_webview_window("main")
                        .ok_or("工作台窗口不存在")?
                        .navigate(location)
                        .map_err(|e| e.to_string())
                };
                let policy = restart::RestartPolicy::default();
                if watch_backend(&lifecycle, &state, &workbench, policy, show) == Watched::GaveUp {
                    let handle = app_handle.clone();
                    app_handle
                        .dialog()
                        .message("内置服务意外退出。已保存的任务仍保留；请重新打开 Vgent。")
                        .title("Vgent")
                        .kind(MessageDialogKind::Error)
                        .show(move |_| handle.exit(1));
                }
            });
            Ok(())
        })();
        if let Err(error) = result {
            if lifecycle.closing.load(Ordering::SeqCst) {
                state.busy.store(false, Ordering::SeqCst);
                return;
            }
            lifecycle.shutdown();
            // Startup failure is retryable, unlike normal application shutdown.
            lifecycle.stopped.store(false, Ordering::SeqCst);
            *lifecycle.connection.lock().unwrap() = None;
            state.update("error", &error);
        }
        state.busy.store(false, Ordering::SeqCst);
    });
}

/// What this launch's server runs from, kept for starting it a second time.
/// Never located again: after Vgent.app is replaced, that would find the new
/// build's files.
struct Workbench {
    root: PathBuf,
    data: PathBuf,
    /// `runtime::build_id` of `root` when the server first came up.
    build: Option<String>,
}

/// How the watcher ended.
#[derive(Debug, PartialEq, Eq)]
enum Watched {
    /// The app is quitting; the quit stops whatever is left.
    Quitting,
    /// The server is gone and stays gone: tell the user and quit.
    GaveUp,
}

/// Runs for the rest of the launch, once the server has come up. A server that
/// exits without having been asked to is started again, as often as `policy`
/// allows. Past that, or when it cannot be started again, the watcher gives up
/// — which is all it ever did before it restarted anything.
///
/// `show` points the window at an address; it is only needed if a restarted
/// server ever comes back somewhere other than where the window already looks.
fn watch_backend(
    lifecycle: &Lifecycle,
    state: &runtime::RuntimeState,
    workbench: &Workbench,
    mut policy: restart::RestartPolicy,
    show: impl Fn(Url) -> Result<(), String>,
) -> Watched {
    loop {
        if lifecycle.closing.load(Ordering::SeqCst) {
            return Watched::Quitting;
        }
        // A quit takes the backend out of the slot before stopping
        // it, so an exit seen here was not asked for.
        let exited = lifecycle.backend.lock().ok().and_then(|mut slot| {
            let backend = slot.as_mut()?;
            let status = backend.exit_status()?;
            backend.record_exit("内置服务意外退出", status);
            Some((status, backend.log()))
        });
        let Some((status, log)) = exited else {
            thread::sleep(Duration::from_millis(250));
            continue;
        };
        let note = |text: &str| {
            eprintln!("[desktop] {text}");
            log.line("desktop", text);
        };
        let same_build =
            workbench.build.is_some() && runtime::build_id(&workbench.root) == workbench.build;
        let delay = match policy.on_unexpected_exit(Instant::now(), same_build) {
            restart::Decision::Restart { attempt, delay } => {
                note(&format!(
                    "内置服务意外退出（{status}），{} 秒后自动重启（{} 分钟内第 {attempt} 次，最多 {} 次）",
                    delay.as_secs(),
                    policy.window().as_secs() / 60,
                    policy.limit()
                ));
                delay
            }
            restart::Decision::GiveUp(why) => {
                note(&format!("内置服务意外退出（{status}），{}", why.reason()));
                return Watched::GaveUp;
            }
        };
        let shown = match restart_backend(lifecycle, state, workbench, delay) {
            Restarted::Running(None) => Ok(()),
            Restarted::Running(Some(location)) => show(location),
            Restarted::Quitting => return Watched::Quitting,
            Restarted::Failed(error) => Err(error),
        };
        if let Err(error) = shown {
            note(&format!("自动重启失败：{error}"));
            return Watched::GaveUp;
        }
    }
}

enum Restarted {
    /// Running again. `Some` is where the window has to be pointed, when the
    /// server did not come back where the window already looks.
    Running(Option<Url>),
    Quitting,
    Failed(String),
}

/// Waits `delay`, then starts the server again where the dead one was. The dead
/// backend stays in its slot until the new one replaces it, so a quit in between
/// finds exactly what it found before there were restarts.
fn restart_backend(
    lifecycle: &Lifecycle,
    state: &runtime::RuntimeState,
    workbench: &Workbench,
    delay: Duration,
) -> Restarted {
    let resume = Instant::now() + delay;
    while Instant::now() < resume {
        if lifecycle.closing.load(Ordering::SeqCst) {
            return Restarted::Quitting;
        }
        thread::sleep(
            Duration::from_millis(100).min(resume.saturating_duration_since(Instant::now())),
        );
    }
    let Some(previous) = lifecycle
        .connection
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
    else {
        return Restarted::Failed("没有可沿用的服务地址".into());
    };
    // As on the first start: the slot is held from before the process exists
    // until it is published, so a quit cannot miss it. A quit that begins
    // meanwhile kills the starting process through `RuntimeState::cancel`.
    let Ok(mut slot) = lifecycle.backend.lock() else {
        return Restarted::Failed("无法记录服务进程".into());
    };
    if lifecycle.closing.load(Ordering::SeqCst) {
        return Restarted::Quitting;
    }
    let (mut backend, ready) = match Backend::respawn(
        &workbench.root.join("node"),
        &workbench.root.join("server/dist/main.js"),
        &workbench.root.join("web"),
        &workbench.data,
        Some(state),
        &previous,
    ) {
        Ok(started) => started,
        Err(_) if lifecycle.closing.load(Ordering::SeqCst) => return Restarted::Quitting,
        Err(error) => return Restarted::Failed(error.message().to_string()),
    };
    if lifecycle.closing.load(Ordering::SeqCst) {
        backend.shutdown();
        return Restarted::Quitting;
    }
    // The server keeps the address and token it is handed, and the page in the
    // window reconnects to them by itself. Should it ever come back as anything
    // else, the window has to be pointed at it the way the first start does.
    let moved = ready.url != previous.url || ready.token != previous.token;
    if moved {
        match lifecycle.connection.lock() {
            Ok(mut connection) => *connection = Some(ready.clone()),
            Err(_) => {
                backend.shutdown();
                return Restarted::Failed("无法记录服务地址".into());
            }
        }
    }
    // Said through the new server's own log handle, like everything after it.
    let outcome = if moved {
        "内置服务已自动重启，地址或凭证变了，窗口转到新地址"
    } else {
        "内置服务已自动重启，窗口沿用原来的连接"
    };
    eprintln!("[desktop] {outcome}");
    backend.log().line("desktop", outcome);
    *slot = Some(backend);
    Restarted::Running(moved.then(|| {
        let mut location = ready.url;
        location.set_fragment(Some(&format!("token={}", ready.token)));
        location
    }))
}

fn main() {
    let lifecycle = Lifecycle::default();
    let cleanup = lifecycle.clone();
    let builder = tauri::Builder::default()
        // Must be the first plugin registered (the plugin's own requirement). A
        // second launch hands its arguments here and exits, so it never gets as
        // far as starting a rival server on the same data directory.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // Before the backend is up there is no window yet; nothing to raise.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        // 系统通知: the page asks the plugin for permission through
        // `window.__TAURI__.notification`, and sends through `notify_task` so a
        // click can open the task. `capabilities/main.json` opens exactly those.
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            notify::notify_task,
            runtime_status,
            runtime_retry
        ])
        .manage(runtime::RuntimeState::default())
        .manage(lifecycle)
        .setup(|app| {
            let menu = Menu::default(app.handle())?;
            let inspector =
                MenuItem::with_id(app, "devtools", "开发者工具", true, Some("CmdOrCtrl+Alt+I"))?;
            menu.append(&Submenu::with_items(app, "调试", true, &[&inspector])?)?;
            app.set_menu(menu)?;

            create_window(app.handle())?;
            start_runtime(app.handle());
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "devtools" {
                if let Some(window) = app.get_webview_window("main") {
                    if window.is_devtools_open() {
                        window.close_devtools();
                    } else {
                        window.open_devtools();
                    }
                }
            }
        })
        .on_window_event(|window, event| {
            // ⌘W and the red button both ask to close the window. On macOS that
            // must not quit: hide it, leave the process and the embedded server
            // running so in-flight tasks keep going. Quit is ⌘Q, the Quit menu
            // item, or an AppleEvent — those hit `ExitRequested` / `Exit` below.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        });
    match builder.build(tauri::generate_context!()) {
        Ok(app) => app.run(|handle, event| match event {
            RunEvent::ExitRequested { api, code, .. } => {
                let lifecycle = handle.state::<Lifecycle>();
                if !lifecycle.stopped.load(Ordering::SeqCst) {
                    api.prevent_exit();
                    lifecycle.confirm_then_exit(handle, code.unwrap_or(0));
                }
            }
            // `⌘Q` and an AppleEvent quit go through `applicationWillTerminate`,
            // which neither `prevent_exit` nor a detached thread can outlive: the
            // process is gone the moment this returns. So stop the server *here*,
            // synchronously. `shutdown` holds the lock across the whole stop, so a
            // `request_exit` thread already doing it just makes this call wait.
            RunEvent::Exit => {
                handle
                    .state::<Lifecycle>()
                    .closing
                    .store(true, Ordering::SeqCst);
                handle.state::<runtime::RuntimeState>().cancel();
                handle.state::<Lifecycle>().shutdown();
            }
            // Dock-icon click while the window is hidden or minimized.
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            _ => {}
        }),
        Err(error) => eprintln!("Vgent 启动失败：{error}"),
    }
    cleanup.shutdown();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_policy_keeps_web_content_out_of_the_workbench() {
        let server = Url::parse("http://127.0.0.1:53211/").unwrap();
        assert!(is_internal_navigation(
            &Url::parse("http://127.0.0.1:53211/threads/abc").unwrap(),
            &server
        ));
        assert!(is_internal_navigation(
            &Url::parse("tauri://localhost/index.html").unwrap(),
            &server
        ));
        for target in [
            "https://chatgpt.com",
            "http://127.0.0.1:7412/",
            "http://localhost:53211/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://tauri.localhost.evil.test",
        ] {
            assert!(
                !is_internal_navigation(&Url::parse(target).unwrap(), &server),
                "{target}"
            );
        }
    }

    /// A launch as the watcher finds it: a workbench whose server is a stand-in
    /// with the real one's contract (binds the `--port` it is given, keeps the
    /// token it is handed, writes `connection.json`, exits on SIGTERM), already
    /// started and published the way `start_runtime` does it.
    #[cfg(target_os = "macos")]
    struct Launch {
        directory: PathBuf,
        workbench: Workbench,
        lifecycle: Lifecycle,
        state: runtime::RuntimeState,
        first: BackendReady,
    }

    #[cfg(target_os = "macos")]
    const QUICK: [Duration; 3] = [Duration::from_millis(10); 3];

    #[cfg(target_os = "macos")]
    impl Launch {
        fn start(name: &str) -> Self {
            let node = backend::tests::bundled_node();
            assert!(
                node.is_file(),
                "未准备内置 Node（先跑 scripts/prepare-desktop.mjs）"
            );
            let directory = backend::tests::scratch(name);
            let root = directory.join("workbench");
            let data = directory.join("data");
            std::fs::create_dir_all(root.join("server/dist")).unwrap();
            std::fs::create_dir_all(root.join("web")).unwrap();
            std::fs::create_dir_all(&data).unwrap();
            std::os::unix::fs::symlink(&node, root.join("node")).unwrap();
            std::fs::write(root.join("server/runtime.json"), r#"{"gitSha":"standin"}"#).unwrap();
            std::fs::write(
                root.join("server/dist/main.js"),
                r#"const fs = require('node:fs');
const http = require('node:http');
const data = process.env.VGENT_DATA_DIR;
const handed = fs.existsSync(data + '/ignore-token') ? undefined : process.env.VGENT_RESTART_TOKEN;
const asked = Number(process.argv[process.argv.indexOf('--port') + 1]);
process.on('SIGTERM', () => process.exit(0));
// A failed assertion must not leave a stand-in behind on the machine.
setTimeout(() => process.exit(0), 120000);
if (handed && fs.existsSync(data + '/hang')) setInterval(() => {}, 1000);
else {
  const server = http.createServer((_, res) => res.end('ok'));
  server.listen(asked, '127.0.0.1', () => {
    const file = data + '/connection.json';
    fs.writeFileSync(file + '.tmp', JSON.stringify({ version: 1, url: 'http://127.0.0.1:' + server.address().port, token: handed ?? 'b'.repeat(64), pid: process.pid }));
    fs.renameSync(file + '.tmp', file);
  });
}
"#,
            )
            .unwrap();
            let lifecycle = Lifecycle::default();
            let state = runtime::RuntimeState::default();
            let (backend, first) = Backend::spawn_tracked(
                &root.join("node"),
                &root.join("server/dist/main.js"),
                &root.join("web"),
                &data,
                Some(&state),
            )
            .unwrap_or_else(|error| panic!("{}", error.message()));
            *lifecycle.connection.lock().unwrap() = Some(first.clone());
            *lifecycle.backend.lock().unwrap() = Some(backend);
            let workbench = Workbench {
                build: runtime::build_id(&root),
                root,
                data,
            };
            assert!(workbench.build.is_some());
            Self {
                directory,
                workbench,
                lifecycle,
                state,
                first,
            }
        }

        /// The process `connection.json` names, and the address and token it gave.
        fn serving(&self) -> (i32, String, String) {
            let raw = std::fs::read(self.workbench.data.join("connection.json")).unwrap();
            let file: serde_json::Value = serde_json::from_slice(&raw).unwrap();
            (
                file["pid"].as_i64().unwrap() as i32,
                file["url"].as_str().unwrap().to_string(),
                file["token"].as_str().unwrap().to_string(),
            )
        }

        /// What happens to a server under the app: gone, without a word to anyone.
        fn kill_server(&self) -> i32 {
            let (pid, _, _) = self.serving();
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
            pid
        }

        fn until(&self, what: &str, done: impl Fn() -> bool) {
            let deadline = Instant::now() + Duration::from_secs(40);
            while !done() {
                assert!(Instant::now() < deadline, "{what}\n{}", self.log());
                thread::sleep(Duration::from_millis(20));
            }
        }

        fn log(&self) -> String {
            std::fs::read_to_string(self.workbench.data.join("logs/server.log")).unwrap_or_default()
        }

        fn connection(&self) -> (Url, String) {
            let ready = self.lifecycle.connection.lock().unwrap().clone().unwrap();
            (ready.url, ready.token)
        }

        /// Whether the slot holds a server that is running.
        fn slot_is_live(&self) -> bool {
            self.lifecycle
                .backend
                .lock()
                .unwrap()
                .as_mut()
                .is_some_and(|backend| !backend.has_exited())
        }

        fn finish(self) {
            self.lifecycle.closing.store(true, Ordering::SeqCst);
            self.lifecycle.shutdown();
            std::fs::remove_dir_all(&self.directory).unwrap();
        }
    }

    #[cfg(target_os = "macos")]
    fn alive(pid: i32) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// The whole of it: a server killed under the app is back at the address and
    /// with the token the window already holds, three times; the fourth death is
    /// the old dialog. The window is never pointed anywhere.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_server_killed_under_the_app_comes_back_where_it_was_until_the_limit() {
        let launch = Launch::start("watch-limit");
        let pointed = AtomicBool::new(false);
        let outcome = thread::scope(|scope| {
            let watcher = scope.spawn(|| {
                watch_backend(
                    &launch.lifecycle,
                    &launch.state,
                    &launch.workbench,
                    restart::RestartPolicy::new(&QUICK, Duration::from_secs(600)),
                    |_| {
                        pointed.store(true, Ordering::SeqCst);
                        Ok(())
                    },
                )
            });
            for round in 1..=3 {
                let dead = launch.kill_server();
                launch.until(&format!("restart {round} never came up"), || {
                    launch.serving().0 != dead && launch.slot_is_live()
                });
                let (pid, url, token) = launch.serving();
                assert!(alive(pid));
                assert_eq!(Url::parse(&url).unwrap(), launch.first.url);
                assert_eq!(token, launch.first.token);
                assert_eq!(
                    launch.connection(),
                    (launch.first.url.clone(), launch.first.token.clone())
                );
            }
            launch.kill_server();
            watcher.join().unwrap()
        });
        assert_eq!(outcome, Watched::GaveUp);
        assert!(!pointed.load(Ordering::SeqCst));
        let log = launch.log();
        assert_eq!(log.matches("秒后自动重启（10 分钟内第").count(), 3, "{log}");
        assert_eq!(
            log.matches("[desktop] 重新启动内置服务，进程").count(),
            3,
            "{log}"
        );
        assert_eq!(
            log.matches("[desktop] 内置服务已自动重启，窗口沿用原来的连接")
                .count(),
            3,
            "{log}"
        );
        assert!(
            log.contains("（signal: 9 (SIGKILL)），10 分钟内已自动重启 3 次，不再重启"),
            "{log}"
        );
        launch.finish();
    }

    /// After a restart a quit is the quit it always was: the server now in the
    /// slot is asked to stop and does, and the watcher goes without a dialog.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_quit_after_a_restart_stops_the_restarted_server_cleanly() {
        let launch = Launch::start("watch-quit");
        let outcome = thread::scope(|scope| {
            let watcher = scope.spawn(|| {
                watch_backend(
                    &launch.lifecycle,
                    &launch.state,
                    &launch.workbench,
                    restart::RestartPolicy::new(&QUICK, Duration::from_secs(600)),
                    |_| Ok(()),
                )
            });
            let dead = launch.kill_server();
            launch.until("the restart never came up", || {
                launch.serving().0 != dead && launch.slot_is_live()
            });
            let restarted = launch.serving().0;
            // `request_exit`, without the app around it.
            launch.lifecycle.closing.store(true, Ordering::SeqCst);
            launch.state.cancel();
            launch.lifecycle.shutdown();
            assert!(!alive(restarted));
            watcher.join().unwrap()
        });
        assert_eq!(outcome, Watched::Quitting);
        let log = launch.log();
        assert!(
            log.trim_end()
                .ends_with("[desktop] 内置服务已停止（exit status: 0）"),
            "{log}"
        );
        launch.finish();
    }

    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_quit_during_the_wait_starts_nothing() {
        let launch = Launch::start("restart-wait");
        let dead = launch.kill_server();
        launch.until("the stand-in never died", || !launch.slot_is_live());
        let started = Instant::now();
        let outcome = thread::scope(|scope| {
            scope.spawn(|| {
                thread::sleep(Duration::from_millis(300));
                launch.lifecycle.closing.store(true, Ordering::SeqCst);
            });
            restart_backend(
                &launch.lifecycle,
                &launch.state,
                &launch.workbench,
                Duration::from_secs(30),
            )
        });
        assert!(matches!(outcome, Restarted::Quitting));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(launch.serving().0, dead);
        assert!(!launch.log().contains("重新启动内置服务"));
        launch.finish();
    }

    /// The replacement is still on its way up when the quit begins: the quit's
    /// own `cancel` kills it, exactly as it kills a first start, and nothing is
    /// left running or reported.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_quit_while_the_replacement_starts_kills_it() {
        let launch = Launch::start("restart-cancel");
        std::fs::write(launch.workbench.data.join("hang"), "").unwrap();
        launch.kill_server();
        launch.until("the stand-in never died", || !launch.slot_is_live());
        let started = Instant::now();
        let outcome = thread::scope(|scope| {
            scope.spawn(|| {
                // Long enough for the replacement to be running, far short of
                // the 30 s the handshake would wait for it.
                launch.until("the replacement was never started", || {
                    launch.log().contains("重新启动内置服务")
                });
                launch.lifecycle.closing.store(true, Ordering::SeqCst);
                launch.state.cancel();
            });
            restart_backend(
                &launch.lifecycle,
                &launch.state,
                &launch.workbench,
                Duration::ZERO,
            )
        });
        assert!(matches!(outcome, Restarted::Quitting));
        assert!(started.elapsed() < Duration::from_secs(20));
        assert!(!launch.slot_is_live());
        let log = launch.log();
        let replacement: i32 = log
            .rsplit("重新启动内置服务，进程 ")
            .next()
            .and_then(|rest| rest.split('，').next())
            .and_then(|pid| pid.parse().ok())
            .unwrap_or_else(|| panic!("{log}"));
        assert!(!alive(replacement), "{log}");
        launch.finish();
    }

    /// A replacement that cannot start is not tried again: it is the end the
    /// watcher always had.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_replacement_that_cannot_start_gives_up_at_once() {
        let launch = Launch::start("restart-port");
        launch.kill_server();
        launch.until("the stand-in never died", || !launch.slot_is_live());
        // Somebody else has the port by the time the replacement asks for it.
        let _taken =
            std::net::TcpListener::bind(("127.0.0.1", launch.first.url.port().unwrap())).unwrap();
        let outcome = watch_backend(
            &launch.lifecycle,
            &launch.state,
            &launch.workbench,
            restart::RestartPolicy::new(&QUICK, Duration::from_secs(600)),
            |_| Ok(()),
        );
        assert_eq!(outcome, Watched::GaveUp);
        let log = launch.log();
        assert_eq!(
            log.matches("[desktop] 重新启动内置服务，进程").count(),
            1,
            "{log}"
        );
        assert_eq!(log.matches("[desktop] 自动重启失败：").count(), 1, "{log}");
        assert!(!launch.slot_is_live());
        assert_eq!(
            launch.connection(),
            (launch.first.url.clone(), launch.first.token.clone())
        );
        launch.finish();
    }

    /// Vgent.app replaced under a launch that runs from the bundle itself: what
    /// is on disk now is another build's server. It is left to its own shell.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_replaced_build_is_not_started_under_this_launch() {
        let launch = Launch::start("restart-replaced");
        std::fs::write(
            launch.workbench.root.join("server/runtime.json"),
            r#"{"gitSha":"another"}"#,
        )
        .unwrap();
        launch.kill_server();
        let outcome = watch_backend(
            &launch.lifecycle,
            &launch.state,
            &launch.workbench,
            restart::RestartPolicy::new(&QUICK, Duration::from_secs(600)),
            |_| Ok(()),
        );
        assert_eq!(outcome, Watched::GaveUp);
        let log = launch.log();
        assert!(log.contains("不自动重启"), "{log}");
        assert!(!log.contains("重新启动内置服务"), "{log}");
        launch.finish();
    }

    /// The path that should never be taken, taken: a server that does not keep
    /// the token it was handed is published, and the window is pointed at it.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the bundled Node from scripts/prepare-desktop.mjs; run with --ignored"]
    fn a_server_that_comes_back_as_something_else_is_shown_to_the_window() {
        let launch = Launch::start("restart-moved");
        std::fs::write(launch.workbench.data.join("ignore-token"), "").unwrap();
        // What the window holds is not what this stand-in will come back with.
        launch
            .lifecycle
            .connection
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .token = "d".repeat(64);
        launch.kill_server();
        launch.until("the stand-in never died", || !launch.slot_is_live());
        let outcome = restart_backend(
            &launch.lifecycle,
            &launch.state,
            &launch.workbench,
            Duration::ZERO,
        );
        let Restarted::Running(Some(location)) = outcome else {
            panic!("{}", launch.log());
        };
        let (url, token) = launch.connection();
        assert_eq!(token, launch.first.token);
        assert_eq!(url, launch.first.url);
        assert_eq!(location.fragment(), Some(format!("token={token}").as_str()));
        assert_eq!(location.origin(), url.origin());
        assert!(launch.slot_is_live());
        assert!(launch.log().contains("窗口转到新地址"), "{}", launch.log());
        launch.finish();
    }
}
