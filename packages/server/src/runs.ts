import { classifyFailure } from "@vgent/engine";
import { createBackgroundCommands, type BackgroundCommands } from "@vgent/tools";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getHarnessErrorMessage } from "@ai-sdk/harness/agent";
import {
  convertToModelMessages,
  isToolUIPart,
  readUIMessageStream,
  safeValidateUIMessages,
  toUIMessageStream,
  type DynamicToolUIPart,
  type FileUIPart,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
  type ToolUIPart,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { prepareAttachments } from "./attachments.js";
import { createAfterCheckpoint, createCheckpoint, deleteCheckpoints, pinBaseline } from "./checkpoints.js";
import { answerOpenTurn, answersIn, isChatRequest, type ChatRequest } from "./chat-request.js";
import type { ChunkHub } from "./chunk-hub.js";
import { createChunkHub } from "./chunk-hub.js";
import { BadRequestError, ConflictError, NotFoundError, TurnResumeFailedError, VgentServerError } from "./errors.js";
import { effectivePermission } from "./engines/capabilities.js";
import type { EngineContext, EngineRegistry, EngineRunner } from "./engines/registry.js";
import { statelessEngines } from "./engines/registry.js";
import type { QueueStore } from "./queue.js";
import { forkNote } from "./fork.js";
import { projectOfThread } from "./no-project.js";
import { restoreNote } from "./restore.js";
import type { KeepAwake } from "./keep-awake.js";
import { pendingHumanStatus, restartNote, RESTART_RESUME_TEXT } from "./restart.js";
import { compactionChunk, isCompactionPart } from "./compaction.js";
import { expandSteers, steerChunk, withoutPromotedSteers } from "./steer.js";
import { sinceCompaction } from "./compact.js";
import { addUsageInfo, toUsageInfo } from "./message-usage.js";
import type { ProjectStore } from "./store/projects.js";
import type { SettingsStore } from "./store/settings.js";
import { DEFAULT_THREAD_TITLE, type ThreadStore, type ThreadPatch } from "./store/threads.js";
import type {
  ChangeStats,
  EngineId,
  Logger,
  MessageCheckpoint,
  QueuedMessage,
  ThreadMessageMetadata,
  ThreadRecord,
  ThreadStatus,
  TurnEnd,
  UsageInfo,
} from "./types.js";
import { silentLogger } from "./types.js";
import { whenSetupSettled } from "./worktree-setup.js";
import { exists } from "./workspace.js";
import { reclaimMissingWorktree } from "./workspace-lifecycle.js";
import { createThreadLifecycle } from "./thread-lifecycle.js";

/** Mid-turn persists are at least this far apart; the final one always lands. */
const PERSIST_INTERVAL_MS = 1000;

/** How long `stop()` waits for a run to wind down before it forces the slot open. */
const DEFAULT_STOP_TIMEOUT_MS = 10_000;

/** Cap on the raw error text persisted to a thread record. */
const RAW_ERROR_TEXT_MAX_LEN = 2000;

/** A 每回合快照 slower than this is worth a line in the log, but never skipped. */
const SLOW_CHECKPOINT_MS = 5_000;

/**
 * 未读: what a turn settling into one of these means is「它自己停下了，你还没
 * 看过」—— done, failed, or parked on the human. `interrupted` is not among
 * them: the user pressed 停止, so there is nothing to call them back for.
 */
const UNREAD_STATUSES: readonly ThreadStatus[] = ["idle", "error", "awaiting-approval", "awaiting-input"];

/** Whether a turn that ended in `status` leaves the task 未读. */
export const marksUnread = (status: ThreadStatus): boolean => UNREAD_STATUSES.includes(status);

/**
 * The unmasked error text for a thread record. `getHarnessErrorMessage`
 * (used as `toUIMessageStream`'s `onError`) produces a client-safe string —
 * right for the SSE stream, but the thread record is local single-user data,
 * so it keeps the real message for debugging and later display.
 */
export function rawErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // The SDK wraps a dropped connection as "Failed to process successful
  // response", which says nothing; what happened is at the bottom of the
  // `cause` chain ("other side closed", "terminated").
  let root: unknown = error;
  for (let depth = 0; depth < 5 && root instanceof Error && root.cause != null; depth += 1) root = root.cause;
  const why = root !== error && root instanceof Error ? root.message.trim() : "";
  const full = why !== "" && !text.includes(why) ? `${text.trim()}（${why}）` : text.trim();
  return full.slice(0, RAW_ERROR_TEXT_MAX_LEN);
}

/** Whether an engine counted anything at all — a Codex bridge's `finish` can carry all zeros. */
const counted = (usage: UsageInfo): boolean => (usage.inputTokens ?? 0) > 0 || (usage.outputTokens ?? 0) > 0;

/** Cap on an auto-derived thread title. */
export const AUTO_TITLE_MAX_LEN = 60;

/**
 * The first line of the first user message, for a thread still carrying the
 * default title. Returns undefined when there is nothing usable to name it
 * with, so the placeholder stays.
 */
export function deriveThreadTitle(messages: readonly UIMessage[]): string | undefined {
  const first = messages.find((message) => message.role === "user");
  if (first == null) return undefined;
  const text = first.parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
  const line = text
    .split("\n")
    .find((candidate) => candidate.trim().length > 0)
    ?.trim();
  if (line == null || line.length === 0) return undefined;
  return line.slice(0, AUTO_TITLE_MAX_LEN);
}

export const RESTART_INTERRUPT_TEXT = "服务已重启";
export const RESTART_PENDING_TOOL_TEXT = "服务意外退出，工具结果未确认；继续前请先核实实际执行状态，不要直接重放";
/** A turn that was frozen for the restart but could not be picked up again. */
export const RESUME_FAILED_TEXT = "服务重启后未能恢复这一轮，请重新发送";
export const STOP_INTERRUPT_TEXT = "已停止";
export const ABANDONED_TURN_TEXT = "该轮已被新的提问取代";
/** A call the engine started announcing but never ran — the turn ended first. */
export const UNEXECUTED_TOOL_TEXT = "未执行";

/**
 * `messages` with `end` recorded on the last user message — the one whose turn
 * just ended — or, with `undefined`, cleared from it. See `TurnEnd`.
 */
export function withTurnEnd(messages: readonly UIMessage[], end: TurnEnd | undefined): UIMessage[] {
  const index = messages.findLastIndex((message) => message.role === "user");
  if (index < 0) return [...messages];
  const message = messages[index]!;
  const { turnEnd: previous, ...rest } = (message.metadata as ThreadMessageMetadata | undefined) ?? {};
  if (end == null && previous == null) return [...messages];
  const next = [...messages];
  next[index] = { ...message, metadata: end == null ? rest : { ...rest, turnEnd: end } };
  return next;
}

export function withRunRecord(messages: readonly UIMessage[], run: NonNullable<ThreadMessageMetadata["run"]>): UIMessage[] {
  const index = messages.findLastIndex((message) => message.role === "user");
  if (index < 0) return [...messages];
  return messages.map((message, i) => (i === index ? { ...message, metadata: { ...(message.metadata as object), run } } : message));
}

type AnyToolUIPart = ToolUIPart | DynamicToolUIPart;

/** A half-streamed tool part lifted out of a continuation seed, and where it sat. */
interface DroppedToolPart {
  /** Its index in the *stripped* part list, so putting it back restores its place. */
  index: number;
  part: AnyToolUIPart;
}

interface LiveRun {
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
type CancelCause = "stop" | "shutdown";

/**
 * A start that is not a run yet. Between a message arriving and its run being
 * registered a turn can wait a long time — behind a fresh worktree's setup (up
 * to ten minutes), the previous turn's bookkeeping, a slow snapshot — and
 * `stop()` has to be able to reach it there. Otherwise 停止 pressed in that
 * window waits the whole wait out, and then records the message and starts an
 * engine only to abort it.
 */
interface PendingStart {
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
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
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
async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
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
type RunHooks = Pick<EngineContext, "takeSteers" | "steerApplied" | "saveTaskState" | "saveHarnessState">;

interface ParkedEngine {
  hooks: { current: RunHooks };
  runner: EngineRunner;
  /** Its engine's `statelessTurns`: whether the pending answer outlives this process. */
  stateless: boolean;
}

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
  const { threads, projects, settings, registry, dataDir } = options;

  /** Fire-and-forget: the runtime keeper's bookkeeping must never hold up or fail a turn. */
  const reportTurn = (engine: EngineId, ok: boolean, assistant: UIMessage | undefined): void => {
    const produced = (assistant?.parts.length ?? 0) > 0;
    void options
      .onTurnSettled?.({ engine, ok, produced })
      .catch((error: unknown) => (options.log ?? silentLogger).warn(`回报 ${engine} 的运行结果失败`, error));
  };
  const log = options.log ?? silentLogger;
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  let shuttingDown = false;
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
  const locked = async <T>(locks: Map<string, Promise<void>>, threadId: string, work: () => Promise<T>): Promise<T> => {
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
  /** Submit one durable steer at most once while this run is live. */
  const deliverSteer = async (threadId: string, text: string, itemId: string): Promise<boolean> => {
    const run = runs.get(threadId);
    const runner = run?.runner;
    if (run == null || run.stopped || run.hub.closed || runner?.steer == null || run.deliveringSteers.has(itemId)) return false;
    run.deliveringSteers.add(itemId);
    const call = (async () => {
      const item = await options.queue?.beginDelivery(threadId, itemId);
      if (!item) { run.deliveringSteers.delete(itemId); return; }
      try {
        // Save the original identity before any asynchronous runtime acceptance.
        await run.recordSteer?.(item);
        if (run.stopped || run.retired) return;
        await runner.steer!(text, itemId);
        if (run.retired || owners.get(threadId) !== run) return;
        await options.queue?.markAccepted(threadId, itemId, true);
        run.acceptedSteers.add(itemId);
      } catch (error) {
        log.warn(`线程 ${threadId} 的引导没能送进当前回合，保留待发送消息`, error);
      } finally {
        if (!run.retired && owners.get(threadId) === run && !run.acceptedSteers.has(itemId))
          await options.queue?.markAccepted(threadId, itemId, false);
        run.deliveringSteers.delete(itemId);
      }
    })();
    run.steerCalls.add(call);
    await call.finally(() => run.steerCalls.delete(call));
    return run.acceptedSteers.has(itemId);
  };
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

  /**
   * The 计划文档 a finished Plan turn leaves behind: the assistant message's text
   * parts, joined. Never throws, and an empty answer overwrites nothing.
   */
  const savePlanFrom = async (threadId: string, assistant: UIMessage | undefined): Promise<void> => {
    if (options.savePlan == null || assistant == null) return;
    // Only the text *after* the last tool call. Everything before it is the
    // agent narrating its research ("我先看一下 …"), and gluing that to the
    // plan gives the user a document whose first line is not part of the plan.
    const lastNonText = assistant.parts.findLastIndex((part) => part.type !== "text");
    const content = assistant.parts
      .slice(lastNonText + 1)
      .map((part) => (part as { text: string }).text)
      .join("\n\n")
      .trim();
    // The turn ended on a tool call, so it produced no plan; the previous one stands.
    if (content === "") return;
    await options.savePlan(threadId, content).catch((error: unknown) => log.warn(`保存线程 ${threadId} 的计划文档失败`, error));
  };

  /** Never throws: a diff we could not count must not turn a good turn into a failed one. */
  const measureChanges = async (thread: ThreadRecord): Promise<ChangeStats | undefined> => {
    if (options.changeStats == null) return undefined;
    try {
      return await options.changeStats(thread);
    } catch (error) {
      log.warn(`统计线程 ${thread.id} 的改动失败`, error);
      return undefined;
    }
  };

  /**
   * Fold one message into a history: in place of the one with its id, or at the
   * end. The turn's own assistant message goes in this way as it grows, and so
   * does the user message that starts a turn (see `readTurn` for which of those
   * a client may send).
   */
  const mergeIncoming = (stored: UIMessage[], incoming: UIMessage[]): UIMessage[] => {
    const last = incoming.at(-1);
    if (last == null) return stored;
    const position = stored.findIndex((message) => message.id === last.id);
    if (position >= 0) {
      const next = [...stored];
      next[position] = last;
      return next;
    }
    return [...stored, last];
  };

  /** The one message a request can add as a prompt, unchecked; nothing for answers. */
  const promptCandidate = (request: ChatRequest): unknown =>
    request.kind === "prompt" ? request.message : request.kind === "history" && Array.isArray(request.messages) ? request.messages.at(-1) : undefined;

  /**
   * What a request adds to the record, decided against the record itself: the
   * user message that starts a new turn, or the stored history with the open
   * turn's answers applied.
   *
   * New prompt or continuation is the request's to say and the record's to
   * confirm. `message` is a prompt and has to be a user message; `answers`
   * continue the open turn; a `messages` array says it with the role of its last
   * message, as it always did — and every message before that one is validated,
   * as before, and otherwise not read.
   *
   * What a client cannot do is rewrite what the record holds. A prompt whose id
   * is already in the history is refused unless it is the very last message — a
   * question nothing has answered yet, sent again. Answers go through
   * `answerOpenTurn`: only onto calls of the last assistant message that are
   * waiting for them, never as that message's replacement. `host` is for the
   * messages this server makes itself (a queued message, 自动继续), which may
   * take the place of their own earlier copy wherever it sits.
   */
  const readTurn = async (
    thread: ThreadRecord,
    request: ChatRequest,
    host: boolean,
  ): Promise<{ prompt: UIMessage } | { continued: UIMessage[] }> => {
    const continueWith = async (answers: Parameters<typeof answerOpenTurn>[1], whole = false): Promise<{ continued: UIMessage[] }> => {
      const continued = answerOpenTurn(thread.messages, answers, { whole });
      // The answered message is the record's own plus what the client gave;
      // it is checked the way the copy a client used to post was.
      const answered = withToolInputs(continued.slice(-1));
      const checked = await safeValidateUIMessages({ messages: answered });
      if (!checked.success) {
        log.warn(`线程 ${thread.id} 的回答未通过校验`, checked.error);
        throw new BadRequestError(`消息格式不合法${await locateInvalid(answered)}`, "invalid_messages");
      }
      return { continued };
    };
    if (request.kind === "answers") return continueWith(request.answers);

    const posted = request.kind === "prompt" ? [request.message] : request.messages;
    const repaired = Array.isArray(posted) ? withToolInputs(posted as UIMessage[]) : posted;
    const result = await safeValidateUIMessages({ messages: repaired });
    if (!result.success) {
      // The SDK's message carries the whole history as JSON — for the log, not the user.
      log.warn(`线程 ${thread.id} 的消息未通过校验`, result.error);
      throw new BadRequestError(`消息格式不合法${await locateInvalid(repaired)}`, "invalid_messages");
    }
    const last = result.data.at(-1);
    if (last == null) throw new BadRequestError("消息为空", "invalid_messages");
    if (last.role === "assistant" && request.kind === "history") return continueWith(answersIn(last), true);
    if (last.role !== "user") throw new BadRequestError("新消息必须是用户消息", "invalid_messages");
    const position = thread.messages.findIndex((message) => message.id === last.id);
    const unanswered = position === thread.messages.length - 1 && thread.messages[position]?.role === "user";
    if (!host && position >= 0 && !unanswered) {
      throw new ConflictError("这条消息已经在对话里了，不能再发一次", "message_exists");
    }
    return { prompt: last };
  };

  /**
   * 每回合开始前的工作目录快照, stamped onto the user message that starts the
   * turn so 「恢复到此处」 knows where to go back to.
   *
   * Only a turn a *new user message* starts gets one, so only such a turn asks:
   * an approval answer or a question reply continues the turn whose checkpoint
   * already describes the tree it began from. `undefined` — never a throw — for
   * a directory that is not a git repo, or a snapshot that failed.
   *
   * It takes the snapshot and nothing more: the task's 基线 is pinned by the
   * caller (`recordBaseline`) once the start's `running` write has landed. A
   * start that 停止 cancels, or that fails after its snapshot, leaves a ref
   * nothing points at; a baseline recorded for it would stay the task's, and
   * whatever the user then changed by hand before sending again would count as
   * the task's work.
   */
  const checkpointForTurn = async (thread: ThreadRecord): Promise<{ checkpoint: MessageCheckpoint; repoPath: string } | undefined> => {
    const project = await projectOfThread(projects, dataDir, thread).catch(() => undefined);
    if (project == null) return undefined;
    const repoPath = thread.workspace?.path ?? project.repoPath;
    const startedAt = Date.now();
    const taken = await createCheckpoint({ repoPath, threadId: thread.id, log });
    const elapsed = Date.now() - startedAt;
    if (elapsed >= SLOW_CHECKPOINT_MS) log.warn(`线程 ${thread.id} 的回合快照耗时 ${elapsed}ms`);
    return taken == null ? undefined : { checkpoint: { ...taken, at: new Date().toISOString() }, repoPath };
  };

  /**
   * 任务基线 of a task running in the user's own checkout: the snapshot its very
   * first turn started from, pinned under a ref of its own. Everything 改动 and
   * 提交 look at is measured against it, so the work the user already had lying
   * around uncommitted is never counted as the task's — and never committed
   * under its name. A worktree task has `workspace.baseCommit` for that.
   *
   * On the record rather than on the message: `/compact` replaces the messages,
   * and losing the baseline with them would put the task back on HEAD.
   *
   * Returns the record as it now stands — the turn measures its changes against
   * it — and never throws: a baseline that could not be pinned leaves it as it was.
   */
  const recordBaseline = async (thread: ThreadRecord, repoPath: string, commit: string): Promise<ThreadRecord> => {
    if (thread.workspace != null || thread.baselineCommit != null) return thread;
    const pinned = await pinBaseline({ repoPath, threadId: thread.id, commit, log });
    if (pinned == null) return thread;
    return threads.update(thread.id, { baselineCommit: pinned }).catch((error: unknown) => {
      log.warn(`线程 ${thread.id} 的任务基线没能记下`, error);
      return thread;
    });
  };

  /** The user message that starts a turn, with the turn's checkpoint stamped onto it. */
  const withCheckpoint = (prompt: UIMessage, checkpoint: MessageCheckpoint | undefined): UIMessage => {
    if (checkpoint == null) return prompt;
    const metadata: ThreadMessageMetadata = { ...(prompt.metadata as ThreadMessageMetadata | undefined), checkpoint };
    return { ...prompt, metadata };
  };

  /** The user message one turn hangs off: the last one carrying a 每回合快照. */
  const turnMessageIndex = (messages: readonly UIMessage[], before = messages.length): number => {
    for (let i = Math.min(before, messages.length) - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message?.role === "user" && (message.metadata as ThreadMessageMetadata | undefined)?.checkpoint != null) return i;
    }
    return -1;
  };

  /** `messages` with `patch` merged into the metadata of message `index`. */
  const stampMetadata = (messages: readonly UIMessage[], index: number, patch: ThreadMessageMetadata): UIMessage[] => {
    const message = messages[index]!;
    const next = [...messages];
    next[index] = { ...message, metadata: { ...(message.metadata as ThreadMessageMetadata | undefined), ...patch } };
    return next;
  };

  /**
   * A previous turn that never got its own after-snapshot — the process died on
   * it, or it was abandoned while parked on an approval — borrows this turn's
   * before-snapshot as its end state. It is the tree the user is looking at as
   * they send the next message, so it is the truest answer left; the edits they
   * made in between ride along with that turn, the same imprecision a turn that
   * ends normally already has.
   */
  const withAfterFallback = (messages: readonly UIMessage[], checkpoint: MessageCheckpoint | undefined): UIMessage[] => {
    if (checkpoint == null) return [...messages];
    const index = turnMessageIndex(messages, messages.length - 1);
    if (index < 0) return [...messages];
    const metadata = messages[index]!.metadata as ThreadMessageMetadata | undefined;
    if (metadata?.checkpointAfter != null) return [...messages];
    return stampMetadata(messages, index, { checkpointAfter: checkpoint });
  };

  /**
   * 回合结束后的快照, taken once the turn is really over and the engine is put
   * away. Deliberately *after* the status update the user is watching for — the
   * task reads 空闲 the moment it is — and before `scheduleDispatch`, so the
   * next queued turn starts from a tree this one has already been measured
   * against. Never throws: a snapshot we could not take only costs that turn its
   * file list.
   */
  const snapshotTurnEnd = async (threadId: string): Promise<void> => {
    const record = await threads.get(threadId).catch(() => undefined);
    if (record == null) return;
    const index = turnMessageIndex(record.messages);
    if (index < 0) return;
    const before = (record.messages[index]!.metadata as ThreadMessageMetadata).checkpoint!;
    const project = await projectOfThread(projects, dataDir, record).catch(() => undefined);
    if (project == null) return;
    const repoPath = record.workspace?.path ?? project.repoPath;
    const startedAt = Date.now();
    const taken = await createAfterCheckpoint({ repoPath, threadId, before, log });
    const elapsed = Date.now() - startedAt;
    if (elapsed >= SLOW_CHECKPOINT_MS) log.warn(`线程 ${threadId} 的回合结束快照耗时 ${elapsed}ms`);
    if (taken == null) return;
    const checkpointAfter: MessageCheckpoint = { ...taken, at: new Date().toISOString() };
    await threads
      .update(threadId, { messages: stampMetadata(record.messages, index, { checkpointAfter }) })
      .catch(async (error: unknown) => {
        log.warn(`线程 ${threadId} 的回合结束快照没能记下`, error);
        // 删除任务 can land in the moment this snapshot was being taken, and the
        // ref it just wrote would then outlive the task in the user's own repo.
        if ((await threads.get(threadId).catch(() => undefined)) == null) {
          await deleteCheckpoints({ repoPath, threadId, log });
        }
      });
  };

  const deriveStatus = (assistant: UIMessage | undefined): ThreadStatus => {
    if (assistant == null) return "idle";
    for (const part of assistant.parts) {
      if (isToolUIPart(part) && part.state === "approval-requested") return "awaiting-approval";
    }
    for (const part of assistant.parts) {
      // A tool call with an input but no output and no execute on the server
      // (`askUserQuestions`) is waiting for the human, not for the engine.
      if (isToolUIPart(part) && part.state === "input-available") return "awaiting-input";
    }
    return "idle";
  };

  /**
   * Forget a suspended turn. `continueFrom` on disk is a promise that some
   * bridge is still holding the turn open; once its runner is destroyed — or
   * once attaching to it failed — that promise is false and the file must not
   * tempt the next turn into attaching again. Whatever `resumeFrom` the file
   * carries is kept: that one is still the last finished turn.
   */
  const clearContinueFrom = async (threadId: string): Promise<void> => {
    const state = await threads.loadHarnessState(threadId).catch(() => undefined);
    if (state?.continueFrom == null) return;
    const { continueFrom: _dropped, ...rest } = state;
    await threads
      .saveHarnessState(threadId, { ...rest, updatedAt: new Date().toISOString() })
      .catch((error) => log.warn(`清除线程 ${threadId} 的续跑状态失败`, error));
  };

  /** Release a parked engine and close the tool parts its turn left hanging. */
  const releaseParked = async (threadId: string, toolErrorText: string, threadError?: string): Promise<void> => {
    const entry = parked.get(threadId);
    if (entry == null) return;
    parked.delete(threadId);
    await entry.runner.destroy().catch((error) => log.warn(`销毁挂起的引擎失败 (thread ${threadId})`, error));
    // The turn nobody will continue takes what it left running with it.
    await endBackground(threadId);
    await clearContinueFrom(threadId);
    const record = await threads.get(threadId).catch(() => undefined);
    if (record == null) return;
    await threads
      .update(threadId, {
        messages: closePendingToolParts(record.messages, toolErrorText),
        status: "interrupted",
        error: threadError,
      })
      .catch((error) => log.warn(`标记线程 ${threadId} 中断失败`, error));
  };

  /** What a call a stopped run left open says once it is closed: a stop, or the restart that stopped it. */
  const stoppedToolText = (run: LiveRun): string =>
    run.interruptReason === RESTART_INTERRUPT_TEXT ? RESTART_PENDING_TOOL_TEXT : STOP_INTERRUPT_TEXT;

  const runTurn = async (thread: ThreadRecord, incoming: UIMessage[], run: LiveRun, note?: string): Promise<void> => {
    const stored = await projectOfThread(projects, dataDir, thread);
    if (stored == null) throw new NotFoundError(`项目不存在: ${thread.projectId}`, "project_not_found");
    // A worktree task sees its own directory as the repo. Nothing below the
    // engine factories knows the difference — they all read `repoPath` only.
    const project = thread.workspace != null ? { ...stored, repoPath: thread.workspace.path } : stored;

    const factory = registry[thread.engine];
    if (factory == null) throw new BadRequestError(`未知引擎: ${thread.engine}`, "unknown_engine");

    const runRecord: NonNullable<ThreadMessageMetadata["run"]> = {
      id: randomUUID(),
      engine: thread.engine,
      ...(thread.model ? { model: thread.model } : {}),
      startedAt: new Date().toISOString(),
      stopReason: "running",
    };
    const owns = () => owners.get(thread.id) === run && !run.retired;
    const writeRun = <T>(work: () => Promise<T>): Promise<T | undefined> =>
      locked(writing, thread.id, async () => owns() ? work() : undefined);
    const updateRun = (patch: ThreadPatch) => writeRun(() => threads.update(thread.id, patch));
    // 后台命令 of this turn. A retired run's were ended by the stop that retired
    // it, and the task may be on its next turn by the time that run gets here.
    const endTurnBackground = async (): Promise<void> => {
      if (!run.retired) await endBackground(thread.id);
    };
    let messages = withRunRecord(incoming, runRecord);
    const durableSteers = new Map<string, QueuedMessage>();
    const pushedSteers = new Set<string>();
    let runner: EngineRunner | undefined;
    let assistant: UIMessage | undefined;
    let lastPersistedAt = 0;
    /** Set from the first `error` chunk the engine stream produced, if any. */
    let streamError: string | undefined;
    /** The same error's raw, unmasked message — for the persisted thread record. */
    let rawStreamError: string | undefined;
    let park = false;
    let finishReason: string | undefined;
    let steps = 0;
    /** This turn's steps added up so far, so the context card's 累计 moves while the turn runs. */
    let turnUsage: UsageInfo | undefined;
    // At a host-input pause the SDK synthesizes a total and drops usage.raw.
    // Its preceding steps still identify whether this is a patched bridge.
    let openCodeInputTokensIncludeCache = false;

    /**
     * The history with this turn's assistant message folded in — or unchanged
     * when the turn produced nothing renderable. A turn that only errors out
     * still yields a message from `readUIMessageStream`, and storing that empty
     * shell leaves the thread with an assistant bubble that renders nothing,
     * converts to nothing, and confuses every later read of the history.
     */
    const withAssistant = (message: UIMessage | undefined): UIMessage[] => {
      let value = message;
      if (durableSteers.size > 0) {
        value ??= { id: runRecord.id, role: "assistant", parts: [] };
        const parts = [...value.parts];
        for (const item of durableSteers.values()) {
          if (!parts.some((part) => part.type === "data-steer" && (part as { id?: string }).id === item.id)) {
            parts.push({ type: "data-steer", id: item.id, data: { text: item.text, messageId: item.id, ...(pushedSteers.has(item.id) ? { receipt: true } : {}) } });
          }
        }
        value = { ...value, parts };
      }
      return withRunRecord(value != null && value.parts.length > 0 ? mergeIncoming(messages, [value]) : messages, runRecord);
    };
    const persist = async (message: UIMessage) => {
      if (message.parts.length === 0) return;
      const save = () => writeRun(() => threads.saveMessages(thread.id, withAssistant(message)));
      await save();
    };

    run.recordSteer = async (item) => {
      durableSteers.set(item.id, item);
      pushedSteers.add(item.id);
      run.hub.publish(steerChunk(item.text, item.id, true));
      await writeRun(() => threads.saveMessages(thread.id, withAssistant(assistant)));
    };
    run.flush = async () => {
      Object.assign(runRecord, { endedAt: new Date().toISOString(), stopReason: run.interruptReason === RESTART_INTERRUPT_TEXT ? "unknown" : "cancelled" });
      await updateRun({ messages: withTurnEnd(withAssistant(assistant), { status: "interrupted", reason: run.interruptReason ?? STOP_INTERRUPT_TEXT }) });
    };

    // A turn that continues the last assistant message (an approval answer, a
    // client tool result) streams chunks that address parts that message
    // already holds — `toUIMessageStream` reuses its id for exactly that
    // reason. The server rebuilds the same message the client does, so its
    // reader has to start from it, not from a blank one.
    const previous = incoming.at(-1);
    const resumed = previous?.role === "assistant" ? previous : undefined;
    // The paused step can leave a call half-announced (`tool-input-start` but no
    // input yet). The harness re-issues it in the continuation's *new* step, and
    // the SDK's reader only reconciles a `tool-input-start` against the parts of
    // the current step — so a seed still carrying the old `input-streaming` part
    // ends up with two parts for one `toolCallId`. They are dropped from the
    // seed (a copy; the stored history is untouched) and kept aside: whatever
    // the continuation never re-issues is closed when the turn ends.
    // `convertToModelMessages` skips `input-streaming` parts anyway, so nothing
    // about the messages the engine sees changes.
    const seed = resumed != null ? dropStreamingToolParts(resumed) : undefined;

    // Subscribe before the engine starts: the hub replays from chunk 0 anyway,
    // but this way the reader is already draining while the turn runs.
    //
    // The reader never waits on the disk. `readUIMessageStream` copies the
    // whole message for every chunk whether or not anyone is reading, so a
    // reader stuck behind a large thread's save queues one full copy per chunk.
    // A save still in flight just means a later chunk starts the next one; the
    // final save after the stream always lands last.
    let saving: Promise<void> | undefined;
    const reader = (async () => {
      for await (const message of readUIMessageStream({
        stream: run.hub.subscribe(),
        ...(seed != null ? { message: seed.message } : {}),
        onError: (error) => log.warn(`重建线程 ${thread.id} 的助手消息出错`, error),
      })) {
        assistant = message;
        const now = Date.now();
        if (saving == null && now - lastPersistedAt >= PERSIST_INTERVAL_MS) {
          lastPersistedAt = now;
          saving = persist(message)
            .catch((error) => log.warn(`中途保存线程 ${thread.id} 失败`, error))
            .finally(() => { saving = undefined; });
        }
      }
      await saving;
    })();

    const runHooks: RunHooks = {
      // 插话, pulled: the engine drains the queue between its steps. Each
      // message shows up in the log at the point it went in.
      takeSteers: async () => {
        if (options.queue == null || run.stopped || !owns()) return [];
        const added: string[] = [];
        let items: QueuedMessage[];
        try {
          items = (await writeRun(() => options.queue!.takeSteers(thread.id, (taken) => {
            for (const item of taken) {
              durableSteers.set(item.id, item);
              added.push(item.id);
            }
            return withAssistant(assistant);
          }))) ?? [];
        } catch (error) {
          for (const id of added) durableSteers.delete(id);
          throw error;
        }
        for (const item of items) run.hub.publish(steerChunk(item.text, item.id));
        return items.map((item) => item.text);
      },
      steerApplied: async (messageId) => {
        await writeRun(async () => { await options.queue?.markApplied(thread.id, messageId); });
      },
      saveTaskState: async (state) => {
        await updateRun({ taskState: state });
      },
      saveHarnessState: async (state) => { await writeRun(() => threads.saveHarnessState(thread.id, state)); },
    };
    let hookBinding = { current: runHooks };

    try {
      // Include the durable start in the same cleanup boundary as the stream.
      // A disk failure must release this run's slot too.
      await writeRun(() => threads.saveMessages(thread.id, messages));
      // 恢复之后的第一轮: the note rides on the converted history rather than on
      // the stored message, so the log still shows what the user typed.
      // 附件: the stored messages keep their `file` parts for the log; the
      // engine gets them as paths, or as parts it can really read.
      // Keep partial outputs in the UI log, but never pass them to the model as
      // final tool success after an interrupted turn.
      let interrupted = false;
      // 压缩: the model reads on from the latest summary; the stored history
      // keeps every message for the log.
      const modelHistory = sinceCompaction(messages).map(message => {
        if (message.role === "user") interrupted = (message.metadata as ThreadMessageMetadata | undefined)?.turnEnd?.status === "interrupted";
        if (!interrupted || message.role !== "assistant") return message;
        return { ...message, parts: message.parts.map(part =>
          isToolUIPart(part) && part.state === "output-available" && part.preliminary === true
            ? toClosedToolPart(part, RESTART_PENDING_TOOL_TEXT) : part) };
      });
      const readable = await prepareAttachments(modelHistory, {
        fileParts: factory.readsFileParts === true,
        dir: join(dataDir, "attachments", thread.id),
      });
      // 插话 parts are read back as the user messages they were.
      const convert = async (tools?: ToolSet) =>
        withRestoreNote(await convertToModelMessages(expandSteers(readable, new Set(thread.queue?.filter(item => item.mode === "steer" && !item.applied).map(item => item.id))), ...(tools != null ? [{ tools }] : [])), note);
      let modelMessages = await convert();
      // The harness itself decides "continue the open turn" vs "start a new
      // one" by whether the last model message is `role: 'tool'` (approval
      // responses / tool results), so the run manager reads it the same way.
      const continuesTurn = modelMessages.at(-1)?.role === "tool";
      const parkedEntry = parked.get(thread.id);
      const parkedRunner = parkedEntry?.runner;

      if (parkedRunner != null && continuesTurn) {
        parked.delete(thread.id);
        runner = parkedRunner;
        hookBinding = parkedEntry!.hooks;
        hookBinding.current = runHooks;
      } else {
        if (parkedRunner != null) {
          // A fresh prompt abandons the parked turn. The session cannot take a
          // new prompt while its turn is unfinished (`requirePromptableTurn`
          // throws), so it is destroyed and a new one starts from the last
          // *finished* turn's resume state. The stored history has to be closed
          // too, or the client keeps rendering an approval button for a turn
          // that no longer exists (for a new user message `start()` has already
          // closed it; closing it again costs nothing). Closing to `output-error`
          // is also what makes the history convertible: `convertToModelMessages`
          // emits the closed parts as a `tool` message *before* the new user
          // message, so the trailing message stays `user` and the harness starts
          // a prompt turn.
          parked.delete(thread.id);
          await parkedRunner.destroy().catch((error) => log.warn(`销毁挂起的引擎失败 (thread ${thread.id})`, error));
          await writeRun(() => clearContinueFrom(thread.id));
          messages = closePendingToolParts(messages, ABANDONED_TURN_TEXT);
          modelMessages = await convert();
        }
        // 后台命令 belong to the logical turn, and a new prompt is a new one: the
        // turn it abandons above takes its commands with it, and this one owns
        // nothing yet. An answer that continues a turn never ends them here,
        // whichever runner picks it up.
        if (!continuesTurn) await endBackground(thread.id);
        // Read after the abandon path above, so a cleared `continueFrom` is
        // really gone by the time the runner could act on it.
        const harnessState = await threads.loadHarnessState(thread.id);
        // 运行模式 is global and read here, at turn start: an engine that cannot
        // ask runs 全自动 whatever the setting says.
        const permission = effectivePermission(factory.descriptor.capabilities, await settings.get());
        await options.whenEngineReady?.(thread.engine);
        runner = await factory.create({
          thread,
          project,
          projectPath: stored.repoPath,
          dataDir,
          permissionMode: permission.permissionMode,
          alwaysAllow: permission.alwaysAllow,
          currentAllowlist: async () => effectivePermission(factory.descriptor.capabilities, await settings.get()).alwaysAllow,
          planMode: thread.mode === "plan",
          ...(harnessState != null ? { harnessState } : {}),
          // A parked runner was reused above, so reaching here with
          // `continuesTurn` means the open turn lives in another process.
          continuesTurn,
          takeSteers: () => hookBinding.current.takeSteers(),
          steerApplied: (id) => hookBinding.current.steerApplied(id),
          saveTaskState: (state) => hookBinding.current.saveTaskState!(state),
          saveHarnessState: (state) => hookBinding.current.saveHarnessState(state),
          background: background.scope(thread.id),
          log,
        });
      }

      // A runner with its own in-process tools has to convert the history with
      // them: `toModelOutput` is what turns a stored subagent transcript back
      // into the summary the model actually saw, and it only runs here. The
      // first conversion above cannot do it — the runner does not exist yet,
      // and picking it needs `continuesTurn`, which needs the conversion.
      if (runner.tools != null) modelMessages = await convert(runner.tools);

      const result = await runner.stream({ messages: modelMessages, abortSignal: run.abort.signal });
      run.runner = runner;
      for (const item of (await threads.get(thread.id))?.queue ?? []) {
        if (item.mode === "steer" && item.accepted) run.acceptedSteers.add(item.id);
      }
      // Messages submitted while the engine was still starting belong to this
      // turn. Explicit queue items never pass through this path.
      if (runner.steer != null && options.queue != null) {
        const pending = (await threads.get(thread.id))?.queue?.filter((item) => item.mode === "steer" && item.accepted !== true) ?? [];
        for (const item of pending) await deliverSteer(thread.id, item.text, item.id);
      }

      // `onError` below is asked about two different things and cannot tell
      // them apart: an `error` chunk, which ends the turn, and a tool call
      // that failed, which the agent reads and carries on from. Noting the
      // tool errors as they pass is what separates them.
      const toolErrors = new Set<unknown>();
      const engineStream = result.stream.pipeThrough(
        new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>({
          transform(part, controller) {
            runRecord.lastEvent = part.type;
            if (part.type === "finish") finishReason = part.finishReason;
            if (part.type === "finish-step") {
              steps += 1;
              runRecord.steps = steps;
            }
            const observed = runner?.outcome?.();
            if (observed) runRecord.providerAttempts = observed.providerAttempts;
            if (part.type === "tool-error") toolErrors.add(part.error);
            // A harness compacting its context is not something the UI stream
            // converter knows; it becomes a data part of this turn instead.
            if (isCompactionPart(part)) {
              run.hub.publish(compactionChunk(part));
              return;
            }
            controller.enqueue(part);
          },
        }),
      );

      const uiStream = toUIMessageStream({
        stream: engineStream,
        originalMessages: messages,
        generateMessageId: () => randomUUID(),
        onError: (error) => {
          // A failed tool call is part of the conversation: its text is what
          // the tool row shows and what the model is given again next turn, so
          // it stays as the tool wrote it. It is not the turn's error.
          if (toolErrors.has(error)) return rawErrorText(error);
          // The turn's own error: masked text to the client, raw text kept for
          // the thread record below.
          rawStreamError ??= rawErrorText(error);
          runRecord.errorClass = classifyFailure(error);
          return getHarnessErrorMessage(error);
        },
        // Token usage, attached to the assistant message so the composer's
        // context ring has a real number instead of an estimate. Every engine
        // funnels through here and the `HarnessV1` protocol carries the same
        // two parts, so this covers all three without per-engine wiring.
        //
        // `usage` is deliberately the *last* step's, not the sum: a step's
        // `inputTokens` is the prompt it sent, which is what "how full is the
        // context" means, while a sum over steps double-counts the history.
        // The reader merges each metadata object into the message, so a later
        // step simply overwrites the earlier one's numbers.
        //
        // `totalUsage` is the running sum of the steps until the turn's own
        // `finish` replaces it with the engine's figure — unless that figure
        // counts nothing, which would wipe out a sum that did.
        messageMetadata: ({ part }): ThreadMessageMetadata | undefined => {
          if (part.type === "finish-step") {
            openCodeInputTokensIncludeCache ||= part.usage.raw?.vgentInputTokensIncludeCache === true;
            const step = toUsageInfo(part.usage, thread.engine);
            if (!counted(step)) return { usage: step };
            turnUsage = turnUsage == null ? step : addUsageInfo(turnUsage, step);
            return { usage: step, totalUsage: turnUsage };
          }
          if (part.type === "finish") {
            const total = toUsageInfo(part.totalUsage, thread.engine, openCodeInputTokensIncludeCache || part.totalUsage.raw?.vgentInputTokensIncludeCache === true);
            return counted(total) || turnUsage == null ? { totalUsage: total } : { totalUsage: turnUsage };
          }
          return undefined;
        },
      });

      const streamReader = uiStream.getReader();
      for (;;) {
        const { done, value } = await streamReader.read();
        if (done) break;
        // An `error` part inside an otherwise well-formed stream still means the
        // turn failed; without this the thread would settle as a clean `idle`.
        if (value.type === "error") streamError ??= value.errorText;
        run.hub.publish(withChunkInput(value));
      }
      run.hub.close();
      await reader;

      const outcome = runner.outcome?.();
      const derived = deriveStatus(assistant);
      const incomplete = derived === "idle" && outcome != null && outcome.stopReason !== "response";
      const status = streamError != null ? "error" : incomplete ? "interrupted" : derived;
      Object.assign(runRecord, outcome ?? { steps, ...(finishReason ? { finishReason } : {}) }, {
        endedAt: new Date().toISOString(),
        stopReason: streamError
          ? "error"
          : park
            ? "waiting"
            : derived === "awaiting-approval" || derived === "awaiting-input"
              ? derived
              : (outcome?.stopReason ?? (finishReason ? "response" : "unknown")),
      });
      const incompleteReason =
        outcome?.stopReason === "budget" ? "执行预算已用尽；请根据已保存的进展继续。" : "这一轮没有完整结束；请核实已执行操作后继续。";
      run.completedNormally = status === "idle";
      if (!run.stopped) reportTurn(thread.engine, status !== "error", assistant);
      park = !run.stopped && (status === "awaiting-approval" || status === "awaiting-input");
      // 后台命令 go before the task is written down as over, so that 空闲 means
      // nothing of the turn is still running — and before its changes are counted.
      // A turn that parks on the human keeps them.
      if (!park) await endTurnBackground();
      // A turn that is over has nothing left that could finish a half-streamed
      // call: either the engine re-issued it in a later step, or it never will
      // (a denied approval ends the turn on the spot). A parked turn keeps its
      // open parts — its step is still running inside the engine.
      const settled = park || run.stopped ? assistant : settleStreamingToolParts(assistant, seed?.dropped);

      // Whether this turn ends normally is decided inside the write lock, at the
      // instant of writing — never before it. Counting the diff shells out to git,
      // and a 停止 that lands in there (or while this write waits its turn) has
      // already written `interrupted`: a normal ending written on top of it would
      // put the task back to 空闲 and let the queue send its next message behind
      // the user's back.
      let ended = false;
      if (!run.stopped && owns()) {
        const stats = await measureChanges(thread);
        ended =
          (await writeRun(async () => {
            if (run.stopped) return false;
            // 计划回合的最终回复就是计划文档。Only a turn that really ended writes it:
            // one parked on a question is still mid-research, and an interrupted or
            // failed one has no plan to speak of.
            if (thread.mode === "plan" && status === "idle") await savePlanFrom(thread.id, settled);
            // Saving the plan awaits the disk, and 停止 can land in there too.
            if (run.stopped) return false;
            // A 停止 that cancelled the start waiting behind this turn left the turn
            // alone but holds the queue (see `queuePaused`).
            const recorded = status === "idle" && run.queuePaused === true ? "interrupted" : status;
            try {
              await threads.update(thread.id, {
                messages: withTurnEnd(
                  withAssistant(settled),
                  streamError != null
                    ? { status: "error", reason: rawStreamError ?? streamError }
                    : incomplete
                      ? { status: "interrupted", reason: incompleteReason }
                      : undefined,
                ),
                status: recorded,
                error: streamError != null ? (rawStreamError ?? streamError) : incomplete ? incompleteReason : undefined,
                ...(stats != null ? { changeStats: stats } : {}),
                // 未读: the turn ended on its own, so whoever sent it has not seen
                // this yet. The client clears it when the task is really on screen.
                ...(marksUnread(recorded) ? { unread: true } : {}),
              });
            } catch (error) {
              // Never let a failed final write leave the thread stuck `running`.
              log.error(`保存线程 ${thread.id} 的最终状态失败`, error);
              park = false;
              await threads
                .update(thread.id, { status: "error", error: getHarnessErrorMessage(error), unread: true })
                .catch((fallback) => log.error(`记录线程 ${thread.id} 的错误状态也失败`, fallback));
            }
            return true;
          })) === true;
      }
      if (!ended) {
        // 停止: recorded even when the turn had produced nothing yet, or the
        // question would sit in the log as if it had never been answered.
        // One that lands after the turn was already about to park on the human
        // leaves nobody to answer: the open calls are closed, as stopping a
        // parked turn does, and the engine is torn down rather than parked.
        const wasParking = park;
        park = false;
        Object.assign(runRecord, { endedAt: new Date().toISOString(), stopReason: run.interruptReason === RESTART_INTERRUPT_TEXT ? "unknown" : "cancelled" });
        await updateRun({
          messages: withTurnEnd(
            wasParking ? closePendingToolParts(withAssistant(settled), stoppedToolText(run)) : withAssistant(settled),
            { status: "interrupted", reason: run.interruptReason ?? STOP_INTERRUPT_TEXT },
          ),
        });
      }
    } catch (error) {
      park = false;
      await endTurnBackground();
      // The frozen turn is gone. That is not an engine failure to report as
      // one: the thread settles into the same interrupted shape a hard restart
      // leaves behind, with every pending call closed, so the client stops
      // offering to answer a turn nobody holds any more.
      const resumeFailed = error instanceof TurnResumeFailedError;
      Object.assign(runRecord, runner?.outcome?.() ?? {}, {
        endedAt: new Date().toISOString(),
        stopReason: run.stopped ? (run.interruptReason === RESTART_INTERRUPT_TEXT ? "unknown" : "cancelled") : resumeFailed ? "unknown" : "error",
        errorClass: classifyFailure(error),
      });
      if (resumeFailed) await writeRun(() => clearContinueFrom(thread.id));
      if (!run.stopped && !resumeFailed) reportTurn(thread.engine, false, assistant);
      const message = error instanceof VgentServerError ? error.message : getHarnessErrorMessage(error);
      // The masked `message` above is what the client sees; the thread record
      // keeps the raw text for debugging (see `rawErrorText`).
      const rawMessage = error instanceof VgentServerError ? error.message : rawErrorText(error);
      log.error(`线程 ${thread.id} 运行失败: ${message}`);
      // A failure before or during the turn reaches the client as an `error`
      // chunk; `useChat` surfaces it instead of ending on a silent close.
      run.hub.publish({ type: "error", errorText: message });
      run.hub.interrupt(run.stopped ? (run.interruptReason ?? STOP_INTERRUPT_TEXT) : message);
      run.hub.close();
      await reader.catch(() => {});
      // Like the normal ending, built inside the write lock: a 停止 that lands
      // while this write waits behind another must not be turned into `error`.
      await writeRun(() => {
        if (run.stopped) runRecord.stopReason = run.interruptReason === RESTART_INTERRUPT_TEXT ? "unknown" : "cancelled";
        return threads.update(thread.id, {
          messages: withTurnEnd(
            resumeFailed
              ? closePendingToolParts(withAssistant(assistant), RESUME_FAILED_TEXT)
              : withAssistant(run.stopped ? assistant : settleStreamingToolParts(assistant, seed?.dropped)),
            run.stopped
              ? { status: "interrupted", reason: run.interruptReason ?? STOP_INTERRUPT_TEXT }
              : resumeFailed
                ? { status: "interrupted", reason: RESUME_FAILED_TEXT }
                : { status: "error", reason: rawMessage },
          ),
          status: run.stopped || resumeFailed ? "interrupted" : "error",
          ...(run.stopped ? {} : { error: rawMessage }),
        });
      }).catch((updateError) => log.error(`记录线程 ${thread.id} 的错误状态失败`, updateError));
    } finally {
      await Promise.allSettled([...run.steerCalls]);
      run.hub.close();
      // 停止 that landed while the turn was being written down as parked — its
      // final write was already in flight — leaves nobody to hold it: the engine
      // is torn down below rather than parked, and the calls it left open are
      // closed the way stopping a parked turn closes them (see `releaseParked`),
      // or the client keeps an approval card for a turn that no longer exists.
      const stoppedWhileParking = park && run.stopped;
      if (stoppedWhileParking) park = false;
      const parking = runner != null && !run.retired && park && !run.stopped && owns();
      // 后台命令: every way a turn can end comes through here — answered, failed,
      // stopped, interrupted — and only a turn that parks on the human is not
      // over. The endings above have done this already, before they wrote the
      // task's status; this is the one place none of them can get around (a 停止
      // that lands while the turn is being written down as parked, say). Before
      // the engine is put away and the end-of-turn snapshot taken, so nothing is
      // still writing files under either.
      if (!parking) await endTurnBackground();
      if (runner != null && !run.retired) {
        if (parking) {
          // Alive on purpose, and no harness file is written: `<id>.harness.json`
          // must keep the last *finished* turn's state.
          parked.set(thread.id, { runner, hooks: hookBinding, stateless: factory.statelessTurns === true });
        } else {
          // `finish()` persists resume state, which only a runtime with no turn
          // in flight can produce; anything else is torn down and the previous
          // file is kept.
          const engine = runner;
          const cleanup = (engine.hasUnfinishedTurn() ? engine.destroy() : engine.finish()).catch((error) =>
            log.warn(`结束引擎失败 (thread ${thread.id})`, error),
          );
          finishing.set(thread.id, cleanup);
          await cleanup;
          if (finishing.get(thread.id) === cleanup) finishing.delete(thread.id);
        }
      }
      if (stoppedWhileParking) {
        await writeRun(async () => {
          const record = await threads.get(thread.id);
          if (record != null) await threads.update(thread.id, { messages: closePendingToolParts(record.messages, stoppedToolText(run)) });
        }).catch((error) => log.warn(`关闭线程 ${thread.id} 悬着的调用失败`, error));
      }
      if (!park) await writeRun(async () => {
        await options.queue?.settleSteers(thread.id,
          [...new Set([...run.acceptedSteers, ...durableSteers.keys()])], !run.completedNormally || run.stopped);
      }).catch(error => log.warn(`清理引导状态失败 (thread ${thread.id})`, error));
      // 回合结束后的快照, once the engine really is down and can write no more.
      // A parked turn is not over — its own continuation takes the snapshot when
      // it ends — so it is the one case with nothing to record yet.
      if (!park && owns()) await writeRun(() => snapshotTurnEnd(thread.id))
        .catch(error => log.warn(`保存回合结束快照失败 (thread ${thread.id})`, error));
      // 排队: the slot is free and the engine is put away, so the thread can
      // take its next queued message. `dispatchQueue` re-reads the record and
      // only acts on a clean `idle`, so a parked, stopped or failed turn here
      // simply leaves the queue where it is. A stop aimed at the start waiting
      // behind this turn holds it too (see `queuePaused`).
      delete run.runner;
      if (runs.get(thread.id) === run) runs.delete(thread.id);
      if (owns() && run.queuePaused !== true) scheduleDispatch(thread.id);
    }
  };

  /**
   * 创建 worktree 失败: the first message the worktree held back stays on the
   * task, the way Cursor keeps it above 「Worktree creation failed」, instead of
   * vanishing with the refused turn. It names the task, as it would have.
   */
  const keepHeldBackMessage = async (threadId: string, request: ChatRequest): Promise<void> => {
    const thread = await threads.get(threadId);
    if (thread == null || thread.workspaceState !== "failed" || thread.messages.length > 0) return;
    const candidate = promptCandidate(request);
    const result = candidate == null ? undefined : await safeValidateUIMessages({ messages: [candidate] });
    if (result?.success !== true) return;
    const kept = result.data.filter((message) => message.role === "user");
    if (kept.length === 0) return;
    const title = thread.title === DEFAULT_THREAD_TITLE ? deriveThreadTitle(kept) : undefined;
    await threads.update(threadId, { messages: kept, ...(title != null ? { title } : {}) });
  };

  /**
   * Start a turn on a thread. The one path into the engine, whichever side
   * asked: an HTTP `POST /api/chat/:id`, the 排队 dispatcher below, or the
   * 「发送」 route. Everything a turn needs to be a real turn — the setup wait,
   * 每回合快照, Plan mode, the title, the cleared 收口 — lives here.
   */
  const startTurnUnlocked = async (
    threadId: string,
    request: ChatRequest,
    pending: PendingStart,
    origin: { recovery?: { id: string; note: string }; host?: boolean } = {},
  ): Promise<ChunkHub> => {
    const { recovery } = origin;
    // 停止 can land at any of the awaits below, and this turn has no run yet for
    // it to find. Every wait that can be long is cut short by it, and every look
    // between two of them gives up if it already came.
    const signal = pending.abort.signal;
    const assertNotCancelled = (): void => {
      if (signal.aborted) throw signal.reason;
    };
    const waitFor = <T>(work: Promise<T>): Promise<T> => untilAborted(work, signal);

    assertNotCancelled();
    if (shuttingDown) throw new ConflictError("服务正在退出", "server_stopping");
    const active = runs.get(threadId);
    if (active != null) {
      if (active.stopped) throw new ConflictError("引擎仍在停止，请稍后重试", "thread_stopping");
      if (!active.hub.closed) throw new ConflictError(`线程已在运行: ${threadId}`, "thread_running");
      // The turn is over — the client saw the stream close — and the run is
      // only finishing its bookkeeping. Answering an approval that fast is
      // normal, so wait for the slot instead of rejecting it.
      await waitFor(active.done.catch(() => {}));
    }
    // A fresh worktree may still be installing dependencies: the user could
    // submit their first message the moment the task appeared. A *failed*
    // setup does not hold the turn back — the task simply runs without it.
    try {
      await waitFor((async () => options.whenWorkspaceReady?.(threadId))());
    } catch (error) {
      // A start the user stopped while it waited was never a message to keep.
      if (!(signal.aborted && error === signal.reason)) {
        await keepHeldBackMessage(threadId, request).catch((failure: unknown) =>
          log.warn(`保留线程 ${threadId} 的首条消息失败`, failure),
        );
      }
      throw error;
    }
    await waitFor(whenSetupSettled(threadId));
    // The previous turn's engine may still be persisting its resume state.
    const previousCleanup = finishing.get(threadId);
    if (previousCleanup != null) await waitFor(previousCleanup);
    assertNotCancelled();
    // Read after both waits: the preceding turn may have written its final
    // assistant message while this follow-up was waiting for its slot.
    const stored = await threads.get(threadId);
    if (stored == null) throw new NotFoundError(`线程不存在: ${threadId}`, "thread_not_found");
    const model = (await waitFor((async () => options.modelFor?.(stored))())) ?? stored.model;
    const thread = model !== stored.model ? await threads.update(threadId, { model }) : stored;
    if (thread.archivedAt != null) throw new ConflictError("任务已归档，请先取消归档", "thread_archived");
    // 归档中 / 恢复中: the worktree is being taken apart or put back.
    if (thread.transition != null) {
      throw new ConflictError(`任务正在${thread.transition === "archiving" ? "归档" : "恢复"}，稍等`, "thread_transitioning");
    }
    if (thread.workspaceState != null) {
      throw new ConflictError(thread.error ?? "工作目录尚未就绪，请稍后重试", "workspace_not_ready");
    }
    // 压缩中: the summary is appended when it is done, and a turn writing the
    // history meanwhile would lose it. The client queues instead.
    if (thread.compaction != null && thread.compaction.error == null) {
      throw new ConflictError("正在压缩上下文，压完再发", "thread_compacting");
    }
    if (thread.workspace?.reclaimed === true) {
      throw new ConflictError("此任务的工作目录已回收，请先恢复后再运行", "workspace_reclaimed");
    }
    // A directory deleted outside Vgent. An engine started in it fails with
    // `spawn <its binary> ENOENT`: Node blames the command for a missing cwd.
    const project = await waitFor(projectOfThread(projects, dataDir, thread));
    if (project != null && thread.workspace != null) {
      const gone = thread.workspace.path;
      const marked = await waitFor(reclaimMissingWorktree({ dataDir, threads, project, thread }).catch((error: unknown) => {
        log.warn(`线程 ${threadId} 的工作目录不在了，也没能记为已回收`, error);
        throw new ConflictError(`此任务的工作目录不存在：${gone}`, "workspace_missing");
      }));
      if (marked != null) throw new ConflictError("此任务的工作目录已不在磁盘上，请先恢复后再运行", "workspace_reclaimed");
    } else if (project != null && !(await waitFor(exists(project.repoPath)))) {
      throw new ConflictError(`项目文件夹不存在：${project.repoPath}`, "project_path_missing");
    }
    const factory = registry[thread.engine];
    if (factory == null) throw new BadRequestError(`未知引擎: ${thread.engine}`, "unknown_engine");
    // Awaited: the probe can touch the filesystem (a login store, an
    // environment credential), and a rejected precondition has to become the
    // HTTP response instead of an unhandled rejection.
    await waitFor((async () => factory.ensureAvailable?.({ thread, dataDir }))());

    // A new user message, or the open turn's answers on the record's own copy.
    const turn = await readTurn(thread, request, origin.host === true);
    const prompt = "prompt" in turn ? turn.prompt : undefined;

    // Setup has settled and the engine has not started: this is the moment
    // the working directory still looks the way the user saw it.
    assertNotCancelled();
    const taken = prompt != null ? await checkpointForTurn(thread) : undefined;
    const checkpoint = taken?.checkpoint;
    // The history is the stored one, with what the request adds folded in; it
    // gets the same repair a posted copy does, or the engine converts the
    // broken parts. A turn picked back up (an approval answered after a stop,
    // say) is no longer ended; a new user message has no ending to clear.
    const promoted = prompt != null && thread.queue?.some((item) => item.mode === "steer" && item.id === prompt.id) === true;
    const merged = withTurnEnd(
      withAfterFallback(withToolInputs(
        "continued" in turn
          ? turn.continued
          : mergeIncoming(withoutPromotedSteers(thread.messages, promoted ? [turn.prompt] : []), [withCheckpoint(turn.prompt, checkpoint)]),
      ), checkpoint),
      undefined,
    );
    // A new user message abandons a turn parked on the human (see `runTurn`), and
    // the calls it left open are closed in the very write that starts this turn —
    // not later, by the run. A 停止 that lands before the run gets that far
    // releases the parked engine itself and closes them on disk, and every write
    // the run makes from its own copy of the history would open them again: an
    // approval card for an engine that no longer exists.
    const messages = parked.has(threadId) && prompt != null ? closePendingToolParts(merged, ABANDONED_TURN_TEXT) : merged;
    // 从恢复点继续: the marker goes away with this message — the task is moving
    // forward from here — and the model is told once, in this turn's input, what
    // happened to the files it may remember writing.
    const restored =
      thread.restoredTo != null && prompt != null
        ? restoreNote(thread.messages, thread.restoredTo.messageId)
        : undefined;
    // 分叉后的第一轮: an engine whose session keeps its own history has none of
    // what the fork copied, so that turn carries it as text. Said once.
    const forked = thread.forkedFrom?.pending === true && factory.statelessTurns !== true ? forkNote(thread.messages) : undefined;
    const note = [forked, restored, recovery?.note].filter((part) => part != null).join("\n\n") || undefined;
    // A thread is named by its first user message; an explicit title is kept.
    const title = thread.title === DEFAULT_THREAD_TITLE ? deriveThreadTitle(messages) : undefined;
    // The last look. Past it the record is written and the run registered, so
    // `stop()` leaves this start alone and stops the run it makes instead (it
    // queues behind this start on the start lock).
    assertNotCancelled();
    if (shuttingDown) throw new ConflictError("服务正在退出", "server_stopping");
    pending.committed = true;
    const updated = await threads.update(threadId, {
      messages,
      ...(recovery != null ? { consumeRestartRecovery: recovery.id } : { restartRecovery: undefined }),
      consumeQueueIds: messages.filter((message) => message.role === "user").map((message) => message.id),
      status: "running",
      error: undefined,
      // A failed 压缩 is behind the task once it moves on.
      ...(thread.compaction != null ? { compaction: undefined } : {}),
      // The task is working again, so whatever it was wound up as no longer
      // describes what is on disk.
      outcome: undefined,
      restoredTo: undefined,
      ...(thread.forkedFrom?.pending === true
        ? { forkedFrom: { threadId: thread.forkedFrom.threadId, messageId: thread.forkedFrom.messageId } }
        : {}),
      ...(title != null ? { title } : {}),
    });
    // Only now: a baseline is the tree the task's first turn *started from*, and a
    // start that was cancelled — or whose `running` write failed — never began one.
    const current = taken != null ? await recordBaseline(updated, taken.repoPath, taken.checkpoint.commit) : updated;

    const run: LiveRun = {
      hub: createChunkHub(),
      abort: new AbortController(),
      done: Promise.resolve(),
      stopped: false,
      acceptedSteers: new Set(),
      deliveringSteers: new Set(),
      steerCalls: new Set(),
      completedNormally: false,
    };
    runs.set(threadId, run);
    owners.set(threadId, run);
    // Detached on purpose: an HTTP client disconnecting must not cancel the turn.
    run.done = runTurn(current, messages, run, note);
    run.done.catch((error) => log.error(`线程 ${threadId} 的运行崩溃`, error));

    return run.hub;
  };

  /**
   * Run `work` as a start that `stop()` and `stopAll()` can reach before it is a
   * run (see `PendingStart`), behind the thread's start lock. `onCancelled` is
   * what the caller has to undo when it is cancelled — a queued message going
   * back, say. It is part of the start: `stop()` waits for it, so a client
   * reading the task after the 204 never sees it half undone.
   */
  const beginStart = <T>(
    threadId: string,
    work: (pending: PendingStart) => Promise<T>,
    onCancelled?: (cause: CancelCause) => Promise<void>,
  ): Promise<T> => {
    try { lifecycle.assertAvailable(threadId); } catch (error) { return Promise.reject(error); }
    // Registered before the lock is even asked for: a start queued behind
    // another is just as much on its way as the one at the front.
    const pending: PendingStart = { abort: new AbortController(), committed: false, done: Promise.resolve() };
    const group = pendingStarts.get(threadId) ?? new Set<PendingStart>();
    group.add(pending);
    pendingStarts.set(threadId, group);
    const started = locked(starting, threadId, () => work(pending));
    pending.done = started
      .then(
        () => {},
        async (error: unknown) => {
          if (pending.cancelledBy == null || error !== pending.abort.signal.reason || onCancelled == null) return;
          await onCancelled(pending.cancelledBy).catch((failure: unknown) =>
            log.warn(`线程 ${threadId} 被取消的回合没能收拾干净`, failure),
          );
        },
      )
      .then(() => {
        group.delete(pending);
        if (group.size === 0 && pendingStarts.get(threadId) === group) pendingStarts.delete(threadId);
      });
    // The caller hears of the outcome only once the cleanup is over, too.
    return pending.done.then(() => started);
  };

  /**
   * Give up every start on this thread that has not committed yet. Returns them
   * — with any an earlier stop already gave up, whose cleanup may still be going.
   */
  const cancelStarts = (threadId: string, cause: CancelCause): PendingStart[] => {
    const cancelled: PendingStart[] = [];
    for (const start of pendingStarts.get(threadId) ?? []) {
      if (start.committed) continue;
      if (!start.abort.signal.aborted) {
        start.cancelledBy = cause;
        start.abort.abort(
          cause === "stop" ? new TurnStartCancelledError() : new TurnStartCancelledError("服务正在退出", "server_stopping"),
        );
      }
      cancelled.push(start);
    }
    return cancelled;
  };

  /**
   * The run a start that was just cancelled was waiting behind, if it has
   * already streamed to its end and is only finishing its bookkeeping: what the
   * stop was aimed at is that start, not this turn, so the turn is recorded as
   * it ended. The user's 停止 still holds the queue (`queuePaused`); a shutdown
   * does not, so whatever it put back into the queue goes out on the next launch.
   */
  const spareFinishing = (threadId: string, cancelled: readonly PendingStart[], cause: CancelCause): LiveRun | undefined => {
    const run = runs.get(threadId);
    if (cancelled.length === 0 || run == null || !run.hub.closed || run.stopped) return undefined;
    if (cause === "stop") run.queuePaused = true;
    return run;
  };

  /**
   * 停止 holds the queue: an `idle` task with a queue is one the next nudge
   * sends from, so it says `interrupted` instead, as after a stopped turn. Only
   * over `idle`, checked in the write itself: a turn that started meanwhile has
   * written `running`, and that is not this stop's to undo.
   */
  const holdQueue = (threadId: string): Promise<void> =>
    threads.update(threadId, { status: "interrupted" }, { status: "idle" }).then(
      () => {},
      (error: unknown) => {
        if (!(error instanceof ConflictError)) log.warn(`标记线程 ${threadId} 中断失败`, error);
      },
    );

  const startTurn = (
    threadId: string,
    request: ChatRequest,
    onCancelled?: (cause: CancelCause) => Promise<void>,
    origin: { host?: boolean } = {},
  ): Promise<ChunkHub> => {
    // 压缩中: refused before it is even on its way, so a claim never has a start
    // under it that read the history before the summary was asked for.
    try { lifecycle.assertAvailable(threadId); } catch (error) { return Promise.reject(error); }
    return beginStart(threadId, (pending) => startTurnUnlocked(threadId, request, pending, origin), onCancelled);
  };

  /**
   * A message whose start the shutdown cancelled is not lost with the process:
   * it goes back to the head of the task's queue, and the next launch sends it
   * from there once the task is idle (`dispatchQueuesAtBoot`), like anything
   * else left queued. A `/compact` request is the client's, not words of the
   * user's to keep; an approval answer stays with its parked engine.
   */
  const keepForNextLaunch = async (threadId: string, request: ChatRequest): Promise<void> => {
    const queue = options.queue;
    const candidate = promptCandidate(request);
    if (queue == null || candidate == null) return;
    const result = await safeValidateUIMessages({ messages: [candidate] });
    const message = result.success ? result.data[0] : undefined;
    if (message?.role !== "user" || (message.metadata as ThreadMessageMetadata | undefined)?.compactRequested != null) return;
    const text = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    const files = message.parts.filter((part): part is FileUIPart => part.type === "file");
    if (text.trim() === "" && files.length === 0) return;
    await queue.locked(threadId, async () => {
      if ((await threads.get(threadId))?.queue?.some((item) => item.id === message.id)) return;
      await queue.putBack(
        threadId,
        { id: message.id, text, createdAt: new Date().toISOString(), mode: "queue", ...(files.length > 0 ? { files } : {}) },
        { held: true },
      );
    });
  };

  /**
   * 排队 dispatch: pull the head of the queue out and run it as an ordinary
   * turn. `itemId` names one item instead — that is what 「发送」 does on a
   * queue the user paused.
   *
   * The item is removed before the turn starts, so nothing can edit or delete
   * one that is already on its way to the engine, and it is put back at the
   * head whenever the start fails — including the 409 a client's own `POST
   * /api/chat` wins by a hair. Never two turns, never a lost message.
   */
  const runQueued = async (threadId: string, itemId?: string): Promise<QueuedMessage | undefined> => {
    if (options.queue == null) return undefined;
    const queue = options.queue;
    const item = await queue.take(threadId, { ...(itemId ? { itemId } : {}), retain: true });
    if (item == null) return undefined;
    const putBack = () => queue.putBack(threadId, item).catch((failure: unknown) => log.error(`排队消息放回线程 ${threadId} 失败`, failure));
    try {
      // Built the way the web builds it, because from here on it is the same
      // message: `start` stamps its checkpoint and folds it into the history.
      await startTurn(threadId, { kind: "prompt", message: { id: item.id, role: "user", parts: [
        ...(item.text.trim() ? [{ type: "text" as const, text: item.text }] : []),
        ...(item.files ?? []),
      ] } }, async (cause) => {
        await putBack();
        // 停止 landed while the item was on its way. Stopping a running turn
        // leaves the task `interrupted`, and that is what keeps its queue where
        // it is; a stop is a stop, whether or not the turn had begun. A shutdown
        // leaves the task as it was, so the next launch sends the item.
        if (cause === "stop") await holdQueue(threadId);
      }, { host: true });
      return item;
    } catch (error) {
      // A cancelled start has put its item back already, above.
      if (!(error instanceof TurnStartCancelledError)) await putBack();
      throw error;
    }
  };

  /**
   * The next queued message, if this thread is really free to take it. A turn
   * that stopped on an approval, a question, an error or 停止 is *not* over, so
   * its queue stays put until the user says otherwise.
   */
  const dispatchQueue = (threadId: string): Promise<void> =>
    locked(dispatching, threadId, async () => {
      // 压缩中: whatever queued up meanwhile goes out once the summary is in.
      if (options.queue == null || runs.has(threadId) || lifecycle.has(threadId)) return;
      const thread = await threads.get(threadId).catch(() => undefined);
      if (thread == null || thread.archivedAt != null || thread.transition != null || thread.status !== "idle") return;
      if (thread.compaction != null && thread.compaction.error == null) return;
      if ((thread.queue?.length ?? 0) === 0) return;
      const item = await runQueued(threadId).catch((error: unknown) => {
        if (error instanceof TurnStartCancelledError) log.info(`线程 ${threadId} 的排队消息在开始前被停止，留在队列里`);
        else log.warn(`线程 ${threadId} 的排队消息没能发出`, error);
        return undefined;
      });
      if (item != null) log.info(`线程 ${threadId} 自动发出了一条排队消息`);
    });

  /**
   * Scheduled, never called inline from a turn's `finally`: the slot has to be
   * really free and the stack really unwound before the next turn starts, or a
   * queue of twenty would nest twenty turns deep.
   */
  const scheduleDispatch = (threadId: string): void => {
    if (options.queue == null) return;
    const timer = setTimeout(() => {
      void dispatchQueue(threadId);
    }, 0);
    timer.unref?.();
  };

  const wakeAfterOperation = (threadId: string): void => {
    if (shuttingDown) { deferredRecovery.delete(threadId); return; }
    if (deferredRecovery.delete(threadId)) {
      void manager.resumeInterrupted(threadId).catch((error: unknown) => log.warn(`线程 ${threadId} 自动继续失败`, error));
    }
    scheduleDispatch(threadId);
  };

  /** 停止 on a turn parked on the human: its engine goes, its open calls are closed, its steers settle. */
  const stopParked = async (threadId: string): Promise<void> => {
    const hadParked = parked.has(threadId);
    await releaseParked(threadId, STOP_INTERRUPT_TEXT);
    if (hadParked) {
      const items = (await threads.get(threadId))?.queue?.filter(item => item.mode === "steer") ?? [];
      await options.queue?.settleSteers(threadId, items.map(item => item.id), true);
    }
  };

  /** `spared`: the finishing run the stop let be (see `spareFinishing`). */
  const stopTurnUnlocked = async (threadId: string, recoverRunning = false, spared?: LiveRun): Promise<void> => {
    const fresh = await threads.get(threadId);
    if (!recoverRunning && fresh?.restartRecovery != null) await threads.update(threadId, { restartRecovery: undefined });
    await stopParked(threadId);
    const run = runs.get(threadId);
    if (spared != null && (run == null || run === spared)) {
      // Waited for all the same, so the record says how that turn ended once
      // this returns.
      if (run != null && !(await settledWithin(run.done, stopTimeoutMs))) {
        log.warn(`线程 ${threadId} 上一轮的收尾在 ${stopTimeoutMs}ms 内没有结束`);
      }
      if (spared.queuePaused === true) {
        // A turn that ended parked on the human is not a finished one: the stop
        // stops it after all.
        await stopParked(threadId);
        await holdQueue(threadId);
      }
      return;
    }
    if (run == null) return;
    if (recoverRunning) {
      await locked(writing, threadId, async () => {
        // Recheck after queued writes: a closed hub may only be finalizing.
        const persisted = await threads.get(threadId);
        if (runs.get(threadId) !== run || run.stopped || run.hub.closed || persisted?.status !== "running" ||
          pendingHumanStatus(persisted.messages) != null || persisted.archivedAt != null || persisted.transition != null ||
          persisted.outcome != null || persisted.workspace?.reclaimed === true || persisted.workspaceState != null ||
          !persisted.messages.some(message => message.role === "user")) return;
        // Fence the turn's finalizer before yielding to persistence. Failure is
        // propagated, never disguised as a successful recoverable shutdown.
        run.stopped = true;
        run.interruptReason = RESTART_INTERRUPT_TEXT;
        await threads.update(threadId, { status: "interrupted", restartRecovery: randomUUID() });
      });
    }
    run.stopped = true;
    run.abort.abort();
    run.hub.interrupt(run.interruptReason ?? STOP_INTERRUPT_TEXT);
    run.hub.close();
    await threads.update(threadId, { status: "interrupted" }).catch((error) => log.warn(`标记线程 ${threadId} 中断失败`, error));
    // An engine that ignores its abort signal must not hold the slot — and
    // with it SIGTERM — forever. After the deadline the run keeps draining in
    // the background, but the thread is startable again.
    const timedOut = await Promise.race([
      run.done.then(
        () => false,
        () => false,
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), stopTimeoutMs).unref?.()),
    ]);
    if (timedOut) {
      log.warn(`线程 ${threadId} 在 ${stopTimeoutMs}ms 内没有停下，关闭引擎并隔离旧回合`);
      // The turn is given up on without its `finally` having run.
      await endBackground(threadId);
      await run.runner?.destroy();
      await run.flush?.();
      await locked(writing, threadId, async () => { run.retired = true; });
      await options.queue?.settleSteers(threadId, [...new Set([...run.acceptedSteers, ...run.deliveringSteers])], true);
      if (runs.get(threadId) === run) runs.delete(threadId);
    }
  };

  const manager: RunManager = {
    start: (threadId, input) => {
      const request: ChatRequest = isChatRequest(input) ? input : { kind: "history", messages: input };
      return startTurn(threadId, request, async (cause) => {
        if (cause === "shutdown") await keepForNextLaunch(threadId, request);
      });
    },

    resumeInterrupted(threadId) {
      // A host operation holds the files still. Keep the recovery request and
      // retry once it releases the task, even if that operation fails.
      if (lifecycle.has(threadId)) {
        deferredRecovery.add(threadId);
        return Promise.resolve();
      }
      // A start like any other, so 停止 and the shutdown reach it while it waits.
      return beginStart(threadId, async (pending) => {
        if (shuttingDown || runs.has(threadId)) return;
        const thread = await threads.get(threadId);
        if (thread?.restartRecovery == null || thread.status !== "interrupted" ||
          thread.archivedAt != null || thread.transition != null || thread.workspace?.reclaimed === true ||
          thread.outcome != null || pendingHumanStatus(thread.messages) != null) return;
        try {
          // A crashed runtime cannot be continued by replaying its tool results.
          // Keep the last completed native session but start a fresh prompt turn.
          await clearContinueFrom(threadId);
          await startTurnUnlocked(threadId, { kind: "prompt", message: {
            id: thread.restartRecovery,
            role: "user",
            parts: [{ type: "text", text: RESTART_RESUME_TEXT }],
          } }, pending, {
            recovery: { id: thread.restartRecovery, note: restartNote(thread, registry[thread.engine]?.statelessTurns !== true) },
            host: true,
          });
          log.info(`线程 ${threadId} 已自动继续意外退出前的任务`);
        } catch (error) {
          // 停止 has let go of the intent already, and the shutdown keeps it for
          // the next launch; a 压缩 that is writing its summary asks again when done.
          if (shuttingDown || pending.abort.signal.aborted) return;
          if (error instanceof ConflictError && (error.code === "recovery_superseded" || error.code === "thread_compacting")) return;
          let fresh = await threads.get(threadId);
          if (fresh == null || runs.has(threadId) || fresh.archivedAt != null || fresh.transition != null ||
            fresh.outcome != null || fresh.workspace?.reclaimed === true || fresh.workspaceState != null) return;
          // The record may have landed before its index write failed. No engine
          // owns this turn: restore the same claim, keeping its message for retry.
          if (fresh.status === "running" && fresh.messages.findLast(message => message.role === "user")?.id === thread.restartRecovery) {
            fresh = await threads.update(threadId, { status: "interrupted", restartRecovery: thread.restartRecovery });
          }
          if (fresh.restartRecovery !== thread.restartRecovery) return;
          log.warn(`线程 ${threadId} 自动继续失败`, error);
          // No timer retries. Keep the durable intent if startup failed, so a
          // second crash or restart cannot silently lose the interrupted task.
          await threads.update(threadId, { error: `自动继续失败：${rawErrorText(error)}`, unread: true });
        }
      });
    },

    async sendQueued(threadId, itemId) {
      const item = await runQueued(threadId, itemId);
      if (item == null) throw new NotFoundError("这条排队消息不存在", "queue_item_not_found");
    },

    dispatchQueue,

    steer: deliverSteer,

    async stop(threadId) {
      // A turn still on its way to becoming a run — waiting for a worktree's
      // setup, say — has nothing below to find. It is cancelled here, before
      // anything is awaited, so it records nothing and starts no engine. One
      // already committed is about to be a run, and the stop queued behind it
      // on the start lock stops that run, as it would any other.
      const cancelled = cancelStarts(threadId, "stop");
      const spared = spareFinishing(threadId, cancelled, "stop");
      // Cancel the restart intent before waiting for the start lock: a 自动继续
      // past its last look then finds it gone and gives up.
      const pending = await threads.get(threadId);
      if (pending?.restartRecovery != null) await threads.update(threadId, { restartRecovery: undefined });
      // What the cancelled starts undo — a queued message going back — is part
      // of this stop: a client reading the task after the 204 sees it done.
      if (cancelled.length > 0 && !(await settledWithin(Promise.all(cancelled.map((start) => start.done)), stopTimeoutMs))) {
        log.warn(`线程 ${threadId} 的待启动回合在 ${stopTimeoutMs}ms 内没有让出`);
      }
      // Every long wait of a start gives way to the cancel above, so the start
      // lock is only ever briefly held now — by a start that has committed.
      return locked(starting, threadId, () => stopTurnUnlocked(threadId, false, spared));
    },

    subscribe(threadId, signal) {
      // A run entry that is still finalizing counts: the hub replays what it
      // buffered and then closes, which is exactly what a reconnecting client
      // needs. Only "no run at all" is a 204.
      const run = runs.get(threadId);
      if (run == null) return undefined;
      return run.hub.subscribe(signal);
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
      if (shuttingDown) throw new ConflictError("服务正在退出", "server_stopping");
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

    async stopAll(options) {
      shuttingDown = true;
      // A start not yet committed gives up now instead of being waited for: one
      // waiting on a worktree's setup could hold the quit for ten minutes, long
      // past the desktop shell's patience (it kills after 20 s, and the engines
      // are orphaned). Nothing of the user's is lost with it — a message goes
      // back into the queue for the next launch (`keepForNextLaunch`,
      // `runQueued`), and a 自动继续 keeps its intent.
      const spared = new Map<string, LiveRun>();
      const starts: PendingStart[] = [];
      for (const [threadId, group] of [...pendingStarts.entries()]) {
        starts.push(...group);
        const run = spareFinishing(threadId, cancelStarts(threadId, "shutdown"), "shutdown");
        if (run != null) spared.set(threadId, run);
      }
      // A committed start is about to be a run: it is let register, and stopped below.
      await Promise.all([...starting.values(), ...starts.map((start) => start.done)]);
      await Promise.all([...runs.keys()].map((threadId) =>
        locked(starting, threadId, () => stopTurnUnlocked(threadId, options?.recoverRunning === true, spared.get(threadId)))));
      // A stateless engine holds nothing — the pending approval is just an open
      // tool part in the stored messages, and the next `start` builds a fresh
      // runner from them — so its runner is dropped and the thread is left
      // exactly as it is. A stateful one keeps its turn inside a runtime that
      // can outlive this process: `suspend()` freezes the turn and leaves that
      // runtime up, and the state it returns is what the next process attaches
      // to. Only when there is no such state — no `suspend`, or it failed — is
      // the pending approval closed, because then the client really would be
      // answering a turn that no longer exists.
      await Promise.all(
        [...parked.entries()].map(async ([threadId, entry]) => {
          if (entry.stateless) {
            parked.delete(threadId);
            await entry.runner.destroy().catch((error) => log.warn(`销毁挂起的引擎失败 (thread ${threadId})`, error));
            return;
          }
          if (entry.runner.suspend != null) {
            try {
              const state = await entry.runner.suspend();
              await threads.saveHarnessState(threadId, state);
              parked.delete(threadId);
              log.info(`线程 ${threadId} 的未完成轮次已挂起，重启后可继续`);
              return;
            } catch (error) {
              // The runner is spent either way (`suspend()` detaches before it
              // can fail on persistence), so fall through to the old path: it
              // closes the pending call and marks the thread interrupted.
              log.warn(`挂起线程 ${threadId} 的未完成轮次失败，改为中断`, error);
            }
          }
          await releaseParked(threadId, RESTART_PENDING_TOOL_TEXT, RESTART_INTERRUPT_TEXT);
        }),
      );
      // A turn parked on a stateless engine is kept for the next launch, but
      // nothing it left running is: no process of ours outlives this one.
      await background.endAll().catch((error: unknown) => log.warn("停止后台命令失败", error));
    },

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

/**
 * 恢复之后的第一轮: the one sentence appended to the last user message of the
 * *converted* history.
 *
 * That message is the one every engine is guaranteed to read — the harness
 * sessions collapse the array down to exactly it — so this reaches Claude Code,
 * Codex and the self-built engine alike without a per-engine hook. It is also
 * why the note lives here rather than on the stored `UIMessage`: the work log
 * goes on showing what the user actually typed.
 */
export function withRestoreNote(messages: ModelMessage[], note: string | undefined): ModelMessage[] {
  if (note == null) return messages;
  const index = messages.findLastIndex((message) => message.role === "user");
  if (index < 0) return messages;
  const message = messages[index]!;
  const content =
    typeof message.content === "string" ? `${message.content}\n\n${note}` : [...message.content, { type: "text" as const, text: note }];
  const next = [...messages];
  next[index] = { ...message, content } as ModelMessage;
  return next;
}

const UNFINISHED_STATUSES: readonly ThreadStatus[] = ["running", "awaiting-approval", "awaiting-input"];

/**
 * A thread left mid-turn on disk with no live run means the server died. Mark
 * it interrupted and close the tool parts its last assistant message left open,
 * so the client renders a finished turn instead of a spinner that never
 * resolves.
 *
 * `awaiting-approval` / `awaiting-input` are resting states waiting on the
 * human, and whether they survive depends on what is left of the turn. On a
 * *stateless* engine (`EngineFactory.statelessTurns`) the whole turn is in the
 * stored messages, so the thread is left untouched and the client's answer
 * still lands. On a stateful one it survives only if the previous process shut
 * down gracefully and froze it: its harness file then carries a `continueFrom`
 * naming a runtime that is still up, and the next turn attaches to it. Without
 * that the turn died with its process, and leaving the approval open would only
 * let the client answer something that is gone — it is closed like the rest.
 * A `running` thread is closed first and given a durable recovery intent, unless
 * its saved parts show it was already waiting for a human. Boot dispatch starts
 * a fresh prompt from that intent; it never executes the old tool calls.
 */
export async function recoverInterruptedThreads(threads: ThreadStore, registry: EngineRegistry, log: Logger = silentLogger): Promise<void> {
  const stateless = statelessEngines(registry);
  const summaries = await threads.list();
  for (const entry of summaries) {
    // The thread file is authoritative: a crash can precede the index write.
    const summary = await threads.get(entry.id);
    if (summary == null) continue;
    // A summary that was being written when the process went is not coming.
    if (summary.compaction != null && summary.compaction.error == null) {
      await threads
        .update(summary.id, { compaction: { ...summary.compaction, error: "服务重启，压缩中断了，再压一次" } })
        .catch((error) => log.warn(`标记线程 ${summary.id} 的压缩中断失败`, error));
    }
    if (entry.status !== summary.status) await threads.update(summary.id, { status: summary.status });
    if (summary.status === "running" || (summary.status === "interrupted" && summary.restartRecovery != null)) {
      const waiting = pendingHumanStatus(summary.messages);
      if (waiting != null) {
        await threads.update(summary.id, { status: waiting, restartRecovery: undefined });
        summary.status = waiting;
      }
    }
    const accepted = summary.queue?.filter((item) => item.accepted || item.delivering || item.promoting) ?? [];
    if (accepted.length > 0 && !UNFINISHED_STATUSES.includes(summary.status)) {
      const record = await threads.get(summary.id);
      if (record != null) {
        await threads
          .update(summary.id, {
            queue:
              summary.status === "idle"
                ? record.queue
                    ?.filter((item) => item.claimed === true || item.accepted !== true)
                    .map((item) => ({ ...item, accepted: false, claimed: false, delivering: false, promoting: false }))
                : record.queue?.filter(item => !item.applied).map(item => ({ ...item, accepted: false, delivering: false, promoting: false })),
          })
          .catch((error) => log.warn(`恢复线程 ${summary.id} 的待处理引导失败`, error));
      }
    }
    // Desktop shutdown saves the intent before aborting. A second crash in
    // that window can leave the interrupted turn's tools and metadata open.
    const recoverable = summary.status === "running" || (summary.status === "interrupted" && summary.restartRecovery != null);
    if (!recoverable && !UNFINISHED_STATUSES.includes(summary.status)) continue;
    if (!recoverable && stateless.has(summary.engine)) continue;
    if (!recoverable && (await threads.loadHarnessState(summary.id).catch(() => undefined))?.continueFrom != null) {
      log.info(`线程 ${summary.id} 的未完成轮次已挂起，等待续跑`);
      continue;
    }
    const record = await threads.get(summary.id);
    if (record == null) continue;
    await threads
      .update(summary.id, {
        messages: withTurnEnd(
          closePendingToolParts(
            record.messages.map((message) => {
              const metadata = message.metadata as ThreadMessageMetadata | undefined;
              return metadata?.run?.stopReason === "running"
                ? {
                    ...message,
                    metadata: { ...metadata, run: { ...metadata.run, stopReason: "unknown", endedAt: new Date().toISOString() } },
                  }
                : message;
            }),
            RESTART_PENDING_TOOL_TEXT,
          ),
          { status: "interrupted", reason: RESTART_INTERRUPT_TEXT },
        ),
        queue: record.queue
          ?.filter(
            (item) =>
              !item.applied && !record.messages.some(
                (message) =>
                  message.id === item.id ||
                  (item.mode !== "steer" && message.parts.some((part) => part.type === "data-steer" && (part as { id?: string }).id === item.id)),
              ),
          )
          .map((item) => ({ ...item, accepted: false, delivering: false, promoting: false, claimed: false })),
        status: "interrupted",
        restartRecovery: recoverable && summary.archivedAt == null &&
          summary.transition == null && summary.workspace?.reclaimed !== true && summary.outcome == null &&
          record.messages.some(message => message.role === "user")
          ? (record.restartRecovery ?? randomUUID()) : undefined,
        error: summary.status === "interrupted" ? (record.error ?? RESTART_INTERRUPT_TEXT) : RESTART_INTERRUPT_TEXT,
      })
      .catch((error) => log.warn(`恢复线程 ${summary.id} 失败`, error));
  }
}

/**
 * Close every tool part the history left hanging. Terminal parts are untouched,
 * so this is idempotent and does not care where the open turn sits — the
 * abandoning prompt is already appended after it by the time this runs.
 */
export function closePendingToolParts(messages: readonly UIMessage[], errorText: string): UIMessage[] {
  return messages.map((message) => (message.role === "assistant" ? closeOpenToolParts(message, errorText) : message));
}

function closeOpenToolParts(message: UIMessage, errorText: string): UIMessage {
  return {
    ...message,
    parts: message.parts.map((part) => {
      if (!isToolUIPart(part)) return part;
      if (part.state === "output-available" || part.state === "output-error" || part.state === "output-denied") return part;
      return toClosedToolPart(part, errorText);
    }),
  };
}

/**
 * The `output-error` rebuild of an open tool part. The union's `output-error`
 * variant forbids the fields the open states carry (`approval`, `output`), so
 * those are taken off before the rest is kept. Dropping `approval` is
 * deliberate: it also stops `convertToModelMessages` from emitting a stale
 * `tool-approval-response` the next engine session could not resolve. What
 * stays is what every state shares — above all a `dynamic-tool`'s `toolName`,
 * without which the client cannot even name the step.
 */
function toClosedToolPart<T extends AnyToolUIPart>(part: T, errorText: string): T {
  const { state: _state, input, output: _output, errorText: _errorText, approval: _approval, ...shared } = part;
  return { ...shared, state: "output-error", input: input ?? {}, errorText } as unknown as T;
}

/**
 * A tool called with no arguments can come back from an engine with no `input`
 * at all. The SDK's reader stores the part that way, and its own validator then
 * rejects every later request carrying that history — the task can never take
 * another message. No input is an empty one. Only `input-streaming` may lack it.
 */
export function withToolInputs(messages: UIMessage[]): UIMessage[] {
  if (!messages.some(hasPartLackingInput)) return messages;
  return messages.map((message) =>
    hasPartLackingInput(message)
      ? { ...message, parts: message.parts.map((part) => (lacksInput(part) ? { ...part, input: {} } : part)) }
      : message,
  );
}

// Also run on a request body before validation, so nothing here trusts its shape.
const hasPartLackingInput = (message: UIMessage): boolean => Array.isArray(message?.parts) && message.parts.some(lacksInput);

const lacksInput = (part: UIMessage["parts"][number]): boolean =>
  typeof part?.type === "string" && isToolUIPart(part) && part.state !== "input-streaming" && part.input === undefined;

/** The same repair on the way in, so a new turn never stores such a part. */
function withChunkInput(chunk: UIMessageChunk): UIMessageChunk {
  if ((chunk.type === "tool-input-available" || chunk.type === "tool-input-error") && chunk.input === undefined) {
    return { ...chunk, input: {} };
  }
  return chunk;
}

/**
 * Where a history failed validation, as a short suffix for the error: which
 * message and which part. The SDK's own error dumps the entire history.
 */
async function locateInvalid(messages: unknown): Promise<string> {
  if (!Array.isArray(messages)) return "";
  for (const [index, message] of (messages as unknown[]).entries()) {
    if ((await safeValidateUIMessages({ messages: [message] })).success) continue;
    const parts: unknown[] = Array.isArray((message as { parts?: unknown })?.parts) ? (message as { parts: unknown[] }).parts : [];
    for (const part of parts) {
      if ((await safeValidateUIMessages({ messages: [{ ...(message as object), parts: [part] }] })).success) continue;
      const type = (part as { type?: unknown })?.type;
      return `：第 ${index + 1} 条消息的 ${typeof type === "string" ? type : "未知"} 一步`;
    }
    return `：第 ${index + 1} 条消息`;
  }
  return "";
}

/**
 * Lift every half-streamed tool part out of a continuation seed. The message is
 * copied, never mutated — the stored history keeps the parts as they were until
 * the turn ends and decides what to do with them.
 */
function dropStreamingToolParts(message: UIMessage): { message: UIMessage; dropped: DroppedToolPart[] } {
  const dropped: DroppedToolPart[] = [];
  const parts: UIMessage["parts"] = [];
  for (const part of message.parts) {
    if (isToolUIPart(part) && part.state === "input-streaming") dropped.push({ index: parts.length, part });
    else parts.push(part);
  }
  return dropped.length === 0 ? { message, dropped } : { message: { ...message, parts }, dropped };
}

/**
 * Close what a finished turn left half-streamed: the calls whose input the
 * engine never finished sending, plus the ones dropped from the continuation
 * seed that it never re-issued (what a denied approval looks like). Anything the
 * continuation did re-issue is already in the message and is left alone.
 */
function settleStreamingToolParts(message: UIMessage | undefined, dropped: readonly DroppedToolPart[] = []): UIMessage | undefined {
  if (message == null) return message;
  const parts = message.parts.map((part) =>
    isToolUIPart(part) && part.state === "input-streaming" ? toClosedToolPart(part, UNEXECUTED_TOOL_TEXT) : part,
  );
  // Ascending by index, so each reinsertion restores the offset for the next.
  for (const { index, part } of dropped) {
    if (parts.some((existing) => isToolUIPart(existing) && existing.toolCallId === part.toolCallId)) continue;
    parts.splice(Math.min(index, parts.length), 0, toClosedToolPart(part, UNEXECUTED_TOOL_TEXT));
  }
  return { ...message, parts };
}
