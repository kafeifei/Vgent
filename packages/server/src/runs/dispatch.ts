/** 排队 dispatch: sending the next queued message once a task is really free, and holding the queue when it is not. */
import type { ChatRequest } from "../chat-request.js";
import type { ChunkHub } from "../chunk-hub.js";
import { ConflictError } from "../errors.js";
import type { QueuedMessage } from "../types.js";
import { locked, TurnStartCancelledError, type CancelCause, type RunContext } from "./context.js";
import { mayRunNow, RUN_CHECKS } from "./eligibility.js";

export function createQueueDispatch(
  ctx: Pick<RunContext, "threads" | "options" | "log" | "runs" | "dispatching" | "lifecycle">,
  deps: {
    /** `runs/start.ts` */
    startTurn: (
      threadId: string,
      request: ChatRequest,
      onCancelled?: (cause: CancelCause) => Promise<void>,
      origin?: { host?: boolean },
    ) => Promise<ChunkHub>;
  },
) {
  const { threads, options, log, runs, dispatching, lifecycle } = ctx;
  const { startTurn } = deps;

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
   *
   * Nor is a task picked that a start would turn away: one whose worktree was
   * reclaimed, is still being made or could not be made. Its queue stays as it
   * is, untouched, and whatever puts the directory there asks again — 恢复工作目录
   * through `wakeAfterOperation`, a deferred creation through `createApp`.
   */
  const dispatchQueue = (threadId: string): Promise<void> =>
    locked(dispatching, threadId, async () => {
      // 压缩中: whatever queued up meanwhile goes out once the summary is in.
      if (options.queue == null || runs.has(threadId) || lifecycle.has(threadId)) return;
      const thread = await threads.get(threadId).catch(() => undefined);
      if (thread == null || !mayRunNow(thread, RUN_CHECKS.queueDispatch)) return;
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

  return { holdQueue, runQueued, dispatchQueue, scheduleDispatch };
}
