/**
 * What a run writes into a record in words: why a turn or a tool call ended,
 * and the unmasked text of an error. Moved out of `runs.ts` unchanged.
 */

/** Cap on the raw error text persisted to a thread record. */
const RAW_ERROR_TEXT_MAX_LEN = 2000;

/**
 * The words in an error that is not an `Error`. OpenCode ends a turn with
 * `{ name, data: { message } }`, and that message can itself be the provider's
 * JSON body (`{"message": …, "type": …}`); `String()` of either is
 * "[object Object]" or a line of braces.
 */
function messageIn(value: unknown, depth = 0): string | undefined {
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") return undefined;
    if (depth < 4 && text.startsWith("{")) {
      try {
        return messageIn(JSON.parse(text), depth + 1) ?? text;
      } catch {
        return text;
      }
    }
    return text;
  }
  if (value == null || typeof value !== "object" || depth >= 4) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["message", "data", "error"]) {
    const found = messageIn(record[key], depth + 1);
    if (found != null) return found;
  }
  return undefined;
}

function readableText(value: unknown): string {
  const message = messageIn(value);
  if (message != null) return message;
  if (value != null && typeof value === "object") {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * The unmasked error text for a thread record. `getHarnessErrorMessage`
 * (used as `toUIMessageStream`'s `onError`) produces a client-safe string —
 * right for the SSE stream, but the thread record is local single-user data,
 * so it keeps the real message for debugging and later display.
 */
export function rawErrorText(error: unknown): string {
  const text = readableText(error instanceof Error ? error.message : error);
  // The SDK wraps a dropped connection as "Failed to process successful
  // response", which says nothing; what happened is at the bottom of the
  // `cause` chain ("other side closed", "terminated").
  let root: unknown = error;
  for (let depth = 0; depth < 5 && root instanceof Error && root.cause != null; depth += 1) root = root.cause;
  const why = root !== error && root instanceof Error ? root.message.trim() : "";
  const full = why !== "" && !text.includes(why) ? `${text.trim()}（${why}）` : text.trim();
  return full.slice(0, RAW_ERROR_TEXT_MAX_LEN);
}

export const RESTART_INTERRUPT_TEXT = "服务已重启";
/**
 * 创建 worktree 失败, for a task whose own reason is no longer on the record:
 * builds that gave such a task an 自动继续 intent also wrote 「服务已重启」 over it.
 */
export const WORKSPACE_NEVER_MADE_TEXT = "工作目录没有创建成功，请删除任务后重新创建";
export const RESTART_PENDING_TOOL_TEXT = "服务意外退出，工具结果未确认；继续前请先核实实际执行状态，不要直接重放";
/** A turn that was frozen for the restart but could not be picked up again. */
export const RESUME_FAILED_TEXT = "服务重启后未能恢复这一轮，请重新发送";
export const STOP_INTERRUPT_TEXT = "已停止";
export const ABANDONED_TURN_TEXT = "该轮已被新的提问取代";
/** A call the engine started announcing but never ran — the turn ended first. */
export const UNEXECUTED_TOOL_TEXT = "未执行";
