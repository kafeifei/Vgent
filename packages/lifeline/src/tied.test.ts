import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupAlive, killGroup, killPid, pidAlive, sleep, startHost, until, type Host } from "./testing.js";
import { guardProcess, spawnTied } from "./tied.js";

const source = fileURLToPath(new URL("./index.ts", import.meta.url));
const hasPerl = spawnSync("perl", ["-MPOSIX", "-e", "1"]).status === 0;

describe("processes tied to their host", () => {
  let dir: string;
  /** Leaders of every process group a test started. */
  let groups: number[];
  /** Single processes a test started outside those groups. */
  let pids: number[];
  let hosts: Host[];

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "vgent-lifeline-tied-")));
    groups = [];
    pids = [];
    hosts = [];
  });

  afterEach(async () => {
    for (const host of hosts) await host.kill();
    // What a test left running on purpose it has ended itself; this only makes a failed test clean up too.
    for (const pid of groups) killGroup(pid);
    for (const pid of pids) killPid(pid);
    for (const pid of groups) await until(`process group ${pid} to be gone`, () => !groupAlive(pid));
    for (const pid of pids) await until(`process ${pid} to be gone`, () => !pidAlive(pid));
    await rm(dir, { recursive: true, force: true });
  });

  const host = (script: string): Host => {
    const started = startHost(script);
    hosts.push(started);
    return started;
  };

  const numberIn = async (path: string): Promise<number> => {
    await until(`${path} to be written`, async () => Number(await readFile(path, "utf8").catch(() => "")) > 0);
    return Number(await readFile(path, "utf8"));
  };

  it("kills a command's group when the host is killed outright", { timeout: 30_000 }, async () => {
    const tied = host(
      [
        `import { spawnTied } from ${JSON.stringify(source)};`,
        `const { child } = spawnTied("/bin/sh", ["-c", "sleep 300 & sleep 300"], { kind: "test" });`,
        `console.log(JSON.stringify({ pid: child.pid }));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    const { pid } = await tied.said<{ pid: number }>();
    groups.push(pid);
    await sleep(200);
    expect(groupAlive(pid)).toBe(true);
    await tied.kill();
    await until("the orphaned group to be killed", () => !groupAlive(pid), 5_000);
  });

  it.skipIf(!hasPerl)("takes what left the group with it, as long as its parents are still there", { timeout: 30_000 }, async () => {
    const marker = join(dir, "escaped.pid");
    // The child makes itself a session of its own, as an agent's shell commands do, while the command waits on it.
    const escapee = `perl -MPOSIX -e 'setsid(); open(F, ">${marker}"); print F $$; close(F); sleep 300'`;
    const tied = host(
      [
        `import { spawnTied } from ${JSON.stringify(source)};`,
        `const { child } = spawnTied("/bin/sh", ["-c", ${JSON.stringify(`${escapee} & wait`)}], { kind: "test" });`,
        `console.log(JSON.stringify({ pid: child.pid }));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    const { pid } = await tied.said<{ pid: number }>();
    groups.push(pid);
    const escaped = await numberIn(marker);
    groups.push(escaped);
    expect(groupAlive(escaped)).toBe(true);
    await tied.kill();
    await until("the command's group to be killed", () => !groupAlive(pid), 5_000);
    await until("the process that left the group to be killed", () => !groupAlive(escaped), 5_000);
  });

  it("goes on guarding what a command left behind in its group", { timeout: 30_000 }, async () => {
    const marker = join(dir, "left.pid");
    const tied = host(
      [
        `import { spawnTied } from ${JSON.stringify(source)};`,
        `const { child } = spawnTied("/bin/sh", ["-c", ${JSON.stringify(`sleep 300 >/dev/null 2>&1 & echo $! > ${marker}`)}], { kind: "test" });`,
        `child.once("close", (code) => console.log(JSON.stringify({ pid: child.pid, code })));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    // `close` came although the group is not empty: the pipe that guards it is not one the child is waited on for.
    const { pid, code } = await tied.said<{ pid: number; code: number }>();
    groups.push(pid);
    expect(code).toBe(0);
    const left = await numberIn(marker);
    await sleep(500);
    expect(pidAlive(left)).toBe(true);
    await tied.kill();
    await until("what the command left behind to be killed", () => !groupAlive(pid), 5_000);
    expect(pidAlive(left)).toBe(false);
  });

  it("stands down by itself once a command has exited and left nothing", async () => {
    const { child } = spawnTied("/bin/sh", ["-c", "exit 3"], { kind: "test" });
    groups.push(child.pid!);
    const code = await new Promise((resolve) => child.once("close", resolve));
    expect(code).toBe(3);
    await until("the watchdog to stand down", () => !groupAlive(child.pid!), 5_000);
  });

  it("ends what a command left behind when told to, and at once on `cut`", async () => {
    const marker = join(dir, "left.pid");
    const swept = spawnTied("/bin/sh", ["-c", `sleep 300 >/dev/null 2>&1 & echo $! > ${marker}`], { kind: "test", leftovers: "kill" });
    groups.push(swept.child.pid!);
    await new Promise((resolve) => swept.child.once("exit", resolve));
    await until("the leftover to be swept", () => !groupAlive(swept.child.pid!), 5_000);

    const running = spawnTied("/bin/sh", ["-c", "sleep 300"], { kind: "test", immune: true });
    groups.push(running.child.pid!);
    await sleep(100);
    // An immune watchdog outlasts a SIGTERM to the group; the command does not.
    process.kill(-running.child.pid!, "SIGTERM");
    await new Promise((resolve) => running.child.once("exit", resolve));
    running.tie.cut();
    await until("the group to be gone", () => !groupAlive(running.child.pid!), 5_000);
  });

  it("lets a released command outlive a host that exits", { timeout: 30_000 }, async () => {
    const tied = host(
      [
        `import { spawnTied } from ${JSON.stringify(source)};`,
        `const { child, tie } = spawnTied("/bin/sh", ["-c", "sleep 300"], { kind: "test" });`,
        `await new Promise((resolve) => setTimeout(resolve, 200));`,
        `await tie.release("kept-for-test");`,
        `console.log(JSON.stringify({ pid: child.pid }));`,
        `process.exit(0);`,
      ].join("\n"),
    );
    const { pid } = await tied.said<{ pid: number }>();
    groups.push(pid);
    await tied.exited;
    // Long enough for a watchdog that had not stood down to have killed it.
    await sleep(1_000);
    expect(groupAlive(pid)).toBe(true);
    killGroup(pid);
  });

  it("guards a process something else started, and only until it is told the process is done", { timeout: 30_000 }, async () => {
    const guarded = host(
      [
        `import { spawn } from "node:child_process";`,
        `import { guardProcess } from ${JSON.stringify(source)};`,
        `const start = () => spawn("/bin/sh", ["-c", "sleep 300 & sleep 300"], { detached: true, stdio: "ignore" });`,
        `const watched = start();`,
        `guardProcess(watched.pid, { mode: "group", kind: "test" });`,
        `const let_go = start();`,
        `const tie = guardProcess(let_go.pid, { mode: "group", kind: "test" });`,
        // Long enough for both guards to have looked at what they guard.
        `await new Promise((resolve) => setTimeout(resolve, 500));`,
        `tie.done();`,
        `await new Promise((resolve) => setTimeout(resolve, 200));`,
        `console.log(JSON.stringify({ watched: watched.pid, letGo: let_go.pid }));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    const { watched, letGo } = await guarded.said<{ watched: number; letGo: number }>();
    groups.push(watched, letGo);
    expect(groupAlive(watched)).toBe(true);
    await guarded.kill();
    await until("the guarded group to be killed", () => !groupAlive(watched), 5_000);
    await sleep(500);
    expect(groupAlive(letGo)).toBe(true);
    killGroup(letGo);
  });

  it("guards a single process with what descends from it, not its group", { timeout: 30_000 }, async () => {
    const marker = join(dir, "child.pid");
    const guarded = host(
      [
        `import { spawn } from "node:child_process";`,
        `import { guardProcess } from ${JSON.stringify(source)};`,
        // Not detached: it shares the host's group, which must survive it.
        `const server = spawn("/bin/sh", ["-c", ${JSON.stringify(`sleep 300 & echo $! > ${marker}; wait`)}], { stdio: "ignore" });`,
        `guardProcess(server.pid, { mode: "tree", kind: "test" });`,
        `const bystander = spawn("/bin/sh", ["-c", "sleep 300"], { stdio: "ignore" });`,
        `await new Promise((resolve) => setTimeout(resolve, 500));`,
        `console.log(JSON.stringify({ server: server.pid, bystander: bystander.pid }));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    const { server, bystander } = await guarded.said<{ server: number; bystander: number }>();
    const child = await numberIn(marker);
    pids.push(server, child, bystander);
    await guarded.kill();
    await until("the guarded process to be killed", () => !pidAlive(server), 5_000);
    await until("what it started to be killed", () => !pidAlive(child), 5_000);
    await sleep(300);
    // Same group as the host, never guarded: not this guard's to end.
    expect(pidAlive(bystander)).toBe(true);
    killPid(bystander);
  });

  it("leaves a group alone once the process it was shown is gone", async () => {
    // A guard stands outside what it guards and may only kill by number, so it kills only while that number
    // is provably the process it was put next to. With the leader gone it cannot tell, and does nothing.
    const first = spawn("/bin/sh", ["-c", "sleep 300 >/dev/null 2>&1 & sleep 1"], { detached: true, stdio: "ignore" });
    groups.push(first.pid!);
    const tie = guardProcess(first.pid!, { mode: "group", kind: "test" });
    await new Promise((resolve) => first.once("exit", resolve));
    expect(groupAlive(first.pid!)).toBe(true);
    // Closing the pipe is what the host's death looks like to the guard.
    tie.cut();
    await sleep(700);
    expect(groupAlive(first.pid!)).toBe(true);
    killGroup(first.pid!);
  });
});
