import type { ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { estimateTokens, fitContext } from "./context.js";

const screenshot = "iVBORw0KGgo".padEnd(450_000, "A");

describe("estimateTokens", () => {
  it("counts an image as what a model reads, not as its base64", () => {
    const text = estimateTokens([{ role: "user", content: [{ type: "text", text: "看这张图" }] }]);
    for (const part of [
      { type: "image", image: screenshot, mediaType: "image/png" },
      { type: "file", data: { type: "data", data: screenshot }, mediaType: "image/png" },
      { type: "file", mediaType: "image/png", url: `data:image/png;base64,${screenshot}` },
    ]) {
      const withImage = estimateTokens([{ role: "user", content: [{ type: "text", text: "看这张图" }, part] }]);
      expect(withImage - text).toBeGreaterThan(1_000);
      expect(withImage - text).toBeLessThan(3_000);
    }
  });

  it("still counts other files by their size", () => {
    expect(estimateTokens({ type: "file", data: screenshot, mediaType: "application/pdf" })).toBeGreaterThan(100_000);
  });
});

const summarizer = () =>
  new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text" as const, text: "Read a.ts to d.ts; next: edit e.ts." }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      warnings: [],
    }),
  });

/** One agentic turn: a request, then `steps` reads of `size` characters each. */
const longTurn = (request: string, steps: number, size: number): ModelMessage[] => [
  { role: "user", content: request },
  ...Array.from({ length: steps }, (_, i): ModelMessage[] => [
    { role: "assistant", content: [{ type: "text", text: `step ${i}` }, { type: "tool-call", toolCallId: `c${i}`, toolName: "read", input: { path: `f${i}.ts` } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: `c${i}`, toolName: "read", output: { type: "text", value: `${i}`.repeat(size) } }] },
  ]).flat(),
];

const paired = (messages: ModelMessage[]) => {
  const calls = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-call") calls.add(part.toolCallId);
      if (part.type === "tool-result" && !calls.has(part.toolCallId)) return false;
    }
  }
  return true;
};

describe("fitContext", () => {
  it("cuts at the request just sent when the history before it was already near the budget", async () => {
    const model = summarizer();
    // One long turn that fit, by a little; then the next message arrives, and with it the history does not.
    const before = [...longTurn("Refactor the parser.", 4, 7_000), { role: "assistant" as const, content: "Done." }];
    const messages: ModelMessage[] = [...before, { role: "user", content: "Now add tests. ".repeat(120) }];
    expect(estimateTokens(before)).toBeLessThan(10_000);
    expect(estimateTokens(messages)).toBeGreaterThan(10_000);

    const { messages: result } = await fitContext({ model, messages, budget: 10_000 });
    // The new request is kept word for word, behind a summary of what came before.
    expect(result.at(-1)).toEqual(messages.at(-1));
    expect(JSON.stringify(result[0])).toContain("Continuation summary");
    expect(estimateTokens(result)).toBeLessThan(10_000);
    expect(paired(result)).toBe(true);

    // And on the turn's first step, with one call and its result behind the request.
    const stepped: ModelMessage[] = [
      ...messages,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "n1", toolName: "read", input: { path: "p.ts" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "n1", toolName: "read", output: { type: "text", value: "x".repeat(2_000) } }] },
    ];
    const { messages: again } = await fitContext({ model, messages: stepped, budget: 10_000 });
    expect(again.slice(-3)).toEqual(stepped.slice(-3));
    expect(paired(again)).toBe(true);
  });

  it("summarizes the earlier steps of a single long turn, keeping its request word for word", async () => {
    const model = summarizer();
    const messages = longTurn("改 Provider 的全选开关，别动我的改动。", 8, 16_000);
    const result = await fitContext({ model, messages, budget: 10_000 });

    expect(result.compacted).toBe(true);
    expect(result.messages[0]).toEqual(messages[0]);
    expect(result.messages[1]).toMatchObject({ role: "user", content: expect.stringContaining("Read a.ts to d.ts") });
    expect(result.messages[2]?.role).toBe("assistant");
    expect(JSON.stringify(result.messages)).toContain("7".repeat(16_000));
    expect(paired(result.messages)).toBe(true);
    expect(estimateTokens(result.messages)).toBeLessThanOrEqual(10_000);
    // The request is not summarized: it is kept above.
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).not.toContain("改 Provider 的全选开关");
  });

  it("cuts inside the latest turn when that turn alone does not fit after the last user message", async () => {
    const model = summarizer();
    const earlier: ModelMessage[] = [
      { role: "user", content: "先看看项目" },
      { role: "assistant", content: "看完了" },
    ];
    const messages = [...earlier, ...longTurn("继续", 8, 16_000)];
    const result = await fitContext({ model, messages, budget: 10_000 });

    expect(result.messages[0]).toEqual({ role: "user", content: "继续" });
    expect(result.messages[2]?.role).toBe("assistant");
    expect(paired(result.messages)).toBe(true);
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("先看看项目");
  });

  it("shortens a tool result that alone is bigger than the budget instead of failing the turn", async () => {
    const model = summarizer();
    const messages = longTurn("读大文件", 2, 60_000);
    const result = await fitContext({ model, messages, budget: 10_000 });

    expect(result.compacted).toBe(true);
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(result.messages).toHaveLength(messages.length);
    expect(result.messages[0]).toBe(messages[0]);
    expect(JSON.stringify(result.messages)).toContain("characters omitted");
    expect(paired(result.messages)).toBe(true);
    expect(estimateTokens(result.messages)).toBeLessThanOrEqual(10_000);
  });

  it("still refuses a user message that alone is bigger than the budget", async () => {
    const model = summarizer();
    await expect(fitContext({ model, messages: [{ role: "user", content: "x".repeat(60_000) }], budget: 10_000 })).rejects.toThrow(/容量/);
    expect(model.doGenerateCalls).toHaveLength(0);
  });

  it("shows the summarizer the earlier tool calls and results rather than dropping them", async () => {
    const model = summarizer();
    const messages: ModelMessage[] = [
      { role: "user", content: "修登录页的 bug" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "r1", toolName: "read", input: { file_path: "src/login.ts" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "r1", toolName: "read", output: { type: "json", value: { content: "export const LOGIN_MARKER = 1;" } } }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "b1", toolName: "bash", input: { command: "pnpm test login" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "b1", toolName: "bash", output: { type: "json", value: { exitCode: 1, stdout: "", stderr: "TEST_FAILURE_MARKER" } } }] },
      ...longTurn("继续", 8, 16_000).slice(1),
    ];
    await fitContext({ model, messages, budget: 10_000 });

    const seen = JSON.stringify(model.doGenerateCalls.map((call) => call.prompt));
    expect(seen).toContain("src/login.ts");
    expect(seen).toContain("LOGIN_MARKER");
    expect(seen).toContain("pnpm test login");
    expect(seen).toContain("TEST_FAILURE_MARKER");
    // A long result is shortened for the summarizer, not sent whole.
    expect(seen).not.toContain("0".repeat(16_000));
    expect(seen).toContain("0".repeat(1_000));
  });

  it("lists the files written so far under the summary and carries them into the next one, keeping the request", async () => {
    const model = summarizer();
    const edits = (names: string[]): ModelMessage[] =>
      names.flatMap((name, i): ModelMessage[] => [
        { role: "assistant", content: [{ type: "tool-call", toolCallId: `${name}-${i}`, toolName: name.endsWith(".md") ? "write" : "edit", input: { file_path: name } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: `${name}-${i}`, toolName: "edit", output: { type: "text", value: "ok" } }] },
      ]);
    const first = await fitContext({
      model,
      messages: [{ role: "user", content: "重构" }, ...edits(["src/a.ts", "docs/b.md", "src/a.ts"]), ...longTurn("继续", 8, 16_000).slice(1)],
      budget: 10_000,
    });
    const summary = first.messages[1]!.content as string;
    expect(summary).toContain("Files modified so far: src/a.ts, docs/b.md");

    const second = await fitContext({
      model,
      messages: [...first.messages, ...edits(["src/c.ts"]), ...longTurn("继续", 8, 16_000).slice(1)],
      budget: 10_000,
    });
    // The request stays word for word; the earlier summary is folded into the new one, not kept beside it.
    expect(second.messages[0]).toEqual({ role: "user", content: "重构" });
    const summaries = second.messages.filter((message) => typeof message.content === "string" && message.content.includes("Files modified so far"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.content).toContain("Files modified so far: src/a.ts, docs/b.md, src/c.ts");
  });
});
