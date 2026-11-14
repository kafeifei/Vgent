/**
 * Reaching a task from a request: the record, its project, the directory and
 * baseline its diff is measured against, whether it may be touched right now,
 * and its 「+N −M」. What nearly every route asks before it does anything.
 */
import type { Context } from "hono";
import { ConflictError, NotFoundError } from "./errors.js";
import type { Git } from "./git.js";
import { changeStatsOf, taskTarget, type TaskTarget } from "./integrate.js";
import { projectOfThread } from "./no-project.js";
import { REMOTE_REQUEST_HEADER, type HostStores } from "./remote/policy.js";
import type { RunManager } from "./runs.js";
import type { ProjectStore } from "./store/projects.js";
import type { ThreadStore } from "./store/threads.js";
import type { ChangeStats, Logger, Project, ThreadRecord, ThreadSummary } from "./types.js";

export function createThreadAccess(deps: {
  threads: ThreadStore;
  projects: ProjectStore;
  dataDir: string;
  git: Git;
  log: Logger;
  /** What the remote page may not open through a task (`remote/policy.ts`). */
  hostStores: HostStores;
  /** The run manager is built after this and only asked while a request is served. */
  runs: Pick<RunManager, "isRunning">;
  /** `createWorkspaceLifecycle`'s, likewise. */
  assertSettled(thread: ThreadRecord): void;
}) {
  const { threads, projects, dataDir, git, log, hostStores, runs, assertSettled } = deps;

  /**
   * 「+N −M」 for one task, against its baseline. Undefined — never an error —
   * whenever there is nothing to measure: a reclaimed worktree, a project that
   * vanished, a directory that is not a repo.
   */
  const changeStatsFor = async (thread: ThreadRecord): Promise<ChangeStats | undefined> => {
    if (thread.workspace?.reclaimed === true || thread.workspaceState != null) return undefined;
    const project = await projectOfThread(projects, dataDir, thread);
    if (project == null) return undefined;
    const target = taskTarget(thread, project);
    return changeStatsOf(await git.changes(target.repoPath, target.baseline));
  };

  const threadOf = async (id: string): Promise<ThreadRecord> => {
    const thread = await threads.get(id);
    if (thread == null) throw new NotFoundError(`线程不存在: ${id}`, "thread_not_found");
    return thread;
  };

  const projectOf = async (thread: ThreadRecord): Promise<Project> => {
    const project = await projectOfThread(projects, dataDir, thread);
    if (project == null) throw new NotFoundError(`项目不存在: ${thread.projectId}`, "project_not_found");
    return project;
  };

  /**
   * The two directories and the baseline this task's diff is measured against:
   * its own worktree from `workspace.baseCommit`, or the project from the
   * snapshot its first turn started with (`baselineCommit`).
   */
  const targetFor = async (thread: ThreadRecord): Promise<TaskTarget> => {
    // Even a read: `git status` refreshes the index, and the snapshot refuses a tree that moved under it.
    assertSettled(thread);
    if (thread.workspace?.reclaimed === true) throw new ConflictError("此任务的工作目录已回收", "workspace_reclaimed");
    return taskTarget(thread, await projectOf(thread));
  };

  const targetOf = async (threadId: string): Promise<TaskTarget> => targetFor(await threadOf(threadId));

  /**
   * Every route that hands the remote page a file's bytes — or its diff, which
   * shows its text — asks this first. A task can sit in a directory that holds
   * the data dir (the home directory as a project), so the root alone does not
   * keep this machine's own stores out of reach.
   */
  const guardRemoteFile = async (c: Context, root: string, path: string): Promise<void> => {
    if (c.req.header(REMOTE_REQUEST_HEADER) != null) await hostStores.assertReadable(root, path);
  };

  /**
   * A turn that is parked on an approval or a question has no run entry, but its
   * engine is still alive and still owns the working tree — 收口 or 归档
   * underneath it would pull the files out from under a live step.
   */
  const isLive = (thread: ThreadRecord): boolean =>
    runs.isRunning(thread.id) || thread.status === "awaiting-approval" || thread.status === "awaiting-input";

  const assertNotLive = (thread: ThreadRecord): void => {
    if (isLive(thread)) throw new ConflictError("任务还在进行中（等待审批或回答），先处理或停止", "thread_running");
  };

  /**
   * 归档的任务不再往下聊。Every route that starts a turn or lines one up asks
   * this first — sending, queueing, 「发送」 on a queued item, compacting; the
   * queue dispatcher already leaves an archived task alone. 取消归档 is the way back.
   */
  const assertNotArchived = (thread: ThreadRecord): void => {
    if (thread.archivedAt != null) throw new ConflictError("任务已归档，取消归档后才能继续", "thread_archived");
  };

  /** Keeps the record's 「+N −M」 current after an action that changed the tree. */
  const restat = async (threadId: string): Promise<void> => {
    const thread = await threads.get(threadId);
    if (thread == null) return;
    const stats = await changeStatsFor(thread).catch((error: unknown) => {
      log.warn(`统计线程 ${threadId} 的改动失败`, error);
      return undefined;
    });
    if (stats != null) await threads.update(threadId, { changeStats: stats });
  };

  /** What a task list shows: the tasks of a project taken off the sidebar are kept, not listed. */
  const listedThreads = async (): Promise<ThreadSummary[]> => {
    const removed = await projects.removedIds();
    const all = await threads.list();
    return removed.size === 0 ? all : all.filter((thread) => !removed.has(thread.projectId));
  };

  return {
    changeStatsFor, threadOf, projectOf, targetFor, targetOf, guardRemoteFile,
    isLive, assertNotLive, assertNotArchived, restat, listedThreads,
  };
}
