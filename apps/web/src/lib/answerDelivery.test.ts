import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isToolUIPart, type ModelMessage, type TextStreamPart, type ToolSet, type UIMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
// The server from source, as in `chatWire.test.ts`: both ends of the chat route, neither faked.
import { createApp, type VgentApp } from "../../../../packages/server/src/app.js";
import { createEngineRegistry, type EngineFactoryOverride, type EngineRunner } from "../../../../packages/server/src/engines/registry.js";
import { EngineUnavailableError } from "../../../../packages/server/src/errors.js";
import { ThreadChats } from "./threadChats";
import type { ThreadRecord, ThreadSummary } from "./types";

/**
 * An answer to an approval card or a question card whose request does not make
 * it: what the client shows afterwards against what the server's record holds.
 *
 * `ThreadChats` — the SDK's `Chat` and its transport — against `createApp`,
 * with a scripted engine and a `fetch` that can be made to fail the way a
 * network, a restarting server or a gateway does.
 */

vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = "http://127.0.0.1:7415";
const TOKEN = "test-token-0123456789";
/** A page behind the remote gateway, as in `chatWire.test.ts`: a second client whose network is its own. */
const REMOTE = `remote:${TOKEN}`;

const dirs: string[] = [];
const apps: VgentApp[] = [];
const registries: ThreadChats[] = [];
const releases: (() => void)[] = [];

afterEach(async () => {
  for (const release of releases.splice(0)) release();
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

interface Call {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/** The approvals a history asked for, by approval id: the call each one was for. */
function requestedCalls(messages: readonly ModelMessage[]): Map<string, Call> {
  const calls = new Map<string, Call>();
  const requested = new Map<string, Call>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-call") calls.set(part.toolCallId, { toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
      else if (part.type === "tool-approval-request") {
        const call = calls.get(part.toolCallId);
        if (call != null) requested.set(part.approvalId, call);
      }
    }
  }
  return requested;
}

/**
 * An engine driven by its prompt: `[审批]` asks approval for a bash call,
 * `[双审批]` for two in one step, `[提问]` asks the human a question. The
 * continuation runs what was allowed and says so — read off the history it is
 * handed, so a runner made after a restart continues as well as the one that
 * asked. `hold()` keeps the next continuation open until `release()`;
 * `unavailable` makes the engine refuse to start at all, with the server's own
 * 503. `stateless` is an engine whose open turn outlives the process, as the
 * self-built one's does.
 */
function scriptedEngine(options: { stateless?: boolean } = {}) {
  const seen: ModelMessage[][] = [];
  let calls = 0;
  let open: (() => void) | undefined;
  let gate: Promise<void> = Promise.resolve();
  const state = { unavailable: false };
  const factory: EngineFactoryOverride = {
    ...(options.stateless === true ? { statelessTurns: true } : {}),
    ensureAvailable() {
      if (state.unavailable) throw new EngineUnavailableError("Claude Code 还没登录");
    },
    async create() {
      let unfinished = false;
      const runner: EngineRunner = {
        hasUnfinishedTurn: () => unfinished,
        async stream({ messages, abortSignal }) {
          seen.push(messages);
          const last = messages.at(-1);
          const said = JSON.stringify(last);
          const aborted = new Promise<void>((resolve) => {
            if (abortSignal.aborted) resolve();
            else abortSignal.addEventListener("abort", () => resolve(), { once: true });
          });
          const parts = async function* (): AsyncGenerator<unknown> {
            yield { type: "start" };
            if (last?.role === "tool") {
              // In the order a real continuation is replayed in (`resume-prelude.test.ts`, server side):
              // the verdicts first, then what came of each call, and only then the next step.
              const requested = requestedCalls(messages);
              const answered = (Array.isArray(last.content) ? last.content : []).flatMap((part) => {
                const toolCall = part.type === "tool-approval-response" ? requested.get(part.approvalId) : undefined;
                return part.type === "tool-approval-response" && toolCall != null ? [{ approvalId: part.approvalId, allowed: part.approved, toolCall }] : [];
              });
              for (const { approvalId, toolCall, allowed } of answered) {
                yield { type: "tool-approval-response", approvalId, approved: allowed, toolCall: { type: "tool-call", ...toolCall, providerExecuted: true }, providerExecuted: true };
              }
              await Promise.race([gate, aborted]);
              if (abortSignal.aborted) return;
              unfinished = false;
              for (const { toolCall, allowed } of answered) {
                if (allowed) yield { type: "tool-result", ...toolCall, output: { stdout: "hi" }, providerExecuted: true };
                else yield { type: "tool-output-denied", toolCallId: toolCall.toolCallId, toolName: toolCall.toolName, providerExecuted: true };
              }
              yield { type: "start-step" };
              yield* text(answered.length === 0 ? `收到回答 ${said.includes("蓝色") ? "蓝色" : "?"}` : "续跑完成");
              return;
            }
            yield { type: "start-step" };
            const cards = said.includes("[双审批]") ? 2 : said.includes("[审批]") ? 1 : 0;
            if (cards > 0) {
              unfinished = true;
              const issued = Array.from({ length: cards }, () => {
                calls += 1;
                return { approvalId: `ap-${calls}`, toolCall: { type: "tool-call", toolCallId: `call-${calls}`, toolName: "bash", input: { command: `echo ${calls}` }, providerExecuted: true } };
              });
              for (const { toolCall } of issued) yield toolCall;
              for (const { approvalId, toolCall } of issued) yield { type: "tool-approval-request", approvalId, toolCall };
              return;
            }
            if (said.includes("[提问]")) {
              calls += 1;
              unfinished = true;
              yield { type: "tool-call", toolCallId: `ask-${calls}`, toolName: "askUserQuestions", input: { questions: [{ question: "什么颜色？" }] } };
              return;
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
  const release = () => open?.();
  releases.push(release);
  return {
    factory,
    seen,
    state,
    hold: () => {
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
    },
    release,
  };
}

/** One request a client made of the chat route, and whether it got as far as the server. */
interface Post {
  thread: string;
  body: Record<string, unknown>;
  remote: boolean;
  delivered: boolean;
}

/** What a request meets on its way: nothing (`undefined`), a response of the network's own, or an error thrown. */
type Fault = (request: { url: string; method: string; remote: boolean; chatPost: boolean }) => Response | undefined;

const unreachable = (): never => {
  throw new TypeError("Failed to fetch");
};
/** What the remote gateway answers while the host's server is away. */
const gatewayDown = (): Response =>
  new Response(JSON.stringify({ error: { code: "remote_upstream", message: "主机服务暂时不可用" } }), { status: 502, headers: { "content-type": "application/json" } });

/** The server, tasks on it, and `fetch` wired into the app through a network that can fail. */
async function world(options: { stateless?: boolean } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "vgent-answer-delivery-"));
  dirs.push(dataDir);
  const engine = scriptedEngine(options);
  const boot = (): VgentApp => {
    const made = createApp({ dataDir, token: TOKEN, registry: createEngineRegistry({ "claude-code": engine.factory }) });
    apps.push(made);
    return made;
  };
  let app = boot();
  const direct = (path: string, init?: RequestInit) =>
    app.app.request(`${ORIGIN}${path}`, { ...init, headers: { "x-vgent-token": TOKEN, ...(init?.body != null ? { "content-type": "application/json" } : {}) } });
  const project = (await (await direct("/api/projects", { method: "POST", body: JSON.stringify({ repoPath: dataDir }) })).json()) as { id: string };
  const task = async (title: string): Promise<ThreadRecord> =>
    (await (await direct("/api/threads", { method: "POST", body: JSON.stringify({ projectId: project.id, engine: "claude-code", title }) })).json()) as ThreadRecord;
  const thread = await task("线上");

  const posts: Post[] = [];
  const net: { fault: Fault | undefined; lose: Fault | undefined } = { fault: undefined, lose: undefined };
  let inFlight = 0;
  const reach = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const remote = headers.get("x-vgent-token") === REMOTE;
    if (remote) {
      headers.set("x-vgent-token", TOKEN);
      headers.set("x-vgent-remote", "1");
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const chatPost = method === "POST" && /\/api\/chat\/[^/]+$/.test(url);
    const post: Post | undefined = chatPost
      ? { thread: url.split("/").at(-1)!, body: JSON.parse(String(init?.body)) as Record<string, unknown>, remote, delivered: false }
      : undefined;
    if (post != null) posts.push(post);
    const request = { url, method, remote, chatPost };
    const refused = net.fault?.(request);
    if (refused != null) return refused;
    if (post != null) post.delivered = true;
    const response = await app.app.request(`${ORIGIN}${url}`, { ...init, headers });
    // The request arrived and was acted on; it is the answer that does not make it back.
    const lost = net.lose?.(request);
    if (lost != null) return lost;
    return response;
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    inFlight += 1;
    try {
      return await reach(input, init);
    } finally {
      inFlight -= 1;
    }
  });
  /** Every request the clients made has been answered, and none followed: what a page looks like once it has caught up. */
  const calm = async (): Promise<void> => {
    for (let still = 0; still < 3; ) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      still = inFlight === 0 ? still + 1 : 0;
    }
  };

  const record = async (id = thread.id): Promise<ThreadRecord> => (await (await direct(`/api/threads/${id}`)).json()) as ThreadRecord;
  /** The turn is over and its engine put away or parked: the status is `wanted` and the run slot is free. */
  const settled = async (wanted: string, id = thread.id): Promise<ThreadRecord> => {
    await vi.waitFor(async () => expect((await record(id)).status).toBe(wanted), { timeout: 15_000 });
    await vi.waitFor(async () => {
      const stream = await direct(`/api/chat/${id}/stream`);
      await stream.body?.cancel();
      expect(stream.status).toBe(204);
    }, { timeout: 15_000 });
    return record(id);
  };
  /** A client: its registry with a task on screen, and what it toasted. */
  const client = (token = TOKEN) => {
    const errors: string[] = [];
    const chats = new ThreadChats(token, (error) => errors.push(error.message));
    registries.push(chats);
    chats.focus(thread.id);
    /** Hands the client the snapshot `/api/state` would. */
    const sync = async () => chats.observeThreads(((await (await direct("/api/threads")).json()) as { threads: ThreadSummary[] }).threads);
    /** The page's connection is back: the snapshot it brings, then the signal. */
    const reconnect = async () => {
      await sync();
      chats.reconnected();
    };
    return { chats, chat: chats.get(thread.id), errors, sync, reconnect, ready: () => chats.whenReady(thread.id) };
  };
  /** Answer attempts on the chat route, by one client, for one task. */
  const answersBy = (remote: boolean, id = thread.id) => posts.filter((post) => post.remote === remote && post.thread === id && "answers" in post.body);
  /** The server process dies as it stands — nothing shut down, nothing saved — and nothing answers. */
  const crash = () => {
    net.fault = unreachable;
  };
  /** The desktop shell starts the server again on the same data: what it finds on disk is all it has. */
  const restart = async () => {
    app = boot();
    net.fault = undefined;
  };
  return { dataDir, engine, thread, task, posts, net, calm, record, settled, client, direct, answersBy, crash, restart };
}

type World = Awaited<ReturnType<typeof world>>;
type Client = ReturnType<World["client"]>;

const tools = (message: UIMessage | undefined) => (message?.parts ?? []).filter(isToolUIPart);
const states = (message: UIMessage | undefined) => tools(message).map((part) => part.state);
const idle = async (chat: { status: string }) => vi.waitFor(() => expect(chat.status).toBe("ready"), { timeout: 15_000 });
const quiet = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

/** A turn that stops on `prompt`'s card or cards, on screen in `page`. */
async function waitingOn(w: World, page: Client, prompt: string, status = "awaiting-approval"): Promise<void> {
  await page.ready();
  await page.chats.send(page.chat.id, prompt);
  await idle(page.chat);
  await w.settled(status);
  await page.sync();
  // The snapshot's own reading and joining is done: what fails next is the answer, not that.
  await w.calm();
}

/** A second page opens the task where it stands, and has caught up. */
async function opened(w: World, page: Client): Promise<void> {
  await page.sync();
  await page.ready();
  await idle(page.chat);
  await w.calm();
}

const approvalIds = (message: UIMessage | undefined): string[] =>
  tools(message).flatMap((part) => (part.state === "approval-requested" ? [part.approval.id] : []));

describe("an answer the server refused", () => {
  it("409 thread_running — another window's answer is already running: the card shows the record, the refusal is said, nothing is sent again", async () => {
    const w = await world();
    const here = w.client();
    const other = w.client(REMOTE);
    await waitingOn(w, here, "[审批] 跑一下");
    await opened(w, other);
    const [card] = approvalIds(here.chat.messages.at(-1));

    // The other window allows it, and the call is still running.
    w.engine.hold();
    await other.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(async () => expect((await w.record()).status).toBe("running"), { timeout: 15_000 });

    // This window has not heard, and says 拒绝 to the card it still shows.
    await here.chat.addToolApprovalResponse({ id: card!, approved: false });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    expect(here.errors[0]).toBe("回答没有送到：这个任务正在运行，等它结束或先停止");

    // What it shows is what the record holds: the other window's 允许, not its own 拒绝.
    await vi.waitFor(async () => {
      const stored = tools((await w.record()).messages.at(-1)).at(-1);
      expect(stored).toMatchObject({ state: "approval-responded", approval: { approved: true } });
      expect(tools(here.chat.messages.at(-1)).at(-1)).toMatchObject({ state: "approval-responded", approval: { approved: true } });
    }, { timeout: 15_000 });

    w.engine.release();
    const stored = await w.settled("idle");
    await here.reconnect();
    await vi.waitFor(() => expect(states(here.chat.messages.at(-1))).toEqual(states(stored.messages.at(-1))), { timeout: 15_000 });
    await idle(here.chat);
    await quiet();

    expect(states(stored.messages.at(-1))).toEqual(["output-available"]);
    expect(w.answersBy(false)).toHaveLength(1);
    expect(w.engine.seen).toHaveLength(2);
    expect(here.errors).toHaveLength(1);
    expect(here.chat.error).toBeUndefined();
  });

  it("503 engine_unavailable — the card comes back unanswered, the server's reason is said, and a reconnect does not send it again", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    w.engine.state.unavailable = true;
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toEqual(["回答没有送到：Claude Code 还没登录"]), { timeout: 15_000 });
    await idle(here.chat);

    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["approval-requested"]);
    expect(here.chat.error).toBeUndefined();

    // A refusal is not something a reconnect cures.
    await here.reconnect();
    await quiet();
    expect(w.answersBy(false)).toHaveLength(1);
    expect((await w.record()).status).toBe("awaiting-approval");

    // The card is a card again: answered once the engine is back, it runs.
    w.engine.state.unavailable = false;
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");
    expect(states(stored.messages.at(-1))).toEqual(["output-available"]);
    expect(w.engine.seen).toHaveLength(2);
    expect(here.errors).toHaveLength(1);
  });

  it("a question card refused comes back open, with what the record holds", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[提问] 问一下", "awaiting-input");
    const [ask] = tools(here.chat.messages.at(-1));

    w.engine.state.unavailable = true;
    await here.chat.addToolOutput({ tool: "askUserQuestions" as never, toolCallId: ask!.toolCallId, output: { action: "answer", answers: ["蓝色"] } as never });
    await vi.waitFor(() => expect(here.errors).toEqual(["回答没有送到：Claude Code 还没登录"]), { timeout: 15_000 });
    await idle(here.chat);

    expect(states(here.chat.messages.at(-1))).toEqual(["input-available"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["input-available"]);
    expect(JSON.stringify(here.chat.messages)).not.toContain("蓝色");
  });
});

describe("a second page opens the task while the answered turn is still going", () => {
  const shape = (message: UIMessage | undefined) => (message?.parts ?? []).map((part) => [part.type, "state" in part ? part.state : undefined]);
  /** The page has the task open and is on its stream. Snapshots keep coming, as `/api/state` pushes them: the list's status can trail the record's. */
  const joinedRunning = async (page: Client): Promise<void> => {
    await vi.waitFor(async () => {
      await page.sync();
      await page.ready();
      expect(page.chat.status).toBe("streaming");
    }, { timeout: 15_000, interval: 50 });
  };

  it("an approval answered: it shows the call from before the answer and what came of it, as the record has them", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    w.engine.hold();
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(async () => expect((await w.record()).status).toBe("running"), { timeout: 15_000 });

    const there = w.client(REMOTE);
    await joinedRunning(there);
    // Mid-turn it already shows the call, not an empty message.
    expect(tools(there.chat.messages.at(-1)).map((part) => part.toolCallId)).toEqual(tools(here.chat.messages.at(-1)).map((part) => part.toolCallId));

    w.engine.release();
    await vi.waitFor(() => expect(JSON.stringify(there.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    await idle(there.chat);
    const stored = await w.settled("idle");
    expect(there.errors).toEqual([]);
    expect(there.chat.error).toBeUndefined();
    expect(shape(there.chat.messages.at(-1))).toEqual(shape(stored.messages.at(-1)));
    expect(states(there.chat.messages.at(-1))).toEqual(["output-available"]);
  });

  it("a question answered, and the turn goes straight on to text: the question and what was read before it are still there", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[提问] 先读再问", "awaiting-input");
    const ask = tools(here.chat.messages.at(-1)).find((part) => part.state === "input-available");
    const before = shape(here.chat.messages.at(-1));

    w.engine.hold();
    await here.chat.addToolOutput({ tool: "askUserQuestions" as never, toolCallId: ask!.toolCallId, output: { action: "answer", answers: ["蓝色"] } as never });
    await vi.waitFor(async () => expect((await w.record()).status).toBe("running"), { timeout: 15_000 });

    const there = w.client(REMOTE);
    await joinedRunning(there);
    expect(shape(there.chat.messages.at(-1)).length).toBeGreaterThanOrEqual(before.length);

    w.engine.release();
    await vi.waitFor(() => expect(JSON.stringify(there.chat.messages.at(-1))).toContain("收到回答 蓝色"), { timeout: 15_000 });
    await idle(there.chat);
    const stored = await w.settled("idle");
    expect(there.errors).toEqual([]);
    expect(shape(there.chat.messages.at(-1))).toEqual(shape(stored.messages.at(-1)));
    expect(shape(stored.messages.at(-1)).length).toBeGreaterThan(before.length);
  });
});

describe("a turn stopped from somewhere else", () => {
  it("stays stopped: the page that answered its card does not post the answers again when its stream ends", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    w.engine.hold();
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(async () => expect((await w.record()).status).toBe("running"), { timeout: 15_000 });
    await vi.waitFor(() => expect(here.chat.status).toBe("streaming"), { timeout: 15_000 });

    // Another window's 停止, or 「打断并发送」 from the queue: not this chat's own `stop()`.
    expect((await w.direct(`/api/chat/${w.thread.id}/stop`, { method: "POST" })).status).toBe(204);
    await idle(here.chat);
    await here.sync();
    await w.calm();
    await quiet();

    const stored = await w.settled("interrupted");
    expect(w.answersBy(false)).toHaveLength(1);
    expect(w.engine.seen).toHaveLength(2);
    expect(states(stored.messages.at(-1))).toEqual(["output-error"]);
    expect(states(here.chat.messages.at(-1))).toEqual(["output-error"]);
    expect(here.errors).toEqual([]);
  });

  it("a card answered on this page is still sent by itself, also when the click lands while the stream is ending", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[双审批] 跑两个");
    const [first, second] = approvalIds(here.chat.messages.at(-1));

    await here.chat.addToolApprovalResponse({ id: first!, approved: true });
    await quiet();
    // One of two answered: nothing goes out, and a snapshot does not put the answered card back.
    expect(w.answersBy(false)).toHaveLength(0);
    await w.direct(`/api/threads/${w.thread.id}/queue`, { method: "POST", body: JSON.stringify({ text: "顺便看下日志", mode: "queue" }) });
    await here.sync();
    await w.calm();
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-responded", "approval-requested"]);

    await here.chat.addToolApprovalResponse({ id: second!, approved: true });
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    expect(w.answersBy(false)).toHaveLength(1);
    expect((w.answersBy(false)[0]!.body.answers as { approvals: unknown[] }).approvals).toEqual([{ id: first, approved: true }, { id: second, approved: true }]);
  });
});

describe("「一直允许」 goes with the answer", () => {
  const allowlist = async (w: World): Promise<string[]> => ((await (await w.direct("/api/settings")).json()) as { allowlist: string[] }).allowlist;

  it("one request carries the 允许 and the entries, and the list is written by the time the turn has continued", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));
    const before = await allowlist(w);

    here.chats.allowAlways(w.thread.id, card!, ["bash(echo)"]);
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");

    expect(w.answersBy(false).map((post) => post.body)).toEqual([
      { answers: { messageId: stored.messages.at(-1)!.id, approvals: [{ id: card, approved: true, always: ["bash(echo)"] }], outputs: [] } },
    ]);
    expect(await allowlist(w)).toEqual([...before, "bash(echo)"]);
    // Nothing else wrote the list: no request to the allowlist route went out.
    expect(w.posts.every((post) => post.thread === w.thread.id)).toBe(true);
  });

  it("the server is away: nothing is on the list, and the answer sent again on reconnect still carries the entries", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));
    const before = await allowlist(w);

    w.net.fault = unreachable;
    here.chats.allowAlways(w.thread.id, card!, ["bash(echo)"]);
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);
    w.net.fault = undefined;
    expect(await allowlist(w)).toEqual(before);

    await here.reconnect();
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    await w.settled("idle");
    expect(w.answersBy(false).map((post) => [post.delivered, (post.body.answers as { approvals: unknown[] }).approvals])).toEqual([
      [false, [{ id: card, approved: true, always: ["bash(echo)"] }]],
      [true, [{ id: card, approved: true, always: ["bash(echo)"] }]],
    ]);
    expect(await allowlist(w)).toEqual([...before, "bash(echo)"]);
  });

  it("refused: the card is back up, and a plain 允许 on it afterwards allows nothing for good", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));
    const before = await allowlist(w);

    w.engine.state.unavailable = true;
    here.chats.allowAlways(w.thread.id, card!, ["bash(echo)"]);
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    await vi.waitFor(() => expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]), { timeout: 15_000 });
    await w.calm();

    w.engine.state.unavailable = false;
    here.chats.allowAlways(w.thread.id, card!);
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    await w.settled("idle");
    expect((w.answersBy(false).at(-1)!.body.answers as { approvals: unknown[] }).approvals).toEqual([{ id: card, approved: true }]);
  });
});

describe("an answer that did not get through", () => {
  it("the server is away: the card is unanswered again at once, and the answer goes out once when the connection returns", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    w.net.fault = unreachable;
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toEqual(["回答没有送到：连不上服务，恢复后自动重发"]), { timeout: 15_000 });

    // Nothing can be read, and still the client does not show what the server does not have.
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["approval-requested"]);
    await quiet();
    expect(w.answersBy(false)).toHaveLength(1);
    expect(here.errors).toHaveLength(1);

    w.net.fault = undefined;
    await here.reconnect();
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    await idle(here.chat);
    const stored = await w.settled("idle");

    expect(w.answersBy(false).map((post) => [post.delivered, post.body])).toEqual([
      [false, { answers: { messageId: stored.messages.at(-1)!.id, approvals: [{ id: card, approved: true }], outputs: [] } }],
      [true, { answers: { messageId: stored.messages.at(-1)!.id, approvals: [{ id: card, approved: true }], outputs: [] } }],
    ]);
    expect(states(here.chat.messages.at(-1))).toEqual(states(stored.messages.at(-1)));
    expect(states(stored.messages.at(-1))).toEqual(["output-available"]);
    expect(w.engine.seen).toHaveLength(2);
    expect(here.errors).toHaveLength(1);
    expect(here.chat.error).toBeUndefined();

    // Once: later reconnects have nothing left to send.
    await here.reconnect();
    await quiet();
    expect(w.answersBy(false)).toHaveLength(2);
  });

  it("only the request was dropped: the record is read, the card is still open there, and the answer goes out again right away", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    let dropped = 0;
    w.net.fault = ({ chatPost }) => (chatPost && dropped++ === 0 ? unreachable() : undefined);
    await here.chat.addToolApprovalResponse({ id: card!, approved: false });
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");

    expect(w.answersBy(false).map((post) => post.delivered)).toEqual([false, true]);
    expect(states(stored.messages.at(-1))).toEqual(["output-denied"]);
    expect(here.errors).toEqual(["回答没有送到：连不上服务，恢复后自动重发"]);
  });

  it("the remote gateway answers for a host that is away (502): the same as a dead connection", async () => {
    const w = await world();
    const desktop = w.client();
    const phone = w.client(REMOTE);
    await waitingOn(w, desktop, "[审批] 跑一下");
    await opened(w, phone);
    const [card] = approvalIds(phone.chat.messages.at(-1));

    w.net.fault = ({ remote }) => (remote ? gatewayDown() : undefined);
    await phone.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(phone.errors).toEqual(["回答没有送到：主机服务暂时不可用，恢复后自动重发"]), { timeout: 15_000 });
    expect(states(phone.chat.messages.at(-1))).toEqual(["approval-requested"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["approval-requested"]);

    w.net.fault = undefined;
    await phone.reconnect();
    await vi.waitFor(() => expect(JSON.stringify(phone.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    await w.settled("idle");
    expect(w.answersBy(true).map((post) => post.delivered)).toEqual([false, true]);
    expect(w.engine.seen).toHaveLength(2);
  });

  it("a question card's choices are sent again the same way", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[提问] 问一下", "awaiting-input");
    const [ask] = tools(here.chat.messages.at(-1));

    w.net.fault = unreachable;
    await here.chat.addToolOutput({ tool: "askUserQuestions" as never, toolCallId: ask!.toolCallId, output: { action: "answer", answers: ["蓝色"] } as never });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    expect(states(here.chat.messages.at(-1))).toEqual(["input-available"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["input-available"]);

    w.net.fault = undefined;
    await here.reconnect();
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("收到回答 蓝色"), { timeout: 15_000 });
    const stored = await w.settled("idle");

    expect(w.answersBy(false).map((post) => post.delivered)).toEqual([false, true]);
    expect(states(stored.messages.at(-1))).toEqual(["output-available"]);
    expect(JSON.stringify(w.engine.seen[1]?.at(-1))).toContain("蓝色");
  });

  it("the answer arrived and only the response was lost: the record already has it, and it is not sent twice", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    w.engine.hold();
    let lost = 0;
    w.net.lose = ({ chatPost }) => (chatPost && lost++ === 0 ? unreachable() : undefined);
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    await vi.waitFor(async () => expect((await w.record()).status).toBe("running"), { timeout: 15_000 });

    // The record is what it shows — answered, running — and the turn it joins is the one its own answer started.
    await vi.waitFor(() => expect(states(here.chat.messages.at(-1))).toEqual(["approval-responded"]), { timeout: 15_000 });
    w.engine.release();
    await here.reconnect();
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");
    await idle(here.chat);
    await quiet();

    expect(w.answersBy(false)).toHaveLength(1);
    expect(w.engine.seen).toHaveLength(2);
    expect(states(here.chat.messages.at(-1))).toEqual(states(stored.messages.at(-1)));
  });

  it("answered again while the server was away: the later answer is the one that goes out", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    w.net.fault = unreachable;
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    // The card is back, and this time the answer is 拒绝.
    await here.chat.addToolApprovalResponse({ id: card!, approved: false });
    await vi.waitFor(() => expect(here.errors).toHaveLength(2), { timeout: 15_000 });
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);

    w.net.fault = undefined;
    await here.reconnect();
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");

    expect(w.answersBy(false).map((post) => [post.delivered, (post.body.answers as { approvals: { approved: boolean }[] }).approvals[0]!.approved])).toEqual([
      [false, true],
      [false, false],
      [true, false],
    ]);
    expect(states(stored.messages.at(-1))).toEqual(["output-denied"]);
  });

  it("the answer sent again fails too: said, the card stays open, and there is no third try", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    // The task can be read, and the chat route alone keeps failing.
    w.net.fault = ({ chatPost }) => (chatPost ? unreachable() : undefined);
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toEqual(["回答没有送到：连不上服务，恢复后自动重发", "回答没有送到：连不上服务"]), { timeout: 15_000 });
    await idle(here.chat);
    await here.reconnect();
    await quiet();

    expect(w.answersBy(false).map((post) => post.delivered)).toEqual([false, false]);
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["approval-requested"]);
    expect(here.errors).toHaveLength(2);
  });
});

describe("the server crashes and is started again in place", () => {
  it("an engine whose open turn is all in the record: the card outlives the crash, and the answer lands once the page is back", async () => {
    const w = await world({ stateless: true });
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    w.crash();
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toEqual(["回答没有送到：连不上服务，恢复后自动重发"]), { timeout: 15_000 });
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);

    await w.restart();
    expect((await w.record()).status).toBe("awaiting-approval");
    await here.reconnect();
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");

    expect(w.answersBy(false).map((post) => post.delivered)).toEqual([false, true]);
    expect(states(stored.messages.at(-1))).toEqual(["output-available"]);
    expect(states(here.chat.messages.at(-1))).toEqual(states(stored.messages.at(-1)));
    expect(here.errors).toHaveLength(1);
  });

  it("an engine whose open turn died with the process: the restart closed the card, the answer is dropped, and the log says what the record does", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    w.crash();
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);

    await w.restart();
    const stored = await w.settled("interrupted");
    expect(states(stored.messages.at(-1))).not.toContain("approval-requested");
    await here.reconnect();
    await vi.waitFor(() => expect(states(here.chat.messages.at(-1))).toEqual(states(stored.messages.at(-1))), { timeout: 15_000 });
    await idle(here.chat);
    await quiet();

    // Not sent to a turn that is gone, and not a word more about it.
    expect(w.answersBy(false).map((post) => post.delivered)).toEqual([false]);
    expect(here.errors).toHaveLength(1);
    expect(here.chat.error).toBeUndefined();
    expect(w.engine.seen).toHaveLength(1);
    expect((await w.record()).updatedAt).toBe(stored.updatedAt);
  });
});

describe("the connection returns to a record that has moved on", () => {
  /** The phone answers into a dead network; `meanwhile` is what happens on the host before it is back. */
  async function phoneOffline(prompt = "[审批] 跑一下") {
    const w = await world();
    const desktop = w.client();
    const phone = w.client(REMOTE);
    await waitingOn(w, desktop, prompt);
    await opened(w, phone);
    const [card] = approvalIds(phone.chat.messages.at(-1));

    w.net.fault = ({ remote }) => (remote ? unreachable() : undefined);
    await phone.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(phone.errors).toHaveLength(1), { timeout: 15_000 });
    expect(states(phone.chat.messages.at(-1))).toEqual(["approval-requested"]);
    return { w, desktop, phone, card: card! };
  }

  /** Back online: the phone shows `stored`, and its old answer went nowhere and was not mentioned. */
  async function backOnline({ w, phone }: Awaited<ReturnType<typeof phoneOffline>>, stored: ThreadRecord) {
    w.net.fault = undefined;
    await phone.reconnect();
    await vi.waitFor(() => expect(phone.chat.messages.map((message) => [message.id, states(message)])).toEqual(stored.messages.map((message) => [message.id, states(message)])), { timeout: 15_000 });
    await idle(phone.chat);
    await quiet();
    expect(w.answersBy(true).map((post) => post.delivered)).toEqual([false]);
    expect(phone.errors).toHaveLength(1);
    expect(phone.chat.error).toBeUndefined();
    const after = await w.record();
    expect(after.messages).toEqual(stored.messages);
    expect(after.updatedAt).toBe(stored.updatedAt);
  }

  it("the desktop answered meanwhile (拒绝): the phone's 允许 is dropped and it shows the call was not run", async () => {
    const offline = await phoneOffline();
    const { w, desktop, card } = offline;

    await desktop.chat.addToolApprovalResponse({ id: card, approved: false });
    await vi.waitFor(() => expect(JSON.stringify(desktop.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");
    expect(states(stored.messages.at(-1))).toEqual(["output-denied"]);

    await backOnline(offline, stored);
    expect(w.engine.seen).toHaveLength(2);
  });

  it("the task was stopped meanwhile: the card is closed in the record, and the answer is dropped", async () => {
    const offline = await phoneOffline();
    const { w, desktop } = offline;

    await desktop.chats.stop(desktop.chat.id);
    const stored = await w.settled("interrupted");
    expect(states(stored.messages.at(-1))).not.toContain("approval-requested");

    await backOnline(offline, stored);
    expect(w.engine.seen).toHaveLength(1);
  });

  it("the turn went on to a new card meanwhile: the old answer is not given to it", async () => {
    const offline = await phoneOffline();
    const { w, desktop, card } = offline;

    await desktop.chat.addToolApprovalResponse({ id: card, approved: true });
    await vi.waitFor(() => expect(JSON.stringify(desktop.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    await w.settled("idle");
    await desktop.chats.send(desktop.chat.id, "[审批] 再跑一个");
    await idle(desktop.chat);
    const stored = await w.settled("awaiting-approval");
    expect(approvalIds(stored.messages.at(-1))).not.toContain(card);

    await backOnline(offline, stored);
    // The new card is open on the phone, as it is in the record.
    expect(states(offline.phone.chat.messages.at(-1))).toEqual(["approval-requested"]);
    expect((await w.record()).status).toBe("awaiting-approval");
  });
});

describe("two cards", () => {
  it("in one step: the request that carries both fails, both come back, and one request carries both again", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[双审批] 跑两个");
    const [first, second] = approvalIds(here.chat.messages.at(-1));
    expect([first, second].every((id) => id != null)).toBe(true);

    w.net.fault = unreachable;
    // The first answer waits for the second; the two go up together.
    await here.chat.addToolApprovalResponse({ id: first!, approved: true });
    await quiet();
    expect(w.answersBy(false)).toHaveLength(0);
    await here.chat.addToolApprovalResponse({ id: second!, approved: false });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });

    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested", "approval-requested"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["approval-requested", "approval-requested"]);

    w.net.fault = undefined;
    await here.reconnect();
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");

    const approvals = [{ id: first, approved: true }, { id: second, approved: false }];
    expect(w.answersBy(false).map((post) => [post.delivered, (post.body.answers as { approvals: unknown }).approvals])).toEqual([[false, approvals], [true, approvals]]);
    expect(states(stored.messages.at(-1))).toEqual(["output-available", "output-denied"]);
    expect(states(here.chat.messages.at(-1))).toEqual(states(stored.messages.at(-1)));
    expect(w.engine.seen).toHaveLength(2);
  });

  it("in one step, one of them answered again while the server was away: the lost answers are not sent over it", async () => {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[双审批] 跑两个");
    const [first, second] = approvalIds(here.chat.messages.at(-1));

    w.net.fault = unreachable;
    await here.chat.addToolApprovalResponse({ id: first!, approved: true });
    await here.chat.addToolApprovalResponse({ id: second!, approved: true });
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    // Both are back. The first gets a 拒绝 this time, and the second is left for later.
    await here.chat.addToolApprovalResponse({ id: first!, approved: false });

    w.net.fault = undefined;
    await here.reconnect();
    await w.calm();
    await quiet();
    // Nothing went out: the two 允许 are no longer what was said, and the step still waits for its second answer.
    expect(w.answersBy(false).map((post) => post.delivered)).toEqual([false]);
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-responded", "approval-requested"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["approval-requested", "approval-requested"]);

    await here.chat.addToolApprovalResponse({ id: second!, approved: true });
    await vi.waitFor(() => expect(JSON.stringify(here.chat.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    const stored = await w.settled("idle");
    expect(w.answersBy(false).at(-1)).toMatchObject({ delivered: true, body: { answers: { approvals: [{ id: first, approved: false }, { id: second, approved: true }] } } });
    expect(w.answersBy(false)).toHaveLength(2);
    expect(states(stored.messages.at(-1))).toEqual(["output-denied", "output-available"]);
    expect(here.errors).toHaveLength(1);
  });

  it("in two tasks: one answer fails and the other goes through, each task as its own record has it", async () => {
    const w = await world();
    const here = w.client();
    const second = await w.task("另一个");
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    // The first task's answer is on its way when the user moves to the second.
    let held: (() => void) | undefined;
    const arriving = new Promise<void>((resolve) => {
      held = resolve;
    });
    const fetched = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith(`/api/chat/${w.thread.id}`)) await arriving;
      return fetched(input, init);
    });
    let dropped = 0;
    w.net.fault = ({ chatPost, url }) => (chatPost && url.endsWith(w.thread.id) && dropped++ === 0 ? unreachable() : undefined);
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.chat.status).toBe("submitted"));

    here.chats.focus(second.id);
    const other = here.chats.get(second.id);
    await here.chats.whenReady(second.id);
    await here.chats.send(second.id, "[审批] 这边也跑");
    await idle(other);
    await w.settled("awaiting-approval", second.id);
    await here.sync();
    const [otherCard] = approvalIds(other.messages.at(-1));
    await other.addToolApprovalResponse({ id: otherCard!, approved: true });
    await vi.waitFor(() => expect(JSON.stringify(other.messages.at(-1))).toContain("续跑完成"), { timeout: 15_000 });
    await w.settled("idle", second.id);

    // Now the first one fails, with its task in the background.
    held?.();
    await vi.waitFor(() => expect(here.errors).toEqual(["「线上」的回答没有送到：连不上服务，恢复后自动重发"]), { timeout: 15_000 });
    // Its record could be read, the card was still open there, and it went out again — off screen as it is.
    const stored = await w.settled("idle");
    expect(w.answersBy(false).map((post) => post.delivered)).toEqual([false, true]);
    expect(states(stored.messages.at(-1))).toEqual(["output-available"]);
    expect(states((await w.record(second.id)).messages.at(-1))).toEqual(["output-available"]);
    expect(w.answersBy(false, second.id)).toHaveLength(1);
    expect(w.engine.seen).toHaveLength(4);

    // Back on the first task, the log is the record's.
    await here.sync();
    here.chats.focus(w.thread.id);
    await here.chats.whenReady(w.thread.id);
    await here.sync();
    await vi.waitFor(() => expect(states(here.chat.messages.at(-1))).toEqual(["output-available"]), { timeout: 15_000 });
    expect(here.errors).toHaveLength(1);
  });
});

describe("the task is in the background when its answer fails", () => {
  /** An answer on its way, and the user gone to the empty state before it lands on what `breakIt` broke. */
  async function leftBehind(breakIt: (w: World) => void) {
    const w = await world();
    const here = w.client();
    await waitingOn(w, here, "[审批] 跑一下");
    const [card] = approvalIds(here.chat.messages.at(-1));

    let held: (() => void) | undefined;
    const arriving = new Promise<void>((resolve) => {
      held = resolve;
    });
    const fetched = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && /\/api\/chat\/[^/]+$/.test(String(input))) await arriving;
      return fetched(input, init);
    });
    breakIt(w);
    await here.chat.addToolApprovalResponse({ id: card!, approved: true });
    await vi.waitFor(() => expect(here.chat.status).toBe("submitted"));
    here.chats.focus(null);
    await here.sync();
    held?.();
    await vi.waitFor(() => expect(here.errors).toHaveLength(1), { timeout: 15_000 });
    return { w, here, card: card! };
  }

  /** The task opened again: what the log shows once it has settled. */
  async function reopened({ w, here }: Awaited<ReturnType<typeof leftBehind>>) {
    await here.sync();
    here.chats.focus(w.thread.id);
    await here.chats.whenReady(w.thread.id);
    await here.sync();
    await idle(here.chat);
    return states(here.chat.messages.at(-1));
  }

  it("the server is away: said with the task's name, the card unanswered off screen, and sent again on reconnect without the task being opened", async () => {
    const left = await leftBehind((w) => {
      w.net.fault = unreachable;
    });
    const { w, here } = left;

    expect(here.errors).toEqual(["「线上」的回答没有送到：连不上服务，恢复后自动重发"]);
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["approval-requested"]);

    w.net.fault = undefined;
    await here.reconnect();
    const stored = await w.settled("idle");
    expect(w.answersBy(false).map((post) => post.delivered)).toEqual([false, true]);
    expect(states(stored.messages.at(-1))).toEqual(["output-available"]);
    expect(w.engine.seen).toHaveLength(2);

    // Opened again, it shows the record; nothing more is sent or said.
    await vi.waitFor(async () => expect(await reopened(left)).toEqual(["output-available"]), { timeout: 15_000 });
    await quiet();
    expect(w.answersBy(false)).toHaveLength(2);
    expect(here.errors).toHaveLength(1);
  });

  it("the server refused it: said with the task's name, and the card is open again when the task is", async () => {
    const left = await leftBehind((w) => {
      w.engine.state.unavailable = true;
    });
    const { w, here } = left;

    expect(here.errors).toEqual(["「线上」的回答没有送到：Claude Code 还没登录"]);
    expect(states(here.chat.messages.at(-1))).toEqual(["approval-requested"]);
    await here.reconnect();
    await quiet();
    expect(w.answersBy(false)).toHaveLength(1);

    expect(await reopened(left)).toEqual(["approval-requested"]);
    expect(states((await w.record()).messages.at(-1))).toEqual(["approval-requested"]);
    expect(here.chat.error).toBeUndefined();
    expect(here.errors).toHaveLength(1);
  });
});
