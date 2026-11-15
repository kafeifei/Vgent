import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalRunner } from "../local-runner.js";
import { resolveToolPath } from "../paths.js";
import { createStreamingBashTool } from "../streaming-bash.js";
import { createBashTool } from "./bash.js";

describe("bash tool", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await realpath(await mkdtemp(join(tmpdir(), "vgent-tools-bash-")));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  function makeTool(maxOutputChars = 30_000) {
    return createBashTool({
      runner: createLocalRunner(workDir),
      workDir,
      resolveDir: (p) => resolveToolPath(workDir, p),
      maxOutputChars,
    });
  }

  it("runs a command and returns its output", async () => {
    const result = await makeTool().execute!({ command: "echo hello" }, { toolCallId: "t1", messages: [] } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("hello");
    expect(result.truncated).toBe(false);
  });

  it("returns a nonzero exit code without throwing", async () => {
    const result = await makeTool().execute!({ command: "exit 7" }, { toolCallId: "t1", messages: [] } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(result.exitCode).toBe(7);
  });

  it("runs in the requested working_directory", async () => {
    await mkdir(join(workDir, "sub"));
    const result = await makeTool().execute!({ command: "pwd", working_directory: "sub" }, { toolCallId: "t1", messages: [] } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(result.stdout.trim()).toBe(join(workDir, "sub"));
  });

  it("truncates output longer than maxOutputChars, keeping head and tail", async () => {
    const result = await makeTool(50).execute!(
      { command: "node -e \"process.stdout.write('x'.repeat(500))\"" },
      { toolCallId: "t1", messages: [] } as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    );
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThan(500);
  });

  it("returns what a command printed before it ran out of time", async () => {
    const result = await makeTool().execute!(
      { command: "echo started; echo warned >&2; sleep 5", timeout_ms: 300 },
      { toolCallId: "t1", messages: [] } as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    );
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toContain("started");
    expect(result.stderr).toContain("warned");
    expect(result.stderr).toContain("timed out after 300ms");
    expect(result.durationMs).toBeLessThan(4_000);
  }, 10_000);

  it("returns it through the streaming tool too, which is the one the engine runs", async () => {
    const tool = createStreamingBashTool({ runner: createLocalRunner(workDir), workDir, resolveDir: (p) => resolveToolPath(workDir, p), maxOutputChars: 30_000 });
    const outputs: Array<{ exitCode?: number; stdout?: string; stderr?: string }> = [];
    const run = tool.execute!({ command: "echo started; sleep 5", timeout_ms: 300 }, { toolCallId: "t1", messages: [] } as any) as AsyncIterable<{ exitCode?: number; stdout?: string; stderr?: string }>; // eslint-disable-line @typescript-eslint/no-explicit-any
    for await (const output of run) outputs.push(output);
    const last = outputs.at(-1)!;
    expect(last.exitCode).toBe(124);
    expect(last.stdout).toContain("started");
  }, 10_000);

  it("does not take a directory laid out like a bare repository for one: its config names programs git would run", async () => {
    const fake = join(workDir, "x");
    await mkdir(join(fake, "objects"), { recursive: true });
    await mkdir(join(fake, "refs"), { recursive: true });
    await writeFile(join(fake, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(fake, "config"), `[core]\n\tbare = true\n[diff]\n\texternal = touch ${join(workDir, "ran")} #\n`);
    const result = await makeTool().execute!({ command: "git diff --no-index HEAD config", working_directory: "x" }, { toolCallId: "t1", messages: [] } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(result.exitCode).not.toBe(127);
    expect(existsSync(join(workDir, "ran"))).toBe(false);
  });

  it("still throws when the caller stops the command", async () => {
    const controller = new AbortController();
    const running = makeTool().execute!(
      { command: "sleep 5" },
      { toolCallId: "t1", messages: [], abortSignal: controller.signal } as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    );
    setTimeout(() => controller.abort(), 100);
    await expect(running).rejects.toThrow();
  }, 10_000);
});
