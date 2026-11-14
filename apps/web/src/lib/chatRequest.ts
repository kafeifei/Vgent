import { isToolUIPart, type UIMessage } from "ai";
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
