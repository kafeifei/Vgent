/** 自动继续: claiming the recovery intent a crash (or a recoverable shutdown) left on a task, once. */
import type { ChatRequest } from "../chat-request.js";
import type { ChunkHub } from "../chunk-hub.js";
import { ConflictError } from "../errors.js";
import { pendingHumanStatus, restartNote, RESTART_RESUME_TEXT } from "../restart.js";
import type { CancelCause, PendingStart, RunContext } from "./context.js";
import { mayRunNow, runBlock, RUN_CHECKS } from "./eligibility.js";
import { rawErrorText } from "./texts.js";

export function createRecoveryResume(
  ctx: Pick<RunContext, "threads" | "registry" | "log" | "shuttingDown" | "runs" | "deferredRecovery" | "lifecycle">,
  deps: {
    /** `runs/start.ts` */
    beginStart: <T>(
      threadId: string,
      work: (pending: PendingStart) => Promise<T>,
      onCancelled?: (cause: CancelCause) => Promise<void>,
    ) => Promise<T>;
    startTurnUnlocked: (
      threadId: string,
      request: ChatRequest,
      pending: PendingStart,
      origin?: { recovery?: { id: string; note: string }; host?: boolean },
    ) => Promise<ChunkHub>;
    /** `runs/parked.ts` */
    clearContinueFrom: (threadId: string) => Promise<void>;
  },
) {
  const { threads, registry, log, runs, deferredRecovery, lifecycle } = ctx;
  const { beginStart, startTurnUnlocked, clearContinueFrom } = deps;

  /** Claim a persisted crash recovery once, serialized with manual starts and stops. */
  const resumeInterrupted = (threadId: string): Promise<void> => {
    // A host operation holds the files still. Keep the recovery request and
    // retry once it releases the task, even if that operation fails.
    if (lifecycle.has(threadId)) {
      deferredRecovery.add(threadId);
      return Promise.resolve();
    }
    // A start like any other, so 停止 and the shutdown reach it while it waits.
    return beginStart(threadId, async (pending) => {
      if (ctx.shuttingDown || runs.has(threadId)) return;
      const thread = await threads.get(threadId);
      if (thread?.restartRecovery == null || !mayRunNow(thread, RUN_CHECKS.resume) ||
        pendingHumanStatus(thread.messages) != null) return;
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
        if (ctx.shuttingDown || pending.abort.signal.aborted) return;
        if (error instanceof ConflictError && (error.code === "recovery_superseded" || error.code === "thread_compacting")) return;
        let fresh = await threads.get(threadId);
        if (fresh == null || runs.has(threadId)) return;
        const blocked = runBlock(fresh, RUN_CHECKS.resumeFailed);
        // 创建 worktree 失败: nothing clears `workspaceState`, so no claim of this
        // intent will ever be taken. Every other block went with a write that
        // dropped the intent already; this one has to be let go of here, or it
        // stays on the task for good. What the task says is still the creation's.
        if (blocked === "workspace-pending" && fresh.restartRecovery === thread.restartRecovery) {
          await threads.update(threadId, { restartRecovery: undefined });
        }
        if (blocked != null) return;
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
  };

  return resumeInterrupted;
}
