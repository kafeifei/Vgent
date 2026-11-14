import { createAccountService } from "./accounts/service.js";
import { createAccountRegistry, type AccountRegistry } from "./accounts/registry.js";
import type { GitHubAccounts } from "./accounts/github.js";
import { isAccountId, kindOfAccount } from "./accounts/spec.js";
import { createHostStores, redactSettingsForRemote, REMOTE_REQUEST_HEADER } from "./remote/policy.js";
import { registerRemoteRoutes } from "./remote/routes.js";
import type { RemoteService } from "./remote/service.js";
import { resolveModel } from "@vgent/engine";
import {
  PROVIDER_AGENTS,
  createModelIndex,
  providerModelSpec,
  type ProviderConfig,
} from "@vgent/providers";
import { type LanguageModel } from "ai";
import { Hono, type Context } from "hono";
import { compactThread } from "./compact.js";
import { BadRequestError, ConflictError, EngineUnavailableError, NotFoundError, VgentServerError } from "./errors.js";
import type { EngineRegistry } from "./engines/registry.js";
import { createEngineRegistry, engineIds } from "./engines/registry.js";
import { NO_MODEL, accountModel } from "./engines/vgent.js";
import type { Files } from "./files.js";
import { createFiles } from "./files.js";
import { harnessBootstrapRecipe } from "@vgent/engines";
import type { KeepAwake } from "./keep-awake.js";
import { isHarnessEngineId, type HarnessRuntime } from "./harness-runtime.js";
import { createHarnessRuntime } from "./harness-runtime.js";
import type { Git } from "./git.js";
import { createGit } from "./git.js";
import { projectOfThread } from "./no-project.js";
import { changeStatsOf, createIntegrator, taskTarget, type Integrator, type TaskTarget } from "./integrate.js";
import { contextOptionsFor, createModelCatalog, isWithdrawn, orderBySource, type ModelCatalog, type ModelEntry } from "./models.js";
import { reasoningFor } from "./reasoning.js";
import { createSubscriptionService, markHidden, type ClaudeLoginStatus } from "./subscriptions.js";
import { createQueueStore } from "./queue.js";
import { createRunManager, recoverInterruptedThreads } from "./runs.js";
import { registerStatic } from "./static.js";
import {
  createDraftStore,
} from "./store/drafts.js";
import { createPlanStore } from "./store/plans.js";
import { createProjectStore, type ProjectStore } from "./store/projects.js";
import { createCatalogStore } from "./store/catalog.js";
import { createProviderStore } from "./store/providers.js";
import { createSettingsStore } from "./store/settings.js";
import { createThreadStore, type ThreadPatch } from "./store/threads.js";
import type {
  ChangeStats,
  EngineId,
  Logger,
  Project,
  ThreadMode,
  ThreadRecord,
  ThreadSummary,
  ThreadWorkspace,
} from "./types.js";
import { silentLogger } from "./types.js";
import { exists } from "./workspace.js";
import { createWorkspaceLifecycle, reclaimMissingWorktree } from "./workspace-lifecycle.js";
import { DEFAULT_WORKTREE_MAX_COUNT, enforceWorktreeLimit } from "./worktree-limit.js";
import { failInterruptedSetups, startSetup } from "./worktree-setup.js";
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
import { registerStateRoute, type StateClient } from "./routes/state.js";
import { registerSubscriptionRoutes } from "./routes/subscriptions.js";
import { registerCompactRoute, registerDeleteThreadRoute, registerThreadRoutes } from "./routes/threads.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";

export const VGENT_SERVER_VERSION = "0.0.1";

const STATE_DEBOUNCE_MS = 50;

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
  const registry =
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

  /**
   * 「+N −M」 for one task, against its baseline. Undefined — never an error —
   * whenever there is nothing to measure: a reclaimed worktree, a project that
   * vanished, a directory that is not a repo.
   */
  const changeStatsFor = async (thread: ThreadRecord): Promise<ChangeStats | undefined> => {
    if (thread.workspace?.reclaimed === true || thread.workspaceState != null) return undefined;
    const project = await projectOfThread(projects, dataDir, thread);
    if (project == null) return undefined;
    const target = taskTarget(thread, project);
    return changeStatsOf(await git.changes(target.repoPath, target.baseline));
  };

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
  const runtimeReady = harnessRuntime.recover();

  const pendingWorkspaces = new Map<string, Promise<void>>();
  const whenWorkspaceReady = async (id: string): Promise<void> => {
    await pendingWorkspaces.get(id);
    const record = await threads.get(id);
    if (record?.workspaceState != null) {
      throw new ConflictError(record.error ?? "工作目录创建被中断，请重新创建任务", "workspace_not_ready");
    }
  };

  const runs = createRunManager({
    whenWorkspaceReady,
    whenEngineReady: async (engine) => {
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

  // Nothing on disk can be mid-turn at boot; this process has no runs yet — and
  // a setup that was `running` died with the process that owned it.
  const recovered = threads.list()
    .then(async (summaries) => {
      for (const summary of summaries) {
        if (summary.workspaceState === "creating") {
          await threads.update(summary.id, {
            workspaceState: "failed",
            error: "工作目录创建因服务重启中断，请删除任务后重新创建",
          });
        }
      }
    })
    .then(() => recoverInterruptedThreads(threads, registry, log))
    .then(() => failInterruptedSetups(threads, log))
    .catch((error) => log.warn("恢复中断线程失败", error));
  /**
   * Worktrees deleted while Vgent was not looking — by hand, by another tool's
   * cleanup. Found at boot so the task says 已回收 when it is opened, rather
   * than at the message it can no longer run.
   */
  const reclaimMissingWorktrees = async (): Promise<void> => {
    for (const summary of await threads.list()) {
      const workspace = summary.workspace;
      if (workspace == null || workspace.reclaimed === true || summary.transition != null || summary.workspaceState != null) continue;
      if (await exists(workspace.path)) continue;
      await runs.withIdleThread(summary.id, "回收工作目录", async () => {
        const thread = await threads.get(summary.id);
        const project = thread == null ? undefined : await projects.get(thread.projectId);
        if (thread == null || project == null || thread.transition != null || thread.workspaceState != null) return;
        if ((await reclaimMissingWorktree({ dataDir, threads, project, thread })) != null) log.info(`worktree 已不在磁盘上，记为已回收: ${thread.title}`);
      }).catch((error: unknown) => log.warn(`线程 ${summary.id} 的工作目录不在了，也没能记为已回收`, error));
    }
  };

  /**
   * Tasks whose last turn ended before 收口 existed carry no `changeStats`, so
   * one with real un-integrated work sits in 已完成 instead of 待验收. Counted
   * once, after the trim — a task whose directory that just reclaimed has
   * nothing left to count. A path that is gone is skipped without a word.
   */
  const backfillChangeStats = async (): Promise<void> => {
    for (const summary of await threads.list()) {
      if (summary.changeStats != null || summary.archivedAt != null || summary.workspace?.reclaimed === true) continue;
      const thread = await threads.get(summary.id);
      if (thread == null || thread.changeStats != null || isLive(thread)) continue;
      const stats = await changeStatsFor(thread).catch(() => undefined);
      if (stats != null) await threads.update(thread.id, { changeStats: stats });
    }
  };

  /**
   * 排队 survives a restart: a task that was idle with messages waiting when
   * the process died picks them up now. Crash recovery continues the interrupted
   * goal first; only its successful completion releases queued turns. Manually
   * stopped or failed tasks keep their queues paused.
   */
  const dispatchQueuesAtBoot = async (): Promise<void> => {
    for (const summary of await threads.list()) {
      if (summary.status !== "idle" || summary.archivedAt != null || (summary.queue?.length ?? 0) === 0) continue;
      await runs.dispatchQueue(summary.id).catch((error: unknown) => log.warn(`线程 ${summary.id} 的排队消息没能发出`, error));
    }
  };

  // Detached: trimming snapshots directories and the backfill shells out to
  // git once per task, and the first `/api/state` waits on `recovered` — it
  // must not also wait on housekeeping.
  void recovered
    // Recover execution before worktree reclamation: these tasks still own work.
    .then(async () => {
      for (const summary of await threads.list()) {
        if (summary.restartRecovery != null) await runs.resumeInterrupted(summary.id);
      }
    })
    .then(() => resumeTransitions())
    .then(reclaimMissingWorktrees)
    .then(() => trimWorktrees())
    .then(backfillChangeStats)
    .then(dispatchQueuesAtBoot)
    .catch((error: unknown) => log.warn("补算改动统计失败", error));

  const threadOf = async (id: string): Promise<ThreadRecord> => {
    const thread = await threads.get(id);
    if (thread == null) throw new NotFoundError(`线程不存在: ${id}`, "thread_not_found");
    return thread;
  };

  const projectOf = async (thread: ThreadRecord): Promise<Project> => {
    const project = await projectOfThread(projects, dataDir, thread);
    if (project == null) throw new NotFoundError(`项目不存在: ${thread.projectId}`, "project_not_found");
    return project;
  };

  /**
   * The two directories and the baseline this task's diff is measured against:
   * its own worktree from `workspace.baseCommit`, or the project from the
   * snapshot its first turn started with (`baselineCommit`).
   */
  const targetFor = async (thread: ThreadRecord): Promise<TaskTarget> => {
    // Even a read: `git status` refreshes the index, and the snapshot refuses a tree that moved under it.
    assertSettled(thread);
    if (thread.workspace?.reclaimed === true) throw new ConflictError("此任务的工作目录已回收", "workspace_reclaimed");
    return taskTarget(thread, await projectOf(thread));
  };

  const targetOf = async (threadId: string): Promise<TaskTarget> => targetFor(await threadOf(threadId));

  /**
   * Every route that hands the remote page a file's bytes — or its diff, which
   * shows its text — asks this first. A task can sit in a directory that holds
   * the data dir (the home directory as a project), so the root alone does not
   * keep this machine's own stores out of reach.
   */
  const guardRemoteFile = async (c: Context, root: string, path: string): Promise<void> => {
    if (c.req.header(REMOTE_REQUEST_HEADER) != null) await hostStores.assertReadable(root, path);
  };

  /**
   * A turn that is parked on an approval or a question has no run entry, but its
   * engine is still alive and still owns the working tree — 收口 or 归档
   * underneath it would pull the files out from under a live step.
   */
  const isLive = (thread: ThreadRecord): boolean =>
    runs.isRunning(thread.id) || thread.status === "awaiting-approval" || thread.status === "awaiting-input";

  const assertNotLive = (thread: ThreadRecord): void => {
    if (isLive(thread)) throw new ConflictError("任务还在进行中（等待审批或回答），先处理或停止", "thread_running");
  };

  /**
   * 归档的任务不再往下聊。Every route that starts a turn or lines one up asks
   * this first — sending, queueing, 「发送」 on a queued item, compacting; the
   * queue dispatcher already leaves an archived task alone. 取消归档 is the way back.
   */
  const assertNotArchived = (thread: ThreadRecord): void => {
    if (thread.archivedAt != null) throw new ConflictError("任务已归档，取消归档后才能继续", "thread_archived");
  };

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

  /** Keeps the record's 「+N −M」 current after an action that changed the tree. */
  const restat = async (threadId: string): Promise<void> => {
    const thread = await threads.get(threadId);
    if (thread == null) return;
    const stats = await changeStatsFor(thread).catch((error: unknown) => {
      log.warn(`统计线程 ${threadId} 的改动失败`, error);
      return undefined;
    });
    if (stats != null) await threads.update(threadId, { changeStats: stats });
  };

  /**
   * The project's `include-files` and setup, in the background, on a worktree
   * that has just come to be — made new or put back by 取消归档. A turn waits
   * for it through `whenSetupSettled`.
   */
  const setupWorkspace = (id: string, workspace: ThreadWorkspace, project: Project): void => {
    startSetup({
      dataDir,
      threadId: id,
      workspacePath: workspace.path,
      projectPath: project.repoPath,
      log,
      onStatus: async (setup) => {
        const current = await threads.get(id);
        if (current?.workspace == null) return;
        await threads.update(id, { workspace: { ...current.workspace, setup } });
      },
    });
    void trimWorktrees(id);
  };

  /** What a task list shows: the tasks of a project taken off the sidebar are kept, not listed. */
  const listedThreads = async (): Promise<ThreadSummary[]> => {
    const removed = await projects.removedIds();
    const all = await threads.list();
    return removed.size === 0 ? all : all.filter((thread) => !removed.has(thread.projectId));
  };

  /**
   * 手动 /compact：the in-house engine summarizes in the background and appends
   * the summary as a marker, the history left as it was; a harness receives
   * the native command and keeps ownership of its transcript.
   *
   * In the background because a summary of a long task takes a minute: a
   * request held open that long, once per click, used up the browser's few
   * connections to this server and every other task stalled behind them. One
   * at a time per task; the record says it is going on, so the log and the
   * composer can, and a turn waits for it. The run manager holds the task
   * meanwhile (`claimCompaction`), so no turn can begin under the summary.
   */
  const compactInBackground = async (id: string, startedAt: string, release: () => void): Promise<void> => {
    let outcome: ThreadPatch;
    try {
      const thread = await threadOf(id);
      const spec = await modelFor(thread);
      if (spec == null && options.compactModel == null) throw new EngineUnavailableError(NO_MODEL);
      const model = options.compactModel ?? (await accountModel(spec as string, { copilot: accounts.copilot, accounts: engineAccounts })) ?? resolveModel(spec as string, await providers.list());
      const window = thread.contextWindow ?? (await listModels("vgent").then((catalog) => catalog.models.find((entry) => entry.id === spec)?.contextWindow, () => undefined));
      const marker = await compactThread({ thread, model, ...(window != null ? { window } : {}) });
      // No turn could start meanwhile, so nothing was appended behind our back.
      outcome = { messages: [...(await threadOf(id)).messages, marker], compaction: undefined };
    } catch (error) {
      log.warn(`压缩线程 ${id} 失败`, error);
      const reason = error instanceof Error ? error.message : String(error);
      outcome = { compaction: { startedAt, error: reason.slice(0, 500) } };
    }
    try {
      const settled = await threads.update(id, outcome);
      // Keep the persisted restart intent eligible even if the boot pass had
      // already finished before this compaction began. The claim still holds,
      // so this queues the recovery for release without starting underneath us.
      if (settled.restartRecovery != null) await runs.resumeInterrupted(id);
    } catch (error) {
      log.warn(`保存线程 ${id} 的压缩结果失败`, error);
    } finally {
      release();
    }
  };

  // 自动升级: a minute after start (the first window must not wait on npm), then
  // every six hours. Skipped per engine while a task of it is live, so a busy
  // day simply upgrades at the next quiet tick.
  const RUNTIME_CHECK_MS = 6 * 60 * 60 * 1000;
  const autoUpgradeTick = (): void => {
    void settings
      .get()
      .then((current) => (current.autoUpgradeRuntimes === false ? undefined : harnessRuntime.autoUpgrade()))
      .catch((error: unknown) => log.warn("自动升级引擎运行时失败", error));
  };

  const modelCatalog = createModelCatalog({
    log,
    accounts: { usable: (kind, use) => accounts.usable(kind, use), codexHome: accounts.codexHome },
    anthropicModels: async () => (await catalog.get()).providers.find((entry) => entry.id === "anthropic")?.models ?? [],
    catalogModelOf: async () => createModelIndex((await catalog.get()).providers),
  });

  invalidateModels = () => modelCatalog.invalidate?.();

  /**
   * One engine's catalog with the user's provider models merged in, and the
   * model a task with none named would run on. The list is cached per engine;
   * the default is a setting and the provider list is edited on the settings
   * page, so both are merged per request instead of baked into the cache.
   *
   * `defaultModel` is the last choice while it is still in the list and not
   * switched off, else the first model that is. A model id means something to
   * exactly one engine, so the stored one only answers for the engine it was
   * picked under.
   */
  /**
   * The maker's price for the model behind a row. `modelKey` names it without
   * the route (`codex-subscription/gpt-5.5`, `<provider>/<model>`), which is
   * what the catalog knows it by; a Claude Code alias (`opus`) names no model
   * and gets no price.
   */
  const withCost = (entry: ModelEntry, priceOf: ((modelId: string) => { cost?: ModelEntry["cost"] } | undefined) | undefined): ModelEntry => {
    const model = entry.modelKey != null ? entry.modelKey.slice(entry.modelKey.indexOf("/") + 1) : entry.id;
    const cost = priceOf?.(model)?.cost;
    return cost != null ? { ...entry, cost } : entry;
  };

  const listModels = async (engine: EngineId, refresh = false): Promise<ModelCatalog> => {
    const listing = await modelCatalog.list(engine, { refresh });
    const current = await settings.get();
    const remembered = engine === current.defaultEngine ? current.defaultModel : undefined;
    const known = capabilitiesOf(engine).customProviders ? (await catalog.get()).providers : undefined;
    const modelOf = known != null ? createModelIndex(known) : undefined;
    const hasLogo = new Set(known?.map((entry) => entry.id));
    // An engine without a column of its own lists what is ticked for the agent
    // it rides on, where it speaks that endpoint's protocol.
    const route = registry[engine].providerRoute;
    const agent = route?.agent ?? PROVIDER_AGENTS.find((entry) => entry === engine);
    const agentOf = (provider: ProviderConfig) => {
      const config = agent != null ? provider.agents[agent] : undefined;
      return config != null && (route == null || route.protocols.includes(config.protocol)) ? config : undefined;
    };
    const fromProviders: ModelEntry[] = modelOf != null
      ? (await providers.list()).flatMap((provider) =>
          (agentOf(provider)?.models ?? []).map((model) => {
            const listed = modelOf(model.id);
            // A window the user never stored is the catalog's word for the model.
            const window = model.contextWindow ?? listed?.contextWindow;
            return {
              id: providerModelSpec(provider.id, model.id),
              label: model.label ?? model.id,
              provider: provider.name,
              // One key across the agents it is switched on for: it is one model.
              modelKey: `${provider.id}/${model.id}`,
              source: { kind: "provider" as const, id: provider.id, name: provider.name, ...(hasLogo.has(provider.id) ? { logo: provider.id } : {}) },
              ...(listed?.vendor != null ? { vendor: listed.vendor } : {}),
              ...reasoningFor(engine, listed?.reasoningLevels),
              ...(window != null ? { contextWindow: window } : {}),
              // After the window: Claude Code runs a long-capable model on its standard one.
              ...contextOptionsFor(engine, model.contextWindow, listed?.contextWindow),
            };
          }),
        )
      : [];
    // What the 模型 table switched off stays in the list, marked: see `ModelEntry.hidden`.
    const copilotModels = await accounts.copilotModels(engine, refresh);
    const priceOf = modelOf ?? (await catalog.get().then((snapshot) => createModelIndex(snapshot.providers), () => undefined));
    // Such an engine has no switches of its own either: a model switched off for the agent it rides on is off here too.
    const models = orderBySource([...markHidden([...listing.models, ...copilotModels], current.hiddenModels?.[route?.agent ?? engine]), ...fromProviders], current.providerOrder)
      .map((entry) => withCost(entry, priceOf));
    const usable = models.filter((entry) => entry.hidden !== true);
    const defaultModel = remembered != null && usable.some((entry) => entry.id === remembered) ? remembered : usable[0]?.id;
    return { ...listing, models, ...(defaultModel != null ? { defaultModel } : {}) };
  };

  /**
   * The model a turn runs on: the task's own, unless the list has withdrawn it
   * (see `isWithdrawn`), else the engine's default. No list at all leaves the
   * task as it is, and the engine says what is missing.
   */
  const modelFor = async (thread: ThreadRecord): Promise<string | undefined> => {
    const catalog = await listModels(thread.engine).catch(() => undefined);
    if (catalog == null) return thread.model;
    if (thread.model != null && !isWithdrawn(thread.model, catalog)) return thread.model;
    return catalog.defaultModel ?? thread.model;
  };

  // The three shared accounts bring models; this layer only keeps model switches.
  const subscriptions = createSubscriptionService({
    modelCatalog,
    accounts,
  });

  const clients = new Set<StateClient>();
  let debounce: NodeJS.Timeout | undefined;

  const buildState = async (remote = false) => {
    const current = await settings.get();
    return JSON.stringify({
      projects: await projects.list(),
      threads: await listedThreads(),
      settings: remote ? redactSettingsForRemote(current) : current,
    });
  };

  const broadcast = () => {
    if (debounce != null || clients.size === 0) return;
    debounce = setTimeout(() => {
      debounce = undefined;
      // One serialization shared by every client of a kind; no per-client cloning.
      // A remote session gets the one without the secrets (built only when there
      // is one), and never the other in its place. Each kind, and each client,
      // fails on its own: one that cannot be served does not silence the rest.
      const built = (remote: boolean): Promise<string | undefined> =>
        buildState(remote).catch((error: unknown) => {
          log.warn(remote ? "广播远程状态失败" : "广播状态失败", error);
          return undefined;
        });
      void (async () => {
        const targets = [...clients];
        const [local, remote] = await Promise.all([
          targets.some((client) => !client.remote) ? built(false) : undefined,
          targets.some((client) => client.remote) ? built(true) : undefined,
        ]);
        for (const client of targets) {
          const payload = client.remote ? remote : local;
          if (payload == null) continue;
          try {
            client.send(payload);
          } catch (error) {
            log.warn("推送状态失败", error);
          }
        }
      })();
    }, STATE_DEBOUNCE_MS);
    debounce.unref?.();
  };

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
    registry, git, files, integrator, hostStores, runs, harnessRuntime, runtimeReady, recovered, pendingWorkspaces,
    asEngine, capabilitiesOf, assertModeSupported, listModels,
    threadOf, projectOf, targetFor, targetOf, guardRemoteFile, isLive, assertNotLive, assertNotArchived,
    assertSettled, claimTransition, reclaimFor, restoreFor, finishTransition, waitForTransition,
    restat, setupWorkspace, listedThreads, compactInBackground,
    clients, buildState,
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
  const runtimeTimers: NodeJS.Timeout[] = [];
  if (options.autoUpgradeRuntimes === true) {
    runtimeTimers.push(setTimeout(autoUpgradeTick, 60_000), setInterval(autoUpgradeTick, RUNTIME_CHECK_MS));
    for (const timer of runtimeTimers) timer.unref();
  }
  registerEngineRoutes(app, deps);
  registerSubscriptionRoutes(app, deps);
  registerChatRoutes(app, deps);
  const unsubscribes = [projects.subscribe(broadcast), threads.subscribe(broadcast), settings.subscribe(broadcast)];
  registerStateRoute(app, deps);

  if (options.webDist != null) registerStatic(app, options.webDist, isLoopbackHostname);

  return {
    app,
    projects,
    async shutdown(shutdownOptions) {
      accounts.cancelLogin();
      if (debounce != null) clearTimeout(debounce);
      for (const timer of runtimeTimers) clearTimeout(timer);
      for (const unsubscribe of unsubscribes) unsubscribe();
      clients.clear();
      await Promise.all([runs.stopAll(shutdownOptions), options.remote?.stop()]);
      options.keepAwake?.release();
      // Last: the runs above are what send requests through the Copilot relay.
      await accounts.close();
    },
  };
}
