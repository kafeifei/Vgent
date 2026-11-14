import { BadRequestError, ConflictError } from "./errors.js";
import { readPreserveChanges } from "./routes/body.js";
import type { ThreadPatch } from "./store/threads.js";
import type { ThreadRecord } from "./types.js";

/**
 * 归档 / 取消归档, as the patch an `archived` field of a task edit asks for.
 * Nothing is written here: the caller applies the patch together with the
 * edit's other fields, and when it carries a `transition` goes on to
 * `finishTransition` (`workspace-lifecycle.ts`) for the worktree's half.
 *
 *   未归档 --archived: true-->  已归档; with a live worktree also `transition: "archiving"`
 *                               (and `archivePreserveChanges` when the user confirmed
 *                               the uncommitted changes go along); with none to reclaim
 *                               the move is complete and 撤销带回 is withdrawn.
 *   已归档 --archived: true-->  no change.
 *   任意   --archived: false--> 未归档; with a reclaimed worktree that has a snapshot
 *                               also `transition: "unarchiving"`.
 *
 * Refused before any of it: an `archived` that is not a boolean (400), a task
 * still at work or parked on the human, one already in transition, and archiving
 * while its worktree is being created (409).
 * A body without `archived` gives the empty patch.
 */
export function archivePatch(
  current: ThreadRecord,
  body: Record<string, unknown> | undefined,
  deps: { assertNotLive(thread: ThreadRecord): void; assertSettled(thread: ThreadRecord): void },
): ThreadPatch {
  const { assertNotLive, assertSettled } = deps;
  // 归档 is a lifecycle move, not a field edit: it reclaims the task's
  // worktree on the way in and restores it on the way out. The task moves
  // first — this update is what the sidebar sees — and carries a
  // `transition` while its worktree catches up; the response waits for that.
  const lifecycle: ThreadPatch = {};
  if ("archived" in (body ?? {})) {
    if (typeof body?.archived !== "boolean") throw new BadRequestError("archived 只能是布尔值", "invalid_archived");
    // A pending worktree cannot be archived before it has a record to reclaim.
    if (body.archived && current.workspaceState === "creating") {
      throw new ConflictError("工作目录正在创建，稍后再归档", "workspace_not_ready");
    }
    // Archiving reclaims the worktree, so it needs the same guard 收口 does.
    assertNotLive(current);
    assertSettled(current);
    const workspace = current.workspace;
    if (body.archived) {
      if (current.archivedAt == null) {
        lifecycle.archivedAt = new Date().toISOString();
        if (workspace != null && workspace.reclaimed !== true) {
          lifecycle.transition = "archiving";
          if (readPreserveChanges(body.preserveChanges)) lifecycle.archivePreserveChanges = true;
        } else {
          // Nothing to reclaim, so the move is complete now — see `finishTransition`.
          lifecycle.applyUndo = undefined;
        }
      }
    } else {
      lifecycle.archivedAt = undefined;
      if (workspace?.reclaimed === true && workspace.snapshotPath != null) lifecycle.transition = "unarchiving";
    }
  }
  return lifecycle;
}
