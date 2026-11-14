/** The state every open window is kept on: projects, tasks and settings, serialized once per kind of client and pushed, debounced, whenever a store changes. */
import { redactSettingsForRemote } from "./remote/policy.js";
import type { ProjectStore } from "./store/projects.js";
import type { SettingsStore } from "./store/settings.js";
import type { ThreadStore } from "./store/threads.js";
import type { Logger, ThreadSummary } from "./types.js";

const STATE_DEBOUNCE_MS = 50;

/** One open state stream. */
export type StateClient = { send(payload: string): void; remote: boolean };

export function createStateBroadcast(deps: {
  projects: ProjectStore;
  threads: ThreadStore;
  settings: SettingsStore;
  log: Logger;
  listedThreads(): Promise<ThreadSummary[]>;
}) {
  const { projects, threads, settings, log, listedThreads } = deps;

  const clients = new Set<StateClient>();
  let debounce: NodeJS.Timeout | undefined;

  const buildState = async (remote = false) => {
    const current = await settings.get();
    return JSON.stringify({
      projects: await projects.list(),
      threads: await listedThreads(),
      settings: remote ? redactSettingsForRemote(current) : current,
    });
  };

  const broadcast = () => {
    if (debounce != null || clients.size === 0) return;
    debounce = setTimeout(() => {
      debounce = undefined;
      // One serialization shared by every client of a kind; no per-client cloning.
      // A remote session gets the one without the secrets (built only when there
      // is one), and never the other in its place. Each kind, and each client,
      // fails on its own: one that cannot be served does not silence the rest.
      const built = (remote: boolean): Promise<string | undefined> =>
        buildState(remote).catch((error: unknown) => {
          log.warn(remote ? "广播远程状态失败" : "广播状态失败", error);
          return undefined;
        });
      void (async () => {
        const targets = [...clients];
        const [local, remote] = await Promise.all([
          targets.some((client) => !client.remote) ? built(false) : undefined,
          targets.some((client) => client.remote) ? built(true) : undefined,
        ]);
        for (const client of targets) {
          const payload = client.remote ? remote : local;
          if (payload == null) continue;
          try {
            client.send(payload);
          } catch (error) {
            log.warn("推送状态失败", error);
          }
        }
      })();
    }, STATE_DEBOUNCE_MS);
    debounce.unref?.();
  };

  let unsubscribes: Array<() => void> = [];

  return {
    /** The open streams; the state route adds and removes its own. */
    clients,
    buildState,
    /** From here on a change of any of the three stores reaches every open stream. */
    start(): void {
      unsubscribes = [projects.subscribe(broadcast), threads.subscribe(broadcast), settings.subscribe(broadcast)];
    },
    stop(): void {
      if (debounce != null) clearTimeout(debounce);
      for (const unsubscribe of unsubscribes) unsubscribe();
      clients.clear();
    },
  };
}
