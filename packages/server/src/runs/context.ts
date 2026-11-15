/**
 * What the run manager holds in memory, and the words its pieces share: a live
 * run, a start that is not a run yet, an engine parked on the human. One
 * context is made per manager (`createRunContext`) and handed to each piece
 * (`runs/start.ts`, `runs/turn.ts`, `runs/stop.ts`, `runs/dispatch.ts`,
 * `runs/steers.ts`, `runs/parked.ts`, `runs/resume.ts`); every piece names the
 * part of it it uses in its own signature.
 */
import { createBackgroundCommands, type BackgroundCommands } from "@vgent/tools";
import type { UIMessage } from "ai";
import type { ChunkHub } from "../chunk-hub.js";
import type { EngineContext, EngineRegistry, EngineRunner } from "../engines/registry.js";
import { ConflictError } from "../errors.js";
import type { createRunManager } from "../runs.js";
import type { ProjectStore } from "../store/projects.js";
import type { SettingsStore } from "../store/settings.js";
import type { ThreadStore } from "../store/threads.js";
import { createThreadLifecycle } from "../thread-lifecycle.js";
import type { Logger, QueuedMessage } from "../types.js";
import { silentLogger } from "../types.js";

/** How long `stop()` waits for a run to wind down before it forces the slot open. */
const DEFAULT_STOP_TIMEOUT_MS = 10_000;

export interface LiveRun {
  hub: ChunkHub;
  abort: AbortController;
  done: Promise<void>;
  stopped: boolean;
  interruptReason?: string;
  /** Set while the engine is streaming, so a 插话 has someone to go to. */
  runner?: EngineRunner;
  acceptedSteers: Set<string>;
  deliveringSteers: Set<string>;
  steerCalls: Set<Promise<void>>;
  completedNormally: boolean;
  /**
   * The turn has written down how it ended — answered, failed, parked on the
   * human — and all that is left of the run is putting the engine away. A stop
   * that lands before this still wins (the ending is not written yet, and is
   * written as 已中断); one that lands after has nothing left to stop.
   */
  recorded?: boolean;
  retired?: boolean;
  /**
   * 停止 aimed at a start that was waiting behind this run's bookkeeping. The
   * turn had already streamed to its end, so it is recorded as it ended — plan
   * saved, steers settled; what the stop still does is hold the queue: the task
   * settles `interrupted` where it would have gone back to `idle`, and nothing
   * is dispatched after it.
   */
  queuePaused?: boolean;
  recordSteer?: (item: QueuedMessage) => Promise<void>;
  flush?: () => Promise<void>;
  /**
   * The assistant message this turn continues — an approval answered, a
   * question card's choices given — as the turn's own reader was seeded with
   * it. A client joining mid-turn is sent it ahead of the chunks
   * (`resume-prelude.ts`). Absent for a turn that starts its own message.
   */
  seed?: UIMessage;
}

/**
 * 停止 arrived before the turn had a run to stop. The message was not sent and
 * nothing of the turn was written; whoever asked for it (the chat POST, the
 * queue dispatcher, 「发送」) gets this instead of a hub. The shutdown cancels
 * such a start too, with its own code (see `stopAll`).
 */
export class TurnStartCancelledError extends ConflictError {
  constructor(message = "回合还没开始就被停止了，这条消息没有发出", code = "turn_start_cancelled") {
    super(message, code);
  }
}

/** Who gave up a start: the user's 停止, or the server going down. */
export type CancelCause = "stop" | "shutdown";

/**
 * A start that is not a run yet. Between a message arriving and its run being
 * registered a turn can wait a long time — behind a fresh worktree's setup (up
 * to ten minutes), the previous turn's bookkeeping, a slow snapshot — and
 * `stop()` has to be able to reach it there. Otherwise 停止 pressed in that
 * window waits the whole wait out, and then records the message and starts an
 * engine only to abort it.
 */
export interface PendingStart {
  /** Fired by `stop()` / `stopAll()`; its reason is the error the start rejects with. */
  readonly abort: AbortController;
  cancelledBy?: CancelCause;
  /**
   * Past the last look — the `running` write is on its way and the run about to
   * be registered. Too late to give up without leaving a half-started turn
   * behind, so it is left alone: the stop queued behind it on the start lock
   * stops the run it registers.
   */
  committed: boolean;
  /** Settles (never rejects) once the start is over, its cancellation cleanup included. */
  done: Promise<void>;
}

/**
 * `work`, unless `signal` fires first — then its reason. `work` itself is left
 * to finish (or fail) unobserved: a worktree's setup is not the turn's to cancel.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      work.catch(() => {});
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      work.catch(() => {});
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Whether `work` settled, either way, within `ms`. Never rejects. */
export async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A runner kept alive between requests because its turn is waiting on the human. */
export type RunHooks = Pick<EngineContext, "takeSteers" | "steerApplied" | "saveTaskState" | "saveHarnessState">;

export interface ParkedEngine {
  hooks: { current: RunHooks };
  runner: EngineRunner;
  /** Its engine's `statelessTurns`: whether the pending answer outlives this process. */
  stateless: boolean;
}

/** What `createRunManager` is given. */
export type RunManagerOptions = Parameters<typeof createRunManager>[0];

/** One lock per thread in `locks`: `work` runs after whatever held it before. */
export const locked = async <T>(locks: Map<string, Promise<void>>, threadId: string, work: () => Promise<T>): Promise<T> => {
  const previous = locks.get(threadId);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(threadId, current);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (locks.get(threadId) === current) locks.delete(threadId);
  }
};

/** The manager's stores, options and in-memory state. */
export interface RunContext {
  options: RunManagerOptions;
  threads: ThreadStore;
  projects: ProjectStore;
  settings: SettingsStore;
  registry: EngineRegistry;
  dataDir: string;
  log: Logger;
  stopTimeoutMs: number;
  /** Set once by `stopAll`; from then on nothing starts. */
  shuttingDown: boolean;
  /** The turns that are running. Told to `keepAwake` on every change, so the machine stays up exactly while one is. */
  runs: Map<string, LiveRun>;
  /** The run whose writes still count for a thread; a run retired by a timed-out stop is no longer it. */
  owners: Map<string, LiveRun>;
  /** Lock: a run's writes to its record, one at a time. */
  writing: Map<string, Promise<void>>;
  /** Lock: serialize only turn startup, not the turn itself or queue writes. */
  starting: Map<string, Promise<void>>;
  /** Lock: one queue dispatch per thread at a time. */
  dispatching: Map<string, Promise<void>>;
  /** Every start that is not a run yet; `stop()` and `stopAll()` cancel these. */
  pendingStarts: Map<string, Set<PendingStart>>;
  /** Cleanup remains visible until the runner can no longer write resume state. */
  finishing: Map<string, Promise<void>>;
  /** Engines whose turn ended waiting on the human; see `createRunContext`. */
  parked: Map<string, ParkedEngine>;
  /** 自动继续 asked for while a host operation held the task; retried when it lets go. */
  deferredRecovery: Set<string>;
  /** 后台命令; see `createRunContext` for the rule. */
  background: BackgroundCommands;
  endBackground: (threadId: string) => Promise<void>;
  lifecycle: ReturnType<typeof createThreadLifecycle>;
}

export function createRunContext(options: RunManagerOptions): RunContext {
  const { threads, projects, settings, registry, dataDir } = options;
  const log = options.log ?? silentLogger;
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  /** The turns that are running. Told to `keepAwake` on every change, so the machine stays up exactly while one is. */
  const runs = new (class extends Map<string, LiveRun> {
    override set(key: string, value: LiveRun) {
      super.set(key, value);
      options.keepAwake?.sync(this.size);
      return this;
    }
    override delete(key: string) {
      const deleted = super.delete(key);
      options.keepAwake?.sync(this.size);
      return deleted;
    }
  })();
  const owners = new Map<string, LiveRun>();
  const writing = new Map<string, Promise<void>>();
  /** Serialize only turn startup, not the turn itself or queue writes. */
  const starting = new Map<string, Promise<void>>();
  const dispatching = new Map<string, Promise<void>>();
  /** Every start that is not a run yet; `stop()` and `stopAll()` cancel these. */
  const pendingStarts = new Map<string, Set<PendingStart>>();
  /** Cleanup remains visible until the runner can no longer write resume state. */
  const finishing = new Map<string, Promise<void>>();
  /**
   * Engines whose turn ended waiting on the human. They are *not* stopped: the
   * harness answers `stop()` on an unfinished turn with a continuation payload
   * addressed to the bridge the same call kills, which is unresumable. The next
   * turn on the thread either continues on this very session (tool message) or
   * destroys it and starts over (new user prompt).
   */
  const parked = new Map<string, ParkedEngine>();
  const deferredRecovery = new Set<string>();
  /**
   * 后台命令: what a turn's `bash` left running with `run_in_background`, keyed
   * by task. They belong to the *logical* turn — the one that may park on an
   * approval or a question and be continued by a later request — so they live
   * here, in the process that outlives every runner, and not in an engine.
   *
   * The rule: a task has background commands only while it has a run or a
   * parked engine. They are ended wherever a turn ends without parking (in
   * `runTurn`: before the ending is written down, and in its `finally` for
   * whatever got past that; and by a stop that gives up on an engine ignoring
   * its abort signal), wherever a parked turn is given up (`releaseParked`, and
   * a new prompt abandoning it in `runTurn`), under every exclusive host
   * operation (`withIdleThread`: archive, delete, reclaim), and all of them in
   * `stopAll`. The commands die with this process too, however it goes: see
   * `createBackgroundCommands`.
   */
  const background = options.background ?? createBackgroundCommands();
  const endBackground = (threadId: string): Promise<void> =>
    background.end(threadId).catch((error: unknown) => log.warn(`停止线程 ${threadId} 的后台命令失败`, error));
  const lifecycle = createThreadLifecycle((id) => {
    if (runs.has(id) || finishing.has(id) || (pendingStarts.get(id)?.size ?? 0) > 0) return "running";
    return parked.has(id) ? "parked" : undefined;
  });
  return {
    options, threads, projects, settings, registry, dataDir, log, stopTimeoutMs,
    shuttingDown: false,
    runs, owners, writing, starting, dispatching, pendingStarts, finishing, parked, deferredRecovery,
    background, endBackground, lifecycle,
  };
}
