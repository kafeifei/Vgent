/** 订阅: the models the shared accounts bring, and their per-agent switches. */
import { PROVIDER_AGENTS } from "@vgent/providers";
import type { Hono } from "hono";
import { BadRequestError, NotFoundError } from "../errors.js";
import { withHiddenModels } from "../subscriptions.js";
import type { RouteDeps } from "./deps.js";

export function registerSubscriptionRoutes(app: Hono, deps: Pick<RouteDeps, "subscriptions" | "settings" | "asEngine">): void {
  const { subscriptions, settings, asEngine } = deps;

  app.get("/api/subscriptions", async (c) => {
    return c.json({ subscriptions: await subscriptions.list(await settings.get(), { refresh: c.req.query("refresh") === "1" }) });
  });

  // One switch, or a whole column of them. Addressed by the table's row ids; the
  // per-agent model id behind each is ours to know, not the client's.
  app.put("/api/subscriptions/:id/models", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => undefined)) as { agent?: unknown; models?: unknown; enabled?: unknown } | undefined;
    // A column of the table: an engine that has none of its own (it rides on another's) has nothing to switch here.
    const engine = asEngine(body?.agent);
    const agent = PROVIDER_AGENTS.find((entry) => entry === engine);
    const rowIds = Array.isArray(body?.models) ? body.models.filter((entry): entry is string => typeof entry === "string") : [];
    if (agent == null || typeof body?.enabled !== "boolean") throw new BadRequestError("需要 agent、models 和 enabled", "invalid_subscription_models");
    const rows = await subscriptions.models(id, await settings.get());
    if (rows == null) throw new NotFoundError(`没有订阅 ${JSON.stringify(id)}`, "subscription_not_found");
    const specs = rows.flatMap((row) => (rowIds.includes(row.id) && row.agents[agent] != null ? [row.agents[agent].spec] : []));
    const enabled = body.enabled;
    const next = await settings.mutate((current) => ({ hiddenModels: withHiddenModels(current.hiddenModels, agent, specs, enabled) }));
    return c.json({ models: (await subscriptions.models(id, next)) ?? [] });
  });
}
