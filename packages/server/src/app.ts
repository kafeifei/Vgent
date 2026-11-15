/**
 * `createApp`: the composition root of the server. It makes the stores and
 * services, wires the pieces that hold the logic, and registers the route
 * groups — in one place, in a fixed order (see the registration block).
 * Nothing here handles a request or decides anything about a task.
 */
import { harnessBootstrapRecipe } from "@vgent/engines";
import { sweepProcesses } from "@vgent/lifeline";
import { createModelIndex } from "@vgent/providers";
import { type LanguageModel } from "ai";
import { Hono } from "hono";
import type { GitHubAccounts } from "./accounts/github.js";
import { createAccountRegistry, type AccountRegistry } from "./accounts/registry.js";
import { createAccountService } from "./accounts/service.js";
import { isAccountId, kindOfAccount } from "./accounts/spec.js";
import { startBoot } from "./boot.js";
import { createBackgroundCompaction } from "./compact-background.js";
import type { EngineRegistry } from "./engines/registry.js";
import { createEngineRegistry, engineIds } from "./engines/registry.js";
import { BadRequestError, EngineUnavailableError, VgentServerError } from "./errors.js";
import type { Files } from "./files.js";
import { createFiles } from "./files.js";
import type { Git } from "./git.js";
import { createGit } from "./git.js";
import { isHarnessEngineId, type HarnessRuntime } from "./harness-runtime.js";
import { createHarnessRuntime } from "./harness-runtime.js";
import { createIntegrator, type Integrator } from "./integrate.js";
import type { KeepAwake } from "./keep-awake.js";
import { createModelListing } from "./model-listing.js";
import { createModelCatalog } from "./models.js";
import { processRegistryDir } from "./paths.js";
import { createQueueStore } from "./queue.js";
import { createHostStores } from "./remote/policy.js";
import { registerRemoteRoutes } from "./remote/routes.js";
import type { RemoteService } from "./remote/service.js";
import { registerAccountRoutes } from "./routes/accounts.js";
import { registerChangeRoutes } from "./routes/changes.js";
import { registerChatRoutes } from "./routes/chat.js";
import type { RouteDeps } from "./routes/deps.js";
import { registerDraftRoutes } from "./routes/drafts.js";
import { registerEngineRoutes, registerRuntimeRoutes } from "./routes/engines.js";
import { registerFileRoutes } from "./routes/files.js";
import { isLoopbackHostname, registerGuards } from "./routes/guards.js";
import { registerPlanRoutes } from "./routes/plan.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerProviderRoutes } from "./routes/providers.js";
import { registerQueueRoutes } from "./routes/queue.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerStateRoute } from "./routes/state.js";
import { registerSubscriptionRoutes } from "./routes/subscriptions.js";
import { registerCompactRoute, registerDeleteThreadRoute, registerThreadRoutes } from "./routes/threads.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";
import { createRunManager } from "./runs.js";
import { startRuntimeAutoUpgrade } from "./runtime-auto-upgrade.js";
import { createStateBroadcast } from "./state-broadcast.js";
import { registerStatic } from "./static.js";
import { createCatalogStore } from "./store/catalog.js";
import { createDraftStore } from "./store/drafts.js";
import { createPlanStore } from "./store/plans.js";
import { createProjectStore, type ProjectStore } from "./store/projects.js";
import { createProviderStore } from "./store/providers.js";
import { createSettingsStore } from "./store/settings.js";
import { createThreadStore } from "./store/threads.js";
import { createSubscriptionService, type ClaudeLoginStatus } from "./subscriptions.js";
import { createThreadAccess } from "./thread-access.js";
import { createThreadDeletion } from "./thread-delete.js";
import type { EngineId, Logger, ThreadMode } from "./types.js";
import { silentLogger } from "./types.js";
import { createWorkspaceCreation } from "./workspace-creation.js";
import { createWorkspaceLifecycle } from "./workspace-lifecycle.js";
import { DEFAULT_WORKTREE_MAX_COUNT, enforceWorktreeLimit } from "./worktree-limit.js";

export const VGENT_SERVER_VERSION = "0.0.1";

export interface CreateAppOptions {
  dataDir: string;
  token: string;
  remote?: RemoteService;
  /** Holds off idle sleep while a turn runs. The real server passes one; tests and scratch callers leave the machine alone. */
  keepAwake?: KeepAwake;
  registry?: EngineRegistry;
  /** The `git diff` backend behind the changes routes. Tests inject a shorter-fused one. */
  git?: Git;
  /** The 收口 backend. Tests inject one whose `gh` / `git push` are fakes. */
  integrator?: Integrator;
  /** The working-tree listing backend behind the files routes. */
  files?: Files;
  /** Where 「下载」 puts its copies. The user's Downloads folder; tests point it elsewhere. */
  downloadsDir?: string;
  log?: Logger;
  /** A built `apps/web` to serve at `/`; unset leaves the server API-only. */
  webDist?: string;
  /** How long a stop waits for a run to wind down before forcing its slot open. Tests shorten it. */
  stopTimeoutMs?: number;
  /** The summariser behind `POST /threads/:id/compact`. Unset, the thread's own model is resolved. */
  compactModel?: LanguageModel;
  /** What `POST /api/providers/discover` reaches a provider with. Tests answer for the provider. */
  providerFetch?: typeof globalThis.fetch;
  /** What the provider catalog (models.dev) is downloaded with. Tests answer for it, or refuse. */
  catalogFetch?: typeof globalThis.fetch;
  /** Whether Claude is signed in. Tests answer; production asks the `claude` CLI, per account directory. */
  probeClaudeLogin?: (env?: NodeJS.ProcessEnv) => Promise<ClaudeLoginStatus>;
  /** The account records and the GitHub accounts, shared with remote access. `main.ts` builds them; tests get their own. */
  accountRegistry?: AccountRegistry;
  github?: GitHubAccounts;
  /** Test seams of the account service: the vendor CLIs, the Codex probe, the network. */
  accountOptions?: Pick<Parameters<typeof createAccountService>[0], "cli" | "probeCodex" | "fetch" | "claudeToken">;
  /**
   * The keeper of Claude Code's and Codex's CLI + SDK. Tests pass a fake; left
   * unset the real one is built, but it only checks and upgrades on its own
   * when `autoUpgradeRuntimes` is set — a test server must never reach for npm.
   */
  harnessRuntime?: HarnessRuntime;
  /** Turns on the background check-and-upgrade loop. `main.ts` sets it; tests do not. */
  autoUpgradeRuntimes?: boolean;
  /** Runs inside 归档, after the worktree's changes are captured and before they are sealed. Tests hold an 归档 open — or fail it — here. */
  beforeWorktreeSnapshot?: () => Promise<void>;
}

export interface VgentApp {
  app: Hono;
  /** Exposed so `main.ts` can auto-register the caller's repo at startup without a second store. */
  projects: ProjectStore;
  shutdown(options?: { recoverRunning?: boolean }): Promise<void>;
}

export function createApp(options: CreateAppOptions): VgentApp {
  const log = options.log ?? silentLogger;
  const { dataDir, token } = options;

  const projects = createProjectStore(dataDir, log);
  const threads = createThreadStore(dataDir, log);
  const plans = createPlanStore(dataDir, log);
  const drafts = createDraftStore(dataDir, log);
  const settings = createSettingsStore(dataDir, log);
  const providers = createProviderStore(dataDir, log);
  const catalog = createCatalogStore(dataDir, { log, ...(options.catalogFetch != null ? { fetch: options.catalogFetch } : {}) });
  const queue = createQueueStore(threads);
  let invalidateModels = () => {};

  // What an earlier server of this data directory left running is ended
  // before this one starts anything of its own: an engine process that
  // outlived a crash would otherwise work on the same files as the turn that
  // continues its task. The one thing spared is the runtime of a turn that
  // was frozen on purpose (`EngineRunner.suspend`), and only while the stored
  // state that names it still stands. Nothing is started — no turn, no
  // runtime repair, no worktree — until this has settled; it never rejects.
  const swept = sweepProcesses({
    root: processRegistryDir(dataDir),
    keep: async (entry) => {
      if (entry.owner == null || entry.kept == null) return false;
      const state = await threads.loadHarnessState(entry.owner).catch(() => undefined);
      return state?.continueFrom != null && state.keptRuntime === entry.kept;
    },
  }).then(
    (result) => {
      for (const entry of result.ended) log.warn(`已结束上次运行遗留的进程 ${entry.pid}（${entry.kind}${entry.owner != null ? `，任务 ${entry.owner}` : ""}）`);
      for (const entry of result.lingering) log.warn(`上次运行遗留的进程 ${entry.pid}（${entry.kind}）已发 SIGKILL，但仍在进程表里`);
    },
    (error: unknown) => log.warn("清理上次运行遗留的进程失败", error),
  );
  const accounts = createAccountService({
    dataDir,
    registry: options.accountRegistry ?? createAccountRegistry(dataDir, log),
    ...(options.github ? { github: options.github } : {}),
    ...(options.remote ? { remote: options.remote } : {}),
    ...(options.probeClaudeLogin ? { probeClaude: options.probeClaudeLogin } : {}),
    ...options.accountOptions,
    changed: () => invalidateModels(),
  });
  /** What the engines take from the accounts; a task on an account that is gone stops before it starts. */
  const engineAccounts = {
    claudeEnv: accounts.claudeEnv,
    codexHome: accounts.codexHome,
    bindUsage: accounts.bindUsage,
    copilot: accounts.copilotRoute,
    async ensure(id: string) {
      const account = isAccountId(id) ? (await accounts.list()).accounts.find((entry) => entry.id === id) : undefined;
      const name = isAccountId(id) ? { claude: "Claude", codex: "Codex", github: "GitHub" }[kindOfAccount(id)] : "这个";
      if (account == null) throw new EngineUnavailableError(`这个任务用的 ${name} 账号已经移除了，请换一个模型`, "account_unavailable");
      if (account.loggedIn === false) throw new EngineUnavailableError(`${name} 账号 ${account.email ?? account.username ?? ""} 需要重新登录`.replace("  ", " "), "account_unavailable");
    },
  };
  const registry: EngineRegistry =
    options.registry ??
    createEngineRegistry(undefined, {
      copilot: accounts.copilot,
      accounts: engineAccounts,
      windowOf: async (model) => (await listModels("vgent")).models.find((entry) => entry.id === model)?.contextWindow,
      openCodeModelOf: async (model) => (await listModels("opencode")).models.find((entry) => entry.id === model),
      piModelOf: async (model) => (await listModels("pi")).models.find((entry) => entry.id === model),
    });
  const git = options.git ?? createGit();
  const files = options.files ?? createFiles();
  const integrator = options.integrator ?? createIntegrator({ log });
  /** What the remote page may not open through a task or add as a project (`remote/policy.ts`). */
  const hostStores = createHostStores({ dataDir });

  // The registry is the one list of engines: what exists, what it is called,
  // and what it can do. Nothing below spells an engine id out.
  const ids = engineIds(registry);
  const asEngine = (value: unknown): EngineId | undefined =>
    typeof value === "string" && (ids as readonly string[]).includes(value) ? (value as EngineId) : undefined;
  const capabilitiesOf = (engine: EngineId) => registry[engine].descriptor.capabilities;

  /**
   * 「明说，不装」: an engine that cannot run a read-only turn may not be put in
   * Plan mode at all, whichever half of the pair the request changed.
   */
  const assertModeSupported = (mode: ThreadMode, engine: EngineId): void => {
    if (mode === "plan" && !capabilitiesOf(engine).planMode) {
      throw new BadRequestError(`${registry[engine].descriptor.label} 不支持 Plan 模式`, "plan_unsupported");
    }
  };

  // Reaching a task from a request. The run manager and the workspace lifecycle
  // are built further down and only asked while a request is being served.
  const {
    changeStatsFor, threadOf, projectOf, targetFor, targetOf, guardRemoteFile,
    isLive, assertNotLive, assertNotArchived, restat, listedThreads,
  } = createThreadAccess({
    threads, projects, dataDir, git, log, hostStores,
    runs: { isRunning: (id) => runs.isRunning(id) },
    assertSettled: (thread) => assertSettled(thread),
  });

  // Declared before the run manager, which reports every turn's outcome to it;
  // it asks the run manager back whether an engine is busy, lazily.
  const LIVE_FOR_RUNTIME: readonly string[] = ["running", "awaiting-approval", "awaiting-input"];
  const harnessRuntime: HarnessRuntime =
    options.harnessRuntime ??
    createHarnessRuntime({
      log,
      isBusy: async (engine) =>
        (await threads.list()).some(
          (thread) => thread.engine === engine && (LIVE_FOR_RUNTIME.includes(thread.status) || runs.isRunning(thread.id)),
        ),
      // Like the upgrade, only for the app's own runtimes: a test server must not write into them.
      ...(options.autoUpgradeRuntimes === true ? { bootstrapRecipe: harnessBootstrapRecipe } : {}),
    });
  // An install the last run did not live to finish leaves an engine unable to
  // start, and a new adapter recipe would pull its CLI back to the adapter's
  // pins; putting both in order is the first thing a new run does, asked or
  // not, and no session is created before it is over.
  // After the sweep: an install the last server was in the middle of may still be writing.
  const runtimeReady = swept.then(() => harnessRuntime.recover());

  const { pendingWorkspaces, whenWorkspaceReady, setupWorkspace, createDeferredWorkspace, createWorkspaceNow } = createWorkspaceCreation({
    dataDir, threads, log,
    trimWorktrees: (keep) => trimWorktrees(keep),
    dispatchQueue: (id) => void runs.dispatchQueue(id).catch((error: unknown) => log.warn(`线程 ${id} 的排队消息没能发出`, error)),
  });

  const runs = createRunManager({
    whenWorkspaceReady,
    whenEngineReady: async (engine) => {
      // Every engine, the in-house one included: no turn starts next to a process the last server left.
      await swept;
      if (isHarnessEngineId(engine)) {
        await runtimeReady;
        if (options.autoUpgradeRuntimes === true) await harnessRuntime.install(engine);
      }
    },
    threads,
    projects,
    settings,
    registry,
    dataDir,
    log,
    changeStats: changeStatsFor,
    modelFor: (thread) => modelFor(thread),
    savePlan: (threadId, content) => plans.put(threadId, content).then(() => {}),
    onTurnSettled: ({ engine, ok, produced }) => harnessRuntime.reportTurn(engine, { ok, produced }),
    ...(options.keepAwake != null ? { keepAwake: options.keepAwake } : {}),
    queue,
    ...(options.stopTimeoutMs != null ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
  });

  /** `settings.worktreeMaxCount`, defaulted. */
  const worktreeCap = async (): Promise<number> => (await settings.get()).worktreeMaxCount ?? DEFAULT_WORKTREE_MAX_COUNT;
  /** `keep`: the task whose worktree just came to be, never the one to give it back. */
  const trimWorktrees = (keep?: string): Promise<void> =>
    worktreeCap()
      .then((max) => enforceWorktreeLimit({ dataDir, threads, projects, max, log, withIdleThread: runs.withIdleThread, ...(keep != null ? { keep } : {}) }))
      .then(() => {})
      .catch((error: unknown) => log.warn("回收超额 worktree 失败", error));

  /**
   * 归档 / 取消归档 whose worktree work is still under way, per thread. The
   * record's `transition` is what everyone sees; this is what 删除 waits on,
   * and what turns a second request away before it can start another move
   * underneath the first.
   */
  const { assertSettled, claimTransition, reclaimFor, restoreFor, finishTransition, resumeTransitions, waitForTransition } = createWorkspaceLifecycle({
    dataDir, threads, log, projectOf, threadOf,
    setupWorkspace: (id, workspace, project) => setupWorkspace(id, workspace, project),
    withIdleThread: runs.withIdleThread,
    ...(options.beforeWorktreeSnapshot != null ? { beforeWorktreeSnapshot: options.beforeWorktreeSnapshot } : {}),
  });

  const modelCatalog = createModelCatalog({
    log,
    accounts: { usable: (kind, use) => accounts.usable(kind, use), codexHome: accounts.codexHome },
    anthropicModels: async () => (await catalog.get()).providers.find((entry) => entry.id === "anthropic")?.models ?? [],
    catalogModelOf: async () => createModelIndex((await catalog.get()).providers),
  });

  invalidateModels = () => modelCatalog.invalidate?.();

  const { listModels, modelFor } = createModelListing({ modelCatalog, settings, catalog, providers, registry, accounts, capabilitiesOf });

  // The three shared accounts bring models; this layer only keeps model switches.
  const subscriptions = createSubscriptionService({
    modelCatalog,
    accounts,
  });

  const compactInBackground = createBackgroundCompaction({
    options, threads, providers, accounts, engineAccounts, runs, log, threadOf, modelFor, listModels,
  });
  const deleteThread = createThreadDeletion({
    dataDir, threads, projects, plans, drafts, runs, log, pendingWorkspaces, waitForTransition, projectOf,
  });
  const state = createStateBroadcast({ projects, threads, settings, log, listedThreads });

  // Boot recovery starts here, once everything it reaches for exists. A route
  // that creates or starts something waits for `recovered`.
  const booted = startBoot({
    dataDir, threads, projects, registry, log, runs, changeStatsFor, isLive, resumeTransitions, trimWorktrees,
  });
  const recovered = Promise.all([swept, booted]).then(() => {});

  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof VgentServerError) {
      return c.json(
        { error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) } },
        error.status as 400,
      );
    }
    log.error("未处理的服务端错误", error);
    return c.json({ error: { code: "internal_error", message: "服务器内部错误" } }, 500);
  });

  const deps: RouteDeps = {
    options, dataDir, log,
    projects, threads, plans, drafts, settings, providers, catalog, queue, accounts, subscriptions,
    registry, git, files, integrator, hostStores, runs, harnessRuntime, runtimeReady, recovered,
    asEngine, capabilitiesOf, assertModeSupported, listModels,
    threadOf, projectOf, targetFor, targetOf, guardRemoteFile, isLive, assertNotLive, assertNotArchived,
    assertSettled, claimTransition, reclaimFor, restoreFor, finishTransition, waitForTransition,
    restat, listedThreads, createDeferredWorkspace, createWorkspaceNow, compactInBackground, deleteThread,
    clients: state.clients, buildState: state.buildState,
  };

  // Hono matches in registration order. The guards go first, so they stay ahead
  // of every route; the groups follow in the order their routes have always been
  // registered in. `routes.test.ts` pins the whole list.
  registerGuards(app, { token });
  app.get("/api/health", (c) => c.json({ ok: true, version: VGENT_SERVER_VERSION }));
  registerRemoteRoutes(app, options.remote, accounts.invalidate);
  registerAccountRoutes(app, deps);
  registerProjectRoutes(app, deps);
  registerChangeRoutes(app, deps);
  registerFileRoutes(app, deps);
  registerWorkspaceRoutes(app, deps);
  registerThreadRoutes(app, deps);
  registerQueueRoutes(app, deps);
  registerPlanRoutes(app, deps);
  registerDraftRoutes(app, deps);
  registerCompactRoute(app, deps);
  registerDeleteThreadRoute(app, deps);
  registerSettingsRoutes(app, deps);
  registerProviderRoutes(app, deps);
  registerRuntimeRoutes(app, deps);
  const stopAutoUpgrade = startRuntimeAutoUpgrade({ options, settings, harnessRuntime, log });
  registerEngineRoutes(app, deps);
  registerSubscriptionRoutes(app, deps);
  registerChatRoutes(app, deps);
  state.start();
  registerStateRoute(app, deps);

  if (options.webDist != null) registerStatic(app, options.webDist, isLoopbackHostname);

  return {
    app,
    projects,
    async shutdown(shutdownOptions) {
      accounts.cancelLogin();
      state.stop();
      stopAutoUpgrade();
      await Promise.all([runs.stopAll(shutdownOptions), options.remote?.stop()]);
      options.keepAwake?.release();
      // Last: the runs above are what send requests through the Copilot relay.
      await accounts.close();
    },
  };
}
