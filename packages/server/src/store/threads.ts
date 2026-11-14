import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isToolUIPart, type UIMessage } from "ai";
import { ConflictError, NotFoundError } from "../errors.js";
import { repairMessageUsage } from "../message-usage.js";
import type {
  ApplyUndoRecord,
  ChangeStats,
  EngineId,
  HarnessState,
  Logger,
  QueuedMessage,
  ThreadMode,
  ThreadOutcome,
  ThreadPullRequest,
  ThreadRecord,
  ThreadForkOrigin,
  ThreadRestorePoint,
  ThreadStatus,
  ThreadSummary,
  ThreadTransition,
  ThreadWorkspace,
} from "../types.js";
import { silentLogger } from "../types.js";
import { readJsonOrQuarantine, writeJsonAtomic } from "./atomic-file.js";

/** The placeholder a thread carries until its first user message names it. */
export const DEFAULT_THREAD_TITLE = "新任务";

/**
 * What a thread id may look like. It names files — `threads/<id>.json`,
 * `plans/<id>.md`, `attachments/<id>` — so nothing that can climb out of a
 * directory is one. That is not academic: Hono decodes `%2F` in a route
 * parameter, so a request for `x%2F..%2F..` hands a handler the id `x/../..`.
 */
const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const isThreadId = (value: unknown): value is string => typeof value === "string" && THREAD_ID_PATTERN.test(value);

/** The id itself, or the same 404 a thread that does not exist gets: what is not an id names no thread. */
export function assertThreadId(value: string): string {
  if (!isThreadId(value)) throw new NotFoundError("线程不存在", "thread_not_found");
  return value;
}

interface ThreadIndexFile {
  version: 1;
  threads: ThreadSummary[];
}

/**
 * Marks a thread file's name as a pre-compact snapshot, not a record: an older
 * build's 压缩 replaced the history and kept the old one beside it, as
 * `<id>.pre-compact.<ts>.json`. None are written any more; the ones on disk
 * are skipped by the index and removed with their thread.
 */
const PRE_COMPACT_INFIX = ".pre-compact.";

/**
 * A running turn's saves, between two full writes of the thread file.
 *
 * A turn saves about once a second, and all that changes is the end of the
 * conversation: the message that started the turn (its run record) and the
 * answer being written. Rewriting the whole file for that costs the size of
 * the task every second. Instead `<id>.live.jsonl` takes one line per changed
 * part, appended; the thread file is still written whole when the turn starts,
 * when it ends, and on every other change, and each of those writes drops the
 * log. A reader after a crash lays the log over the file it was written on top
 * of, recognised by the file's `updatedAt`.
 *
 * Lines: `{ base, k, n }` opens a tail — messages from index `k` on, `n` in all,
 * over the file stamped `base`; `{ m, h }` is tail message `m`'s id, role and
 * metadata; `{ m, p, v }` its part `p`; `{ m, l }` its number of parts, when
 * that shrank.
 */
const LIVE_SUFFIX = ".live.jsonl";
/** Past this the next save is a full write, which starts the log over. */
const LIVE_LOG_LIMIT = 4 * 1024 * 1024;
/** A tail longer than this is not the end of a turn; it is written whole. */
const LIVE_TAIL_LIMIT = 8;

interface LiveTailMessage {
  header: string;
  /** Each part as last written. */
  parts: string[];
  /** Parts before this index are settled and are not looked at again. */
  settled: number;
}

interface LiveState {
  /** `updatedAt` of the thread file the log sits on top of. */
  stamp: string;
  engine: EngineId;
  /** The messages of that file, as the caller handed them over: compared by identity. */
  base: readonly UIMessage[];
  /** The newest messages saved, whole. What a reader in this process gets. */
  current: UIMessage[];
  k: number;
  n: number;
  tail: LiveTailMessage[];
  bytes: number;
}

/** A part the stream is done with. A settled part is written once. */
function isSettledPart(part: UIMessage["parts"][number]): boolean {
  if (part.type === "text" || part.type === "reasoning") return part.state !== "streaming";
  if (isToolUIPart(part)) {
    return (part.state === "output-available" && part.preliminary !== true) || part.state === "output-error" || part.state === "output-denied";
  }
  // Data parts are replaced by id (a steer gets its receipt later); the rest never change.
  return !part.type.startsWith("data-");
}

/** The messages a log describes, laid over the thread file it was written on top of. */
function foldLiveLog(messages: UIMessage[], stamp: string, log: string): UIMessage[] {
  let k = -1;
  let tail: { id?: string; role?: UIMessage["role"]; metadata?: unknown; parts: UIMessage["parts"] }[] = [];
  for (const line of log.split("\n")) {
    if (line === "") continue;
    let entry: { base?: string; k?: number; n?: number; m?: number; h?: { id: string; role: UIMessage["role"]; metadata?: unknown }; p?: number; v?: UIMessage["parts"][number]; l?: number };
    try {
      entry = JSON.parse(line);
    } catch {
      // A line cut short by the crash: everything before it stands.
      break;
    }
    if (entry.base != null) {
      // Written over another version of the file: not ours to apply.
      if (entry.base !== stamp || entry.k == null || entry.n == null) return messages;
      k = entry.k;
      tail = Array.from({ length: Math.max(0, entry.n - entry.k) }, () => ({ parts: [] }));
      continue;
    }
    const message = entry.m == null ? undefined : tail[entry.m];
    if (message == null) continue;
    if (entry.h != null) Object.assign(message, { id: entry.h.id, role: entry.h.role, metadata: entry.h.metadata });
    else if (entry.p != null && entry.v != null) message.parts[entry.p] = entry.v;
    else if (entry.l != null) message.parts.length = entry.l;
  }
  if (k < 0 || k > messages.length) return messages;
  const added = tail.flatMap((message): UIMessage[] =>
    message.id == null || message.role == null
      ? []
      : [{ id: message.id, role: message.role, ...(message.metadata !== undefined ? { metadata: message.metadata } : {}), parts: message.parts.filter((part) => part != null) }],
  );
  return [...messages.slice(0, k), ...added];
}

export interface CreateThreadInput {
  projectId: string;
  title?: string;
  engine: EngineId;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  contextWindow?: number;
  /** 模式 of the first turn. Omitted (or `agent`) leaves the field off the record. */
  mode?: ThreadMode;
  workspaceState?: ThreadRecord["workspaceState"];
  /** 分叉: the history the task starts with, and where it was cut from. */
  messages?: UIMessage[];
  forkedFrom?: ThreadForkOrigin;
}

export type ThreadPatch = Partial<{
  consumeQueueIds: string[];
  /** Atomic recovery claim; rejects if the task was changed while startup awaited I/O. */
  consumeRestartRecovery: string;
  restartRecovery: string | undefined;
  taskState: ThreadRecord["taskState"];
  title: string;
  /** Only ever changed on a thread with no messages; the route enforces that. */
  engine: EngineId;
  model: string | undefined;
  reasoningEffort: string | undefined;
  serviceTier: string | undefined;
  contextWindow: number | undefined;
  /** `undefined` (or `agent`) clears it back to 直接动手. */
  mode: ThreadMode | undefined;
  status: ThreadStatus;
  error: string | undefined;
  /** 未读. `false` is 已读, which is the absence of the field. */
  unread: boolean | undefined;
  /** Deferred worktree creation state; undefined once ready. */
  workspaceState: ThreadRecord["workspaceState"] | undefined;
  /** Attached right after the worktree is created, cleared when it is removed. */
  workspace: ThreadWorkspace | undefined;
  /** 任务基线 of a main-checkout task: set on its first turn, moved forward by 提交. */
  baselineCommit: string | undefined;
  /** 收口 result. `undefined` clears it, which a new turn does. */
  outcome: ThreadOutcome | undefined;
  /** The PR link. Deliberately *not* cleared by a new turn — an opened PR stays open. */
  pr: ThreadPullRequest | undefined;
  /** 撤销带回 record. `undefined` drops it: 归档 does, and so does the undo itself. */
  applyUndo: ApplyUndoRecord | undefined;
  /** 恢复后停在哪里. `undefined` means 最新 — what a new turn and 「回到最新」 both set. */
  restoredTo: ThreadRestorePoint | undefined;
  forkedFrom: ThreadForkOrigin | undefined;
  changeStats: ChangeStats | undefined;
  /** 排队的消息. An empty array clears it — the field is never stored empty. */
  queue: QueuedMessage[] | undefined;
  /** `undefined` un-archives. */
  archivedAt: string | undefined;
  /** 压缩中, or why the last one failed. `undefined` once it is over, or superseded. */
  compaction: ThreadRecord["compaction"] | undefined;
  /** 归档中 / 恢复中. `undefined` once the worktree side of it is done — or taken back. */
  transition: ThreadTransition | undefined;
  /** Goes with `transition: "archiving"`, and away once the move is done or taken back. */
  archivePreserveChanges: true | undefined;
  messages: UIMessage[];
}>;

/** A precondition on the stored record, checked inside the very write it guards. */
export interface ThreadUpdateGuard {
  /**
   * Refuse with a 409 (`thread_changed`) unless the stored status is still
   * this one: a cleanup that writes a status after the fact must not overwrite
   * a turn that started meanwhile.
   */
  status?: ThreadStatus;
}

export interface ThreadStore {
  list(): Promise<ThreadSummary[]>;
  get(id: string): Promise<ThreadRecord | undefined>;
  create(input: CreateThreadInput): Promise<ThreadRecord>;
  update(id: string, patch: ThreadPatch, guard?: ThreadUpdateGuard): Promise<ThreadRecord>;
  /**
   * Mid-turn message persist: writes only that thread's file, and neither
   * rewrites the index nor notifies subscribers. The run's final `update()`
   * does both.
   */
  saveMessages(id: string, messages: UIMessage[]): Promise<void>;
  remove(id: string): Promise<void>;
  saveHarnessState(id: string, state: HarnessState): Promise<void>;
  loadHarnessState(id: string): Promise<HarnessState | undefined>;
  subscribe(listener: () => void): () => void;
  /** Test seam: how many per-key write chains are still held. Zero once every call has settled. */
  stats(): { chains: number };
}

const isRecord = (value: unknown): value is ThreadRecord =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as ThreadRecord).id === "string" &&
  Array.isArray((value as ThreadRecord).messages);

const isIndexFile = (value: unknown): value is ThreadIndexFile =>
  typeof value === "object" && value !== null && Array.isArray((value as ThreadIndexFile).threads);

/**
 * Both payloads are optional: a file may carry the last finished turn's
 * `resumeFrom`, a suspended turn's `continueFrom`, both, or — right after a
 * suspended turn was given up on — neither. Only the session id is structural.
 */
const isHarnessState = (value: unknown): value is HarnessState =>
  typeof value === "object" && value !== null && typeof (value as HarnessState).sessionId === "string";

/** Approvals the UI still has to answer: tool parts parked in `approval-requested`. */
export function countPendingApprovals(messages: readonly UIMessage[]): number {
  let count = 0;
  for (const message of messages) {
    for (const part of message.parts) {
      if (isToolUIPart(part) && part.state === "approval-requested") count += 1;
    }
  }
  return count;
}

export function summarize(record: ThreadRecord): ThreadSummary {
  // `applyUndo` is destructured only to keep it out of `rest`.
  const { messages, queue, applyUndo: _applyUndo, taskState: _taskState, ...rest } = record;
  return {
    ...rest,
    ...(queue ? { queue: queue.map(({ files, ...item }) => ({
      ...item,
      ...(files?.length ? { files: files.map(({ type, mediaType, filename }) => ({ type, mediaType, ...(filename === undefined ? {} : { filename }) })) } : {}),
    })) } : {}),
    messageCount: messages.length,
    pendingApprovals: countPendingApprovals(messages),
  };
}

/**
 * One file per thread plus a small index, under `<dataDir>/threads/`.
 * Every write to a given thread goes through that thread's own promise chain,
 * so a throttled mid-turn persist can never land after the final one.
 */
export function createThreadStore(dataDir: string, log: Logger = silentLogger): ThreadStore {
  const dir = join(dataDir, "threads");
  const indexPath = join(dir, "index.json");
  const recordPath = (id: string) => join(dir, `${assertThreadId(id)}.json`);
  const harnessPath = (id: string) => join(dir, `${assertThreadId(id)}.harness.json`);

  const listeners = new Set<() => void>();
  const chains = new Map<string, Promise<unknown>>();
  let index: ThreadSummary[] | undefined;
  let ready: Promise<void> | undefined;

  /** Serializes work per key; the chain never rejects, so one failure cannot poison the next call. */
  const serialize = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = chains.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.then(
      () => {},
      () => {},
    );
    chains.set(key, tail);
    // Once nothing is queued behind it a chain is dead weight — a key for every
    // thread ever touched (and its harness file), for as long as the server runs.
    // A call that came in meanwhile has replaced `tail` and keeps the entry alive.
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return next;
  };

  const livePath = (id: string) => join(dir, `${id}${LIVE_SUFFIX}`);
  /** Turns of this process that are being saved to a log. */
  const lives = new Map<string, LiveState>();
  /** Threads whose log outlived the process that wrote it. */
  const leftoverLogs = new Set<string>();

  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        log.warn("线程变更监听器抛错", error);
      }
    }
  };

  const rebuildIndex = async (previous?: ThreadSummary[]): Promise<ThreadSummary[]> => {
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const entry of entries) {
      const id = entry.endsWith(LIVE_SUFFIX) ? entry.slice(0, -LIVE_SUFFIX.length) : undefined;
      if (id != null && !lives.has(id)) leftoverLogs.add(id);
    }
    const summaries: ThreadSummary[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry === "index.json" || entry.endsWith(".harness.json") || entry.includes(PRE_COMPACT_INFIX))
        continue;
      const id = entry.slice(0, -".json".length);
      const record = isThreadId(id) ? await readRecord(id) : await readJsonOrQuarantine<ThreadRecord>(join(dir, entry), { validate: isRecord, log });
      if (record != null) summaries.push(summarize(record));
    }
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (JSON.stringify(previous) !== JSON.stringify(summaries)) {
      await writeJsonAtomic(indexPath, { version: 1, threads: summaries } satisfies ThreadIndexFile);
    }
    return summaries;
  };

  const ensureReady = (): Promise<void> => {
    ready ??= (async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = await readJsonOrQuarantine<ThreadIndexFile>(indexPath, { validate: isIndexFile, log });
      // A record and its index cannot be renamed atomically together. The
      // records are authoritative, including a crash between those writes.
      index = await rebuildIndex(file?.threads);
    })();
    return ready;
  };

  const writeIndex = () =>
    serialize("\0index", async () => {
      await writeJsonAtomic(indexPath, { version: 1, threads: index ?? [] } satisfies ThreadIndexFile);
    });

  const putSummary = (summary: ThreadSummary) => {
    const current = index ?? [];
    const position = current.findIndex((entry) => entry.id === summary.id);
    if (position >= 0) current[position] = summary;
    else current.unshift(summary);
    index = current;
  };

  const readRecord = async (id: string) => {
    const record = await readJsonOrQuarantine<ThreadRecord>(recordPath(id), { validate: isRecord, log });
    if (record == null) return record;
    const live = lives.get(id);
    if (live != null) {
      // A turn of this process: its newest save, whether or not the file has it
      // yet. The file is whole up to the tail; the tail is copied so a caller
      // gets messages of its own, as it does when everything comes off the disk.
      // Only over the file the log was written on top of: a full write replaces
      // the file a moment before it drops the log, and the new file is complete.
      if (live.k >= 0 && record.updatedAt === live.stamp) {
        record.messages = [...record.messages.slice(0, live.k), ...structuredClone(live.current.slice(live.k))];
      }
    } else if (leftoverLogs.has(id)) {
      // A turn a previous process was cut off in.
      const saved = await readFile(livePath(id), "utf8").catch(() => undefined);
      if (saved != null) record.messages = foldLiveLog(record.messages, record.updatedAt, saved);
    }
    // Immediately correct API reads; persist on the next normal write without
    // making a read race a live run or changing the task's activity timestamp.
    record.messages = repairMessageUsage(record.messages, record.engine);
    return record;
  };

  /** The whole thread file, replaced. Whatever the log held is in it now. */
  const writeRecord = async (id: string, record: ThreadRecord) => {
    await writeJsonAtomic(recordPath(id), record);
    if (lives.has(id) || leftoverLogs.has(id)) {
      await rm(livePath(id), { force: true });
      leftoverLogs.delete(id);
    }
  };

  /** Start a turn's log over, on top of the file just written with `messages`. */
  const resetLive = (id: string, record: ThreadRecord, messages: UIMessage[]) => {
    lives.set(id, { stamp: record.updatedAt, engine: record.engine, base: messages, current: messages, k: -1, n: -1, tail: [], bytes: 0 });
  };

  /**
   * Append what changed since the last save. False when this save is not the
   * end of the conversation moving on — the caller writes the file whole.
   */
  const appendLive = async (id: string, live: LiveState, messages: UIMessage[]): Promise<boolean> => {
    if (live.bytes > LIVE_LOG_LIMIT) return false;
    let k = 0;
    while (k < live.base.length && k < messages.length && live.base[k] === messages[k]) k += 1;
    // Something before the turn changed, or the conversation got shorter.
    if (messages.length - k > LIVE_TAIL_LIMIT || messages.length < k) return false;
    const lines: string[] = [];
    if (k !== live.k || messages.length !== live.n) {
      live.k = k;
      live.n = messages.length;
      live.tail = [];
      lines.push(JSON.stringify({ base: live.stamp, k, n: messages.length }));
    }
    repairMessageUsage(messages.slice(k), live.engine).forEach((message, m) => {
      const written = (live.tail[m] ??= { header: "", parts: [], settled: 0 });
      const header = JSON.stringify({ id: message.id, role: message.role, metadata: message.metadata });
      if (header !== written.header) {
        written.header = header;
        lines.push(`{"m":${m},"h":${header}}`);
      }
      if (message.parts.length < written.parts.length) {
        written.parts.length = message.parts.length;
        written.settled = Math.min(written.settled, message.parts.length);
        lines.push(`{"m":${m},"l":${message.parts.length}}`);
      }
      for (let p = written.settled; p < message.parts.length; p++) {
        const part = JSON.stringify(message.parts[p]);
        if (part === written.parts[p]) continue;
        written.parts[p] = part;
        lines.push(`{"m":${m},"p":${p},"v":${part}}`);
      }
      while (written.settled < message.parts.length && isSettledPart(message.parts[written.settled]!)) written.settled += 1;
    });
    if (lines.length > 0) {
      const text = `${lines.join("\n")}\n`;
      const handle = await open(livePath(id), "a", 0o600);
      try {
        await handle.appendFile(text);
        await handle.datasync();
      } finally {
        await handle.close();
      }
      live.bytes += text.length;
    }
    live.current = messages;
    return true;
  };

  return {
    async list() {
      await ensureReady();
      return [...(index ?? [])];
    },

    async get(id) {
      await ensureReady();
      return readRecord(id);
    },

    async create(input) {
      await ensureReady();
      const now = new Date().toISOString();
      const record: ThreadRecord = {
        version: 1,
        id: randomUUID(),
        projectId: input.projectId,
        title: input.title?.trim() || DEFAULT_THREAD_TITLE,
        engine: input.engine,
        ...(input.model != null ? { model: input.model } : {}),
        ...(input.reasoningEffort != null ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.serviceTier != null ? { serviceTier: input.serviceTier } : {}),
        ...(input.contextWindow != null ? { contextWindow: input.contextWindow } : {}),
        ...(input.mode === "plan" ? { mode: "plan" as const } : {}),
        status: "idle",
        ...(input.workspaceState != null ? { workspaceState: input.workspaceState } : {}),
        createdAt: now,
        updatedAt: now,
        messages: repairMessageUsage(input.messages ?? [], input.engine),
        ...(input.forkedFrom != null ? { forkedFrom: input.forkedFrom } : {}),
      };
      await serialize(record.id, () => writeJsonAtomic(recordPath(record.id), record));
      putSummary(summarize(record));
      await writeIndex();
      notify();
      return record;
    },

    async update(id, patch, guard) {
      await ensureReady();
      const updated = await serialize(id, async () => {
        const current = await readRecord(id);
        if (current == null) throw new NotFoundError(`线程不存在: ${id}`, "thread_not_found");
        if (guard?.status != null && current.status !== guard.status) {
          throw new ConflictError("任务状态在这期间有了变化，没有覆盖", "thread_changed");
        }
        if (patch.consumeRestartRecovery != null && (current.restartRecovery !== patch.consumeRestartRecovery ||
          current.status !== "interrupted" || current.archivedAt != null || current.transition != null ||
          current.workspace?.reclaimed === true || current.workspaceState != null || current.outcome != null)) {
          throw new ConflictError("任务状态已改变，取消自动继续", "recovery_superseded");
        }
        const next: ThreadRecord = {
          ...current,
          ...("title" in patch && patch.title != null ? { title: patch.title } : {}),
          ...("engine" in patch && patch.engine != null ? { engine: patch.engine } : {}),
          ...("status" in patch && patch.status != null ? { status: patch.status } : {}),
          ...("messages" in patch && patch.messages != null ? { messages: patch.messages } : {}),
          // Reading a task or reconciling cached Git stats is bookkeeping.
          // Neither should move the task in the activity-sorted sidebar.
          updatedAt: Object.keys(patch).every((key) => key === "unread" || key === "changeStats")
            ? current.updatedAt
            : new Date().toISOString(),
        };
        if (patch.consumeQueueIds) {
          const consumed = new Set(patch.consumeQueueIds);
          next.queue = (current.queue ?? []).filter((item) => !consumed.has(item.id));
          if (!next.queue.length) delete next.queue;
        }
        if ("restartRecovery" in patch) {
          if (patch.restartRecovery == null) delete next.restartRecovery;
          else next.restartRecovery = patch.restartRecovery;
        }
        // Explicit lifecycle changes cancel boot intent, even if later undone.
        if (patch.consumeRestartRecovery != null || patch.archivedAt != null || patch.transition != null ||
          patch.workspace?.reclaimed === true || patch.outcome != null) delete next.restartRecovery;
        if ("taskState" in patch) {
          if (patch.taskState == null) delete next.taskState;
          else next.taskState = patch.taskState;
        }
        // `exactOptionalPropertyTypes`: clearing an optional field means deleting it.
        if ("model" in patch) {
          if (patch.model == null) delete next.model;
          else next.model = patch.model;
        }
        if ("reasoningEffort" in patch) {
          if (patch.reasoningEffort == null) delete next.reasoningEffort;
          else next.reasoningEffort = patch.reasoningEffort;
        }
        if ("contextWindow" in patch) {
          if (patch.contextWindow == null) delete next.contextWindow;
          else next.contextWindow = patch.contextWindow;
        }
        if ("serviceTier" in patch) {
          if (patch.serviceTier == null) delete next.serviceTier;
          else next.serviceTier = patch.serviceTier;
        }
        // `agent` is the absence of a mode, so it is stored as one.
        if ("mode" in patch) {
          if (patch.mode !== "plan") delete next.mode;
          else next.mode = "plan";
        }
        if ("error" in patch) {
          if (patch.error == null) delete next.error;
          else next.error = patch.error;
        }
        // 已读 is the absence of a flag, so it is stored as one.
        if ("unread" in patch) {
          if (patch.unread !== true) delete next.unread;
          else next.unread = true;
        }
        if ("workspaceState" in patch) {
          if (patch.workspaceState == null) delete next.workspaceState;
          else next.workspaceState = patch.workspaceState;
        }
        if ("workspace" in patch) {
          if (patch.workspace == null) delete next.workspace;
          else next.workspace = patch.workspace;
        }
        if ("baselineCommit" in patch) {
          if (patch.baselineCommit == null) delete next.baselineCommit;
          else next.baselineCommit = patch.baselineCommit;
        }
        if ("outcome" in patch) {
          if (patch.outcome == null) delete next.outcome;
          else next.outcome = patch.outcome;
        }
        if ("pr" in patch) {
          if (patch.pr == null) delete next.pr;
          else next.pr = patch.pr;
        }
        if ("applyUndo" in patch) {
          if (patch.applyUndo == null) delete next.applyUndo;
          else next.applyUndo = patch.applyUndo;
        }
        if ("forkedFrom" in patch) {
          if (patch.forkedFrom == null) delete next.forkedFrom;
          else next.forkedFrom = patch.forkedFrom;
        }
        if ("restoredTo" in patch) {
          if (patch.restoredTo == null) delete next.restoredTo;
          else next.restoredTo = patch.restoredTo;
        }
        if ("changeStats" in patch) {
          if (patch.changeStats == null) delete next.changeStats;
          else next.changeStats = patch.changeStats;
        }
        // An empty queue is the absence of one, so it is stored as one.
        if ("queue" in patch) {
          if (patch.queue == null || patch.queue.length === 0) delete next.queue;
          else {
            const consumed = new Set(
              next.messages.flatMap((message) => [
                ...(message.role === "user" ? [message.id] : []),
                ...message.parts.flatMap((part) =>
                  part.type === "data-steer" && (part as { data?: { receipt?: boolean } }).data?.receipt !== true && typeof (part as { id?: unknown }).id === "string" ? [(part as { id: string }).id] : [],
                ),
              ]),
            );
            next.queue = patch.queue.filter((item) => !consumed.has(item.id));
            if (!next.queue.length) delete next.queue;
          }
        }
        if ("archivedAt" in patch) {
          if (patch.archivedAt == null) delete next.archivedAt;
          else next.archivedAt = patch.archivedAt;
        }
        if ("transition" in patch) {
          if (patch.transition == null) delete next.transition;
          else next.transition = patch.transition;
        }
        if ("compaction" in patch) {
          if (patch.compaction == null) delete next.compaction;
          else next.compaction = patch.compaction;
        }
        if ("archivePreserveChanges" in patch) {
          if (patch.archivePreserveChanges == null) delete next.archivePreserveChanges;
          else next.archivePreserveChanges = patch.archivePreserveChanges;
        }
        // What the caller holds, before the repair copies anything: the log compares by identity.
        const held = "messages" in patch && patch.messages != null ? patch.messages : (lives.get(id)?.current ?? next.messages);
        next.messages = repairMessageUsage(next.messages, next.engine);
        await writeRecord(id, next);
        // A turn still running keeps logging on top of this write; any other state has no use for one.
        if (lives.has(id) && next.status === "running") resetLive(id, next, held);
        else lives.delete(id);
        return next;
      });
      putSummary(summarize(updated));
      await writeIndex();
      notify();
      return updated;
    },

    async saveMessages(id, messages) {
      await ensureReady();
      await serialize(id, async () => {
        const live = lives.get(id);
        if (live != null && (await appendLive(id, live, messages))) return;
        const current = await readRecord(id);
        if (current == null) return;
        const record = { ...current, messages: repairMessageUsage(messages, current.engine), updatedAt: new Date().toISOString() } satisfies ThreadRecord;
        await writeRecord(id, record);
        resetLive(id, record, messages);
      });
    },

    async remove(id) {
      await ensureReady();
      await serialize(id, async () => {
        await rm(recordPath(id), { force: true });
        await rm(harnessPath(id), { force: true });
        await rm(livePath(id), { force: true });
        lives.delete(id);
        leftoverLogs.delete(id);
        const entries = await readdir(dir).catch(() => [] as string[]);
        await Promise.all(
          entries
            .filter((entry) => entry.startsWith(`${id}${PRE_COMPACT_INFIX}`))
            .map((entry) => rm(join(dir, entry), { force: true }).catch(() => {})),
        );
      });
      index = (index ?? []).filter((entry) => entry.id !== id);
      await writeIndex();
      notify();
    },

    async saveHarnessState(id, state) {
      await ensureReady();
      await serialize(`${id}\0harness`, () => writeJsonAtomic(harnessPath(id), state, { mode: 0o600 }));
    },

    async loadHarnessState(id) {
      await ensureReady();
      return readJsonOrQuarantine<HarnessState>(harnessPath(id), { validate: isHarnessState, log });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    stats: () => ({ chains: chains.size }),
  };
}
