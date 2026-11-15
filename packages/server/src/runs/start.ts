/**
 * Starting a turn: the pre-flight a request goes through before it is a run,
 * and the start itself as something 停止 and the shutdown can still reach
 * (`PendingStart`). `startTurnUnlocked` is the one path into `runTurn`.
 */
import { safeValidateUIMessages, type FileUIPart, type UIMessage } from "ai";
import { alwaysAllowed, answerOpenTurn, answersIn, ContinuationStaleError, type ChatRequest } from "../chat-request.js";
import type { ChunkHub } from "../chunk-hub.js";
import { createChunkHub } from "../chunk-hub.js";
import { BadRequestError, ConflictError, NotFoundError } from "../errors.js";
import { forkNote } from "../fork.js";
import { projectOfThread } from "../no-project.js";
import { restoreNote } from "../restore.js";
import { withoutPromotedSteers } from "../steer.js";
import { DEFAULT_THREAD_TITLE } from "../store/threads.js";
import type { MessageCheckpoint, ThreadMessageMetadata, ThreadRecord } from "../types.js";
import { exists } from "../workspace.js";
import { reclaimMissingWorktree } from "../workspace-lifecycle.js";
import { whenSetupSettled } from "../worktree-setup.js";
import { locked, TurnStartCancelledError, untilAborted, type CancelCause, type LiveRun, type PendingStart, type RunContext } from "./context.js";
import { runBlock, RUN_CHECKS } from "./eligibility.js";
import { deriveThreadTitle, locateInvalid, mergeIncoming, promptCandidate, withAfterFallback, withCheckpoint, withTurnEnd } from "./history.js";
import { ABANDONED_TURN_TEXT } from "./texts.js";
import { closePendingToolParts, dropStreamingToolParts, withToolInputs } from "./tool-parts.js";

export function createTurnStarts(
  ctx: Pick<
    RunContext,
    "threads" | "projects" | "settings" | "registry" | "dataDir" | "options" | "log" | "shuttingDown" | "runs" | "owners" | "starting" | "pendingStarts" | "finishing" | "parked" | "lifecycle"
  >,
  deps: {
    /** `runs/turn.ts` */
    runTurn: (thread: ThreadRecord, incoming: UIMessage[], run: LiveRun, note?: string) => Promise<void>;
    /** `runs/turn-snapshots.ts` */
    checkpointForTurn: (thread: ThreadRecord) => Promise<{ checkpoint: MessageCheckpoint; repoPath: string } | undefined>;
    recordBaseline: (thread: ThreadRecord, repoPath: string, commit: string) => Promise<ThreadRecord>;
  },
) {
  const { threads, projects, settings, registry, dataDir, options, log, runs, owners, starting, pendingStarts, finishing, parked, lifecycle } = ctx;
  const { runTurn, checkpointForTurn, recordBaseline } = deps;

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
    const continueWith = async (answers: Parameters<typeof answerOpenTurn>[1]): Promise<{ continued: UIMessage[] }> => {
      // Answers continue a turn that is waiting for them, and only that. A turn
      // that was stopped, or failed, has every call closed — which reads like a
      // step whose answers are all in (`readyToContinue`), and a client whose
      // stream ended that way used to post on and start the turn again, undoing
      // a 停止 clicked in another window.
      if (thread.status !== "awaiting-approval" && thread.status !== "awaiting-input") throw new ContinuationStaleError();
      const continued = answerOpenTurn(thread.messages, answers);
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
    // Held to the record like `answers`: a posted copy that carries nothing the
    // turn waits for is stale, it does not open a turn of its own.
    if (last.role === "assistant" && request.kind === "history") return continueWith(answersIn(last));
    if (last.role !== "user") throw new BadRequestError("新消息必须是用户消息", "invalid_messages");
    const position = thread.messages.findIndex((message) => message.id === last.id);
    const unanswered = position === thread.messages.length - 1 && thread.messages[position]?.role === "user";
    if (!host && position >= 0 && !unanswered) {
      throw new ConflictError("这条消息已经在对话里了，不能再发一次", "message_exists");
    }
    return { prompt: last };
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
   * asked: an HTTP `POST /api/chat/:id`, the 排队 dispatcher (`runs/dispatch.ts`), or the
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
    if (ctx.shuttingDown) throw new ConflictError("服务正在退出", "server_stopping");
    const active = runs.get(threadId);
    if (active != null) {
      if (active.stopped) throw new ConflictError("引擎仍在停止，请稍后重试", "thread_stopping");
      if (!active.hub.closed) throw new ConflictError("这个任务正在运行，等它结束或先停止", "thread_running");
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
    // The first thing in the way, in the order `runBlock` looks; each is its own 409.
    const blocked = runBlock(thread, RUN_CHECKS.start);
    if (blocked === "archived") throw new ConflictError("任务已归档，请先取消归档", "thread_archived");
    // 归档中 / 恢复中: the worktree is being taken apart or put back.
    if (blocked === "transitioning") {
      throw new ConflictError(`任务正在${thread.transition === "archiving" ? "归档" : "恢复"}，稍等`, "thread_transitioning");
    }
    if (blocked === "workspace-pending") {
      throw new ConflictError(thread.error ?? "工作目录尚未就绪，请稍后重试", "workspace_not_ready");
    }
    // 压缩中: the summary is appended when it is done, and a turn writing the
    // history meanwhile would lose it. The client queues instead.
    if (blocked === "compacting") {
      throw new ConflictError("正在压缩上下文，压完再发", "thread_compacting");
    }
    if (blocked === "reclaimed") {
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
    if (ctx.shuttingDown) throw new ConflictError("服务正在退出", "server_stopping");
    pending.committed = true;
    // 「一直允许」: the list is written here, with the answer it came with — held
    // against the record and taken, past the last point a 停止 or a refusal
    // could leave the card open — and before the turn that continues reads it.
    const always = request.kind === "answers" ? alwaysAllowed(request.answers) : [];
    if (always.length > 0) {
      const allowed = (await settings.get()).allowlist;
      const added = always.filter((name) => !allowed.includes(name));
      if (added.length > 0) await settings.update({ allowlist: [...allowed, ...added] });
    }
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
    // The run is there to be joined before the record says 运行中: a page that
    // reads that status asks for the stream at once, and one told 「nothing to
    // join」 in the gap — the baseline below can take a while — does not ask
    // again until the record next changes, which for a turn that starts with a
    // long, silent command is not soon.
    //
    // The seed is set here too: `runTurn` gets to its own copy only after its
    // first await.
    const continued = messages.at(-1);
    if (continued?.role === "assistant") run.seed = dropStreamingToolParts(continued).message;
    runs.set(threadId, run);
    owners.set(threadId, run);
    let current: ThreadRecord;
    try {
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
      current = taken != null ? await recordBaseline(updated, taken.repoPath, taken.checkpoint.commit) : updated;
    } catch (error) {
      // The turn never began: nothing is left for a later start to trip over.
      run.hub.close();
      if (runs.get(threadId) === run) runs.delete(threadId);
      if (owners.get(threadId) === run) owners.delete(threadId);
      throw error;
    }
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

  return { startTurnUnlocked, beginStart, cancelStarts, spareFinishing, startTurn, keepForNextLaunch };
}
