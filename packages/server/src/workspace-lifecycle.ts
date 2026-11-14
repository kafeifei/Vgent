import type { ThreadPatch, ThreadStore } from "./store/threads.js";
import type { RunManager } from "./runs.js";
import type { Logger, Project, ThreadRecord, ThreadTransition, ThreadWorkspace } from "./types.js";
import { ConflictError } from "./errors.js";
import { discardSnapshot, exists, reclaimWorktree, restoreWorktree } from "./workspace.js";

export function createdSince(startedAt: string): NonNullable<ThreadWorkspace["created"]> {
  return { startedAt, finishedAt: new Date().toISOString() };
}

/**
 * A worktree whose directory went without the record saying so: deleted
 * outside Vgent. The record is made to say what the disk does — 已回收, with
 * 「恢复工作目录」 bringing back what the task committed. `undefined` when the
 * directory is there; throws when nothing of the task is left in git either.
 */
export async function reclaimMissingWorktree(options: {
  dataDir: string;
  threads: ThreadStore;
  project: Project;
  thread: ThreadRecord;
}): Promise<ThreadRecord | undefined> {
  const { dataDir, threads, project, thread } = options;
  const workspace = thread.workspace;
  if (workspace == null || workspace.reclaimed === true || (await exists(workspace.path))) return undefined;
  const { snapshotPath } = await reclaimWorktree({ dataDir, project, thread });
  return threads.update(thread.id, { workspace: { ...workspace, reclaimed: true, snapshotPath } });
}

/** Worktree archive/restore state, separate from HTTP routing and turn execution. */
export function createWorkspaceLifecycle(options: {
  dataDir: string;
  threads: ThreadStore;
  log: Logger;
  projectOf(thread: ThreadRecord): Promise<Project>;
  threadOf(id: string): Promise<ThreadRecord>;
  setupWorkspace(id: string, workspace: ThreadWorkspace, project: Project): void;
  withIdleThread: RunManager["withIdleThread"];
  beforeWorktreeSnapshot?: () => Promise<void>;
}) {
  const { dataDir, threads, log, projectOf, threadOf, setupWorkspace, withIdleThread } = options;
  const transitions = new Map<string, { direction: ThreadTransition; done: Promise<void> }>();

  /** 归档中 / 恢复中: the worktree is being taken apart or put back, so nothing may touch it. */
  const assertSettled = (thread: ThreadRecord): void => {
    const direction = transitions.get(thread.id)?.direction ?? thread.transition;
    if (direction != null) throw new ConflictError(`任务正在${direction === "archiving" ? "归档" : "恢复"}，稍等`, "thread_transitioning");
  };

  /** Takes the thread's slot; the returned function gives it back. */
  const claimTransition = (id: string, direction: ThreadTransition): (() => void) => {
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    transitions.set(id, { direction, done });
    return () => {
      transitions.delete(id);
      release();
    };
  };

  /**
   * Keep the task's changes in git and remove its worktree. `undefined` means
   * there was nothing to do — no worktree, or it is already gone — so the
   * caller leaves the record alone. Archiving shares this with the explicit
   * route. Uncommitted changes go along only with `preserveChanges` — the user
   * confirmed them; without it a dirty worktree is refused and left as it is.
   */
  const reclaimFor = async (thread: ThreadRecord, preserveChanges: boolean): Promise<ThreadWorkspace | undefined> => {
    const workspace = thread.workspace;
    if (workspace == null || workspace.reclaimed === true) return undefined;
    const { snapshotPath } = await reclaimWorktree({
      dataDir,
      project: await projectOf(thread),
      thread,
      preserveChanges,
      ...(options.beforeWorktreeSnapshot != null ? { onCaptured: options.beforeWorktreeSnapshot } : {}),
    });
    return { ...workspace, reclaimed: true, snapshotPath };
  };

  /**
   * The other direction: the worktree back and the record saying so, then
   * what 归档 did not keep — the ignored files — rebuilt by the project's
   * setup, as on creation. `undefined` when the directory is already there.
   */
  const restoreFor = async (thread: ThreadRecord, patch: ThreadPatch = {}): Promise<ThreadRecord | undefined> => {
    const workspace = thread.workspace;
    if (workspace?.reclaimed !== true || workspace.snapshotPath == null) return undefined;
    const project = await projectOf(thread);
    const startedAt = new Date().toISOString();
    const { branch } = await restoreWorktree({ dataDir, project, thread, snapshotPath: workspace.snapshotPath });
    const record = await threads.update(thread.id, {
      ...patch,
      workspace: { mode: "worktree", path: workspace.path, branch, baseCommit: workspace.baseCommit, created: createdSince(startedAt) },
    });
    if (record.workspace != null) setupWorkspace(thread.id, record.workspace, project);
    void discardSnapshot(dataDir, thread.id, workspace.snapshotPath).catch((error: unknown) => log.warn(`线程 ${thread.id} 用过的归档快照没删掉`, error));
    return record;
  };

  /**
   * The slow half of 归档 / 取消归档, after the record already says where the
   * task is going: the worktree's snapshot-and-remove, or its way back. A
   * failure takes the move back — the task returns to where it was, as the
   * whole request used to leave it — and is rethrown for whoever is waiting.
   */
  const finishTransition = async (id: string, direction: ThreadTransition, archivedBefore: string | undefined): Promise<ThreadRecord> => {
    try {
      const thread = await threadOf(id);
      if (direction === "archiving") {
        const workspace = await reclaimFor(thread, thread.archivePreserveChanges === true);
        // 撤销带回 is an offer about a task the user is still looking at.
        // Archiving says they are done with it, so the offer goes away.
        return await threads.update(id, {
          ...(workspace != null ? { workspace } : {}),
          applyUndo: undefined,
          transition: undefined,
          archivePreserveChanges: undefined,
        });
      }
      return (await restoreFor(thread, { transition: undefined })) ?? (await threads.update(id, { transition: undefined }));
    } catch (error) {
      await threads
        .update(id, {
          transition: undefined,
          archivePreserveChanges: undefined,
          archivedAt: direction === "archiving" ? undefined : (archivedBefore ?? new Date().toISOString()),
        })
        .catch((failure: unknown) => log.warn(`线程 ${id} 的归档状态没能退回`, failure));
      throw error;
    }
  };

  /**
   * A move the last process never finished: the record still says where the
   * task was going, so it is carried out now. Failing takes it back just the
   * same, only with nobody waiting for the answer.
   */
  const resumeTransitions = async (): Promise<void> => {
    for (const summary of await threads.list()) {
      if (summary.transition == null || transitions.has(summary.id)) continue;
      const direction = summary.transition;
      await withIdleThread(summary.id, direction === "archiving" ? "归档" : "恢复", async () => {
        const release = claimTransition(summary.id, direction);
        await finishTransition(summary.id, direction, undefined)
          .catch((error: unknown) => log.warn(`线程 ${summary.id} 没做完的归档已退回`, error))
          .finally(release);
      });
    }
  };

  return {
    assertSettled, claimTransition, reclaimFor, restoreFor, finishTransition, resumeTransitions,
    waitForTransition: (id: string) => transitions.get(id)?.done ?? Promise.resolve(),
  };
}
