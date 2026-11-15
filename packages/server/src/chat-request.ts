import { isToolUIPart, type UIMessage } from "ai";
import { BadRequestError, ConflictError } from "./errors.js";

/**
 * What `POST /api/chat/:threadId` carries.
 *
 * The record is the conversation; a request only says what is new. That is one
 * of two things, and the field says which:
 *
 * - `message` — a new user message. It starts a turn.
 * - `answers` — what the human gave the calls the open turn stopped on: 允许 /
 *   拒绝 for an approval card, the choices of a question card. It continues
 *   that turn, on the assistant message the record already holds.
 *
 * `messages` is the same request as a client that predates this posts it: the
 * whole conversation. Nothing but its last message was ever read, and that
 * message is now read as one of the two above — a user message is the new
 * prompt, an assistant message is looked through for its answers.
 *
 * Either way nothing a client sends replaces what the record holds: a prompt is
 * appended, an answer lands on a call that is waiting for it, and anything else
 * is refused (`answerOpenTurn`).
 */
export type ChatRequestBody = { message: UIMessage } | { answers: TurnAnswers } | { messages: UIMessage[] };

/** 「允许」/「拒绝」 on one approval card, by the approval's own id. */
export interface ApprovalAnswer {
  id: string;
  approved: boolean;
  reason?: string;
  /**
   * 「一直允许」: what this 允许 also puts on the global allowlist. It travels
   * with the answer so the two are one request — the list is written when, and
   * only when, the answer is taken (`alwaysAllowed`).
   */
  always?: string[];
}

/** What the human gave a call that waits on them — a question card's choices — or why they could not. */
export type OutputAnswer = { toolCallId: string; output: unknown } | { toolCallId: string; errorText: string };

export interface TurnAnswers {
  /** The assistant message the open turn stopped in, as the client saw it. */
  messageId: string;
  approvals: ApprovalAnswer[];
  outputs: OutputAnswer[];
}

/** A request body, sorted by what it is. Its contents are still unchecked, except `answers`. */
export type ChatRequest =
  | { kind: "prompt"; message: unknown }
  | { kind: "answers"; answers: TurnAnswers }
  | { kind: "history"; messages: unknown };

export const isChatRequest = (value: unknown): value is ChatRequest => {
  const kind = typeof value === "object" && value !== null ? (value as { kind?: unknown }).kind : undefined;
  return kind === "prompt" || kind === "answers" || kind === "history";
};

/** `message` wins over `answers`, and both over `messages`: a body that says what is new is taken at its word. */
export function readChatRequest(body: unknown): ChatRequest {
  const fields = typeof body === "object" && body !== null ? (body as { message?: unknown; answers?: unknown; messages?: unknown }) : {};
  if (fields.message != null) return { kind: "prompt", message: fields.message };
  if (fields.answers != null) return { kind: "answers", answers: readAnswers(fields.answers) };
  if (fields.messages != null) return { kind: "history", messages: fields.messages };
  throw new BadRequestError("缺少 message、answers 或 messages", "invalid_messages");
}

const invalidAnswers = (): BadRequestError => new BadRequestError("回答格式不合法", "invalid_answers");

function readAnswers(value: unknown): TurnAnswers {
  if (typeof value !== "object" || value === null) throw invalidAnswers();
  const { messageId, approvals = [], outputs = [] } = value as { messageId?: unknown; approvals?: unknown; outputs?: unknown };
  if (typeof messageId !== "string" || messageId === "" || !Array.isArray(approvals) || !Array.isArray(outputs)) throw invalidAnswers();
  return {
    messageId,
    approvals: approvals.map((entry: unknown): ApprovalAnswer => {
      const { id, approved, reason, always } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
      if (typeof id !== "string" || typeof approved !== "boolean" || (reason != null && typeof reason !== "string")) throw invalidAnswers();
      if (always != null && (!Array.isArray(always) || always.some((name) => typeof name !== "string" || name.trim() === ""))) throw invalidAnswers();
      const names = Array.isArray(always) ? [...new Set(always.map((name: string) => name.trim()))] : [];
      return { id, approved, ...(typeof reason === "string" ? { reason } : {}), ...(names.length > 0 ? { always: names } : {}) };
    }),
    outputs: outputs.map((entry: unknown): OutputAnswer => {
      const fields = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
      const { toolCallId, errorText } = fields;
      if (typeof toolCallId !== "string") throw invalidAnswers();
      if (typeof errorText === "string") return { toolCallId, errorText };
      // `null` is an output; a missing one is not.
      if (!("output" in fields) || errorText != null) throw invalidAnswers();
      return { toolCallId, output: fields.output };
    }),
  };
}

/**
 * The answers an assistant message carries, for a client that still posts the
 * message itself: every approval it shows as answered, every output on a call
 * the engine does not run. Which of them are news is not for the client's copy
 * to say — `answerOpenTurn` holds each against the record.
 */
export function answersIn(message: UIMessage): TurnAnswers {
  const approvals: ApprovalAnswer[] = [];
  const outputs: OutputAnswer[] = [];
  for (const part of message.parts) {
    if (!isToolUIPart(part)) continue;
    if (part.state === "approval-responded") {
      const { id, approved, reason } = part.approval;
      approvals.push({ id, approved, ...(reason != null ? { reason } : {}) });
    } else if (part.providerExecuted !== true && part.state === "output-available") {
      outputs.push({ toolCallId: part.toolCallId, output: part.output });
    } else if (part.providerExecuted !== true && part.state === "output-error") {
      outputs.push({ toolCallId: part.toolCallId, errorText: part.errorText });
    }
  }
  return { messageId: message.id, approvals, outputs };
}

/** What the 允许s of a request add to the global allowlist. A 拒绝 adds nothing, whatever it carries. */
export function alwaysAllowed(answers: TurnAnswers): string[] {
  return [...new Set(answers.approvals.flatMap((answer) => (answer.approved ? (answer.always ?? []) : [])))];
}

/**
 * 409 for answers the record has no use for: the turn they were given to is not
 * the open one any more. Another window answered first, the turn was stopped,
 * or the server restarted and closed it. Nothing is written; the client reads
 * the task again.
 */
export class ContinuationStaleError extends ConflictError {
  constructor(message = "这一步已经不在等回答了，任务有了新进展") {
    super(message, "continuation_stale");
  }
}

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

/** A call the engine does not run and nobody has answered: a question card. */
const awaitsOutput = (part: ToolPart): boolean => part.state === "input-available" && part.providerExecuted !== true;

/**
 * The stored history with a client's answers put where they belong: on the
 * calls of the last assistant message that are waiting for exactly them.
 *
 * This is the whole of what a continuation may change. The message stays the
 * record's own — its text, its inputs, its outputs, the approval it asked for
 * are never taken from a client — and an answer is held against it:
 *
 * - an approval whose card is still up is applied; one the record already holds
 *   with the same verdict is a repeat and changes nothing; any other — an
 *   unknown id, a call that has since run, the opposite verdict — is stale;
 * - an output is applied to a call that waits for one and ignored otherwise: a
 *   client lists every output of the paused step it shows, the engine's own
 *   included, and those the record has already.
 *
 * And the turn has to be continuable at all: when nothing was applied, the
 * message as it stands must be one a client would continue from
 * (`readyToContinue`). Otherwise the request is stale too — nothing in it was
 * news, and what the record is waiting for is something else.
 *
 * That holds for a client that posted the whole conversation as well (the
 * answers are then the ones `answersIn` read off its last message). Until
 * 2026-11-14 such a request was let through with nothing to apply, and a turn
 * started from the record as it stood — on a conversation that was over, a
 * model call nobody asked for.
 */
export function answerOpenTurn(stored: readonly UIMessage[], answers: TurnAnswers): UIMessage[] {
  const last = stored.at(-1);
  if (last == null || last.role !== "assistant" || last.id !== answers.messageId) throw new ContinuationStaleError();

  const approvals = new Map(answers.approvals.map((answer) => [answer.id, answer]));
  const outputs = new Map(answers.outputs.map((answer) => [answer.toolCallId, answer]));
  let applied = 0;
  const parts = last.parts.map((part): UIMessage["parts"][number] => {
    if (!isToolUIPart(part)) return part;
    const approval = part.approval != null ? approvals.get(part.approval.id) : undefined;
    if (approval != null) {
      approvals.delete(approval.id);
      if (part.state === "approval-requested") {
        applied += 1;
        const { id, approved, reason } = approval;
        return { ...part, state: "approval-responded", approval: { ...part.approval, id, approved, ...(reason != null ? { reason } : {}) } };
      }
      if (part.state !== "approval-responded" || part.approval.approved !== approval.approved) throw new ContinuationStaleError();
      return part;
    }
    const output = outputs.get(part.toolCallId);
    if (output == null || !awaitsOutput(part)) return part;
    applied += 1;
    const { state: _state, ...open } = part;
    return (
      "errorText" in output
        ? { ...open, state: "output-error", errorText: output.errorText }
        : { ...open, state: "output-available", output: output.output }
    ) as ToolPart;
  });
  // An approval for a card this message never showed.
  if (approvals.size > 0) throw new ContinuationStaleError();

  const answered: UIMessage = { ...last, parts };
  if (applied === 0 && !readyToContinue(answered)) throw new ContinuationStaleError();
  return [...stored.slice(0, -1), answered];
}

/**
 * Whether an assistant message is one a client continues from: the calls of
 * its last step are all answered or done. The server's twin of the web
 * client's `shouldSendAutomatically` (`apps/web/src/lib/autoSend.ts`), which
 * is what sends a continuation in the first place — keep the two in step.
 *
 * Half-streamed calls and the calls an engine has accepted but not got to are
 * left out on both sides, for the reasons given there.
 */
export function readyToContinue(message: UIMessage): boolean {
  const lastStep = message.parts.reduce((index, part, at) => (part.type === "step-start" ? at : index), -1);
  const calls = message.parts
    .slice(lastStep + 1)
    .filter(isToolUIPart)
    .filter((part) => part.state !== "input-streaming")
    .filter((part) => !(part.state === "input-available" && part.providerExecuted === true));
  const settled = (part: ToolPart): boolean =>
    part.state === "output-available" || part.state === "output-error" || part.state === "output-denied";
  const approvalsAnswered =
    calls.some((part) => part.state === "approval-responded") &&
    calls.every((part) => settled(part) || part.state === "approval-responded");
  const own = calls.filter((part) => part.providerExecuted !== true);
  const outputsIn = own.length > 0 && own.every((part) => part.state === "output-available" || part.state === "output-error");
  return approvalsAnswered || outputsIn;
}
