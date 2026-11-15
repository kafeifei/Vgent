import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isToolUIPart, type ModelMessage, type TextStreamPart, type ToolSet, type UIMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
// The server from source, not the built package the app's types come from: this
// file is the one place both ends of the chat route run together.
import { createApp, type VgentApp } from "../../../../packages/server/src/app.js";
import { readyToContinue } from "../../../../packages/server/src/chat-request.js";
import { createEngineRegistry, type EngineFactoryOverride, type EngineRunner } from "../../../../packages/server/src/engines/registry.js";
import { shouldSendAutomatically } from "./autoSend";
import { ThreadChats } from "./threadChats";
import type { ThreadRecord, ThreadSummary } from "./types";

/**
 * The web client and the server over the chat route, neither of them faked:
 * `ThreadChats` — the SDK's `Chat` and its transport — posting to `createApp`.
 * Only the engine is scripted and only `fetch` is rerouted into the app.
 *
 * What it pins down is the wire between them: every request carries what is
 * new and nothing of the conversation, and the turn still runs on all of it.
 */

// Whole turns against a real app; five seconds is tight beside the rest of the suite.
vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = "http://127.0.0.1:7415";
const TOKEN = "test-token-0123456789";
/** A page behind the remote gateway: the gateway swaps in the local token and marks the request. */
const REMOTE = `remote:${TOKEN}`;

const dirs: string[] = [];
const apps: VgentApp[] = [];
const registries: ThreadChats[] = [];

afterEach(async () => {
  for (const chats of registries.splice(0)) chats.dispose();
  await Promise.all(apps.splice(0).map((app) => app.shutdown()));
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })));
});

const text = (value: string) => [
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", text: value },
  { type: "text-end", id: "t1" },
];

/**
 * A stateful engine driven by its prompt: `[审批]` asks for approval of a bash
 * call, `[提问]` reads a file and then asks the human a question (the read is
 * not marked `providerExecuted`, like the self-built engine's calls), `[慢]`
 * holds the turn open until `release()`. `seen` is every history it was handed.
 */
function scriptedEngine() {
  const seen: ModelMessage[][] = [];
  let calls = 0;
  let open: (() => void) | undefined;
  let gate: Promise<void> = Promise.resolve();
  const factory: EngineFactoryOverride = {
    async create() {
      let unfinished = false;
      let pending: { toolCallId: string; toolName: string; input: unknown } | undefined;
      const runner: EngineRunner = {
        hasUnfinishedTurn: () => unfinished,
        async stream({ messages, abortSignal }) {
          seen.push(messages);
          const last = messages.at(-1);
          const said = JSON.stringify(last);
          // Listened for from the start: a stop can land before the stream is read this far.
          const aborted = new Promise<void>((resolve) => {
            if (abortSignal.aborted) resolve();
            else abortSignal.addEventListener("abort", () => resolve(), { once: true });
          });
          const parts = async function* (): AsyncGenerator<unknown> {
            yield { type: "start" };
            // Every engine opens a step for what it does next, a continuation included.
            yield { type: "start-step" };
            if (last?.role === "tool") {
              unfinished = false;
              if (said.includes('"approved":false')) {
                // What a real engine reports for a denied call; without it the call would stay answered-but-open.
                yield { type: "tool-output-denied", toolCallId: pending?.toolCallId, toolName: "bash", providerExecuted: true };
                yield* text("好的，那我不执行");
              } else if (pending?.toolName === "bash") {
                yield { type: "tool-result", ...pending, output: { stdout: "hi" }, providerExecuted: true };
                yield* text("命令已执行");
              } else yield* text(`收到回答 ${said.includes("蓝色") ? "蓝色" : "?"}`);
              pending = undefined;
              return;
            }
            if (said.includes("[审批]")) {
              calls += 1;
              pending = { toolCallId: `call-${calls}`, toolName: "bash", input: { command: "echo hi" } };
              const call = { type: "tool-call", ...pending, providerExecuted: true };
              unfinished = true;
              yield call;
              yield { type: "tool-approval-request", approvalId: `ap-${calls}`, toolCall: call };
              return;
            }
            if (said.includes("[提问]")) {
              calls += 1;
              const read = { toolCallId: `read-${calls}`, toolName: "read", input: { file_path: "a.txt" } };
              yield { type: "tool-call", ...read };
              yield { type: "tool-result", ...read, output: "文件内容".repeat(2_000) };
              pending = { toolCallId: `ask-${calls}`, toolName: "askUserQuestions", input: { questions: [{ question: "什么颜色？" }] } };
              unfinished = true;
              yield { type: "tool-call", ...pending };
              return;
            }
            if (said.includes("[慢]")) {
              await Promise.race([gate, aborted]);
              if (abortSignal.aborted) return;
            }
            yield* text("普通回答");
          };
          return { stream: ReadableStream.from(parts()) as ReadableStream<TextStreamPart<ToolSet>> };
        },
        async finish() {},
        async destroy() {},
      };
      return runner;
    },
  };
  return {
    factory,
    seen,
    hold: () => {
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
    },
    release: () => open?.(),
  };
}

interface Post {
  body: string;
  remote: boolean;
}

/** The server, a task on it, and `fetch` wired into the app; `posts` is every chat request the clients made. */
async function world() {
  const dataDir = await mkdtemp(join(tmpdir(), "vgent-chat-wire-"));
  dirs.push(dataDir);
  const engine = scriptedEngine();
  const app = createApp({ dataDir, token: TOKEN, registry: createEngineRegistry({ "claude-code": engine.factory }) });
  apps.push(app);
  const direct = (path: string, init?: RequestInit) =>
    app.app.request(`${ORIGIN}${path}`, { ...init, headers: { "x-vgent-token": TOKEN, ...(init?.body != null ? { "content-type": "application/json" } : {}) } });
  const project = (await (await direct("/api/projects", { method: "POST", body: JSON.stringify({ repoPath: dataDir }) })).json()) as { id: string };
  const thread = (await (await direct("/api/threads", { method: "POST", body: JSON.stringify({ projectId: project.id, engine: "claude-code", title: "线上" }) })).json()) as ThreadRecord;

  const posts: Post[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const remote = headers.get("x-vgent-token") === REMOTE;
    if (remote) {
      headers.set("x-vgent-token", TOKEN);
      headers.set("x-vgent-remote", "1");
    }
    if (init?.method === "POST" && /\/api\/chat\/[^/]+$/.test(url)) posts.push({ body: String(init.body), remote });
    return app.app.request(`${ORIGIN}${url}`, { ...init, headers });
  });

  const record = async (): Promise<ThreadRecord> => (await (await direct(`/api/threads/${thread.id}`)).json()) as ThreadRecord;
  /** The turn is over and its engine put away or parked: the status is `wanted` and the run slot is free. */
  const settled = async (wanted: string): Promise<ThreadRecord> => {
    await vi.waitFor(async () => expect((await record()).status).toBe(wanted), { timeout: 15_000 });
    await vi.waitFor(async () => {
      const stream = await direct(`/api/chat/${thread.id}/stream`);
      await stream.body?.cancel();
      expect(stream.status).toBe(204);
    }, { timeout: 15_000 });
    return record();
  };
  /** A client: its registry with the task on screen, and what it toasted. */
  const client = (token = TOKEN) => {
    const errors: string[] = [];
    const chats = new ThreadChats(token, (error) => errors.push(error.message));
    registries.push(chats);
    chats.focus(thread.id);
    /** Hands the client the snapshot `/api/state` would. */
    const sync = async () => chats.observeThreads(((await (await direct("/api/threads")).json()) as { threads: ThreadSummary[] }).threads);
    return { chats, chat: chats.get(thread.id), errors, sync, ready: () => chats.whenReady(thread.id) };
  };
  return { dataDir, app, engine, thread, posts, record, settled, client, direct };
}

const sent = (posts: readonly Post[]) => posts.map((post) => JSON.parse(post.body) as Record<string, unknown>);
const tools = (message: UIMessage | undefined) => (message?.parts ?? []).filter(isToolUIPart);
const idle = async (chat: { status: string }) => vi.waitFor(() => expect(chat.status).toBe("ready"), { timeout: 15_000 });
const userTexts = (messages: readonly UIMessage[]) =>
  messages.filter((message) => message.role === "user").map((message) => message.parts.map((part) => (part.type === "text" ? part.text : "")).join(""));

describe("the chat route, client to server", () => {
  it("sends a first message and a follow-up as the message alone; the turn runs on the stored history", async () => {
    const { engine, posts, settled, client } = await world();
    const { chats, chat, ready } = client();
    await ready();

    await chats.send(chat.id, "第一轮");
    await idle(chat);
    await settled("idle");
    await chats.send(chat.id, "第二轮");
    await idle(chat);
    const stored = await settled("idle");

    expect(sent(posts)).toEqual([
      { message: { id: expect.any(String), role: "user", parts: [{ type: "text", text: "第一轮" }] } },
      { message: { id: expect.any(String), role: "user", parts: [{ type: "text", text: "第二轮" }] } },
    ]);
    expect(engine.seen[1]?.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    // The client and the record agree on the conversation, message for message.
    expect(chat.messages.map((message) => message.id)).toEqual(stored.messages.map((message) => message.id));
    expect(userTexts(stored.messages)).toEqual(["第一轮", "第二轮"]);
  });

  it("answers an approval with the verdict alone — 允许 runs the call, 拒绝 does not", async () => {
    const { posts, settled, client } = await world();
    const { chats, chat, ready } = client();
    await ready();

    for (const approved of [true, false]) {
      await chats.send(chat.id, "[审批] 跑一下");
      await idle(chat);
      await settled("awaiting-approval");
      const card = tools(chat.messages.at(-1)).find((part) => part.state === "approval-requested");
      if (card?.state !== "approval-requested") throw new Error("没有审批卡");

      // What the approval card's buttons call; the chat posts the continuation by itself.
      await chat.addToolApprovalResponse({ id: card.approval.id, approved });
      await vi.waitFor(() => expect(JSON.stringify(chat.messages.at(-1))).toContain(approved ? "命令已执行" : "好的，那我不执行"), { timeout: 15_000 });
      await idle(chat);
      const stored = await settled("idle");

      expect(sent(posts).at(-1)).toEqual({ answers: { messageId: chat.messages.at(-1)!.id, approvals: [{ id: card.approval.id, approved }], outputs: [] } });
      expect(tools(stored.messages.at(-1)).at(-1)?.state).toBe(approved ? "output-available" : "output-denied");
      expect(tools(chat.messages.at(-1)).map((part) => part.state)).toEqual(tools(stored.messages.at(-1)).map((part) => part.state));
    }
    expect(sent(posts).map((body) => Object.keys(body))).toEqual([["message"], ["answers"], ["message"], ["answers"]]);
  });

  it("answers a question card with its choices; the engine's own output listed along is not taken", async () => {
    const { engine, posts, settled, client } = await world();
    const { chats, chat, ready } = client();
    await ready();

    await chats.send(chat.id, "[提问] 先读再问");
    await idle(chat);
    await settled("awaiting-input");
    const [read, ask] = tools(chat.messages.at(-1));
    expect([read?.state, ask?.state]).toEqual(["output-available", "input-available"]);

    await chat.addToolOutput({ tool: "askUserQuestions" as never, toolCallId: ask!.toolCallId, output: { action: "answer", answers: ["蓝色"] } as never });
    await vi.waitFor(() => expect(JSON.stringify(chat.messages.at(-1))).toContain("收到回答 蓝色"), { timeout: 15_000 });
    await idle(chat);
    const stored = await settled("idle");

    const body = sent(posts).at(-1) as { answers: { outputs: { toolCallId: string }[] } };
    expect(body.answers.outputs.map((output) => output.toolCallId)).toEqual([read!.toolCallId, ask!.toolCallId]);
    expect(tools(stored.messages.at(-1)).map((part) => part.state)).toEqual(["output-available", "output-available"]);
    expect(JSON.stringify(engine.seen[1]?.at(-1))).toContain("蓝色");
    // One step's outputs at most — never the conversation.
    expect(posts.at(-1)!.body.length).toBeLessThan(JSON.stringify(chat.messages).length);
    expect(posts.at(-1)!.body).not.toContain("先读再问");
  });

  it("keeps a refused prompt out of the log and off the server, and sends it once when tried again", async () => {
    const { engine, posts, record, settled, client } = await world();
    const { chats, chat, ready, errors } = client();
    const other = client();
    await ready();
    await other.ready();

    engine.hold();
    await other.chats.send(chat.id, "[慢] 慢慢来");
    // This window has not heard of that turn yet, and sends into it.
    await expect(chats.send(chat.id, "别把我吞了")).rejects.toThrow();
    expect(chat.messages).toEqual([]);
    expect(userTexts((await record()).messages)).toEqual(["[慢] 慢慢来"]);
    await vi.waitFor(() => expect(errors.join()).toContain("这个任务正在运行"));

    engine.release();
    await settled("idle");
    chat.clearError();
    await chats.send(chat.id, "别把我吞了");
    await idle(chat);
    const stored = await settled("idle");

    expect(userTexts(stored.messages)).toEqual(["[慢] 慢慢来", "别把我吞了"]);
    expect(sent(posts).map((body) => (body.message as UIMessage).parts)).toEqual([
      [{ type: "text", text: "[慢] 慢慢来" }],
      [{ type: "text", text: "别把我吞了" }],
      [{ type: "text", text: "别把我吞了" }],
    ]);
  });

  it("a remote page answers the card the desktop also has open: the desktop's own answer is turned down and its log catches up", async () => {
    const { engine, posts, settled, client } = await world();
    const desktop = client();
    const remote = client(REMOTE);
    await desktop.ready();

    await desktop.chats.send(desktop.chat.id, "[审批] 跑一下");
    await idle(desktop.chat);
    await settled("awaiting-approval");
    await desktop.sync();
    // The remote page opens the task on the same card.
    await remote.sync();
    await remote.ready();
    await idle(remote.chat);
    const card = tools(remote.chat.messages.at(-1)).find((part) => part.state === "approval-requested");
    if (card?.state !== "approval-requested") throw new Error("没有审批卡");

    await remote.chat.addToolApprovalResponse({ id: card.approval.id, approved: true });
    await vi.waitFor(() => expect(JSON.stringify(remote.chat.messages.at(-1))).toContain("命令已执行"), { timeout: 15_000 });
    const stored = await settled("idle");
    expect(posts.at(-1)).toMatchObject({ remote: true });

    // The desktop has not had the snapshot yet; its card is still up and gets a 拒绝.
    expect(tools(desktop.chat.messages.at(-1)).at(-1)?.state).toBe("approval-requested");
    await desktop.chat.addToolApprovalResponse({ id: card.approval.id, approved: false });

    // Told why, and brought up to date without waiting for a snapshot.
    await vi.waitFor(() => expect(desktop.errors).toEqual(["这一步已经不在等回答了，任务有了新进展"]), { timeout: 15_000 });
    await vi.waitFor(() => expect(tools(desktop.chat.messages.at(-1)).at(-1)?.state).toBe("output-available"), { timeout: 15_000 });
    await idle(desktop.chat);
    expect(desktop.chat.error).toBeUndefined();
    expect(desktop.chat.messages.map((message) => message.id)).toEqual(stored.messages.map((message) => message.id));

    // The record is what the remote page's answer made it; the call ran once.
    const after = await settled("idle");
    expect(after.messages).toEqual(stored.messages);
    expect(after.updatedAt).toBe(stored.updatedAt);
    expect(engine.seen).toHaveLength(2);
    // And the refused answer is not posted again.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(posts.filter((post) => !post.remote)).toHaveLength(2);
  });

  it("posts a few hundred bytes for a prompt on a 5 MB conversation, where the whole array was 5 MB", async () => {
    const { dataDir, engine, thread, posts, settled, client } = await world();
    const page = "x".repeat(50_000);
    const history = Array.from({ length: 100 }, (_, turn): UIMessage[] => [
      { id: `u${turn}`, role: "user", parts: [{ type: "text", text: `第 ${turn} 轮` }] },
      {
        id: `a${turn}`,
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "tool-read", toolCallId: `r${turn}`, state: "output-available", input: { file_path: "a.txt" }, output: page, providerExecuted: true },
          { type: "step-start" },
          { type: "text", text: "读完了" },
        ],
      } as UIMessage,
    ]).flat();
    const path = join(dataDir, "threads", `${thread.id}.json`);
    await writeFile(path, JSON.stringify({ ...(JSON.parse(await readFile(path, "utf8")) as ThreadRecord), messages: history }));

    const { chats, chat, ready } = client();
    await ready();
    expect(chat.messages).toHaveLength(200);

    await chats.send(chat.id, "继续");
    await idle(chat);
    const stored = await settled("idle");

    // What the SDK's transport posts when left alone: the chat's whole array.
    const whole = new TextEncoder().encode(JSON.stringify({ id: chat.id, messages: chat.messages.slice(0, 201), trigger: "submit-message" })).length;
    const delta = new TextEncoder().encode(posts[0]!.body).length;
    expect(whole).toBeGreaterThan(5_000_000);
    expect(delta).toBeLessThan(200);
    expect(stored.messages).toHaveLength(202);
    expect(engine.seen[0]?.filter((message) => message.role === "user")).toHaveLength(101);
  });
});

describe("the two ends agree on when a turn continues", () => {
  it("the server continues from exactly the messages the client sends on", () => {
    const assistant = (...parts: unknown[]): UIMessage => ({ id: "a1", role: "assistant", parts } as unknown as UIMessage);
    const step = { type: "step-start" };
    const bash = (state: string, extra: object = {}) => ({ type: "tool-bash", toolCallId: `c-${state}`, state, input: {}, providerExecuted: true, ...extra });
    const ask = (state: string, extra: object = {}) => ({ type: "tool-askUserQuestions", toolCallId: `q-${state}`, state, input: {}, ...extra });
    const responded = bash("approval-responded", { approval: { id: "ap1", approved: true } });
    const messages = [
      assistant({ type: "text", text: "答完了" }),
      assistant(step, bash("approval-requested", { approval: { id: "ap1" } })),
      assistant(step, responded),
      assistant(step, responded, bash("approval-requested", { approval: { id: "ap2" } })),
      assistant(step, responded, bash("input-streaming")),
      assistant(step, responded, bash("input-available")),
      assistant(step, responded, bash("output-denied", { approval: { id: "ap0", approved: false } })),
      assistant(step, responded, step, { type: "text", text: "跑完了" }),
      assistant(step, ask("input-available")),
      assistant(step, ask("output-available", { output: 1 })),
      assistant(step, ask("output-error", { errorText: "取消" })),
      assistant(step, ask("output-available", { output: 1 }), ask("input-available")),
      assistant(step, bash("output-available", { output: 1 })),
      assistant(step, { type: "tool-read", toolCallId: "r1", state: "output-available", input: {}, output: 1 }),
    ];
    for (const message of messages) {
      expect(readyToContinue(message), JSON.stringify(message.parts)).toBe(shouldSendAutomatically({ messages: [message] }));
    }
  });
});
