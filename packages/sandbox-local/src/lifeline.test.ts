import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupAlive, killGroup, sleep, startHost, until, type Host } from "../../lifeline/src/testing.js";

const sandbox = fileURLToPath(new URL("./index.ts", import.meta.url));
// The built package, as the sandbox itself resolves `@vgent/lifeline`: the registry is one per module instance.
const lifeline = fileURLToPath(new URL("../../lifeline/dist/index.js", import.meta.url));

/**
 * What stands in for a harness bridge: a Node process the sandbox starts with
 * `spawn`, which starts a child of its own (the runtime under the bridge),
 * says who they are, and then never exits by itself — as a bridge that lost
 * its host does not.
 */
const bridge = (marker: string): string =>
  `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
    `const runtime = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 300"], { stdio: "ignore" });` +
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ bridge: process.pid, runtime: runtime.pid }));` +
      `setInterval(() => {}, 1000);`,
  )}`;

describe("a local sandbox's processes and the host that started them", () => {
  let dir: string;
  let groups: number[];
  let hosts: Host[];

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "vgent-sandbox-lifeline-")));
    groups = [];
    hosts = [];
  });

  afterEach(async () => {
    for (const host of hosts) await host.kill();
    for (const pid of groups) killGroup(pid);
    for (const pid of groups) await until(`process group ${pid} to be gone`, () => !groupAlive(pid));
    await rm(dir, { recursive: true, force: true });
  });

  const host = (lines: string[]): Host => {
    const started = startHost(lines.join("\n"));
    hosts.push(started);
    return started;
  };

  const started = async (marker: string): Promise<{ bridge: number; runtime: number }> => {
    await until("the bridge to say who it is", async () => (await readFile(marker, "utf8").catch(() => "")).endsWith("}"));
    return JSON.parse(await readFile(marker, "utf8")) as { bridge: number; runtime: number };
  };

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("kills the bridge and the runtime under it when the host is killed outright", { timeout: 40_000 }, async () => {
    const marker = join(dir, "bridge.json");
    const server = host([
      `import { createLocalSandboxProvider } from ${JSON.stringify(sandbox)};`,
      `const provider = createLocalSandboxProvider({ cwd: ${JSON.stringify(dir)} });`,
      `const session = await provider.createSession({ sessionId: "task-1" });`,
      `const proc = await session.spawn({ command: ${JSON.stringify(bridge(marker))} });`,
      `console.log(JSON.stringify({ pid: proc.pid }));`,
      `setInterval(() => {}, 1000);`,
    ]);
    const { pid } = await server.said<{ pid: number }>();
    groups.push(pid);
    const ids = await started(marker);
    expect(ids.bridge).toBe(pid);
    await server.kill();
    await until("the bridge's group to be killed", () => !groupAlive(pid), 5_000);
    expect(alive(ids.runtime)).toBe(false);
  });

  it("keeps a released bridge up through a clean exit, and hands it to the session that resumes it", { timeout: 60_000 }, async () => {
    const marker = join(dir, "bridge.json");
    const registry = join(dir, "processes");
    // The server that freezes a turn: the bridge is released, then the server exits by itself.
    const first = host([
      `import { openProcessRegistry } from ${JSON.stringify(lifeline)};`,
      `import { createLocalSandboxProvider } from ${JSON.stringify(sandbox)};`,
      `const registry = openProcessRegistry(${JSON.stringify(registry)});`,
      `const provider = createLocalSandboxProvider({ cwd: ${JSON.stringify(dir)} });`,
      `const session = await provider.createSession({ sessionId: "task-1" });`,
      `const proc = await session.spawn({ command: ${JSON.stringify(bridge(marker))} });`,
      `await session.run({ command: "true" });`,
      `await new Promise((resolve) => setTimeout(resolve, 300));`,
      `await provider.release("turn-a");`,
      `console.log(JSON.stringify({ pid: proc.pid }));`,
      `registry.close();`,
      `process.exit(0);`,
    ]);
    const { pid } = await first.said<{ pid: number }>();
    groups.push(pid);
    const ids = await started(marker);
    await first.exited;
    await sleep(1_000);
    expect(groupAlive(pid)).toBe(true);
    expect(alive(ids.runtime)).toBe(true);

    // The next server resumes the session: the bridge is its own now, and `stop()` ends it.
    const second = host([
      `import { openProcessRegistry } from ${JSON.stringify(lifeline)};`,
      `import { createLocalSandboxProvider } from ${JSON.stringify(sandbox)};`,
      `openProcessRegistry(${JSON.stringify(registry)});`,
      `const provider = createLocalSandboxProvider({ cwd: ${JSON.stringify(dir)} });`,
      `const other = await provider.resumeSession({ sessionId: "task-2" });`,
      `await other.stop();`,
      `console.log(JSON.stringify({ step: "other stopped" }));`,
      `const session = await provider.resumeSession({ sessionId: "task-1" });`,
      `await new Promise((resolve) => setTimeout(resolve, 500));`,
      `console.log(JSON.stringify({ step: "resumed" }));`,
      `process.stdin.resume();`,
      `await session.stop();`,
      `console.log(JSON.stringify({ step: "stopped" }));`,
      `setInterval(() => {}, 1000);`,
    ]);
    expect(await second.said()).toEqual({ step: "other stopped" });
    // Another session's stop is not this bridge's end.
    expect(groupAlive(pid)).toBe(true);
    expect(await second.said()).toEqual({ step: "resumed" });
    expect(await second.said()).toEqual({ step: "stopped" });
    expect(groupAlive(pid)).toBe(false);
    expect(alive(ids.runtime)).toBe(false);
  });

  it("kills a resumed bridge with the host that resumed it", { timeout: 60_000 }, async () => {
    const marker = join(dir, "bridge.json");
    const registry = join(dir, "processes");
    const first = host([
      `import { openProcessRegistry } from ${JSON.stringify(lifeline)};`,
      `import { createLocalSandboxProvider } from ${JSON.stringify(sandbox)};`,
      `openProcessRegistry(${JSON.stringify(registry)});`,
      `const provider = createLocalSandboxProvider({ cwd: ${JSON.stringify(dir)} });`,
      `const session = await provider.createSession({ sessionId: "task-1" });`,
      `const proc = await session.spawn({ command: ${JSON.stringify(bridge(marker))} });`,
      `await new Promise((resolve) => setTimeout(resolve, 300));`,
      `await provider.release("turn-a");`,
      `console.log(JSON.stringify({ pid: proc.pid }));`,
      `process.exit(0);`,
    ]);
    const { pid } = await first.said<{ pid: number }>();
    groups.push(pid);
    await started(marker);
    await first.exited;
    const second = host([
      `import { openProcessRegistry } from ${JSON.stringify(lifeline)};`,
      `import { createLocalSandboxProvider } from ${JSON.stringify(sandbox)};`,
      `openProcessRegistry(${JSON.stringify(registry)});`,
      `const provider = createLocalSandboxProvider({ cwd: ${JSON.stringify(dir)} });`,
      `await provider.resumeSession({ sessionId: "task-1" });`,
      `await new Promise((resolve) => setTimeout(resolve, 500));`,
      `console.log(JSON.stringify({ step: "resumed" }));`,
      `setInterval(() => {}, 1000);`,
    ]);
    expect(await second.said()).toEqual({ step: "resumed" });
    expect(groupAlive(pid)).toBe(true);
    await second.kill();
    await until("the resumed bridge to die with its new host", () => !groupAlive(pid), 5_000);
  });
});
