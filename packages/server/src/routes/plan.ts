/** 计划文档: the markdown a Plan turn leaves behind, read and saved. */
import type { Hono } from "hono";
import { readPlanContent } from "./body.js";
import type { RouteDeps } from "./deps.js";

export function registerPlanRoutes(app: Hono, deps: Pick<RouteDeps, "plans" | "runs" | "threadOf" | "assertNotLive">): void {
  const { plans, runs, threadOf, assertNotLive } = deps;

  // The Plan turn's product: a markdown file the user edits by hand and Build
  // hands back to Agent mode verbatim. Not part of the thread record — see
  // `store/plans.ts`.
  app.get("/api/threads/:id/plan", async (c) => c.json(await plans.get((await threadOf(c.req.param("id"))).id)));

  app.put("/api/threads/:id/plan", async (c) => runs.withIdleThread(c.req.param("id"), "保存计划", async () => {
    const thread = await threadOf(c.req.param("id"));
    // Saving under a running turn would be overwritten by it the moment it ends.
    assertNotLive(thread);
    const body = (await c.req.json().catch(() => undefined)) as { content?: unknown } | undefined;
    return c.json(await plans.put(thread.id, readPlanContent(body?.content)));
  }));
}
