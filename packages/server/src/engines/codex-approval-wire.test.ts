import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { convertToModelMessages, readUIMessageStream, toUIMessageStream, type UIMessage } from "ai";
import { createNativeCodexRunner } from "./codex-native.js";
import type { EngineContext } from "./registry.js";

const fixture = vi.hoisted(() => ({ home: "" }));
vi.mock("@vgent/engines", async (original) => ({ ...await original<typeof import("@vgent/engines")>(), prepareCodexHome: async () => fixture.home }));

// The actual packaged CLI executes a deterministic local response. No account,
// remote model, or user checkout is involved in the approval round trip.
it.each([
  { operation: "command", mode: "allow-reads", approved: true, asks: true },
  { operation: "command", mode: "allow-reads", approved: false, asks: true },
  { operation: "file", mode: "allow-reads", approved: true, asks: true },
  { operation: "file", mode: "allow-reads", approved: false, asks: true },
  { operation: "file", mode: "allow-edits", approved: true, asks: false },
  { operation: "command", mode: "allow-edits", approved: true, asks: true },
  { operation: "command", mode: "allow-all", approved: true, asks: false },
  { operation: "outside-file", mode: "allow-edits", approved: false, asks: true },
] as const)("$operation in $mode (approved: $approved) gates a real filesystem write", async ({ operation, mode, approved, asks }) => {
  const home = await mkdtemp(join(tmpdir(), "vgent-approval-wire-"));
  fixture.home = home;
  const work = join(home, "workspace");
  await mkdir(work);
  const outputPath = operation === "outside-file" ? join(home, "proof.txt") : join(work, "proof.txt");
  let calls = 0;
  const endpoint = createServer(async (request, response) => {
    for await (const _ of request) { /* consume the request */ }
    const id = String(++calls);
    const item = calls === 1
      ? operation !== "command"
        ? { id: `fc_${id}`, type: "custom_tool_call", status: "completed", call_id: `call_${id}`, name: "apply_patch", input: `*** Begin Patch\n*** Add File: ${operation === "outside-file" ? "../proof.txt" : "proof.txt"}\n+approved\n*** End Patch` }
        : { id: `fc_${id}`, type: "function_call", status: "completed", call_id: `call_${id}`, name: "exec_command", arguments: JSON.stringify({ cmd: "printf approved > proof.txt", workdir: work, max_output_tokens: 100 }) }
      : { id: `msg_${id}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done", annotations: [] }] };
    const result = { id: `resp_${id}`, object: "response", created_at: 1, model: "gpt-6-astra", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: result },
    ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => endpoint.listen(0, "127.0.0.1", resolve));
  const port = (endpoint.address() as { port: number }).port;
  const ctx = {
    project: { repoPath: work }, dataDir: home, thread: { id: "fixture" },
    permissionMode: mode, alwaysAllow: [], saveHarnessState: async () => {},
    log: { info() {}, warn() {}, error() {} },
  } as unknown as EngineContext;
  let runner: Awaited<ReturnType<typeof createNativeCodexRunner>> | undefined;
  try {
    runner = await createNativeCodexRunner(ctx, {
      model: "gpt-6-astra", auth: { OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1` },
      codexConfig: { "features.memories": false, "agents.enabled": false, web_search: "disabled" },
    });
    const turn = await runner.stream({ messages: [{ role: "user", content: "Write proof.txt once." }], abortSignal: AbortSignal.timeout(15_000) });
    let message: UIMessage | undefined;
    for await (const next of readUIMessageStream({ stream: toUIMessageStream({ stream: turn.stream }) })) message = next;
    if (!asks) {
      expect(message?.parts.some(part => part.type === "dynamic-tool" && part.state === "approval-requested"), JSON.stringify(message)).toBe(false);
      expect((await readFile(outputPath, "utf8")).trim()).toBe("approved");
      expect(runner.hasUnfinishedTurn()).toBe(false);
      return;
    }
    const approval = message?.parts.find(part => part.type === "dynamic-tool" && part.state === "approval-requested");
    expect(approval, JSON.stringify(message)).toBeDefined();
    expect(await readFile(outputPath, "utf8").then(text => text.trim()).catch(() => undefined)).toBeUndefined();
    expect(runner.hasUnfinishedTurn()).toBe(true);
    if (approval?.type !== "dynamic-tool" || approval.state !== "approval-requested") throw new Error("No native approval");
    const answered: UIMessage = { ...message!, parts: message!.parts.map(part => part === approval ? { ...approval, state: "approval-responded", approval: { ...approval.approval, approved } } : part) };
    const continuation = await runner.stream({ messages: await convertToModelMessages([answered]), abortSignal: AbortSignal.timeout(15_000) });
    let final: UIMessage | undefined;
    for await (const next of readUIMessageStream({ message: answered, stream: toUIMessageStream({ stream: continuation.stream, originalMessages: [answered] }) })) final = next;
    expect(final?.parts.find(part => part.type === "dynamic-tool")).toMatchObject({ state: approved ? "output-available" : "output-denied" });
    expect(await readFile(outputPath, "utf8").then(text => text.trim()).catch(() => undefined)).toBe(approved ? "approved" : undefined);
    expect(runner.hasUnfinishedTurn()).toBe(false);
    expect(calls).toBe(2);
  } finally {
    await runner?.destroy();
    endpoint.closeAllConnections();
    await new Promise<void>(resolve => endpoint.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
