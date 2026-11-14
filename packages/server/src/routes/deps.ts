/**
 * What the route groups are given. `createApp` builds one of these and hands it
 * to every `register…Routes`; each group names the part it uses in its own
 * signature (`Pick<RouteDeps, …>`), so what a group can reach is on its first line.
 */
import type { Context } from "hono";
import type { AccountService } from "../accounts/service.js";
import type { CreateAppOptions } from "../app.js";
import type { EngineCapabilities } from "../engines/capabilities.js";
import type { EngineRegistry } from "../engines/registry.js";
import type { Files } from "../files.js";
import type { Git } from "../git.js";
import type { HarnessRuntime } from "../harness-runtime.js";
import type { Integrator, TaskTarget } from "../integrate.js";
import type { ModelCatalog } from "../models.js";
import type { QueueStore } from "../queue.js";
import type { HostStores } from "../remote/policy.js";
import type { RunManager } from "../runs.js";
import type { StateClient } from "../state-broadcast.js";
import type { CatalogStore } from "../store/catalog.js";
import type { DraftStore } from "../store/drafts.js";
import type { PlanStore } from "../store/plans.js";
import type { ProjectStore } from "../store/projects.js";
import type { ProviderStore } from "../store/providers.js";
import type { SettingsStore } from "../store/settings.js";
import type { ThreadStore } from "../store/threads.js";
import type { SubscriptionService } from "../subscriptions.js";
import type { EngineId, Logger, Project, ThreadMode, ThreadRecord, ThreadSummary } from "../types.js";
import type { createWorkspaceLifecycle } from "../workspace-lifecycle.js";

type WorkspaceLifecycle = ReturnType<typeof createWorkspaceLifecycle>;

export interface RouteDeps
  extends Pick<WorkspaceLifecycle, "assertSettled" | "claimTransition" | "reclaimFor" | "restoreFor" | "finishTransition" | "waitForTransition"> {
  /** `createApp`'s own options: the test seams and switches a handler reads directly. */
  options: CreateAppOptions;
  dataDir: string;
  log: Logger;

  // Stores and services.
  projects: ProjectStore;
  threads: ThreadStore;
  plans: PlanStore;
  drafts: DraftStore;
  settings: SettingsStore;
  providers: ProviderStore;
  catalog: CatalogStore;
  queue: QueueStore;
  accounts: AccountService;
  subscriptions: SubscriptionService;
  registry: EngineRegistry;
  git: Git;
  files: Files;
  integrator: Integrator;
  /** What the remote page may not open through a task or add as a project. */
  hostStores: HostStores;
  runs: RunManager;
  harnessRuntime: HarnessRuntime;
  /** The engines' runtimes put in order at start-up; an install waits for it. */
  runtimeReady: Promise<void>;
  /** Boot recovery; a route that creates or starts something waits for it. */
  recovered: Promise<void>;

  // Engines.
  asEngine(value: unknown): EngineId | undefined;
  capabilitiesOf(engine: EngineId): EngineCapabilities;
  assertModeSupported(mode: ThreadMode, engine: EngineId): void;
  listModels(engine: EngineId, refresh?: boolean): Promise<ModelCatalog>;

  // A task, its project and its working directory.
  threadOf(id: string): Promise<ThreadRecord>;
  projectOf(thread: ThreadRecord): Promise<Project>;
  targetFor(thread: ThreadRecord): Promise<TaskTarget>;
  targetOf(threadId: string): Promise<TaskTarget>;
  guardRemoteFile(c: Context, root: string, path: string): Promise<void>;
  isLive(thread: ThreadRecord): boolean;
  assertNotLive(thread: ThreadRecord): void;
  assertNotArchived(thread: ThreadRecord): void;
  restat(threadId: string): Promise<void>;
  /** A new task's worktree, made behind the response or before it (`workspace-creation.ts`). */
  createDeferredWorkspace(record: ThreadRecord, project: Project): void;
  createWorkspaceNow(record: ThreadRecord, project: Project): Promise<ThreadRecord>;
  listedThreads(): Promise<ThreadSummary[]>;
  compactInBackground(id: string, startedAt: string, release: () => void): Promise<void>;
  deleteThread(id: string): Promise<void>;

  // The state stream.
  clients: Set<StateClient>;
  buildState(remote?: boolean): Promise<string>;
}
