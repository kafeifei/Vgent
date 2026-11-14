import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createModelRegistry, type ProviderConfig } from "@vgent/providers";
import { createVgentEngine } from "./engine.js";
import { ANTHROPIC_CACHE_BREAKPOINTS, markCacheBreakpoints, withCacheBreakpoints } from "./prompt-caching.js";

/**
 * Cache breakpoints on the Anthropic Messages protocol, read off the request
 * body `@ai-sdk/anthropic` actually posts. The endpoint is a fake: what is
 * checked is where `cache_control` sits and that everything else in a request
 * still only extends the one before it — not that a real server hits its cache.
 */
const dirs: string[] = [];
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "vgent-anthropic-cache-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type Block = { type: string; cache_control?: unknown; [key: string]: unknown };
type Body = {
  model: string;
  stream?: boolean;
  system?: Block[];
  tools?: Array<{ name: string; cache_control?: unknown }>;
  messages: Array<{ role: string; content: Block[] }>;
};
type Reply = { text: string } | { tool: string; input: object };

const EPHEMERAL = { type: "ephemeral" };
const usage = { input_tokens: 20, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

/** A compatible endpoint from the settings page, answering from a script and keeping every body it was sent. */
function endpoint(replies: Reply[], baseURL = "https://claude-proxy.example/anthropic") {
  const bodies: Body[] = [];
  const fetch = (async (_input: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as Body;
    bodies.push(body);
    const reply = replies.shift() ?? { text: "done" };
    const block = "text" in reply ? { type: "text", text: reply.text } : { type: "tool_use", id: `toolu_${bodies.length}`, name: reply.tool, input: reply.input };
    const stop_reason = "text" in reply ? "end_turn" : "tool_use";
    const message = { id: `msg_${bodies.length}`, type: "message", role: "assistant", model: body.model, stop_sequence: null, usage };
    if (body.stream !== true) return Response.json({ ...message, content: [block], stop_reason });
    const events = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null } },
      { type: "content_block_start", index: 0, content_block: "text" in reply ? { type: "text", text: "" } : { ...block, input: {} } },
      {
        type: "content_block_delta",
        index: 0,
        delta: "text" in reply ? { type: "text_delta", text: reply.text } : { type: "input_json_delta", partial_json: JSON.stringify(reply.input) },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof globalThis.fetch;
  const providers: ProviderConfig[] = [
    { id: "claude-proxy", name: "Claude proxy", apiKey: "test-key", agents: { vgent: { protocol: "anthropic", baseURL, models: [] } } },
  ];
  return { bodies, providers, model: createModelRegistry({ providers, fetch }).languageModel("claude-proxy:claude-test") };
}

/** Where a body carries `cache_control`, as addresses into it. */
function breakpoints(body: Body): string[] {
  const at: string[] = [];
  body.tools?.forEach((tool, i) => tool.cache_control != null && at.push(`tools[${i}]`));
  body.system?.forEach((block, i) => block.cache_control != null && at.push(`system[${i}]`));
  body.messages.forEach((message, i) => message.content.forEach((block, j) => block.cache_control != null && at.push(`messages[${i}][${j}]`)));
  return at;
}

/** What the cache keys on: the body without its markers. */
const content = (body: Body): Body => JSON.parse(JSON.stringify(body, (key, value) => (key === "cache_control" ? undefined : value)));

/** The address of the last block of message `index`. */
const lastBlock = (body: Body, index: number) => `messages[${index}][${body.messages[index]!.content.length - 1}]`;

function expectMarked(body: Body, previousTail: string | undefined) {
  const tail = lastBlock(body, body.messages.length - 1);
  expect(breakpoints(body)).toEqual(
    [`tools[${body.tools!.length - 1}]`, `system[${body.system!.length - 1}]`, ...(previousTail == null ? [] : [previousTail]), tail],
  );
  for (const tool of body.tools!) if (tool.cache_control != null) expect(tool.cache_control).toEqual(EPHEMERAL);
  expect(body.system!.at(-1)!.cache_control).toEqual(EPHEMERAL);
  expect(body.messages.at(-1)!.content.at(-1)!.cache_control).toEqual(EPHEMERAL);
  expect(breakpoints(body).length).toBeLessThanOrEqual(ANTHROPIC_CACHE_BREAKPOINTS);
  return tail;
}

function expectExtends(previous: Body, next: Body) {
  const [before, after] = [content(previous), content(next)];
  expect(after.tools).toEqual(before.tools);
  expect(after.system).toEqual(before.system);
  expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
  expect(after.messages.length).toBeGreaterThan(before.messages.length);
}

const initial: ModelMessage[] = [{ role: "user", content: "Work carefully" }];

it("marks tools, system and the moving end of the conversation on every Anthropic-protocol request, across steps and turns", async () => {
  const repoPath = await temp();
  await writeFile(join(repoPath, "a.txt"), "alpha\n");
  const { bodies, providers, model } = endpoint([
    { tool: "glob", input: { pattern: "*" } },
    { tool: "read", input: { file_path: "a.txt" } },
    { text: "Read a.txt." },
    { tool: "glob", input: { pattern: "*.txt" } },
    { text: "Nothing else." },
  ]);
  const options = { model, providers, repoPath, sessionId: "anthropic-task", subagents: false };

  const first = await createVgentEngine(options).agent.generate({ messages: initial });
  expect(first.text).toBe("Read a.txt.");
  expect(bodies).toHaveLength(3);
  // A new engine, as the server builds one per turn.
  const second = await createVgentEngine(options).agent.generate({
    messages: [...initial, ...first.responseMessages, { role: "user", content: "Continue" }],
  });
  expect(second.text).toBe("Nothing else.");
  expect(bodies).toHaveLength(5);

  expect(bodies.map((body) => body.messages.length)).toEqual([1, 3, 5, 7, 9]);
  let tail: string | undefined;
  for (const [i, body] of bodies.entries()) {
    // The block the previous request ended on is still a breakpoint, so that entry is read by an exact match.
    tail = expectMarked(body, tail);
    if (i > 0) expectExtends(bodies[i - 1]!, body);
  }
  expect(breakpoints(bodies[0]!)).toHaveLength(3);
  for (const body of bodies.slice(1)) expect(breakpoints(body)).toHaveLength(ANTHROPIC_CACHE_BREAKPOINTS);
  // The tool results are what the moving breakpoints sit on inside a turn.
  expect(bodies[2]!.messages[4]!.content.at(-1)).toMatchObject({ type: "tool_result", cache_control: EPHEMERAL });
  expect(bodies[2]!.messages[2]!.content.at(-1)).toMatchObject({ type: "tool_result", cache_control: EPHEMERAL });
  expect(bodies[3]!.messages[6]!.content.at(-1)).toMatchObject({ type: "text", text: "Continue", cache_control: EPHEMERAL });
});

it("gives a subagent's requests the same breakpoints, and leaves the one-off report summary unmarked", async () => {
  const repoPath = await temp();
  await writeFile(join(repoPath, "a.txt"), "alpha\n");
  const report = `${"a.txt is at the root. ".repeat(800)}END OF REPORT`;
  expect(report.length).toBeGreaterThan(16_000);
  const { bodies, providers, model } = endpoint([
    { tool: "explore", input: { prompt: "Where is a.txt?" } },
    { tool: "glob", input: { pattern: "*" } },
    { text: report },
    { text: "a.txt is at the root." },
    { text: "Found it." },
  ]);
  const result = await createVgentEngine({ model, providers, repoPath, sessionId: "anthropic-parent", outputDir: join(repoPath, "out") }).agent.generate({
    messages: initial,
  });
  expect(result.text).toBe("Found it.");
  expect(bodies).toHaveLength(5);

  const system = (body: Body) => body.system!.map((block) => block.text).join("\n");
  const [parentCall, childFirst, childSecond, summary, parentAnswer] = bodies as [Body, Body, Body, Body, Body];
  expect(system(childFirst)).toContain("You are Vgent's exploration subagent");
  expect(system(parentCall)).not.toContain("You are Vgent's exploration subagent");

  expectExtends(parentCall, parentAnswer);
  expectMarked(parentAnswer, expectMarked(parentCall, undefined));
  expect([childFirst.stream, childSecond.stream]).toEqual([true, true]);
  expectExtends(childFirst, childSecond);
  expectMarked(childSecond, expectMarked(childFirst, undefined));
  expect(childFirst.tools!.map((tool) => tool.name)).toEqual(["read", "grep", "glob"]);

  // Condensing the over-long report is a request nothing will ever read back from the cache.
  expect(JSON.stringify(summary.messages)).toContain("END OF REPORT");
  expect(breakpoints(summary)).toEqual([]);
  // The parent reads the condensed report, not the 16000+ characters.
  expect(JSON.stringify(parentAnswer.messages)).toContain("a.txt is at the root.");
  expect(JSON.stringify(parentAnswer.messages)).not.toContain("END OF REPORT");
});

it("recognises the Anthropic protocol only through a configured provider and returns every other model untouched", async () => {
  const anthropic = endpoint([]);
  expect(withCacheBreakpoints(anthropic.model, anthropic.providers)).not.toBe(anthropic.model);
  const firstParty = endpoint([], "https://api.anthropic.com");
  expect(withCacheBreakpoints(firstParty.model, firstParty.providers)).not.toBe(firstParty.model);
  // Without the provider list there is nothing that says which protocol the model speaks.
  expect(withCacheBreakpoints(anthropic.model)).toBe(anthropic.model);

  const others: ProviderConfig[] = [
    { id: "local", name: "Local", apiKey: "k", agents: { vgent: { protocol: "openai", baseURL: "https://example.test/v1", models: [] } } },
    { id: "compat", name: "Compatible", apiKey: "k", agents: { vgent: { protocol: "openai-compatible", baseURL: "https://example.test/v1", models: [] } } },
    { id: "gemini", name: "Gemini", apiKey: "k", agents: { vgent: { protocol: "google", baseURL: "https://example.test/v1beta", models: [] } } },
  ];
  const registry = createModelRegistry({ providers: others });
  const providers = [...anthropic.providers, ...others];
  for (const model of [
    registry.languageModel("local:gpt-test"),
    registry.languageModel("compat:some-model"),
    registry.languageModel("gemini:gemini-test"),
    new MockLanguageModelV3({ provider: "codex-subscription.responses" }),
    new MockLanguageModelV3({ provider: "openai.responses" }),
    new MockLanguageModelV3({ provider: "anthropic.messages" }),
    new MockLanguageModelV3({ provider: "amazon-bedrock", modelId: "anthropic.claude-test" }),
    new MockLanguageModelV3({ provider: "gateway", modelId: "anthropic/claude-test" }),
  ]) {
    expect(withCacheBreakpoints(model, providers)).toBe(model);
  }
  expect(withCacheBreakpoints("claude-proxy:claude-test", providers)).toBe("claude-proxy:claude-test");

  // And through the engine: a request to any other model carries no Anthropic option anywhere.
  const repoPath = await temp();
  const reply = { finishReason: { unified: "stop" as const }, usage: { inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 }, totalTokens: 25 }, warnings: [] };
  for (const provider of ["local.responses", "compat.chat", "anthropic.messages", "google.generative-ai"]) {
    const model = new MockLanguageModelV3({
      provider,
      doGenerate: [
        { ...reply, content: [{ type: "tool-call" as const, toolCallId: "t1", toolName: "glob", input: JSON.stringify({ pattern: "*" }) }], finishReason: { unified: "tool-calls" as const } },
        { ...reply, content: [{ type: "text" as const, text: "done" }] },
      ],
    });
    await createVgentEngine({ model, providers, repoPath, subagents: false }).agent.generate({ messages: initial });
    expect(model.doGenerateCalls).toHaveLength(2);
    for (const call of model.doGenerateCalls) {
      expect(JSON.stringify([call.prompt, call.tools, call.providerOptions])).not.toMatch(/cacheControl|cache_control|"anthropic"/);
    }
  }
});

it("places at most four breakpoints and never rewrites what it is given", () => {
  const text = (value: string) => [{ type: "text" as const, text: value }];
  const params = {
    prompt: [
      { role: "system" as const, content: "rules" },
      { role: "user" as const, content: text("one") },
      { role: "assistant" as const, content: text("two") },
      { role: "user" as const, content: text("three") },
      { role: "assistant" as const, content: text("four") },
      { role: "user" as const, content: text("five") },
    ],
    tools: [
      { type: "function" as const, name: "a", inputSchema: {} },
      { type: "function" as const, name: "b", inputSchema: {} },
    ],
  };
  const before = JSON.stringify(params);
  const result = markCacheBreakpoints(params);
  expect(JSON.stringify(params)).toBe(before);
  const option = { anthropic: { cacheControl: EPHEMERAL } };
  expect(result.prompt.map((message) => message.providerOptions)).toEqual([option, undefined, undefined, option, undefined, option]);
  expect(result.tools!.map((tool) => ("providerOptions" in tool ? tool.providerOptions : undefined))).toEqual([undefined, option]);

  // Nothing to mark but the message itself; no tools and no system is not an error.
  const bare = markCacheBreakpoints({ prompt: [{ role: "user", content: text("only") }] });
  expect(bare.prompt[0]!.providerOptions).toEqual(option);
  expect(bare.tools).toBeUndefined();
  expect(markCacheBreakpoints({ prompt: [] }).prompt).toEqual([]);
});
