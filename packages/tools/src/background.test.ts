import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asSchema } from "ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBackgroundCommands, MAX_BACKGROUND_COMMANDS, type BackgroundCommands } from "./background.js";
import { createCodingTools } from "./index.js";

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

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Runs a tool to its last result, whether it returns or yields (the streaming `bash`). */
async function call<T = Record<string, unknown>>(tool: unknown, input: unknown, signal?: AbortSignal): Promise<T> {
  const execute = (tool as { execute: (input: unknown, options: unknown) => unknown }).execute;
  const result = execute(input, { toolCallId: "t1", messages: [], ...(signal ? { abortSignal: signal } : {}) });
  if (result != null && typeof (result as AsyncIterable<T>)[Symbol.asyncIterator] === "function") {
    let last: T | undefined;
    for await (const value of result as AsyncIterable<T>) last = value;
    return last as T;
  }
  return (await result) as T;
}

interface Started {
  status: string;
  id: string;
  pid: number;
  outputFiles: { stdout: string; stderr: string };
}

describe("background commands", () => {
  let root: string;
  let workDir: string;
  let outputDir: string;
  let commands: BackgroundCommands;
  /** Every process group a test started. None may be left when it is over. */
  let pids: number[];
  let exitListeners: number;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "vgent-tools-background-")));
    workDir = join(root, "repo");
    outputDir = join(root, "outputs");
    await mkdir(workDir);
    commands = createBackgroundCommands({ killGraceMs: 200 });
    pids = [];
    exitListeners = process.listenerCount("exit");
  });

  afterEach(async () => {
    await commands.endAll();
    for (const pid of pids) await until(`process group ${pid} to be gone`, () => !groupAlive(pid));
    expect(commands.running()).toEqual([]);
    // The exit hook is only installed while something is running.
    expect(process.listenerCount("exit")).toBe(exitListeners);
    await rm(root, { recursive: true, force: true });
  });

  const toolsFor = (owner = "task", registry = commands) => createCodingTools({ workDir, outputDir, background: registry.scope(owner) });

  const startWith = async (tools: ReturnType<typeof toolsFor>, command: string): Promise<Started> => {
    const started = await call<Started>(tools.bash, { command, run_in_background: true });
    pids.push(started.pid);
    return started;
  };

  it("returns at once and leaves the command running while foreground commands run", async () => {
    const tools = toolsFor();
    const begun = Date.now();
    const started = await startWith(tools, "echo up; sleep 30");
    expect(Date.now() - begun).toBeLessThan(2_000);
    expect(started.status).toBe("started");
    expect(started.id).toMatch(/^bg-/);
    expect(started.outputFiles.stdout.startsWith(outputDir)).toBe(true);

    const probe = await call<{ exitCode: number; stdout: string }>(tools.bash, { command: `kill -0 ${started.pid} && echo alive` });
    expect(probe.exitCode).toBe(0);
    expect(probe.stdout.trim()).toBe("alive");
    const second = await call<{ exitCode: number; stdout: string }>(tools.bash, { command: "echo still-working" });
    expect(second.stdout.trim()).toBe("still-working");
    expect(groupAlive(started.pid)).toBe(true);
  });

  it("lets `read` follow the log as it grows, by line", async () => {
    const tools = toolsFor();
    // The second line is only printed once the foreground has made `go`.
    const started = await startWith(tools, "echo one; while [ ! -f go ]; do sleep 0.02; done; echo two; echo oops >&2; sleep 30");
    const readLog = (path: string, offset?: number) =>
      call<{ content: string; totalLines: number }>(tools.read, { file_path: path, ...(offset ? { offset } : {}) }).catch(() => undefined);

    await until("the first line", async () => ((await readLog(started.outputFiles.stdout))?.totalLines ?? 0) >= 1);
    expect((await readLog(started.outputFiles.stdout))!.content).toContain("one");
    expect((await readLog(started.outputFiles.stdout))!.content).not.toContain("two");

    await call(tools.bash, { command: "touch go" });
    await until("the second line", async () => ((await readLog(started.outputFiles.stdout))?.totalLines ?? 0) >= 2);
    const rest = (await readLog(started.outputFiles.stdout, 2))!;
    expect(rest.content).toContain("two");
    expect(rest.content).not.toContain("one");
    await until("stderr", async () => ((await readLog(started.outputFiles.stderr))?.content ?? "").includes("oops"));
  });

  it("lists what is running and what has exited, and stops one by id", async () => {
    const tools = toolsFor();
    const server = await startWith(tools, "sleep 30");
    const build = await startWith(tools, "echo built; exit 3");
    type Listing = { commands: Array<{ id: string; command: string; status: string; exitCode?: number; pid: number; startedAt: string; outputFiles: unknown; note?: string }> };
    await until("the build to exit", async () => (await call<Listing>(tools.background, { action: "list" })).commands[1]?.status === "exited");

    const listed = (await call<Listing>(tools.background, { action: "list" })).commands;
    expect(listed.map((entry) => entry.id)).toEqual([server.id, build.id]);
    expect(listed[0]).toMatchObject({ command: "sleep 30", status: "running", pid: server.pid, outputFiles: server.outputFiles });
    expect(listed[0]!.exitCode).toBeUndefined();
    expect(Number.isNaN(Date.parse(listed[0]!.startedAt))).toBe(false);
    expect(listed[1]).toMatchObject({ command: "echo built; exit 3", status: "exited", exitCode: 3 });

    const stopped = (await call<Listing>(tools.background, { action: "stop", id: server.id })).commands;
    expect(stopped).toHaveLength(1);
    // 128 + SIGTERM: it was stopped, it did not finish.
    expect(stopped[0]).toMatchObject({ id: server.id, status: "exited", exitCode: 143 });
    expect(stopped[0]!.note).toContain("Stopped");
    expect(groupAlive(server.pid)).toBe(false);

    await expect(call(tools.background, { action: "stop", id: "bg-nope" })).rejects.toThrow(/No background command/);
    await expect(call(tools.background, { action: "stop" })).rejects.toThrow(/needs the id/);
    // Stopping one that is already over just reports it.
    expect((await call<Listing>(tools.background, { action: "stop", id: build.id })).commands[0]).toMatchObject({ exitCode: 3 });
  });

  it("kills a command that ignores SIGTERM once the grace period is over", async () => {
    const tools = toolsFor();
    const stubborn = await startWith(tools, "trap '' TERM; echo ready; while true; do sleep 0.05; done");
    await until("the trap to be set", async () => (await readFile(stubborn.outputFiles.stdout, "utf8").catch(() => "")).includes("ready"));
    const stopped = await call<{ commands: Array<{ exitCode: number }> }>(tools.background, { action: "stop", id: stubborn.id });
    expect(stopped.commands[0]!.exitCode).toBe(137);
    expect(groupAlive(stubborn.pid)).toBe(false);
  });

  it("sweeps what a command leaves in its group when its shell exits", async () => {
    const tools = toolsFor();
    // The leftover holds none of the command's output, so nothing but its group ties it to the command.
    const started = await startWith(tools, "(sleep 30 >/dev/null 2>&1 &); echo left; exit 5");
    await until("the group to be swept", () => !groupAlive(started.pid));
    const listed = await call<{ commands: Array<{ status: string; exitCode: number }> }>(tools.background, { action: "list" });
    expect(listed.commands[0]).toMatchObject({ status: "exited", exitCode: 5 });
  });

  // What is *not* promised: a process that leaves the group (a daemon) is nobody's to stop — as with a
  // foreground command. It must not hold up the end of the command it came from, though.
  it.skipIf(spawnSync("perl", ["-MPOSIX", "-e", "1"]).status !== 0)("does not follow a process out of its group, and does not wait on it", async () => {
    const tools = toolsFor();
    const marker = join(workDir, "escaped.pid");
    // The child starts a session of its own, keeps the command's output open, and says who it is.
    const daemon = `perl -MPOSIX -e 'setsid(); open(F, ">escaped.pid"); print F $$; close(F); sleep 20'`;
    const started = await startWith(tools, `${daemon} & until [ -s escaped.pid ]; do sleep 0.02; done; echo left`);
    let escaped: number | undefined;
    try {
      await until("the shell to exit", () => commands.scope("task").list()[0]?.status === "exited");
      escaped = Number(await readFile(marker, "utf8"));
      const begun = Date.now();
      await commands.end("task");
      // Its output was let go of rather than waited for.
      expect(Date.now() - begun).toBeLessThan(3_000);
      await until("the command's own group to be gone", () => !groupAlive(started.pid));
      expect(() => process.kill(escaped!, 0)).not.toThrow();
    } finally {
      if (escaped != null) {
        try {
          process.kill(escaped, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });

  it(`refuses a command past ${MAX_BACKGROUND_COMMANDS} running, and says how to make room`, async () => {
    const tools = toolsFor();
    const running: Started[] = [];
    for (let i = 0; i < MAX_BACKGROUND_COMMANDS; i++) running.push(await startWith(tools, "sleep 30"));
    const before = commands.running().length;
    await expect(call(tools.bash, { command: "sleep 30", run_in_background: true })).rejects.toThrow(
      /4 background commands are already running .*Stop one with the background tool/,
    );
    expect(commands.running().length).toBe(before);
    // Another task has a budget of its own.
    const other = toolsFor("another-task");
    const elsewhere = await startWith(other, "sleep 30");
    expect(elsewhere.status).toBe("started");

    await call(tools.background, { action: "stop", id: running[0]!.id });
    expect((await startWith(tools, "sleep 30")).status).toBe("started");
    // One that exits by itself frees its place too.
    await call(tools.background, { action: "stop", id: running[1]!.id });
    const quick = await startWith(tools, "true");
    await until("the quick one to exit", () => !groupAlive(quick.pid));
    expect((await startWith(tools, "sleep 30")).status).toBe("started");
  });

  it("stops a command that prints past the output limit, and says so where the agent will read it", async () => {
    const limit = 64 * 1024;
    const registry = createBackgroundCommands({ maxOutputBytes: limit, killGraceMs: 200 });
    try {
      const tools = toolsFor("task", registry);
      // `yes` never ends on its own: only the limit can stop it.
      const started = await startWith(tools, "yes vgent");
      await until("the runaway command to be stopped", () => !groupAlive(started.pid));
      const listed = await call<{ commands: Array<{ status: string; note?: string }> }>(tools.background, { action: "list" });
      expect(listed.commands[0]!.status).toBe("exited");
      expect(listed.commands[0]!.note).toBe("[Output exceeded 64 KiB; the command was terminated.]");
      const size = (await stat(started.outputFiles.stdout)).size;
      expect(size).toBeGreaterThan(0);
      expect(size).toBeLessThanOrEqual(limit);
      await until("the note in the log", async () => (await readFile(started.outputFiles.stderr, "utf8")).includes("Output exceeded 64 KiB"));
    } finally {
      await registry.endAll();
    }
  });

  it("runs with the foreground's environment, in the directory asked for", async () => {
    const tools = toolsFor();
    process.env.VGENT_BACKGROUND_TEST_SECRET = "leak";
    try {
      await call(tools.bash, { command: "mkdir sub" });
      const started = await startWith(tools, 'pwd; echo "secret=[$VGENT_BACKGROUND_TEST_SECRET] home=[$HOME]"');
      await until("it to exit", () => !groupAlive(started.pid));
      await until("the log", async () => (await readFile(started.outputFiles.stdout, "utf8")).includes("home="));
      const log = await readFile(started.outputFiles.stdout, "utf8");
      expect(log).toContain(`${workDir}\n`);
      expect(log).toContain("secret=[]");
      expect(log).toContain(`home=[${process.env.HOME ?? ""}]`);

      const inSub = await call<Started>(tools.bash, { command: "pwd", run_in_background: true, working_directory: "sub" });
      pids.push(inSub.pid);
      await until("the log", async () => (await readFile(inSub.outputFiles.stdout, "utf8").catch(() => "")).includes("sub"));
      expect((await readFile(inSub.outputFiles.stdout, "utf8")).trim()).toBe(join(workDir, "sub"));
    } finally {
      delete process.env.VGENT_BACKGROUND_TEST_SECRET;
    }
  });

  it("ends everything an owner started, and refuses a start that was still on its way", async () => {
    const tools = toolsFor();
    const first = await startWith(tools, "sleep 30");
    const second = await startWith(tools, "sleep 30 & sleep 30 & wait");
    const scope = commands.scope("task");
    // Asked for before the turn ended, but not started yet: it is waiting on the disk.
    const late = scope.start({ command: "sleep 30", cwd: workDir, outputDir });
    const ending = commands.end("task");
    await expect(late).rejects.toThrow(/turn that asked for this background command is over/);
    await ending;
    expect(groupAlive(first.pid)).toBe(false);
    expect(groupAlive(second.pid)).toBe(false);
    expect(commands.running()).toEqual([]);
    expect(scope.list()).toEqual([]);

    // The same scope serves the owner's next turn.
    const next = await startWith(tools, "sleep 30");
    expect(scope.list().map((entry) => entry.id)).toEqual([next.id]);
  });

  it("does not start for a call that was already cancelled", async () => {
    const tools = toolsFor();
    const controller = new AbortController();
    controller.abort();
    await expect(call(tools.bash, { command: "sleep 30", run_in_background: true }, controller.signal)).rejects.toThrow();
    expect(commands.running()).toEqual([]);
  });

  it("reports a command that could not be started, and lists nothing for it", async () => {
    const scope = commands.scope("task");
    await expect(scope.start({ command: "true", cwd: join(root, "missing"), outputDir })).rejects.toThrow();
    expect(scope.list()).toEqual([]);
    expect(commands.running()).toEqual([]);
  });

  it("is not offered without a host to end the commands", async () => {
    const tools = createCodingTools({ workDir, outputDir });
    expect(tools.background).toBeUndefined();
    const schema = JSON.stringify(await asSchema(tools.bash!.inputSchema).jsonSchema);
    expect(schema).not.toContain("run_in_background");
    // A model that sends it anyway just gets the command run.
    const result = await call<{ exitCode: number; stdout: string }>(tools.bash, { command: "echo plain", run_in_background: true });
    expect(result).toMatchObject({ exitCode: 0 });
    expect(result.stdout.trim()).toBe("plain");

    // Nor without somewhere for the logs to go.
    expect(createCodingTools({ workDir, background: commands.scope("task") }).background).toBeUndefined();

    const offered = toolsFor();
    expect(JSON.stringify(await asSchema(offered.bash!.inputSchema).jsonSchema)).toContain("run_in_background");
    expect(offered.background!.description!.length).toBeLessThan(200);
  });

  it("does not let a command outlive the host process, even one killed outright", { timeout: 30_000 }, async () => {
    // A host of its own: it starts a silent command, says which, and then just sits there.
    const source = fileURLToPath(new URL("./background.ts", import.meta.url));
    const script = [
      `import { createBackgroundCommands } from ${JSON.stringify(source)};`,
      `const started = await createBackgroundCommands().scope("task").start({ command: "sleep 300", cwd: ${JSON.stringify(workDir)}, outputDir: ${JSON.stringify(outputDir)} });`,
      `console.log(JSON.stringify({ pid: started.pid }));`,
      `setInterval(() => {}, 1000);`,
    ].join("\n");
    const host = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const pid = await new Promise<number>((resolve, reject) => {
        let text = "";
        host.stdout.on("data", (chunk: Buffer) => {
          text += chunk.toString("utf8");
          const line = text.split("\n").find((candidate) => candidate.startsWith("{"));
          if (line != null) resolve((JSON.parse(line) as { pid: number }).pid);
        });
        host.once("exit", (code) => reject(new Error(`the host exited early (${code})`)));
      });
      pids.push(pid);
      expect(groupAlive(pid)).toBe(true);
      // No handler of the host's runs on SIGKILL: only the closed pipe is left to tell the group.
      host.kill("SIGKILL");
      await until("the orphaned command to be killed", () => !groupAlive(pid));
    } finally {
      host.kill("SIGKILL");
    }
  });
});
