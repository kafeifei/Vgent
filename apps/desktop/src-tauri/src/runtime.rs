//! The signed App carries the complete workbench uncompressed in
//! `Resources/workbench`. A build runs from its own APFS clone of it, made by the
//! first launch of that build and reused afterwards: replacing Vgent.app while an
//! old instance still runs never hands that instance the new build's files
//! through the paths it already resolved.
//!
//! macOS checks every new executable file on its first run and remembers the
//! result per file, not per content; for Node that costs about 1.4 s. So a clone
//! is made once per build, and its `node` is a hard link to one file shared by
//! every build whose Node is the same (`nodeKey` in `server/runtime.json`).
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

/// The workbench this launch runs. When the data directory cannot clone it
/// (another volume, a non-APFS disk, a translocated App) the launch runs from the
/// bundle itself and only loses isolation from a later reinstall.
pub fn snapshot(workbench: &Path, data: &Path) -> PathBuf {
    prepare(workbench, data).unwrap_or_else(|error| {
        eprintln!("[desktop] 无法为这个版本克隆工作台（{error}），直接从应用包运行。");
        workbench.to_path_buf()
    })
}

fn prepare(workbench: &Path, data: &Path) -> Result<PathBuf, String> {
    let parent = snapshots(data);
    let build = parent.join(format!("build-{}", build_key(workbench)?));
    // Published by a rename below, so a directory under this name is complete.
    if build.is_dir() {
        return Ok(build);
    }
    fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let staging = parent.join(format!(".staging-{}", std::process::id()));
    if staging.exists() {
        fs::remove_dir_all(&staging).map_err(|e| e.to_string())?;
    }
    let result = clone(workbench, &staging)
        .and_then(|()| match node_key(workbench) {
            Some(key) => share_node(&staging.join("node"), &parent.join(format!("node-{key}"))),
            None => Ok(()),
        })
        .and_then(|()| fs::rename(&staging, &build).map_err(|e| e.to_string()));
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result.map(|()| build)
}

/// Names the bundle's exact content. The App's seal lists a hash of every
/// resource, so any change to the workbench (a re-signed binary included) gives
/// a new key; `runtime.json` names the build where there is no seal (dev trees).
fn build_key(workbench: &Path) -> Result<String, String> {
    let runtime = fs::read(workbench.join("server/runtime.json"))
        .map_err(|e| format!("无法读取工作台版本信息：{e}"))?;
    let seal = workbench
        .parent()
        .and_then(Path::parent)
        .and_then(|contents| fs::read(contents.join("_CodeSignature/CodeResources")).ok())
        .unwrap_or_default();
    // FNV-1a: a stable name, not a security boundary.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for part in [&runtime[..], &seal[..]] {
        for byte in part.iter().chain([&0xff]) {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
    }
    Ok(format!("{hash:016x}"))
}

/// The build a workbench directory holds right now, or `None` when it no longer
/// holds one. A launch compares this against what it started from before it
/// starts its server a second time: a clone keeps its build for as long as it
/// exists, the bundle's own directory changes with the App that is installed.
pub fn build_id(root: &Path) -> Option<String> {
    build_key(root).ok()
}

fn node_key(root: &Path) -> Option<String> {
    let runtime: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("server/runtime.json")).ok()?).ok()?;
    let key = runtime["nodeKey"].as_str()?;
    (!key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b)))
        .then(|| key.to_string())
}

/// Points the clone's `node` at the one file every build with this Node runs.
fn share_node(node: &Path, shared: &Path) -> Result<(), String> {
    match fs::hard_link(node, shared) {
        // The first build with this Node: its own copy becomes the shared file.
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.to_string()),
    }
    fs::remove_file(node).map_err(|e| e.to_string())?;
    fs::hard_link(shared, node).map_err(|e| e.to_string())
}

fn clone(source: &Path, target: &Path) -> Result<(), String> {
    let source = CString::new(source.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    let target = CString::new(target.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    if unsafe { libc::clonefile(source.as_ptr(), target.as_ptr(), 0) } != 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

/// Removes every other build's clone and Node, older Vgent's extracted caches
/// included. Called only once this launch's server holds the data directory's
/// lock, so no other Vgent server can still be running from any of them. Each
/// entry is renamed away first: one interrupted halfway never keeps a build's name.
pub fn prune(data: &Path, root: &Path) {
    let parent = snapshots(data);
    let node = node_key(root).map(|key| parent.join(format!("node-{key}")));
    let Ok(entries) = fs::read_dir(&parent) else {
        return;
    };
    // Listed up front: renaming while reading could hand back the new names.
    let entries: Vec<_> = entries.flatten().map(|entry| entry.path()).collect();
    for (index, path) in entries.into_iter().enumerate() {
        if path == root || Some(&path) == node.as_ref() {
            continue;
        }
        let doomed = parent.join(format!(".removing-{}-{index}", std::process::id()));
        if fs::rename(&path, &doomed).is_err() {
            continue;
        }
        let _ = match fs::symlink_metadata(&doomed) {
            Ok(meta) if meta.is_dir() => fs::remove_dir_all(&doomed),
            _ => fs::remove_file(&doomed),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::process::Command;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vgent-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A signed App's layout: the workbench under `Contents/Resources`, its seal beside it.
    fn bundle(app: &Path, build: &str, node_key: &str) -> PathBuf {
        let workbench = app.join("Contents/Resources/workbench");
        fs::create_dir_all(workbench.join("server/dist")).unwrap();
        fs::create_dir_all(app.join("Contents/_CodeSignature")).unwrap();
        fs::write(app.join("Contents/_CodeSignature/CodeResources"), format!("seal of {build}")).unwrap();
        fs::write(workbench.join("node"), format!("node of {build}")).unwrap();
        fs::set_permissions(workbench.join("node"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(workbench.join("server/dist/main.js"), format!("server of {build}")).unwrap();
        fs::write(
            workbench.join("server/runtime.json"),
            format!(r#"{{"gitSha":"{build}","nodeKey":"{node_key}"}}"#),
        )
        .unwrap();
        workbench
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
    fn a_build_is_cloned_once_and_reused_by_later_launches() {
        let dir = scratch("snapshot-reuse");
        let workbench = bundle(&dir.join("Vgent.app"), "a", "22.0.0-x");
        let data = dir.join("data");
        let root = snapshot(&workbench, &data);
        assert_ne!(root, workbench);
        assert!(root.starts_with(snapshots(&data)));
        assert_eq!(fs::metadata(root.join("node")).unwrap().permissions().mode() & 0o777, 0o755);
        let inode = fs::metadata(root.join("server/dist/main.js")).unwrap().ino();
        assert_eq!(snapshot(&workbench, &data), root);
        assert_eq!(fs::metadata(root.join("server/dist/main.js")).unwrap().ino(), inode);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_running_build_keeps_its_files_after_the_bundle_is_replaced() {
        let dir = scratch("snapshot-replace");
        let app = dir.join("Vgent.app");
        let data = dir.join("data");
        let old = snapshot(&bundle(&app, "old", "22.0.0-x"), &data);
        // What install-app.mjs does to a bundle in use: move it aside, put the new one in place.
        fs::rename(&app, dir.join("retired.app")).unwrap();
        let workbench = bundle(&app, "new", "22.0.0-x");
        fs::write(workbench.join("server/dist/lazy.js"), "new chunk").unwrap();
        assert_eq!(fs::read_to_string(old.join("server/dist/main.js")).unwrap(), "server of old");
        assert!(!old.join("server/dist/lazy.js").exists());
        let new = snapshot(&workbench, &data);
        assert_ne!(new, old);
        assert_eq!(fs::read_to_string(new.join("server/dist/main.js")).unwrap(), "server of new");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_replaced_bundle_is_another_build_and_a_clone_stays_the_one_it_was() {
        let dir = scratch("build-id");
        let app = dir.join("Vgent.app");
        let data = dir.join("data");
        let in_place = bundle(&app, "old", "22.0.0-x");
        let clone = snapshot(&in_place, &data);
        let (bundle_id, clone_id) = (build_id(&in_place), build_id(&clone));
        assert!(bundle_id.is_some() && clone_id.is_some());
        fs::rename(&app, dir.join("retired.app")).unwrap();
        bundle(&app, "new", "22.0.0-x");
        assert_eq!(build_id(&clone), clone_id);
        assert_ne!(build_id(&in_place), bundle_id);
        // A clone another launch pruned names no build at all.
        fs::remove_dir_all(&clone).unwrap();
        assert_eq!(build_id(&clone), None);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn builds_with_the_same_node_run_one_node_file() {
        let dir = scratch("snapshot-node");
        let data = dir.join("data");
        let first = snapshot(&bundle(&dir.join("a.app"), "a", "22.0.0-x"), &data);
        let second = snapshot(&bundle(&dir.join("b.app"), "b", "22.0.0-x"), &data);
        let other = snapshot(&bundle(&dir.join("c.app"), "c", "24.0.0-y"), &data);
        let inode = |root: &Path| fs::metadata(root.join("node")).unwrap().ino();
        assert_ne!(first, second);
        assert_eq!(inode(&first), inode(&second));
        assert_eq!(inode(&first), fs::metadata(snapshots(&data).join("node-22.0.0-x")).unwrap().ino());
        // Same Node, so the first build's file runs for the second, whatever its signature.
        assert_eq!(fs::read_to_string(second.join("node")).unwrap(), "node of a");
        assert_ne!(inode(&other), inode(&first));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_data_directory_that_cannot_clone_runs_the_bundle_in_place() {
        let dir = scratch("snapshot-fallback");
        let workbench = bundle(&dir.join("Vgent.app"), "a", "22.0.0-x");
        let data = dir.join("data");
        fs::write(&data, "not a directory").unwrap();
        assert_eq!(snapshot(&workbench, &data), workbench);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pruning_keeps_only_this_build_and_its_node() {
        let dir = scratch("prune");
        let data = dir.join("data");
        let old = snapshot(&bundle(&dir.join("old.app"), "old", "20.0.0-z"), &data);
        let root = snapshot(&bundle(&dir.join("new.app"), "new", "22.0.0-x"), &data);
        let parent = snapshots(&data);
        for stale in ["aarch64-apple-darwin-0123", ".staging-303", ".removing-404-0"] {
            fs::create_dir_all(parent.join(stale).join("server")).unwrap();
        }
        prune(&data, &root);
        let mut left: Vec<_> = fs::read_dir(&parent).unwrap().map(|e| e.unwrap().path()).collect();
        left.sort();
        assert_eq!(left, [root.clone(), parent.join("node-22.0.0-x")]);
        assert!(!old.exists());
        assert_eq!(fs::read_to_string(root.join("node")).unwrap(), "node of new");
        // Running from the bundle itself: every clone is stale, its Node file is not.
        prune(&data, &dir.join("new.app/Contents/Resources/workbench"));
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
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
