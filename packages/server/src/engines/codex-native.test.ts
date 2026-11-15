import { mkdirSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexNotification, CodexRequest } from "./codex-app-server.js";
import type { EngineContext } from "./registry.js";
import { codexThreadIdOf, createNativeCodexRunner } from "./codex-native.js";
import { convertToModelMessages, readUIMessageStream, toUIMessageStream, type ModelMessage, type UIMessage } from "ai";

const protocol = vi.hoisted(() => ({
  notify: undefined as ((event: CodexNotification) => void) | undefined,
  onRequest: undefined as ((request: CodexRequest) => void) | undefined,
  respond: vi.fn(), rejectRequest: vi.fn(), close: vi.fn(),
  request: vi.fn(), start: vi.fn(), dispose: vi.fn(), failInitialize: false,
}));
beforeEach(() => { vi.clearAllMocks(); protocol.failInitialize = false; });

// Exercise the real event adapter without spawning a CLI or touching its home.
vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof import("node:fs/promises")>(), mkdir: vi.fn(async () => undefined) }));
vi.mock("@vgent/engines", async (original) => ({ ...await original<typeof import("@vgent/engines")>(), prepareCodexHome: async () => "/fixture-home" }));
vi.mock("@vgent/providers", async (original) => ({ ...await original<typeof import("@vgent/providers")>(), getCodexTokenProvider: () => ({ getAccessToken: async () => ({ accessToken: "fixture" }) }) }));
vi.mock("../codex-catalog.js", () => ({ prepareCodexSpeedCatalog: async () => ({ path: "/fixture-catalog.json", dispose: protocol.dispose }) }));
vi.mock("./codex-app-server.js", () => ({
  CodexAppServer: class {
    constructor(options: unknown) { protocol.start(options); }
    async initialize() { if (protocol.failInitialize) throw new Error("init failed"); }
    async request(method: string, params: unknown) {
      protocol.request(method, params);
      return method === "thread/start" || method === "thread/resume" ? { thread: { id: "thread" } } : { turn: { id: "turn" } };
    }
    onNotification(callback: (event: CodexNotification) => void) { protocol.notify = callback; return () => { protocol.notify = undefined; }; }
    onRequest(callback: (request: CodexRequest) => void) { protocol.onRequest = callback; return () => { protocol.onRequest = undefined; }; }
    respond = protocol.respond;
    rejectRequest = protocol.rejectRequest;
    async close() { protocol.close(); }
  },
}));

describe("the Codex thread a task continues on", () => {
  // Tasks started on the removed harness engine still carry its resume payload on disk.
  const stored = (harnessState: unknown) => ({ harnessState }) as unknown as EngineContext;
  const legacy = { version: 1, sessionId: "session", resumeFrom: { harnessId: "codex", data: { threadId: "harness-thread" } } };

  it("is read from a harness session's resume payload until the native runner has saved its own", () => {
    expect(codexThreadIdOf(stored(legacy))).toBe("harness-thread");
    expect(codexThreadIdOf(stored({ ...legacy, codexThreadId: "native-thread" }))).toBe("native-thread");
    expect(codexThreadIdOf(stored(undefined))).toBeUndefined();
  });

  it("resumes that thread instead of starting a new one", async () => {
    const context = { project: { repoPath: "/fixture" }, thread: { id: "fixture" }, saveHarnessState: vi.fn(), harnessState: legacy } as unknown as EngineContext;
    const runner = await createNativeCodexRunner(context, { model: "gpt-6-astra" });
    expect(protocol.request).toHaveBeenCalledWith("thread/resume", expect.objectContaining({ threadId: "harness-thread" }));
    expect(protocol.request).not.toHaveBeenCalledWith("thread/start", expect.anything());
    await runner.destroy();
  });
});

describe("native speed configuration", () => {
  const context = () => ({ project: { repoPath: "/fixture" }, thread: { id: "fixture" }, saveHarnessState: vi.fn() }) as unknown as EngineContext;
  it.each(["ultrafast", undefined])("forwards %s or explicitly clears a resumed tier", async (serviceTier) => {
    const runner = await createNativeCodexRunner(context(), { model: "gpt-6-astra", ...(serviceTier != null ? { serviceTier } : {}) });
    await runner.stream({ messages: [{ role: "user", content: "OK" }], abortSignal: new AbortController().signal });
    expect(protocol.request).toHaveBeenCalledWith("turn/start", expect.objectContaining({ serviceTier: serviceTier ?? null }));
    if (serviceTier != null) expect(protocol.start).toHaveBeenCalledWith(expect.objectContaining({ modelCatalogPath: "/fixture-catalog.json" }));
    else expect(protocol.start.mock.calls[0]?.[0]).not.toHaveProperty("modelCatalogPath");
    await runner.finish();
    await runner.destroy();
    expect(protocol.dispose).toHaveBeenCalledTimes(serviceTier == null ? 0 : 1);
  });
  it("disposes the catalog when startup fails", async () => {
    protocol.failInitialize = true;
    await expect(createNativeCodexRunner(context(), { model: "gpt-6-astra", serviceTier: "ultrafast" })).rejects.toThrow("init failed");
    expect(protocol.dispose).toHaveBeenCalledOnce();
  });
});

const approvalContext = (extra: Partial<EngineContext> = {}) => ({
  project: { repoPath: "/fixture" }, thread: { id: "fixture" },
  permissionMode: "allow-reads", alwaysAllow: [], saveHarnessState: vi.fn(), ...extra,
}) as unknown as EngineContext;
const prompt: ModelMessage[] = [{ role: "user", content: "inspect" }];
const signal = () => new AbortController().signal;
const commandItem = { type: "commandExecution", id: "command", command: "pnpm test", cwd: "/fixture" };
const requestApproval = (id: number | string, itemId = "command", method = "item/commandExecution/requestApproval") => {
  protocol.onRequest!({ id, method, params: { threadId: "thread", turnId: "turn", itemId, command: "pnpm test", reason: "Run tests" } });
};
const complete = (status = "completed") => {
  protocol.notify!({ method: "item/completed", params: { threadId: "thread", item: { ...commandItem, status, aggregatedOutput: "done", exitCode: 0 } } });
  protocol.notify!({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
};
async function collect(stream: Awaited<ReturnType<Awaited<ReturnType<typeof createNativeCodexRunner>>["stream"]>>["stream"]) {
  const result = [];
  for await (const part of stream) result.push(part);
  return result;
}

describe("native approvals", () => {
  it.each([
    ["allow-reads", "read-only", "untrusted"],
    ["allow-edits", "workspace-write", "untrusted"],
    ["allow-all", "danger-full-access", "never"],
  ] as const)("applies %s to new and resumed native threads", async (permissionMode, sandbox, approvalPolicy) => {
    for (const resumed of [false, true]) {
      const ctx = approvalContext({ permissionMode, ...(resumed ? { harnessState: { version: 1, sessionId: "fixture", codexThreadId: "thread", updatedAt: "now" } } : {}) });
      const runner = await createNativeCodexRunner(ctx, {});
      expect(protocol.request).toHaveBeenLastCalledWith(resumed ? "thread/resume" : "thread/start", expect.objectContaining({ sandbox, approvalPolicy }));
      await runner.destroy();
    }
  });

  it.each([true, false])("round trips approval %s through the AI SDK and resumes the same turn", async (approved) => {
    const runner = await createNativeCodexRunner(approvalContext(), {});
    try {
      const { stream } = await runner.stream({ messages: prompt, abortSignal: signal() });
      protocol.notify!({ method: "item/started", params: { threadId: "thread", item: commandItem } });
      requestApproval(7);
      let message: UIMessage | undefined;
      for await (const update of readUIMessageStream({ stream: toUIMessageStream({ stream }) })) message = update;
      expect(runner.hasUnfinishedTurn()).toBe(true);
      expect(protocol.respond).not.toHaveBeenCalled();
      expect(protocol.close).not.toHaveBeenCalled();
      const part = message!.parts.find(part => part.type === "dynamic-tool");
      expect(part).toMatchObject({ state: "approval-requested", approval: { id: "codex:number:7" } });
      if (part?.type !== "dynamic-tool" || part.state !== "approval-requested") throw new Error("missing approval");
      const answered: UIMessage = { ...message!, parts: [{ ...part, state: "approval-responded", approval: { ...part.approval, approved } }] };
      const continuation = await runner.stream({ messages: await convertToModelMessages([answered]), abortSignal: signal() });
      expect(protocol.respond).toHaveBeenCalledWith(7, { decision: approved ? "accept" : "decline" });
      complete(approved ? "completed" : "declined");
      let final: UIMessage | undefined;
      for await (const update of readUIMessageStream({ message: answered, stream: toUIMessageStream({ stream: continuation.stream, originalMessages: [answered] }) })) final = update;
      expect(final!.parts.find(part => part.type === "dynamic-tool")).toMatchObject({ state: approved ? "output-available" : "output-denied" });
      expect(protocol.request.mock.calls.filter(call => call[0] === "turn/start")).toHaveLength(1);
      expect(runner.hasUnfinishedTurn()).toBe(false);
    } finally { await runner.destroy(); }
  });

  it("buffers a concurrent approval and answers each native request once", async () => {
    const runner = await createNativeCodexRunner(approvalContext(), {});
    try {
      const first = await runner.stream({ messages: prompt, abortSignal: signal() });
      requestApproval(1);
      requestApproval("2", "second");
      expect((await collect(first.stream)).filter(part => part.type === "tool-approval-request")).toHaveLength(1);
      const answer = (approvalId: string): ModelMessage => ({ role: "tool", content: [{ type: "tool-approval-response", approvalId, approved: true }] });
      const next = await runner.stream({ messages: [answer("codex:number:1")], abortSignal: signal() });
      expect(await collect(next.stream)).toContainEqual(expect.objectContaining({ type: "tool-approval-request", approvalId: "codex:string:2" }));
      const last = await runner.stream({ messages: [answer("codex:number:1"), answer("codex:string:2")], abortSignal: signal() });
      complete();
      await collect(last.stream);
      expect(protocol.respond.mock.calls).toEqual([[1, { decision: "accept" }], ["2", { decision: "accept" }]]);
    } finally { await runner.destroy(); }
  });

  it("applies command-scoped standing approvals and still asks for other commands", async () => {
    const runner = await createNativeCodexRunner(approvalContext({ alwaysAllow: ["bash(pnpm test)"] }), {});
    try {
      const current = await runner.stream({ messages: prompt, abortSignal: signal() });
      requestApproval(1);
      expect(protocol.respond).toHaveBeenCalledWith(1, { decision: "accept" });
      protocol.onRequest!({ id: 2, method: "item/commandExecution/requestApproval", params: { threadId: "thread", itemId: "publish", command: "pnpm publish" } });
      expect(await collect(current.stream)).toContainEqual(expect.objectContaining({ type: "tool-approval-request", approvalId: "codex:number:2" }));
      expect(protocol.respond).toHaveBeenCalledTimes(1);
    } finally { await runner.destroy(); }
  });

  it("reports an exited runtime when the user answers a parked approval", async () => {
    const runner = await createNativeCodexRunner(approvalContext(), {});
    const current = await runner.stream({ messages: prompt, abortSignal: signal() });
    requestApproval(1);
    await collect(current.stream);
    protocol.notify!({ method: "process/exited", params: { message: "runtime gone" } });
    await expect(runner.stream({ messages: [{ role: "tool", content: [{ type: "tool-approval-response", approvalId: "codex:number:1", approved: true }] }], abortSignal: signal() })).rejects.toThrow("runtime gone");
    expect(protocol.respond).not.toHaveBeenCalled();
  });

  it("keeps concurrent callbacks for one command on distinct approval cards", async () => {
    const runner = await createNativeCodexRunner(approvalContext(), {});
    try {
      const first = await runner.stream({ messages: prompt, abortSignal: signal() });
      requestApproval(1);
      requestApproval(2);
      await collect(first.stream);
      const next = await runner.stream({ messages: [{ role: "tool", content: [{ type: "tool-approval-response", approvalId: "codex:number:1", approved: true }] }], abortSignal: signal() });
      const parts = await collect(next.stream);
      expect(parts.find(part => part.type === "tool-approval-request")).toMatchObject({ toolCall: { toolCallId: "command:codex:number:2" } });
      const last = await runner.stream({ messages: [{ role: "tool", content: [{ type: "tool-approval-response", approvalId: "codex:number:2", approved: false }] }], abortSignal: signal() });
      complete();
      expect(await collect(last.stream)).toContainEqual(expect.objectContaining({ type: "tool-output-denied", toolCallId: "command:codex:number:2" }));
      expect(protocol.respond.mock.calls).toEqual([[1, { decision: "accept" }], [2, { decision: "decline" }]]);
    } finally { await runner.destroy(); }
  });

  it("shows a native child's file patch before asking and cleans up a stopped approval", async () => {
    const runner = await createNativeCodexRunner(approvalContext(), {});
    const current = await runner.stream({ messages: prompt, abortSignal: signal() });
    const changes = [{ path: "/fixture/a.txt", kind: { type: "add" }, diff: "hello" }];
    protocol.notify!({ method: "item/started", params: { threadId: "child", item: { type: "fileChange", id: "patch", changes } } });
    protocol.onRequest!({ id: 1, method: "item/fileChange/requestApproval", params: { threadId: "child", itemId: "patch" } });
    expect((await collect(current.stream)).find(part => part.type === "tool-approval-request")).toMatchObject({ toolCall: { input: { changes } } });
    await runner.destroy();
    expect(protocol.close).toHaveBeenCalledOnce();
    expect(protocol.respond).not.toHaveBeenCalled();
  });

  it("lets a patch through by itself only where the mode or the list reaches: never into .git or out of the workspace, and a setup config only when edit is listed", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "vgent-codex-patch-")));
    try {
      // `mkdir` of `node:fs/promises` is mocked for this file.
      mkdirSync(join(root, ".vgent"));
      mkdirSync(join(root, ".git"));
      /** Whether a patch to `path` is accepted without a card, under this mode and list. */
      const accepted = async (path: string, extra: Partial<EngineContext>): Promise<boolean> => {
        protocol.respond.mockClear();
        const runner = await createNativeCodexRunner(approvalContext({ project: { repoPath: root } as EngineContext["project"], ...extra }), {});
        try {
          const current = await runner.stream({ messages: prompt, abortSignal: signal() });
          const changes = [{ path, kind: { type: "update" }, diff: "x" }];
          protocol.notify!({ method: "item/started", params: { threadId: "thread", item: { type: "fileChange", id: "patch", changes } } });
          protocol.onRequest!({ id: 1, method: "item/fileChange/requestApproval", params: { threadId: "thread", itemId: "patch" } });
          void current;
          // The decision reads the disk; a card would have closed the stream instead.
          await new Promise((resolve) => setTimeout(resolve, 50));
          return protocol.respond.mock.calls.some(([, result]) => (result as { decision?: string }).decision === "accept");
        } finally { await runner.destroy(); }
      };
      const edits = { permissionMode: "allow-edits" } as Partial<EngineContext>;
      const listed = { permissionMode: "allow-reads", alwaysAllow: ["edit"] } as Partial<EngineContext>;

      expect(await accepted(join(root, "a.txt"), edits)).toBe(true);
      // Its commands run unattended when the next worktree is made: the mode asks, as the in-house edit does.
      expect(await accepted(join(root, ".vgent", "worktrees.json"), edits)).toBe(false);
      expect(await accepted(join(root, ".VGENT", "worktrees.json"), edits)).toBe(false);
      expect(await accepted(join(root, ".git", "config"), edits)).toBe(false);

      expect(await accepted(join(root, "a.txt"), listed)).toBe(true);
      expect(await accepted(join(root, ".vgent", "worktrees.json"), listed)).toBe(true);
      // 「一直允许 edit」 is about the task's files, not about what git runs or the rest of the machine.
      expect(await accepted(join(root, ".git", "config"), listed)).toBe(false);
      expect(await accepted(join(tmpdir(), "elsewhere.txt"), listed)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([true, false])("grants only the requested extra permissions for the current turn (%s)", async (approved) => {
    const runner = await createNativeCodexRunner(approvalContext(), {});
    try {
      const current = await runner.stream({ messages: prompt, abortSignal: signal() });
      protocol.onRequest!({ id: "permissions", method: "item/permissions/requestApproval", params: { threadId: "thread", itemId: "permissions", permissions: { network: { enabled: true }, fileSystem: null } } });
      await collect(current.stream);
      const next = await runner.stream({ messages: [{ role: "tool", content: [{ type: "tool-approval-response", approvalId: "codex:string:permissions", approved }] }], abortSignal: signal() });
      expect(protocol.respond).toHaveBeenCalledWith("permissions", { permissions: approved ? { network: { enabled: true } } : {}, scope: "turn" });
      complete();
      await collect(next.stream);
    } finally { await runner.destroy(); }
  });
});

describe("native Codex command classification", () => {
  it.each([
    { actions: [{ type: "read", command: "cat a.ts", path: "/repo/a.ts", name: "a.ts" }, { type: "search", command: "rg x", query: "x", path: null }] },
    { actions: [{ type: "unknown", command: "node script.js" }] },
    { actions: undefined },
  ])("preserves the native actions through streaming and the completed result: $actions", async ({ actions }) => {
    const context = { project: { repoPath: "/fixture" }, thread: { id: "fixture" }, saveHarnessState: vi.fn() } as unknown as EngineContext;
    const runner = await createNativeCodexRunner(context, { auth: { OPENAI_API_KEY: "fixture" } });
    try {
      const { stream } = await runner.stream({ messages: [{ role: "user", content: "inspect" }], abortSignal: new AbortController().signal });
      const item = { type: "commandExecution", id: "command", command: "opaque-command", cwd: "/fixture", ...(actions != null ? { commandActions: actions } : {}) };
      protocol.notify!({ method: "item/started", params: { threadId: "thread", item } });
      protocol.notify!({ method: "item/completed", params: { threadId: "thread", item: { ...item, aggregatedOutput: "result", exitCode: 0 } } });
      protocol.notify!({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
      const reader = stream.getReader();
      const parts = [];
      for (;;) { const next = await reader.read(); if (next.done) break; parts.push(next.value); }
      const expected = { command: "opaque-command", cwd: "/fixture", ...(actions != null ? { commandActions: actions } : {}) };
      expect(parts.find(part => part.type === "tool-input-delta")).toMatchObject({ delta: JSON.stringify(expected) });
      expect(parts.find(part => part.type === "tool-call")).toMatchObject({ toolName: "bash", input: expected });
      expect(parts.find(part => part.type === "tool-result")).toMatchObject({ input: expected, output: { output: "result", exitCode: 0 } });
    } finally {
      await runner.finish();
    }
  });
});

it("accepts account-scoped quota notifications without a thread id and makes no quota RPC", async () => {
  const ctx = { project: { repoPath: "/fixture" }, thread: { id: "fixture" }, saveHarnessState: vi.fn() } as unknown as EngineContext;
  const reportUsage = vi.fn(async () => {});
  const runner = await createNativeCodexRunner(ctx, { reportUsage });
  try {
    const { stream } = await runner.stream({ messages: [{ role: "user", content: "hello" }], abortSignal: new AbortController().signal });
    protocol.notify!({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 }, secondary: null } } });
    expect(reportUsage).toHaveBeenCalledWith(expect.objectContaining({ windows: [{ id: "codex-primary_window", label: "5 小时", usedPercent: 25 }] }));
    expect(protocol.request.mock.calls.map(call => call[0])).toEqual(["thread/start", "turn/start"]);
    protocol.notify!({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
    const reader = stream.getReader();
    while (!(await reader.read()).done) { /* drain the ordinary conversation */ }
  } finally { await runner.finish(); }
});
