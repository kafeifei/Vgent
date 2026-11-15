/**
 * A task's worktree coming to be: created when the task is (in the background
 * for a client that asked to defer it, awaited for one that did not), and set
 * up by the project's own script afterwards. A turn waits for both.
 */
import { ConflictError } from "./errors.js";
import type { ThreadStore } from "./store/threads.js";
import type { Logger, Project, ThreadRecord, ThreadWorkspace } from "./types.js";
import { createWorktree } from "./workspace.js";
import { createdSince } from "./workspace-lifecycle.js";
import { startSetup } from "./worktree-setup.js";

export function createWorkspaceCreation(deps: {
  dataDir: string;
  threads: ThreadStore;
  log: Logger;
  /** The worktree cap, enforced whenever one more comes to be; `keep` is the new one. */
  trimWorktrees(keep?: string): Promise<void>;
  /** 排队: what was queued while a deferred worktree was being made goes out now that it is there. */
  dispatchQueue(id: string): void;
}) {
  const { dataDir, threads, log, trimWorktrees, dispatchQueue } = deps;

  /** Deferred worktrees still being created, per thread; sends and deletes wait on them. */
  const pendingWorkspaces = new Map<string, Promise<void>>();
  const whenWorkspaceReady = async (id: string): Promise<void> => {
    await pendingWorkspaces.get(id);
    const record = await threads.get(id);
    if (record?.workspaceState != null) {
      throw new ConflictError(record.error ?? "工作目录创建被中断，请重新创建任务", "workspace_not_ready");
    }
  };

  /**
   * The project's `include-files` and setup, in the background, on a worktree
   * that has just come to be — made new or put back by 取消归档. A turn waits
   * for it through `whenSetupSettled`.
   */
  const setupWorkspace = (id: string, workspace: ThreadWorkspace, project: Project): void => {
    startSetup({
      dataDir,
      threadId: id,
      workspacePath: workspace.path,
      projectPath: project.repoPath,
      log,
      onStatus: async (setup) => {
        const current = await threads.get(id);
        if (current?.workspace == null) return;
        await threads.update(id, { workspace: { ...current.workspace, setup } });
      },
    });
    void trimWorktrees(id);
  };

  /**
   * 延迟创建: the task is answered for at once and its worktree made behind it.
   * Never throws — a failure is written onto the task (`workspaceState: "failed"`).
   */
  const createDeferredWorkspace = (record: ThreadRecord, project: Project): void => {
    const pending = (async () => {
      try {
        const workspace = { ...(await createWorktree({ dataDir, project, threadId: record.id })), created: createdSince(record.createdAt) };
        await threads.update(record.id, { workspace, workspaceState: undefined });
        setupWorkspace(record.id, workspace, project);
        // The dispatcher passed this task over while it had no directory; the
        // turn it starts now waits for the setup like any other.
        dispatchQueue(record.id);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await threads.update(record.id, { workspaceState: "failed", error: reason }).catch((failure: unknown) =>
          log.warn(`记录线程 ${record.id} 工作目录创建失败状态失败`, failure),
        );
        log.warn(`线程 ${record.id} 创建工作目录失败`, error);
      }
    })();
    pendingWorkspaces.set(record.id, pending);
    void pending.finally(() => pendingWorkspaces.delete(record.id));
  };

  /** The worktree made before the task is answered for; a failure takes the task back. */
  const createWorkspaceNow = async (record: ThreadRecord, project: Project): Promise<ThreadRecord> => {
    try {
      const workspace = { ...(await createWorktree({ dataDir, project, threadId: record.id })), created: createdSince(record.createdAt) };
      const withWorkspace = await threads.update(record.id, { workspace });
      setupWorkspace(record.id, workspace, project);
      return withWorkspace;
    } catch (error) {
      await threads.remove(record.id).catch((failure) => log.warn(`回滚线程 ${record.id} 失败`, failure));
      throw error;
    }
  };

  return { pendingWorkspaces, whenWorkspaceReady, setupWorkspace, createDeferredWorkspace, createWorkspaceNow };
}
