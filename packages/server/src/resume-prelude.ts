import { getToolName, isToolUIPart, type UIMessage, type UIMessageChunk } from "ai";

type UIMessagePart = UIMessage["parts"][number];

/**
 * A replayed stream made self-contained, for a client that joins a turn already
 * under way (`GET /api/chat/:id/stream`).
 *
 * The SDK rebuilds the assistant message of a resumed stream from a blank one
 * (`Chat.makeRequest`, `trigger: "resume-stream"`): the replay is expected to
 * carry every chunk of the message. That holds for a turn the server started
 * fresh. A turn that *continues* the previous assistant message — an approval
 * answered, a question card's choices given — streams only what is new, under
 * that message's id, and its chunks address parts the blank state does not
 * have. The first such chunk throws
 *
 *     No tool invocation found for approval ID "toolu_…"
 *
 * and a continuation that happens to open with text instead simply replaces
 * the message with its tail: everything before the answer is gone from the log.
 *
 * The run knows what it continued from — the very message its own reader was
 * seeded with — so the replay says it: right after `start`, the chunks that
 * build that message. What a joining client reconstructs is then what the
 * server persists, whatever copy of the record it happened to hold and
 * whenever in the turn it joined.
 *
 * Not for the request that started the turn: that client continues from the
 * message it has on screen, and these chunks would say it all twice.
 */
export function withPrelude(stream: ReadableStream<UIMessageChunk>, seed: UIMessage | undefined): ReadableStream<UIMessageChunk> {
  if (seed == null) return stream;
  const reader = stream.getReader();
  let pending: UIMessageChunk[] | undefined;
  let started = false;
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      if (pending != null && pending.length > 0) {
        controller.enqueue(pending.shift() as UIMessageChunk);
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (started) {
        controller.enqueue(value);
        return;
      }
      started = true;
      // `start` names the message; the prelude builds it. A stream that opens
      // with anything else still gets the prelude first.
      if (value.type === "start") {
        controller.enqueue(value);
        pending = messageChunks(seed);
      } else {
        pending = [...messageChunks(seed), value];
        controller.enqueue(pending.shift() as UIMessageChunk);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * An assistant message's parts, as the chunks that would have produced them.
 *
 * Only what this app's engines actually emit is covered; an unknown part is
 * skipped rather than guessed at. Ids for text and reasoning are synthesized —
 * the originals are not kept on the parts, and nothing downstream needs them
 * beyond pairing start/delta/end.
 */
export function messageChunks(message: UIMessage): UIMessageChunk[] {
  const chunks: UIMessageChunk[] = [];
  message.parts.forEach((part, index) => {
    chunks.push(...partChunks(part, `resume-${index}`));
  });
  return chunks;
}

function partChunks(part: UIMessagePart, id: string): UIMessageChunk[] {
  if (isToolUIPart(part)) return toolChunks(part);

  switch (part.type) {
    case "step-start":
      return [{ type: "start-step" }];
    case "text":
      return [
        { type: "text-start", id },
        { type: "text-delta", id, delta: part.text },
        ...(part.state === "streaming" ? [] : [{ type: "text-end" as const, id }]),
      ];
    case "reasoning":
      return [
        { type: "reasoning-start", id },
        { type: "reasoning-delta", id, delta: part.text },
        ...(part.state === "streaming" ? [] : [{ type: "reasoning-end" as const, id }]),
      ];
    case "file":
      return [{ type: "file", url: part.url, mediaType: part.mediaType }];
    case "reasoning-file":
      return [{ type: "reasoning-file", url: part.url, mediaType: part.mediaType }];
    case "source-url":
      return [
        {
          type: "source-url",
          sourceId: part.sourceId,
          url: part.url,
          ...(part.title != null ? { title: part.title } : {}),
        },
      ];
    case "source-document":
      return [
        {
          type: "source-document",
          sourceId: part.sourceId,
          mediaType: part.mediaType,
          title: part.title,
          ...(part.filename != null ? { filename: part.filename } : {}),
        },
      ];
    default:
      // The app's own markers in the log — a 插话 that went into the turn, say.
      if (part.type.startsWith("data-")) {
        const data = part as { type: `data-${string}`; id?: string; data: unknown };
        return [{ type: data.type, ...(data.id != null ? { id: data.id } : {}), data: data.data }];
      }
      return [];
  }
}

function toolChunks(part: Extract<UIMessagePart, { toolCallId: string }>): UIMessageChunk[] {
  const dynamic = part.type === "dynamic-tool";
  const head = {
    toolCallId: part.toolCallId,
    toolName: getToolName(part),
    ...(dynamic ? { dynamic: true } : {}),
    ...(part.providerExecuted != null ? { providerExecuted: part.providerExecuted } : {}),
  };
  // `tool-input-start` alone leaves the part in `input-streaming`, which is
  // where a part with no input belongs.
  if (part.state === "input-streaming") return [{ type: "tool-input-start", ...head }];

  const chunks: UIMessageChunk[] = [{ type: "tool-input-available", ...head, input: part.input }];
  const approval = part.approval;
  if (approval != null) {
    chunks.push({
      type: "tool-approval-request",
      approvalId: approval.id,
      toolCallId: part.toolCallId,
      ...(approval.descriptor !== undefined ? { approvalDescriptor: approval.descriptor } : {}),
      ...(approval.requestReason != null ? { reason: approval.requestReason } : {}),
      ...(approval.isAutomatic === true ? { isAutomatic: true } : {}),
      ...(approval.signature != null ? { signature: approval.signature } : {}),
    });
    if (approval.approved != null) {
      chunks.push({
        type: "tool-approval-response",
        approvalId: approval.id,
        approved: approval.approved,
        ...(approval.reason != null ? { reason: approval.reason } : {}),
      });
    }
  }

  switch (part.state) {
    case "output-available":
      chunks.push({
        type: "tool-output-available",
        toolCallId: part.toolCallId,
        output: part.output,
        ...(dynamic ? { dynamic: true } : {}),
        ...(part.preliminary != null ? { preliminary: part.preliminary } : {}),
      });
      break;
    case "output-error":
      chunks.push({
        type: "tool-output-error",
        toolCallId: part.toolCallId,
        errorText: part.errorText,
        ...(dynamic ? { dynamic: true } : {}),
      });
      break;
    case "output-denied":
      chunks.push({ type: "tool-output-denied", toolCallId: part.toolCallId });
      break;
  }
  return chunks;
}
