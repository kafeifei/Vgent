/** 模型提供商: the user's provider accounts, the catalog there is to connect, and pulling a provider's model list. */
import {
  ModelDiscoveryError,
  POPULAR_PROVIDER_IDS,
  PROVIDER_PROTOCOLS,
  discoverProviderModels,
  parseProviderInput,
  redactProvider,
  summarizeCatalogProvider,
  type ProviderInput,
  type ProviderProtocol,
} from "@vgent/providers";
import type { Hono } from "hono";
import { BadRequestError, NotFoundError, UpstreamModelError } from "../errors.js";
import { endpointIdentity } from "./body.js";
import type { RouteDeps } from "./deps.js";

export function registerProviderRoutes(app: Hono, deps: Pick<RouteDeps, "providers" | "catalog" | "settings" | "options">): void {
  const { providers, catalog, settings, options } = deps;

  // 模型提供商: an account (endpoints + key) and, per agent, the models the user
  // ticked. Keys go in and never come out — every response is the redacted form.

  const readProviderBody = async (c: { req: { json(): Promise<unknown> } }): Promise<ProviderInput> => {
    const body = await c.req.json().catch(() => undefined);
    try {
      return parseProviderInput(body);
    } catch (error) {
      throw new BadRequestError(error instanceof Error ? error.message : String(error), "invalid_provider");
    }
  };

  app.get("/api/providers", async (c) => c.json({ providers: (await providers.list()).map(redactProvider) }));

  // 提供商目录: every provider there is to connect (models.dev, cached), without
  // their models — those come one provider at a time, when the user picks one.
  app.get("/api/providers/catalog", async (c) => {
    const snapshot = c.req.query("refresh") != null ? await catalog.refresh() : await catalog.get();
    return c.json({
      source: snapshot.source,
      ...(snapshot.fetchedAt != null ? { fetchedAt: snapshot.fetchedAt } : {}),
      popular: POPULAR_PROVIDER_IDS.filter((id) => snapshot.providers.some((entry) => entry.id === id)),
      providers: snapshot.providers.map(summarizeCatalogProvider),
    });
  });

  app.get("/api/providers/catalog/:id", async (c) => {
    const id = c.req.param("id");
    const entry = (await catalog.get()).providers.find((provider) => provider.id === id);
    if (entry == null) throw new NotFoundError(`目录里没有提供商 ${JSON.stringify(id)}`, "provider_not_found");
    return c.json(entry);
  });

  app.post("/api/providers", async (c) => c.json(redactProvider(await providers.create(await readProviderBody(c))), 201));

  app.patch("/api/providers/:id", async (c) => c.json(redactProvider(await providers.update(c.req.param("id"), await readProviderBody(c)))));

  app.delete("/api/providers/:id", async (c) => {
    const id = c.req.param("id");
    await providers.remove(id);
    // A provider connected again later under the same id starts at the end, like any new one.
    const { providerOrder } = await settings.get();
    if (providerOrder?.includes(id) === true) await settings.mutate((current) => ({ providerOrder: (current.providerOrder ?? []).filter((entry) => entry !== id) }));
    return c.body(null, 204);
  });

  // 拉模型清单. Works before the provider is saved (the form sends the key it
  // holds) and after (`providerId` alone uses the stored key), so「拉下来我选」
  // never needs the key typed twice.
  app.post("/api/providers/discover", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as
      | { providerId?: unknown; baseURL?: unknown; protocol?: unknown; apiKey?: unknown }
      | undefined;
    const baseURL = typeof body?.baseURL === "string" ? body.baseURL.trim() : "";
    if (baseURL === "") throw new BadRequestError("缺少 baseURL", "invalid_provider");
    const protocol = body?.protocol ?? "openai-compatible";
    if (!(PROVIDER_PROTOCOLS as readonly unknown[]).includes(protocol)) throw new BadRequestError("protocol 不合法", "invalid_provider");
    const stored = typeof body?.providerId === "string" ? await providers.get(body.providerId) : undefined;
    const typedKey = typeof body?.apiKey === "string" && body.apiKey.trim() !== "" ? body.apiKey.trim() : undefined;
    // The stored key goes only where it was stored for. Otherwise the caller names
    // the host that receives it, and this route reads the key out — which every
    // other route promises never to do. A key typed into the form is the caller's
    // own, and may go anywhere; changing a saved provider's address means typing it again.
    if (typedKey == null && stored?.apiKey != null) {
      const known = Object.values(stored.agents).map((agent) => endpointIdentity(agent?.baseURL ?? ""));
      if (!known.includes(endpointIdentity(baseURL))) {
        throw new BadRequestError("已保存的 key 只发往它保存时的地址；要换地址，请重新输入 key", "provider_key_needs_reentry");
      }
    }
    const apiKey = typedKey ?? stored?.apiKey;
    try {
      const models = await discoverProviderModels({
        baseURL,
        protocol: protocol as ProviderProtocol,
        ...(apiKey != null ? { apiKey } : {}),
        ...(options.providerFetch != null ? { fetch: options.providerFetch } : {}),
        signal: c.req.raw.signal,
      });
      return c.json({ models });
    } catch (error) {
      if (error instanceof ModelDiscoveryError) {
        // The provider answered and said no to the key: the one failure the connect dialog must not shrug off.
        const rejected = error.status === 401 || error.status === 403;
        throw new UpstreamModelError(error.message, rejected ? "provider_key_rejected" : "provider_discovery_failed");
      }
      throw error;
    }
  });
}
