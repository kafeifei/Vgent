/**
 * The run manager: every turn of every task goes through here. This file is
 * the manager's surface (`RunManager`) and the wiring of its pieces; the work
 * is in `runs/`.
 *
 * What a turn goes through, and where each step is taken:
 *
 *   待启动 (a `PendingStart` in `pendingStarts`; the record is untouched)
 *     `beginStart` in `runs/start.ts`, for a chat request (`start`), a queued
 *     message (`runQueued` in `runs/dispatch.ts`) or 自动继续 (`runs/resume.ts`).
 *     It waits its turn on the start lock, then for the previous run's
 *     bookkeeping, the worktree and its setup, and goes through the pre-flight
 *     of `startTurnUnlocked` (`runBlock`, the directory, the engine, `readTurn`).
 *       -> 取消: 停止 or the shutdown reached it first (`cancelStarts`, called
 *          from `runs/stop.ts`). Nothing was written; a queued message goes back.
 *       -> 运行中: past its last look it is `committed`, writes `running` and
 *          registers the run in `runs` and `owners`.
 *
 *   运行中 (a `LiveRun` in `runs`, hub open; the record says `running`)
 *     `runTurn` in `runs/turn.ts`: the engine is created, or the parked one is
 *     taken back, and its stream goes into the hub.
 *       -> 结束: the final write of `runTurn` — `idle`, `error`, or `interrupted`
 *          for a turn that did not complete.
 *       -> 挂起: the turn ended on an approval or a question — the same write,
 *          `awaiting-approval` / `awaiting-input`; the engine goes into `parked`
 *          in `runTurn`'s `finally`.
 *       -> 已停止: `stopTurnUnlocked` in `runs/stop.ts` marks the run `stopped`,
 *          aborts it and writes `interrupted` (at shutdown with a
 *          `restartRecovery` intent); `runTurn` then records how far it got.
 *       -> 出错: `runTurn`'s `catch` — `error`, or `interrupted` when a frozen
 *          turn could not be picked up again.
 *       -> 隔离 (`retired`): the engine ignored the stop for `stopTimeoutMs`;
 *          `stopTurnUnlocked` takes the run out of `runs` and whatever it writes
 *          later is dropped (`owns()` in `runTurn`).
 *
 *   收尾 (hub closed, still in `runs`; the engine's cleanup is in `finishing`)
 *     `runTurn`'s `finally`: steers settled, the engine finished or destroyed,
 *     the end-of-turn snapshot taken. Then the run leaves `runs` and the queue
 *     is let look again (`scheduleDispatch`). A start that arrives meanwhile
 *     waits for it; a stop aimed at that start spares it (`spareFinishing`).
 *
 *   挂起 (an engine in `parked`, no run)
 *       -> 运行中: the next start whose history ends in answers continues on
 *          the same engine (`runTurn`).
 *       -> 放弃: a new prompt destroys it (`runTurn`; `startTurnUnlocked` closes
 *          its open calls), 停止 releases it (`stopParked` in `runs/parked.ts`),
 *          and the shutdown suspends, drops or releases it (`stopAll`).
 *
 * Besides turns, a task can be 占用 by a host operation — archive, delete,
 * reclaim, 压缩 (`withIdleThread` / `claimCompaction` below, on
 * `thread-lifecycle.ts`): no start enters until it lets go, and
 * `wakeAfterOperation` then retries a deferred 自动继续 and the queue.
 *
 * Whether a task may run at all is one question with one answer per asker:
 * `runs/eligibility.ts`.
 */
import type { BackgroundCommands } from "@vgent/tools";
import type { UIMessageChunk } from "ai";
import { isChatRequest, type ChatRequest } from "./chat-request.js";
import type { ChunkHub } from "./chunk-hub.js";
import { ConflictError, NotFoundError } from "./errors.js";
import type { EngineRegistry } from "./engines/registry.js";
import type { QueueStore } from "./queue.js";
import type { KeepAwake } from "./keep-awake.js";
import type { ProjectStore } from "./store/projects.js";
import type { SettingsStore } from "./store/settings.js";
import type { ThreadStore } from "./store/threads.js";
import type { ChangeStats, EngineId, Logger, ThreadRecord } from "./types.js";
import { recoverInterruptedThreads } from "./runs/boot-recovery.js";
import { createRunContext, TurnStartCancelledError } from "./runs/context.js";
import { createQueueDispatch } from "./runs/dispatch.js";
import { AUTO_TITLE_MAX_LEN, deriveThreadTitle, marksUnread, withRestoreNote, withRunRecord, withTurnEnd } from "./runs/history.js";
import { createParkedEngines } from "./runs/parked.js";
import { createRecoveryResume } from "./runs/resume.js";
import { createTurnStarts } from "./runs/start.js";
import { createSteerDelivery } from "./runs/steers.js";
import { withPrelude } from "./resume-prelude.js";
import { createTurnStops } from "./runs/stop.js";
import {
  ABANDONED_TURN_TEXT,
  RESTART_INTERRUPT_TEXT,
  RESTART_PENDING_TOOL_TEXT,
  RESUME_FAILED_TEXT,
  STOP_INTERRUPT_TEXT,
  UNEXECUTED_TOOL_TEXT,
  rawErrorText,
} from "./runs/texts.js";
import { closePendingToolParts, withToolInputs } from "./runs/tool-parts.js";
import { createTurnRunner } from "./runs/turn.js";
import { createTurnSnapshots } from "./runs/turn-snapshots.js";

// Moved out, and still exported from here: what a run writes and how it reads a
// history (`runs/texts.ts`, `runs/history.ts`, `runs/tool-parts.ts`), what a new
// process does with the turns the last one left open (`runs/boot-recovery.ts`),
// and the error a cancelled start rejects with (`runs/context.ts`).
export {
  ABANDONED_TURN_TEXT,
  AUTO_TITLE_MAX_LEN,
  closePendingToolParts,
  deriveThreadTitle,
  marksUnread,
  rawErrorText,
  recoverInterruptedThreads,
  RESTART_INTERRUPT_TEXT,
  RESTART_PENDING_TOOL_TEXT,
  RESUME_FAILED_TEXT,
  STOP_INTERRUPT_TEXT,
  TurnStartCancelledError,
  UNEXECUTED_TOOL_TEXT,
  withRestoreNote,
  withRunRecord,
  withToolInputs,
  withTurnEnd,
};

/** What the manager holds right now, for tests: all zero once no turn is in flight or parked. */
export interface RunManagerStats {
  /** Run entries. A run that is only finishing its bookkeeping still counts. */
  runs: number;
  /** Turns parked on the human. */
  parked: number;
  /** Starts that are not yet runs. */
  pendingStarts: number;
  /** 后台命令 still running, over every task. */
  background: number;
}

export interface RunManager {
  /**
   * Start a turn. Rejects with `TurnStartCancelledError` (409) when `stop()`
   * arrives before the turn has a run — the wait behind a worktree's setup
   * included — in which case nothing of it was written.
   *
   * `request` is what a client posted, as `readChatRequest` sorted it: a new
   * user message or answers to the open turn. A bare array is still taken, as
   * the whole-conversation request it used to be (`kind: "history"`). All three
   * are held against the stored history; none of them replaces any of it.
   */
  start(threadId: string, request: ChatRequest | readonly unknown[]): Promise<ChunkHub>;
  /** Claim a persisted crash recovery once, serialized with manual starts and stops. */
  resumeInterrupted(threadId: string): Promise<void>;
  /**
   * 排队「发送」: take one queued message out and run it as a turn, right now.
   * The item goes back to the head of the queue if the turn could not start.
   */
  sendQueued(threadId: string, itemId: string): Promise<void>;
  /**
   * Run the head of a thread's queue if — and only if — the thread is idle,
   * unarchived and has one. Used at boot; after a turn it schedules itself.
   */
  dispatchQueue(threadId: string): Promise<void>;
  /**
   * Push one already-persisted steer toward the active runtime. `false` means
   * it has not accepted it yet; the durable item remains available for a later
   * input boundary or the next turn.
   */
  steer(threadId: string, text: string, itemId: string): Promise<boolean>;
  /** Also cancels a turn that has not become a run yet; see `start`. */
  stop(threadId: string): Promise<void>;
  subscribe(threadId: string, signal?: AbortSignal): ReadableStream<UIMessageChunk> | undefined;
  /**
   * A turn is streaming, or a start is on its way to becoming one — waiting for
   * a worktree's setup, say. Either way the task's working tree and its settings
   * are spoken for: whatever a running turn refuses, a starting one refuses too.
   */
  isRunning(threadId: string): boolean;
  /**
   * Hold a thread still while a background 压缩 summarises its history, in one
   * synchronous step with the checks: refused (409) while a run, a start on its
   * way or a parked engine exists, or another 压缩 holds it. Until the returned
   * release is called any start is refused (`thread_compacting`), the queue is
   * not dispatched and 自动继续 waits.
   */
  claimCompaction(threadId: string): () => void;
  /** Claim before reading state; no start or other host mutation can enter until work settles. */
  withIdleThread<T>(threadId: string, action: string, work: () => Promise<T>): Promise<T>;
  /** Deletion waits for a host operation already in progress before stopping and claiming. */
  waitForIdleOperation(threadId: string): Promise<void>;
  /**
   * Stop every live run and destroy every parked engine. For shutdown. A start
   * not yet committed is cancelled rather than waited for; its message stays
   * for the next launch (see `stopAll`).
   */
  stopAll(options?: { recoverRunning?: boolean }): Promise<void>;
  /** Test seam: how much the manager still holds. */
  stats(): RunManagerStats;
}

export function createRunManager(options: {
  threads: ThreadStore;
  projects: ProjectStore;
  /** 运行模式 and its allowlist, read per turn so a change lands on the next message. */
  settings: SettingsStore;
  registry: EngineRegistry;
  dataDir: string;
  log?: Logger;
  stopTimeoutMs?: number;
  /** Wait for a deferred worktree before setup or any turn can start. */
  whenWorkspaceReady?: (id: string) => Promise<void>;
  /**
   * Wait for the engine's runtime to be in order before a session of it is
   * created: at start-up the app repairs it, and a session that got there first
   * would have the adapter reinstall its own, older CLI. Never rejects.
   */
  whenEngineReady?: (engine: EngineId) => Promise<void>;
  /**
   * The task's diff against its baseline, recomputed for the thread record when
   * a turn ends. Injected because the git plumbing belongs to the app, not here;
   * a rejection is logged and the previous value kept — it never fails a turn.
   */
  changeStats?: (thread: ThreadRecord) => Promise<ChangeStats | undefined>;
  /**
   * The model a turn of this task runs on, from the engine's list: the task's
   * own, or the default when it named none or the list withdrew it. A change is
   * written to the task before the turn starts, so the record says what ran.
   */
  modelFor?: (thread: ThreadRecord) => Promise<string | undefined>;
  /**
   * Where a finished 计划 turn's answer goes. Injected because the plan store
   * belongs to the app, not here; a rejection is logged and the turn stands.
   */
  savePlan?: (threadId: string, content: string) => Promise<void>;
  /**
   * How a turn ended, for whoever keeps the engines' runtimes: a fresh upgrade
   * counts as good once a turn ends well on it, and is rolled back when one
   * dies before producing anything. A stop by the user says nothing either way
   * and is not reported. Never awaited into the turn: a rejection is logged.
   */
  onTurnSettled?: (info: { engine: EngineId; ok: boolean; produced: boolean }) => Promise<void>;
  /** Holds off idle sleep while a turn runs. Absent, nothing does. */
  keepAwake?: KeepAwake;
  /**
   * 排队. Absent leaves the manager without a dispatcher — nothing is ever sent
   * by itself, which is what a test that only drives turns by hand wants.
   */
  queue?: QueueStore;
  /** 后台命令. The manager makes its own; a test hands one in to look inside it. */
  background?: BackgroundCommands;
}): RunManager {
  const ctx = createRunContext(options);
  const { runs, pendingStarts, parked, deferredRecovery, background, endBackground, lifecycle, log } = ctx;

  // The pieces, and what each needs of the others. Two of them call each other
  // around a turn (a turn ends by letting the queue look again; the queue starts
  // turns), so the dispatcher is reached through an arrow that is only called
  // long after everything here exists.
  const deliverSteer = createSteerDelivery(ctx);
  const { checkpointForTurn, recordBaseline, snapshotTurnEnd } = createTurnSnapshots(ctx);
  const { clearContinueFrom, releaseParked, stopParked } = createParkedEngines(ctx);
  const runTurn = createTurnRunner(ctx, {
    deliverSteer,
    clearContinueFrom,
    snapshotTurnEnd,
    scheduleDispatch: (threadId) => scheduleDispatch(threadId),
  });
  const { startTurnUnlocked, beginStart, cancelStarts, spareFinishing, startTurn, keepForNextLaunch } = createTurnStarts(ctx, {
    runTurn,
    checkpointForTurn,
    recordBaseline,
  });
  const { holdQueue, runQueued, dispatchQueue, scheduleDispatch } = createQueueDispatch(ctx, { startTurn });
  const { stop, stopAll } = createTurnStops(ctx, { stopParked, releaseParked, holdQueue, cancelStarts, spareFinishing });
  const resumeInterrupted = createRecoveryResume(ctx, { beginStart, startTurnUnlocked, clearContinueFrom });

  const wakeAfterOperation = (threadId: string): void => {
    if (ctx.shuttingDown) { deferredRecovery.delete(threadId); return; }
    if (deferredRecovery.delete(threadId)) {
      void manager.resumeInterrupted(threadId).catch((error: unknown) => log.warn(`线程 ${threadId} 自动继续失败`, error));
    }
    scheduleDispatch(threadId);
  };


  const manager: RunManager = {
    start: (threadId, input) => {
      const request: ChatRequest = isChatRequest(input) ? input : { kind: "history", messages: input };
      return startTurn(threadId, request, async (cause) => {
        if (cause === "shutdown") await keepForNextLaunch(threadId, request);
      });
    },

    resumeInterrupted,

    async sendQueued(threadId, itemId) {
      const item = await runQueued(threadId, itemId);
      if (item == null) throw new NotFoundError("这条排队消息不存在", "queue_item_not_found");
    },

    dispatchQueue,

    steer: deliverSteer,

    stop,

    subscribe(threadId, signal) {
      // A run entry that is still finalizing counts: the hub replays what it
      // buffered and then closes, which is exactly what a reconnecting client
      // needs. Only "no run at all" is a 204.
      const run = runs.get(threadId);
      if (run == null) return undefined;
      // Joined, not started: the replay has to build the whole message, and
      // says where it ends so the page can apply it in one go.
      return withPrelude(run.hub.subscribe(signal, { markReplayed: true }), run.seed);
    },

    isRunning(threadId) {
      const run = runs.get(threadId);
      return (run != null && !run.hub.closed) || (pendingStarts.get(threadId)?.size ?? 0) > 0;
    },

    claimCompaction(threadId) {
      const release = lifecycle.claim(threadId, "压缩");
      return () => { release(); wakeAfterOperation(threadId); };
    },

    async withIdleThread(threadId, action, work) {
      // The UI already says the turn is over while its final snapshot and
      // resume state are being saved. Wait for that tail, as the next turn
      // does, then claim synchronously against any new start.
      const active = runs.get(threadId);
      if (active?.hub.closed) await active.done.catch(() => {});
      if (ctx.shuttingDown) throw new ConflictError("服务正在退出", "server_stopping");
      const release = lifecycle.claim(threadId, action);
      try {
        // The claim refuses a task with a turn running or parked, so there is
        // nothing left to stop; an archive, a delete or a reclaim just never
        // has to take that on trust.
        await endBackground(threadId);
        return await work();
      } finally {
        release();
        wakeAfterOperation(threadId);
      }
    },

    waitForIdleOperation: lifecycle.wait,

    stopAll,

    stats() {
      return {
        runs: runs.size,
        parked: parked.size,
        pendingStarts: [...pendingStarts.values()].reduce((sum, group) => sum + group.size, 0),
        background: background.running().length,
      };
    },
  };
  return manager;
}
