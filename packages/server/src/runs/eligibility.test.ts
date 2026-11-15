import { describe, expect, it } from "vitest";
import type { ThreadStatus } from "../types.js";
import { mayRunNow, runBlock, RUN_CHECKS, type RunSubject } from "./eligibility.js";

/**
 * Every lifecycle state a record can be in, as far as the question goes: all
 * six statuses, and each of the other fields absent and in each of its forms.
 */
const STATUSES: readonly ThreadStatus[] = ["idle", "running", "awaiting-approval", "awaiting-input", "interrupted", "error"];
const subjects: RunSubject[] = [];
for (const status of STATUSES) {
  for (const archivedAt of [undefined, "2026-11-14T00:00:00.000Z"]) {
    for (const transition of [undefined, "archiving", "unarchiving"] as const) {
      for (const workspaceState of [undefined, "creating", "failed"] as const) {
        for (const compaction of [undefined, { startedAt: "t" }, { startedAt: "t", error: "没压成" }]) {
          for (const workspace of [undefined, { reclaimed: false }, { reclaimed: true }]) {
            for (const outcome of [undefined, "committed"]) {
              subjects.push({
                status,
                ...(archivedAt != null ? { archivedAt } : {}),
                ...(transition != null ? { transition } : {}),
                ...(workspaceState != null ? { workspaceState } : {}),
                ...(compaction != null ? { compaction } : {}),
                ...(workspace != null ? { workspace: { mode: "worktree", path: "/w", branch: "b", baseCommit: "c", ...workspace } } : {}),
                ...(outcome != null ? { outcome } : {}),
              } as RunSubject);
            }
          }
        }
      }
    }
  }
}

/**
 * The conditions as each place spelled them out before they were gathered into
 * `runBlock`, copied from that code. The predicate has to agree with every one
 * of them on every record.
 */
const before = {
  /** `startTurnUnlocked`: the error code of the first throw, or none. */
  start: (thread: RunSubject): string | undefined => {
    if (thread.archivedAt != null) return "thread_archived";
    if (thread.transition != null) return "thread_transitioning";
    if (thread.workspaceState != null) return "workspace_not_ready";
    if (thread.compaction != null && thread.compaction.error == null) return "thread_compacting";
    if (thread.workspace?.reclaimed === true) return "workspace_reclaimed";
    return undefined;
  },
  /** `stopTurnUnlocked` with `recoverRunning`, the part that reads the record's lifecycle. */
  recordRecovery: (persisted: RunSubject): boolean =>
    !(persisted.status !== "running" || persisted.archivedAt != null || persisted.transition != null ||
      persisted.outcome != null || persisted.workspace?.reclaimed === true || persisted.workspaceState != null),
  /** `resumeInterrupted`, before the start. */
  resume: (thread: RunSubject): boolean =>
    !(thread.status !== "interrupted" ||
      thread.archivedAt != null || thread.transition != null || thread.workspace?.reclaimed === true ||
      thread.outcome != null),
  /** `resumeInterrupted`, after a start that failed. */
  resumeFailed: (fresh: RunSubject): boolean =>
    !(fresh.archivedAt != null || fresh.transition != null ||
      fresh.outcome != null || fresh.workspace?.reclaimed === true || fresh.workspaceState != null),
  /** `ThreadStore.update` with `consumeRestartRecovery`. */
  claimRecovery: (current: RunSubject): boolean =>
    !(current.status !== "interrupted" || current.archivedAt != null || current.transition != null ||
      current.workspace?.reclaimed === true || current.workspaceState != null || current.outcome != null),
};

/**
 * Rows changed on purpose since the gathering — each a defect that having the
 * rows side by side made visible. `was` is the hand-written check, copied as
 * above; the row answers as it did except on the records `refusesNow` names,
 * which it now turns away.
 */
const changed = {
  /**
   * `dispatchQueue`: whether it went on to look at the queue. 2026-11-14: it
   * did not look at the working directory, the start it leads to refuses a
   * reclaimed or unmade one, so such a task's head message was taken, refused
   * and put back on every pass.
   */
  queueDispatch: {
    was: (thread: RunSubject): boolean => {
      if (thread.archivedAt != null || thread.transition != null || thread.status !== "idle") return false;
      if (thread.compaction != null && thread.compaction.error == null) return false;
      return true;
    },
    refusesNow: (thread: RunSubject): boolean => thread.workspaceState != null || thread.workspace?.reclaimed === true,
  },
  /**
   * `recoverInterruptedThreads`, the intent it writes. 2026-11-14: it did not
   * look at `workspaceState`, the claim does, so a task whose worktree was never
   * made was given an intent that no launch could claim or clear.
   */
  bootRecovery: {
    was: (summary: RunSubject): boolean =>
      summary.archivedAt == null &&
      summary.transition == null && summary.workspace?.reclaimed !== true && summary.outcome == null,
    refusesNow: (summary: RunSubject): boolean => summary.workspaceState != null,
  },
};

const START_CODES: Record<string, string> = {
  archived: "thread_archived",
  transitioning: "thread_transitioning",
  "workspace-pending": "workspace_not_ready",
  compacting: "thread_compacting",
  reclaimed: "workspace_reclaimed",
};

describe("「这个任务现在能不能跑」", () => {
  it("covers every combination of the fields it reads", () => {
    expect(subjects).toHaveLength(6 * 2 * 3 * 3 * 3 * 3 * 2);
  });

  it("refuses a start for the same reason, in the same order, as the checks it replaced", () => {
    for (const thread of subjects) {
      const blocked = runBlock(thread, RUN_CHECKS.start);
      expect(blocked == null ? undefined : START_CODES[blocked], JSON.stringify(thread)).toBe(before.start(thread));
    }
  });

  it.each(["recordRecovery", "resume", "resumeFailed", "claimRecovery"] as const)(
    "answers %s as the hand-written check did, for every record",
    (site) => {
      for (const thread of subjects) {
        expect(mayRunNow(thread, RUN_CHECKS[site]), JSON.stringify(thread)).toBe(before[site](thread));
      }
    },
  );

  it.each(["queueDispatch", "bootRecovery"] as const)(
    "answers %s as the hand-written check did, except where it was changed on purpose",
    (site) => {
      const { was, refusesNow } = changed[site];
      // The change is a real one: it turns away records the old check let through.
      expect(subjects.some((thread) => was(thread) && refusesNow(thread))).toBe(true);
      for (const thread of subjects) {
        expect(mayRunNow(thread, RUN_CHECKS[site]), JSON.stringify(thread)).toBe(was(thread) && !refusesNow(thread));
      }
    },
  );

  it("picks no task for 排队派发 that the start would refuse", () => {
    for (const thread of subjects) {
      if (!mayRunNow(thread, RUN_CHECKS.queueDispatch)) continue;
      expect(runBlock(thread, RUN_CHECKS.start), JSON.stringify(thread)).toBeUndefined();
    }
  });

  it("hands out no 自动继续 intent at boot that the claim would refuse", () => {
    for (const thread of subjects) {
      if (!mayRunNow(thread, RUN_CHECKS.bootRecovery)) continue;
      // Boot recovery writes `interrupted` in the same update as the intent.
      expect(mayRunNow({ ...thread, status: "interrupted" }, RUN_CHECKS.claimRecovery), JSON.stringify(thread)).toBe(true);
    }
  });

  it("keeps the places apart: what each looks at is written down, not inferred", () => {
    expect(RUN_CHECKS).toEqual({
      start: { status: undefined, workspacePending: true, compacting: true, reclaimed: true, outcome: false },
      queueDispatch: { status: "idle", workspacePending: true, compacting: true, reclaimed: true, outcome: false },
      recordRecovery: { status: "running", workspacePending: true, compacting: false, reclaimed: true, outcome: true },
      resume: { status: "interrupted", workspacePending: false, compacting: false, reclaimed: true, outcome: true },
      resumeFailed: { status: undefined, workspacePending: true, compacting: false, reclaimed: true, outcome: true },
      bootRecovery: { status: undefined, workspacePending: true, compacting: false, reclaimed: true, outcome: true },
      claimRecovery: { status: "interrupted", workspacePending: true, compacting: false, reclaimed: true, outcome: true },
    });
  });

  it("is blocked by 已归档 and 归档中 whatever the caller looks at", () => {
    const nothing = { status: undefined, workspacePending: false, compacting: false, reclaimed: false, outcome: false };
    expect(runBlock({ status: "idle", archivedAt: "2026-11-14T00:00:00.000Z" }, nothing)).toBe("archived");
    expect(runBlock({ status: "idle", transition: "unarchiving" }, nothing)).toBe("transitioning");
    expect(runBlock({ status: "error" }, nothing)).toBeUndefined();
  });
});
