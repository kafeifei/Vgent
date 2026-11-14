import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { collectTerminalEntries } from "./terminal";

type Part = UIMessage["parts"][number];
const part = (type: string, rest: Record<string, unknown>): Part => ({ type, toolCallId: "c1", ...rest }) as unknown as Part;
const msg = (parts: Part[]): UIMessage => ({ id: "m1", role: "assistant", parts });

describe("collectTerminalEntries", () => {
  it("reads a completed vgent tool-bash call", () => {
    const messages = [
      msg([
        part("tool-bash", {
          toolCallId: "c1",
          state: "output-available",
          input: { command: "pnpm test" },
          output: { stdout: "ok", exitCode: 0 },
        }),
      ]),
    ];
    expect(collectTerminalEntries(messages)).toEqual([
      { id: "c1", command: "pnpm test", output: "ok", state: "done", exitCode: 0 },
    ]);
  });

  it("shows a command started in the background as started, with where its log is", () => {
    const messages = [
      msg([
        part("tool-bash", {
          toolCallId: "c9",
          state: "output-available",
          input: { command: "pnpm dev", run_in_background: true },
          output: { status: "started", id: "bg-1a2b3c4d", pid: 4242, startedAt: "2026-11-14T00:00:00.000Z", outputFiles: { stdout: "/data/outputs/t/bg-1a2b3c4d.stdout.log", stderr: "/data/outputs/t/bg-1a2b3c4d.stderr.log" } },
        }),
      ]),
    ];
    expect(collectTerminalEntries(messages)).toEqual([
      { id: "c9", command: "pnpm dev", output: "后台运行 bg-1a2b3c4d\n日志 /data/outputs/t/bg-1a2b3c4d.stdout.log", state: "done" },
    ]);
  });

  it("reads a dynamic-tool shell call still running", () => {
    const messages = [
      msg([
        part("dynamic-tool", {
          toolCallId: "c2",
          toolName: "bash",
          state: "input-available",
          input: { command: "ls -la" },
        }),
      ]),
    ];
    expect(collectTerminalEntries(messages)).toEqual([
      { id: "c2", command: "ls -la", output: undefined, state: "running" },
    ]);
  });

  it("captures an errored command", () => {
    const messages = [
      msg([
        part("tool-Bash", { toolCallId: "c3", state: "output-error", input: { command: "false" }, errorText: "denied" }),
      ]),
    ];
    expect(collectTerminalEntries(messages)).toEqual([{ id: "c3", command: "false", output: "denied", state: "error" }]);
  });

  it("reports a non-zero exit code", () => {
    const messages = [
      msg([
        part("tool-bash", {
          toolCallId: "c4",
          state: "output-available",
          input: { command: "exit 1" },
          output: { stdout: "", exitCode: 1 },
        }),
      ]),
    ];
    expect(collectTerminalEntries(messages)[0]).toMatchObject({ state: "done", exitCode: 1 });
  });

  it("ignores non-shell tool parts and walks messages in order", () => {
    const messages = [
      msg([part("tool-read", { toolCallId: "c5", state: "output-available", input: { file_path: "a.ts" }, output: "x" })]),
      msg([
        part("tool-bash", {
          toolCallId: "c6",
          state: "output-available",
          input: { command: "echo hi" },
          output: { stdout: "hi", exitCode: 0 },
        }),
      ]),
    ];
    const entries = collectTerminalEntries(messages);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).toBe("c6");
  });
});
