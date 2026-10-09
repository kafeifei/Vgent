//! Headless end-to-end check of the bundled workbench. Clones it into an isolated
//! data directory, checks a second launch reuses that clone, starts the server
//! there and stops it, without starting or stopping the installed desktop application.
//! cargo run --example workbench-start -- <workbench-dir> <scratch-data-dir>
#![allow(dead_code)]
#[path = "../src/backend.rs"]
mod backend;
#[path = "../src/runtime.rs"]
mod runtime;
#[path = "../src/server_log.rs"]
mod server_log;

fn main() -> Result<(), String> {
    let args: Vec<_> = std::env::args_os().collect();
    if args.len() != 3 {
        return Err("usage: workbench-start <workbench-dir> <scratch-data-dir>".into());
    }
    let workbench = std::path::PathBuf::from(&args[1]);
    let data = std::path::PathBuf::from(&args[2]);
    let root = runtime::snapshot(&workbench, &data);
    if root == workbench {
        return Err("数据目录无法克隆工作台。".into());
    }
    if runtime::snapshot(&workbench, &data) != root {
        return Err("同一个版本的第二次启动没有复用克隆。".into());
    }
    let (mut backend, ready) = backend::Backend::spawn(
        &root.join("node"),
        &root.join("server/dist/main.js"),
        &root.join("web"),
        &data,
    )
    .map_err(|e| e.message().to_string())?;
    runtime::prune(&data, &root);
    println!(
        "Workbench cloned without unpacking, backend handshake ready: {}",
        ready.url
    );
    backend.shutdown();
    Ok(())
}
