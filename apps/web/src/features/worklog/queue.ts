import { isToolUIPart, type UIMessage } from "ai";
import { describeTool } from "./toolMeta";
import { approvalAnchor, isOpenApproval, isOpenQuestion, questionAnchor } from "./turns";
import type { AskUserQuestionsInput } from "@/lib/types";
import { oneLine } from "@/lib/format";

export interface QueueItem {
  kind: "approval" | "question";
  anchor: string;
  label: string;
  mono: boolean;
}

/** What in one message is waiting on the human. */
function pendingIn(message: UIMessage, items: QueueItem[]): void {
  for (const part of message.parts) {
    // Both kinds are told by their state; looking at that first spares naming every other part of a long turn.
    const state = (part as { state?: unknown }).state;
    if ((state !== "approval-requested" && state !== "input-available") || !isToolUIPart(part)) continue;
    if (isOpenApproval(part)) {
      const display = describeTool(part);
      items.push({
        kind: "approval",
        anchor: approvalAnchor(part.toolCallId),
        label: `${display.verb} ${display.target}`.trim(),
        mono: true,
      });
    } else if (isOpenQuestion(part)) {
      const input = part.input as AskUserQuestionsInput | undefined;
      items.push({
        kind: "question",
        anchor: questionAnchor(part.toolCallId),
        label: oneLine(input?.questions?.[0]?.question ?? "等待回答", 60),
        mono: false,
      });
    }
  }
}

/** Everything in the current thread that is waiting on the human. */
export function pendingQueue(messages: readonly UIMessage[]): QueueItem[] {
  const items: QueueItem[] = [];
  for (const message of messages) pendingIn(message, items);
  return items;
}

const sameItem = (a: QueueItem, b: QueueItem | undefined): boolean =>
  b != null && a.kind === b.kind && a.anchor === b.anchor && a.label === b.label && a.mono === b.mono;

const NOTHING_PENDING: QueueItem[] = [];

/**
 * `pendingQueue` for a list that is asked about on every streamed frame: a
 * message is read once and remembered for as long as it is the same object,
 * so a frame reads the running message alone, and a queue that came out as it
 * was is the array it was. For messages whose identity means "unchanged"
 * (`useStableMessages`) — a message edited in place would be remembered as it
 * first was.
 */
export function createPendingQueue(): (messages: readonly UIMessage[]) => QueueItem[] {
  const known = new WeakMap<UIMessage, QueueItem[]>();
  let held = NOTHING_PENDING;
  return (messages) => {
    let items: QueueItem[] | undefined;
    for (const message of messages) {
      let found = known.get(message);
      if (found == null) {
        found = [];
        pendingIn(message, found);
        known.set(message, found.length === 0 ? NOTHING_PENDING : found);
      }
      if (found.length > 0) (items ??= []).push(...found);
    }
    const next = items ?? NOTHING_PENDING;
    if (next.length !== held.length || next.some((item, index) => !sameItem(item, held[index]))) held = next;
    return held;
  };
}
