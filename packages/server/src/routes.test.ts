import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type CreateAppOptions, type VgentApp } from "./app.js";

const TOKEN = "test-token-0123456789";
const ORIGIN = "http://127.0.0.1:7412";

const dirs: string[] = [];
const apps: VgentApp[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.shutdown()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })));
});

async function setup(extra?: Partial<CreateAppOptions>): Promise<VgentApp> {
  const dataDir = await mkdtemp(join(tmpdir(), "vgent-routes-"));
  dirs.push(dataDir);
  const app = createApp({
    ...extra,
    dataDir,
    token: TOKEN,
    probeClaudeLogin: async () => ({ loggedIn: true, email: "dev@example.com" }),
    accountOptions: { probeCodex: async () => ({ codex: { available: false, source: null } }) },
    catalogFetch: async () => {
      throw new Error("offline in tests");
    },
    downloadsDir: join(dataDir, "Downloads"),
  });
  apps.push(app);
  return app;
}

const registered = (app: VgentApp): string[] => app.app.routes.map((route) => `${route.method} ${route.path}`);

/**
 * Every middleware and route of the server, in the order it is registered.
 * Hono matches in this order, so it is part of the behaviour: a guard that
 * moves behind a route no longer guards it, and of two patterns that both fit
 * a path (`/api/accounts/login` and `/api/accounts/:id`) the first one wins.
 *
 * A route that is added goes in here at the place it is registered. A route
 * that *moves* in this list is a change of behaviour and needs its own reason.
 */
const ROUTES = [
  // 守卫: token + loopback Host, then the remote policy, then the thread-id guard.
  "ALL /api/*",
  "ALL /api/*",
  "ALL /api/threads/:id",
  "ALL /api/threads/:id/*",
  "ALL /api/chat/:threadId",
  "ALL /api/chat/:threadId/*",
  "GET /api/health",
  // 远程
  "GET /api/remote",
  "POST /api/remote",
  // 账号
  "GET /api/accounts",
  "POST /api/accounts/login",
  "GET /api/accounts/login",
  "DELETE /api/accounts/login",
  "DELETE /api/accounts/:id",
  "PUT /api/accounts/:id/uses",
  // 项目
  "GET /api/projects",
  "POST /api/projects",
  "POST /api/projects/pick",
  "DELETE /api/projects/:id",
  "GET /api/projects/:id/branch",
  // 改动
  "GET /api/threads/:id/changes",
  "GET /api/threads/:id/changes/file",
  "POST /api/threads/:id/changes/revert",
  // 收口
  "GET /api/threads/:id/integration",
  "POST /api/threads/:id/integrate",
  // 检查点
  "GET /api/threads/:id/checkpoints/preview",
  "POST /api/threads/:id/checkpoints/restore",
  // 文件
  "GET /api/threads/:id/files",
  "GET /api/threads/:id/files/content",
  "GET /api/threads/:id/files/raw",
  "POST /api/threads/:id/files/download",
  "POST /api/threads/:id/files/resolve",
  // 工作目录
  "POST /api/threads/:id/workspace/reclaim",
  "GET /api/threads/:id/workspace/uncommitted",
  "GET /api/threads/:id/workspace/setup-log",
  "POST /api/threads/:id/workspace/restore",
  // 任务
  "GET /api/threads",
  "POST /api/threads",
  "POST /api/threads/:id/fork",
  "GET /api/threads/:id",
  "PATCH /api/threads/:id",
  // 排队
  "POST /api/threads/:id/queue",
  "PUT /api/threads/:id/queue/order",
  "POST /api/threads/:id/queue/:itemId/steer",
  "PATCH /api/threads/:id/queue/:itemId",
  "DELETE /api/threads/:id/queue/:itemId",
  "POST /api/threads/:id/queue/:itemId/send",
  // 计划文档
  "GET /api/threads/:id/plan",
  "PUT /api/threads/:id/plan",
  // 草稿
  "GET /api/drafts/:key",
  "PUT /api/drafts/:key",
  // 压缩、删除
  "POST /api/threads/:id/compact",
  "DELETE /api/threads/:id",
  // 设置
  "GET /api/settings",
  "PUT /api/settings",
  "GET /api/computer-use/cua/status",
  "POST /api/computer-use/cua/start",
  "POST /api/computer-use/cua/permissions",
  "POST /api/computer-use/cua/test",
  "PUT /api/settings/model-picks",
  "PUT /api/settings/provider-order",
  "PUT /api/settings/engine-options",
  "POST /api/settings/allowlist",
  "DELETE /api/settings/allowlist/:tool",
  // 提供商
  "GET /api/providers",
  "GET /api/providers/catalog",
  "GET /api/providers/catalog/:id",
  "POST /api/providers",
  "PATCH /api/providers/:id",
  "DELETE /api/providers/:id",
  "POST /api/providers/discover",
  // 引擎运行时
  "POST /api/runtimes/application/check",
  "GET /api/runtimes/environment",
  "GET /api/runtimes/native-codex",
  "POST /api/runtimes/native-codex/install",
  "POST /api/runtimes/:engine/install",
  "GET /api/runtimes",
  "POST /api/runtimes/check",
  "POST /api/runtimes/:engine/upgrade",
  "POST /api/runtimes/:engine/rollback",
  // 引擎、模型
  "GET /api/engines",
  "GET /api/engines/:engine/models",
  // 订阅
  "GET /api/subscriptions",
  "PUT /api/subscriptions/:id/models",
  // 对话
  "POST /api/chat/:threadId",
  "GET /api/chat/:threadId/stream",
  "POST /api/chat/:threadId/stop",
  // 状态流
  "GET /api/state",
];

describe("注册的路由", () => {
  it("are these, in this order", async () => {
    expect(registered(await setup())).toEqual(ROUTES);
  });

  it("end with the web build's catch-all when one is served, and only then", async () => {
    const webDist = await mkdtemp(join(tmpdir(), "vgent-routes-web-"));
    dirs.push(webDist);
    await writeFile(join(webDist, "index.html"), "<!doctype html>");
    expect(registered(await setup({ webDist }))).toEqual([...ROUTES, "ALL /*"]);
  });

  it("checks the token before the remote policy, and both before the thread-id guard", async () => {
    const app = await setup();
    const remote = { "x-vgent-remote": "1", "content-type": "application/json" };
    // A host-only route asked for from far away: without a token it is nobody (401), with one it is refused as remote (403).
    const anonymous = await app.app.request(`${ORIGIN}/api/settings`, { method: "PUT", headers: remote, body: "{}" });
    expect(anonymous.status).toBe(401);
    const forwarded = await app.app.request(`${ORIGIN}/api/settings`, {
      method: "PUT",
      headers: { ...remote, authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ runMode: "allow-all" }),
    });
    expect(forwarded.status).toBe(403);
    // An id that is not one: nobody without a token, no such thread with one — before any route or store looks.
    const climbing = `${ORIGIN}/api/threads/${encodeURIComponent("../../settings")}`;
    expect((await app.app.request(climbing)).status).toBe(401);
    const guarded = await app.app.request(climbing, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(guarded.status).toBe(404);
    expect(((await guarded.json()) as { error: { code: string } }).error.code).toBe("thread_not_found");
  });
});
