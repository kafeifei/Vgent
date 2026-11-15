/** 停止 and the shutdown: ending a run, a parked turn, or a start that is not a run yet. */
import { randomUUID } from "node:crypto";
import { pendingHumanStatus } from "../restart.js";
import { locked, settledWithin, type CancelCause, type LiveRun, type PendingStart, type RunContext } from "./context.js";
import { mayRunNow, RUN_CHECKS } from "./eligibility.js";
import { RESTART_INTERRUPT_TEXT, RESTART_PENDING_TOOL_TEXT, STOP_INTERRUPT_TEXT } from "./texts.js";

export function createTurnStops(
  ctx: Pick<
    RunContext,
    "threads" | "options" | "log" | "stopTimeoutMs" | "shuttingDown" | "runs" | "writing" | "starting" | "pendingStarts" | "parked" | "background" | "endBackground"
  >,
  deps: {
    /** `runs/parked.ts` */
    stopParked: (threadId: string) => Promise<void>;
    releaseParked: (threadId: string, toolErrorText: string, threadError?: string) => Promise<void>;
    /** `runs/dispatch.ts` */
    holdQueue: (threadId: string) => Promise<void>;
    /** `runs/start.ts` */
    cancelStarts: (threadId: string, cause: CancelCause) => PendingStart[];
    spareFinishing: (threadId: string, cancelled: readonly PendingStart[], cause: CancelCause) => LiveRun | undefined;
  },
) {
  const { threads, options, log, stopTimeoutMs, runs, writing, starting, pendingStarts, parked, background, endBackground } = ctx;
  const { stopParked, releaseParked, holdQueue, cancelStarts, spareFinishing } = deps;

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
    if (run.recorded === true && !run.stopped) {
      // The turn is over — its stream closed, its ending written — and the run
      // is putting its engine away. There is nothing left to stop, and marking
      // it stopped now would rewrite a turn that ended by itself as 已中断: its
      // queue held at the next launch, its record saying the user stopped it
      // (quitting the app right as a turn answers did exactly that). It is
      // waited for instead; one that ended parked on
      // the human is then the user's stop to end (the shutdown deals with its
      // parked engines itself).
      if (!(await settledWithin(run.done, stopTimeoutMs))) log.warn(`线程 ${threadId} 上一轮的收尾在 ${stopTimeoutMs}ms 内没有结束`);
      if (!recoverRunning && !ctx.shuttingDown) await stopParked(threadId);
      return;
    }
    if (recoverRunning) {
      await locked(writing, threadId, async () => {
        // Recheck after queued writes: a closed hub may only be finalizing.
        const persisted = await threads.get(threadId);
        if (runs.get(threadId) !== run || run.stopped || run.hub.closed || persisted == null ||
          !mayRunNow(persisted, RUN_CHECKS.recordRecovery) || pendingHumanStatus(persisted.messages) != null ||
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
      // The turn is given up on without its `finally` having run. Whatever of
      // this fails, the slot is let go: a run left in `runs` is 「引擎仍在停止」
      // on every later message, until the server restarts.
      const step = async (what: string, work: () => Promise<unknown> | undefined): Promise<void> => {
        try {
          await work();
        } catch (error) {
          log.warn(`线程 ${threadId} 停止超时后的收尾失败（${what}）`, error);
        }
      };
      try {
        await step("后台命令", () => endBackground(threadId));
        await step("销毁引擎", () => run.runner?.destroy());
        await step("写下中断", () => run.flush?.());
      } finally {
        run.retired = true;
        await step("引导状态", () => options.queue?.settleSteers(threadId, [...new Set([...run.acceptedSteers, ...run.deliveringSteers])], true));
        if (runs.get(threadId) === run) runs.delete(threadId);
      }
    }
  };

  /** Also cancels a turn that has not become a run yet; see `RunManager.stop`. */
  const stop = async (threadId: string): Promise<void> => {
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
  };

  /** Stop every live run and destroy every parked engine; see `RunManager.stopAll`. */
  const stopAll = async (options?: { recoverRunning?: boolean }): Promise<void> => {
    ctx.shuttingDown = true;
    // A start not yet committed gives up now instead of being waited for: one
    // waiting on a worktree's setup could hold the quit for ten minutes, long
    // past the desktop shell's patience (it kills after 20 s, and every engine
    // dies with the server, mid-turn). Nothing of the user's is lost with it — a message goes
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
    // nothing it left running is: no process of ours outlives this one. The
    // one exception is the runtime `suspend()` froze above — released from this
    // process there, on purpose; everything else is tied to it and goes when
    // it does, whether or not it was stopped here first.
    await background.endAll().catch((error: unknown) => log.warn("停止后台命令失败", error));
  };

  return { stop, stopAll };
}
