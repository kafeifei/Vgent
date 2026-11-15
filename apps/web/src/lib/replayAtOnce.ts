import type { UIMessageChunk } from "ai";

/** The server's 「what came before this was already there when you joined」 (`REPLAYED_CHUNK`, `chunk-hub.ts`). */
const isReplayedMark = (chunk: UIMessageChunk): boolean => chunk.type === "data-replayed";

/**
 * A joined stream whose backlog arrives in one piece.
 *
 * A page that joins a turn under way is sent every chunk of it from the start,
 * and the SDK rebuilds the assistant message from an empty one as they come.
 * Over a real connection they come in several reads, so the message on screen
 * — complete a moment ago, from the record — shrank to nothing and grew back:
 * the log jumped, the reader's place in a long turn was lost, every group they
 * had opened closed again.
 *
 * The server marks where the backlog ends. Up to that mark the chunks are held
 * and then handed on together; the SDK applies them without yielding to the
 * page in between, and what is drawn next is the message as it stands now.
 * From the mark on, chunks pass as they arrive. A stream that ends without a
 * mark is handed on whole.
 */
export function replayAtOnce(stream: ReadableStream<UIMessageChunk>): ReadableStream<UIMessageChunk> {
  const reader = stream.getReader();
  let held: UIMessageChunk[] = [];
  let caughtUp = false;
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          for (const chunk of held) controller.enqueue(chunk);
          held = [];
          controller.close();
          return;
        }
        if (isReplayedMark(value)) {
          if (caughtUp) continue;
          caughtUp = true;
          if (held.length === 0) continue;
          for (const chunk of held) controller.enqueue(chunk);
          held = [];
          return;
        }
        if (caughtUp) {
          controller.enqueue(value);
          return;
        }
        held.push(value);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
