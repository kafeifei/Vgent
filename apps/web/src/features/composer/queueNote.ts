import type { ThreadSummary } from "@/lib/types";

/**
 * Why the 排队条 says the queue is not moving. A turn that is still running
 * needs no explanation — it is about to take the next one — and neither does a
 * task that is free: the server sends its queue at once.
 *
 * How the last turn ended comes first: after 停止 or an error the queue waits
 * for the user whatever the directory is doing. Then the working directory —
 * the server passes over a task that has none to run in (`RUN_CHECKS.queueDispatch`)
 * and sends by itself once it is there.
 */
export function queueNote(thread: Pick<ThreadSummary, "status" | "workspace" | "workspaceState">): string | undefined {
  if (thread.status === "interrupted") return "已停止，排队暂停";
  if (thread.status === "error") return "上一轮出错，排队暂停";
  if (thread.status === "awaiting-approval" || thread.status === "awaiting-input") return "等你处理审批或回答后继续";
  if (thread.status !== "idle") return undefined;
  if (thread.workspace?.reclaimed === true) return "工作目录已回收，恢复后继续";
  if (thread.workspaceState === "creating") return "worktree 建好后继续";
  return undefined;
}
