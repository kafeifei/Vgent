import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type FauxProviderHandle,
  type Message,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { ModelMessage, TextStreamPart, ToolSet } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESTART_RESUME_TEXT } from "../restart.js";
import { silentLogger } from "../types.js";
import { createPiEngineFactory, type PiEngineFactoryOptions } from "./pi.js";
import { piToolInput } from "./pi-runner.js";
import type { EngineContext, EngineRunner } from "./registry.js";

type Part = TextStreamPart<ToolSet>;

/** The parts of one stream, and a way to wait for one while it is still running. */
function read(stream: ReadableStream<Part>) {
  const parts: Part[] = [];
  const watchers = new Set<() => void>();
  const done = (async () => {
    for await (const part of stream) {
      parts.push(part);
      for (const check of watchers) check();
    }
  })();
  // A stream that fails is asserted on through `done`; nothing else may trip over it.
  done.catch(() => {});
  const until = (test: (part: Part) => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (!parts.some(test)) return;
        watchers.delete(check);
        resolve();
      };
      watchers.add(check);
      check();
    });
  return { parts, done, until };
}

const textOf = (parts: readonly Part[]): string => parts.flatMap((part) => (part.type === "text-delta" ? [part.text] : [])).join("");
const typesOf = (parts: readonly Part[]): string[] => parts.map((part) => part.type);
const only = <T extends Part["type"]>(parts: readonly Part[], type: T) => parts.filter((part): part is Extract<Part, { type: T }> => part.type === type);
const userTexts = (messages: readonly Message[]): string[] =>
  messages.flatMap((message) => (message.role === "user" ? [typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")] : []));
const toolResults = (messages: readonly Message[]): string[] =>
  messages.flatMap((message) => (message.role === "toolResult" ? [message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")] : []));
/** The tools a request offers the model: what its system messages added and have not taken away since. */
const offeredTools = (messages: readonly Message[]): string[] => {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
  }
  return [...names].sort();
};
/** The prompt sections in effect for a request, by key. */
const promptSections = (messages: readonly Message[]): Record<string, string> => {
  const sections: Record<string, string> = {};
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const [key, text] of Object.entries(message.sections ?? {})) {
      if (text == null) delete sections[key];
      else sections[key] = text;
    }
  }
  return sections;
};

describe("Pi Durable 引擎", () => {
  let root: string;
  let repo: string;
  let faux: FauxProviderHandle;
  let harnesses: Harness[];
  const runners: EngineRunner[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "vgent-pi-"));
    repo = join(root, "repo");
    await mkdir(repo);
    faux = fauxProvider({ models: [{ id: "faux-1", reasoning: true }] });
    harnesses = [];
  });
  afterEach(async () => {
    for (const runner of runners.splice(0)) await runner.destroy().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const factory = (extra: Partial<PiEngineFactoryOptions> = {}) => {
    const models = createModels();
    models.setProvider(faux.provider);
    return createPiEngineFactory({ models: { models, model: { provider: faux.provider.id, modelId: "faux-1" } }, onHarness: (harness) => harnesses.push(harness), ...extra });
  };

  /** The context of one turn: the task's stored messages end in the user message that starts it. */
  const context = (messageId: string, extra: Partial<EngineContext> = {}): EngineContext & { steerApplied: ReturnType<typeof vi.fn> } =>
    ({
      thread: { id: "task-1", projectId: "p", messages: [{ id: messageId, role: "user", parts: [] }] },
      project: { id: "project-1", name: "fixture", repoPath: repo },
      projectPath: repo,
      dataDir: join(root, "data"),
      planMode: false,
      permissionMode: "allow-all",
      alwaysAllow: [],
      continuesTurn: false,
      takeSteers: async () => [],
      steerApplied: vi.fn(async () => {}),
      saveHarnessState: vi.fn(async () => {}),
      log: silentLogger,
      ...extra,
    }) as unknown as EngineContext & { steerApplied: ReturnType<typeof vi.fn> };

  const open = async (ctx: EngineContext, extra: Partial<PiEngineFactoryOptions> = {}): Promise<EngineRunner> => {
    const runner = await factory(extra).create(ctx);
    runners.push(runner);
    return runner;
  };

  const turn = async (runner: EngineRunner, messages: ModelMessage[], abortSignal = new AbortController().signal) =>
    read((await runner.stream({ messages, abortSignal })).stream);

  const say = (text: string): ModelMessage[] => [{ role: "user", content: text }];

  const bash = (command: string, id = "call-1") => fauxAssistantMessage([fauxText("Running it."), fauxToolCall("bash", { command }, { id })], { stopReason: "toolUse" });

  it("streams a plain answer, with its thinking and its usage, and keeps the session under the task's outputs", async () => {
    faux.setResponses([fauxAssistantMessage([fauxThinking("Let me think."), fauxText("Paris.")])]);
    const runner = await open(context("u1"));

    const { parts, done } = await turn(runner, say("Capital of France?"));
    await done;

    expect(typesOf(parts)).toEqual(["start", "reasoning-start", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-end", "finish-step", "finish"]);
    expect(textOf(parts)).toBe("Paris.");
    expect(only(parts, "reasoning-delta").map((part) => part.text).join("")).toBe("Let me think.");
    const [step] = only(parts, "finish-step");
    expect(step?.usage.outputTokens).toBeGreaterThan(0);
    // pi-ai keeps cache reads and writes out of its `input`; v7's input is the whole prompt.
    expect(step?.usage.inputTokens).toBe((step?.usage.inputTokenDetails.noCacheTokens ?? 0) + (step?.usage.inputTokenDetails.cacheReadTokens ?? 0) + (step?.usage.inputTokenDetails.cacheWriteTokens ?? 0));
    expect(only(parts, "finish")[0]?.totalUsage.outputTokens).toBe(step?.usage.outputTokens);
    expect(runner.hasUnfinishedTurn()).toBe(false);
    await runner.finish();
    expect(existsSync(join(root, "data", "outputs", "task-1", "pi-durable", "session.sqlite"))).toBe(true);
  });

  it("keeps the conversation across runners and does not answer a re-sent turn twice", async () => {
    faux.setResponses([fauxAssistantMessage("First answer."), (transcript) => fauxAssistantMessage(`Seen: ${userTexts(transcript.messages).join(" | ")}`)]);

    const first = await open(context("u1"));
    await (await turn(first, say("one"))).done;
    await first.finish();

    // The same turn again, as a retried request sends it: the stored answer, and no second model call.
    const again = await open(context("u1"));
    const replayed = await turn(again, say("one"));
    await replayed.done;
    await again.finish();
    expect(textOf(replayed.parts)).toBe("First answer.");
    expect(faux.state.callCount).toBe(1);

    const second = await open(context("u2"));
    const next = await turn(second, say("two"));
    await next.done;
    expect(textOf(next.parts)).toBe("Seen: one | two");
  });

  it("runs a message again when its first attempt ended without an answer", async () => {
    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 bad key" })]);
    const failed = await open(context("u1"));
    await expect((await turn(failed, say("hi"))).done).rejects.toThrow("model_error");
    await failed.finish();

    // The same message, sent again — from the queue, say: a new attempt, not the old failure handed back.
    faux.setResponses([(transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}`)]);
    const retried = await open(context("u1"));
    const { parts, done } = await turn(retried, say("hi"));
    await done;
    await retried.finish();
    expect(textOf(parts)).toBe("Users: hi | hi");

    // And once it is answered, a third send is that answer again.
    const again = await open(context("u1"));
    const replayed = await turn(again, say("hi"));
    await replayed.done;
    expect(textOf(replayed.parts)).toBe("Users: hi | hi");
    expect(faux.state.callCount).toBe(2);
  });

  it("runs a bash call and shows its input and result the way the in-house tool does", async () => {
    faux.setResponses([bash("echo hello"), (transcript) => fauxAssistantMessage(`It printed: ${toolResults(transcript.messages).join("").trim()}`)]);
    const runner = await open(context("u1"));

    const { parts, done } = await turn(runner, say("run echo hello"));
    await done;

    expect(typesOf(parts.filter((part) => !(part.type === "tool-result" && part.preliminary === true)))).toEqual([
      "start",
      "text-start", "text-delta", "text-end",
      "tool-input-start", "tool-input-delta", "tool-input-end", "tool-call",
      "finish-step",
      "tool-result",
      "text-start", "text-delta", "text-end",
      "finish-step",
      "finish",
    ]);
    expect(only(parts, "tool-call")[0]).toMatchObject({ toolCallId: "call-1", toolName: "bash", input: { command: "echo hello" }, dynamic: true, providerExecuted: true });
    const result = only(parts, "tool-result").find((part) => part.preliminary !== true);
    expect(result).toMatchObject({ toolCallId: "call-1", toolName: "bash", output: { exitCode: 0, stdout: "hello\n", stderr: "" } });
    expect(only(parts, "finish-step").map((part) => part.finishReason)).toEqual(["tool-calls", "stop"]);
    expect(textOf(parts)).toBe("Running it.It printed: hello");
    const total = only(parts, "finish")[0]?.totalUsage.outputTokens;
    expect(total).toBe(only(parts, "finish-step").reduce((sum, part) => sum + (part.usage.outputTokens ?? 0), 0));
  });

  it("runs commands without the server's own environment", async () => {
    vi.stubEnv("VGENT_PI_TEST_SECRET", "leaked");
    faux.setResponses([bash('echo "secret=[$VGENT_PI_TEST_SECRET] home=[$HOME]"; pwd'), fauxAssistantMessage("Done.")]);
    const runner = await open(context("u1"));

    const { parts, done } = await turn(runner, say("go"));
    await done;
    vi.unstubAllEnvs();

    const output = only(parts, "tool-result").find((part) => part.preliminary !== true)?.output as { stdout: string };
    // `PATH`, `HOME` and `LANG` only, as the in-house `bash` passes on; and the task's directory to run in.
    expect(output.stdout).toContain("secret=[]");
    expect(output.stdout).toContain(`home=[${process.env.HOME ?? ""}]`);
    expect(output.stdout.trim().split("\n").at(-1)).toMatch(/repo$/);
  });

  it("reports a command that exits non-zero as a result with its exit code, and a tool that fails as an error", async () => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo oops; exit 3" }, { id: "call-1" }), fauxToolCall("read", { path: "missing.txt" }, { id: "call-2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Both failed."),
    ]);
    const runner = await open(context("u1"));

    const { parts, done } = await turn(runner, say("go"));
    await done;

    expect(only(parts, "tool-result").find((part) => part.preliminary !== true)).toMatchObject({ toolCallId: "call-1", output: { exitCode: 3, stdout: "oops\n" } });
    expect(only(parts, "tool-call")[1]).toMatchObject({ toolName: "read", input: { file_path: "missing.txt" } });
    const [error] = only(parts, "tool-error");
    expect(error).toMatchObject({ toolCallId: "call-2", toolName: "read", input: { file_path: "missing.txt" } });
    expect(String(error?.error)).not.toBe("");
  });

  it("hands the model an image `read` opened, converted to a format providers take", async () => {
    // A 2×2 24-bit BMP: a format no provider takes inline, so only an image processor gets it to the model.
    const row = 8;
    const bmp = Buffer.alloc(54 + row * 2, 200);
    bmp.fill(0, 0, 54);
    bmp.write("BM", 0);
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(2, 18);
    bmp.writeInt32LE(2, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(row * 2, 34);
    await writeFile(join(repo, "pixel.bmp"), bmp);
    await writeFile(join(repo, "broken.gif"), Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(40, 7)]));
    let seen: Message[] = [];
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "pixel.bmp" }, { id: "call-1" }), fauxToolCall("read", { path: "broken.gif" }, { id: "call-2" })], { stopReason: "toolUse" }),
      (transcript) => {
        seen = [...transcript.messages];
        return fauxAssistantMessage("A grey square.");
      },
    ]);
    const runner = await open(context("u1"));

    const { parts, done } = await turn(runner, say("what is in pixel.bmp?"));
    await done;

    const results = seen.filter((message) => message.role === "toolResult");
    const image = results.find((message) => message.toolCallId === "call-1")?.content.find((part) => part.type === "image");
    expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from((image as { data: string }).data, "base64").subarray(1, 4).toString()).toBe("PNG");
    // The card says an image was read and what was done to it; the pixels are the model's.
    const shown = only(parts, "tool-result").find((part) => part.toolCallId === "call-1");
    expect(shown).toMatchObject({ toolName: "read", input: { file_path: "pixel.bmp" }, output: { content: "[图片 image/png]" } });
    expect((shown?.output as { notes?: string[] }).notes?.join(" ")).toContain("Converted from image/bmp to image/png");
    // A file that only claims to be an image is an error the model reads, not a turn that fails.
    expect(String(only(parts, "tool-error").find((part) => part.toolCallId === "call-2")?.error)).toContain("cannot be prepared");
    expect(textOf(parts)).toBe("A grey square.");
  });

  it("spells Pi's tool arguments the way the in-house tools do", () => {
    expect(piToolInput("read", { path: "a.ts", offset: 3 })).toEqual({ file_path: "a.ts", offset: 3 });
    expect(piToolInput("write", { path: "a.ts", content: "x" })).toEqual({ file_path: "a.ts", content: "x" });
    expect(piToolInput("edit", { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] })).toEqual({ file_path: "a.ts", old_string: "a", new_string: "b" });
    expect(piToolInput("edit", { path: "a.ts", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }] })).toEqual({
      file_path: "a.ts",
      edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }],
    });
    expect(piToolInput("bash", { command: "ls", timeout: 5 })).toEqual({ command: "ls", timeout_ms: 5000 });
  });

  it("asks before a command under 请求批准, parks the turn, and runs the command once it is approved", async () => {
    faux.setResponses([bash("echo approved > out.txt"), fauxAssistantMessage("Written.")]);
    const runner = await open(context("u1", { permissionMode: "allow-reads" }));

    const asked = await turn(runner, say("write the file"));
    await asked.done;

    expect(typesOf(asked.parts).slice(-2)).toEqual(["finish-step", "tool-approval-request"]);
    const request = only(asked.parts, "tool-approval-request")[0]!;
    expect(request.toolCall).toMatchObject({ toolCallId: "call-1", toolName: "bash", input: { command: "echo approved > out.txt" } });
    // Parked, not finished: the runner stays alive for the answer and nothing has run.
    expect(runner.hasUnfinishedTurn()).toBe(true);
    expect(existsSync(join(repo, "out.txt"))).toBe(false);

    const resumed = await turn(runner, [...say("write the file"), { role: "tool", content: [{ type: "tool-approval-response", approvalId: request.approvalId, approved: true }] }]);
    await resumed.done;

    expect(typesOf(resumed.parts)).toEqual(["start", "tool-approval-response", "tool-result", "text-start", "text-delta", "text-end", "finish-step", "finish"]);
    expect(only(resumed.parts, "tool-approval-response")[0]).toMatchObject({ approvalId: request.approvalId, approved: true });
    expect(await readFile(join(repo, "out.txt"), "utf8")).toBe("approved\n");
    expect(textOf(resumed.parts)).toBe("Written.");
    expect(runner.hasUnfinishedTurn()).toBe(false);
  });

  it("asks for the calls of one round together, and stays parked until each card is answered", async () => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo one > one.txt" }, { id: "call-1" }), fauxToolCall("bash", { command: "echo two > two.txt" }, { id: "call-2" })], { stopReason: "toolUse" }),
      (transcript) => fauxAssistantMessage(`Results: ${toolResults(transcript.messages).length}`),
    ]);
    const runner = await open(context("u1", { permissionMode: "allow-reads" }));
    const answer = (approvalId: string, approved: boolean): ModelMessage[] => [...say("go"), { role: "tool", content: [{ type: "tool-approval-response", approvalId, approved }] }];

    const asked = await turn(runner, say("go"));
    await asked.done;
    const requests = only(asked.parts, "tool-approval-request");
    expect(requests.map((request) => request.toolCall.toolCallId)).toEqual(["call-1", "call-2"]);

    // One card answered: its command runs, and the turn parks again on the other.
    const first = await turn(runner, answer(requests[0]!.approvalId, true));
    await first.done;
    expect(only(first.parts, "tool-result").filter((part) => part.preliminary !== true).map((part) => part.toolCallId)).toEqual(["call-1"]);
    expect(only(first.parts, "finish")).toEqual([]);
    expect(runner.hasUnfinishedTurn()).toBe(true);
    expect(existsSync(join(repo, "one.txt"))).toBe(true);

    const second = await turn(runner, answer(requests[1]!.approvalId, false));
    await second.done;
    expect(only(second.parts, "tool-output-denied").map((part) => part.toolCallId)).toEqual(["call-2"]);
    expect(textOf(second.parts)).toBe("Results: 2");
    expect(existsSync(join(repo, "two.txt"))).toBe(false);
    expect(runner.hasUnfinishedTurn()).toBe(false);
  });

  it("hands a denied call to the model as blocked and lets the run go on", async () => {
    faux.setResponses([bash("echo denied > out.txt"), (transcript) => fauxAssistantMessage(`Result: ${toolResults(transcript.messages).join("")}`)]);
    const runner = await open(context("u1", { permissionMode: "allow-reads" }));

    const asked = await turn(runner, say("write the file"));
    await asked.done;
    const request = only(asked.parts, "tool-approval-request")[0]!;
    const resumed = await turn(runner, [...say("write the file"), { role: "tool", content: [{ type: "tool-approval-response", approvalId: request.approvalId, approved: false, reason: "not now" }] }]);
    await resumed.done;

    expect(typesOf(resumed.parts)).toEqual(["start", "tool-approval-response", "tool-output-denied", "text-start", "text-delta", "text-end", "finish-step", "finish"]);
    expect(only(resumed.parts, "tool-output-denied")[0]).toMatchObject({ toolCallId: "call-1", toolName: "bash" });
    expect(existsSync(join(repo, "out.txt"))).toBe(false);
    // What the model was given back: a blocked call, with the user's reason.
    expect(textOf(resumed.parts)).toContain("Tool call blocked");
    expect(textOf(resumed.parts)).toContain("not now");
  });

  it("runs an allowlisted command without asking under 请求批准, reading the list as it stands", async () => {
    faux.setResponses([bash("echo listed"), fauxAssistantMessage("Done.")]);
    const currentAllowlist = vi.fn(async () => ["bash(echo)"]);
    const runner = await open(context("u1", { permissionMode: "allow-reads", alwaysAllow: [], currentAllowlist }));

    const { parts, done } = await turn(runner, say("go"));
    await done;

    expect(only(parts, "tool-approval-request")).toEqual([]);
    expect(only(parts, "tool-result").find((part) => part.preliminary !== true)).toMatchObject({ output: { exitCode: 0, stdout: "listed\n" } });
    expect(currentAllowlist).toHaveBeenCalled();
  });

  it("lets an edit inside the working directory through under 逐项批准 and asks for one outside it", async () => {
    await writeFile(join(repo, "a.txt"), "one\n");
    const outside = join(root, "outside.txt");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] }, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("write", { path: outside, content: "x" }, { id: "call-2" })], { stopReason: "toolUse" }),
    ]);
    const runner = await open(context("u1", { permissionMode: "allow-edits" }));

    const { parts, done } = await turn(runner, say("edit"));
    await done;

    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("two\n");
    const edited = only(parts, "tool-result")[0];
    expect(edited).toMatchObject({ toolCallId: "call-1", toolName: "edit", input: { file_path: "a.txt", old_string: "one", new_string: "two" } });
    expect((edited?.output as { diff?: string }).diff).toContain("+two");
    expect(only(parts, "tool-approval-request")[0]?.toolCall).toMatchObject({ toolCallId: "call-2", toolName: "write", input: { file_path: outside } });
    expect(existsSync(outside)).toBe(false);
    expect(runner.hasUnfinishedTurn()).toBe(true);
  });

  it("takes a message sent mid-turn into the running turn and reports when it was placed", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const calling = new Promise<void>((resolve) => {
      faux.setResponses([
        async () => {
          resolve();
          await held;
          return bash("echo one");
        },
        (transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}`),
      ]);
    });
    const ctx = context("u1");
    const runner = await open(ctx);

    const { parts, done } = await turn(runner, say("start"));
    await calling;
    await runner.steer!("also say hi", "steer-1");
    release();
    await done;

    // Placed after the tool round, in the same run: one answer covers both.
    expect(textOf(parts)).toBe("Running it.Users: start | also say hi");
    expect(ctx.steerApplied).toHaveBeenCalledWith("steer-1");
    expect(faux.state.callCount).toBe(2);
    await expect(runner.steer!("too late", "steer-2")).rejects.toThrow();
  });

  it("stops the run on abort, ends the stream, and leaves the session ready for the next turn", async () => {
    faux.setResponses([bash("echo started; sleep 30"), fauxAssistantMessage("never")]);
    const runner = await open(context("u1"));
    const abort = new AbortController();

    const { parts, done, until } = await turn(runner, say("sleep"), abort.signal);
    await until((part) => part.type === "tool-result" && part.preliminary === true);
    const startedAt = Date.now();
    abort.abort();
    await done;

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(only(parts, "finish")).toEqual([]);
    expect(runner.hasUnfinishedTurn()).toBe(false);
    await runner.finish();

    faux.setResponses([fauxAssistantMessage("Back.")]);
    const next = await open(context("u2"));
    const after = await turn(next, say("still there?"));
    await after.done;
    expect(textOf(after.parts)).toBe("Back.");
  });

  it("surfaces a run that failed as a stream error naming the reason and the detail", async () => {
    // Not an error Pi retries: the run ends on the first attempt.
    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 bad key" })]);
    const runner = await open(context("u1"));

    const { done } = await turn(runner, say("hi"));

    await expect(done).rejects.toThrow("Pi Durable 这一轮没有完成：模型请求失败（model_error）：401 bad key");
    expect(runner.hasUnfinishedTurn()).toBe(false);
  });

  describe("a run the last process died under", () => {
    /** Starts a turn whose command is still running, then closes the session under it the way a dying process leaves it. */
    const die = async () => {
      const runner = await open(context("u1"));
      const first = await turn(runner, say("run the long command"));
      await first.until((part) => part.type === "tool-result" && part.preliminary === true);
      await harnesses[0]!.close(BACKGROUND_CONTEXT);
      await first.done.catch(() => {});
      return first;
    };

    it("is picked up by the automatic restart message without submitting anything", async () => {
      faux.setResponses([bash("echo started; sleep 30"), (transcript) => fauxAssistantMessage(`Recovered with users: ${userTexts(transcript.messages).join(" | ")}; tool said: ${toolResults(transcript.messages).join("")}`)]);
      const first = await die();
      expect(only(first.parts, "finish")).toEqual([]);

      const runner = await open(context("restart-1"));
      const { parts, done } = await turn(runner, say(`${RESTART_RESUME_TEXT}\n\n这是服务意外退出后的自动续接。`));
      await done;

      // The interrupted call is announced again for this message, with what became of it; then the run goes on.
      expect(typesOf(parts)).toEqual(["start", "tool-input-start", "tool-input-delta", "tool-input-end", "tool-call", "tool-error", "text-start", "text-delta", "text-end", "finish-step", "finish"]);
      expect(only(parts, "tool-call")[0]).toMatchObject({ toolCallId: "call-1", toolName: "bash", input: { command: "echo started; sleep 30" } });
      expect(String(only(parts, "tool-error")[0]?.error)).toContain("interrupted");
      // One user message in the whole transcript: the restart text never became an input.
      expect(textOf(parts)).toContain("Recovered with users: run the long command;");
      expect(textOf(parts)).toContain("started");
      expect(faux.state.callCount).toBe(2);
      expect(runner.hasUnfinishedTurn()).toBe(false);
    });

    it("takes what the user says next as a steer into the resumed run", async () => {
      faux.setResponses([bash("echo started; sleep 30"), (transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}`)]);
      await die();

      const ctx = context("u2");
      const runner = await open(ctx);
      const { parts, done } = await turn(runner, say("what happened?"));
      await done;

      expect(only(parts, "tool-error")).toHaveLength(1);
      expect(textOf(parts)).toBe("Users: run the long command | what happened?");
      expect(faux.state.callCount).toBe(2);
    });

    it("continues a run that had already ended in a failure, again without a new input", async () => {
      faux.setResponses([bash("echo started; sleep 30")]);
      const runner = await open(context("u1"));
      const abort = new AbortController();
      const first = await turn(runner, say("run the long command"), abort.signal);
      await first.until((part) => part.type === "tool-result" && part.preliminary === true);
      // A graceful shutdown stops the turn before the process goes: the run ends aborted, in storage.
      abort.abort();
      await first.done;
      await runner.finish();

      faux.setResponses([(transcript) => fauxAssistantMessage(`Continued with users: ${userTexts(transcript.messages).join(" | ")}`)]);
      const next = await open(context("restart-1"));
      const { parts, done } = await turn(next, say(RESTART_RESUME_TEXT));
      await done;

      expect(textOf(parts)).toBe("Continued with users: run the long command");
    });
  });

  describe("向用户提问", () => {
    const QUESTIONS = {
      allowPartialAnswers: false,
      questions: [{ id: "db", question: "用哪个数据库？", header: "数据库", options: [{ id: "pg", label: "Postgres" }, { id: "sqlite", label: "SQLite", description: "单文件" }], allowFreeForm: { secret: false } }],
    };
    const ask = (id = "call-1") => fauxAssistantMessage([fauxText("需要你定一下。"), fauxToolCall("askUserQuestions", QUESTIONS, { id })], { stopReason: "toolUse" });
    const ANSWER = { action: "answered", answers: { db: { optionIds: ["sqlite"] } } };
    /** What the workbench sends once the card is filled in: the call's output, as a tool message. */
    const answered = (first: string, toolCallId = "call-1", output: unknown = ANSWER): ModelMessage[] => [
      ...say(first),
      { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "askUserQuestions", output: { type: "json", value: output as never } }] },
    ];

    it("puts the question to the user as a call that is theirs to answer, parks, and goes on in the same run with the answer", async () => {
      faux.setResponses([ask(), (transcript) => fauxAssistantMessage(`Got: ${toolResults(transcript.messages).join("")}`)]);
      // Asking is not something to approve, under any mode.
      const runner = await open(context("u1", { permissionMode: "allow-reads" }));

      const asked = await turn(runner, say("建表"));
      await asked.done;

      expect(typesOf(asked.parts)).toEqual(["start", "text-start", "text-delta", "text-end", "tool-input-start", "tool-input-delta", "tool-input-end", "tool-call", "finish-step"]);
      const [call] = only(asked.parts, "tool-call");
      expect(call).toMatchObject({ toolCallId: "call-1", toolName: "askUserQuestions", dynamic: true, input: QUESTIONS });
      // The card is drawn for a call the engine does not run itself.
      expect(call).not.toHaveProperty("providerExecuted");
      expect(only(asked.parts, "tool-approval-request")).toEqual([]);
      // Parked, not finished: nothing was asked of the model meanwhile.
      expect(runner.hasUnfinishedTurn()).toBe(true);
      expect(faux.state.callCount).toBe(1);

      const resumed = await turn(runner, answered("建表"));
      await resumed.done;

      // The card already holds the answer, so the call's result is not shown again; the run just goes on.
      expect(typesOf(resumed.parts)).toEqual(["start", "text-start", "text-delta", "text-end", "finish-step", "finish"]);
      expect(textOf(resumed.parts)).toBe(`Got: ${JSON.stringify(ANSWER)}`);
      expect(runner.hasUnfinishedTurn()).toBe(false);
      expect(faux.state.callCount).toBe(2);
    });

    it("stays parked on an approval of the same round after the question is answered", async () => {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("askUserQuestions", QUESTIONS, { id: "call-1" }), fauxToolCall("bash", { command: "echo made > made.txt" }, { id: "call-2" })], { stopReason: "toolUse" }),
        (transcript) => fauxAssistantMessage(`Results: ${toolResults(transcript.messages).length}`),
      ]);
      const runner = await open(context("u1", { permissionMode: "allow-reads" }));

      const asked = await turn(runner, say("go"));
      await asked.done;
      const [request] = only(asked.parts, "tool-approval-request");
      expect(request?.toolCall.toolCallId).toBe("call-2");
      expect(only(asked.parts, "tool-call").map((part) => part.toolName)).toEqual(["askUserQuestions", "bash"]);

      const first = await turn(runner, answered("go"));
      await first.done;
      expect(only(first.parts, "finish")).toEqual([]);
      expect(runner.hasUnfinishedTurn()).toBe(true);
      expect(existsSync(join(repo, "made.txt"))).toBe(false);

      const second = await turn(runner, [...say("go"), { role: "tool", content: [{ type: "tool-approval-response", approvalId: request!.approvalId, approved: true }] }]);
      await second.done;
      expect(textOf(second.parts)).toBe("Results: 2");
      expect(await readFile(join(repo, "made.txt"), "utf8")).toBe("made\n");
      expect(runner.hasUnfinishedTurn()).toBe(false);
    });

    it("closes the card with the reason when the question cannot be asked as written, and does not park", async () => {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("askUserQuestions", { allowPartialAnswers: false, questions: [] }, { id: "call-1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("I will decide myself."),
      ]);
      const runner = await open(context("u1"));

      const { parts, done } = await turn(runner, say("go"));
      await done;

      const [error] = only(parts, "tool-error");
      expect(error).toMatchObject({ toolCallId: "call-1", toolName: "askUserQuestions" });
      expect(error).not.toHaveProperty("providerExecuted");
      expect(String(error?.error)).not.toBe("");
      expect(textOf(parts)).toBe("I will decide myself.");
      expect(runner.hasUnfinishedTurn()).toBe(false);
    });

    it("ends the wait when the turn is stopped unanswered, and tells the model so in the next turn", async () => {
      faux.setResponses([ask()]);
      const runner = await open(context("u1"));
      const asked = await turn(runner, say("建表"));
      await asked.done;
      expect(runner.hasUnfinishedTurn()).toBe(true);

      // 停止 on a parked turn, or a new message in its place: the run manager tears the runner down.
      const startedAt = Date.now();
      await runner.destroy();
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(runner.hasUnfinishedTurn()).toBe(false);

      faux.setResponses([(transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}; question: ${toolResults(transcript.messages).join("")}`)]);
      const next = await open(context("u2"));
      const after = await turn(next, say("用 SQLite"));
      await after.done;
      expect(textOf(after.parts)).toContain("Users: 建表 | 用 SQLite");
      expect(textOf(after.parts)).toContain("aborted");
      expect(only(after.parts, "tool-call")).toEqual([]);
      expect(next.hasUnfinishedTurn()).toBe(false);
    });

    it("does not hang after a restart: the unanswered question comes back as interrupted and the run goes on", async () => {
      faux.setResponses([ask(), (transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}; question: ${toolResults(transcript.messages).join("")}`)]);
      const runner = await open(context("u1"));
      const asked = await turn(runner, say("建表"));
      await asked.done;
      // The process dies with the question open.
      await harnesses[0]!.close(BACKGROUND_CONTEXT);

      // An answer to the old card finds nobody waiting, and says so instead of starting anything.
      const late = await open(context("u1"));
      await expect(late.stream({ messages: answered("建表"), abortSignal: new AbortController().signal })).rejects.toThrow("服务重启后未能恢复这一轮");

      const next = await open(context("u2"));
      const { parts, done } = await turn(next, say("用 SQLite"));
      await done;

      // The old call is closed in this turn's message, with what became of it, and is not asked again.
      expect(only(parts, "tool-error")[0]).toMatchObject({ toolCallId: "call-1", toolName: "askUserQuestions" });
      expect(String(only(parts, "tool-error")[0]?.error)).toContain("interrupted");
      expect(textOf(parts)).toContain("Users: 建表 | 用 SQLite");
      expect(next.hasUnfinishedTurn()).toBe(false);
      expect(faux.state.callCount).toBe(2);
    });
  });

  describe("计划模式", () => {
    const plan = (messageId: string, extra: Partial<EngineContext> = {}) => context(messageId, { planMode: true, ...extra });

    beforeEach(async () => {
      await mkdir(join(repo, "src"));
      await writeFile(join(repo, "src", "port.ts"), "export const PORT = 3000;\n");
    });

    it("looks and searches, cannot write or run anything even under 完全访问, and ends on the plan", async () => {
      let tools: string[] = [];
      let sections: Record<string, string> = {};
      let results: string[] = [];
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("glob", { pattern: "**/*.ts" }, { id: "call-1" }), fauxToolCall("grep", { pattern: "PORT" }, { id: "call-2" }), fauxToolCall("read", { path: "src/port.ts" }, { id: "call-3" })],
          { stopReason: "toolUse" },
        ),
        // The model goes for the change anyway, with every tool an Agent turn would have given it.
        fauxAssistantMessage(
          [
            fauxToolCall("write", { path: "out.txt", content: "written" }, { id: "call-4" }),
            fauxToolCall("bash", { command: "echo ran > ran.txt" }, { id: "call-5" }),
            fauxToolCall("edit", { path: "src/port.ts", edits: [{ oldText: "3000", newText: "8080" }] }, { id: "call-6" }),
          ],
          { stopReason: "toolUse" },
        ),
        (transcript) => {
          tools = offeredTools(transcript.messages);
          sections = promptSections(transcript.messages);
          results = toolResults(transcript.messages);
          return fauxAssistantMessage("## 计划\n1. 从环境变量读 PORT。");
        },
      ]);
      const runner = await open(plan("u1", { permissionMode: "allow-all" }));

      const { parts, done } = await turn(runner, say("让端口可配置"));
      await done;

      // What the model was offered, and told.
      expect(tools).toEqual(["askUserQuestions", "glob", "grep", "read"]);
      expect(sections["plan-mode"]).toContain("Plan mode. This turn is read-only");
      expect(sections["plan-mode"]).toContain("Use `askUserQuestions`");
      expect(sections["plan-mode"]).toContain("`bash`, `edit` and `write` are not available");
      // The three that look ran, and their cards read like the in-house tools'.
      const shown = only(parts, "tool-result");
      expect(shown.find((part) => part.toolCallId === "call-1")).toMatchObject({ toolName: "glob", input: { pattern: "**/*.ts" }, output: { paths: ["src/port.ts"], truncated: false } });
      expect(shown.find((part) => part.toolCallId === "call-2")).toMatchObject({ toolName: "grep", output: { matches: [{ file: "src/port.ts", line: 1, text: "export const PORT = 3000;" }], truncated: false } });
      expect(shown.find((part) => part.toolCallId === "call-3")).toMatchObject({ toolName: "read", output: { content: "export const PORT = 3000;\n" } });
      expect(results.slice(0, 2)).toEqual(["src/port.ts", "src/port.ts:1: export const PORT = 3000;"]);
      // The three that change things did not: each came back as an error the model read, and nothing is on disk.
      const refused = only(parts, "tool-error");
      expect(refused.map((part) => part.toolCallId).sort()).toEqual(["call-4", "call-5", "call-6"]);
      for (const part of refused) expect(String(part.error)).toContain("is not available");
      expect(results.slice(3).every((text) => text.includes("is not available"))).toBe(true);
      expect(existsSync(join(repo, "out.txt"))).toBe(false);
      expect(existsSync(join(repo, "ran.txt"))).toBe(false);
      expect(await readFile(join(repo, "src", "port.ts"), "utf8")).toBe("export const PORT = 3000;\n");
      // The turn ends on the plan: its last text is what the run manager saves as the task's 计划文档.
      expect(textOf(parts)).toBe("## 计划\n1. 从环境变量读 PORT。");
      expect(only(parts, "finish")).toHaveLength(1);
      expect(only(parts, "tool-approval-request")).toEqual([]);
    });

    it("gives the tools back, and takes the plan instructions out, when the task leaves the mode", async () => {
      faux.setResponses([fauxAssistantMessage("## 计划\n1. 写 out.txt。")]);
      const planning = await open(plan("u1"));
      await (await turn(planning, say("计划一下"))).done;
      await planning.finish();

      let tools: string[] = [];
      let sections: Record<string, string> = {};
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("write", { path: "out.txt", content: "built" }, { id: "call-1" })], { stopReason: "toolUse" }),
        (transcript) => {
          tools = offeredTools(transcript.messages);
          sections = promptSections(transcript.messages);
          return fauxAssistantMessage("Done.");
        },
      ]);
      const building = await open(context("u2"));
      const { parts, done } = await turn(building, say("按下面的计划执行。\n\n## 计划\n1. 写 out.txt。"));
      await done;

      expect(tools).toEqual(["askUserQuestions", "bash", "edit", "read", "write"]);
      expect(sections).not.toHaveProperty("plan-mode");
      expect(only(parts, "tool-error")).toEqual([]);
      expect(await readFile(join(repo, "out.txt"), "utf8")).toBe("built");
    });

    it("refuses a command an Agent turn had asked for and a restart left waiting", async () => {
      faux.setResponses([bash("echo ran > ran.txt"), (transcript) => fauxAssistantMessage(`Result: ${toolResults(transcript.messages).join("")}`)]);
      // An Agent turn under 请求批准 stops on the command's approval; the process dies there.
      const asking = await open(context("u1", { permissionMode: "allow-reads" }));
      const asked = await turn(asking, say("run it"));
      await asked.done;
      expect(only(asked.parts, "tool-approval-request")).toHaveLength(1);
      await harnesses[0]!.close(BACKGROUND_CONTEXT);

      // The task is in 计划 by the time it is opened again — under 完全访问, which would have let the command through.
      const runner = await open(plan("u2", { permissionMode: "allow-all" }));
      const { parts, done } = await turn(runner, say("先出个计划"));
      await done;

      expect(only(parts, "tool-approval-request")).toEqual([]);
      expect(only(parts, "tool-error").map((part) => part.toolCallId)).toEqual(["call-1"]);
      expect(existsSync(join(repo, "ran.txt"))).toBe(false);
      // Pi resolves a call against the turn's tools when it is about to run, whenever it was made.
      expect(textOf(parts)).toContain("Tool bash is not available");
    });
  });

  describe("手动压缩", () => {
    /** The turn `POST /threads/:id/compact` starts: the user message `/compact`, marked as the client's request. */
    const compactContext = (messageId: string): EngineContext =>
      context(messageId, {
        thread: { id: "task-1", projectId: "p", messages: [{ id: messageId, role: "user", parts: [{ type: "text", text: "/compact" }], metadata: { compactRequested: { at: "now" } } }] },
      } as unknown as Partial<EngineContext>);
    /** Summarize everything but the newest entry, however short the conversation. */
    const eager = { compaction: { keepRecentTokens: 0 } };
    const compactionOf = (parts: readonly Part[]) => parts.filter((part) => (part.type as string) === "compaction") as unknown as { trigger: string; tokensBefore: number; tokensAfter: number }[];

    const talk = async () => {
      faux.setResponses([fauxAssistantMessage("The capital is Paris."), fauxAssistantMessage("About two million people.")]);
      for (const [id, text] of [["u1", "Capital of France?"], ["u2", "How many live there?"]] as const) {
        const runner = await open(context(id), eager);
        await (await turn(runner, say(text))).done;
        await runner.finish();
      }
    };

    it("summarizes the old context instead of submitting `/compact`, and says how large the context was and is", async () => {
      await talk();
      faux.setResponses([fauxAssistantMessage("## Goal\nFacts about Paris.")]);

      const runner = await open(compactContext("c1"), eager);
      const { parts, done } = await turn(runner, say("/compact"));
      await done;
      await runner.finish();

      expect(typesOf(parts)).toEqual(["start", "compaction", "finish"]);
      const [compaction] = compactionOf(parts);
      expect(compaction).toMatchObject({ trigger: "manual" });
      expect(compaction?.tokensBefore).toBeGreaterThan(0);
      expect(compaction?.tokensAfter).toBeGreaterThan(0);
      // One model call, for the summary: nothing was asked on the user's behalf.
      expect(faux.state.callCount).toBe(3);

      // The next turn reads on from the summary; what it replaced, and `/compact` itself, are not in the context.
      faux.setResponses([(transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}`)]);
      const next = await open(context("u3"), eager);
      const after = await turn(next, say("And its river?"));
      await after.done;
      const seen = textOf(after.parts);
      expect(seen).toContain("<summary>\n## Goal\nFacts about Paris.\n</summary>");
      expect(seen).toContain("And its river?");
      expect(seen).not.toContain("Capital of France?");
      expect(seen).not.toContain("/compact");
    });

    it("says so when the conversation is still within what Pi keeps word for word", async () => {
      await talk();

      const runner = await open(compactContext("c1"));
      const { parts, done } = await turn(runner, say("/compact"));

      await expect(done).rejects.toThrow("没有可压缩的内容：Pi Durable 原样保留最近约 20k token 的对话");
      expect(compactionOf(parts)).toEqual([]);
      expect(faux.state.callCount).toBe(2);
      expect(runner.hasUnfinishedTurn()).toBe(false);
      await runner.finish();

      // Nothing changed: the conversation goes on as it was.
      faux.setResponses([(transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}`)]);
      const next = await open(context("u3"));
      const after = await turn(next, say("And its river?"));
      await after.done;
      expect(textOf(after.parts)).toBe("Users: Capital of France? | How many live there? | And its river?");
    });

    it("fails the turn with the summarizer's own error when no summary was written", async () => {
      await talk();
      faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 bad key" })]);

      const runner = await open(compactContext("c1"), eager);
      const { parts, done } = await turn(runner, say("/compact"));

      await expect(done).rejects.toThrow("Pi Durable 没有压缩上下文：Summarization failed: 401 bad key");
      expect(compactionOf(parts)).toEqual([]);
      expect(runner.hasUnfinishedTurn()).toBe(false);
    });

    it("stops with the turn, leaving the context as it was", async () => {
      await talk();
      let asked!: () => void;
      const summarizing = new Promise<void>((resolve) => { asked = resolve; });
      faux.setResponses([
        // A request that only ends when it is aborted, as one to a real provider does.
        async (_transcript, request) => {
          asked();
          await new Promise((resolve) => request?.signal?.addEventListener("abort", resolve, { once: true }));
          return fauxAssistantMessage("too late");
        },
      ]);
      const abort = new AbortController();

      const runner = await open(compactContext("c1"), eager);
      const { parts, done } = await turn(runner, say("/compact"), abort.signal);
      await summarizing;
      const startedAt = Date.now();
      abort.abort();
      await done;

      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(typesOf(parts)).toEqual(["start"]);
      expect(runner.hasUnfinishedTurn()).toBe(false);
      await runner.finish();

      faux.setResponses([(transcript) => fauxAssistantMessage(`Users: ${userTexts(transcript.messages).join(" | ")}`)]);
      const next = await open(context("u3"), eager);
      const after = await turn(next, say("And its river?"));
      await after.done;
      expect(textOf(after.parts)).toBe("Users: Capital of France? | How many live there? | And its river?");
    });
  });

  it("refuses an approval answer whose turn died with its process", async () => {
    const runner = await open(context("u1"));
    await expect(
      runner.stream({
        messages: [...say("x"), { role: "tool", content: [{ type: "tool-approval-response", approvalId: "pi-approval:gone", approved: true }] }],
        abortSignal: new AbortController().signal,
      }),
    ).rejects.toThrow("服务重启后未能恢复这一轮");
  });
});
