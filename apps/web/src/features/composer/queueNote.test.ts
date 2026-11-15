import { describe, expect, it } from "vitest";
import type { ThreadSummary, ThreadWorkspace } from "@/lib/types";
import { queueNote } from "./queueNote";

const worktree = (extra: Partial<ThreadWorkspace> = {}): ThreadWorkspace => ({
  mode: "worktree",
  path: "/data/worktrees/t1",
  branch: "vgent/abcd1234",
  baseCommit: "c0ffee",
  ...extra,
});

const thread = (extra: Partial<Pick<ThreadSummary, "status" | "workspace" | "workspaceState">> = {}) => ({ status: "idle" as const, ...extra });

describe("queueNote", () => {
  it("says nothing while the queue is about to move", () => {
    expect(queueNote(thread())).toBeUndefined();
    expect(queueNote(thread({ status: "running" }))).toBeUndefined();
    expect(queueNote(thread({ workspace: worktree() }))).toBeUndefined();
  });

  it("says how the last turn ended when that is what holds the queue", () => {
    expect(queueNote(thread({ status: "interrupted" }))).toBe("已停止，排队暂停");
    expect(queueNote(thread({ status: "error" }))).toBe("上一轮出错，排队暂停");
    expect(queueNote(thread({ status: "awaiting-approval" }))).toBe("等你处理审批或回答后继续");
    expect(queueNote(thread({ status: "awaiting-input" }))).toBe("等你处理审批或回答后继续");
  });

  it("says a free task is waiting for its working directory", () => {
    expect(queueNote(thread({ workspace: worktree({ reclaimed: true, snapshotPath: "/data/snapshots/t1" }) }))).toBe("工作目录已回收，恢复后继续");
    expect(queueNote(thread({ workspaceState: "creating" }))).toBe("worktree 建好后继续");
  });

  it("keeps the turn's ending in front of the directory: restoring it would not send anything", () => {
    expect(queueNote(thread({ status: "interrupted", workspace: worktree({ reclaimed: true }) }))).toBe("已停止，排队暂停");
    expect(queueNote(thread({ status: "error", workspace: worktree({ reclaimed: true }) }))).toBe("上一轮出错，排队暂停");
  });
});
