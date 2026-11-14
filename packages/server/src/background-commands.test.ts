import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackgroundCommands, type BackgroundCommands } from "@vgent/tools";
import { isToolUIPart, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type VgentApp } from "./app.js";
import { createEngineRegistry } from "./engines/registry.js";
import { createVgentEngineFactory } from "./engines/vgent.js";
import { createQueueStore } from "./queue.js";
import { createRunManager, type RunManager } from "./runs.js";
import { createProjectStore } from "./store/projects.js";
import { createSettingsStore } from "./store/settings.js";
import { createThreadStore, type ThreadStore } from "./store/threads.js";
import type { Project, ThreadRecord } from "./types.js";

/**
 * 后台命令 through the real run manager and the real in-house engine, with only
 * the model scripted. What is checked is the lifetime: a command a turn left
 * running is there for as long as the *logical* turn is — across an approval
 * and a question — and gone the moment that turn is over, however it ended.
 *
 * Every process group a test starts is recorded, and none may be left.
 */
const dirs: string[] = [];
const managers: RunManager[] = [];
const apps: VgentApp[] = [];
const pids: number[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether anything is left of a command: its pid is its process group. */
const groupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const gone = (pid: number) => until(`process group ${pid} to be gone`, () => !groupAlive(pid));

afterEach(async () => {
  await Promise.all(managers.splice(0).map((runs) => runs.stopAll()));
  await Promise.all(apps.splice(0).map((app) => app.shutdown()));
  const started = pids.splice(0);
  for (const pid of started) await gone(pid);
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })));
});

const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "vgent-background-"));
  dirs.push(dir);
  return dir;
};

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, reasoning: 0 },
  totalTokens: 2,
};

type Fixed = { tool: string; input: unknown } | { text: string } | { hang: "until-stopped" | "forever" } | { fail: string };
/** A step may read the request it answers — the pid and the log path are in an earlier tool result. */
type Step = Fixed | ((request: string) => Fixed);
type Call = { lane: "parent" | "child"; tools: string; toolNames: string[]; prompt: unknown[] };

const SUBAGENT = /You are Vgent's (exploration|coding) subagent/;

/** What `bash` returned for the background start in this request's history. */
const startedIn = (request: string): { id: string; pid: number; stdout: string } => {
  const found = /\\?"status\\?":\\?"started\\?",\\?"id\\?":\\?"(bg-[0-9a-f]+)\\?",\\?"pid\\?":(\d+).*?\\?"stdout\\?":\\?"([^"\\]+)/.exec(request);
  if (found == null) throw new Error(`no background start in the request: ${request.slice(-600)}`);
  return { id: found[1]!, pid: Number(found[2]), stdout: found[3]! };
};

function scripted() {
  const steps: Step[] = [];
  const calls: Call[] = [];
  let n = 0;
  const model = new MockLanguageModelV3({
    provider: "codex-subscription.responses",
    doGenerate: async () => ({
      content: [{ type: "text", text: "Summary." }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    }),
    doStream: async (options) => {
      const prompt = options.prompt as unknown[];
      const tools = (options.tools ?? []) as Array<{ name: string }>;
      calls.push({
        lane: SUBAGENT.test(JSON.stringify(prompt[0])) ? "child" : "parent",
        tools: JSON.stringify(tools),
        toolNames: tools.map((tool) => tool.name),
        prompt,
      });
      const index = n++;
      const scriptedStep = steps[index] ?? { text: "done" };
      const step = typeof scriptedStep === "function" ? scriptedStep(JSON.stringify(prompt)) : scriptedStep;
      if ("hang" in step) {
        await new Promise<never>((_, reject) => {
          // "forever" is an engine that ignores its abort signal.
          if (step.hang === "forever") return;
          const signal = options.abortSignal;
          const stop = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          if (signal?.aborted) stop();
          else signal?.addEventListener("abort", stop, { once: true });
        });
      }
      if ("fail" in step) throw new Error(step.fail);
      const id = `call-${index}`;
      const chunks =
        "text" in step
          ? [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id },
              { type: "text-delta", id, delta: step.text },
              { type: "text-end", id },
              { type: "finish", finishReason: { unified: "stop" }, usage },
            ]
          : [
              { type: "stream-start", warnings: [] },
              { type: "tool-call", toolCallId: id, toolName: (step as { tool: string }).tool, input: JSON.stringify((step as { input: unknown }).input) },
              { type: "finish", finishReason: { unified: "tool-calls" }, usage },
            ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk as never);
            controller.close();
          },
        }),
      };
    },
  });
  return {
    model,
    steps,
    calls,
    requests: () => n,
    /** The background start the model has been told about, for a turn still running: the record is only saved now and then. */
    started: () => startedIn(JSON.stringify(calls.at(-1)!.prompt)),
  };
}

/** Records every process group the registry starts, so `afterEach` can check none is left. */
function recording(inner: BackgroundCommands): BackgroundCommands {
  return {
    ...inner,
    scope: (owner) => {
      const scope = inner.scope(owner);
      return {
        ...scope,
        start: async (request) => {
          const info = await scope.start(request);
          pids.push(info.pid);
          return info;
        },
      };
    },
  };
}

const QUESTION = { tool: "askUserQuestions", input: { allowPartialAnswers: false, questions: [{ id: "q1", question: "继续吗？", options: [{ id: "yes", label: "继续" }] }] } };
const START = { tool: "bash", input: { command: "echo up; sleep 30", run_in_background: true } };
const LIST = { tool: "background", input: { action: "list" } };

interface FixtureOptions {
  runMode?: "allow-reads" | "allow-edits" | "allow-all";
  mode?: "plan";
  stopTimeoutMs?: number;
  /** Runs before a status write of the run manager's goes through, to land something in that window. */
  beforeStatus?: (status: string, threadId: string, runs: RunManager, threads: ThreadStore) => Promise<void>;
  /** Asked per `stream()` of the engine: true makes that one reject, the way a continuation that cannot start does. */
  failStream?: () => boolean;
}

async function fixture(options: FixtureOptions = {}) {
  const dataDir = await temp();
  const repoPath = await temp();
  execFileSync("git", ["init", "--quiet"], { cwd: repoPath });
  const threads = createThreadStore(dataDir);
  const projects = createProjectStore(dataDir);
  const settings = createSettingsStore(dataDir);
  const queue = createQueueStore(threads);
  await settings.update({ runMode: options.runMode ?? "allow-all" });
  const project = await projects.create({ repoPath });
  const thread = await threads.create({ projectId: project.id, engine: "vgent", ...(options.mode ? { mode: options.mode } : {}) });
  const script = scripted();
  const background = recording(createBackgroundCommands({ killGraceMs: 200 }));
  /** Each status the run manager wrote for the task, with how many commands were running at that moment. */
  const written: Array<[string, number]> = [];
  const watched: ThreadStore = {
    ...threads,
    update: async (...args: Parameters<ThreadStore["update"]>) => {
      const status = args[1].status;
      if (status != null) {
        await options.beforeStatus?.(status, args[0], runs, threads);
        written.push([status, background.running().length]);
      }
      return threads.update(...args);
    },
  };
  const factory = createVgentEngineFactory({ model: script.model });
  const runs: RunManager = createRunManager({
    threads: watched,
    projects,
    settings,
    dataDir,
    queue,
    background,
    ...(options.stopTimeoutMs != null ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
    registry: createEngineRegistry({
      vgent: {
        ...factory,
        create: async (ctx) => {
          const runner = await factory.create(ctx);
          return { ...runner, stream: (input) => (options.failStream?.() === true ? Promise.reject(new Error("the engine could not start")) : runner.stream(input)) };
        },
      },
    }),
  });
  managers.push(runs);

  const record = async () => (await threads.get(thread.id))!;

  /** Start a turn and leave it running: a new user message, or the history as given. */
  const begin = async (text: string | undefined, steps: Step[], messages?: UIMessage[]) => {
    script.steps.push(...steps);
    const stored = (await record()).messages;
    const input = messages ?? [...stored, { id: `u${stored.length}`, role: "user" as const, parts: [{ type: "text" as const, text: text! }] }];
    await runs.start(thread.id, input);
  };

  /** The turn has settled — over, or parked on the human — and its run has let go of the task. */
  const settled = async () => {
    await until("the turn to settle", async () => runs.stats().runs === 0 && (await record()).status !== "running");
    return record();
  };

  const turn = async (text: string | undefined, steps: Step[], messages?: UIMessage[]) => {
    await begin(text, steps, messages);
    return settled();
  };

  /** Answer what the parked turn is waiting for, and run its continuation. */
  const answer = async (steps: Step[]) => {
    const stored = (await record()).messages;
    const last = stored.at(-1)!;
    const answered = {
      ...last,
      parts: last.parts.map((part) => {
        if (!isToolUIPart(part)) return part;
        if (part.state === "approval-requested") return { ...part, state: "approval-responded", approval: { ...part.approval, approved: true } };
        if (part.state === "input-available") return { ...part, state: "output-available", output: { action: "answered", answers: { q1: { optionIds: ["yes"] } } } };
        return part;
      }),
    } as UIMessage;
    return turn(undefined, steps, [...stored.slice(0, -1), answered]);
  };

  return { dataDir, repoPath, threads, settings, thread, runs, script, background, written, record, begin, settled, turn, answer };
}

/** Every tool call of the last assistant message, as `[name, output]`. */
const outputsOf = (record: ThreadRecord): Array<[string, Record<string, unknown>]> =>
  record.messages
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.parts)
    .filter(isToolUIPart)
    .filter((part) => part.state === "output-available")
    .map((part) => [part.type.replace(/^tool-/, ""), part.output as Record<string, unknown>]);

const startedOf = (record: ThreadRecord): { id: string; pid: number; outputFiles: { stdout: string; stderr: string } } => {
  const found = outputsOf(record).find(([, output]) => output.status === "started");
  if (found == null) throw new Error(`no background command was started: ${JSON.stringify(record.messages.at(-1))}`);
  return found[1] as never;
};

/** Where a request stops repeating the one before it; empty when every request only appends. */
const prefixBreaks = (calls: Call[]): string[] => {
  const found: string[] = [];
  const parents = calls.filter((call) => call.lane === "parent");
  for (let i = 1; i < parents.length; i++) {
    const previous = parents[i - 1]!;
    const next = parents[i]!;
    if (previous.tools !== next.tools) found.push(`request ${i + 1}: tools changed`);
    for (let at = 0; at < previous.prompt.length; at++) {
      if (JSON.stringify(previous.prompt[at]) !== JSON.stringify(next.prompt[at])) {
        found.push(`request ${i + 1}: prompt[${at}] changed`);
        break;
      }
    }
  }
  return found;
};

describe("后台命令", () => {
  it("keeps running while the turn works on, can be read and listed, and is stopped when the turn is answered", { timeout: 30_000 }, async () => {
    const f = await fixture();
    const done = await f.turn("Start the server and check it.", [
      START,
      // A foreground command while it runs: it sees the process, and waits for its first line.
      (request) => {
        const { pid, stdout } = startedIn(request);
        return { tool: "bash", input: { command: `kill -0 ${pid} && until grep -q up ${JSON.stringify(stdout)}; do sleep 0.02; done; echo alive` } };
      },
      (request) => ({ tool: "read", input: { file_path: startedIn(request).stdout } }),
      LIST,
      { text: "It is up." },
    ]);
    expect(done.status).toBe("idle");
    const outputs = outputsOf(done);
    expect(outputs.map(([name]) => name)).toEqual(["bash", "bash", "read", "background"]);
    const started = startedOf(done);
    expect(started.id).toMatch(/^bg-/);
    expect(started.outputFiles.stdout.startsWith(join(f.dataDir, "outputs", f.thread.id))).toBe(true);
    expect(outputs[1]![1]).toMatchObject({ exitCode: 0 });
    expect(String(outputs[1]![1].stdout).trim()).toBe("alive");
    expect(String(outputs[2]![1].content)).toContain("up");
    expect(outputs[3]![1].commands).toMatchObject([{ id: started.id, pid: started.pid, status: "running", command: "echo up; sleep 30" }]);

    // The turn is over: nothing it started is — and was not when the task was written down as 空闲.
    expect(f.written).toEqual([
      ["running", 0],
      ["idle", 0],
    ]);
    await gone(started.pid);
    expect(f.runs.stats()).toEqual({ runs: 0, parked: 0, pendingStarts: 0, background: 0 });
    // Its log is still there to read.
    expect((await stat(started.outputFiles.stdout)).size).toBeGreaterThan(0);

    // The next turn starts with none, and the request still only grew at its end.
    const next = await f.turn("Anything running?", [LIST, { text: "Nothing." }]);
    expect(outputsOf(next).at(-1)![1]).toEqual({ commands: [] });
    expect(f.script.calls.length).toBe(7);
    expect(prefixBreaks(f.script.calls)).toEqual([]);
    // Nothing about a running process is in what the model is told up front.
    const instructions = JSON.stringify(f.script.calls.at(-1)!.prompt[0]);
    expect(instructions).not.toContain(started.id);
    expect(f.script.calls.at(-1)!.tools).not.toContain(started.id);
  });

  it("asks for a background start exactly as for the foreground command, and survives the pauses of the turn", { timeout: 30_000 }, async () => {
    const f = await fixture({ runMode: "allow-edits" });
    // `sleep` is not a read-only command: it parks on approval whether or not it is to run in the background.
    const asking = await f.turn("Start it, then touch a file.", [START]);
    expect(asking.status).toBe("awaiting-approval");
    const pending = asking.messages.at(-1)!.parts.find(isToolUIPart)!;
    expect(pending.state).toBe("approval-requested");
    expect(pending.input).toMatchObject({ run_in_background: true });
    expect(f.runs.stats()).toMatchObject({ parked: 1, background: 0 });

    // Approved: it starts. The next command parks the turn again — with the first one running.
    const parked = await f.answer([{ tool: "bash", input: { command: "touch marker" } }]);
    expect(parked.status).toBe("awaiting-approval");
    const started = startedOf(parked);
    expect(groupAlive(started.pid)).toBe(true);
    expect(f.runs.stats()).toMatchObject({ runs: 0, parked: 1, background: 1 });
    expect(f.written.at(-1)).toEqual(["awaiting-approval", 1]);
    // No turn is running, and the command still is.
    await sleep(150);
    expect(groupAlive(started.pid)).toBe(true);

    // The continuation finds it where the paused turn left it.
    const done = await f.answer([LIST, { text: "Touched." }]);
    expect(done.status).toBe("idle");
    expect((await stat(join(f.repoPath, "marker"))).isFile()).toBe(true);
    expect(outputsOf(done).at(-1)![1].commands).toMatchObject([{ id: started.id, status: "running" }]);
    await gone(started.pid);
    expect(f.runs.stats()).toEqual({ runs: 0, parked: 0, pendingStarts: 0, background: 0 });
    expect(prefixBreaks(f.script.calls)).toEqual([]);
  });

  it("survives a question and its answer", { timeout: 30_000 }, async () => {
    const f = await fixture();
    const waiting = await f.turn("Start it and ask me.", [START, QUESTION]);
    expect(waiting.status).toBe("awaiting-input");
    const started = startedOf(waiting);
    expect(groupAlive(started.pid)).toBe(true);
    expect(f.runs.stats()).toMatchObject({ parked: 1, background: 1 });

    const done = await f.answer([
      (request) => ({ tool: "background", input: { action: "stop", id: startedIn(request).id } }),
      { text: "Stopped it." },
    ]);
    expect(done.status).toBe("idle");
    // 128 + SIGTERM, reported by the continuation's own `stop`.
    expect(outputsOf(done).at(-1)![1].commands).toMatchObject([{ id: started.id, status: "exited", exitCode: 143 }]);
    await gone(started.pid);
  });

  it("is stopped when the user stops the turn", { timeout: 30_000 }, async () => {
    const f = await fixture();
    await f.begin("Start it and keep going.", [START, { hang: "until-stopped" }]);
    await until("the second request", () => f.script.requests() === 2);
    const started = f.script.started();
    expect(groupAlive(started.pid)).toBe(true);

    await f.runs.stop(f.thread.id);
    expect((await f.settled()).status).toBe("interrupted");
    await gone(started.pid);
    expect(f.runs.stats().background).toBe(0);
  });

  it("is stopped when a stop gives up on an engine that ignores it", { timeout: 30_000 }, async () => {
    const f = await fixture({ stopTimeoutMs: 150 });
    await f.begin("Start it and hang.", [START, { hang: "forever" }]);
    await until("the second request", () => f.script.requests() === 2);
    const started = f.script.started();

    await f.runs.stop(f.thread.id);
    await gone(started.pid);
    expect(f.runs.stats().background).toBe(0);
    expect((await f.record()).status).toBe("interrupted");
  });

  it("is stopped when the turn fails", { timeout: 30_000 }, async () => {
    const f = await fixture();
    const failed = await f.turn("Start it, then break.", [START, { fail: "the provider fell over" }]);
    expect(failed.status).toBe("error");
    expect(f.written.at(-1)).toEqual(["error", 0]);
    await gone(startedOf(failed).pid);
    expect(f.runs.stats().background).toBe(0);
  });

  it("is stopped when the continuation of a parked turn cannot start", { timeout: 30_000 }, async () => {
    let failing = false;
    const f = await fixture({ failStream: () => failing });
    const started = startedOf(await f.turn("Start it and ask me.", [START, QUESTION]));
    expect(groupAlive(started.pid)).toBe(true);

    // The answer arrives, and the engine throws before it streams anything.
    failing = true;
    const failed = await f.answer([]);
    expect(failed.status).toBe("error");
    expect(f.written.at(-1)).toEqual(["error", 0]);
    await gone(started.pid);
    expect(f.runs.stats().background).toBe(0);
  });

  it("is stopped by a 停止 that lands while the turn is being written down as parked", { timeout: 30_000 }, async () => {
    let stopping: Promise<void> | undefined;
    const f = await fixture({
      // The parked status is on its way to disk; 停止 gets in first and is waited for until it has written `interrupted`.
      beforeStatus: async (status, threadId, runs, threads) => {
        if (status !== "awaiting-input" || stopping != null) return;
        stopping = runs.stop(threadId);
        await until("停止 to land", async () => (await threads.get(threadId))?.status === "interrupted");
      },
    });
    await f.begin("Start it and ask me.", [START, QUESTION]);
    await until("the stop to be asked for", () => stopping != null);
    await stopping;
    await f.settled();
    // Nobody holds the turn any more — no parked engine — so nothing of it may be left either.
    expect(f.runs.stats()).toEqual({ runs: 0, parked: 0, pendingStarts: 0, background: 0 });
    await gone(f.script.started().pid);
  });

  it("is stopped when a turn parked on the human is stopped, or abandoned by a new message", { timeout: 30_000 }, async () => {
    const f = await fixture();
    const first = startedOf(await f.turn("Start it and ask me.", [START, QUESTION]));
    expect(groupAlive(first.pid)).toBe(true);
    await f.runs.stop(f.thread.id);
    await gone(first.pid);
    expect((await f.record()).status).toBe("interrupted");

    const again = await f.turn("Start it again and ask me.", [START, QUESTION]);
    const second = again.messages
      .at(-1)!
      .parts.filter(isToolUIPart)
      .map((part) => part.output as { status?: string; pid?: number } | undefined)
      .find((output) => output?.status === "started")!;
    expect(groupAlive(second.pid!)).toBe(true);
    // Not an answer: a new prompt. The parked turn is over, and the new one starts with nothing.
    const moved = await f.turn("Never mind. What is running?", [LIST, { text: "Nothing." }]);
    expect(moved.status).toBe("idle");
    expect(outputsOf(moved).at(-1)![1]).toEqual({ commands: [] });
    await gone(second.pid!);
    expect(f.runs.stats()).toEqual({ runs: 0, parked: 0, pendingStarts: 0, background: 0 });
  });

  it("is stopped by the shutdown, whether its turn is running or parked", { timeout: 30_000 }, async () => {
    const running = await fixture();
    await running.begin("Start it and keep going.", [START, { hang: "until-stopped" }]);
    await until("the second request", () => running.script.requests() === 2);
    const live = running.script.started();

    const parked = await fixture();
    const waiting = startedOf(await parked.turn("Start it and ask me.", [START, QUESTION]));
    expect(groupAlive(live.pid)).toBe(true);
    expect(groupAlive(waiting.pid)).toBe(true);

    await Promise.all([running.runs.stopAll(), parked.runs.stopAll()]);
    await gone(live.pid);
    await gone(waiting.pid);
    expect(running.runs.stats().background).toBe(0);
    expect(parked.runs.stats().background).toBe(0);
    // The stateless engine's question is kept for the next launch; what the turn left running is not.
    expect((await parked.record()).status).toBe("awaiting-input");
  });

  it("leaves nothing running under an archive, a delete or a reclaim", { timeout: 30_000 }, async () => {
    const f = await fixture();
    // Not something a turn can leave behind — which is the point of checking here too.
    const stray = await f.background.scope(f.thread.id).start({ command: "sleep 30", cwd: f.repoPath, outputDir: join(f.dataDir, "outputs", f.thread.id) });
    expect(groupAlive(stray.pid)).toBe(true);
    await f.runs.withIdleThread(f.thread.id, "归档", async () => {
      expect(groupAlive(stray.pid)).toBe(false);
    });
    expect(f.runs.stats().background).toBe(0);
  });

  it("is not offered to a 计划 turn or to a subagent", { timeout: 30_000 }, async () => {
    const plan = await fixture({ mode: "plan" });
    await plan.turn("Plan it.", [{ text: "1. Do it." }]);
    expect(plan.script.calls[0]!.toolNames).not.toContain("bash");
    expect(plan.script.calls[0]!.toolNames).not.toContain("background");
    expect(plan.script.calls[0]!.tools).not.toContain("run_in_background");

    const f = await fixture();
    await f.turn("Delegate it.", [
      { tool: "coder", input: { task: "Start a server in the background." } },
      // The child tries anyway: the parameter is not its to use, so the command just runs.
      { tool: "bash", input: { command: "echo child", run_in_background: true } },
      { text: "The child ran it in the foreground." },
      { text: "Delegated." },
    ]);
    const parent = f.script.calls.find((call) => call.lane === "parent")!;
    const child = f.script.calls.find((call) => call.lane === "child")!;
    expect(parent.toolNames).toEqual(expect.arrayContaining(["bash", "background"]));
    expect(parent.tools).toContain("run_in_background");
    expect(child.toolNames).toContain("bash");
    expect(child.toolNames).not.toContain("background");
    expect(child.tools).not.toContain("run_in_background");
    expect(f.runs.stats().background).toBe(0);
    const childSaw = JSON.stringify(f.script.calls.filter((call) => call.lane === "child").at(-1)!.prompt);
    expect(childSaw).toContain('"exitCode":0,"stdout":"child\\n"');
    expect(childSaw).not.toContain('"status":"started"');
  });
});

/** The same lifetime through the app's own routes: 删除, 归档 and a restart. */
describe("后台命令 · 任务的生命周期操作", () => {
  const TOKEN = "test-token-0123456789";
  const ORIGIN = "http://127.0.0.1:7412";

  const request = (app: VgentApp, path: string, init?: RequestInit) =>
    app.app.request(`${ORIGIN}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${TOKEN}`, ...(init?.body != null ? { "content-type": "application/json" } : {}) },
    });
  const send = (app: VgentApp, method: string, path: string, body: unknown) => request(app, path, { method, body: JSON.stringify(body) });
  const threadOf = async (app: VgentApp, id: string) => (await (await request(app, `/api/threads/${id}`)).json()) as ThreadRecord;

  const makeApp = (dataDir: string, script: ReturnType<typeof scripted>) => {
    const app = createApp({ dataDir, token: TOKEN, registry: createEngineRegistry({ vgent: createVgentEngineFactory({ model: script.model }) }) });
    apps.push(app);
    return app;
  };

  /** A task whose turn has started a background command and is parked on a question. */
  async function parkedTask(app: VgentApp, script: ReturnType<typeof scripted>, repoPath: string) {
    const project = (await (await send(app, "POST", "/api/projects", { repoPath })).json()) as Project;
    await send(app, "PUT", "/api/settings", { runMode: "allow-all" });
    const thread = (await (await send(app, "POST", "/api/threads", { projectId: project.id, title: "后台", engine: "vgent" })).json()) as ThreadRecord;
    script.steps.push(START, QUESTION);
    const response = await send(app, "POST", `/api/chat/${thread.id}`, { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Start it and ask me." }] }] });
    await response.text();
    await until("the turn to park", async () => (await threadOf(app, thread.id)).status === "awaiting-input");
    // The slot is released a tick after the status is written.
    await until("the run slot", async () => {
      const stream = await request(app, `/api/chat/${thread.id}/stream`);
      await stream.body?.cancel();
      return stream.status === 204;
    });
    const record = await threadOf(app, thread.id);
    const started = startedOf(record);
    pids.push(started.pid);
    return { thread, record, started };
  }

  it("归档 is refused while the turn is parked, and 删除 stops what it left running", { timeout: 30_000 }, async () => {
    const script = scripted();
    const app = makeApp(await temp(), script);
    const { thread, started } = await parkedTask(app, script, await temp());
    expect(groupAlive(started.pid)).toBe(true);

    // The turn is not over, so the task cannot be archived from under it — and the command is left alone.
    const archive = await send(app, "PATCH", `/api/threads/${thread.id}`, { archived: true });
    expect(archive.status).toBe(409);
    expect(groupAlive(started.pid)).toBe(true);

    expect((await request(app, `/api/threads/${thread.id}`, { method: "DELETE" })).status).toBe(204);
    await gone(started.pid);
  });

  it("归档 after 停止 finds nothing left running", { timeout: 30_000 }, async () => {
    const script = scripted();
    const app = makeApp(await temp(), script);
    const { thread, started } = await parkedTask(app, script, await temp());

    expect((await request(app, `/api/chat/${thread.id}/stop`, { method: "POST" })).status).toBeLessThan(300);
    await gone(started.pid);
    expect((await send(app, "PATCH", `/api/threads/${thread.id}`, { archived: true })).status).toBe(200);
  });

  it("a restart keeps the parked turn and none of its commands", { timeout: 30_000 }, async () => {
    const dataDir = await temp();
    const script = scripted();
    const first = makeApp(dataDir, script);
    const { thread, record, started } = await parkedTask(first, script, await temp());
    await first.shutdown();
    await gone(started.pid);

    // A new app over the same data: the question is still open, and answering it runs on.
    const next = scripted();
    next.steps.push(LIST, { text: "Nothing is running any more." });
    const second = makeApp(dataDir, next);
    expect((await threadOf(second, thread.id)).status).toBe("awaiting-input");
    const last = record.messages.at(-1)!;
    const answered = {
      ...last,
      parts: last.parts.map((part) =>
        isToolUIPart(part) && part.state === "input-available"
          ? { ...part, state: "output-available", output: { action: "answered", answers: { q1: { optionIds: ["yes"] } } } }
          : part,
      ),
    };
    await (await send(second, "POST", `/api/chat/${thread.id}`, { messages: [...record.messages.slice(0, -1), answered] })).text();
    await until("the continuation to finish", async () => (await threadOf(second, thread.id)).status === "idle");
    const done = await threadOf(second, thread.id);
    expect(outputsOf(done).at(-1)).toEqual(["background", { commands: [] }]);
  });
});
