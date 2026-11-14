/** 工作目录: a task's worktree — giving it back, bringing it back, what it has uncommitted, what its setup printed. */
import type { Hono } from "hono";
import { ConflictError } from "../errors.js";
import { countUncommitted } from "../workspace.js";
import { readSetupLog } from "../worktree-setup.js";
import { readPreserveChanges } from "./body.js";
import type { RouteDeps } from "./deps.js";

export function registerWorkspaceRoutes(app: Hono, deps: Pick<RouteDeps, "threads" | "runs" | "dataDir" | "threadOf" | "assertNotLive" | "assertSettled" | "reclaimFor" | "restoreFor">): void {
  const { threads, runs, dataDir, threadOf, assertNotLive, assertSettled, reclaimFor, restoreFor } = deps;

  app.post("/api/threads/:id/workspace/reclaim", async (c) => runs.withIdleThread(c.req.param("id"), "回收工作目录", async () => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => undefined)) as { preserveChanges?: unknown } | undefined;
    const thread = await threadOf(id);
    // The same "busy" 归档 asks (`isLive`): a task parked on an approval or a
    // question has no run entry, but its engine is alive and standing in this
    // directory — taking the worktree away would pull the ground out from under
    // the very step the user is being asked about.
    assertNotLive(thread);
    assertSettled(thread);
    if (thread.workspace == null) throw new ConflictError("此任务没有独立工作目录", "workspace_not_worktree");
    const workspace = await reclaimFor(thread, readPreserveChanges(body?.preserveChanges));
    return c.json(workspace == null ? thread : await threads.update(id, { workspace }));
  }));

  // How many files the worktree has that git has not committed: what 归档 /
  // 回收 would take along, and so what the user confirms first.
  app.get("/api/threads/:id/workspace/uncommitted", async (c) => {
    const thread = await threadOf(c.req.param("id"));
    const workspace = thread.workspace;
    if (workspace == null || workspace.reclaimed === true) return c.json({ files: 0 });
    assertSettled(thread);
    return c.json({ files: await countUncommitted(workspace.path) });
  });

  // What the project's setup script printed, shown under a failed setup.
  app.get("/api/threads/:id/workspace/setup-log", async (c) => {
    const thread = await threadOf(c.req.param("id"));
    const setup = thread.workspace?.setup;
    return c.json({
      status: setup?.status ?? "none",
      ...(setup?.exitCode != null ? { exitCode: setup.exitCode } : {}),
      log: await readSetupLog(dataDir, thread.id),
    });
  });

  app.post("/api/threads/:id/workspace/restore", async (c) => runs.withIdleThread(c.req.param("id"), "恢复工作目录", async () => {
    const id = c.req.param("id");
    const thread = await threadOf(id);
    assertSettled(thread);
    const record = await restoreFor(thread);
    if (record == null) throw new ConflictError("此任务的工作目录没有被回收，无需恢复", "workspace_not_reclaimed");
    return c.json(record);
  }));
}
