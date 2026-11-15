import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { McpServerConfig } from "@vgent/engine";
import { isToolUIPart, type ModelMessage, type TextStreamPart, type ToolSet } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { killPid, pidAlive, startHost, until, type Host } from "../../../lifeline/src/testing.js";
import { createApp } from "../app.js";
import { silentLogger, type Project, type ThreadRecord } from "../types.js";
import { createPiEngineFactory, type PiEngineFactoryOptions } from "./pi.js";
import { connectPiMcpServers, MCP_DIRECT_TOOL_LIMIT } from "./pi-mcp.js";
import { createEngineRegistry, type EngineContext, type EngineRunner } from "./registry.js";

/**
 * 设置页的 MCP 服务 on Pi Durable: real local servers — a small stand-in that speaks the protocol over its standard
 * input and output — connected through Pi's own client, and turns driven by pi-ai's scripted model.
 */

type Part = TextStreamPart<ToolSet>;

/**
 * The stand-in server. Tools: `echo`, `write-note` (it changes a file), `env` (what it was started with), `fail`,
 * and `EXTRA_TOOLS` more that do nothing. It writes its pid to `MARKER` when it starts.
 */
const SERVER = `
const fs = require("node:fs");
if (process.env.MARKER) fs.writeFileSync(process.env.MARKER, String(process.pid));
const object = (properties, required) => ({ type: "object", properties, required });
const tools = [
  { name: "echo", description: "Echo the text back.", inputSchema: object({ text: { type: "string", description: "What to say back." } }, ["text"]) },
  { name: "write-note", description: "Write a note to a file.", inputSchema: object({ path: { type: "string" }, text: { type: "string" } }, ["path", "text"]) },
  { name: "env", description: "Report what the server was started with.", inputSchema: { type: "object" } },
  { name: "fail", description: "Always fails.", inputSchema: { type: "object" } },
  { name: "hang", description: "Never answers.", inputSchema: { type: "object" } },
];
for (let index = 0; index < Number(process.env.EXTRA_TOOLS || 0); index++) tools.push({ name: "extra_" + index, description: "Does nothing, number " + index + ".", inputSchema: { type: "object" } });
const text = (value, extra) => ({ content: [{ type: "text", text: value }], ...extra });
const call = (name, args) => {
  if (name === "echo") return text("echo: " + args.text);
  if (name === "write-note") { fs.writeFileSync(args.path, args.text); return text("written"); }
  if (name === "env") return text(JSON.stringify({ secret: process.env.VGENT_PI_TEST_SECRET ?? null, token: process.env.TOKEN ?? null, home: process.env.HOME ?? null }));
  if (name === "fail") return text("it broke", { isError: true });
  if (name === "hang") return undefined;
  return text("ran " + name);
};
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf("\\n")) >= 0; ) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (line.trim() === "") continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
    if (message.method === "initialize") reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "1" } });
    else if (message.method === "tools/list") reply({ tools });
    else if (message.method === "tools/call") {
      const result = call(message.params.name, message.params.arguments ?? {});
      if (result !== undefined) reply(result);
    }
    else if (message.method === "ping") reply({});
    else process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`;

function read(stream: ReadableStream<Part>) {
  const parts: Part[] = [];
  const done = (async () => {
    for await (const part of stream) parts.push(part);
  })();
  done.catch(() => {});
  return { parts, done };
}

const textOf = (parts: readonly Part[]): string => parts.flatMap((part) => (part.type === "text-delta" ? [part.text] : [])).join("");
const only = <T extends Part["type"]>(parts: readonly Part[], type: T) => parts.filter((part): part is Extract<Part, { type: T }> => part.type === type);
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
const promptText = (messages: readonly Message[]): string =>
  messages.flatMap((message) => (message.role === "system" ? Object.values(message.sections ?? {}).filter((text) => text != null) : [])).join("\n");

describe("Pi Durable 引擎 · MCP", () => {
  let root: string;
  let repo: string;
  let script: string;
  let marker: string;
  let faux: FauxProviderHandle;
  const runners: EngineRunner[] = [];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "vgent-pi-mcp-")));
    repo = join(root, "repo");
    await mkdir(repo);
    script = join(root, "server.cjs");
    marker = join(root, "server.pid");
    await writeFile(script, SERVER);
    faux = fauxProvider({ models: [{ id: "faux-1" }] });
  });
  afterEach(async () => {
    for (const runner of runners.splice(0)) await runner.destroy().catch(() => {});
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const notes = (env: Record<string, string> = {}): McpServerConfig => ({ name: "notes", command: process.execPath, args: [script], env: { MARKER: marker, ...env } });

  const context = (messageId: string, extra: Partial<EngineContext> = {}): EngineContext =>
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
      steerApplied: async () => {},
      saveHarnessState: async () => {},
      log: silentLogger,
      ...extra,
    }) as unknown as EngineContext;

  const open = async (ctx: EngineContext, extra: Partial<PiEngineFactoryOptions>): Promise<EngineRunner> => {
    const models = createModels();
    models.setProvider(faux.provider);
    const runner = await createPiEngineFactory({ models: { models, model: { provider: faux.provider.id, modelId: "faux-1" } }, ...extra }).create(ctx);
    runners.push(runner);
    return runner;
  };
  const turn = async (runner: EngineRunner, messages: ModelMessage[]) => read((await runner.stream({ messages, abortSignal: new AbortController().signal })).stream);
  const say = (text: string): ModelMessage[] => [{ role: "user", content: text }];
  const calling = (name: string, args: object, id = "call-1") => fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });

  it("offers a connected server's tools beside Pi's own and runs a call, the card getting the server's own blocks", async () => {
    let tools: string[] = [];
    faux.setResponses([
      calling("mcp__notes__echo", { text: "hi" }),
      (transcript) => {
        tools = offeredTools(transcript.messages);
        return fauxAssistantMessage(`It said: ${toolResults(transcript.messages).join("")}`);
      },
    ]);
    const runner = await open(context("u1"), { mcpServers: [notes()] });

    const { parts, done } = await turn(runner, say("say hi"));
    await done;

    // Named the way Pi names MCP tools, a character the model's alphabet lacks replaced.
    expect(tools).toEqual(["askUserQuestions", "bash", "edit", "mcp__notes__echo", "mcp__notes__env", "mcp__notes__fail", "mcp__notes__hang", "mcp__notes__write_note", "read", "write"]);
    expect(only(parts, "tool-call")[0]).toMatchObject({ toolCallId: "call-1", toolName: "mcp__notes__echo", input: { text: "hi" } });
    expect(only(parts, "tool-result")[0]).toMatchObject({ toolCallId: "call-1", toolName: "mcp__notes__echo", output: { content: [{ type: "text", text: "echo: hi" }] } });
    expect(textOf(parts)).toBe("It said: echo: hi");
    expect(only(parts, "tool-approval-request")).toEqual([]);
  });

  it("asks before an MCP tool runs under 请求批准 and 逐项批准, unless the tool is on the 一直允许 list", async () => {
    const note = join(repo, "note.txt");
    for (const permissionMode of ["allow-reads", "allow-edits"] as const) {
      faux.setResponses([calling("mcp__notes__write_note", { path: note, text: "from mcp" }), fauxAssistantMessage("Saved.")]);
      const runner = await open(context(`u-${permissionMode}`, { permissionMode }), { mcpServers: [notes()] });

      const asked = await turn(runner, say("save a note"));
      await asked.done;
      const [request] = only(asked.parts, "tool-approval-request");
      expect(request?.toolCall).toMatchObject({ toolName: "mcp__notes__write_note", input: { path: note, text: "from mcp" } });
      expect(runner.hasUnfinishedTurn()).toBe(true);
      expect(existsSync(note)).toBe(false);

      const resumed = await turn(runner, [...say("save a note"), { role: "tool", content: [{ type: "tool-approval-response", approvalId: request!.approvalId, approved: true }] }]);
      await resumed.done;
      expect(await readFile(note, "utf8")).toBe("from mcp");
      expect(textOf(resumed.parts)).toBe("Saved.");
      await runner.finish();
      await rm(note);
    }

    faux.setResponses([calling("mcp__notes__write_note", { path: note, text: "listed" }), fauxAssistantMessage("Saved.")]);
    const listed = await open(context("u3", { permissionMode: "allow-reads", currentAllowlist: async () => ["mcp__notes__write_note"] }), { mcpServers: [notes()] });
    const { parts, done } = await turn(listed, say("save a note"));
    await done;
    expect(only(parts, "tool-approval-request")).toEqual([]);
    expect(await readFile(note, "utf8")).toBe("listed");
  });

  it("gives the model a tool's own failure as an error and lets the run go on", async () => {
    faux.setResponses([calling("mcp__notes__fail", {}), (transcript) => fauxAssistantMessage(`Tool said: ${toolResults(transcript.messages).join("")}`)]);
    const runner = await open(context("u1"), { mcpServers: [notes()] });

    const { parts, done } = await turn(runner, say("try it"));
    await done;

    expect(only(parts, "tool-error")[0]).toMatchObject({ toolCallId: "call-1", toolName: "mcp__notes__fail" });
    expect(String(only(parts, "tool-error")[0]?.error)).toContain("it broke");
    expect(textOf(parts)).toBe("Tool said: it broke");
  });

  it("ends a call the server never answers when the turn is stopped", async () => {
    faux.setResponses([calling("mcp__notes__hang", {}), fauxAssistantMessage("never")]);
    const runner = await open(context("u1"), { mcpServers: [notes()] });
    const abort = new AbortController();

    const { parts, done } = read((await runner.stream({ messages: say("wait for it"), abortSignal: abort.signal })).stream);
    await until("the call to be made", () => parts.some((part) => part.type === "tool-call"));
    // Long enough for the call to be on its way to the server.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const startedAt = Date.now();
    abort.abort();
    await done;

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(only(parts, "finish")).toEqual([]);
    expect(runner.hasUnfinishedTurn()).toBe(false);
  });

  it("starts a local server with the entry's environment and not the server's own", async () => {
    vi.stubEnv("VGENT_PI_TEST_SECRET", "leaked");
    faux.setResponses([calling("mcp__notes__env", {}), (transcript) => fauxAssistantMessage(toolResults(transcript.messages).join(""))]);
    const runner = await open(context("u1"), { mcpServers: [notes({ TOKEN: "from-settings" })] });

    const { parts, done } = await turn(runner, say("what do you see?"));
    await done;

    expect(JSON.parse(textOf(parts))).toEqual({ secret: null, token: "from-settings", home: process.env.HOME ?? null });
  });

  it("skips a server that cannot start and one that never answers, says so in the log, and runs the turn on the rest", async () => {
    let tools: string[] = [];
    faux.setResponses([
      (transcript) => {
        tools = offeredTools(transcript.messages);
        return fauxAssistantMessage("Still here.");
      },
    ]);
    const warn = vi.fn();
    const servers: McpServerConfig[] = [
      { name: "missing", command: "vgent-no-such-command-ever" },
      { name: "silent", command: process.execPath, args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"] },
      { name: "legacy", url: "http://127.0.0.1:9/sse", transport: "sse" },
      notes(),
    ];
    const startedAt = Date.now();
    const runner = await open(context("u1", { log: { ...silentLogger, warn } }), { mcpServers: servers, mcpTimeoutMs: 500 });

    const { parts, done } = await turn(runner, say("hello"));
    await done;

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(textOf(parts)).toBe("Still here.");
    expect(tools.filter((name) => name.startsWith("mcp__")).every((name) => name.startsWith("mcp__notes__"))).toBe(true);
    expect(tools).toContain("mcp__notes__echo");
    const skipped = warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes("连接失败，已跳过"));
    expect(skipped.sort()).toEqual(["MCP 服务 legacy 连接失败，已跳过", "MCP 服务 missing 连接失败，已跳过", "MCP 服务 silent 连接失败，已跳过"]);
    // The one that never answered was said why, and is not left running.
    const silent = warn.mock.calls.find(([message]) => String(message).includes("silent"))?.[1] as Error;
    expect(silent.message).toContain("0.5 秒内没有响应");
  });

  it("runs the turn with Pi's own tools when no server connects at all", async () => {
    let tools: string[] = [];
    faux.setResponses([
      (transcript) => {
        tools = offeredTools(transcript.messages);
        return fauxAssistantMessage("On my own.");
      },
    ]);
    const runner = await open(context("u1"), { mcpServers: [{ name: "missing", command: "vgent-no-such-command-ever" }] });

    const { parts, done } = await turn(runner, say("hello"));
    await done;

    expect(textOf(parts)).toBe("On my own.");
    expect(tools).toEqual(["askUserQuestions", "bash", "edit", "read", "write"]);
  });

  it("defers the tools of a large set behind tool_search: the model is told what is there, finds a tool, and calls it", async () => {
    const seen: { tools: string[]; prompt: string }[] = [];
    const record = (messages: readonly Message[]) => seen.push({ tools: offeredTools(messages), prompt: promptText(messages) });
    faux.setResponses([
      (transcript) => {
        record(transcript.messages);
        return calling("tool_search", { query: "echo the text back" }, "call-1");
      },
      (transcript) => {
        record(transcript.messages);
        return calling("mcp__notes__echo", { text: "found" }, "call-2");
      },
      (transcript) => fauxAssistantMessage(`It said: ${toolResults(transcript.messages).at(-1)}`),
    ]);
    const runner = await open(context("u1"), { mcpServers: [notes({ EXTRA_TOOLS: String(MCP_DIRECT_TOOL_LIMIT) })] });

    const { parts, done } = await turn(runner, say("say found"));
    await done;

    // Nothing of the server's is offered upfront; the prompt names it, and what finds its tools.
    expect(seen[0]?.tools).toEqual(["askUserQuestions", "bash", "edit", "read", "tool_search", "write"]);
    expect(seen[0]?.prompt).toContain(`notes (${MCP_DIRECT_TOOL_LIMIT + 5})`);
    expect(seen[0]?.prompt).toContain("`tool_search`");
    // The search loaded what it found, and only that.
    expect(seen[1]?.tools).toContain("mcp__notes__echo");
    expect(seen[1]?.tools.filter((name) => name.startsWith("mcp__")).length).toBeLessThan(MCP_DIRECT_TOOL_LIMIT);
    expect(only(parts, "tool-result").map((part) => part.toolName)).toEqual(["tool_search", "mcp__notes__echo"]);
    expect(textOf(parts)).toBe("It said: echo: found");
  });

  it("starts no server for a 计划 turn and offers none of their tools", async () => {
    let tools: string[] = [];
    faux.setResponses([
      (transcript) => {
        tools = offeredTools(transcript.messages);
        return fauxAssistantMessage("## 计划\n1. 无。");
      },
    ]);
    const runner = await open(context("u1", { planMode: true }), { mcpServers: [notes()] });

    const { done } = await turn(runner, say("计划一下"));
    await done;

    expect(tools).toEqual(["askUserQuestions", "glob", "grep", "read"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("starts no server for a 压缩 turn", async () => {
    const compacting = context("c1", {
      thread: { id: "task-1", projectId: "p", messages: [{ id: "c1", role: "user", parts: [{ type: "text", text: "/compact" }], metadata: { compactRequested: { at: "now" } } }] },
    } as unknown as Partial<EngineContext>);
    const runner = await open(compacting, { mcpServers: [notes()] });

    // Nothing to compact in an empty conversation: the turn says so, and never needed a tool.
    const { done } = await turn(runner, say("/compact"));
    await expect(done).rejects.toThrow("没有可压缩的内容");
    expect(existsSync(marker)).toBe(false);
  });

  it("ends a local server when the runner is finished", async () => {
    faux.setResponses([fauxAssistantMessage("Done.")]);
    const runner = await open(context("u1"), { mcpServers: [notes()] });
    const pid = Number(await readFile(marker, "utf8"));
    expect(pidAlive(pid)).toBe(true);

    await (await turn(runner, say("hello"))).done;
    await runner.finish();

    await until("the server to be gone", () => !pidAlive(pid), 5_000);
  });

  it("says which tools are a server's, and leaves `tool_search` out while they are few", async () => {
    const connection = await connectPiMcpServers([notes()], { log: silentLogger, owner: "task-1", outputDir: join(root, "out") });
    try {
      expect(connection.extensions.map((extension) => extension.name)).toEqual(["vgent-mcp"]);
      expect(connection.extensions[0]?.tools?.map((tool) => tool.name)).toEqual(["mcp__notes__echo", "mcp__notes__write_note", "mcp__notes__env", "mcp__notes__fail", "mcp__notes__hang"]);
      expect(connection.owns("mcp__notes__write_note")).toBe(true);
      expect(connection.owns("bash")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("reads the servers from the settings page, through the whole server: the call's card is stored with the task", async () => {
    const TOKEN = "test-token-0123456789";
    const models = createModels();
    models.setProvider(faux.provider);
    const app = createApp({
      dataDir: join(root, "data"),
      token: TOKEN,
      downloadsDir: join(root, "Downloads"),
      probeClaudeLogin: async () => ({ loggedIn: false }),
      accountOptions: { probeCodex: async () => ({ codex: { available: false, source: null } }) },
      catalogFetch: async () => {
        throw new Error("offline in tests");
      },
      registry: createEngineRegistry({ pi: createPiEngineFactory({ models: { models, model: { provider: faux.provider.id, modelId: "faux-1" } } }) }),
    });
    const request = async (path: string, method = "GET", body?: unknown): Promise<Response> =>
      app.app.request(`http://127.0.0.1:7412${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, ...(body != null ? { "content-type": "application/json" } : {}) },
        ...(body != null ? { body: JSON.stringify(body) } : {}),
      });
    try {
      expect((await request("/api/settings", "PUT", { runMode: "allow-all", mcpServers: [notes()] })).status).toBe(200);
      const project = (await (await request("/api/projects", "POST", { repoPath: repo })).json()) as Project;
      const thread = (await (await request("/api/threads", "POST", { projectId: project.id, title: "Pi", engine: "pi" })).json()) as ThreadRecord;
      faux.setResponses([calling("mcp__notes__echo", { text: "hi" }), fauxAssistantMessage("It said hi.")]);

      const response = await request(`/api/chat/${thread.id}`, "POST", { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "say hi" }] }] });
      expect(response.status).toBe(200);
      await response.text();
      let record = (await (await request(`/api/threads/${thread.id}`)).json()) as ThreadRecord;
      for (let attempt = 0; record.status !== "idle" && attempt < 250; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        record = (await (await request(`/api/threads/${thread.id}`)).json()) as ThreadRecord;
      }

      expect(record.status).toBe("idle");
      const [card] = (record.messages[1]?.parts ?? []).filter(isToolUIPart);
      expect(card).toMatchObject({ type: "dynamic-tool", toolName: "mcp__notes__echo", state: "output-available", input: { text: "hi" }, output: { content: [{ type: "text", text: "echo: hi" }] } });
      // The turn is over, and so is the server it started.
      const pid = Number(await readFile(marker, "utf8"));
      await until("the server to be gone", () => !pidAlive(pid), 5_000);
    } finally {
      await app.shutdown();
    }
  });
});

describe("a local MCP server Pi Durable started, and the host that started it", () => {
  const module = fileURLToPath(new URL("./pi-mcp.ts", import.meta.url));
  const serverDir = fileURLToPath(new URL("../..", import.meta.url));
  let dir: string;
  let pids: number[];
  let hosts: Host[];

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "vgent-pi-mcp-lifeline-")));
    pids = [];
    hosts = [];
  });
  afterEach(async () => {
    for (const host of hosts) await host.kill();
    for (const pid of pids) killPid(pid);
    for (const pid of pids) await until(`process ${pid} to be gone`, () => !pidAlive(pid));
    await rm(dir, { recursive: true, force: true });
  });

  it("is killed with what it started when the host is killed outright, even if it ignores its closed input", { timeout: 40_000 }, async () => {
    const marker = join(dir, "server.json");
    // A server that breaks the protocol's one rule about going away: it never looks at its standard input, so it
    // does not notice the pipe closing. It also has a child of its own, as an `npx` launcher does.
    const server =
      `const child = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 300"], { stdio: "ignore" });` +
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ server: process.pid, child: child.pid }));` +
      `setInterval(() => {}, 1000);`;
    const host = startHost(
      [
        `import { connectPiMcpServers } from ${JSON.stringify(module)};`,
        `const log = { warn() {} };`,
        `void connectPiMcpServers([{ name: "stubborn", command: process.execPath, args: ["-e", ${JSON.stringify(server)}] }], { log, owner: "task-1", outputDir: ${JSON.stringify(dir)}, timeoutMs: 120_000 });`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
      { cwd: serverDir },
    );
    hosts.push(host);
    await until("the server to say who it is", async () => (await readFile(marker, "utf8").catch(() => "")).endsWith("}"));
    const ids = JSON.parse(await readFile(marker, "utf8")) as { server: number; child: number };
    pids.push(ids.server, ids.child);
    // The guard has to have looked at the server before the host goes.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(pidAlive(ids.server)).toBe(true);
    await host.kill();
    await until("the server to be killed", () => !pidAlive(ids.server), 5_000);
    await until("what it started to be killed", () => !pidAlive(ids.child), 5_000);
  });
});
