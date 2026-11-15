import { randomUUID } from "node:crypto";
import type { EngineRegistry } from "../engines/registry.js";
import { statelessEngines } from "../engines/registry.js";
import { pendingHumanStatus } from "../restart.js";
import type { ThreadStore } from "../store/threads.js";
import type { Logger, ThreadMessageMetadata, ThreadStatus } from "../types.js";
import { silentLogger } from "../types.js";
import { mayRunNow, RUN_CHECKS } from "./eligibility.js";
import { withTurnEnd } from "./history.js";
import { RESTART_INTERRUPT_TEXT, RESTART_PENDING_TOOL_TEXT, WORKSPACE_NEVER_MADE_TEXT } from "./texts.js";
import { closePendingToolParts } from "./tool-parts.js";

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
 *
 * A task that has no working directory (`workspaceState`: its worktree was never
 * made) is closed the same way but gets no intent: there is nothing to continue
 * in, and the claim would refuse it at every launch.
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
                : // `claimed` too: a 「发送」 whose start was still waiting when the process went would be refused for good.
                  record.queue?.filter(item => !item.applied).map(item => ({ ...item, accepted: false, claimed: false, delivering: false, promoting: false })),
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
        // Only an intent the claim will take (`RUN_CHECKS.claimRecovery`): one
        // it refuses for good would sit on the task for ever. Writing
        // `undefined` also lets go of one an older build left in that state.
        restartRecovery: recoverable && mayRunNow(summary, RUN_CHECKS.bootRecovery) &&
          record.messages.some(message => message.role === "user")
          ? (record.restartRecovery ?? randomUUID()) : undefined,
        // 创建 worktree 失败 is what such a task goes on saying, in the creation's
        // own words: that line is where the client shows `error`.
        error: record.workspaceState != null
          ? (record.error != null && record.error !== RESTART_INTERRUPT_TEXT ? record.error : WORKSPACE_NEVER_MADE_TEXT)
          : summary.status === "interrupted" ? (record.error ?? RESTART_INTERRUPT_TEXT) : RESTART_INTERRUPT_TEXT,
      })
      .catch((error) => log.warn(`恢复线程 ${summary.id} 失败`, error));
  }
}
