/**
 * What a new process does before and right after it starts answering: put the
 * records the last process left mid-way in order (`recovered`, which the first
 * `/api/state` waits on), then — detached — continue what was interrupted,
 * finish archive moves, note worktrees that are gone, trim to the cap, count
 * changes that were never counted, and send what was left queued.
 */
import type { EngineRegistry } from "./engines/registry.js";
import { recoverInterruptedThreads, type RunManager } from "./runs.js";
import type { ProjectStore } from "./store/projects.js";
import type { ThreadStore } from "./store/threads.js";
import type { ChangeStats, Logger, ThreadRecord } from "./types.js";
import { exists } from "./workspace.js";
import { reclaimMissingWorktree } from "./workspace-lifecycle.js";
import { failInterruptedSetups } from "./worktree-setup.js";

/** Starts both halves; the promise is the first — the records are in order. Never rejects. */
export function startBoot(deps: {
  dataDir: string;
  threads: ThreadStore;
  projects: ProjectStore;
  registry: EngineRegistry;
  log: Logger;
  runs: Pick<RunManager, "withIdleThread" | "resumeInterrupted" | "dispatchQueue">;
  changeStatsFor(thread: ThreadRecord): Promise<ChangeStats | undefined>;
  isLive(thread: ThreadRecord): boolean;
  /** Archive moves the last process never finished (`createWorkspaceLifecycle`). */
  resumeTransitions(): Promise<void>;
  trimWorktrees(keep?: string): Promise<void>;
}): Promise<void> {
  const { dataDir, threads, projects, registry, log, runs, changeStatsFor, isLive, resumeTransitions, trimWorktrees } = deps;

  // Nothing on disk can be mid-turn at boot; this process has no runs yet — and
  // a setup that was `running` died with the process that owned it.
  const recovered = threads.list()
    .then(async (summaries) => {
      for (const summary of summaries) {
        if (summary.workspaceState === "creating") {
          await threads.update(summary.id, {
            workspaceState: "failed",
            error: "工作目录创建因服务重启中断，请删除任务后重新创建",
          });
        }
      }
    })
    .then(() => recoverInterruptedThreads(threads, registry, log))
    .then(() => failInterruptedSetups(threads, log))
    .catch((error) => log.warn("恢复中断线程失败", error));
  /**
   * Worktrees deleted while Vgent was not looking — by hand, by another tool's
   * cleanup. Found at boot so the task says 已回收 when it is opened, rather
   * than at the message it can no longer run.
   */
  const reclaimMissingWorktrees = async (): Promise<void> => {
    for (const summary of await threads.list()) {
      const workspace = summary.workspace;
      if (workspace == null || workspace.reclaimed === true || summary.transition != null || summary.workspaceState != null) continue;
      if (await exists(workspace.path)) continue;
      await runs.withIdleThread(summary.id, "回收工作目录", async () => {
        const thread = await threads.get(summary.id);
        const project = thread == null ? undefined : await projects.get(thread.projectId);
        if (thread == null || project == null || thread.transition != null || thread.workspaceState != null) return;
        if ((await reclaimMissingWorktree({ dataDir, threads, project, thread })) != null) log.info(`worktree 已不在磁盘上，记为已回收: ${thread.title}`);
      }).catch((error: unknown) => log.warn(`线程 ${summary.id} 的工作目录不在了，也没能记为已回收`, error));
    }
  };

  /**
   * Tasks whose last turn ended before 收口 existed carry no `changeStats`, so
   * one with real un-integrated work sits in 已完成 instead of 待验收. Counted
   * once, after the trim — a task whose directory that just reclaimed has
   * nothing left to count. A path that is gone is skipped without a word.
   */
  const backfillChangeStats = async (): Promise<void> => {
    for (const summary of await threads.list()) {
      if (summary.changeStats != null || summary.archivedAt != null || summary.workspace?.reclaimed === true) continue;
      const thread = await threads.get(summary.id);
      if (thread == null || thread.changeStats != null || isLive(thread)) continue;
      const stats = await changeStatsFor(thread).catch(() => undefined);
      if (stats != null) await threads.update(thread.id, { changeStats: stats });
    }
  };

  /**
   * 排队 survives a restart: a task that was idle with messages waiting when
   * the process died picks them up now. Crash recovery continues the interrupted
   * goal first; only its successful completion releases queued turns. Manually
   * stopped or failed tasks keep their queues paused.
   */
  const dispatchQueuesAtBoot = async (): Promise<void> => {
    for (const summary of await threads.list()) {
      if (summary.status !== "idle" || summary.archivedAt != null || (summary.queue?.length ?? 0) === 0) continue;
      await runs.dispatchQueue(summary.id).catch((error: unknown) => log.warn(`线程 ${summary.id} 的排队消息没能发出`, error));
    }
  };

  // Detached: trimming snapshots directories and the backfill shells out to
  // git once per task, and the first `/api/state` waits on `recovered` — it
  // must not also wait on housekeeping.
  void recovered
    // Recover execution before worktree reclamation: these tasks still own work.
    .then(async () => {
      for (const summary of await threads.list()) {
        if (summary.restartRecovery != null) await runs.resumeInterrupted(summary.id);
      }
    })
    .then(() => resumeTransitions())
    .then(reclaimMissingWorktrees)
    .then(() => trimWorktrees())
    .then(backfillChangeStats)
    .then(dispatchQueuesAtBoot)
    .catch((error: unknown) => log.warn("补算改动统计失败", error));

  return recovered;
}
