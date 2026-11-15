/**
 * 「这个任务现在能不能跑」— one question, asked wherever a turn is about to be
 * started, continued or promised for later. It used to be written out by hand
 * at each of those places, each with its own subset of the same conditions.
 * This is the one list; what a place leaves out is a row of `RUN_CHECKS`
 * instead of a condition that is simply not there.
 *
 * The rows differ because the code differed before it was gathered here. They
 * are kept as they were: none of the differences is a decision made in this
 * file, and making two rows agree is a change of behaviour, not a tidy-up.
 * A row that was changed since says so, with the date and the defect, and
 * `eligibility.test.ts` holds it against the check it used to be.
 *
 * What a place checks besides — an approval still open, a user message to
 * continue from, a live run, a recovery id that matches, a queue with something
 * in it — stays at that place: it is not a property of the record's lifecycle.
 */
import type { ThreadRecord, ThreadStatus } from "../types.js";

/** Why a task may not run, in the order the conditions are looked at. */
export type RunBlock = "archived" | "transitioning" | "status" | "workspace-pending" | "compacting" | "reclaimed" | "outcome";

/**
 * What a caller looks at besides 已归档 and 归档中 / 恢复中, which block
 * everywhere. Every field is stated in every row.
 */
export interface RunChecks {
  /** The one status the task has to be in; `undefined` does not look at the status. */
  status: ThreadStatus | undefined;
  /** `workspaceState`: a deferred worktree still being created, or one whose creation failed. */
  workspacePending: boolean;
  /** A background 压缩 under way (one that failed is behind the task). */
  compacting: boolean;
  /** `workspace.reclaimed`: the worktree was given back and has to be restored first. */
  reclaimed: boolean;
  /** `outcome`: the task was wound up (收口). */
  outcome: boolean;
}

/** Who asks, and what each of them looks at. */
export const RUN_CHECKS = {
  /**
   * 开始一轮 (`startTurnUnlocked`): the only place that says *why* — each block
   * is its own 409. No status (a turn starts from any), and a wound-up task may
   * run again: starting is what clears its `outcome`.
   */
  start: { status: undefined, workspacePending: true, compacting: true, reclaimed: true, outcome: false },
  /**
   * 排队派发 (`dispatchQueue`): only a clean `idle`, and only where the start
   * it leads to would not be refused. It does not look at the outcome, as the
   * start does not. 2026-11-14: it did not look at the working directory
   * either, so a task whose worktree was reclaimed or never made had its head
   * message taken, refused and put back on every pass.
   */
  queueDispatch: { status: "idle", workspacePending: true, compacting: true, reclaimed: true, outcome: false },
  /** 退出时记下「自动继续」 (`stopTurnUnlocked` with `recoverRunning`): of a turn that is running. */
  recordRecovery: { status: "running", workspacePending: true, compacting: false, reclaimed: true, outcome: true },
  /**
   * 自动继续，开始前 (`resumeInterrupted`): does not look at `workspaceState` —
   * the start it makes refuses that itself, and the catch then lets go of the intent.
   */
  resume: { status: "interrupted", workspacePending: false, compacting: false, reclaimed: true, outcome: true },
  /** 自动继续没能开始 (`resumeInterrupted`'s catch): whether the failure is still worth recording. Any status. */
  resumeFailed: { status: undefined, workspacePending: true, compacting: false, reclaimed: true, outcome: true },
  /**
   * 启动时给出「自动继续」 (`recoverInterruptedThreads`): the status was decided
   * before it asks. Otherwise what the claim below looks at, so that no intent
   * is handed out that could never be claimed (2026-11-14: `workspaceState`
   * was missing here, and a task whose worktree was never made kept one for good).
   */
  bootRecovery: { status: undefined, workspacePending: true, compacting: false, reclaimed: true, outcome: true },
  /** 认领「自动继续」 (`ThreadStore.update` with `consumeRestartRecovery`), inside the write that starts the turn. */
  claimRecovery: { status: "interrupted", workspacePending: true, compacting: false, reclaimed: true, outcome: true },
} as const satisfies Record<string, RunChecks>;

/** The fields of a record the question is asked of. */
export type RunSubject = Pick<ThreadRecord, "status" | "archivedAt" | "transition" | "workspaceState" | "compaction" | "workspace" | "outcome">;

/** The first thing that keeps this task from running, or `undefined` when nothing does. Reads only. */
export function runBlock(thread: RunSubject, checks: RunChecks): RunBlock | undefined {
  if (thread.archivedAt != null) return "archived";
  if (thread.transition != null) return "transitioning";
  if (checks.status != null && thread.status !== checks.status) return "status";
  if (checks.workspacePending && thread.workspaceState != null) return "workspace-pending";
  if (checks.compacting && thread.compaction != null && thread.compaction.error == null) return "compacting";
  if (checks.reclaimed && thread.workspace?.reclaimed === true) return "reclaimed";
  if (checks.outcome && thread.outcome != null) return "outcome";
  return undefined;
}

/** Whether this task may run now, by what the caller looks at. */
export const mayRunNow = (thread: RunSubject, checks: RunChecks): boolean => runBlock(thread, checks) == null;
