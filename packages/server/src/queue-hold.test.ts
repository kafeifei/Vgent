import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ModelMessage, TextStreamPart, ToolSet } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type VgentApp } from "./app.js";
import { createEngineRegistry, type EngineFactoryOverride } from "./engines/registry.js";
import { ConflictError } from "./errors.js";
import { createQueueStore } from "./queue.js";
import { createRunManager } from "./runs.js";
import { createProjectStore } from "./store/projects.js";
import { createSettingsStore } from "./store/settings.js";
import { createThreadStore, type ThreadPatch } from "./store/threads.js";
import type { Logger, Project, ThreadRecord } from "./types.js";

/**
 * 排队 on a task that cannot start: its worktree was given back, or was never
 * made. Starting a turn refuses both, so the dispatcher has to leave such a
 * task alone — not take the message, fail, put it back and warn, pass after pass.
 */

const exec = promisify(execFile);
const hasGit = spawnSync("git", ["--version"]).status === 0;

const TOKEN = "test-token-0123456789";
const ORIGIN = "http://127.0.0.1:7414";

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vgent-queue-hold-"));
  dirs.push(dir);
  return dir;
}

/** Everything logged at `warn` or `error`: a queued message that could not be sent is one line of it. */
function recorder() {
  const lines: string[] = [];
  const log: Logger = { info() {}, warn: (message) => { lines.push(message); }, error: (message) => { lines.push(message); } };
  return { lines, log };
}

/** Answers every turn at once; `prompts` is the text each one was started with, in order. */
function instantEngine() {
  const prompts: string[] = [];
  const cwds: string[] = [];
  const textOf = (message: ModelMessage | undefined): string =>
    message == null ? "" : typeof message.content === "string" ? message.content
      : message.content.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("");
  const factory: EngineFactoryOverride = {
    async create(ctx) {
      return {
        hasUnfinishedTurn: () => false,
        async finish() {},
        async destroy() {},
        async stream({ messages }) {
          prompts.push(textOf(messages.at(-1)));
          cwds.push(ctx.project.repoPath);
          return { stream: ReadableStream.from((async function* (): AsyncGenerator<TextStreamPart<ToolSet>> {
            yield { type: "start" };
            yield { type: "text-start", id: "reply" };
            yield { type: "text-delta", id: "reply", text: "好的" };
            yield { type: "text-end", id: "reply" };
          })()) };
        },
      };
    },
  };
  return { factory, prompts, cwds };
}

const RECLAIMED: ThreadPatch = { workspace: { mode: "worktree", path: "/unused", branch: "unused", baseCommit: "unused", reclaimed: true, snapshotPath: "/unused.snapshot" } };

describe("排队派发 of a task that cannot start", () => {
  /** A run manager on its own stores, with the app's `whenWorkspaceReady` rule and a dispatcher it can be asked to run. */
  async function fixture(patch: ThreadPatch) {
    const dir = await tempDir();
    const threads = createThreadStore(dir);
    const projects = createProjectStore(dir);
    const project = await projects.create({ repoPath: dir });
    const engine = instantEngine();
    const queue = createQueueStore(threads);
    const take = vi.spyOn(queue, "take");
    const { lines, log } = recorder();
    const runs = createRunManager({
      threads, projects, settings: createSettingsStore(dir), registry: createEngineRegistry({ "claude-code": engine.factory }),
      dataDir: dir, queue, log, stopTimeoutMs: 50,
      // As `createWorkspaceCreation` has it, less the wait for a creation in flight.
      whenWorkspaceReady: async (id) => {
        const record = await threads.get(id);
        if (record?.workspaceState != null) throw new ConflictError(record.error ?? "工作目录创建被中断，请重新创建任务", "workspace_not_ready");
      },
    });
    cleanups.push(() => runs.stopAll());
    const created = await threads.create({ projectId: project.id, engine: "claude-code", title: "排队" });
    await threads.update(created.id, patch);
    await queue.append(created.id, "第一条", "queue");
    await queue.append(created.id, "第二条", "queue");
    const before = (await threads.get(created.id))!;
    return { threads, runs, engine, take, lines, before, id: created.id };
  }

  it.each([
    ["its worktree was reclaimed", RECLAIMED],
    ["its worktree could not be made", { workspaceState: "failed", error: "fatal: 没建成" }],
    ["its worktree is still being made", { workspaceState: "creating" }],
  ] satisfies [string, ThreadPatch][])("leaves the queue alone while %s, however often it is asked", async (_name, patch) => {
    const f = await fixture(patch);
    for (let pass = 0; pass < 5; pass += 1) await f.runs.dispatchQueue(f.id);
    // Not one message taken, not one start tried, not one warning.
    expect(f.take).toHaveBeenCalledTimes(0);
    expect(f.lines).toEqual([]);
    expect(f.engine.prompts).toEqual([]);
    const after = (await f.threads.get(f.id))!;
    // The task is untouched: the same queue in the same order, nothing of it in the history.
    expect(after.status).toBe("idle");
    expect(after.queue).toEqual(before(f).queue);
    expect(after.queue?.map((item) => item.text)).toEqual(["第一条", "第二条"]);
    expect(after.messages).toEqual([]);
    expect(after.updatedAt).toBe(before(f).updatedAt);
  });

  it("sends the queue by itself once the worktree is there", async () => {
    const f = await fixture({ workspaceState: "creating" });
    await f.runs.dispatchQueue(f.id);
    expect(f.engine.prompts).toEqual([]);
    // What `createDeferredWorkspace` does when the worktree is made: the record, then a look at the queue.
    await f.threads.update(f.id, { workspaceState: undefined });
    await f.runs.dispatchQueue(f.id);
    await expect.poll(() => f.engine.prompts).toEqual(["第一条", "第二条"]);
    await expect.poll(async () => (await f.threads.get(f.id))?.status).toBe("idle");
    expect((await f.threads.get(f.id))?.queue ?? []).toEqual([]);
    expect(f.lines).toEqual([]);
  });

  const before = (f: { before: ThreadRecord }) => f.before;
});

describe.skipIf(!hasGit)("排队 across a worktree's coming and going", () => {
  const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd });

  async function repoWithHistory(): Promise<string> {
    const repo = await tempDir();
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "test@vgent.local");
    await git(repo, "config", "user.name", "Vgent Test");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "tracked.txt"), "one\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "初始");
    return repo;
  }

  function makeApp(dataDir: string, factory: EngineFactoryOverride, log: Logger): VgentApp {
    const app = createApp({ dataDir, token: TOKEN, registry: createEngineRegistry({ "claude-code": factory }), log });
    cleanups.push(() => app.shutdown());
    return app;
  }

  const request = (app: VgentApp, path: string, init?: RequestInit): Promise<Response> =>
    app.app.request(`${ORIGIN}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${TOKEN}`, ...(init?.body != null ? { "content-type": "application/json" } : {}) },
    });
  const postJson = (app: VgentApp, path: string, body: unknown) => request(app, path, { method: "POST", body: JSON.stringify(body) });
  const getThread = async (app: VgentApp, id: string) => (await (await request(app, `/api/threads/${id}`)).json()) as ThreadRecord;
  const queueLines = (lines: readonly string[]) => lines.filter((line) => line.includes("排队消息"));

  it("holds the queue of a reclaimed task without a word, and sends it once the worktree is restored", async () => {
    const engine = instantEngine();
    const { lines, log } = recorder();
    const app = makeApp(await tempDir(), engine.factory, log);
    const project = (await (await postJson(app, "/api/projects", { repoPath: await repoWithHistory() })).json()) as Project;
    const thread = (await (await postJson(app, "/api/threads", { projectId: project.id, engine: "claude-code", workspace: "worktree" })).json()) as ThreadRecord;
    const worktree = thread.workspace?.path;
    expect(worktree).toEqual(expect.any(String));
    expect((await postJson(app, `/api/threads/${thread.id}/workspace/reclaim`, {})).status).toBe(200);

    // Each of these asks the dispatcher to look, as does every host operation that lets go of the task.
    for (const text of ["恢复后先做这个", "再做这个"]) {
      expect((await postJson(app, `/api/threads/${thread.id}/queue`, { text, mode: "queue" })).status).toBe(200);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const held = await getThread(app, thread.id);
    expect(held.status).toBe("idle");
    expect(held.workspace?.reclaimed).toBe(true);
    expect(held.queue?.map((item) => item.text)).toEqual(["恢复后先做这个", "再做这个"]);
    expect(held.queue?.some((item) => item.claimed === true)).toBe(false);
    expect(engine.prompts).toEqual([]);
    expect(queueLines(lines)).toEqual([]);

    // 恢复工作目录: nobody sends anything by hand.
    expect((await postJson(app, `/api/threads/${thread.id}/workspace/restore`, {})).status).toBe(200);
    await expect.poll(() => engine.prompts, { timeout: 15_000 }).toEqual(["恢复后先做这个", "再做这个"]);
    await expect.poll(async () => (await getThread(app, thread.id)).status, { timeout: 15_000 }).toBe("idle");
    const done = await getThread(app, thread.id);
    expect(done.queue ?? []).toEqual([]);
    expect(done.workspace?.reclaimed).toBeUndefined();
    expect(engine.cwds).toEqual([worktree, worktree]);
    expect(queueLines(lines)).toEqual([]);
  }, 30_000);

  it("holds a message queued while the worktree is being made, and sends it when it is there", async () => {
    const repo = await repoWithHistory();
    // `git worktree add` checks out, and the hook holds that open until the test lets go.
    const gate = join(await tempDir(), "go");
    const hook = join(repo, ".git", "hooks", "post-checkout");
    await writeFile(hook, `#!/bin/sh\nwhile [ ! -f '${gate}' ]; do sleep 0.02; done\n`);
    await chmod(hook, 0o755);
    cleanups.push(() => writeFile(gate, ""));

    const engine = instantEngine();
    const { lines, log } = recorder();
    const app = makeApp(await tempDir(), engine.factory, log);
    const project = (await (await postJson(app, "/api/projects", { repoPath: repo })).json()) as Project;
    const thread = (await (await postJson(app, "/api/threads", {
      projectId: project.id, engine: "claude-code", workspace: "worktree", deferWorkspace: true,
    })).json()) as ThreadRecord;
    expect(thread.workspaceState).toBe("creating");
    expect((await postJson(app, `/api/threads/${thread.id}/queue`, { text: "建好后做这个", mode: "queue" })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const waiting = await getThread(app, thread.id);
    expect(waiting).toMatchObject({ status: "idle", workspaceState: "creating" });
    expect(waiting.queue?.map((item) => item.text)).toEqual(["建好后做这个"]);
    expect(waiting.queue?.some((item) => item.claimed === true)).toBe(false);
    expect(engine.prompts).toEqual([]);

    await writeFile(gate, "");
    await expect.poll(() => engine.prompts, { timeout: 15_000 }).toEqual(["建好后做这个"]);
    await expect.poll(async () => (await getThread(app, thread.id)).status, { timeout: 15_000 }).toBe("idle");
    const done = await getThread(app, thread.id);
    expect(done.workspaceState).toBeUndefined();
    expect(done.queue ?? []).toEqual([]);
    expect(engine.cwds).toEqual([done.workspace?.path]);
    expect(queueLines(lines)).toEqual([]);
  }, 30_000);
});
