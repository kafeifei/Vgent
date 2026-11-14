import { resolveModel } from "@vgent/engine";
import type { LanguageModel } from "ai";
import type { AccountService } from "./accounts/service.js";
import { compactThread } from "./compact.js";
import { NO_MODEL, accountModel, type VgentEngineFactoryOptions } from "./engines/vgent.js";
import { EngineUnavailableError } from "./errors.js";
import type { ModelCatalog } from "./models.js";
import type { RunManager } from "./runs.js";
import type { ProviderStore } from "./store/providers.js";
import type { ThreadPatch, ThreadStore } from "./store/threads.js";
import type { EngineId, Logger, ThreadRecord } from "./types.js";

export function createBackgroundCompaction(deps: {
  /** `compactModel`: the summariser a test hands in; unset, the task's own model is resolved. */
  options: { compactModel?: LanguageModel };
  threads: ThreadStore;
  providers: ProviderStore;
  accounts: Pick<AccountService, "copilot">;
  engineAccounts: NonNullable<VgentEngineFactoryOptions["accounts"]>;
  runs: Pick<RunManager, "resumeInterrupted">;
  log: Logger;
  threadOf(id: string): Promise<ThreadRecord>;
  modelFor(thread: ThreadRecord): Promise<string | undefined>;
  listModels(engine: EngineId, refresh?: boolean): Promise<ModelCatalog>;
}) {
  const { options, threads, providers, accounts, engineAccounts, runs, log, threadOf, modelFor, listModels } = deps;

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

  return compactInBackground;
}
