/**
 * Starting a process that cannot outlive this one.
 *
 * `spawnTied` is `spawn` with a watchdog inside the command's own process
 * group; `guardProcess` puts one next to a process something else started.
 * Either way the host holds a pipe, and what it guards is SIGKILLed when that
 * pipe closes — which it does when the host process is gone, by any means.
 * A host that keeps a registry (`registry.ts`) also has every tie written down
 * for the instance that comes after it.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { rm } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { processRegistryRoot, processTable, recordProcess, recordedGone, recordedProcesses, startedWithin, tidyInstance, type ProcessRecord } from "./registry.js";
import { guardScript, tiedScript } from "./watchdog.js";

/** A process and the pipe that holds it to this one. */
export interface Tie {
  /** The guarded process; for a tied spawn also its process group. `undefined` when it never started. */
  readonly pid: number | undefined;
  /** Ends what is guarded now: the group, as a SIGKILL to it would. Idempotent. */
  cut(): void;
  /**
   * Lets what is guarded outlive this process: the watchdog stands down, and
   * the record — if there is one — is marked kept under `name` for the next
   * instance to decide about. Resolves once the watchdog has been told.
   */
  release(name: string): Promise<void>;
  /** The guarded process is gone (a guard cannot see that itself): stand down and forget it. */
  done(): void;
}

/** A tied command, as `spawn` with `stdio: ["ignore", "pipe", "pipe"]` gives it: output piped, nothing on standard input. */
export type TiedChild = ChildProcessByStdio<null, Readable, Readable>;

export interface TiedSpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** What it is, for the record: `bash`, `sandbox`, `codex`, … */
  kind: string;
  /** Whose it is — for the server, the task. */
  owner?: string;
  /** The watchdog ignores SIGTERM, SIGHUP and SIGINT (see `tiedScript`). */
  immune?: boolean;
  /**
   * Once the command itself has exited: `keep` what it left in its group
   * running and guarded (the default — a server it put in the background still
   * dies with this process), or `kill` it there and then.
   */
  leftovers?: "keep" | "kill";
}

const supported = process.platform !== "win32";

/** A pipe end nobody reads: it must neither throw on a watchdog that is gone nor hold the event loop open. */
function quiet(lifeline: Writable | null | undefined): Writable | undefined {
  if (lifeline == null) return undefined;
  lifeline.on("error", () => {});
  (lifeline as Writable & { unref?: () => void }).unref?.();
  return lifeline;
}

function tell(lifeline: Writable | undefined, word: string): Promise<void> {
  return new Promise((resolve) => {
    if (lifeline == null || lifeline.destroyed || lifeline.writableEnded) return resolve();
    lifeline.write(`${word}\n`, () => resolve());
  });
}

/**
 * `spawn(command, args)` in a process group of its own, tied to this process:
 * the group — and what descends from it — is killed when this process goes
 * away. The child is the command itself, with the pid a plain `spawn` would
 * have given it, its output piped and nothing on its standard input.
 */
export function spawnTied(command: string, args: readonly string[], options: TiedSpawnOptions): { child: TiedChild; tie: Tie } {
  const base = { ...(options.cwd != null ? { cwd: options.cwd } : {}), ...(options.env != null ? { env: options.env } : {}) };
  if (!supported) {
    const child = spawn(command, [...args], { ...base, stdio: ["ignore", "pipe", "pipe"] });
    return { child, tie: { pid: child.pid, cut() {}, release: async () => {}, done() {} } };
  }
  const before = Date.now();
  const piped = spawn("/bin/sh", ["-c", tiedScript({ immune: options.immune === true }), "vgent-tied", command, ...args], {
    ...base,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // The command's standard input is `/dev/null`; the pipe on the child's is the tie's alone. Node closes a
  // child's `stdin` the moment the child exits, and what the command left in its group is still guarded
  // through this pipe then — so it is taken off the child, which is left looking as if it had none.
  const lifeline = quiet(piped.stdin);
  (piped as { stdin: Writable | null }).stdin = null;
  const child = piped as unknown as TiedChild;
  const record: ProcessRecord | undefined =
    child.pid == null
      ? undefined
      : recordProcess({
          pid: child.pid,
          group: true,
          spawned: [before, Date.now()],
          kind: options.kind,
          ...(options.owner != null ? { owner: options.owner } : {}),
        });
  let released = false;
  const cut = (): void => {
    // `end` delivers the word and then closes; should the word be lost, the closed pipe says the same, only slower.
    if (lifeline != null && !lifeline.destroyed && !lifeline.writableEnded) lifeline.end("k\n");
  };
  child.once("error", () => {
    record?.drop();
    cut();
  });
  child.once("exit", () => {
    // The record names the leader, and the leader is gone; what it left behind is the watchdog's.
    record?.drop();
    if (released) return;
    if (options.leftovers === "kill") cut();
    else void tell(lifeline, "s");
  });
  return {
    child,
    tie: {
      pid: child.pid,
      cut,
      async release(name) {
        if (released) return;
        released = true;
        // The record first: a host that dies between the two leaves a kept record of a group its watchdog still ends.
        record?.keep(name);
        await tell(lifeline, "r");
      },
      done() {
        record?.drop();
        cut();
      },
    },
  };
}

export interface GuardOptions {
  /** `group`: `pid` leads a process group, which is what is ended. `tree`: the one process and what descends from it. */
  mode: "group" | "tree";
  kind: string;
  owner?: string;
  /** When it was started, if the caller knows; otherwise the process table is asked. */
  spawned?: readonly [number, number];
}

/**
 * Ties a process this host did not start through `spawnTied` — one a library
 * spawned, or one an earlier instance left running on purpose — to this
 * process. The guard runs in a session of its own, so a signal sent to this
 * process's group does not take it away first.
 */
export function guardProcess(pid: number, options: GuardOptions): Tie {
  if (!supported) return { pid, cut() {}, release: async () => {}, done() {} };
  const guard = spawn("/bin/sh", ["-c", guardScript, "vgent-guard", String(pid), options.mode], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  guard.on("error", () => {});
  guard.unref();
  const lifeline = quiet(guard.stdio[3] as Writable | null);
  let record: ProcessRecord | undefined;
  /** `done` was called: nothing is guarded any more. */
  let over = false;
  let keptAs: string | undefined;
  const write = (spawned: readonly [number, number]): void => {
    if (over) return;
    record = recordProcess({
      pid,
      group: options.mode === "group",
      spawned: [spawned[0], spawned[1]],
      kind: options.kind,
      ...(options.owner != null ? { owner: options.owner } : {}),
    });
    if (keptAs != null) record?.keep(keptAs);
  };
  if (options.spawned != null) write(options.spawned);
  else if (processRegistryRoot() != null) {
    void processTable().then(
      (table) => {
        const row = table.get(pid);
        if (row != null) write([row.started, row.started]);
      },
      () => {},
    );
  }
  const stand = (): void => {
    // `end` delivers the word and then closes: the guard reads `r` before it could read the end of the pipe.
    if (lifeline != null && !lifeline.destroyed && !lifeline.writableEnded) lifeline.end("r\n");
  };
  return {
    pid,
    cut() {
      lifeline?.destroy();
    },
    async release(name) {
      if (over || keptAs != null) return;
      // The record may still be on its way from the process table; `write` keeps it then.
      keptAs = name;
      record?.keep(name);
      await tell(lifeline, "r");
    },
    done() {
      if (over) return;
      over = true;
      record?.drop();
      stand();
    },
  };
}

/**
 * Takes over the processes an earlier instance kept for `owner`: each one that
 * is still the process its record names is tied to this process and recorded
 * as this instance's; the old records go. Without a registry there is nothing
 * to take over.
 */
export async function adoptKeptProcesses(owner: string, kind?: string): Promise<Tie[]> {
  const root = processRegistryRoot();
  if (root == null) return [];
  const kept = (await recordedProcesses(root)).filter(({ entry }) => entry.kept != null && entry.owner === owner && entry.group);
  if (kept.length === 0) return [];
  const table = await processTable();
  const ties: Tie[] = [];
  for (const { path, instance, entry } of kept) {
    const row = table.get(entry.pid);
    if (row != null && startedWithin(row, entry.spawned) && row.pgid === entry.pid) {
      ties.push(guardProcess(entry.pid, { mode: "group", kind: kind ?? entry.kind, owner, spawned: entry.spawned }));
    }
    await rm(path, { force: true }).catch(() => {});
    tidyInstance(root, instance);
  }
  return ties;
}

/** Ends an adopted process group now and resolves once it is gone; false when it would not go. */
export async function endGuarded(tie: Tie, timeoutMs = 3_000): Promise<boolean> {
  if (tie.pid == null) return true;
  const entry = { pid: tie.pid, group: true, spawned: [0, Date.now()] as [number, number], kind: "adopted" };
  // The tie's own guard does the killing: it checks the pid is still the process it was shown.
  tie.cut();
  const gone = await recordedGone(entry, timeoutMs);
  tie.done();
  return gone;
}
