/**
 * What the server starts dies with it. Every test here runs a real host
 * process that starts a small stand-in for a vendor runtime through the
 * server's own code, kills the host outright, and expects the stand-in gone.
 * None may be left when a test is over.
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupAlive, killGroup, startHost, until, type Host } from "../../lifeline/src/testing.js";

const serverDir = fileURLToPath(new URL("..", import.meta.url));
const sourceOf = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

let dir: string;
/** Leaders of every process group a test started. */
let groups: number[];
let hosts: Host[];
let cleanups: Array<() => Promise<void>>;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "vgent-process-lifetime-")));
  groups = [];
  hosts = [];
  cleanups = [];
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const host of hosts) await host.kill();
  for (const pid of groups) killGroup(pid);
  for (const pid of groups) await until(`process group ${pid} to be gone`, () => !groupAlive(pid));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const pidIn = async (path: string): Promise<number> => {
  await until(`${path} to be written`, async () => Number(await readFile(path, "utf8").catch(() => "")) > 0);
  return Number(await readFile(path, "utf8"));
};

describe("what the server starts, when the server is killed outright", () => {
  // Bare imports of these hosts resolve as the server's own do.
  const host = (lines: string[]): Host => {
    const started = startHost(lines.join("\n"), { cwd: serverDir });
    hosts.push(started);
    return started;
  };

  it("kills the native Codex app-server and what it started", { timeout: 40_000 }, async () => {
    const marker = join(dir, "codex.pid");
    // What stands in for the native binary: it takes the app-server's arguments, starts a helper, and stays.
    const binary = join(dir, "codex-stand-in");
    await writeFile(binary, `#!/bin/sh\necho $$ > ${JSON.stringify(marker)}\nsleep 300 &\nwait\n`);
    await chmod(binary, 0o755);
    const server = host([
      `import { CodexAppServer } from ${JSON.stringify(sourceOf("./engines/codex-app-server.ts"))};`,
      `new CodexAppServer({ cwd: ${JSON.stringify(dir)}, env: process.env, nativeCommand: ${JSON.stringify(binary)}, owner: "task-1" });`,
      // The guard has looked at the process it guards by then.
      `await new Promise((resolve) => setTimeout(resolve, 500));`,
      `console.log(JSON.stringify({ ready: true }));`,
      `setInterval(() => {}, 1000);`,
    ]);
    const pid = await pidIn(marker);
    groups.push(pid);
    await server.said();
    expect(groupAlive(pid)).toBe(true);
    await server.kill();
    await until("the Codex group to be killed", () => !groupAlive(pid), 5_000);
  });

  it("kills a command the Pi Durable engine is running", { timeout: 40_000 }, async () => {
    const marker = join(dir, "pi.pid");
    const server = host([
      `import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";`,
      `import { createTiedPiEnv } from ${JSON.stringify(sourceOf("./engines/pi-env.ts"))};`,
      `const env = createTiedPiEnv({ cwd: ${JSON.stringify(dir)}, owner: "task-1" });`,
      `void env.exec(${JSON.stringify(`echo $$ > ${marker}; sleep 300 & sleep 300`)}, undefined, BACKGROUND_CONTEXT);`,
      `await new Promise((resolve) => setTimeout(resolve, 800));`,
      `console.log(JSON.stringify({ ready: true }));`,
      `setInterval(() => {}, 1000);`,
    ]);
    const pid = await pidIn(marker);
    groups.push(pid);
    await server.said();
    expect(groupAlive(pid)).toBe(true);
    await server.kill();
    await until("the command's group to be killed", () => !groupAlive(pid), 5_000);
  });

  it("stops guarding a Pi command once it has returned", { timeout: 40_000 }, async () => {
    const server = host([
      `import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";`,
      `import { execFileSync } from "node:child_process";`,
      `import { createTiedPiEnv } from ${JSON.stringify(sourceOf("./engines/pi-env.ts"))};`,
      `const env = createTiedPiEnv({ cwd: ${JSON.stringify(dir)}, owner: "task-1" });`,
      `const guards = () => execFileSync("/bin/ps", ["-axo", "ppid=,command="], { encoding: "utf8" }).split("\\n")`,
      `  .filter((line) => line.trim().startsWith(String(process.pid) + " ") && line.includes("vgent-guard")).length;`,
      `const running = env.exec("sleep 1; echo done", undefined, BACKGROUND_CONTEXT);`,
      `await new Promise((resolve) => setTimeout(resolve, 500));`,
      `const during = guards();`,
      `const result = await running;`,
      `await new Promise((resolve) => setTimeout(resolve, 500));`,
      `console.log(JSON.stringify({ ok: result.ok, during, after: guards() }));`,
      `process.exit(0);`,
    ]);
    // One guard while the command ran, none once it had returned.
    expect(await server.said()).toEqual({ ok: true, during: 1, after: 0 });
  });

  // Neither is started in a group of its own: each is one process, guarded with what it starts.
  it.each([
    {
      what: "a runtime install",
      lines: (marker: string) => [
        `import { defaultRun } from ${JSON.stringify(sourceOf("./harness-runtime.ts"))};`,
        `void defaultRun("/bin/sh", ["-c", ${JSON.stringify(`echo $$ > ${marker}; sleep 300 & wait`)}], ${JSON.stringify(tmpdir())}).catch(() => {});`,
      ],
    },
    {
      what: "a vendor CLI signing in",
      lines: (marker: string) => [
        `import { runCliLogin } from ${JSON.stringify(sourceOf("./accounts/cli-login.ts"))};`,
        `runCliLogin({ command: "/bin/sh", args: ["-c", ${JSON.stringify(`echo $$ > ${marker}; sleep 300 & wait`)}], env: process.env, match: () => undefined });`,
      ],
    },
  ])("kills $what", { timeout: 40_000 }, async ({ lines }) => {
    const marker = join(dir, "single.pid");
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const server = host([...lines(marker), `await new Promise((resolve) => setTimeout(resolve, 800));`, `console.log(JSON.stringify({ ready: true }));`, `setInterval(() => {}, 1000);`]);
    const pid = await pidIn(marker);
    cleanups.push(async () => {
      if (alive(pid)) process.kill(pid, "SIGKILL");
      await until(`process ${pid} to be gone`, () => !alive(pid));
    });
    await server.said();
    expect(alive(pid)).toBe(true);
    await server.kill();
    await until("the process to be killed", () => !alive(pid), 5_000);
  });

  it("kills a worktree setup step", { timeout: 40_000 }, async () => {
    const marker = join(dir, "setup.pid");
    const workspace = join(dir, "worktree");
    await mkdir(workspace);
    // Where the setup's log goes; the server has made it by the time a setup runs.
    await mkdir(join(dir, "data", "workspaces"), { recursive: true });
    const server = host([
      `import { runSetup } from ${JSON.stringify(sourceOf("./worktree-setup.ts"))};`,
      `void runSetup({ dataDir: ${JSON.stringify(join(dir, "data"))}, threadId: "task-1", workspacePath: ${JSON.stringify(workspace)}, projectPath: ${JSON.stringify(dir)},`,
      `  spec: { kind: "commands", configPath: ${JSON.stringify(join(dir, "worktrees.json"))}, key: "setup-worktree", commands: [${JSON.stringify(`echo $$ > ${marker}; sleep 300 & sleep 300`)}] } });`,
      `setInterval(() => {}, 1000);`,
    ]);
    const pid = await pidIn(marker);
    groups.push(pid);
    expect(groupAlive(pid)).toBe(true);
    await server.kill();
    await until("the setup step's group to be killed", () => !groupAlive(pid), 5_000);
  });
});
