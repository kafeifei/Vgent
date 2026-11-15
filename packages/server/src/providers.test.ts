import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type VgentApp } from "./app.js";
import { providerRoute } from "./engines/claude-code.js";
import { codexProviderRoute } from "./engines/codex.js";
import { createProviderStore } from "./store/providers.js";
import { createAccountRegistry } from "./accounts/registry.js";
import { createGitHubAccounts } from "./accounts/github.js";

const TOKEN = "test-token-0123456789";
const ORIGIN = "http://127.0.0.1:7412";
const SECRET = "sk-super-secret-value";

const dirs: string[] = [];
const apps: VgentApp[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(apps.splice(0).map((app) => app.shutdown()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vgent-providers-"));
  dirs.push(dir);
  return dir;
}

/** Claude Code's model list reads the provider catalog; unless a test answers for models.dev, nothing goes there. */
const offlineCatalog: typeof globalThis.fetch = async () => {
  throw new Error("offline in tests");
};

function makeApp(dataDir: string, providerFetch?: typeof globalThis.fetch): VgentApp {
  const instance = createApp({ dataDir, token: TOKEN, catalogFetch: offlineCatalog, ...(providerFetch != null ? { providerFetch } : {}) });
  apps.push(instance);
  return instance;
}

function request(app: VgentApp, path: string, init?: { method?: string; body?: unknown }): Promise<Response> {
  return app.app.request(`${ORIGIN}${path}`, {
    method: init?.method ?? "GET",
    headers: { authorization: `Bearer ${TOKEN}`, ...(init?.body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

const deepseekInput = {
  name: "DeepSeek",
  presetId: "deepseek",
  apiKey: SECRET,
  agents: {
    vgent: { baseURL: "https://api.deepseek.com", protocol: "openai-compatible", models: [{ id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", contextWindow: 1_000_000 }] },
    "claude-code": { baseURL: "https://api.deepseek.com/anthropic", models: [{ id: "deepseek-v4-flash" }] },
  },
};

describe("provider store", () => {
  it("writes the key to a 0600 file and gives ids that do not collide", async () => {
    const dir = await tempDir();
    const store = createProviderStore(dir);

    const first = await store.create({ name: "DeepSeek", presetId: "deepseek", apiKey: SECRET, agents: {} });
    const second = await store.create({ name: "DeepSeek 备用", presetId: "deepseek", agents: {} });

    expect(first.id).toBe("deepseek");
    expect(second.id).toBe("deepseek-2");
    expect((await stat(join(dir, "providers.json"))).mode & 0o777).toBe(0o600);
    // A second store instance on the same directory sees what the first wrote.
    expect((await createProviderStore(dir).get("deepseek"))?.apiKey).toBe(SECRET);
  });

  it("keeps, replaces or clears the key on update, by how the field is sent", async () => {
    const store = createProviderStore(await tempDir());
    const { id } = await store.create({ name: "P", apiKey: SECRET, agents: {} });

    expect((await store.update(id, { name: "P2", agents: {} })).apiKey).toBe(SECRET);
    expect((await store.update(id, { name: "P2", apiKey: "sk-new", agents: {} })).apiKey).toBe("sk-new");
    expect((await store.update(id, { name: "P2", apiKey: "", agents: {} })).apiKey).toBeUndefined();
  });

  it("does not lose a change when several land at once", async () => {
    const store = createProviderStore(await tempDir());
    await Promise.all(Array.from({ length: 8 }, (_, n) => store.create({ name: `p${n}`, agents: {} })));
    expect(await store.list()).toHaveLength(8);
  });

  it("refuses an id that is taken or built in", async () => {
    const store = createProviderStore(await tempDir());
    await store.create({ id: "mine", name: "Mine", agents: {} });
    await expect(store.create({ id: "mine", name: "Again", agents: {} })).rejects.toMatchObject({ status: 409 });
    await expect(store.create({ id: "gateway", name: "G", agents: {} })).rejects.toMatchObject({ status: 409 });
  });
});

describe("provider routes", () => {
  it("creates, lists, updates and deletes — and the key never comes back out", async () => {
    const dir = await tempDir();
    const app = makeApp(dir);

    const created = await request(app, "/api/providers", { method: "POST", body: deepseekInput });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain(SECRET);
    expect(JSON.parse(createdText)).toMatchObject({ id: "deepseek", hasKey: true, agents: { "claude-code": { protocol: "anthropic" } } });

    const listedText = await (await request(app, "/api/providers")).text();
    expect(listedText).not.toContain(SECRET);
    const listed = JSON.parse(listedText) as { providers: { id: string }[] };
    expect(listed.providers.map((provider) => provider.id)).toEqual(["deepseek"]);

    // An edit that does not mention the key keeps it.
    const patched = await request(app, "/api/providers/deepseek", { method: "PATCH", body: { ...deepseekInput, apiKey: undefined, name: "DeepSeek 主账号" } });
    expect(await patched.json()).toMatchObject({ name: "DeepSeek 主账号", hasKey: true });
    expect(await readFile(join(dir, "providers.json"), "utf8")).toContain(SECRET);

    // Neither the settings route nor the state stream knows providers exist.
    expect(await (await request(app, "/api/settings")).text()).not.toContain(SECRET);

    expect((await request(app, "/api/providers/deepseek", { method: "DELETE" })).status).toBe(204);
    expect((await request(app, "/api/providers/deepseek", { method: "DELETE" })).status).toBe(404);
  });

  it("answers a malformed body with what is wrong", async () => {
    const app = makeApp(await tempDir());
    const response = await request(app, "/api/providers", { method: "POST", body: { name: "X", agents: { vgent: { baseURL: "nope", models: [] } } } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_provider" } });
  });

  it("lists each engine's provider models under `<provider>:<model>`, and only for the engines the provider has an address for", async () => {
    // No Codex login, no gateway key, no Anthropic key: every engine's own list
    // stays builtin, so the route answers without touching the network.
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CODEX_HOME", await tempDir());
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
    const app = makeApp(await tempDir());
    await request(app, "/api/providers", { method: "POST", body: deepseekInput });

    const vgent = (await (await request(app, "/api/engines/vgent/models")).json()) as { models: { id: string; provider?: string; contextWindow?: number }[] };
    // A provider's model arrives with its 推理强度 like any other: the levels follow from how the engine carries the effort.
    expect(vgent.models).toContainEqual({
      id: "deepseek:deepseek-v4-pro",
      label: "DeepSeek V4 Pro",
      provider: "DeepSeek",
      contextWindow: 1_000_000,
      // Known only by its 1M window, so a shorter one is offered beside it.
      contextOptions: [300_000, 1_000_000],
      // The same key under every agent it is switched on for: the picker shows it once.
      modelKey: "deepseek/deepseek-v4-pro",
      // In the catalog, so it has a logo to show.
      source: { kind: "provider", id: "deepseek", name: "DeepSeek", logo: "deepseek" },
      // Who made it, which is what picks its default engine.
      vendor: "deepseek",
      reasoningLevels: ["provider-default", "low", "medium", "high"],
      defaultReasoningLevel: "high",
    });

    const claude = (await (await request(app, "/api/engines/claude-code/models")).json()) as { models: { id: string }[] };
    expect(claude.models.map((model) => model.id)).toContain("deepseek:deepseek-v4-flash");
    expect(claude.models.map((model) => model.id)).not.toContain("deepseek:deepseek-v4-pro");

    const codex = (await (await request(app, "/api/engines/codex/models")).json()) as { models: { id: string }[] };
    expect(codex.models.some((model) => model.id.startsWith("deepseek:"))).toBe(false);

    const engines = (await (await request(app, "/api/engines")).json()) as { engines: { id: string; capabilities: { customProviders: boolean } }[] };
    expect(Object.fromEntries(engines.engines.map((engine) => [engine.id, engine.capabilities.customProviders]))).toEqual({
      "claude-code": true,
      codex: true,
      vgent: true,
      opencode: true,
      pi: true,
    });
  });

  it("lists for Pi Durable what is ticked for the in-house engine, where it speaks the provider's protocol", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CODEX_HOME", await tempDir());
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
    const app = makeApp(await tempDir());
    await request(app, "/api/providers", { method: "POST", body: deepseekInput });
    // Gemini's own API: the in-house engine has a package for it, pi-ai has no way to be pointed at it.
    await request(app, "/api/providers", {
      method: "POST",
      body: { name: "Gemini", apiKey: SECRET, agents: { vgent: { baseURL: "https://generativelanguage.googleapis.com/v1beta", protocol: "google", models: [{ id: "gemini-3-pro" }] } } },
    });

    const list = async (engine: string) => ((await (await request(app, `/api/engines/${engine}/models`)).json()) as { models: { id: string; modelKey?: string; reasoningLevels?: string[] }[] }).models;
    const vgent = await list("vgent");
    const pi = await list("pi");

    expect(vgent.map((model) => model.id)).toEqual(expect.arrayContaining(["deepseek:deepseek-v4-pro", "gemini:gemini-3-pro"]));
    // The same spec and the same key as the in-house engine's row, so the picker shows the model once.
    expect(pi.map((model) => model.id)).toEqual(["deepseek:deepseek-v4-pro"]);
    expect(pi[0]).toMatchObject({ modelKey: "deepseek/deepseek-v4-pro", reasoningLevels: ["provider-default", "low", "medium", "high"] });
    // No settings column of its own: the provider keeps exactly the agents it was connected with.
    const stored = (await (await request(app, "/api/providers")).json()) as { providers: { id: string; agents: object }[] };
    expect(Object.keys(stored.providers.find((provider) => provider.id === "deepseek")!.agents).sort()).toEqual(["claude-code", "vgent"]);
  });

  it("preserves a local model's declared efforts through save and reload and lists only what each engine can carry", async () => {
    vi.stubEnv("CODEX_HOME", await tempDir());
    const dataDir = await tempDir();
    const app = makeApp(dataDir);
    const input = { id: "local", name: "Local", agents: {
      vgent: { baseURL: "http://127.0.0.1:8000/v1", models: [{ id: "local-glm", reasoningLevels: ["low", "high", "max"] }, { id: "no-control", reasoningLevels: [] }] },
      opencode: { baseURL: "http://127.0.0.1:8000/v1", models: [{ id: "local-glm", reasoningLevels: ["low", "high", "max"] }] },
    } };
    expect((await request(app, "/api/providers", { method: "POST", body: input })).status).toBe(201);
    expect((await request(app, "/api/providers/local", { method: "PATCH", body: input })).status).toBe(200);
    expect((await createProviderStore(dataDir).get("local"))?.agents.vgent?.models[0]?.reasoningLevels).toEqual(["low", "high", "max"]);
    for (const engine of ["vgent", "opencode", "pi"]) {
      const listing = await (await request(app, `/api/engines/${engine}/models`)).json() as { models: { id: string; reasoningLevels?: string[]; defaultReasoningLevel?: string }[] };
      expect(listing.models.find((model) => model.id === "local:local-glm")).toMatchObject({ reasoningLevels: engine === "vgent" ? ["low", "high"] : ["low", "high", "max"], defaultReasoningLevel: "high" });
      if (engine !== "opencode") expect(listing.models.find((model) => model.id === "local:no-control")).not.toHaveProperty("reasoningLevels");
    }
  });

  it("lists the sources in 提供商排序, and forgets a provider's place when it is disconnected", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CODEX_HOME", await tempDir());
    const app = createApp({ dataDir: await tempDir(), token: TOKEN, catalogFetch: offlineCatalog, probeClaudeLogin: async () => ({ loggedIn: true, email: "dev@example.com" }) });
    apps.push(app);
    await request(app, "/api/providers", { method: "POST", body: deepseekInput });
    type Listed = { models: { id: string; source?: { kind: string; id?: string; rank?: number } }[] };
    const sources = async () => {
      const listed = (await (await request(app, "/api/engines/claude-code/models")).json()) as Listed;
      return [...new Set(listed.models.map((model) => `${model.source?.id ?? model.source?.kind}@${model.source?.rank ?? "-"}`))];
    };
    expect(await sources()).toEqual(["claude-subscription@-", "deepseek@-"]);

    expect((await request(app, "/api/settings/provider-order", { method: "PUT", body: { order: "deepseek" } })).status).toBe(400);
    const saved = await request(app, "/api/settings/provider-order", { method: "PUT", body: { order: ["deepseek", "claude-subscription"] } });
    expect(await saved.json()).toMatchObject({ providerOrder: ["deepseek", "claude-subscription"] });
    expect(await sources()).toEqual(["deepseek@0", "claude-subscription@1"]);

    await request(app, "/api/providers/deepseek", { method: "DELETE" });
    expect(await (await request(app, "/api/settings")).json()).toMatchObject({ providerOrder: ["claude-subscription"] });
  });

  it("offers Codex a provider's models once the provider has a Codex address, under the Responses protocol whatever was sent", async () => {
    vi.stubEnv("CODEX_HOME", await tempDir());
    const app = makeApp(await tempDir());
    const created = await request(app, "/api/providers", {
      method: "POST",
      body: { name: "OpenAI", presetId: "openai", apiKey: SECRET, agents: { codex: { baseURL: "https://api.openai.com/v1", protocol: "anthropic", models: [{ id: "gpt-5.4", label: "GPT-5.4" }] } } },
    });
    expect(((await created.json()) as { agents: { codex: { protocol: string } } }).agents.codex.protocol).toBe("openai");
    const codex = (await (await request(app, "/api/engines/codex/models")).json()) as { models: { id: string; provider?: string }[] };
    expect(codex.models).toContainEqual({
      id: "openai:gpt-5.4",
      label: "GPT-5.4",
      provider: "OpenAI",
      modelKey: "openai/gpt-5.4",
      source: { kind: "provider", id: "openai", name: "OpenAI" },
      reasoningLevels: ["low", "medium", "high", "xhigh"],
      defaultReasoningLevel: "high",
    });
  });

  it("pulls a provider's model list with the form's key, or the stored one when the form has none", async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const providerFetch: typeof globalThis.fetch = async (input, init) => {
      seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ data: [{ id: "deepseek-v4-pro" }, { id: "deepseek-v4-flash" }] }), { status: 200 });
    };
    const app = makeApp(await tempDir(), providerFetch);
    await request(app, "/api/providers", { method: "POST", body: deepseekInput });

    const unsaved = await request(app, "/api/providers/discover", { method: "POST", body: { baseURL: "https://api.deepseek.com", apiKey: "sk-typed" } });
    expect(await unsaved.json()).toEqual({ models: [{ id: "deepseek-v4-pro" }, { id: "deepseek-v4-flash" }] });

    await request(app, "/api/providers/discover", { method: "POST", body: { providerId: "deepseek", baseURL: "https://api.deepseek.com" } });

    expect(seen).toEqual([
      { url: "https://api.deepseek.com/models", authorization: "Bearer sk-typed" },
      { url: "https://api.deepseek.com/models", authorization: `Bearer ${SECRET}` },
    ]);
  });

  it("sends the stored key only where it was stored for", async () => {
    const seen: string[] = [];
    const providerFetch: typeof globalThis.fetch = async (input, init) => {
      seen.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };
    const app = makeApp(await tempDir(), providerFetch);
    await request(app, "/api/providers", { method: "POST", body: deepseekInput });

    // The caller names the host: unguarded, this is a way to read the key out of "only in, never out".
    const elsewhere = await request(app, "/api/providers/discover", {
      method: "POST",
      body: { providerId: "deepseek", baseURL: "https://attacker.example", protocol: "openai-compatible" },
    });
    expect(elsewhere.status).toBe(400);
    expect(await elsewhere.json()).toMatchObject({ error: { code: "provider_key_needs_reentry" } });
    // Nor a look-alike that merely starts with the same host.
    const lookalike = await request(app, "/api/providers/discover", {
      method: "POST",
      body: { providerId: "deepseek", baseURL: "https://api.deepseek.com.attacker.example", protocol: "openai-compatible" },
    });
    expect(lookalike.status).toBe(400);
    expect(seen).toEqual([]);

    // Either address the provider was saved with, spelled with a trailing slash or not, is where the key belongs.
    const own = await request(app, "/api/providers/discover", {
      method: "POST",
      body: { providerId: "deepseek", baseURL: "https://api.deepseek.com/", protocol: "openai-compatible" },
    });
    expect(own.status).toBe(200);
    const anthropic = await request(app, "/api/providers/discover", {
      method: "POST",
      body: { providerId: "deepseek", baseURL: "https://api.deepseek.com/anthropic", protocol: "anthropic" },
    });
    expect(anthropic.status).toBe(200);
    expect(seen.length).toBe(2);
    expect(seen.every((entry) => entry.endsWith(`Bearer ${SECRET}`))).toBe(true);

    // A key typed into the form is the caller's own to send anywhere.
    const typed = await request(app, "/api/providers/discover", {
      method: "POST",
      body: { providerId: "deepseek", baseURL: "https://elsewhere.example", protocol: "openai-compatible", apiKey: "sk-typed" },
    });
    expect(typed.status).toBe(200);
    expect(seen[2]).toBe("https://elsewhere.example/models Bearer sk-typed");
  });

  it("turns a provider's refusal into a 502 that says why, without the key", async () => {
    const app = makeApp(await tempDir(), async () => new Response("{}", { status: 401 }));
    const response = await request(app, "/api/providers/discover", { method: "POST", body: { baseURL: "https://x.test", apiKey: SECRET } });
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).toContain("key 不对");
    expect(text).not.toContain(SECRET);
    // Its own code: connecting stops on a refused key, and shrugs off every other listing failure.
    expect(JSON.parse(text)).toMatchObject({ error: { code: "provider_key_rejected" } });

    const missing = makeApp(await tempDir(), async () => new Response("{}", { status: 404 }));
    const notFound = await request(missing, "/api/providers/discover", { method: "POST", body: { baseURL: "https://x.test" } });
    expect(await notFound.json()).toMatchObject({ error: { code: "provider_discovery_failed" } });
  });

  it("accepts a vendor's own protocol, and refuses one it has never heard of", async () => {
    const app = makeApp(await tempDir());
    const xai = { name: "xAI", presetId: "xai", apiKey: SECRET, agents: { vgent: { baseURL: "https://api.x.ai/v1", protocol: "xai", models: [] } } };
    expect((await request(app, "/api/providers", { method: "POST", body: xai })).status).toBe(201);
    const bogus = { ...xai, name: "Bogus", agents: { vgent: { baseURL: "https://x.test", protocol: "telepathy", models: [] } } };
    expect((await request(app, "/api/providers", { method: "POST", body: bogus })).status).toBe(400);
  });
});

describe("account routes", () => {
  it("signs an account out through its vendor CLI after an authenticated request, and refuses what is not an account", async () => {
    const homes: Array<string | undefined> = [];
    let signedIn = true;
    const app = createApp({
      dataDir: await tempDir(), token: TOKEN, catalogFetch: offlineCatalog,
      probeClaudeLogin: async () => (signedIn ? { loggedIn: true, email: "dev@example.com" } : { loggedIn: false }),
      accountOptions: { probeCodex: async () => ({ codex: { available: false, source: null } }), cli: { logout: async (_kind, home) => { homes.push(home); signedIn = false; } } },
    });
    apps.push(app);
    expect((await app.app.request(`${ORIGIN}/api/accounts/claude`, { method: "DELETE" })).status).toBe(401);
    expect(homes).toEqual([]);
    const after = await request(app, "/api/accounts/claude", { method: "DELETE" });
    expect(after.status).toBe(200);
    expect(((await after.json()) as { accounts: unknown[] }).accounts).toEqual([]);
    expect(homes).toEqual([undefined]);
    expect((await request(app, "/api/accounts/unknown", { method: "DELETE" })).status).toBe(404);
    expect((await request(app, "/api/accounts/claude/uses", { method: "PUT", body: { use: "copilot", enabled: true } })).status).toBe(400);
    expect((await request(app, "/api/accounts/login", { method: "POST", body: { kind: "gitlab" } })).status).toBe(400);
  });
});

describe("provider catalog", () => {
  const MODELS_DEV = {
    deepseek: {
      id: "deepseek",
      name: "DeepSeek",
      npm: "@ai-sdk/openai-compatible",
      api: "https://api.deepseek.com",
      models: { "deepseek-v4-pro": { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", tool_call: true, limit: { context: 128000 } } },
    },
    venice: { id: "venice", name: "Venice", npm: "venice-ai-sdk-provider", models: {} },
  };

  function catalogApp(dataDir: string, catalogFetch: typeof globalThis.fetch): VgentApp {
    const instance = createApp({ dataDir, token: TOKEN, catalogFetch });
    apps.push(instance);
    return instance;
  }

  it("serves models.dev without the models, the popular ids that exist, and one provider's models on request", async () => {
    let downloads = 0;
    const dir = await tempDir();
    const app = catalogApp(dir, async () => {
      downloads += 1;
      return new Response(JSON.stringify(MODELS_DEV), { status: 200 });
    });

    const listing = (await (await request(app, "/api/providers/catalog")).json()) as {
      source: string;
      popular: string[];
      providers: { id: string; modelCount: number; models?: unknown; unsupported?: string }[];
    };
    expect(listing.source).toBe("live");
    expect(listing.popular).toEqual(["deepseek"]);
    expect(listing.providers.find((entry) => entry.id === "deepseek")).toMatchObject({ modelCount: 1 });
    expect(listing.providers.every((entry) => entry.models === undefined)).toBe(true);
    expect(listing.providers.find((entry) => entry.id === "venice")?.unsupported).toBeDefined();

    const one = await request(app, "/api/providers/catalog/deepseek");
    expect(await one.json()).toMatchObject({
      agents: { vgent: { protocol: "openai-compatible", baseURL: "https://api.deepseek.com" }, "claude-code": { baseURL: "https://api.deepseek.com/anthropic" } },
      models: [{ id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", contextWindow: 128000 }],
    });
    expect((await request(app, "/api/providers/catalog/nope")).status).toBe(404);

    // Asked three times, downloaded once; and a second process starts from the file on disk.
    expect(downloads).toBe(1);
    const restarted = catalogApp(dir, async () => {
      throw new Error("offline");
    });
    expect(await (await request(restarted, "/api/providers/catalog")).json()).toMatchObject({ source: "cache" });
  });

  it("falls back to the providers built into the app when models.dev has never been reachable", async () => {
    const app = catalogApp(await tempDir(), async () => {
      throw new Error("offline");
    });
    const listing = (await (await request(app, "/api/providers/catalog")).json()) as { source: string; providers: { id: string }[] };
    expect(listing.source).toBe("builtin");
    expect(listing.providers.map((entry) => entry.id)).toContain("openrouter");
  });

  it("downloads again when asked to", async () => {
    let downloads = 0;
    const app = catalogApp(await tempDir(), async () => {
      downloads += 1;
      return new Response(JSON.stringify(MODELS_DEV), { status: 200 });
    });
    await request(app, "/api/providers/catalog");
    await request(app, "/api/providers/catalog?refresh=1");
    expect(downloads).toBe(2);
  });
});

describe("providerRoute (Claude Code)", () => {
  const providers = [
    {
      id: "deepseek",
      name: "DeepSeek",
      apiKey: SECRET,
      agents: { "claude-code": { baseURL: "https://api.deepseek.com/anthropic", protocol: "anthropic" as const, models: [{ id: "deepseek-v4-pro" }] } },
    },
    { id: "vgent-only", name: "只给自研", agents: { vgent: { baseURL: "https://x.test", protocol: "openai-compatible" as const, models: [] } } },
  ];

  it("leaves the runtime's own model names alone", () => {
    expect(providerRoute(undefined, providers)).toBeUndefined();
    expect(providerRoute("sonnet", providers)).toBeUndefined();
    expect(providerRoute("claude-opus-5-20260101", providers)).toBeUndefined();
  });

  it("points the runtime at the provider and pins every model alias to the chosen one", () => {
    expect(providerRoute("deepseek:deepseek-v4-pro", providers)).toEqual({
      model: "deepseek-v4-pro",
      auth: { ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic", ANTHROPIC_AUTH_TOKEN: SECRET },
      env: {
        ANTHROPIC_MODEL: "deepseek-v4-pro",
        ANTHROPIC_SMALL_FAST_MODEL: "deepseek-v4-pro",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-v4-pro",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "deepseek-v4-pro",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-v4-pro",
        CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-v4-pro",
      },
    });
  });

  it("hands Anthropic's own API the key the way it takes it, and leaves its model aliases alone", () => {
    const anthropic = [
      { id: "anthropic", name: "Anthropic", apiKey: SECRET, agents: { "claude-code": { baseURL: "https://api.anthropic.com", protocol: "anthropic" as const, models: [{ id: "claude-sonnet-5" }] } } },
    ];
    expect(providerRoute("anthropic:claude-sonnet-5", anthropic)).toEqual({ model: "claude-sonnet-5", auth: { ANTHROPIC_API_KEY: SECRET }, env: {} });
  });

  it("refuses a provider that is gone or has no Claude Code endpoint", () => {
    expect(() => providerRoute("gone:model", providers)).toThrow(/可能已被删除/);
    expect(() => providerRoute("vgent-only:model", providers)).toThrow(/没有给 Claude Code/);
  });
});

describe("subscription routes", () => {
  // No Codex login and no keys in the environment, so every list is the builtin
  // one and nothing reaches the network; the Claude login is answered for.
  const quietEnv = async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CODEX_HOME", await tempDir());
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
  };
  const makeSubscribedApp = (dataDir: string, catalogFetch: typeof globalThis.fetch = offlineCatalog): VgentApp => {
    const instance = createApp({ dataDir, token: TOKEN, catalogFetch, probeClaudeLogin: async () => ({ loggedIn: true, email: "dev@example.com", plan: "max" }) });
    apps.push(instance);
    return instance;
  };
  type Listed = { subscriptions: { id: string; loggedIn?: boolean; email?: string; agents: string[]; models: { id: string; agents: Record<string, { spec: string; enabled: boolean }> }[] }[] };

  it("lists the signed-in accounts that bring models, every model on to begin with", async () => {
    await quietEnv();
    const app = makeSubscribedApp(await tempDir());
    const body = (await (await request(app, "/api/subscriptions")).json()) as Listed;
    expect(body.subscriptions.map((entry) => [entry.id, entry.agents])).toEqual([["claude-subscription", ["claude-code"]]]);
    expect(body.subscriptions[0]).toMatchObject({ email: "dev@example.com", name: "Claude · dev@example.com" });
    expect(body.subscriptions[0]?.models[0]).toEqual({ id: "sonnet", label: "sonnet", description: "别名：当前默认的 Sonnet 版本", agents: { "claude-code": { spec: "sonnet", enabled: true } } });
  });

  it("shares Copilot model switches between settings and the Engine picker without another login", async () => {
    await quietEnv();
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/token")) return Response.json({ token: "derived", expires_at: Date.now() / 1000 + 600 });
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "copilot-model", name: "Copilot Model", capabilities: { type: "chat", supports: { tool_calls: true } }, supported_endpoints: ["/responses"] }] });
      throw Error("unexpected network call");
    });
    const dataDir = await tempDir();
    const accountRegistry = createAccountRegistry(dataDir);
    await accountRegistry.add({ id: "github", kind: "github" });
    const stored = Buffer.from(JSON.stringify({ accessToken: "same-github-login" })).toString("base64");
    const github = createGitHubAccounts({
      dataDir, registry: accountRegistry, platform: "darwin",
      command: async (args) => (args[0] === "find-generic-password" ? stored : ""),
      client: { getGitHubAccount: async () => ({ id: 1, name: "Shared", username: "shared-user" }) } as unknown as Parameters<typeof createGitHubAccounts>[0]["client"],
    });
    const app = createApp({ dataDir, token: TOKEN, accountRegistry, github, catalogFetch: offlineCatalog, probeClaudeLogin: async () => ({ loggedIn: false }) });
    apps.push(app);
    const read = async () => ((await (await request(app, "/api/subscriptions")).json()) as Listed).subscriptions.find(a => a.id === "github-copilot");
    expect(await read()).toMatchObject({ username: "shared-user", name: "GitHub Copilot · @shared-user", models: [{ id: "copilot-model", agents: { vgent: { enabled: true } } }] });
    const toggle = (enabled: boolean) => request(app, "/api/subscriptions/github-copilot/models", { method: "PUT", body: { agent: "vgent", models: ["copilot-model"], enabled } });
    expect((await toggle(false)).status).toBe(200);
    expect(await read()).toMatchObject({ models: [{ agents: { vgent: { enabled: false } } }] });
    const listed = await (await request(app, "/api/engines/vgent/models")).json() as { models: { id: string; hidden?: boolean }[] };
    expect(listed.models.find(m => m.id === "github-copilot:copilot-model")?.hidden).toBe(true);
    expect((await toggle(true)).status).toBe(200);
    expect(await read()).toMatchObject({ models: [{ agents: { vgent: { enabled: true } } }] });
  });

  it("gives Claude Code every Anthropic model the provider catalog knows, by full id, after the aliases", async () => {
    await quietEnv();
    const model = (id: string, name: string) => ({ id, name, tool_call: true, modalities: { input: ["text"], output: ["text"] } });
    const modelsDev = {
      anthropic: { id: "anthropic", name: "Anthropic", npm: "@ai-sdk/anthropic", models: { "claude-opus-5": model("claude-opus-5", "Claude Opus 5"), "claude-haiku-4-5": model("claude-haiku-4-5", "Claude Haiku 4.5") } },
    };
    const app = makeSubscribedApp(await tempDir(), async () => new Response(JSON.stringify(modelsDev), { status: 200 }));
    const body = (await (await request(app, "/api/subscriptions")).json()) as Listed;
    const ids = body.subscriptions[0]?.models.map((entry) => entry.id) ?? [];
    expect(ids.slice(0, 3)).toEqual(["sonnet", "opus", "haiku"]);
    expect([...ids.slice(3)].sort()).toEqual(["claude-haiku-4-5", "claude-opus-5"]);
  });

  it("a switch hides the model from the picker, survives a restart, and comes back on", async () => {
    await quietEnv();
    const dataDir = await tempDir();
    const app = makeSubscribedApp(dataDir);

    const off = await request(app, "/api/subscriptions/claude-subscription/models", { method: "PUT", body: { agent: "claude-code", models: ["opus"], enabled: false } });
    expect(off.status).toBe(200);
    expect(((await off.json()) as { models: Listed["subscriptions"][number]["models"] }).models[1]?.agents).toEqual({ "claude-code": { spec: "opus", enabled: false } });

    // Still listed, so「默认」keeps its label and window — but marked, and the picker leaves it out.
    const claude = (await (await request(app, "/api/engines/claude-code/models")).json()) as { models: { id: string; hidden?: boolean }[] };
    expect(claude.models).toContainEqual(expect.objectContaining({ id: "opus", hidden: true }));
    expect(claude.models.filter((model) => model.hidden === true)).toHaveLength(1);

    const settingsFile = JSON.parse(await readFile(join(dataDir, "settings.json"), "utf8")) as { hiddenModels?: unknown };
    expect(settingsFile.hiddenModels).toEqual({ "claude-code": ["opus"] });

    const on = await request(app, "/api/subscriptions/claude-subscription/models", { method: "PUT", body: { agent: "claude-code", models: ["opus"], enabled: true } });
    expect(((await on.json()) as { models: Listed["subscriptions"][number]["models"] }).models[1]?.agents["claude-code"]?.enabled).toBe(true);
    expect("hiddenModels" in (JSON.parse(await readFile(join(dataDir, "settings.json"), "utf8")) as object)).toBe(false);
  });

  it("two switches clicked together both land", async () => {
    await quietEnv();
    const app = makeSubscribedApp(await tempDir());
    await Promise.all(
      ["sonnet", "opus"].map((model) => request(app, "/api/subscriptions/claude-subscription/models", { method: "PUT", body: { agent: "claude-code", models: [model], enabled: false } })),
    );
    const settings = (await (await request(app, "/api/settings")).json()) as { hiddenModels?: Record<string, string[]> };
    expect([...(settings.hiddenModels?.["claude-code"] ?? [])].sort()).toEqual(["opus", "sonnet"]);
  });

  it("ignores an agent the login does not serve, and refuses what it cannot read", async () => {
    await quietEnv();
    const app = makeSubscribedApp(await tempDir());
    await request(app, "/api/subscriptions/claude-subscription/models", { method: "PUT", body: { agent: "vgent", models: ["sonnet"], enabled: false } });
    expect(((await (await request(app, "/api/settings")).json()) as { hiddenModels?: unknown }).hiddenModels).toBeUndefined();

    expect((await request(app, "/api/subscriptions/nope/models", { method: "PUT", body: { agent: "vgent", models: [], enabled: true } })).status).toBe(404);
    expect((await request(app, "/api/subscriptions/codex-subscription/models", { method: "PUT", body: { agent: "vgent", models: ["gpt-5.5"] } })).status).toBe(400);
  });

  it("keeps a provider from taking a subscription's id", async () => {
    const app = makeSubscribedApp(await tempDir());
    const response = await request(app, "/api/providers", { method: "POST", body: { name: "claude-subscription", agents: { vgent: { baseURL: "https://gw.test/v1", models: [] } } } });
    expect(response.status).toBe(201);
    expect(((await response.json()) as { id: string }).id).toBe("claude-subscription-2");
  });
});

describe("codexProviderRoute", () => {
  const providers = [
    { id: "openai", name: "OpenAI", apiKey: SECRET, agents: { codex: { baseURL: "https://api.openai.com/v1/", protocol: "openai" as const, models: [{ id: "gpt-5.4" }] } } },
    { id: "local", name: "本机", agents: { codex: { baseURL: "http://127.0.0.1:8000/v1", protocol: "openai" as const, models: [] } } },
    { id: "vgent-only", name: "只给自研", agents: { vgent: { baseURL: "https://x.test", protocol: "openai-compatible" as const, models: [] } } },
  ];

  it("leaves the login's own models alone", () => {
    expect(codexProviderRoute(undefined, providers)).toBeUndefined();
    expect(codexProviderRoute("gpt-5.5", providers)).toBeUndefined();
  });

  it("hands Codex the provider's endpoint and key, and the bare model id", () => {
    expect(codexProviderRoute("openai:gpt-5.4", providers)).toEqual({ model: "gpt-5.4", auth: { OPENAI_BASE_URL: "https://api.openai.com/v1", OPENAI_API_KEY: SECRET } });
  });

  it("tells Codex the model's context window when the provider's list knows it", () => {
    const sized = [{ id: "gw", name: "网关", apiKey: SECRET, agents: { codex: { baseURL: "https://gw.test/v1", protocol: "openai" as const, models: [{ id: "big", contextWindow: 400_000 }] } } }];
    expect(codexProviderRoute("gw:big", sized)?.codexConfig).toEqual({ model_context_window: 400_000 });
    expect(codexProviderRoute("gw:other", sized)?.codexConfig).toBeUndefined();
  });

  it("still names a key for a keyless endpoint, because the bridge only builds the provider entry when there is one", () => {
    expect(codexProviderRoute("local:qwen", providers)?.auth).toEqual({ OPENAI_BASE_URL: "http://127.0.0.1:8000/v1", OPENAI_API_KEY: "unused" });
  });

  it("refuses a provider that is gone or has no Codex endpoint", () => {
    expect(() => codexProviderRoute("gone:model", providers)).toThrow(/可能已被删除/);
    expect(() => codexProviderRoute("vgent-only:model", providers)).toThrow(/没有给 Codex/);
  });
});
