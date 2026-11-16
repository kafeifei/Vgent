/**
 * 重试: an engine whose request to the model failed and which is trying again
 * says so with a `raw` stream part — the OpenCode bridge's `vgent-retry`
 * (`patches/README.md`). Until now that lived only in the log, and the page
 * showed 「思考中…」 for as long as the engine kept trying.
 *
 * The run manager takes the part out of the engine stream and publishes it as
 * a transient data part: it is what the engine is doing right now, not
 * something the turn said, so it is never part of the assistant message or the
 * thread record. The same part with no data takes it back once the engine
 * produces anything again.
 */
import type { UIMessageChunk } from "ai";

export const RETRY_PART_TYPE = "data-retry";

export interface EngineRetry {
  /** Which try failed last; 1 is the first. */
  attempt: number;
  /** Why, in the engine's words. Absent when it gave no reason. */
  reason?: string;
  /** Since when the engine has produced nothing (ISO time). */
  since: string;
}

/** OpenCode's own word for an error that came with no message. */
const NO_REASON = "<none>";
const REASON_MAX_LEN = 500;

/** The retry a `raw` part reports, or nothing when the part is about something else. */
export function retryOf(part: { type: string; rawValue?: unknown }): Omit<EngineRetry, "since"> | undefined {
  if (part.type !== "raw" || part.rawValue == null || typeof part.rawValue !== "object") return undefined;
  const raw = part.rawValue as { type?: unknown; status?: unknown };
  if (raw.type !== "vgent-retry") return undefined;
  const status = raw.status != null && typeof raw.status === "object" ? (raw.status as { attempt?: unknown; message?: unknown }) : {};
  const attempt = typeof status.attempt === "number" && status.attempt >= 1 ? Math.floor(status.attempt) : 1;
  const reason = typeof status.message === "string" ? status.message.trim() : "";
  return { attempt, ...(reason !== "" && reason !== NO_REASON ? { reason: reason.slice(0, REASON_MAX_LEN) } : {}) };
}

/** The retry as the page is told it; `null` says the engine is through. */
export function retryChunk(retry: EngineRetry | null): UIMessageChunk {
  return { type: RETRY_PART_TYPE, data: retry, transient: true };
}
