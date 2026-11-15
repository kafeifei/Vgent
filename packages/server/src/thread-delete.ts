import { rm } from "node:fs/promises";
import { join } from "node:path";
import { endKeptProcesses } from "@vgent/lifeline";
import { deleteCheckpoints } from "./checkpoints.js";
import { isNoProject, scratchDirOf } from "./no-project.js";
import { processRegistryDir } from "./paths.js";
import type { RunManager } from "./runs.js";
import type { DraftStore } from "./store/drafts.js";
import type { PlanStore } from "./store/plans.js";
import type { ProjectStore } from "./store/projects.js";
import type { ThreadStore } from "./store/threads.js";
import type { Logger, Project, ThreadRecord } from "./types.js";
import { removeWorktree } from "./workspace.js";

export function createThreadDeletion(deps: {
  dataDir: string;
  threads: ThreadStore;
  projects: ProjectStore;
  plans: Pick<PlanStore, "remove">;
  drafts: Pick<DraftStore, "remove">;
  runs: Pick<RunManager, "waitForIdleOperation" | "stop" | "withIdleThread">;
  log: Logger;
  /** Deferred worktrees still being created (`workspace-creation.ts`). */
  pendingWorkspaces: Map<string, Promise<void>>;
  /** An archive move still under way (`workspace-lifecycle.ts`). */
  waitForTransition(id: string): Promise<void>;
  projectOf(thread: ThreadRecord): Promise<Project>;
}) {
  const { dataDir, threads, projects, plans, drafts, runs, log, pendingWorkspaces, waitForTransition, projectOf } = deps;

  /**
   * 删除任务: stop it, wait for whatever is still moving its directory, then
   * take away everything that was only the task's — worktree, plan, attachments,
   * command outputs, draft, checkpoint refs, scratch directory — and last the
   * record. A worktree that fails its ownership check aborts the delete.
   */
  const deleteThread = async (id: string): Promise<void> => {
    await runs.waitForIdleOperation(id);
    await runs.stop(id);
    // A turn an earlier server froze has no run to stop, only a bridge that server left running for it.
    await endKeptProcesses({ root: processRegistryDir(dataDir), owner: id }).catch((error: unknown) => log.warn(`结束线程 ${id} 挂起的运行时失败`, error));
    // A pending worktree or archive move must finish before removal can inspect its directory.
    await pendingWorkspaces.get(id);
    await waitForTransition(id);
    return runs.withIdleThread(id, "删除任务", async () => {
      const thread = await threads.get(id);
      // A failed ownership check aborts the delete: a thread record is the only
      // thing that still points at a worktree, so it outlives a directory we
      // refused to touch.
      if (thread?.workspace != null) await removeWorktree({ dataDir, project: await projectOf(thread), thread });
      await plans.remove(id).catch((error: unknown) => log.warn(`删除线程 ${id} 的计划文档失败`, error));
      // 附件 written out for a harness engine live under the data dir, keyed by thread.
      await rm(join(dataDir, "attachments", id), { recursive: true, force: true }).catch((error: unknown) =>
        log.warn(`删除线程 ${id} 的附件失败`, error),
      );
      // The full output of long shell commands, kept by the built-in bash tool so the
      // model can read what the truncated result left out.
      await rm(join(dataDir, "outputs", id), { recursive: true, force: true }).catch((error: unknown) =>
        log.warn(`删除线程 ${id} 的命令输出失败`, error),
      );
      await drafts.remove(id).catch((error: unknown) => log.warn(`删除线程 ${id} 的草稿失败`, error));
      // Checkpoint refs live in the project's own ref store, which every worktree
      // shares — removing the directory above does not take them with it.
      const project = thread == null || isNoProject(thread.projectId) ? undefined : await projects.get(thread.projectId);
      if (project != null) await deleteCheckpoints({ repoPath: project.repoPath, threadId: id, log });
      // 无项目: the task's directory was only ever its own.
      if (thread != null && isNoProject(thread.projectId)) {
        await rm(scratchDirOf(dataDir, id), { recursive: true, force: true }).catch((error: unknown) => log.warn(`删除线程 ${id} 的临时目录失败`, error));
      }
      await threads.remove(id);
    });
  };

  return deleteThread;
}
