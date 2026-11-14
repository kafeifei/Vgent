/** 引擎: the engines' runtimes (what is installed, installing, upgrading), the capability table, and each engine's model list. */
import type { Hono } from "hono";
import { engineDescriptors } from "../engines/registry.js";
import { BadRequestError, NotFoundError } from "../errors.js";
import { isHarnessEngineId, type HarnessEngineId } from "../harness-runtime.js";
import { ensureNativeCodex, nativeCodexStatus } from "../native-codex-runtime.js";
import { checkApplicationUpdate, runtimeEnvironment } from "../runtime-environment.js";
import type { RouteDeps } from "./deps.js";

export function registerRuntimeRoutes(app: Hono, deps: Pick<RouteDeps, "dataDir" | "log" | "harnessRuntime">): void {
  const { dataDir, log, harnessRuntime } = deps;

  // 引擎能力表. The client shows what an engine can do from this and never
  // branches on its name.
  // --- 引擎运行时 ---------------------------------------------------------
  // Which Claude Code / OpenCode is installed, what the newest is, and moving
  // between them. Codex is pinned with the app: `native-codex` below only
  // reports and downloads that one version. An install takes a while, so both POSTs answer when it is
  // over — with the fresh status, or with why it was refused or rolled back.
  const asRuntimeEngine = (value: string): HarnessEngineId => {
    if (isHarnessEngineId(value)) return value;
    throw new NotFoundError(`${value} 没有可升级的运行时`);
  };
  app.post("/api/runtimes/application/check", async (c) => c.json(await checkApplicationUpdate()));
  app.get("/api/runtimes/environment", async (c) => c.json(await runtimeEnvironment()));
  app.get("/api/runtimes/native-codex", async (c) => c.json(await nativeCodexStatus(dataDir)));
  app.post("/api/runtimes/native-codex/install", async (c) => {
    const status = await nativeCodexStatus(dataDir);
    if (!status.available) return c.json({ error: "当前安装不需要单独下载 Codex。" }, 409);
    void ensureNativeCodex(dataDir).catch(error => log.warn("Codex 首次安装失败", error));
    return c.json({ ...status, phase: status.phase === "ready" ? "ready" : "downloading" }, 202);
  });
  app.post("/api/runtimes/:engine/install", async (c) => {
    const engine = asRuntimeEngine(c.req.param("engine"));
    void harnessRuntime.install(engine).catch(error => log.warn(`${engine} 安装失败`, error));
    return c.json({ accepted: true }, 202);
  });
  app.get("/api/runtimes", async (c) => c.json({ runtimes: await harnessRuntime.status() }));
  app.post("/api/runtimes/check", async (c) => c.json({ runtimes: await harnessRuntime.check() }));
  app.post("/api/runtimes/:engine/upgrade", async (c) =>
    c.json(await harnessRuntime.upgrade(asRuntimeEngine(c.req.param("engine")))),
  );
  app.post("/api/runtimes/:engine/rollback", async (c) =>
    c.json(await harnessRuntime.rollback(asRuntimeEngine(c.req.param("engine")))),
  );
}

export function registerEngineRoutes(app: Hono, deps: Pick<RouteDeps, "registry" | "asEngine" | "listModels">): void {
  const { registry, asEngine, listModels } = deps;

  app.get("/api/engines", (c) => c.json({ engines: engineDescriptors(registry) }));

  app.get("/api/engines/:engine/models", async (c) => {
    const raw = c.req.param("engine");
    const engine = asEngine(raw);
    if (engine == null) throw new BadRequestError(`未知引擎: ${JSON.stringify(raw)}`, "unknown_engine");
    return c.json(await listModels(engine, c.req.query("refresh") === "1"));
  });
}
