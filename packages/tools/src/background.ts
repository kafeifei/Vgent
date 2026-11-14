/**
 * Background commands: `bash` with `run_in_background` starts one here and
 * returns at once, so the agent can keep working while a dev server, a watcher
 * or a long build runs.
 *
 * What keeps this from becoming a source of orphans is who owns them. A command
 * belongs to an *owner* — for the server, the task whose turn started it — and
 * the host ends the owner (`end`) when that turn is over. The registry lives in
 * the host process, not in an engine instance: a turn that pauses for an
 * approval is continued by a later request, and the commands have to still be
 * there, and still be stoppable, when it is.
 *
 * Every command runs in its own process group with a watchdog inside it (see
 * `WATCHED`), so the group dies with the command's shell, on `stop`, on `end`,
 * and when this process itself goes away — including by SIGKILL.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { commandBaseEnv, DEFAULT_MAX_OUTPUT_BYTES, outputLimitNote } from "./local-runner.js";

/** How many background commands one owner may have running at a time. */
export const MAX_BACKGROUND_COMMANDS = 4;

/** Between SIGTERM and SIGKILL. */
const DEFAULT_KILL_GRACE_MS = 1_000;

/**
 * How long, after the shell is gone, its output is still waited for. Normally
 * the sweep closes the pipes at once; something that left the group but kept
 * them open would otherwise hold a turn's end — and a log file — indefinitely.
 */
const SWEEP_WAIT_MS = 500;

/** Finished commands `list` still shows; older ones are forgotten (their logs stay on disk). */
const KEPT_EXITED = 16;

/**
 * What `/bin/sh -c` runs in place of the command itself. `$1` is the command.
 *
 * Standard input is a pipe whose other end this process holds and never writes
 * to. A subshell — the watchdog — blocks reading it, with SIGTERM ignored, and
 * SIGKILLs its own process group the moment the pipe closes. The pipe closes
 * when the host closes it (the shell exited, or the grace period after SIGTERM
 * ran out) and when the host process is gone, however it went. The group is
 * killed from inside, so its id cannot have been reused for something else.
 *
 * The command's shell then replaces this one (`exec`): it is the group leader,
 * with default signal handling, `/dev/null` on standard input and no extra
 * descriptor.
 */
const WATCHED = [
  "exec 3<&0 </dev/null",
  // Ignored before the fork, so no signal can reach the watchdog ahead of its own `trap`.
  "trap '' TERM HUP INT",
  "( read -r _ <&3; kill -KILL 0 ) >/dev/null 2>&1 &",
  "trap - TERM HUP INT",
  "exec 3<&-",
  'exec /bin/sh -c "$1"',
].join("\n");

export interface BackgroundCommandInfo {
  id: string;
  command: string;
  /** The command's shell, which is also its process group. */
  pid: number;
  status: "running" | "exited";
  /** Set once exited; `128 + signal` when a signal ended it. */
  exitCode?: number;
  startedAt: string;
  endedAt?: string;
  /** Where its output is being written. They grow while it runs. */
  outputFiles: { stdout: string; stderr: string };
  /** Why it ended, when that was not its own doing. */
  note?: string;
}

export interface BackgroundStartOptions {
  command: string;
  cwd: string;
  /** Directory the two log files go in. */
  outputDir: string;
  env?: Record<string, string>;
  /** Checked right before the command is started. */
  abortSignal?: AbortSignal;
}

/** One owner's view: what a tool set is handed. */
export interface BackgroundScope {
  start(options: BackgroundStartOptions): Promise<BackgroundCommandInfo>;
  list(): BackgroundCommandInfo[];
  /** SIGTERM to the group, SIGKILL after the grace period; resolves once it is gone. */
  stop(id: string): Promise<BackgroundCommandInfo>;
}

export interface BackgroundCommands {
  /** Always the owner's *current* commands: a scope stays valid across `end`. */
  scope(owner: string): BackgroundScope;
  /** Stop everything the owner started and forget it. A start still on its way is refused. */
  end(owner: string): Promise<void>;
  endAll(): Promise<void>;
  /** Process groups still running, for stats and tests. */
  running(owner?: string): number[];
}

export interface BackgroundCommandsOptions {
  /** Defaults to {@link MAX_BACKGROUND_COMMANDS}. */
  maxRunning?: number;
  /** Per stream; defaults to 64 MiB, like a foreground command. */
  maxOutputBytes?: number;
  killGraceMs?: number;
}

interface Entry {
  id: string;
  command: string;
  child: ChildProcess;
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  note?: string;
  outputFiles: { stdout: string; stderr: string };
  killTimer?: NodeJS.Timeout;
  /**
   * Settles once the shell has exited, what it left in its group has been
   * swept, and its logs are written: after it, this process touches neither the
   * command nor its files, so the output directory can be removed.
   */
  gone: Promise<void>;
}

interface OwnerState {
  entries: Entry[];
  /** Set by `end`: a start that was waiting on the disk must not go ahead. */
  over: boolean;
}

/** Passes on at most `limit` bytes, swallows the rest, and reports the first byte past it. */
function capped(limit: number, onExceeded: () => void): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const room = limit - seen;
      seen += chunk.length;
      if (seen > limit) onExceeded();
      callback(null, room <= 0 ? undefined : room >= chunk.length ? chunk : chunk.subarray(0, room));
    },
  });
}

const describe = (entry: Entry): BackgroundCommandInfo => ({
  id: entry.id,
  command: entry.command,
  pid: entry.child.pid!,
  status: entry.endedAt == null ? "running" : "exited",
  ...(entry.exitCode != null ? { exitCode: entry.exitCode } : {}),
  startedAt: entry.startedAt,
  ...(entry.endedAt != null ? { endedAt: entry.endedAt } : {}),
  outputFiles: entry.outputFiles,
  ...(entry.note != null ? { note: entry.note } : {}),
});

export function createBackgroundCommands(options: BackgroundCommandsOptions = {}): BackgroundCommands {
  const maxRunning = options.maxRunning ?? MAX_BACKGROUND_COMMANDS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const owners = new Map<string, OwnerState>();
  /** Every command whose shell has not exited, whoever owns it. */
  const live = new Set<Entry>();

  const signalGroup = (entry: Entry, signal: NodeJS.Signals): void => {
    // Only while the shell is alive: its pid is the group's id, and stays taken until it exits.
    if (entry.endedAt != null || entry.child.pid == null) return;
    try {
      process.kill(-entry.child.pid, signal);
    } catch {
      // Already gone.
    }
  };

  /** Closing the pipe is what tells the watchdog to SIGKILL the group. */
  const sweep = (entry: Entry): void => {
    entry.child.stdin?.destroy();
  };

  // A process that exits without `end` having run — an uncaught exception, a
  // `process.exit` — still takes its commands with it. Nothing asynchronous can
  // run here; the closed pipes do the same a moment later, and are all there is
  // when the process is killed outright.
  const onProcessExit = (): void => {
    for (const entry of live) signalGroup(entry, "SIGKILL");
  };

  /**
   * `gone`, but never longer than a command can take to die and be written
   * down. A process the kernel will not let go of must not hold a turn's end —
   * or the model's `stop` — forever; it has been sent SIGKILL, which is all
   * there is to do.
   */
  const patience = killGraceMs + SWEEP_WAIT_MS + 2_000;
  const withinPatience = (gone: Promise<void>): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, patience);
      void gone.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });

  const terminate = (entry: Entry, note: string): Promise<void> => {
    if (entry.endedAt != null || entry.killTimer != null) return withinPatience(entry.gone);
    entry.note = note;
    signalGroup(entry, "SIGTERM");
    entry.killTimer = setTimeout(() => {
      sweep(entry);
      signalGroup(entry, "SIGKILL");
    }, killGraceMs);
    // Never what keeps the process alive: if it exits first, the exit hook does the same at once.
    entry.killTimer.unref();
    return withinPatience(entry.gone);
  };

  const start = async (owner: string, request: BackgroundStartOptions): Promise<BackgroundCommandInfo> => {
    let state = owners.get(owner);
    if (state == null) {
      state = { entries: [], over: false };
      owners.set(owner, state);
    }
    await mkdir(request.outputDir, { recursive: true, mode: 0o700 });
    // From the checks to the registration nothing is awaited, so neither a
    // second start nor `end` can come in between.
    request.abortSignal?.throwIfAborted();
    if (state.over) throw new Error("The turn that asked for this background command is over; it was not started.");
    const running = state.entries.filter((entry) => entry.endedAt == null);
    if (running.length >= maxRunning) {
      throw new Error(
        `${maxRunning} background commands are already running (${running.map((entry) => entry.id).join(", ")}). ` +
          "Stop one with the background tool before starting another.",
      );
    }

    const id = `bg-${randomUUID().slice(0, 8)}`;
    const outputFiles = { stdout: join(request.outputDir, `${id}.stdout.log`), stderr: join(request.outputDir, `${id}.stderr.log`) };
    const child = spawn("/bin/sh", ["-c", WATCHED, "vgent-background", request.command], {
      cwd: request.cwd,
      env: { ...commandBaseEnv(), ...request.env },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settle!: () => void;
    const entry: Entry = {
      id,
      command: request.command,
      child,
      startedAt: new Date().toISOString(),
      outputFiles,
      gone: new Promise<void>((resolve) => {
        settle = resolve;
      }),
    };
    state.entries.push(entry);
    if (live.size === 0) process.on("exit", onProcessExit);
    live.add(entry);

    // A command that cannot save its output is stopped, like one that prints too much.
    const failed = (error: unknown): void => {
      void terminate(entry, `[Saving the output failed (${error instanceof Error ? error.message : String(error)}); the command was terminated.]`);
    };
    const limited = (): void => {
      void terminate(entry, outputLimitNote(maxOutputBytes));
    };
    /** Set when the output is let go of rather than read to its end. */
    let abandoned = false;
    const save = (source: Readable, path: string): Promise<void> =>
      pipeline(source, capped(maxOutputBytes, limited), createWriteStream(path, { mode: 0o600 })).catch((error: unknown) => {
        if (!abandoned) failed(error);
      });
    child.stdin!.on("error", () => {});
    // Both logs complete on disk, and then the note where the agent will look for it: at the end of the log it reads.
    const written = Promise.all([save(child.stdout!, outputFiles.stdout), save(child.stderr!, outputFiles.stderr)])
      .then(() => (entry.note == null ? undefined : appendFile(outputFiles.stderr, `\n${entry.note}\n`)))
      .catch(() => {});

    const ended = (exitCode: number): void => {
      if (entry.endedAt != null) return;
      entry.endedAt = new Date().toISOString();
      entry.exitCode = exitCode;
      clearTimeout(entry.killTimer);
      live.delete(entry);
      if (live.size === 0) process.off("exit", onProcessExit);
      // Whatever the shell left behind in its group goes with it, and with that the pipes close.
      sweep(entry);
      const giveUp = setTimeout(() => {
        abandoned = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, SWEEP_WAIT_MS);
      void written.then(() => {
        clearTimeout(giveUp);
        settle();
      });
      const exited = state.entries.filter((other) => other.endedAt != null);
      for (const old of exited.slice(0, Math.max(0, exited.length - KEPT_EXITED))) state.entries.splice(state.entries.indexOf(old), 1);
    };
    child.once("exit", (code, signal) => ended(code ?? 128 + (signal != null ? (constants.signals[signal] ?? 0) : 0)));

    await new Promise<void>((resolve, reject) => {
      // Never started (a missing working directory, say): there is no command to list.
      const refused = (error: Error): void => {
        state.entries.splice(state.entries.indexOf(entry), 1);
        entry.endedAt = new Date().toISOString();
        clearTimeout(entry.killTimer);
        live.delete(entry);
        if (live.size === 0) process.off("exit", onProcessExit);
        settle();
        reject(error);
      };
      child.once("error", refused);
      child.once("spawn", () => {
        child.off("error", refused);
        child.on("error", () => {});
        resolve();
      });
    });
    return describe(entry);
  };

  const end = async (owner: string): Promise<void> => {
    const state = owners.get(owner);
    if (state == null) return;
    owners.delete(owner);
    state.over = true;
    await Promise.all(state.entries.map((entry) => terminate(entry, "[Stopped: the turn that started this command ended.]")));
  };

  return {
    scope: (owner) => ({
      start: (request) => start(owner, request),
      list: () => (owners.get(owner)?.entries ?? []).map(describe),
      stop: async (id) => {
        const entries = owners.get(owner)?.entries ?? [];
        const entry = entries.find((candidate) => candidate.id === id);
        if (entry == null) {
          const known = entries.map((candidate) => candidate.id);
          throw new Error(`No background command ${JSON.stringify(id)} in this turn.${known.length > 0 ? ` Known: ${known.join(", ")}.` : ""}`);
        }
        await terminate(entry, "[Stopped by the background tool.]");
        return describe(entry);
      },
    }),
    end,
    endAll: async () => {
      await Promise.all([...owners.keys()].map(end));
    },
    running: (owner) =>
      [...live].filter((entry) => owner == null || owners.get(owner)?.entries.includes(entry) === true).map((entry) => entry.child.pid!),
  };
}
