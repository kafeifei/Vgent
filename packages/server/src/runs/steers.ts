/** 插话: pushing one durable steer into the turn that is running. */
import type { RunContext } from "./context.js";

export function createSteerDelivery(ctx: Pick<RunContext, "runs" | "owners" | "options" | "log">) {
  const { runs, owners, options, log } = ctx;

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

  return deliverSteer;
}
