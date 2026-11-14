/** 排队: a task's durable follow-ups — adding, reordering, editing, removing, steering with one, sending one now. */
import type { Hono } from "hono";
import { BadRequestError, ConflictError } from "../errors.js";
import type { RouteDeps } from "./deps.js";

export function registerQueueRoutes(app: Hono, deps: Pick<RouteDeps, "queue" | "runs" | "log" | "threadOf" | "isLive" | "assertNotLive" | "assertNotArchived">): void {
  const { queue, runs, log, threadOf, isLive, assertNotLive, assertNotArchived } = deps;

  /** Durable follow-ups: Enter steers; Command+Enter queues a next turn. */
  app.post("/api/threads/:id/queue", async (c) => {
    const id = c.req.param("id");
    assertNotArchived(await threadOf(id));
    const body = (await c.req.json().catch(() => undefined)) as { text?: unknown; mode?: unknown; files?: unknown } | undefined;
    const mode = body?.mode ?? (Array.isArray(body?.files) && body.files.length > 0 ? "queue" : "steer");
    if (mode !== "queue" && mode !== "steer") throw new BadRequestError("mode 必须是 queue 或 steer", "invalid_queue_mode");
    const record = await queue.append(id, body?.text, mode, body?.files);
    const item = record.queue?.at(-1);
    if (mode === "steer" && item != null) await runs.steer(id, item.text, item.id);
    // A turn can settle between the client seeing 「运行中」 and this write
    // landing. The dispatcher already ran on an empty queue by then, so it is
    // nudged again — it re-checks the status and does nothing unless the
    // thread really is idle.
    void runs.dispatchQueue(id).catch((error: unknown) => log.warn(`线程 ${id} 的排队消息没能发出`, error));
    return c.json(await threadOf(id));
  });

  app.put("/api/threads/:id/queue/order", async (c) => {
    const id = c.req.param("id");
    await threadOf(id);
    const body = (await c.req.json().catch(() => undefined)) as { ids?: unknown } | undefined;
    if (!Array.isArray(body?.ids) || !body.ids.every((entry) => typeof entry === "string")) {
      throw new BadRequestError("ids 必须是消息 ID 数组", "invalid_queue_order");
    }
    return c.json(await queue.reorder(id, body.ids));
  });

  app.post("/api/threads/:id/queue/:itemId/steer", async (c) => {
    const id = c.req.param("id");
    const thread = await threadOf(id);
    if (!isLive(thread)) throw new ConflictError("当前没有运行中的回合", "thread_not_running");
    const record = await queue.setMode(id, c.req.param("itemId"), "steer");
    const item = record.queue?.find((entry) => entry.id === c.req.param("itemId"));
    if (item != null) await runs.steer(id, item.text, item.id);
    return c.json(await threadOf(id));
  });

  app.patch("/api/threads/:id/queue/:itemId", async (c) => {
    const id = c.req.param("id");
    await threadOf(id);
    const body = (await c.req.json().catch(() => undefined)) as { text?: unknown } | undefined;
    return c.json(await queue.edit(id, c.req.param("itemId"), body?.text));
  });

  app.delete("/api/threads/:id/queue/:itemId", async (c) => {
    const id = c.req.param("id");
    await threadOf(id);
    return c.json(await queue.remove(id, c.req.param("itemId")));
  });

  /**
   * 「发送」 on a paused queue: the user decides the stopped or failed turn is
   * dealt with and this item may go now. Same start path as everything else.
   *
   * `{ interrupt: true }` is 「打断并发送」 on a live task: the running (or
   * parked) turn is stopped first, exactly as 停止 would, and then this item
   * goes. Without it a live task still answers 409 — nothing jumps a running
   * turn by accident.
   */
  app.post("/api/threads/:id/queue/:itemId/send", async (c) => {
    const id = c.req.param("id");
    const itemId = c.req.param("itemId");
    const body = (await c.req.json().catch(() => undefined)) as { interrupt?: unknown } | undefined;
    const thread = await threadOf(id);
    assertNotArchived(thread);
    await queue.reserveSend(id, itemId, true);
    try {
      if (body?.interrupt === true && isLive(thread)) await runs.stop(id);
      else assertNotLive(thread);
      // A started event may have arrived while the old turn was stopping.
      const current = (await threadOf(id)).queue?.find(item => item.id === itemId);
      if (!current || current.applied) throw new ConflictError("这条引导已进入当前回合", "steer_already_applied");
      await runs.sendQueued(id, itemId);
    } finally {
      await queue.reserveSend(id, itemId, false);
    }
    return c.json(await threadOf(id));
  });
}
