import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { CodexAppServer } from "./codex-app-server.js";

const fixture = vi.hoisted(() => ({ child: undefined as unknown }));
vi.mock("node:child_process", () => ({ spawn: () => fixture.child }));

it("routes server request IDs independently of in-flight client requests", async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  fixture.child = child;
  const sent: Record<string, unknown>[] = [];
  child.stdin.on("data", chunk => sent.push(JSON.parse(String(chunk))));
  const server = new CodexAppServer({ cwd: "/fixture", env: {}, nativeCommand: "/fixture/codex" });
  const incoming = vi.fn();
  server.onRequest(incoming);
  let resolved = false;
  const pending = server.request("thread/start", {}).then(result => { resolved = true; return result; });
  const message = JSON.stringify({ id: 1, method: "item/fileChange/requestApproval", params: { itemId: "edit" } });
  child.stdout.write(message.slice(0, 20));
  child.stdout.write(`${message.slice(20)}\n`);
  await Promise.resolve();
  expect(resolved).toBe(false);
  expect(incoming).toHaveBeenCalledWith({ id: 1, method: "item/fileChange/requestApproval", params: { itemId: "edit" } });
  server.respond(1, { decision: "decline" });
  server.respond("string-id", { decision: "accept" });
  expect(sent.slice(1)).toEqual([{ id: 1, result: { decision: "decline" } }, { id: "string-id", result: { decision: "accept" } }]);
  child.stdout.write(`${JSON.stringify({ id: 1, result: { thread: { id: "thread" } } })}\n`);
  expect(await pending).toEqual({ thread: { id: "thread" } });
  child.emit("close", 0, null);
});

it("explicitly rejects unsupported server requests instead of leaving Codex waiting", () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  fixture.child = child;
  const sent: unknown[] = [];
  child.stdin.on("data", chunk => sent.push(JSON.parse(String(chunk))));
  new CodexAppServer({ cwd: "/fixture", env: {}, nativeCommand: "/fixture/codex" });
  child.stdout.write(`${JSON.stringify({ id: "request", method: "unknown", params: {} })}\n`);
  expect(sent).toEqual([{ id: "request", error: { code: -32601, message: "Unsupported Codex request: unknown" } }]);
  child.emit("close", 0, null);
});
