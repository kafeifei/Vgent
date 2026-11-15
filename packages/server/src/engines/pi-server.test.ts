import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxProviderHandle, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Harness } from "@earendil-works/pi-durable";
import { isToolUIPart, type UIMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type VgentApp } from "../app.js";
import { RESTART_RESUME_TEXT } from "../restart.js";
import type { Project, ThreadMessageMetadata, ThreadRecord } from "../types.js";
import { createPiEngineFactory, type PiEngineFactoryOptions } from "./pi.js";
import { createEngineRegistry } from "./registry.js";

/**
 * Pi Durable through the whole server: the run manager, the UI message stream
 * and the stored task, with pi-ai's scripted provider as the model.
 */

const TOKEN = "test-token-0123456789";
const ORIGIN = "http://127.0.0.1:7412";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const user = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
const userTexts = (messages: readonly Message[]): string[] =>
  messages.flatMap((message) => (message.role === "user" ? [typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")] : []));

describe("Pi Durable 引擎 · 经服务端", () => {
  let dir: string;
  let faux: FauxProviderHandle;
  let harnesses: Harness[];
  const apps: VgentApp[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "vgent-pi-server-"));
    faux = fauxProvider({ models: [{ id: "faux-1", reasoning: true }] });
    harnesses = [];
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.shutdown()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const factory = (extra: Partial<PiEngineFactoryOptions> = {}) => {
    const models = createModels();
    models.setProvider(faux.provider);
    return createPiEngineFactory({ models: { models, model: { provider: faux.provider.id, modelId: "faux-1" } }, onHarness: (harness) => harnesses.push(harness), ...extra });
  };

  const start = (extra: Partial<PiEngineFactoryOptions> = {}): VgentApp => {
    const app = createApp({
      dataDir: join(dir, "data"),
      token: TOKEN,
      downloadsDir: join(dir, "Downloads"),
      probeClaudeLogin: async () => ({ loggedIn: false }),
      accountOptions: { probeCodex: async () => ({ codex: { available: false, source: null } }) },
      catalogFetch: async () => {
        throw new Error("offline in tests");
      },
      registry: createEngineRegistry({ pi: factory(extra) }),
    });
    apps.push(app);
    return app;
  };

  const request = async (app: VgentApp, path: string, init?: { method?: string; body?: unknown }): Promise<Response> =>
    app.app.request(`${ORIGIN}${path}`, {
      method: init?.method ?? "GET",
      headers: { authorization: `Bearer ${TOKEN}`, ...(init?.body != null ? { "content-type": "application/json" } : {}) },
      ...(init?.body != null ? { body: JSON.stringify(init.body) } : {}),
    });

  /** A task on Pi Durable, under 运行模式 `mode` — global, so it is set before the task runs. */
  const task = async (app: VgentApp, mode: "allow-reads" | "allow-all" = "allow-all"): Promise<ThreadRecord> => {
    await request(app, "/api/settings", { method: "PUT", body: { runMode: mode } });
    const project = (await (await request(app, "/api/projects", { method: "POST", body: { repoPath: dir } })).json()) as Project;
    return (await (await request(app, "/api/threads", { method: "POST", body: { projectId: project.id, title: "Pi", engine: "pi" } })).json()) as ThreadRecord;
  };

  /** One `POST /api/chat`, read to the end of its stream. */
  const send = async (app: VgentApp, threadId: string, body: object): Promise<{ type: string; [key: string]: unknown }[]> => {
    const response = await request(app, `/api/chat/${threadId}`, { method: "POST", body });
    expect(response.status).toBe(200);
    return (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)) as { type: string });
  };
  const chat = (app: VgentApp, threadId: string, messages: UIMessage[]) => send(app, threadId, { messages });

  /** Starts a turn and reads its stream until `marker` has gone by; `rest` is the turn running to its end. */
  const chatUntil = async (app: VgentApp, threadId: string, messages: UIMessage[], marker: string): Promise<{ rest: Promise<void> }> => {
    const response = await request(app, `/api/chat/${threadId}`, { method: "POST", body: { messages } });
    expect(response.status).toBe(200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let seen = "";
    while (!seen.includes(marker)) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`流结束了，没有出现 ${marker}`);
      seen += value;
    }
    return {
      rest: (async () => {
        while (!(await reader.read()).done);
      })(),
    };
  };

  const settled = async (app: VgentApp, threadId: string, wanted: ThreadRecord["status"]): Promise<ThreadRecord> => {
    for (let attempt = 0; attempt < 250; attempt++) {
      const record = (await (await request(app, `/api/threads/${threadId}`)).json()) as ThreadRecord;
      if (record.status === wanted) return record;
      await sleep(20);
    }
    throw new Error(`任务 ${threadId} 没有进入状态 ${wanted}`);
  };

  const toolParts = (message: UIMessage | undefined) => (message?.parts ?? []).filter(isToolUIPart);

  it("is offered with its capabilities and no switches", async () => {
    const app = start();
    const { engines } = (await (await request(app, "/api/engines")).json()) as { engines: { id: string; label: string; capabilities: object; options?: object }[] };
    expect(engines.at(-1)).toEqual({
      id: "pi",
      label: "Pi Durable",
      capabilities: { approvals: true, askUser: true, planMode: true, compact: true, extensions: false, steer: true, customProviders: true },
      options: {},
    });
  });

  it("runs a turn with a command: the stream, the stored tool card, and the usage the context ring reads", async () => {
    faux.setResponses([
      fauxAssistantMessage([fauxText("Running it."), fauxToolCall("bash", { command: "echo hello" }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("It printed hello."),
    ]);
    const app = start();
    const thread = await task(app);

    const chunks = await chat(app, thread.id, [user("u1", "run echo hello")]);

    expect(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join("")).toBe("Running it.It printed hello.");
    expect(chunks.map((chunk) => chunk.type)).toEqual(expect.arrayContaining(["tool-input-available", "tool-output-available", "finish"]));
    const record = await settled(app, thread.id, "idle");
    expect(record.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    const [card] = toolParts(record.messages[1]);
    expect(card).toMatchObject({ type: "dynamic-tool", toolName: "bash", toolCallId: "call-1", state: "output-available", input: { command: "echo hello" }, output: { exitCode: 0, stdout: "hello\n" } });
    expect(card).not.toHaveProperty("preliminary", true);
    const metadata = record.messages[1]?.metadata as ThreadMessageMetadata;
    // The last step's prompt is how full the context is; the total is the turn's two steps.
    expect(metadata.usage?.inputTokens).toBeGreaterThan(0);
    expect(metadata.totalUsage?.outputTokens).toBeGreaterThan(metadata.usage?.outputTokens ?? 0);
    expect(existsSync(join(dir, "data", "outputs", thread.id, "pi-durable", "session.sqlite"))).toBe(true);
  });

  it("parks on an approval under 请求批准 and runs the command when the card is answered", async () => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo approved > out.txt" }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Written."),
    ]);
    const app = start();
    const thread = await task(app, "allow-reads");

    await chat(app, thread.id, [user("u1", "write the file")]);
    const parked = await settled(app, thread.id, "awaiting-approval");
    const asked = parked.messages.at(-1)!;
    expect(toolParts(asked)[0]).toMatchObject({ toolName: "bash", state: "approval-requested", input: { command: "echo approved > out.txt" } });
    expect(existsSync(join(dir, "out.txt"))).toBe(false);

    // What `useChat`'s `addToolApprovalResponse` posts back.
    const answered = { ...asked, parts: asked.parts.map((part) => (isToolUIPart(part) && part.state === "approval-requested" ? { ...part, state: "approval-responded", approval: { ...part.approval, approved: true } } : part)) } as UIMessage;
    const chunks = await chat(app, thread.id, [...parked.messages.slice(0, -1), answered]);

    expect(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join("")).toBe("Written.");
    const done = await settled(app, thread.id, "idle");
    expect(done.messages).toHaveLength(2);
    expect(toolParts(done.messages[1])[0]).toMatchObject({ state: "output-available", output: { exitCode: 0 } });
    expect(await readFile(join(dir, "out.txt"), "utf8")).toBe("approved\n");
  });

  describe("向用户提问", () => {
    const QUESTIONS = { allowPartialAnswers: false, questions: [{ id: "db", question: "用哪个数据库？", options: [{ id: "pg", label: "Postgres" }, { id: "sqlite", label: "SQLite" }] }] };
    const ANSWER = { action: "answered", answers: { db: { optionIds: ["sqlite"] } } };
    const asking = () => fauxAssistantMessage([fauxText("需要你定一下。"), fauxToolCall("askUserQuestions", QUESTIONS, { id: "call-1" })], { stopReason: "toolUse" });
    const resultTexts = (messages: readonly Message[]): string =>
      messages.flatMap((message) => (message.role === "toolResult" ? message.content.map((part) => (part.type === "text" ? part.text : "")) : [])).join("");

    it("shows the question card, waits for the answer, and goes on in the same message with what the user chose", async () => {
      faux.setResponses([asking(), (transcript) => fauxAssistantMessage(`Got: ${resultTexts(transcript.messages)}`)]);
      const app = start();
      const thread = await task(app, "allow-reads");

      await chat(app, thread.id, [user("u1", "建表")]);
      const parked = await settled(app, thread.id, "awaiting-input");
      const asked = parked.messages.at(-1)!;
      // What the workbench draws the card from: the call by name, with its input, waiting, and not the engine's to run.
      const [card] = toolParts(asked);
      expect(card).toMatchObject({ type: "dynamic-tool", toolName: "askUserQuestions", toolCallId: "call-1", state: "input-available", input: QUESTIONS });
      expect(card?.providerExecuted).not.toBe(true);
      expect(faux.state.callCount).toBe(1);

      // What the card posts back: the call's output, on the message that asked.
      const chunks = await send(app, thread.id, { answers: { messageId: asked.id, approvals: [], outputs: [{ toolCallId: "call-1", output: ANSWER }] } });

      expect(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join("")).toBe(`Got: ${JSON.stringify(ANSWER)}`);
      const done = await settled(app, thread.id, "idle");
      expect(done.messages).toHaveLength(2);
      expect(toolParts(done.messages[1])).toHaveLength(1);
      expect(toolParts(done.messages[1])[0]).toMatchObject({ toolName: "askUserQuestions", state: "output-available", output: ANSWER });
      expect(faux.state.callCount).toBe(2);
    });

    it("closes the card on 停止 and takes the next message as a fresh turn that knows the question went unanswered", async () => {
      faux.setResponses([asking()]);
      const app = start();
      const thread = await task(app);
      await chat(app, thread.id, [user("u1", "建表")]);
      await settled(app, thread.id, "awaiting-input");

      expect((await request(app, `/api/chat/${thread.id}/stop`, { method: "POST" })).status).toBeLessThan(300);
      const stopped = await settled(app, thread.id, "interrupted");
      expect(toolParts(stopped.messages.at(-1))[0]).toMatchObject({ toolName: "askUserQuestions", state: "output-error" });

      faux.setResponses([(transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}; question: ${resultTexts(transcript.messages)}`)]);
      const chunks = await chat(app, thread.id, [...stopped.messages, user("u2", "用 SQLite")]);
      const text = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join("");
      expect(text).toContain("Users: 建表 | 用 SQLite");
      expect(text).toContain("aborted");
      await settled(app, thread.id, "idle");
    });
  });

  it("plans read-only, leaves the reply as the task's 计划文档, and builds from it in an Agent turn", async () => {
    await writeFile(join(dir, "port.ts"), "export const PORT = 3000;\n");
    const planText = "## 计划\n1. 把端口写进 port.txt。";
    faux.setResponses([
      fauxAssistantMessage([fauxText("我先看一下。"), fauxToolCall("read", { path: "port.ts" }, { id: "call-1" }), fauxToolCall("write", { path: "port.txt", content: "early" }, { id: "call-2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(planText),
    ]);
    const app = start();
    const thread = await task(app);
    expect((await request(app, `/api/threads/${thread.id}`, { method: "PATCH", body: { mode: "plan" } })).status).toBe(200);

    await chat(app, thread.id, [user("u1", "让端口可配置")]);
    const planned = await settled(app, thread.id, "idle");

    const cards = toolParts(planned.messages[1]);
    expect(cards.find((part) => part.toolCallId === "call-1")).toMatchObject({ toolName: "read", state: "output-available" });
    expect(cards.find((part) => part.toolCallId === "call-2")).toMatchObject({ toolName: "write", state: "output-error" });
    expect(existsSync(join(dir, "port.txt"))).toBe(false);
    // The document is the reply after the last tool call, not the narration before it.
    const saved = (await (await request(app, `/api/threads/${thread.id}/plan`)).json()) as { content: string };
    expect(saved.content).toBe(planText);

    // Build: the mode goes back to Agent and the document is the next message, as the workbench sends it.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write", { path: "port.txt", content: "3000" }, { id: "call-3" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("写好了。"),
    ]);
    expect((await request(app, `/api/threads/${thread.id}`, { method: "PATCH", body: { mode: "agent" } })).status).toBe(200);
    await chat(app, thread.id, [...planned.messages, user("u2", `按下面的计划执行。\n\n${saved.content}`)]);
    const built = await settled(app, thread.id, "idle");
    expect(toolParts(built.messages[3])[0]).toMatchObject({ toolName: "write", state: "output-available" });
    expect(await readFile(join(dir, "port.txt"), "utf8")).toBe("3000");
  });

  it("compacts when asked: the request is a marked turn, and its message carries what the log draws the marker from", async () => {
    faux.setResponses([fauxAssistantMessage("The capital is Paris."), fauxAssistantMessage("## Goal\nFacts about Paris.")]);
    // Summarize everything but the newest entry, however short the conversation.
    const app = start({ compaction: { keepRecentTokens: 0 } });
    const thread = await task(app);
    await chat(app, thread.id, [user("u1", "Capital of France?")]);
    await settled(app, thread.id, "idle");

    expect((await request(app, `/api/threads/${thread.id}/compact`, { method: "POST" })).status).toBe(200);
    // The request's own turn has to be over, not the one before it.
    let record = await settled(app, thread.id, "idle");
    for (let attempt = 0; record.messages.length < 4 && attempt < 250; attempt++) {
      await sleep(20);
      record = await settled(app, thread.id, "idle");
    }

    expect(record.messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect((record.messages[2]?.metadata as ThreadMessageMetadata).compactRequested).toBeDefined();
    expect(record.messages[3]?.parts.filter((part) => part.type === "data-compaction")).toMatchObject([{ data: { trigger: "manual", tokensBefore: expect.any(Number), tokensAfter: expect.any(Number) } }]);
    // The turn ended the way the log reads as done, with no reply of the model's in it.
    expect((record.messages[2]?.metadata as ThreadMessageMetadata).run).toMatchObject({ stopReason: "response", finishReason: "stop" });
    expect(record.messages[3]?.parts.some((part) => part.type === "text")).toBe(false);
    expect(faux.state.callCount).toBe(2);
  });

  it("says why when there is nothing to compact, and leaves the task usable", async () => {
    faux.setResponses([fauxAssistantMessage("The capital is Paris.")]);
    const app = start();
    const thread = await task(app);
    await chat(app, thread.id, [user("u1", "Capital of France?")]);
    await settled(app, thread.id, "idle");

    expect((await request(app, `/api/threads/${thread.id}/compact`, { method: "POST" })).status).toBe(200);
    const failed = await settled(app, thread.id, "error");
    expect(failed.error).toContain("没有可压缩的内容");
    expect((failed.messages[2]?.metadata as ThreadMessageMetadata).turnEnd).toMatchObject({ status: "error" });

    faux.setResponses([(transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}`)]);
    const chunks = await chat(app, thread.id, [...failed.messages, user("u2", "And its river?")]);
    expect(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join("")).toBe("Users: Capital of France? | And its river?");
    await settled(app, thread.id, "idle");
  });

  it("stops a running turn and takes the next message as a fresh one", async () => {
    faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "echo started; sleep 30" }, { id: "call-1" })], { stopReason: "toolUse" })]);
    const app = start();
    const thread = await task(app);

    // The command is running: its first output has reached the client.
    const running = await chatUntil(app, thread.id, [user("u1", "sleep")], '"preliminary":true');
    expect((await request(app, `/api/chat/${thread.id}/stop`, { method: "POST" })).status).toBeLessThan(300);
    await running.rest;
    const stopped = await settled(app, thread.id, "interrupted");

    faux.setResponses([(transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}`)]);
    const chunks = await chat(app, thread.id, [...stopped.messages, user("u2", "still there?")]);
    expect(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join("")).toBe("Users: sleep | still there?");
    await settled(app, thread.id, "idle");
  });

  it("continues, at the next launch, the run a killed process left in the task's session", async () => {
    faux.setResponses([
      fauxAssistantMessage([fauxText("Starting."), fauxToolCall("bash", { command: "echo started; sleep 30" }, { id: "call-1" })], { stopReason: "toolUse" }),
      (transcript) => fauxAssistantMessage(`Recovered. Users: ${userTexts(transcript.messages).join(" | ")}`),
    ]);
    const first = start();
    const thread = await task(first);
    const running = await chatUntil(first, thread.id, [user("u1", "run the long command")], '"preliminary":true');

    // The process dies: the session is cut off as it stands, and the task is left `running` on disk.
    const path = join(dir, "data", "threads", `${thread.id}.json`);
    const dying = JSON.parse(await readFile(path, "utf8")) as ThreadRecord;
    expect(dying.status).toBe("running");
    await harnesses[0]!.close(BACKGROUND_CONTEXT);
    await running.rest;
    await first.shutdown();
    apps.splice(apps.indexOf(first), 1);
    await writeFile(path, JSON.stringify(dying));

    const second = start();
    const record = await settled(second, thread.id, "idle");

    // The server's own restart message started the turn; Pi was never given it as an input.
    const texts = record.messages.map((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""));
    expect(texts.at(-2)).toBe(RESTART_RESUME_TEXT);
    expect(texts.at(-1)).toBe("Recovered. Users: run the long command");
    // The command the dead process was running comes back as what it is: interrupted, not rerun.
    expect(toolParts(record.messages.at(-1))[0]).toMatchObject({ toolName: "bash", toolCallId: "call-1", state: "output-error", input: { command: "echo started; sleep 30" } });
    expect(faux.state.callCount).toBe(2);
  });
});
