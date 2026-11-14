/**
 * A task's stored history, as a run reads and stamps it: folding a message in,
 * recording how a turn ended, the run record and the checkpoints on the user
 * message that starts a turn. All pure; moved out of `runs.ts` unchanged.
 */
import { isToolUIPart, safeValidateUIMessages, type ModelMessage, type UIMessage } from "ai";
import type { ChatRequest } from "../chat-request.js";
import type { MessageCheckpoint, ThreadMessageMetadata, ThreadStatus, TurnEnd } from "../types.js";

/**
 * 未读: what a turn settling into one of these means is「它自己停下了，你还没
 * 看过」—— done, failed, or parked on the human. `interrupted` is not among
 * them: the user pressed 停止, so there is nothing to call them back for.
 */
const UNREAD_STATUSES: readonly ThreadStatus[] = ["idle", "error", "awaiting-approval", "awaiting-input"];

/** Whether a turn that ended in `status` leaves the task 未读. */
export const marksUnread = (status: ThreadStatus): boolean => UNREAD_STATUSES.includes(status);

/** Cap on an auto-derived thread title. */
export const AUTO_TITLE_MAX_LEN = 60;

/**
 * The first line of the first user message, for a thread still carrying the
 * default title. Returns undefined when there is nothing usable to name it
 * with, so the placeholder stays.
 */
export function deriveThreadTitle(messages: readonly UIMessage[]): string | undefined {
  const first = messages.find((message) => message.role === "user");
  if (first == null) return undefined;
  const text = first.parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
  const line = text
    .split("\n")
    .find((candidate) => candidate.trim().length > 0)
    ?.trim();
  if (line == null || line.length === 0) return undefined;
  return line.slice(0, AUTO_TITLE_MAX_LEN);
}

/**
 * `messages` with `end` recorded on the last user message — the one whose turn
 * just ended — or, with `undefined`, cleared from it. See `TurnEnd`.
 */
export function withTurnEnd(messages: readonly UIMessage[], end: TurnEnd | undefined): UIMessage[] {
  const index = messages.findLastIndex((message) => message.role === "user");
  if (index < 0) return [...messages];
  const message = messages[index]!;
  const { turnEnd: previous, ...rest } = (message.metadata as ThreadMessageMetadata | undefined) ?? {};
  if (end == null && previous == null) return [...messages];
  const next = [...messages];
  next[index] = { ...message, metadata: end == null ? rest : { ...rest, turnEnd: end } };
  return next;
}

export function withRunRecord(messages: readonly UIMessage[], run: NonNullable<ThreadMessageMetadata["run"]>): UIMessage[] {
  const index = messages.findLastIndex((message) => message.role === "user");
  if (index < 0) return [...messages];
  return messages.map((message, i) => (i === index ? { ...message, metadata: { ...(message.metadata as object), run } } : message));
}

/**
 * Fold one message into a history: in place of the one with its id, or at the
 * end. The turn's own assistant message goes in this way as it grows, and so
 * does the user message that starts a turn (see `readTurn` for which of those
 * a client may send).
 */
export const mergeIncoming = (stored: UIMessage[], incoming: UIMessage[]): UIMessage[] => {
  const last = incoming.at(-1);
  if (last == null) return stored;
  const position = stored.findIndex((message) => message.id === last.id);
  if (position >= 0) {
    const next = [...stored];
    next[position] = last;
    return next;
  }
  return [...stored, last];
};

/** The one message a request can add as a prompt, unchecked; nothing for answers. */
export const promptCandidate = (request: ChatRequest): unknown =>
  request.kind === "prompt" ? request.message : request.kind === "history" && Array.isArray(request.messages) ? request.messages.at(-1) : undefined;

/** The user message that starts a turn, with the turn's checkpoint stamped onto it. */
export const withCheckpoint = (prompt: UIMessage, checkpoint: MessageCheckpoint | undefined): UIMessage => {
  if (checkpoint == null) return prompt;
  const metadata: ThreadMessageMetadata = { ...(prompt.metadata as ThreadMessageMetadata | undefined), checkpoint };
  return { ...prompt, metadata };
};

/** The user message one turn hangs off: the last one carrying a 每回合快照. */
export const turnMessageIndex = (messages: readonly UIMessage[], before = messages.length): number => {
  for (let i = Math.min(before, messages.length) - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "user" && (message.metadata as ThreadMessageMetadata | undefined)?.checkpoint != null) return i;
  }
  return -1;
};

/** `messages` with `patch` merged into the metadata of message `index`. */
export const stampMetadata = (messages: readonly UIMessage[], index: number, patch: ThreadMessageMetadata): UIMessage[] => {
  const message = messages[index]!;
  const next = [...messages];
  next[index] = { ...message, metadata: { ...(message.metadata as ThreadMessageMetadata | undefined), ...patch } };
  return next;
};

/**
 * A previous turn that never got its own after-snapshot — the process died on
 * it, or it was abandoned while parked on an approval — borrows this turn's
 * before-snapshot as its end state. It is the tree the user is looking at as
 * they send the next message, so it is the truest answer left; the edits they
 * made in between ride along with that turn, the same imprecision a turn that
 * ends normally already has.
 */
export const withAfterFallback = (messages: readonly UIMessage[], checkpoint: MessageCheckpoint | undefined): UIMessage[] => {
  if (checkpoint == null) return [...messages];
  const index = turnMessageIndex(messages, messages.length - 1);
  if (index < 0) return [...messages];
  const metadata = messages[index]!.metadata as ThreadMessageMetadata | undefined;
  if (metadata?.checkpointAfter != null) return [...messages];
  return stampMetadata(messages, index, { checkpointAfter: checkpoint });
};

export const deriveStatus = (assistant: UIMessage | undefined): ThreadStatus => {
  if (assistant == null) return "idle";
  for (const part of assistant.parts) {
    if (isToolUIPart(part) && part.state === "approval-requested") return "awaiting-approval";
  }
  for (const part of assistant.parts) {
    // A tool call with an input but no output and no execute on the server
    // (`askUserQuestions`) is waiting for the human, not for the engine.
    if (isToolUIPart(part) && part.state === "input-available") return "awaiting-input";
  }
  return "idle";
};

/**
 * 恢复之后的第一轮: the one sentence appended to the last user message of the
 * *converted* history.
 *
 * That message is the one every engine is guaranteed to read — the harness
 * sessions collapse the array down to exactly it — so this reaches Claude Code,
 * Codex and the self-built engine alike without a per-engine hook. It is also
 * why the note lives here rather than on the stored `UIMessage`: the work log
 * goes on showing what the user actually typed.
 */
export function withRestoreNote(messages: ModelMessage[], note: string | undefined): ModelMessage[] {
  if (note == null) return messages;
  const index = messages.findLastIndex((message) => message.role === "user");
  if (index < 0) return messages;
  const message = messages[index]!;
  const content =
    typeof message.content === "string" ? `${message.content}\n\n${note}` : [...message.content, { type: "text" as const, text: note }];
  const next = [...messages];
  next[index] = { ...message, content } as ModelMessage;
  return next;
}

/**
 * Where a history failed validation, as a short suffix for the error: which
 * message and which part. The SDK's own error dumps the entire history.
 */
export async function locateInvalid(messages: unknown): Promise<string> {
  if (!Array.isArray(messages)) return "";
  for (const [index, message] of (messages as unknown[]).entries()) {
    if ((await safeValidateUIMessages({ messages: [message] })).success) continue;
    const parts: unknown[] = Array.isArray((message as { parts?: unknown })?.parts) ? (message as { parts: unknown[] }).parts : [];
    for (const part of parts) {
      if ((await safeValidateUIMessages({ messages: [{ ...(message as object), parts: [part] }] })).success) continue;
      const type = (part as { type?: unknown })?.type;
      return `：第 ${index + 1} 条消息的 ${typeof type === "string" ? type : "未知"} 一步`;
    }
    return `：第 ${index + 1} 条消息`;
  }
  return "";
}
