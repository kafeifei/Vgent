/**
 * Tool parts of an assistant message, repaired and closed: a call left open by
 * a turn that ended, a call with no input, a call half-streamed when the turn
 * was continued. All pure; moved out of `runs.ts` unchanged.
 */
import { isToolUIPart, type DynamicToolUIPart, type ToolUIPart, type UIMessage, type UIMessageChunk } from "ai";
import { UNEXECUTED_TOOL_TEXT } from "./texts.js";

export type AnyToolUIPart = ToolUIPart | DynamicToolUIPart;

/** A half-streamed tool part lifted out of a continuation seed, and where it sat. */
export interface DroppedToolPart {
  /** Its index in the *stripped* part list, so putting it back restores its place. */
  index: number;
  part: AnyToolUIPart;
}

/**
 * Close every tool part the history left hanging. Terminal parts are untouched,
 * so this is idempotent and does not care where the open turn sits — the
 * abandoning prompt is already appended after it by the time this runs.
 */
export function closePendingToolParts(messages: readonly UIMessage[], errorText: string): UIMessage[] {
  return messages.map((message) => (message.role === "assistant" ? closeOpenToolParts(message, errorText) : message));
}

function closeOpenToolParts(message: UIMessage, errorText: string): UIMessage {
  return {
    ...message,
    parts: message.parts.map((part) => {
      if (!isToolUIPart(part)) return part;
      if (part.state === "output-available" || part.state === "output-error" || part.state === "output-denied") return part;
      return toClosedToolPart(part, errorText);
    }),
  };
}

/**
 * The `output-error` rebuild of an open tool part. The union's `output-error`
 * variant forbids the fields the open states carry (`approval`, `output`), so
 * those are taken off before the rest is kept. Dropping `approval` is
 * deliberate: it also stops `convertToModelMessages` from emitting a stale
 * `tool-approval-response` the next engine session could not resolve. What
 * stays is what every state shares — above all a `dynamic-tool`'s `toolName`,
 * without which the client cannot even name the step.
 */
export function toClosedToolPart<T extends AnyToolUIPart>(part: T, errorText: string): T {
  const { state: _state, input, output: _output, errorText: _errorText, approval: _approval, ...shared } = part;
  return { ...shared, state: "output-error", input: input ?? {}, errorText } as unknown as T;
}

/**
 * A tool called with no arguments can come back from an engine with no `input`
 * at all. The SDK's reader stores the part that way, and its own validator then
 * rejects every later request carrying that history — the task can never take
 * another message. No input is an empty one. Only `input-streaming` may lack it.
 */
export function withToolInputs(messages: UIMessage[]): UIMessage[] {
  if (!messages.some(hasPartLackingInput)) return messages;
  return messages.map((message) =>
    hasPartLackingInput(message)
      ? { ...message, parts: message.parts.map((part) => (lacksInput(part) ? { ...part, input: {} } : part)) }
      : message,
  );
}

// Also run on a request body before validation, so nothing here trusts its shape.
const hasPartLackingInput = (message: UIMessage): boolean => Array.isArray(message?.parts) && message.parts.some(lacksInput);

const lacksInput = (part: UIMessage["parts"][number]): boolean =>
  typeof part?.type === "string" && isToolUIPart(part) && part.state !== "input-streaming" && part.input === undefined;

/** The same repair on the way in, so a new turn never stores such a part. */
export function withChunkInput(chunk: UIMessageChunk): UIMessageChunk {
  if ((chunk.type === "tool-input-available" || chunk.type === "tool-input-error") && chunk.input === undefined) {
    return { ...chunk, input: {} };
  }
  return chunk;
}

/**
 * Lift every half-streamed tool part out of a continuation seed. The message is
 * copied, never mutated — the stored history keeps the parts as they were until
 * the turn ends and decides what to do with them.
 */
export function dropStreamingToolParts(message: UIMessage): { message: UIMessage; dropped: DroppedToolPart[] } {
  const dropped: DroppedToolPart[] = [];
  const parts: UIMessage["parts"] = [];
  for (const part of message.parts) {
    if (isToolUIPart(part) && part.state === "input-streaming") dropped.push({ index: parts.length, part });
    else parts.push(part);
  }
  return dropped.length === 0 ? { message, dropped } : { message: { ...message, parts }, dropped };
}

/**
 * Close what a finished turn left half-streamed: the calls whose input the
 * engine never finished sending, plus the ones dropped from the continuation
 * seed that it never re-issued (what a denied approval looks like). Anything the
 * continuation did re-issue is already in the message and is left alone.
 */
export function settleStreamingToolParts(message: UIMessage | undefined, dropped: readonly DroppedToolPart[] = []): UIMessage | undefined {
  if (message == null) return message;
  const parts = message.parts.map((part) =>
    isToolUIPart(part) && part.state === "input-streaming" ? toClosedToolPart(part, UNEXECUTED_TOOL_TEXT) : part,
  );
  // Ascending by index, so each reinsertion restores the offset for the next.
  for (const { index, part } of dropped) {
    if (parts.some((existing) => isToolUIPart(existing) && existing.toolCallId === part.toolCallId)) continue;
    parts.splice(Math.min(index, parts.length), 0, toClosedToolPart(part, UNEXECUTED_TOOL_TEXT));
  }
  return { ...message, parts };
}
