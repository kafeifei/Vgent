/** 项目: the repos in the sidebar — listing, adding (by path or the native chooser), removing, the branch a new task starts from. */
import type { Hono } from "hono";
import { BadRequestError, ConflictError, NotFoundError } from "../errors.js";
import { pickFile, pickFolder } from "../folder-picker.js";
import { REMOTE_REQUEST_HEADER } from "../remote/policy.js";
import { asPickKind } from "./body.js";
import type { RouteDeps } from "./deps.js";

export function registerProjectRoutes(app: Hono, deps: Pick<RouteDeps, "projects" | "threads" | "runs" | "git" | "hostStores">): void {
  const { projects, threads, runs, git, hostStores } = deps;

  app.get("/api/projects", async (c) => c.json({ projects: await projects.list() }));

  app.post("/api/projects", async (c) => {
    const body = await c.req.json().catch(() => undefined);
    const repoPath = (body as { repoPath?: unknown } | undefined)?.repoPath;
    if (typeof repoPath !== "string" || repoPath.length === 0) throw new BadRequestError("缺少 repoPath", "invalid_repo_path");
    // From far away a project is added by typing its path; one there would open this machine's own files to the files routes.
    if (c.req.header(REMOTE_REQUEST_HEADER) != null) await hostStores.assertRegistrable(repoPath);
    const name = (body as { name?: unknown }).name;
    return c.json(await projects.create({ repoPath, ...(typeof name === "string" ? { name } : {}) }));
  });

  // Adding a repo (or, with `{ kind: "file" }`, an MCP server's executable)
  // should never mean typing a path, so the native chooser runs here: one
  // implementation for the browser and the desktop shell alike.
  app.post("/api/projects/pick", async (c) => {
    const body = await c.req.json().catch(() => undefined);
    const kind = asPickKind((body as { kind?: unknown } | undefined)?.kind);
    const path = kind === "file" ? await pickFile() : await pickFolder();
    if (path == null) return c.body(null, 204);
    return c.json({ path });
  });

  // 从侧栏移除. Its tasks go out of sight with it, so none of them may still
  // be at work or waiting for the user where nobody would see it.
  app.delete("/api/projects/:id", async (c) => {
    const id = c.req.param("id");
    const busy = (await threads.list()).some((thread) =>
      thread.projectId === id &&
      (runs.isRunning(thread.id) || thread.status === "awaiting-approval" || thread.status === "awaiting-input" ||
        thread.transition != null || thread.workspaceState === "creating" || (thread.queue?.length ?? 0) > 0));
    if (busy) throw new ConflictError("项目里还有任务在进行，先处理或停止", "project_busy");
    await projects.remove(id);
    return c.body(null, 204);
  });

  /**
   * 空状态那一行要显示的分支：新任务要么直接改这个检出，要么从它已提交的 HEAD
   * 开出 worktree，两种都从这里出发。已经存在的任务不走这条路——它的分支在
   * `workspace` 或者它自己的变更快照里。
   */
  app.get("/api/projects/:id/branch", async (c) => {
    const id = c.req.param("id");
    const project = await projects.get(id);
    if (project == null) throw new NotFoundError(`项目不存在: ${id}`, "project_not_found");
    const [branch, hasCommits] = await Promise.all([git.branch(project.repoPath), git.hasCommits(project.repoPath)]);
    return c.json({ repoPath: project.repoPath, branch, hasCommits });
  });
}
