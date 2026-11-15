/**
 * What a host started, written down where its successor finds it.
 *
 * The watchdogs (`watchdog.ts`) end a host's processes when the host goes.
 * This is for what they could not: a process whose watchdog was itself killed,
 * and one that was left running on purpose and is no longer wanted. A host
 * that opened a registry records every process it ties under
 * `<root>/<instance id>/<pid>.json`; the next host of the same root sweeps the
 * directories of instances that are gone.
 *
 * A record names a process by pid *and* start time. Nothing is ever signalled
 * on the pid alone: the process table has to show that pid with a start time
 * inside the moment the record says it was started in, so a pid that was
 * reused since is someone else's and is left alone.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { readFile, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";

/** One process a host started, as its successor reads it. */
export interface ProcessEntry {
  pid: number;
  /** True when the process leads its own process group, which is then what is ended. */
  group: boolean;
  /** Wall-clock milliseconds before and after it was started: its start time lies between them. */
  spawned: [number, number];
  /** What it is: `sandbox`, `bash`, `codex`, … Only for whoever reads the record. */
  kind: string;
  /** Whose it is — for the server, the task. */
  owner?: string;
  /**
   * Set when the host let it outlive itself on purpose (`Tie.release`): the
   * name it was kept under. A sweep asks its caller whether that name is still
   * wanted; every other record of a dead instance is ended.
   */
  kept?: string;
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** `ps`'s state column; a zombie's starts with `Z`. */
  state: string;
  /** Start time, epoch milliseconds, to the second. */
  started: number;
}

const INSTANCE_FILE = "instance.json";

interface InstanceFile {
  pid: number;
  spawned: [number, number];
}

interface ActiveRegistry {
  root: string;
  id: string;
  dir: string;
}

let active: ActiveRegistry | undefined;

/**
 * Starts recording what this process ties, under a new instance directory of
 * `root`. One per process; the server opens it once it owns its data directory.
 */
export function openProcessRegistry(root: string): { id: string; close(): void } {
  if (active != null) throw new Error(`A process registry is already open: ${active.root}`);
  const id = randomUUID();
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const started = Date.now() - Math.ceil(process.uptime() * 1000);
  const instance: InstanceFile = { pid: process.pid, spawned: [started, Date.now()] };
  writeFileSync(join(dir, INSTANCE_FILE), JSON.stringify(instance), { mode: 0o600 });
  const opened: ActiveRegistry = { root, id, dir };
  active = opened;
  return {
    id,
    /** A clean exit: nothing recorded is left, so neither is the directory. A record still there is the next sweep's. */
    close() {
      if (active !== opened) return;
      active = undefined;
      try {
        if (readdirSync(dir).every((name) => name === INSTANCE_FILE)) rmSync(dir, { recursive: true, force: true });
      } catch {
        // The next sweep removes it.
      }
    },
  };
}

/** The root of the registry this process records in, if it opened one. */
export const processRegistryRoot = (): string | undefined => active?.root;

export interface ProcessRecord {
  /** The process is to outlive this host, under `name`. */
  keep(name: string): void;
  /** It is gone, or no longer this host's to end. */
  drop(): void;
}

/** Writes `entry` down. `undefined` when this process keeps no registry. */
export function recordProcess(entry: ProcessEntry): ProcessRecord | undefined {
  const registry = active;
  if (registry == null) return undefined;
  const path = join(registry.dir, `${entry.pid}.json`);
  let dropped = false;
  const write = (value: ProcessEntry, atomic: boolean): void => {
    try {
      if (!atomic) return writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
      const temp = `${path}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
      renameSync(temp, path);
    } catch {
      // A record that cannot be written costs the sweep one process to look for; the watchdog does not depend on it.
    }
  };
  write(entry, false);
  return {
    keep(name) {
      if (!dropped) write({ ...entry, kept: name }, true);
    },
    drop() {
      if (dropped) return;
      dropped = true;
      try {
        rmSync(path, { force: true });
      } catch {
        // A record of a process that is gone names nothing the sweep would end.
      }
    },
  };
}

/** The process table: pid, parent, group, state and start time of everything running. */
export function processTable(): Promise<Map<number, ProcessRow>> {
  return new Promise((resolve, reject) => {
    execFile(
      "/bin/ps",
      ["-axo", "pid=,ppid=,pgid=,stat=,lstart="],
      // One spelling of the start time whatever the machine's locale and zone are.
      { env: { LC_ALL: "C", TZ: "UTC" }, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        if (error != null) return reject(error);
        const table = new Map<number, ProcessRow>();
        for (const line of stdout.split("\n")) {
          const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
          if (match == null) continue;
          const started = Date.parse(`${match[5]} UTC`);
          if (Number.isNaN(started)) continue;
          const pid = Number(match[1]);
          table.set(pid, { pid, ppid: Number(match[2]), pgid: Number(match[3]), state: match[4]!, started });
        }
        resolve(table);
      },
    );
  });
}

/** `ps` reports whole seconds, and a clock can be read a moment before the fork it brackets. */
const SLACK_MS = 1_000;

/** True when `row` is the very process a record with these bounds was written for. */
export function startedWithin(row: ProcessRow, spawned: readonly [number, number]): boolean {
  return row.started >= Math.floor(spawned[0] / 1000) * 1000 - SLACK_MS && row.started <= spawned[1] + SLACK_MS;
}

function isEntry(value: unknown): value is ProcessEntry {
  const entry = value as ProcessEntry | null;
  return (
    typeof entry === "object" && entry !== null &&
    Number.isInteger(entry.pid) && entry.pid > 1 &&
    typeof entry.group === "boolean" &&
    Array.isArray(entry.spawned) && entry.spawned.length === 2 && entry.spawned.every((bound) => Number.isFinite(bound)) &&
    typeof entry.kind === "string" &&
    (entry.owner === undefined || typeof entry.owner === "string") &&
    (entry.kept === undefined || typeof entry.kept === "string")
  );
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

async function listing(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

export interface RecordedProcess {
  /** The record's file. */
  path: string;
  /** The instance directory it is in. */
  instance: string;
  entry: ProcessEntry;
}

/** Every readable record under `root`, of every instance. */
export async function recordedProcesses(root: string): Promise<RecordedProcess[]> {
  const found: RecordedProcess[] = [];
  for (const instance of await listing(root)) {
    for (const name of await listing(join(root, instance))) {
      if (name === INSTANCE_FILE || !name.endsWith(".json")) continue;
      const path = join(root, instance, name);
      const entry = await readJson(path);
      if (isEntry(entry)) found.push({ path, instance, entry });
    }
  }
  return found;
}

function signal(target: number, name: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, name);
    return true;
  } catch (error) {
    // EPERM: it exists and is not ours to signal — which is still "exists".
    return (error as NodeJS.ErrnoException).code === "EPERM" && name === 0;
  }
}

/**
 * Ends the process `entry` names — its group when it leads one, and whatever
 * descends from it elsewhere — if `table` shows it is still that process.
 * False when it is gone or its pid belongs to something else now.
 */
export function endRecorded(entry: ProcessEntry, table: ReadonlyMap<number, ProcessRow>): boolean {
  const row = table.get(entry.pid);
  if (row == null || !startedWithin(row, entry.spawned)) return false;
  // A leader's group id is its pid for as long as it lives; anything else is not what was recorded.
  const group = entry.group && row.pgid === entry.pid;
  const mine = new Set<number>();
  for (const other of table.values()) if (group ? other.pgid === entry.pid : other.pid === entry.pid) mine.add(other.pid);
  const left: ProcessRow[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const other of table.values()) {
      if (mine.has(other.pid) || !mine.has(other.ppid)) continue;
      mine.add(other.pid);
      left.push(other);
      grew = true;
    }
  }
  // Never this process, and never `init`: neither can descend from a recorded one, but a wrong table must not cost either.
  const safe = (pid: number): boolean => pid > 1 && pid !== process.pid;
  for (const other of left) if (safe(other.pid)) signal(other.pid === other.pgid ? -other.pid : other.pid, "SIGKILL");
  if (safe(entry.pid)) signal(group ? -entry.pid : entry.pid, "SIGKILL");
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves true once nothing of `entry` runs any more; false when it is still there after `timeoutMs`. */
export async function recordedGone(entry: ProcessEntry, timeoutMs: number): Promise<boolean> {
  const target = entry.group ? -entry.pid : entry.pid;
  const deadline = Date.now() + timeoutMs;
  for (let round = 0; ; round++) {
    if (!signal(target, 0)) return true;
    // A zombie still answers a signal: what was killed and only waits for its parent to collect it is gone.
    if (round % 10 === 9) {
      const table = await processTable().catch(() => undefined);
      if (table != null) {
        const rest = [...table.values()].filter((row) => (entry.group ? row.pgid === entry.pid : row.pid === entry.pid));
        if (rest.every((row) => row.state.startsWith("Z"))) return true;
      }
    }
    if (Date.now() >= deadline) return false;
    await delay(20);
  }
}

export interface SweepOptions {
  root: string;
  /**
   * Asked for every record a dead instance left *kept*: true while what it was
   * kept for still stands. Records that were not kept are never asked about.
   */
  keep?: (entry: ProcessEntry) => boolean | Promise<boolean>;
  /** How long a killed process is waited for before the sweep moves on. Default 3 s. */
  timeoutMs?: number;
}

export interface SweepResult {
  /** Records whose process was still running and was ended. */
  ended: ProcessEntry[];
  /** Kept records left as they are. */
  kept: ProcessEntry[];
  /** Of `ended`: killed, and still in the process table when the wait ran out. */
  lingering: ProcessEntry[];
}

/**
 * Ends what earlier instances of `root` left running. An instance whose own
 * process is still alive is not touched, nor is the one this process opened;
 * resolves once everything it killed is gone (or `timeoutMs` passed).
 */
export async function sweepProcesses(options: SweepOptions): Promise<SweepResult> {
  const { root } = options;
  const result: SweepResult = { ended: [], kept: [], lingering: [] };
  const instances = (await listing(root)).filter((name) => name !== active?.id || root !== active.root);
  if (instances.length === 0) return result;
  const table = await processTable();
  const waits: Promise<void>[] = [];
  for (const instance of instances) {
    const dir = join(root, instance);
    const owner = (await readJson(join(dir, INSTANCE_FILE))) as InstanceFile | undefined;
    const ownerRow = owner != null && Number.isInteger(owner.pid) ? table.get(owner.pid) : undefined;
    if (owner != null && ownerRow != null && Array.isArray(owner.spawned) && startedWithin(ownerRow, owner.spawned) && !ownerRow.state.startsWith("Z")) {
      continue;
    }
    let remaining = 0;
    for (const name of await listing(dir)) {
      if (name === INSTANCE_FILE) continue;
      const path = join(dir, name);
      const entry = name.endsWith(".json") ? await readJson(path) : undefined;
      if (!isEntry(entry)) {
        // Cut short by the crash, or not ours: it names nothing that can be checked.
        await rm(path, { force: true }).catch(() => {});
        continue;
      }
      if (entry.kept != null && (await options.keep?.(entry)) === true) {
        // Still there to be kept? A record of a process that is gone is only clutter.
        const row = table.get(entry.pid);
        if (row != null && startedWithin(row, entry.spawned)) {
          result.kept.push(entry);
          remaining += 1;
          continue;
        }
        await rm(path, { force: true }).catch(() => {});
        continue;
      }
      if (endRecorded(entry, table)) {
        result.ended.push(entry);
        waits.push(
          recordedGone(entry, options.timeoutMs ?? 3_000).then((gone) => {
            if (!gone) result.lingering.push(entry);
          }),
        );
      }
      await rm(path, { force: true }).catch(() => {});
    }
    if (remaining === 0) {
      await rm(join(dir, INSTANCE_FILE), { force: true }).catch(() => {});
      await rmdir(dir).catch(() => {});
    }
  }
  await Promise.all(waits);
  return result;
}

/**
 * Ends the processes kept for `owner` — a turn that was frozen and is now
 * given up on — whichever instance kept them. Resolves once they are gone.
 */
export async function endKeptProcesses(options: { root: string; owner: string; timeoutMs?: number }): Promise<number> {
  const kept = (await recordedProcesses(options.root)).filter(({ entry }) => entry.kept != null && entry.owner === options.owner);
  if (kept.length === 0) return 0;
  const table = await processTable();
  let ended = 0;
  await Promise.all(
    kept.map(async ({ path, instance, entry }) => {
      if (endRecorded(entry, table)) {
        ended += 1;
        await recordedGone(entry, options.timeoutMs ?? 3_000);
      }
      await rm(path, { force: true }).catch(() => {});
      tidyInstance(options.root, instance);
    }),
  );
  return ended;
}

/** Removes a dead instance's directory once its last record is gone. Never the open one. */
export function tidyInstance(root: string, instance: string): void {
  if (active != null && active.root === root && active.id === instance) return;
  const dir = join(root, instance);
  try {
    if (!readdirSync(dir).every((name) => name === INSTANCE_FILE)) return;
    rmSync(join(dir, INSTANCE_FILE), { force: true });
    rmdirSync(dir);
  } catch {
    // Another record arrived, or the directory is already gone.
  }
}
