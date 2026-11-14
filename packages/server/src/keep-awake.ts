import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import type { Logger } from "./types.js";
import { silentLogger } from "./types.js";

/**
 * Keeps the machine from going to sleep on idle while a turn runs.
 *
 * An agent left to work for an hour is exactly when nobody touches the
 * keyboard, and macOS puts an idle machine to sleep: the turn stops mid-step
 * and nothing says why. While at least one turn runs, a `caffeinate -i` holds
 * the idle-sleep assertion; it is tied to this process (`-w`), so it cannot
 * outlive the server, and it is let go the moment the last turn ends. Closing
 * the lid still sleeps the machine — that is the hardware's call, not ours —
 * and a turn waiting on the human holds nothing.
 *
 * macOS only; anywhere else, or when `caffeinate` cannot be started, this does
 * nothing and says so once in the log.
 */
export interface KeepAwake {
  /** Tell it how many turns are running now. */
  sync(running: number): void;
  /** Let go for good, on shutdown. */
  release(): void;
}

export const noKeepAwake: KeepAwake = { sync() {}, release() {} };

export function createKeepAwake(options: { log?: Logger; platform?: NodeJS.Platform; spawn?: typeof nodeSpawn } = {}): KeepAwake {
  const log = options.log ?? silentLogger;
  if ((options.platform ?? process.platform) !== "darwin") return noKeepAwake;
  const spawn = options.spawn ?? nodeSpawn;
  let child: ChildProcess | undefined;
  let failed = false;
  const release = () => {
    const held = child;
    child = undefined;
    held?.kill();
  };
  return {
    sync(running) {
      if (running <= 0) return release();
      if (child != null || failed) return;
      try {
        const started = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
        child = started;
        const gone = (error?: unknown) => {
          if (child !== started) return;
          child = undefined;
          // Killed by `release()` never gets here; anything else means it will not work on this machine.
          failed = true;
          log.warn("无法阻止系统空闲睡眠（caffeinate 退出了），长时间运行的任务可能被睡眠打断", error);
        };
        started.once("error", gone);
        started.once("exit", () => gone());
        started.unref();
      } catch (error) {
        failed = true;
        log.warn("无法阻止系统空闲睡眠（caffeinate 启动失败）", error);
      }
    },
    release,
  };
}
