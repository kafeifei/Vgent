/** Engines parked on the human: giving one up, and the suspended turn its harness file still promises. */
import type { RunContext } from "./context.js";
import { STOP_INTERRUPT_TEXT } from "./texts.js";
import { closePendingToolParts } from "./tool-parts.js";

export function createParkedEngines(ctx: Pick<RunContext, "threads" | "parked" | "options" | "log" | "endBackground">) {
  const { threads, parked, options, log, endBackground } = ctx;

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

  /** 停止 on a turn parked on the human: its engine goes, its open calls are closed, its steers settle. */
  const stopParked = async (threadId: string): Promise<void> => {
    const hadParked = parked.has(threadId);
    await releaseParked(threadId, STOP_INTERRUPT_TEXT);
    if (hadParked) {
      const items = (await threads.get(threadId))?.queue?.filter(item => item.mode === "steer") ?? [];
      await options.queue?.settleSteers(threadId, items.map(item => item.id), true);
    }
  };

  return { clearContinueFrom, releaseParked, stopParked };
}
