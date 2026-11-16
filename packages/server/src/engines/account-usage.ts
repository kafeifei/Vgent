import type { TextStreamPart, ToolSet } from "ai";
import type { AccountUsage } from "../accounts/types.js";
import { object, parseClaudeRateLimit } from "../accounts/usage.js";

/** Consume only the quota event; no raw account metadata goes into chat history. */
export function trackClaudeUsage(stream: ReadableStream<TextStreamPart<ToolSet>>, report?: (usage: AccountUsage) => Promise<void>): ReadableStream<TextStreamPart<ToolSet>> {
  return stream.pipeThrough(new TransformStream({
    transform(part, controller) {
      // The adapter forwards Claude Code's own `rate_limit_event`; a bridge from
      // before that (still attached to a suspended turn) sends the cut-down
      // `vgent-account-usage` the old patch made of it.
      const raw = part.type === "raw" ? object(part.rawValue) : undefined;
      const info = raw?.type === "rate_limit_event" ? raw.rate_limit_info : raw?.type === "vgent-account-usage" ? raw.info : undefined;
      if (raw != null && (raw.type === "rate_limit_event" || raw.type === "vgent-account-usage")) {
        const usage = parseClaudeRateLimit(info);
        if (usage && report) void report(usage).catch(() => {});
        return;
      }
      controller.enqueue(part);
    },
  }));
}
