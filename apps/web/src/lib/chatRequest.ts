import { getToolName, isToolUIPart, type UIMessage } from "ai";
import type { ApprovalAnswer, ChatRequestBody, OutputAnswer, TurnAnswers } from "./types";

/**
 * What a chat POST carries: only what is new.
 *
 * The SDK's transport posts the chat's whole `messages` array by default, and a
 * long task's is megabytes — on every prompt, every 允许, every answered
 * question, and over the remote tunnel that is the whole wait. The server has
 * the conversation already (it wrote it), so the request names the one thing it
 * does not have:
 *
 * - the last message is the user's → `{ message }`, the new prompt;
 * - the last message is the assistant's → `{ answers }`: the chat only posts
 *   again on its own when the human has answered what the turn stopped on
 *   (`shouldSendAutomatically`), and those answers are all that changed.
 *
 * `undefined` for a chat with nothing to say in either form; the transport
 * then posts what it always did.
 */
export function chatRequestBody(messages: readonly UIMessage[]): ChatRequestBody | undefined {
  const last = messages.at(-1);
  if (last?.role === "user") return { message: last };
  if (last?.role === "assistant") return { answers: turnAnswers(last) };
  return undefined;
}

/**
 * The answers on an assistant message: which approvals it now shows as given,
 * and the outputs on the calls of its last step that the engine does not run —
 * a question card's choices.
 *
 * Read off the message, not remembered from the clicks: whatever the chat
 * shows as answered is what goes, so an answer cannot be shown and not sent.
 * The price is that an engine whose own calls are not marked
 * `providerExecuted` has the outputs of the paused step listed here too. The
 * server has those already and takes only what a call is still waiting for; it
 * is one step's worth, where the request used to be the whole conversation.
 */
export function turnAnswers(message: UIMessage): TurnAnswers {
  const approvals: ApprovalAnswer[] = [];
  const outputs: OutputAnswer[] = [];
  const lastStep = message.parts.reduce((index, part, at) => (part.type === "step-start" ? at : index), -1);
  for (const [at, part] of message.parts.entries()) {
    if (!isToolUIPart(part)) continue;
    if (part.state === "approval-responded") {
      const { id, approved, reason } = part.approval;
      approvals.push({ id, approved, ...(reason != null ? { reason } : {}) });
    } else if (at > lastStep && part.providerExecuted !== true) {
      if (part.state === "output-available") outputs.push({ toolCallId: part.toolCallId, output: part.output });
      else if (part.state === "output-error") outputs.push({ toolCallId: part.toolCallId, errorText: part.errorText });
    }
  }
  return { messageId: message.id, approvals, outputs };
}

/** An output still to give, with the name of the tool it answers — which the SDK's `addToolOutput` asks for. */
export type OpenOutput = OutputAnswer & { tool: string };

/**
 * What of `answers` a message — the record's last, freshly read — is still
 * waiting for, or `undefined` when it is not waiting for them any more.
 *
 * It is the question a client asks before sending again answers whose request
 * was lost: are these cards still up? The same reading the server gives them
 * (`answerOpenTurn`): they belong to this very message; every approval has to
 * find its card still asking, by the approval's own id, or the turn has moved
 * on and none of it is sent; an output counts only for a call that waits for
 * one — the rest of the list is the engine's own, which the record has.
 *
 * So an answer cannot land on a card it was not given to: a new card has a new
 * id, and a card that was answered elsewhere is no longer asking.
 */
export function stillOpen(message: UIMessage | undefined, answers: TurnAnswers): { approvals: ApprovalAnswer[]; outputs: OpenOutput[] } | undefined {
  if (message == null || message.role !== "assistant" || message.id !== answers.messageId) return undefined;
  const calls = message.parts.filter(isToolUIPart);
  const asking = new Set(calls.flatMap((part) => (part.state === "approval-requested" ? [part.approval.id] : [])));
  if (!answers.approvals.every((answer) => asking.has(answer.id))) return undefined;
  const waiting = new Map(calls.flatMap((part) => (part.state === "input-available" && part.providerExecuted !== true ? [[part.toolCallId, getToolName(part)] as const] : [])));
  const outputs = answers.outputs.flatMap((answer): OpenOutput[] => {
    const tool = waiting.get(answer.toolCallId);
    return tool == null ? [] : [{ ...answer, tool }];
  });
  if (answers.approvals.length === 0 && outputs.length === 0) return undefined;
  return { approvals: answers.approvals, outputs };
}
