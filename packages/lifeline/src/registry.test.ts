import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endKeptProcesses, openProcessRegistry, processTable, recordedProcesses, startedWithin, sweepProcesses, type ProcessEntry } from "./registry.js";
import { groupAlive, killGroup, sleep, startHost, until, type Host } from "./testing.js";
import { adoptKeptProcesses, spawnTied } from "./tied.js";

const source = fileURLToPath(new URL("./index.ts", import.meta.url));

describe("the record of what a host started", () => {
  let root: string;
  let groups: number[];
  let hosts: Host[];
  let opened: Array<{ close(): void }>;

  beforeEach(async () => {
    root = join(await realpath(await mkdtemp(join(tmpdir(), "vgent-lifeline-registry-"))), "processes");
    groups = [];
    hosts = [];
    opened = [];
  });

  afterEach(async () => {
    for (const registry of opened) registry.close();
    for (const host of hosts) await host.kill();
    for (const pid of groups) killGroup(pid);
    for (const pid of groups) await until(`process group ${pid} to be gone`, () => !groupAlive(pid));
    await rm(join(root, ".."), { recursive: true, force: true });
  });

  /** A process group of this test's own, standing in for something an earlier instance started. */
  const leftover = (): { pid: number; spawned: [number, number] } => {
    const before = Date.now();
    const child = spawn("/bin/sh", ["-c", "sleep 300 & sleep 300"], { detached: true, stdio: "ignore" });
    groups.push(child.pid!);
    return { pid: child.pid!, spawned: [before, Date.now()] };
  };

  /** Writes what a dead instance would have left: its directory, and the records in it. */
  const plant = async (entries: ProcessEntry[], instance: { pid: number; spawned: [number, number] } | null = { pid: 2 ** 22 - 3, spawned: [1_000, 2_000] }, into = root): Promise<string> => {
    const dir = join(into, randomUUID());
    await mkdir(dir, { recursive: true });
    if (instance != null) await writeFile(join(dir, "instance.json"), JSON.stringify(instance));
    for (const entry of entries) await writeFile(join(dir, `${entry.pid}.json`), JSON.stringify(entry));
    return dir;
  };

  const entryFor = (process: { pid: number; spawned: [number, number] }, extra: Partial<ProcessEntry> = {}): ProcessEntry => ({
    pid: process.pid,
    group: true,
    spawned: process.spawned,
    kind: "test",
    ...extra,
  });

  it("reads the process table with start times that bracket a spawn", async () => {
    const started = leftover();
    const row = (await processTable()).get(started.pid);
    expect(row).toMatchObject({ pid: started.pid, pgid: started.pid, ppid: process.pid });
    expect(startedWithin(row!, started.spawned)).toBe(true);
    // Another moment is another process, whatever its pid.
    expect(startedWithin(row!, [started.spawned[0] - 60_000, started.spawned[1] - 30_000])).toBe(false);
    expect(startedWithin(row!, [started.spawned[0] + 30_000, started.spawned[1] + 60_000])).toBe(false);
  });

  it("ends what a dead instance left running, and removes its directory", async () => {
    const left = leftover();
    const dir = await plant([entryFor(left, { owner: "task-1" })]);
    const result = await sweepProcesses({ root });
    expect(result.ended.map((entry) => entry.pid)).toEqual([left.pid]);
    // Resolved means gone, not merely signalled.
    expect(groupAlive(left.pid)).toBe(false);
    expect(await readdir(root)).toEqual([]);
    expect(dir.startsWith(root)).toBe(true);
  });

  it("does not touch another root's processes", async () => {
    const mine = leftover();
    const theirs = leftover();
    const other = join(root, "..", "another-data-dir", "processes");
    await plant([entryFor(mine)]);
    await plant([entryFor(theirs)], undefined, other);
    await sweepProcesses({ root });
    expect(groupAlive(mine.pid)).toBe(false);
    await sleep(200);
    expect(groupAlive(theirs.pid)).toBe(true);
    expect((await recordedProcesses(other)).map(({ entry }) => entry.pid)).toEqual([theirs.pid]);
  });

  it("does not touch the processes of an instance that is still running", async () => {
    const child = leftover();
    // The instance that recorded it is alive: this very process stands in for it.
    const started = Date.now() - Math.ceil(process.uptime() * 1000);
    const dir = await plant([entryFor(child)], { pid: process.pid, spawned: [started, Date.now()] });
    const result = await sweepProcesses({ root });
    expect(result).toEqual({ ended: [], kept: [], lingering: [] });
    await sleep(200);
    expect(groupAlive(child.pid)).toBe(true);
    expect((await readdir(dir)).sort()).toEqual([`${child.pid}.json`, "instance.json"].sort());

    // The same record under an instance whose pid now belongs to something else is a leftover.
    await writeFile(join(dir, "instance.json"), JSON.stringify({ pid: process.pid, spawned: [1_000, 2_000] }));
    await sweepProcesses({ root });
    expect(groupAlive(child.pid)).toBe(false);
  });

  it("does not record or sweep under the instance this process opened", async () => {
    const registry = openProcessRegistry(root);
    opened.push(registry);
    const { child } = spawnTied("/bin/sh", ["-c", "sleep 300"], { kind: "test", owner: "task-1" });
    groups.push(child.pid!);
    expect((await recordedProcesses(root)).map(({ entry }) => entry)).toEqual([
      { pid: child.pid, group: true, spawned: [expect.any(Number), expect.any(Number)], kind: "test", owner: "task-1" },
    ]);
    expect(await sweepProcesses({ root })).toEqual({ ended: [], kept: [], lingering: [] });
    expect(groupAlive(child.pid!)).toBe(true);
    // The record goes when the process does.
    killGroup(child.pid!);
    await until("the record to be dropped", async () => (await recordedProcesses(root)).length === 0);
    registry.close();
    expect(await readdir(root)).toEqual([]);
  });

  it("never signals a pid that was reused, or one that is not there", async () => {
    const bystander = leftover();
    const gone = leftover();
    killGroup(gone.pid);
    await until("it to be gone", () => !groupAlive(gone.pid));
    await plant([
      // The pid is alive, but it is not the process the record was written for: that one started long ago.
      entryFor({ pid: bystander.pid, spawned: [Date.now() - 3_600_000, Date.now() - 3_599_000] }),
      entryFor(gone),
    ]);
    const result = await sweepProcesses({ root });
    expect(result.ended).toEqual([]);
    await sleep(200);
    expect(groupAlive(bystander.pid)).toBe(true);
    // Both records named nothing that could be ended; neither is kept around.
    expect(await readdir(root)).toEqual([]);
  });

  it("ignores a record it cannot read, and one that names this process", async () => {
    const dir = await plant([]);
    await writeFile(join(dir, "123.json"), "{ cut short");
    await writeFile(join(dir, `${process.pid}.json`), JSON.stringify(entryFor({ pid: process.pid, spawned: [Date.now() - Math.ceil(process.uptime() * 1000), Date.now()] }, { group: false })));
    await sweepProcesses({ root });
    expect(await readdir(root)).toEqual([]);
  });

  it("spares a kept process exactly as long as its keeper still wants it", async () => {
    const frozen = leftover();
    const plain = leftover();
    await plant([entryFor(frozen, { owner: "task-1", kept: "turn-a" }), entryFor(plain, { owner: "task-1" })]);
    const wanted = new Set(["turn-a"]);
    const keep = (entry: ProcessEntry) => entry.kept != null && wanted.has(entry.kept);

    const first = await sweepProcesses({ root, keep });
    expect(first.kept.map((entry) => entry.pid)).toEqual([frozen.pid]);
    expect(first.ended.map((entry) => entry.pid)).toEqual([plain.pid]);
    expect(groupAlive(plain.pid)).toBe(false);
    expect(groupAlive(frozen.pid)).toBe(true);
    // Still recorded, for the sweep after this one.
    expect((await recordedProcesses(root)).map(({ entry }) => entry.pid)).toEqual([frozen.pid]);

    wanted.clear();
    const second = await sweepProcesses({ root, keep });
    expect(second.ended.map((entry) => entry.pid)).toEqual([frozen.pid]);
    expect(groupAlive(frozen.pid)).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it("ends what was kept for one owner when that owner gives it up", async () => {
    const mine = leftover();
    const other = leftover();
    const running = leftover();
    await plant([entryFor(mine, { owner: "task-1", kept: "turn-a" }), entryFor(other, { owner: "task-2", kept: "turn-b" }), entryFor(running, { owner: "task-1" })]);
    expect(await endKeptProcesses({ root, owner: "task-1" })).toBe(1);
    expect(groupAlive(mine.pid)).toBe(false);
    await sleep(200);
    expect(groupAlive(other.pid)).toBe(true);
    // Not kept: whatever is running for the owner is not this call's business.
    expect(groupAlive(running.pid)).toBe(true);
    expect((await recordedProcesses(root)).map(({ entry }) => entry.pid).sort()).toEqual([other.pid, running.pid].sort());
  });

  it("writes down a released process as kept, and a later host takes it over and dies with it", { timeout: 40_000 }, async () => {
    // First host: starts a runtime, releases it, exits cleanly.
    const first = startHost(
      [
        `import { openProcessRegistry, spawnTied } from ${JSON.stringify(source)};`,
        `const registry = openProcessRegistry(${JSON.stringify(root)});`,
        `const { child, tie } = spawnTied("/bin/sh", ["-c", "sleep 300 & sleep 300"], { kind: "sandbox", owner: "task-1" });`,
        `await new Promise((resolve) => setTimeout(resolve, 200));`,
        `await tie.release("turn-a");`,
        `console.log(JSON.stringify({ pid: child.pid }));`,
        `registry.close();`,
        `process.exit(0);`,
      ].join("\n"),
    );
    hosts.push(first);
    const { pid } = await first.said<{ pid: number }>();
    groups.push(pid);
    await first.exited;
    await sleep(500);
    expect(groupAlive(pid)).toBe(true);
    expect((await recordedProcesses(root)).map(({ entry }) => entry)).toEqual([
      { pid, group: true, spawned: [expect.any(Number), expect.any(Number)], kind: "sandbox", owner: "task-1", kept: "turn-a" },
    ]);

    // Second host: adopts it — recorded as its own now, no longer kept — and is then killed outright.
    const second = startHost(
      [
        `import { adoptKeptProcesses, openProcessRegistry } from ${JSON.stringify(source)};`,
        `openProcessRegistry(${JSON.stringify(root)});`,
        `const ties = await adoptKeptProcesses("task-1");`,
        `await new Promise((resolve) => setTimeout(resolve, 500));`,
        `console.log(JSON.stringify({ adopted: ties.map((tie) => tie.pid) }));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    hosts.push(second);
    expect(await second.said()).toEqual({ adopted: [pid] });
    const records = await recordedProcesses(root);
    expect(records.map(({ entry }) => entry)).toEqual([{ pid, group: true, spawned: [expect.any(Number), expect.any(Number)], kind: "sandbox", owner: "task-1" }]);
    expect(groupAlive(pid)).toBe(true);
    await second.kill();
    await until("the adopted runtime to die with the host that adopted it", () => !groupAlive(pid), 5_000);
    // And the host after that finds the record of a process that is gone, and only tidies up.
    expect(await sweepProcesses({ root })).toEqual({ ended: [], kept: [], lingering: [] });
    expect(await readdir(root)).toEqual([]);
  });

  it("adopts nothing without a registry, and nothing that is not kept for the owner", async () => {
    expect(await adoptKeptProcesses("task-1")).toEqual([]);
    const registry = openProcessRegistry(root);
    opened.push(registry);
    const other = leftover();
    await plant([entryFor(other, { owner: "task-2", kept: "turn-b" })]);
    expect(await adoptKeptProcesses("task-1")).toEqual([]);
    expect(await readFile(join(root, (await readdir(root)).find((name) => name !== registry.id)!, `${other.pid}.json`), "utf8")).toContain("turn-b");
  });
});
