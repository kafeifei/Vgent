/** 每回合快照 and 任务基线: the working tree as a turn found it and as it left it. */
import { createAfterCheckpoint, createCheckpoint, deleteCheckpoints, pinBaseline } from "../checkpoints.js";
import { projectOfThread } from "../no-project.js";
import type { MessageCheckpoint, ThreadMessageMetadata, ThreadRecord } from "../types.js";
import type { RunContext } from "./context.js";
import { stampMetadata, turnMessageIndex } from "./history.js";

/** A 每回合快照 slower than this is worth a line in the log, but never skipped. */
const SLOW_CHECKPOINT_MS = 5_000;

export function createTurnSnapshots(ctx: Pick<RunContext, "threads" | "projects" | "dataDir" | "log">) {
  const { threads, projects, dataDir, log } = ctx;

  /**
   * 每回合开始前的工作目录快照, stamped onto the user message that starts the
   * turn so 「恢复到此处」 knows where to go back to.
   *
   * Only a turn a *new user message* starts gets one, so only such a turn asks:
   * an approval answer or a question reply continues the turn whose checkpoint
   * already describes the tree it began from. `undefined` — never a throw — for
   * a directory that is not a git repo, or a snapshot that failed.
   *
   * It takes the snapshot and nothing more: the task's 基线 is pinned by the
   * caller (`recordBaseline`) once the start's `running` write has landed. A
   * start that 停止 cancels, or that fails after its snapshot, leaves a ref
   * nothing points at; a baseline recorded for it would stay the task's, and
   * whatever the user then changed by hand before sending again would count as
   * the task's work.
   */
  const checkpointForTurn = async (thread: ThreadRecord): Promise<{ checkpoint: MessageCheckpoint; repoPath: string } | undefined> => {
    const project = await projectOfThread(projects, dataDir, thread).catch(() => undefined);
    if (project == null) return undefined;
    const repoPath = thread.workspace?.path ?? project.repoPath;
    const startedAt = Date.now();
    const taken = await createCheckpoint({ repoPath, threadId: thread.id, log });
    const elapsed = Date.now() - startedAt;
    if (elapsed >= SLOW_CHECKPOINT_MS) log.warn(`线程 ${thread.id} 的回合快照耗时 ${elapsed}ms`);
    return taken == null ? undefined : { checkpoint: { ...taken, at: new Date().toISOString() }, repoPath };
  };

  /**
   * 任务基线 of a task running in the user's own checkout: the snapshot its very
   * first turn started from, pinned under a ref of its own. Everything 改动 and
   * 提交 look at is measured against it, so the work the user already had lying
   * around uncommitted is never counted as the task's — and never committed
   * under its name. A worktree task has `workspace.baseCommit` for that.
   *
   * On the record rather than on the message: `/compact` replaces the messages,
   * and losing the baseline with them would put the task back on HEAD.
   *
   * Returns the record as it now stands — the turn measures its changes against
   * it — and never throws: a baseline that could not be pinned leaves it as it was.
   */
  const recordBaseline = async (thread: ThreadRecord, repoPath: string, commit: string): Promise<ThreadRecord> => {
    if (thread.workspace != null || thread.baselineCommit != null) return thread;
    const pinned = await pinBaseline({ repoPath, threadId: thread.id, commit, log });
    if (pinned == null) return thread;
    return threads.update(thread.id, { baselineCommit: pinned }).catch((error: unknown) => {
      log.warn(`线程 ${thread.id} 的任务基线没能记下`, error);
      return thread;
    });
  };

  /**
   * 回合结束后的快照, taken once the turn is really over and the engine is put
   * away. Deliberately *after* the status update the user is watching for — the
   * task reads 空闲 the moment it is — and before `scheduleDispatch`, so the
   * next queued turn starts from a tree this one has already been measured
   * against. Never throws: a snapshot we could not take only costs that turn its
   * file list.
   */
  const snapshotTurnEnd = async (threadId: string): Promise<void> => {
    const record = await threads.get(threadId).catch(() => undefined);
    if (record == null) return;
    const index = turnMessageIndex(record.messages);
    if (index < 0) return;
    const before = (record.messages[index]!.metadata as ThreadMessageMetadata).checkpoint!;
    const project = await projectOfThread(projects, dataDir, record).catch(() => undefined);
    if (project == null) return;
    const repoPath = record.workspace?.path ?? project.repoPath;
    const startedAt = Date.now();
    const taken = await createAfterCheckpoint({ repoPath, threadId, before, log });
    const elapsed = Date.now() - startedAt;
    if (elapsed >= SLOW_CHECKPOINT_MS) log.warn(`线程 ${threadId} 的回合结束快照耗时 ${elapsed}ms`);
    if (taken == null) return;
    const checkpointAfter: MessageCheckpoint = { ...taken, at: new Date().toISOString() };
    await threads
      .update(threadId, { messages: stampMetadata(record.messages, index, { checkpointAfter }) })
      .catch(async (error: unknown) => {
        log.warn(`线程 ${threadId} 的回合结束快照没能记下`, error);
        // 删除任务 can land in the moment this snapshot was being taken, and the
        // ref it just wrote would then outlive the task in the user's own repo.
        if ((await threads.get(threadId).catch(() => undefined)) == null) {
          await deleteCheckpoints({ repoPath, threadId, log });
        }
      });
  };

  return { checkpointForTurn, recordBaseline, snapshotTurnEnd };
}
