import { ConflictError } from "./errors.js";

/** Exclusive host operations share one gate with turn startup, including pending starts. */
export function createThreadLifecycle(active: (id: string) => "running" | "parked" | undefined) {
  const held = new Map<string, { action: string; done: Promise<void> }>();

  const assertAvailable = (id: string): void => {
    const operation = held.get(id);
    if (operation != null) {
      throw new ConflictError(
        `任务正在${operation.action}，请稍后重试`,
        operation.action === "压缩" ? "thread_compacting"
          : operation.action === "归档" || operation.action === "恢复" ? "thread_transitioning" : "thread_busy",
      );
    }
  };

  return {
    has: (id: string): boolean => held.has(id),
    wait: (id: string): Promise<void> => held.get(id)?.done ?? Promise.resolve(),
    assertAvailable,
    claim(id: string, action: string): () => void {
      if (action === "压缩" && held.get(id)?.action === "压缩") {
        throw new ConflictError("正在压缩，稍等", "compact_running");
      }
      assertAvailable(id);
      const state = active(id);
      if (state != null) {
        throw new ConflictError(
          `任务还在进行中（等待审批或回答），先处理或停止再${action}`,
          action === "压缩" && state === "parked" ? "compact_pending" : "thread_running",
        );
      }
      let resolve!: () => void;
      const entry = { action, done: new Promise<void>((done) => { resolve = done; }) };
      held.set(id, entry);
      return () => {
        if (held.get(id) !== entry) return;
        held.delete(id);
        resolve();
      };
    },
  };
}
