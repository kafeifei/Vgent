/** 改动、收口、检查点: a task's diff against its baseline, winding it up, and putting its files back to a checkpoint. */
import type { Hono } from "hono";
import { createCheckpoint, listCheckpointCommits, pinBaseline, restoreCheckpoint } from "../checkpoints.js";
import { BadRequestError, NotFoundError, VgentServerError } from "../errors.js";
import type { ChangesResponse, DiffBase } from "../git.js";
import { asIntegrateAction, changeStatsOf, oneAtATime, type TaskTarget } from "../integrate.js";
import { asRestoreTarget, lastTurnPair, planRestore, type RestoreTarget } from "../restore.js";
import type { CheckpointPreview, CheckpointRestore, ThreadRecord, ThreadRestorePoint } from "../types.js";
import type { RouteDeps } from "./deps.js";

export function registerChangeRoutes(app: Hono, deps: Pick<RouteDeps, "threads" | "git" | "integrator" | "runs" | "log" | "threadOf" | "targetFor" | "targetOf" | "guardRemoteFile" | "isLive" | "assertNotLive" | "restat">): void {
  const { threads, git, integrator, runs, log, threadOf, targetFor, targetOf, guardRemoteFile, isLive, assertNotLive, restat } = deps;

  /**
   * 改动的范围: 「全部改动」 is the task against its 任务基线 — the working
   * directory as it stands. 「上一轮」 is the last turn's two snapshots against
   * each other, tree to tree, so it never looks at the working directory at all
   * and has nothing to revert against.
   */
  const scopedBase = (thread: ThreadRecord, target: TaskTarget, scope: string | undefined): DiffBase | undefined => {
    if (scope !== "last-turn") return target.baseline;
    const pair = lastTurnPair(thread.messages);
    if (pair == null) throw new NotFoundError("这个任务还没有可以单独看的上一轮", "last_turn_unavailable");
    return pair;
  };

  app.get("/api/threads/:id/changes", async (c) => {
    const thread = await threadOf(c.req.param("id"));
    const target = await targetFor(thread);
    const scope = c.req.query("scope");
    const snapshot = await git.changes(target.repoPath, scopedBase(thread, target, scope));
    // The user can commit, edit or `git checkout` outside Vgent, which leaves
    // the record's 「+N −M」 — and with it the 待验收 bucket — describing a tree
    // that no longer exists. This panel just counted the real one, for free.
    // Only in the default scope: 「上一轮」 counts something else entirely.
    if (scope !== "last-turn" && !isLive(thread)) {
      const stats = changeStatsOf(snapshot);
      const stored = thread.changeStats;
      if (stored?.files !== stats.files || stored.additions !== stats.additions || stored.deletions !== stats.deletions) {
        await threads.update(thread.id, { changeStats: stats });
      }
    }
    const body: ChangesResponse = { ...snapshot, lastTurn: lastTurnPair(thread.messages) != null };
    return c.json(body);
  });

  app.get("/api/threads/:id/changes/file", async (c) => {
    const thread = await threadOf(c.req.param("id"));
    const target = await targetFor(thread);
    const path = c.req.query("path");
    if (path == null || path.length === 0) throw new BadRequestError("缺少 path", "invalid_path");
    await guardRemoteFile(c, target.repoPath, path);
    return c.json(await git.fileDiff(target.repoPath, path, scopedBase(thread, target, c.req.query("scope"))));
  });

  app.post("/api/threads/:id/changes/revert", async (c) => runs.withIdleThread(c.req.param("id"), "还原文件", async () => {
    const id = c.req.param("id");
    const target = await targetOf(id);
    const body = (await c.req.json().catch(() => undefined)) as { path?: unknown } | undefined;
    if (typeof body?.path !== "string" || body.path.length === 0) throw new BadRequestError("缺少 path", "invalid_path");
    const path = body.path;
    // In line with 带回 and 恢复到此处 on the same checkout, never in between them.
    const result = await oneAtATime(target.repoPath, () => git.revert(target.repoPath, path, target.baseline, { threadId: id, log }));
    await restat(id);
    return c.json(result);
  }));

  // --- 收口 -------------------------------------------------------------

  app.get("/api/threads/:id/integration", async (c) => {
    const thread = await threadOf(c.req.param("id"));
    return c.json(await integrator.status(await targetFor(thread), thread.applyUndo != null ? { applyUndo: thread.applyUndo } : {}));
  });

  app.post("/api/threads/:id/integrate", async (c) => runs.withIdleThread(c.req.param("id"), "收口", async () => {
    const id = c.req.param("id");
    const thread = await threadOf(id);
    assertNotLive(thread);
    const target = await targetFor(thread);
    const body = (await c.req.json().catch(() => undefined)) as
      | { action?: unknown; message?: unknown; conflicts?: unknown }
      | undefined;
    const action = asIntegrateAction(body?.action);
    const result = await integrator.integrate(target, {
      action,
      threadId: id,
      ...(typeof body?.message === "string" ? { message: body.message } : {}),
      // Anything but the explicit 「带冲突标记合并」 keeps today's behaviour.
      ...(body?.conflicts === "markers" ? { conflicts: "markers" as const } : {}),
      ...(thread.applyUndo != null ? { applyUndo: thread.applyUndo } : {}),
    });
    // 提交 in the user's own checkout leaves their other uncommitted work right
    // where it was, so the 任务基线 moves to the state just after the commit:
    // what the task committed stops counting as its un-integrated 改动, and what
    // is still the user's own goes on not counting at all.
    const moved =
      action === "commit" && target.mode === "project" && thread.baselineCommit != null
        ? await pinBaseline({ repoPath: target.repoPath, threadId: id, log })
        : undefined;
    const updated = await threads.update(id, {
      outcome: result.outcome ?? undefined,
      ...(result.pr != null ? { pr: result.pr } : {}),
      ...(result.applyUndo !== undefined ? { applyUndo: result.applyUndo ?? undefined } : {}),
      ...(moved != null ? { baselineCommit: moved } : {}),
    });
    await restat(id);
    const record = (await threads.get(id)) ?? updated;
    // The record plus what this one action did — a 带回 has a file list to show,
    // and a push to a non-GitHub remote has a sentence to read.
    return c.json({
      ...record,
      ...(result.apply != null ? { apply: result.apply } : {}),
      ...(result.undo != null ? { undo: result.undo } : {}),
      ...(result.note != null ? { note: result.note } : {}),
    });
  }));

  // --- checkpoint -------------------------------------------------------

  /**
   * What a restore would move: the target checkpoint, and the files the turns
   * between here and there touched. Both routes below go through it, so the
   * sentence the user confirms and the restore that follows can never disagree.
   */
  const planFor = async (thread: ThreadRecord, repoPath: string, target: RestoreTarget) =>
    planRestore({
      repoPath,
      thread,
      target,
      // An arbitrary sha is never checked out: every commit this can name comes
      // from one of the thread's own checkpoint refs.
      known: new Set(await listCheckpointCommits({ repoPath, threadId: thread.id })),
    });

  /** 确认前先说清楚会动几个文件 — read-only, and the same numbers the restore itself will use. */
  app.get("/api/threads/:id/checkpoints/preview", async (c) => {
    const thread = await threadOf(c.req.param("id"));
    const target = await targetFor(thread);
    const messageId = c.req.query("messageId");
    const plan = await planFor(thread, target.repoPath, c.req.query("latest") === "1" ? { latest: true } : asRestoreTarget({ messageId }));
    const body: CheckpointPreview = { files: plan.files, whole: plan.whole };
    return c.json(body);
  });

  /**
   * 恢复到此处: put the files the task touched back to a checkpoint, and keep
   * what they were before as an undo point. Only the working directory moves —
   * the index, HEAD and the conversation are all left exactly as they are, and
   * every file outside the span is left alone too.
   *
   * The same route moves *forward* again: `messageId` names where the thread
   * should stand, and `latest: true` undoes the restore for good.
   */
  app.post("/api/threads/:id/checkpoints/restore", async (c) => runs.withIdleThread(c.req.param("id"), "恢复检查点", async () => {
    const id = c.req.param("id");
    const thread = await threadOf(id);
    assertNotLive(thread);
    const target = await targetFor(thread);
    const restoreTarget = asRestoreTarget(await c.req.json().catch(() => undefined));

    // Planned, snapshotted and written in one go, in line with 带回 and 还原 on the same checkout.
    const { plan, undo, moved } = await oneAtATime(target.repoPath, async () => {
      const plan = await planFor(thread, target.repoPath, restoreTarget);
      // Taken first, and required: a restore nobody can undo is not one we offer.
      const undo = await createCheckpoint({ repoPath: target.repoPath, threadId: id, undo: true, log });
      if (undo == null) {
        throw new VgentServerError({ message: "没能保存当前状态，已放弃恢复", status: 500, code: "checkpoint_failed" });
      }
      const moved = await restoreCheckpoint({
        repoPath: target.repoPath,
        commit: plan.commit,
        ...(plan.paths != null ? { paths: plan.paths } : {}),
        log,
      });
      return { plan, undo, moved };
    });
    log.info(
      `线程 ${id} 恢复到 ${plan.commit.slice(0, 7)}${plan.whole ? "（整目录）" : `（${plan.files} 个文件）`}：写回 ${moved.written} 个，删除 ${moved.deleted} 个`,
    );
    // 「回到最新」 ends the stretch; anything else records where the thread now
    // stands — keeping the *first* undo snapshot, which is the only 最新 there is.
    const restoredTo: ThreadRestorePoint | undefined =
      plan.at == null
        ? undefined
        : { messageId: plan.at, undoCommit: thread.restoredTo?.undoCommit ?? undo.commit, at: new Date().toISOString() };
    await threads.update(id, { restoredTo });
    await restat(id);
    const stats = (await threads.get(id))?.changeStats;
    const body: CheckpointRestore = {
      restored: plan.commit,
      undo: undo.commit,
      files: moved.written + moved.deleted,
      whole: plan.whole,
      ...(restoredTo != null ? { restoredTo } : {}),
      ...(stats != null ? { changeStats: stats } : {}),
    };
    return c.json(body);
  }));
}
