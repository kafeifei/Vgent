/**
 * 任务: listing, creating, forking, reading and editing a task; and, registered
 * further down the list as they always were, compacting and deleting one.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { UIMessage } from "ai";
import type { Hono } from "hono";
import { deleteCheckpoints } from "../checkpoints.js";
import { BadRequestError, ConflictError, NotFoundError } from "../errors.js";
import { planFork } from "../fork.js";
import { isNoProject, scratchDirOf } from "../no-project.js";
import type { ThreadPatch } from "../store/threads.js";
import type { ThreadMessageMetadata, ThreadRecord } from "../types.js";
import { createWorktree, removeWorktree } from "../workspace.js";
import { createdSince } from "../workspace-lifecycle.js";
import { readContextWindow, readPreserveChanges, readReasoningEffort, readServiceTier, readThreadMode } from "./body.js";
import type { RouteDeps } from "./deps.js";

/** List, create, fork, read, edit. */
export function registerThreadRoutes(app: Hono, deps: Pick<RouteDeps, "threads" | "projects" | "settings" | "runs" | "recovered" | "dataDir" | "log" | "pendingWorkspaces" | "asEngine" | "assertModeSupported" | "assertNotLive" | "assertSettled" | "claimTransition" | "finishTransition" | "setupWorkspace" | "listedThreads">): void {
  const { threads, projects, settings, runs, recovered, dataDir, log, pendingWorkspaces, asEngine, assertModeSupported, assertNotLive, assertSettled, claimTransition, finishTransition, setupWorkspace, listedThreads } = deps;

  app.get("/api/threads", async (c) => {
    const projectId = c.req.query("projectId");
    const all = await listedThreads();
    return c.json({ threads: projectId == null ? all : all.filter((thread) => thread.projectId === projectId) });
  });

  app.post("/api/threads", async (c) => {
    // Recovery only sees boot records, never a worktree being created here.
    await recovered;
    const body = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    const projectId = body?.projectId;
    if (typeof projectId !== "string") throw new BadRequestError("缺少 projectId", "invalid_project");
    // 无项目 is not a stored project: the task gets a directory of its own when it first runs.
    const project = isNoProject(projectId) ? undefined : await projects.get(projectId);
    if ((project == null || project.removedAt != null) && !isNoProject(projectId)) throw new NotFoundError(`项目不存在: ${projectId}`, "project_not_found");
    if (body?.workspace != null && body.workspace !== "project" && body.workspace !== "worktree") {
      throw new BadRequestError("workspace 只能是 project 或 worktree", "invalid_workspace");
    }
    if (project == null && body?.workspace === "worktree") throw new BadRequestError("无项目的任务没有仓库，开不了 worktree", "invalid_workspace");
    if (body?.deferWorkspace != null && typeof body.deferWorkspace !== "boolean") {
      throw new BadRequestError("deferWorkspace 必须是布尔值", "invalid_workspace");
    }
    if (body?.deferWorkspace === true && body.workspace !== "worktree") {
      throw new BadRequestError("只有 worktree 可以延迟创建工作目录", "invalid_workspace");
    }
    const defaults = await settings.get();
    const engine = asEngine(body?.engine) ?? defaults.defaultEngine;
    // `defaultModel` is the last choice, made under `defaultEngine`; another
    // engine would not know that id, so it starts on its own default instead.
    // (The composer sends the model its chip shows, so this rarely decides.)
    const model = body?.model ?? (engine === defaults.defaultEngine ? defaults.defaultModel : undefined);
    const reasoningEffort = readReasoningEffort(body?.reasoningEffort);
    const serviceTier = readServiceTier(body?.serviceTier);
    const contextWindow = readContextWindow(body?.contextWindow);
    const mode = body?.mode === undefined ? "agent" : readThreadMode(body.mode);
    assertModeSupported(mode, engine);
    // `permissionMode` is no longer a thread field — 运行模式 is global — but an
    // older client may still send it; ignoring it is kinder than a 400.
    const record = await threads.create({
      projectId,
      ...(typeof body?.title === "string" ? { title: body.title } : {}),
      engine,
      ...(typeof model === "string" ? { model } : {}),
      ...(reasoningEffort != null ? { reasoningEffort } : {}),
      ...(serviceTier != null ? { serviceTier } : {}),
      ...(contextWindow != null ? { contextWindow } : {}),
      mode,
      ...(body?.deferWorkspace === true ? { workspaceState: "creating" as const } : {}),
    });
    // 记住上一次选择: the next task starts on what this one was started with.
    // Not a setting anyone edits — the composer's chip is the only place it shows.
    // 运行位置 the same way, but only from a project task: 无项目 has no choice.
    await settings.mutate(() => ({
      defaultEngine: engine,
      defaultModel: typeof model === "string" ? model : undefined,
      ...(project != null ? { defaultWorkspace: body?.workspace === "worktree" ? "worktree" : "project" } : {}),
    }));
    if (body?.workspace !== "worktree" || project == null) return c.json(record);
    // Register the nonthrowing task before responding: sends and deletes both wait on it.
    if (body?.deferWorkspace === true) {
      const pending = (async () => {
        try {
          const workspace = { ...(await createWorktree({ dataDir, project, threadId: record.id })), created: createdSince(record.createdAt) };
          await threads.update(record.id, { workspace, workspaceState: undefined });
          setupWorkspace(record.id, workspace, project);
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
      return c.json(record);
    }
    // Legacy callers still wait for creation and lose the thread if it fails.
    try {
      const workspace = { ...(await createWorktree({ dataDir, project, threadId: record.id })), created: createdSince(record.createdAt) };
      const withWorkspace = await threads.update(record.id, { workspace });
      setupWorkspace(record.id, workspace, project);
      return c.json(withWorkspace);
    } catch (error) {
      await threads.remove(record.id).catch((failure) => log.warn(`回滚线程 ${record.id} 失败`, failure));
      throw error;
    }
  });

  // 分叉: a new task holding this one's conversation up to the end of one of its
  // turns, named by the user message that started it. Same project, same engine and model —
  // and the project directory as its workspace: a fork copies what was said, not
  // a worktree.
  app.post("/api/threads/:id/fork", async (c) => {
    const source = await threads.get(c.req.param("id"));
    if (source == null) throw new NotFoundError(`线程不存在: ${c.req.param("id")}`, "thread_not_found");
    const body = (await c.req.json().catch(() => undefined)) as { messageId?: unknown } | undefined;
    if (typeof body?.messageId !== "string") throw new BadRequestError("缺少 messageId", "invalid_message");
    const messages = planFork(source.messages, body.messageId);
    const thread = await threads.create({
      projectId: source.projectId,
      title: `${source.title}（分叉）`,
      engine: source.engine,
      ...(source.model != null ? { model: source.model } : {}),
      ...(source.reasoningEffort != null ? { reasoningEffort: source.reasoningEffort } : {}),
      ...(source.serviceTier != null ? { serviceTier: source.serviceTier } : {}),
      ...(source.contextWindow != null ? { contextWindow: source.contextWindow } : {}),
      ...(source.mode != null ? { mode: source.mode } : {}),
      messages,
      forkedFrom: { threadId: source.id, messageId: body.messageId, pending: true },
    });
    return c.json(thread, 201);
  });

  app.get("/api/threads/:id", async (c) => {
    const record = await threads.get(c.req.param("id"));
    if (record == null) throw new NotFoundError(`线程不存在: ${c.req.param("id")}`, "thread_not_found");
    return c.json(record);
  });

  app.patch("/api/threads/:id", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    const marksRead = "unread" in (body ?? {});
    if (marksRead && typeof body?.unread !== "boolean") throw new BadRequestError("unread 只能是布尔值", "invalid_unread");
    const nextTurnFields = new Set(["model", "reasoningEffort", "serviceTier", "contextWindow", "unread"]);
    const update = async () => {
      const current = await threads.get(id);
      if (current == null) throw new NotFoundError(`线程不存在: ${id}`, "thread_not_found");
      // A running turn owns its configuration snapshot. Model choices are saved
      // for the next turn, including queued turns; lifecycle edits still wait.
      const canEditWhileRunning = Object.keys(body ?? {}).every((key) =>
        nextTurnFields.has(key) || (key === "engine" && body?.engine === current.engine),
      );
      if (!canEditWhileRunning && runs.isRunning(id)) {
        throw new ConflictError(`线程正在运行，无法修改: ${id}`, "thread_running");
      }

      // `engine` and `model` travel together: picking another engine's model on an
      // empty thread is one edit, not two.
      const engine = asEngine(body?.engine);
      // Switching engines mid-conversation would hand a history the new runtime
      // never produced to a session that cannot resume it. An empty thread has
      // nothing to carry over, so it is free to change.
      if (engine != null && engine !== current.engine && current.messages.length > 0) {
        throw new ConflictError("已有对话的任务不能换引擎，请新建任务", "engine_locked");
      }

      // 模式 decides what the *next* turn does, so it cannot change under a turn
      // that is already running or parked on a question.
      const mode = body?.mode === undefined ? undefined : readThreadMode(body.mode);
      if (mode != null) assertNotLive(current);
      // Either half of「模式 + 引擎」may be the one that breaks the pair.
      assertModeSupported(mode ?? current.mode ?? "agent", engine ?? current.engine);

      // 归档 is a lifecycle move, not a field edit: it reclaims the task's
      // worktree on the way in and restores it on the way out. The task moves
      // first — this update is what the sidebar sees — and carries a
      // `transition` while its worktree catches up; the response waits for that.
      const lifecycle: ThreadPatch = {};
      if ("archived" in (body ?? {})) {
        if (typeof body?.archived !== "boolean") throw new BadRequestError("archived 只能是布尔值", "invalid_archived");
        // A pending worktree cannot be archived before it has a record to reclaim.
        if (body.archived && current.workspaceState === "creating") {
          throw new ConflictError("工作目录正在创建，稍后再归档", "workspace_not_ready");
        }
        // Archiving reclaims the worktree, so it needs the same guard 收口 does.
        assertNotLive(current);
        assertSettled(current);
        const workspace = current.workspace;
        if (body.archived) {
          if (current.archivedAt == null) {
            lifecycle.archivedAt = new Date().toISOString();
            if (workspace != null && workspace.reclaimed !== true) {
              lifecycle.transition = "archiving";
              if (readPreserveChanges(body.preserveChanges)) lifecycle.archivePreserveChanges = true;
            } else {
              // Nothing to reclaim, so the move is complete now — see `finishTransition`.
              lifecycle.applyUndo = undefined;
            }
          }
        } else {
          lifecycle.archivedAt = undefined;
          if (workspace?.reclaimed === true && workspace.snapshotPath != null) lifecycle.transition = "unarchiving";
        }
      }
      const direction = lifecycle.transition;
      const release = direction != null ? claimTransition(id, direction) : undefined;
      try {
        const record = await threads.update(id, {
          ...lifecycle,
          ...(typeof body?.title === "string" ? { title: body.title } : {}),
          ...(engine != null ? { engine } : {}),
          ...(mode != null ? { mode } : {}),
          ...(marksRead ? { unread: body?.unread === true } : {}),
          ...("model" in (body ?? {}) ? { model: typeof body?.model === "string" ? body.model : undefined } : {}),
          // `null` clears it; an absent key leaves it alone.
          ...("reasoningEffort" in (body ?? {}) ? { reasoningEffort: readReasoningEffort(body?.reasoningEffort) } : {}),
          ...("serviceTier" in (body ?? {}) ? { serviceTier: readServiceTier(body?.serviceTier) } : {}),
          // A window belongs to the model it was picked for: another model takes its own unless the same edit names one.
          ...("contextWindow" in (body ?? {})
            ? { contextWindow: readContextWindow(body?.contextWindow) }
            : "model" in (body ?? {}) && body?.model !== current.model
              ? { contextWindow: undefined }
              : {}),
        });
        if (direction == null) return c.json(record);
        return c.json(await finishTransition(id, direction, current.archivedAt));
      } finally {
        release?.();
      }
    };
    const keys = Object.keys(body ?? {});
    if (keys.every(key => nextTurnFields.has(key))) return update();
    if (keys.every(key => nextTurnFields.has(key) || key === "engine") &&
        (await threads.get(id))?.engine === body?.engine) return update();
    return runs.withIdleThread(id, body?.archived === true ? "归档" : body?.archived === false ? "恢复" : "修改任务", update);
  });
}

/** 手动 /compact; what it does in the background is `compactInBackground`. */
export function registerCompactRoute(app: Hono, deps: Pick<RouteDeps, "threads" | "runs" | "registry" | "capabilitiesOf" | "threadOf" | "assertNotArchived" | "compactInBackground">): void {
  const { threads, runs, registry, capabilitiesOf, threadOf, assertNotArchived, compactInBackground } = deps;

  app.post("/api/threads/:id/compact", async (c) => {
    const id = c.req.param("id");
    if (runs.isRunning(id)) throw new ConflictError("任务运行中，等它结束再压缩", "thread_running");
    const thread = await threadOf(id);
    assertNotArchived(thread);
    if (!capabilitiesOf(thread.engine).compact) {
      throw new BadRequestError("这个引擎没有手动压缩，上下文快满时它会自己压", "compact_unsupported");
    }
    if (thread.status === "awaiting-approval" || thread.status === "awaiting-input") {
      throw new ConflictError("有待处理的审批或提问，先处理完再压缩", "compact_pending");
    }
    if (thread.messages.length < 2) throw new BadRequestError("没有可压缩的对话", "compact_empty");

    // A harness keeps the transcript the model sees; rewriting ours would only
    // desynchronise the two. `/compact` is a prompt its runtime understands, so
    // it goes in as a turn — marked, so the log draws it as the marker and
    // not as a message the user wrote.
    if (registry[thread.engine]?.statelessTurns !== true) {
      const request: UIMessage = {
        id: randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "/compact" }],
        metadata: { compactRequested: { at: new Date().toISOString() } } satisfies ThreadMessageMetadata,
      };
      await runs.start(id, [request]);
      return c.json(await threadOf(id));
    }

    // Taken in one step with the checks, after the last await above: a turn that
    // got under way while those ran is refused for here, not raced.
    const release = runs.claimCompaction(id);
    const startedAt = new Date().toISOString();
    let record: ThreadRecord;
    try {
      record = await threads.update(id, { compaction: { startedAt } });
    } catch (error) {
      release();
      throw error;
    }
    void compactInBackground(id, startedAt, release);
    return c.json(record, 202);
  });
}

/** 删除任务, and everything that was only the task's. */
export function registerDeleteThreadRoute(app: Hono, deps: Pick<RouteDeps, "threads" | "projects" | "plans" | "drafts" | "runs" | "dataDir" | "log" | "pendingWorkspaces" | "waitForTransition" | "projectOf">): void {
  const { threads, projects, plans, drafts, runs, dataDir, log, pendingWorkspaces, waitForTransition, projectOf } = deps;

  app.delete("/api/threads/:id", async (c) => {
    const id = c.req.param("id");
    await runs.waitForIdleOperation(id);
    await runs.stop(id);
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
      return c.body(null, 204);
    });
  });
}
