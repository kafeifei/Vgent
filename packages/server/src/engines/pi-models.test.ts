import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ProviderConfig, ProviderModel, ProviderProtocol } from "@vgent/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPiModelRoute, piThinkingLevel, planPiModel } from "./pi-models.js";

const codexToken = vi.hoisted(() => ({ value: "", homes: [] as (string | undefined)[] }));
vi.mock("@vgent/providers", async (original) => ({
  ...(await original<typeof import("@vgent/providers")>()),
  getCodexTokenProvider: (options: { env?: Record<string, string | undefined> } = {}) => {
    codexToken.homes.push(options.env?.CODEX_HOME);
    return { getAccessToken: async () => ({ accessToken: codexToken.value }) };
  },
}));

const provider = (protocol: ProviderProtocol, baseURL: string, extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: "acme",
  name: "Acme",
  apiKey: "sk-acme",
  agents: { vgent: { protocol, baseURL, models: [{ id: "big-1", contextWindow: 64_000 }] } },
  ...extra,
});

/** A local endpoint that records what it was sent and answers with `reply`. */
async function endpoint(reply: (path: string) => { status: number; type: string; body: string }) {
  const requests: { path: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }[] = [];
  const server: Server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      requests.push({ path: request.url ?? "", headers: request.headers, body: JSON.parse(raw || "{}") as Record<string, unknown> });
      const { status, type, body } = reply(request.url ?? "");
      response.writeHead(status, { "content-type": type });
      response.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const ask = (route: ReturnType<typeof buildPiModelRoute>) =>
  route.models.completeSimple(
    route.models.getModel(route.ref.provider, route.ref.modelId)!,
    { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
    { ...route.stream, maxRetries: 0, ...(route.thinkingLevel === "off" ? {} : { reasoning: route.thinkingLevel }) },
  );

describe("Pi Durable 的模型", () => {
  it("routes the in-house engine's specs, and says why the rest cannot run here", () => {
    const providers = [provider("openai-compatible", "https://acme.test/v1"), provider("google", "https://g.test", { id: "gem", name: "Gem" })];

    expect(planPiModel("codex-subscription:gpt-6-astra", providers)).toEqual({ kind: "codex", slug: "gpt-6-astra" });
    expect(planPiModel("@codex-0a1b2c3d:codex-subscription:gpt-6-astra", providers)).toEqual({ kind: "codex", slug: "gpt-6-astra", accountId: "codex-0a1b2c3d" });
    expect(planPiModel("acme:big-1", providers)).toMatchObject({ kind: "provider", api: "openai-completions", modelId: "big-1" });

    expect(() => planPiModel(undefined, providers)).toThrow("没有可用的模型");
    expect(() => planPiModel("github-copilot:gpt-4.1", providers)).toThrow("Pi Durable 跑不了 GitHub Copilot 的模型");
    expect(() => planPiModel("anthropic/claude-sonnet-5", providers)).toThrow("Pi Durable 不走 AI Gateway");
    expect(() => planPiModel("gem:gemini-3", providers)).toThrow("Pi Durable 接不了提供商「Gem」的 Google Gemini 协议");
    expect(() => planPiModel("gone:model", providers)).toThrow("没有叫 \"gone\" 的提供商");
  });

  it("maps 推理强度 onto Pi's thinking levels", () => {
    expect(piThinkingLevel(undefined, undefined)).toEqual({ level: "high", reasons: true });
    expect(piThinkingLevel("none", undefined)).toEqual({ level: "off", reasons: true });
    expect(piThinkingLevel("xhigh", { reasoningLevels: ["high", "xhigh"] })).toEqual({ level: "xhigh", reasons: true });
    expect(piThinkingLevel("max", { reasoningLevels: ["provider-default", "low", "medium", "high"] })).toEqual({ level: "high", reasons: true });
    expect(piThinkingLevel("max", { reasoningLevels: ["low"] })).toEqual({ level: "low", reasons: true });
    expect(piThinkingLevel("max", undefined)).toEqual({ level: "high", reasons: true });
    // 「不指定」, and a model with no effort to set: nothing is sent.
    expect(piThinkingLevel("provider-default", undefined)).toEqual({ level: "off", reasons: false });
    expect(piThinkingLevel("high", { reasoningLevels: [] })).toEqual({ level: "off", reasons: false });
  });

  it.each(["low", "medium", "high", "max"])("sends declared %s effort to an OpenAI-compatible provider without remapping it", async (effort) => {
    const chunk = (delta: object, finish: string | null, usage?: object) =>
      `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "big-1", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage != null ? { usage } : {}) })}\n\n`;
    const server = await endpoint(() => ({
      status: 200,
      type: "text/event-stream",
      body: `${chunk({ role: "assistant", content: "hello" }, null)}${chunk({}, "stop", { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 })}data: [DONE]\n\n`,
    }));
    servers.push(server);
    const plan = planPiModel("acme:big-1", [provider("openai-compatible", `${server.url}/v1/`)]);

    const route = buildPiModelRoute(plan, { reasoningEffort: effort, contextWindow: undefined, facts: { reasoningLevels: ["low", "medium", "high", "max"] } });
    const answer = await ask(route);

    expect(answer.content).toEqual([expect.objectContaining({ type: "text", text: "hello" })]);
    expect(answer.usage).toMatchObject({ input: 3, output: 1 });
    const [request] = server.requests;
    expect(request?.path).toBe("/v1/chat/completions");
    expect(request?.headers.authorization).toBe("Bearer sk-acme");
    expect(request?.body).toMatchObject({ model: "big-1", reasoning_effort: effort });
    // The cap is the endpoint's own, as with the in-house engine; `store` is OpenAI's.
    expect(request?.body).not.toHaveProperty("max_completion_tokens");
    expect(request?.body).not.toHaveProperty("max_tokens");
    expect(request?.body).not.toHaveProperty("store");
    // The window the provider's row states is what Pi compacts against.
    expect(route.models.getModel("acme", "big-1")?.contextWindow).toBe(64_000);
  });

  it("gives pictures to a provider model only when its entry says it takes them", () => {
    const inputOf = (models: ProviderModel[]) => {
      const route = buildPiModelRoute(
        planPiModel("acme:big-1", [provider("openai-compatible", "http://studio.test/v1", { agents: { vgent: { protocol: "openai-compatible", baseURL: "http://studio.test/v1", models } } })]),
        { reasoningEffort: undefined, contextWindow: undefined, facts: undefined },
      );
      return route.models.getModel(route.ref.provider, route.ref.modelId)!.input;
    };
    expect(inputOf([{ id: "big-1" }])).toEqual(["text"]);
    expect(inputOf([{ id: "big-1", imageInput: true }])).toEqual(["text", "image"]);
  });

  it("runs a newly selected local model when the task kept max from its previous model", async () => {
    const server = await endpoint(() => ({
      status: 200,
      type: "text/event-stream",
      body: `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "big-1", choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    }));
    servers.push(server);
    const route = buildPiModelRoute(
      planPiModel("acme:big-1", [provider("openai-compatible", `${server.url}/v1`)]),
      { reasoningEffort: "max", contextWindow: undefined, facts: { reasoningLevels: ["provider-default", "low", "medium", "high"] } },
    );

    expect(route.thinkingLevel).toBe("high");
    expect((await ask(route)).content).toEqual([expect.objectContaining({ type: "text", text: "hello" })]);
    expect(server.requests[0]?.body).toMatchObject({ model: "big-1", reasoning_effort: "high" });
  });

  it("sends no effort at all on 「不指定」, and a placeholder key to a keyless local server", async () => {
    const server = await endpoint(() => ({ status: 500, type: "application/json", body: JSON.stringify({ error: { message: "stop here" } }) }));
    servers.push(server);
    const local = { ...provider("openai-compatible", `${server.url}/v1`), apiKey: undefined } as unknown as ProviderConfig;

    const answer = await ask(buildPiModelRoute(planPiModel("acme:big-1", [local]), { reasoningEffort: "provider-default", contextWindow: undefined, facts: undefined }));

    expect(answer.stopReason).toBe("error");
    expect(server.requests[0]?.body).not.toHaveProperty("reasoning_effort");
    expect(server.requests[0]?.headers.authorization).toBe("Bearer vgent-keyless");
  });

  it("speaks Messages to an Anthropic-compatible provider with a Bearer key, a cap, and thinking that leaves room for the answer", async () => {
    const server = await endpoint(() => ({ status: 500, type: "application/json", body: JSON.stringify({ error: { message: "stop here" } }) }));
    servers.push(server);
    // Stored the way the `claude` CLI wants it, or with the `/v1` an SDK wants: both land on `/v1/messages`.
    for (const baseURL of [server.url, `${server.url}/v1`]) {
      await ask(buildPiModelRoute(planPiModel("acme:big-1", [provider("anthropic", baseURL)]), { reasoningEffort: undefined, contextWindow: 200_000, facts: undefined }));
    }

    expect(server.requests.map((request) => request.path.split("?")[0])).toEqual(["/v1/messages", "/v1/messages"]);
    const [request] = server.requests;
    expect(request?.headers.authorization).toBe("Bearer sk-acme");
    expect(request?.headers["x-api-key"]).toBeUndefined();
    expect(request?.body).toMatchObject({ model: "big-1", max_tokens: 16_000, thinking: { type: "enabled", budget_tokens: 8192 } });
  });

  it("runs a Codex model on pi-ai's Codex wire API with the access token Vgent resolves, per account", async () => {
    const jwt = (claims: object) => `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
    codexToken.value = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } });
    codexToken.homes.length = 0;

    const route = buildPiModelRoute(
      planPiModel("@codex-0a1b2c3d:codex-subscription:gpt-brand-new", []),
      { reasoningEffort: "xhigh", contextWindow: undefined, facts: { reasoningLevels: ["low", "high", "xhigh"], contextWindow: 400_000, label: "GPT Brand New" } },
      { codexHome: (account) => `/homes/${account}` },
    );

    expect(codexToken.homes).toEqual(["/homes/codex-0a1b2c3d"]);
    expect(route).toMatchObject({ ref: { provider: "openai-codex", modelId: "gpt-brand-new" }, thinkingLevel: "xhigh", stream: { transport: "sse" } });
    const model = route.models.getModel("openai-codex", "gpt-brand-new");
    // A slug pi-ai's catalog has never heard of still runs, at the window and with the levels Codex's own catalog lists.
    expect(model).toMatchObject({ api: "openai-codex-responses", name: "GPT Brand New", contextWindow: 400_000, thinkingLevelMap: { xhigh: "xhigh" } });
    // Read fresh for each request, straight from the token provider; pi-ai's credential store never holds it.
    expect((await route.models.getAuth(model!))?.auth.apiKey).toBe(codexToken.value);
    codexToken.value = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_2" } });
    expect((await route.models.getAuth(model!))?.auth.apiKey).toBe(codexToken.value);
  });
});
