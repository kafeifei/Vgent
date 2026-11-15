/**
 * What an earlier server left running is ended before this one starts
 * anything; the one exception is the runtime of a turn frozen on purpose.
 * The leftovers here are real process groups of the test's own, recorded the
 * way a server that is gone would have recorded them. None may be left when a
 * test is over.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextStreamPart, ToolSet, UIMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupAlive, killGroup, sleep, until } from "../../lifeline/src/testing.js";
import { createApp } from "./app.js";
import { createEngineRegistry, type EngineContext, type EngineFactoryOverride } from "./engines/registry.js";
import { processRegistryDir } from "./paths.js";
import { createProjectStore } from "./store/projects.js";
import { createThreadStore } from "./store/threads.js";
import type { HarnessState } from "./types.js";

let dir: string;
/** Leaders of every process group a test started. */
let groups: number[];
let cleanups: Array<() => Promise<void>>;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "vgent-process-sweep-")));
  groups = [];
  cleanups = [];
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const pid of groups) killGroup(pid);
  for (const pid of groups) await until(`process group ${pid} to be gone`, () => !groupAlive(pid));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("what an earlier server left running, when the next one starts", () => {
  const appTestOptions = {
    probeClaudeLogin: async () => ({ loggedIn: false }),
    accountOptions: { probeCodex: async () => ({ codex: { available: false, source: null } }) },
    catalogFetch: async () => {
      throw new Error("offline test");
    },
  };
  const token = "process-lifetime-token";

  /** A process group of this test's own, standing in for an engine process of an earlier server. */
  const leftover = (): { pid: number; spawned: [number, number] } => {
    const before = Date.now();
    const child = spawn("/bin/sh", ["-c", "sleep 300 & sleep 300"], { detached: true, stdio: "ignore" });
    groups.push(child.pid!);
    return { pid: child.pid!, spawned: [before, Date.now()] };
  };

  /** The directory a server instance that is gone would have left under `dataDir`. */
  const plant = async (
    dataDir: string,
    records: Array<{ process: { pid: number; spawned: [number, number] }; owner?: string; kept?: string }>,
    instance: { pid: number; spawned: [number, number] } = { pid: 2 ** 22 - 5, spawned: [1_000, 2_000] },
  ): Promise<void> => {
    const instanceDir = join(processRegistryDir(dataDir), randomUUID());
    await mkdir(instanceDir, { recursive: true });
    await writeFile(join(instanceDir, "instance.json"), JSON.stringify(instance));
    for (const record of records) {
      await writeFile(
        join(instanceDir, `${record.process.pid}.json`),
        JSON.stringify({
          pid: record.process.pid,
          group: true,
          spawned: record.process.spawned,
          kind: "sandbox",
          ...(record.owner != null ? { owner: record.owner } : {}),
          ...(record.kept != null ? { kept: record.kept } : {}),
        }),
      );
    }
  };

  /** A harness engine whose `create` reports what was still running when a turn was about to start. */
  function engine(watch: () => number[]) {
    const created: Array<{ ctx: EngineContext; alive: number[] }> = [];
    const factory: EngineFactoryOverride = {
      async create(ctx) {
        created.push({ ctx, alive: watch().filter(groupAlive) });
        return {
          hasUnfinishedTurn: () => false,
          async finish() {},
          async destroy() {},
          async stream() {
            return {
              stream: ReadableStream.from(
                (async function* (): AsyncGenerator<TextStreamPart<ToolSet>> {
                  yield { type: "start" };
                  yield { type: "text-start", id: "reply" };
                  yield { type: "text-delta", id: "reply", text: "好" };
                  yield { type: "text-end", id: "reply" };
                })(),
              ),
            };
          },
        };
      },
    };
    return { factory, created };
  }

  async function fixture(watch: () => number[] = () => []) {
    const fake = engine(watch);
    const threads = createThreadStore(dir);
    const project = await createProjectStore(dir).create({ repoPath: dir });
    const registry = createEngineRegistry({ "claude-code": fake.factory });
    const thread = await threads.create({ projectId: project.id, engine: "claude-code", title: "遗留进程" });
    const start = () => {
      const app = createApp({ dataDir: dir, token, registry, ...appTestOptions });
      cleanups.push(() => app.shutdown());
      return app;
    };
    /** Resolves once the server has put the last run in order — records and processes. */
    const booted = async (app: ReturnType<typeof createApp>): Promise<void> => {
      const response = await app.app.request("/api/threads", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(400);
    };
    return { fake, threads, thread, start, booted };
  }

  const user = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
  const awaitingApproval = (): UIMessage[] => [
    user("u1", "改一下导出"),
    {
      id: "a1",
      role: "assistant",
      parts: [{ type: "tool-bash", toolCallId: "call-1", state: "approval-requested", input: { command: "rm -rf build" }, approval: { id: "approval-1" } }],
    } as UIMessage,
  ];
  const suspended = (threadId: string, keptRuntime: string): HarnessState =>
    ({
      version: 1,
      sessionId: threadId,
      continueFrom: { type: "continue-turn", harnessId: "fake", specificationVersion: "harness-v1", data: { bridge: { port: 1, token: "x" } } },
      keptRuntime,
      updatedAt: new Date().toISOString(),
    }) as unknown as HarnessState;

  it("ends a leftover of the same data directory and leaves another data directory's alone", async () => {
    const f = await fixture();
    const mine = leftover();
    const theirs = leftover();
    const other = join(dir, "another-data-dir");
    await plant(dir, [{ process: mine, owner: f.thread.id }]);
    await plant(other, [{ process: theirs, owner: f.thread.id }]);
    await f.booted(f.start());
    expect(groupAlive(mine.pid)).toBe(false);
    expect(groupAlive(theirs.pid)).toBe(true);
    expect(await readdir(processRegistryDir(dir))).toEqual([]);
    expect(await readdir(processRegistryDir(other))).toHaveLength(1);
  });

  it("leaves the processes of an instance that is still alive, and a pid that is someone else's now", async () => {
    const f = await fixture();
    const live = leftover();
    const reused = leftover();
    const started = Date.now() - Math.ceil(process.uptime() * 1000);
    // This test process stands in for a server that is still running on the directory.
    await plant(dir, [{ process: live }], { pid: process.pid, spawned: [started, Date.now()] });
    // A dead instance's record whose pid has since been given to something else.
    await plant(dir, [{ process: { pid: reused.pid, spawned: [Date.now() - 7_200_000, Date.now() - 7_199_000] } }]);
    await f.booted(f.start());
    await sleep(200);
    expect(groupAlive(live.pid)).toBe(true);
    expect(groupAlive(reused.pid)).toBe(true);
  });

  it("spares the runtime of a frozen turn while its state still refers to it, and ends it once it does not", async () => {
    const f = await fixture();
    const frozen = leftover();
    const stale = leftover();
    await f.threads.update(f.thread.id, { status: "awaiting-approval", messages: awaitingApproval() });
    await f.threads.saveHarnessState(f.thread.id, suspended(f.thread.id, "turn-now"));
    await plant(dir, [
      { process: frozen, owner: f.thread.id, kept: "turn-now" },
      // Kept once, for a turn the stored state no longer names.
      { process: stale, owner: f.thread.id, kept: "turn-before" },
    ]);
    const first = f.start();
    await f.booted(first);
    expect(groupAlive(stale.pid)).toBe(false);
    expect(groupAlive(frozen.pid)).toBe(true);
    expect((await f.threads.get(f.thread.id))?.status).toBe("awaiting-approval");
    await first.shutdown();

    // Nobody answered, and the state is cleared: the next server has no reason left to spare it.
    const { continueFrom: _gone, ...rest } = (await f.threads.loadHarnessState(f.thread.id))!;
    await f.threads.saveHarnessState(f.thread.id, rest as HarnessState);
    await f.booted(f.start());
    expect(groupAlive(frozen.pid)).toBe(false);
    expect(await readdir(processRegistryDir(dir))).toEqual([]);
  });

  it("ends a frozen turn's runtime when a fresh prompt abandons the turn, before the new turn starts", async () => {
    const frozen = leftover();
    const f = await fixture(() => [frozen.pid]);
    await f.threads.update(f.thread.id, { status: "awaiting-approval", messages: awaitingApproval() });
    await f.threads.saveHarnessState(f.thread.id, suspended(f.thread.id, "turn-now"));
    await plant(dir, [{ process: frozen, owner: f.thread.id, kept: "turn-now" }]);
    const app = f.start();
    await f.booted(app);
    expect(groupAlive(frozen.pid)).toBe(true);
    const response = await app.app.request(`/api/chat/${f.thread.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [...awaitingApproval(), user("u2", "算了，换个做法")] }),
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    await expect.poll(() => f.fake.created.length).toBe(1);
    // The engine was built for the new prompt only after the old runtime was gone, and was not handed it.
    expect(f.fake.created[0]!.alive).toEqual([]);
    expect(f.fake.created[0]!.ctx.harnessState?.continueFrom).toBeUndefined();
    expect(groupAlive(frozen.pid)).toBe(false);
    expect((await f.threads.loadHarnessState(f.thread.id))?.continueFrom).toBeUndefined();
  });

  it("停止 on a turn an earlier server froze ends its runtime, closes its card and leaves the task 已中断", async () => {
    const frozen = leftover();
    const f = await fixture();
    await f.threads.update(f.thread.id, { status: "awaiting-approval", messages: awaitingApproval() });
    await f.threads.saveHarnessState(f.thread.id, suspended(f.thread.id, "turn-now"));
    await plant(dir, [{ process: frozen, owner: f.thread.id, kept: "turn-now" }]);
    const app = f.start();
    await f.booted(app);
    expect(groupAlive(frozen.pid)).toBe(true);

    const response = await app.app.request(`/api/chat/${f.thread.id}/stop`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(204);
    const stopped = (await f.threads.get(f.thread.id))!;
    expect(stopped.status).toBe("interrupted");
    expect(stopped.messages.at(-1)!.parts[0]).toMatchObject({ state: "output-error" });
    expect(groupAlive(frozen.pid)).toBe(false);
    expect((await f.threads.loadHarnessState(f.thread.id))?.continueFrom).toBeUndefined();
    // No engine was built to do it.
    expect(f.fake.created).toHaveLength(0);
  });

  it("停止 on a turn that was only waiting in the record closes its card too", async () => {
    const f = await fixture();
    // The in-house engine keeps the whole turn in the record: the boot leaves its card open.
    const waiting = await f.threads.create({ projectId: f.thread.projectId, engine: "vgent", title: "等在记录里" });
    await f.threads.update(waiting.id, { status: "awaiting-approval", messages: awaitingApproval() });
    const app = f.start();
    await f.booted(app);
    expect((await f.threads.get(waiting.id))!.status).toBe("awaiting-approval");
    const response = await app.app.request(`/api/chat/${waiting.id}/stop`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(204);
    const stopped = (await f.threads.get(waiting.id))!;
    expect(stopped.status).toBe("interrupted");
    expect(stopped.messages.at(-1)!.parts[0]).toMatchObject({ state: "output-error" });
  });

  it("makes the turn that continues a crashed task wait until the old processes are gone", async () => {
    const old = leftover();
    const f = await fixture(() => [old.pid]);
    // The task was mid-turn when the server died: boot recovery continues it by itself.
    await f.threads.update(f.thread.id, { status: "running", messages: [user("u1", "修复导出并交付")] });
    await plant(dir, [{ process: old, owner: f.thread.id }]);
    f.start();
    await expect.poll(() => f.fake.created.length, { timeout: 10_000 }).toBe(1);
    expect(f.fake.created[0]!.alive).toEqual([]);
    expect(groupAlive(old.pid)).toBe(false);
    await expect.poll(async () => (await f.threads.get(f.thread.id))?.status, { timeout: 10_000 }).toBe("idle");
  });
});
