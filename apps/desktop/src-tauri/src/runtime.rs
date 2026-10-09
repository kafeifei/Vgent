//! The signed App carries the complete workbench uncompressed in
//! `Resources/workbench`. Each launch runs a private APFS clone of it: the clone
//! shares the bundle's blocks and takes a single syscall, and replacing Vgent.app
//! while an old instance still runs never hands that instance the new build's
//! files through the paths it already resolved.
use serde::Serialize;
use std::{
    ffi::CString,
    fs,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Serialize)]
pub struct Status {
    pub phase: String,
    pub message: String,
}
impl Default for Status {
    fn default() -> Self {
        Self {
            phase: "starting".into(),
            message: "正在启动工作台…".into(),
        }
    }
}
#[derive(Clone, Default)]
pub struct RuntimeState {
    pub status: Arc<Mutex<Status>>,
    pub busy: Arc<AtomicBool>,
    pub cancelled: Arc<AtomicBool>,
    child: Arc<Mutex<Option<u32>>>,
}
pub struct ProcessGuard(Arc<Mutex<Option<u32>>>);
impl Drop for ProcessGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = None;
        }
    }
}
impl RuntimeState {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Ok(slot) = self.child.lock() {
            if let Some(pid) = *slot {
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
        }
    }
    pub fn track(&self, pid: u32) -> ProcessGuard {
        let mut slot = self.child.lock().unwrap();
        *slot = Some(pid);
        if self.cancelled.load(Ordering::SeqCst) {
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        ProcessGuard(self.child.clone())
    }

    pub fn update(&self, phase: &str, message: &str) {
        if let Ok(mut status) = self.status.lock() {
            *status = Status {
                phase: phase.into(),
                message: message.into(),
            };
        }
    }
}

fn snapshots(data: &Path) -> PathBuf {
    data.join("desktop-runtime")
}

/// This launch's private copy of `workbench`. When the data directory cannot
/// clone it (another volume, a non-APFS disk, a translocated App) the launch
/// runs from the bundle itself and only loses isolation from a later reinstall.
pub fn snapshot(workbench: &Path, data: &Path) -> PathBuf {
    clone(workbench, data).unwrap_or_else(|error| {
        eprintln!("[desktop] 无法为本次启动克隆工作台（{error}），直接从应用包运行。");
        workbench.to_path_buf()
    })
}

fn clone(workbench: &Path, data: &Path) -> Result<PathBuf, String> {
    let parent = snapshots(data);
    fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let target = parent.join(format!("{}-{stamp}", std::process::id()));
    let source = CString::new(workbench.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    let destination = CString::new(target.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    if unsafe { libc::clonefile(source.as_ptr(), destination.as_ptr(), 0) } != 0 {
        let error = std::io::Error::last_os_error();
        let _ = fs::remove_dir_all(&target);
        return Err(error.to_string());
    }
    Ok(target)
}

/// Removes every other launch's copy, older Vgent's extracted caches included.
/// Called only once this launch's server holds the data directory's lock, so no
/// other Vgent server can still be running from any of them.
pub fn prune(data: &Path, keep: &Path) {
    let Ok(entries) = fs::read_dir(snapshots(data)) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path != keep {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vgent-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn startup_commands_are_only_granted_to_local_pages() {
        let local: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/bootstrap.json")).unwrap();
        let remote: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/main.json")).unwrap();
        assert_eq!(local["local"], true);
        assert!(local.get("remote").is_none());
        let grants = remote["permissions"].as_array().unwrap();
        for command in ["allow-runtime-status", "allow-runtime-retry"] {
            assert!(!grants.iter().any(|value| value == command));
        }
    }

    #[test]
    fn a_launch_keeps_its_own_build_after_the_bundle_is_replaced() {
        let dir = scratch("snapshot");
        let bundle = dir.join("Vgent.app/Contents/Resources/workbench");
        fs::create_dir_all(bundle.join("server/dist")).unwrap();
        fs::write(bundle.join("node"), "old node").unwrap();
        fs::set_permissions(bundle.join("node"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(bundle.join("server/dist/main.js"), "old server").unwrap();
        let data = dir.join("data");
        let root = snapshot(&bundle, &data);
        assert_ne!(root, bundle);
        assert!(root.starts_with(snapshots(&data)));
        // What install-app.mjs does to a bundle in use: move it aside, put the new one in place.
        fs::rename(dir.join("Vgent.app"), dir.join("old.app")).unwrap();
        fs::create_dir_all(bundle.join("server/dist")).unwrap();
        fs::write(bundle.join("server/dist/main.js"), "new server").unwrap();
        fs::write(bundle.join("server/dist/lazy.js"), "new chunk").unwrap();
        assert_eq!(fs::read_to_string(root.join("server/dist/main.js")).unwrap(), "old server");
        assert!(!root.join("server/dist/lazy.js").exists());
        assert_eq!(fs::metadata(root.join("node")).unwrap().permissions().mode() & 0o777, 0o755);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_data_directory_that_cannot_clone_runs_the_bundle_in_place() {
        let dir = scratch("snapshot-fallback");
        let bundle = dir.join("workbench");
        fs::create_dir_all(&bundle).unwrap();
        let data = dir.join("data");
        fs::write(&data, "not a directory").unwrap();
        assert_eq!(snapshot(&bundle, &data), bundle);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pruning_keeps_only_this_launch() {
        let dir = scratch("prune");
        let parent = snapshots(&dir);
        for name in ["101-1", "202-2", "aarch64-apple-darwin-0123", ".install-303"] {
            fs::create_dir_all(parent.join(name).join("server")).unwrap();
        }
        prune(&dir, &parent.join("202-2"));
        let left: Vec<_> = fs::read_dir(&parent).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["202-2"]);
        // Running from the bundle itself: every copy is stale.
        prune(&dir, &dir.join("Vgent.app/Contents/Resources/workbench"));
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 0);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn quitting_kills_a_starting_server_process_group() {
        use std::os::unix::process::CommandExt;
        let state = RuntimeState::default();
        let mut child = Command::new("/bin/sleep").arg("30").process_group(0).spawn().unwrap();
        let guard = state.track(child.id());
        state.cancel();
        assert!(!child.wait().unwrap().success());
        drop(guard);
        assert!(state.child.lock().unwrap().is_none());
        // A server spawned after the quit began is killed as soon as it is tracked.
        let mut late = Command::new("/bin/sleep").arg("30").process_group(0).spawn().unwrap();
        let _guard = state.track(late.id());
        assert!(!late.wait().unwrap().success());
    }
}
