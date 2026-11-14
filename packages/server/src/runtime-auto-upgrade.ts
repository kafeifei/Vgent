import type { HarnessRuntime } from "./harness-runtime.js";
import type { SettingsStore } from "./store/settings.js";
import type { Logger } from "./types.js";

/** Starts the background check-and-upgrade timers when `autoUpgradeRuntimes` is set; the returned function clears them. */
export function startRuntimeAutoUpgrade(deps: {
  options: { autoUpgradeRuntimes?: boolean };
  settings: SettingsStore;
  harnessRuntime: Pick<HarnessRuntime, "autoUpgrade">;
  log: Logger;
}): () => void {
  const { options, settings, harnessRuntime, log } = deps;

  // 自动升级: a minute after start (the first window must not wait on npm), then
  // every six hours. Skipped per engine while a task of it is live, so a busy
  // day simply upgrades at the next quiet tick.
  const RUNTIME_CHECK_MS = 6 * 60 * 60 * 1000;
  const autoUpgradeTick = (): void => {
    void settings
      .get()
      .then((current) => (current.autoUpgradeRuntimes === false ? undefined : harnessRuntime.autoUpgrade()))
      .catch((error: unknown) => log.warn("自动升级引擎运行时失败", error));
  };
  const runtimeTimers: NodeJS.Timeout[] = [];
  if (options.autoUpgradeRuntimes === true) {
    runtimeTimers.push(setTimeout(autoUpgradeTick, 60_000), setInterval(autoUpgradeTick, RUNTIME_CHECK_MS));
    for (const timer of runtimeTimers) timer.unref();
  }

  return () => {
    for (const timer of runtimeTimers) clearTimeout(timer);
  };
}
