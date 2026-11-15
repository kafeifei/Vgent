/** Engines parked on the human: giving one up, and the suspended turn its harness file still promises. */
import { endKeptProcesses } from "@vgent/lifeline";
import { processRegistryDir } from "../paths.js";
import type { RunContext } from "./context.js";
import { STOP_INTERRUPT_TEXT } from "./texts.js";
import { closePendingToolParts } from "./tool-parts.js";

export function createParkedEngines(ctx: Pick<RunContext, "threads" | "parked" | "runs" | "options" | "log" | "endBackground" | "dataDir">) {
  const { threads, parked, runs, options, log, endBackground, dataDir } = ctx;

  /**
   * Forget a suspended turn. `continueFrom` on disk is a promise that some
   * bridge is still holding the turn open; once its runner is destroyed — or
   * once attaching to it failed — that promise is false and the file must not
   * tempt the next turn into attaching again. Whatever `resumeFrom` the file
   * carries is kept: that one is still the last finished turn.
   *
   * The runtime the promise was about goes with it. A turn frozen by an earlier
   * server left its bridge running on purpose; given up on, that bridge is a
   * process nobody will ever stop, and it is ended here — before the turn that
   * replaces it starts on the same files.
   */
  const clearContinueFrom = async (threadId: string): Promise<void> => {
    const state = await threads.loadHarnessState(threadId).catch(() => undefined);
    if (state?.continueFrom != null) {
      const { continueFrom: _dropped, keptRuntime: _name, ...rest } = state;
      await threads
        .saveHarnessState(threadId, { ...rest, updatedAt: new Date().toISOString() })
        .catch((error) => log.warn(`清除线程 ${threadId} 的续跑状态失败`, error));
    }
    await endKeptProcesses({ root: processRegistryDir(dataDir), owner: threadId }).then(
      (ended) => {
        if (ended > 0) log.info(`线程 ${threadId} 挂起的运行时已结束（${ended} 个进程组）`);
      },
      (error) => log.warn(`结束线程 ${threadId} 挂起的运行时失败`, error),
    );
  };

  /** The turn nobody will continue: what it left running goes, its open calls are closed, the task is 已中断. */
  const closeWaitingTurn = async (threadId: string, toolErrorText: string, threadError?: string): Promise<void> => {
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

  /** Release a parked engine and close the tool parts its turn left hanging. */
  const releaseParked = async (threadId: string, toolErrorText: string, threadError?: string): Promise<void> => {
    const entry = parked.get(threadId);
    if (entry == null) return;
    parked.delete(threadId);
    await entry.runner.destroy().catch((error) => log.warn(`销毁挂起的引擎失败 (thread ${threadId})`, error));
    await closeWaitingTurn(threadId, toolErrorText, threadError);
  };

  /**
   * A turn that was waiting on the human when an earlier server went away is
   * still waiting after the restart, but nothing of it lives in this process:
   * no run, no parked engine — only the open card in the record and, for an
   * engine that froze the turn, the runtime it left up. 停止 has to end that
   * too, or the task would sit on 「等待审批」 with a button that does nothing.
   */
  const stopLeftWaiting = async (threadId: string): Promise<boolean> => {
    if (parked.has(threadId) || runs.has(threadId)) return false;
    const record = await threads.get(threadId).catch(() => undefined);
    if (record?.status !== "awaiting-approval" && record?.status !== "awaiting-input") return false;
    await closeWaitingTurn(threadId, STOP_INTERRUPT_TEXT);
    return true;
  };

  /** 停止 on a turn parked on the human: its engine goes, its open calls are closed, its steers settle. */
  const stopParked = async (threadId: string): Promise<void> => {
    const hadParked = parked.has(threadId);
    await releaseParked(threadId, STOP_INTERRUPT_TEXT);
    if (hadParked || (await stopLeftWaiting(threadId))) {
      const items = (await threads.get(threadId))?.queue?.filter(item => item.mode === "steer") ?? [];
      await options.queue?.settleSteers(threadId, items.map(item => item.id), true);
    }
  };

  return { clearContinueFrom, releaseParked, stopParked };
}
