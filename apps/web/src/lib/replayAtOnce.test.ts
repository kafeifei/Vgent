import { Chat } from "@ai-sdk/react";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { describe, expect, it } from "vitest";
import { replayAtOnce } from "./replayAtOnce";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
const MARK: UIMessageChunk = { type: "data-replayed", data: {}, transient: true };

/** A stream whose chunks arrive one network read at a time, as a real replay does. */
const trickled = (chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> =>
  new ReadableStream<UIMessageChunk>({
    async start(controller) {
      for (const chunk of chunks) {
        await tick();
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });

const text = (id: string, value: string): UIMessageChunk[] => [
  { type: "text-start", id },
  { type: "text-delta", id, delta: value },
  { type: "text-end", id },
];

const record: UIMessage[] = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "做个长的" }] },
  { id: "m1", role: "assistant", parts: [{ type: "step-start" }, { type: "text", text: "第一段", state: "done" }, { type: "text", text: "第二段", state: "done" }] },
];
const backlog: UIMessageChunk[] = [{ type: "start", messageId: "m1" }, { type: "start-step" }, ...text("a", "第一段"), ...text("b", "第二段")];
const live: UIMessageChunk[] = [...text("c", "第三段"), { type: "finish" }];

/** A chat that holds the record and joins `stream`; every length its last message's text had on the way. */
async function joined(stream: () => ReadableStream<UIMessageChunk>) {
  const transport: ChatTransport<UIMessage> = { sendMessages: async () => trickled([]), reconnectToStream: async () => stream() };
  const chat = new Chat<UIMessage>({ id: "t", messages: [], transport });
  chat.messages = record;
  const lengths: number[] = [];
  const stop = chat["~registerMessagesCallback"](() => {
    lengths.push((chat.messages.at(-1)?.parts ?? []).reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0));
  });
  await chat.resumeStream();
  stop();
  return { chat, lengths };
}

describe("replayAtOnce", () => {
  it("is what keeps a joined message from shrinking to nothing and growing back", async () => {
    // Unrepaired: the message the record gave is rebuilt from empty, read by read.
    const bare = await joined(() => trickled([...backlog, MARK, ...live]));
    expect(Math.min(...bare.lengths)).toBeLessThan(6);

    const held = await joined(() => replayAtOnce(trickled([...backlog, MARK, ...live])));
    // The page is not given a turn to draw between the backlog's chunks; what
    // it sees after them is at least what it had.
    const settled = held.lengths.filter((_, index) => index >= held.lengths.findIndex((length) => length >= 6));
    expect(Math.min(...settled)).toBeGreaterThanOrEqual(6);
    expect(held.chat.messages.at(-1)?.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual(["第一段", "第二段", "第三段"]);
  });

  it("hands the backlog on in one piece, then each chunk as it comes, and drops the mark", async () => {
    const reader = replayAtOnce(trickled([...backlog, MARK, ...live])).getReader();
    const seen: Array<{ type: string; at: number }> = [];
    const started = Date.now();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen.push({ type: value.type, at: Date.now() - started });
    }
    expect(seen.map((entry) => entry.type)).toEqual([...backlog, ...live].map((chunk) => chunk.type));
    const first = seen.slice(0, backlog.length);
    expect(first.at(-1)!.at - first[0]!.at).toBeLessThanOrEqual(2);
    expect(seen.at(-1)!.at - first[0]!.at).toBeGreaterThanOrEqual(10);
  });

  it("passes on a stream with no mark whole, and one whose replay was empty as it comes", async () => {
    const collect = async (stream: ReadableStream<UIMessageChunk>) => {
      const types: string[] = [];
      for await (const chunk of stream) types.push(chunk.type);
      return types;
    };
    expect(await collect(replayAtOnce(trickled(backlog)))).toEqual(backlog.map((chunk) => chunk.type));
    expect(await collect(replayAtOnce(trickled([MARK, ...backlog])))).toEqual(backlog.map((chunk) => chunk.type));
  });
});
