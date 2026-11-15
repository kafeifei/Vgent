import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it } from "vitest";
import { messageChunks, withPrelude } from "./resume-prelude.js";

const streamOf = (chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> =>
  new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

/** What a client that joins a stream ends up with: the SDK builds the message from a blank one. */
async function joined(stream: ReadableStream<UIMessageChunk>): Promise<{ message: UIMessage | undefined; errors: unknown[] }> {
  const errors: unknown[] = [];
  let message: UIMessage | undefined;
  for await (const next of readUIMessageStream({ stream, onError: (error) => errors.push(error) })) message = next;
  return { message, errors };
}

/** The assistant message a turn stopped in, its approval since answered. */
const answered: UIMessage = {
  id: "m1",
  role: "assistant",
  parts: [
    { type: "step-start" },
    { type: "text", text: "这就跑。", state: "done" },
    { type: "data-steer", id: "s1", data: { text: "先别动 main", messageId: "s1" } },
    {
      type: "tool-bash",
      toolCallId: "tc1",
      state: "approval-responded",
      input: { command: "sleep 8 && echo web-check" },
      approval: { id: "ap1", approved: true },
    },
  ] as UIMessage["parts"],
};

/** What the hub holds for the turn that continues it: only what is new, under the same message id. */
const continuation: UIMessageChunk[] = [
  { type: "start", messageId: "m1" },
  { type: "tool-approval-response", approvalId: "ap1", approved: true },
  { type: "tool-output-available", toolCallId: "tc1", output: { stdout: "web-check" } },
  { type: "start-step" },
  { type: "text-start", id: "t9" },
  { type: "text-delta", id: "t9", delta: "web-check" },
  { type: "text-end", id: "t9" },
  { type: "finish" },
];

describe("withPrelude", () => {
  it("is what stands between a joined continuation and the crash", async () => {
    const bare = await joined(streamOf(continuation));
    expect(bare.errors.map((error) => (error as Error).message)).toEqual(['No tool invocation found for approval ID "ap1".']);
  });

  it("rebuilds the message a continuation addresses, then applies the continuation to it", async () => {
    const { message, errors } = await joined(withPrelude(streamOf(continuation), answered));

    expect(errors).toEqual([]);
    expect(message?.id).toBe("m1");
    const parts = message?.parts ?? [];
    expect(parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual(["这就跑。", "web-check"]);
    expect(parts.find((part) => part.type === "tool-bash")).toMatchObject({ state: "output-available", output: { stdout: "web-check" }, input: { command: "sleep 8 && echo web-check" } });
    // The app's own markers are part of the message too.
    expect(parts.find((part) => part.type === "data-steer")).toMatchObject({ id: "s1", data: { text: "先别动 main" } });
  });

  it("keeps what came before when the continuation opens with text and addresses nothing", async () => {
    // A question card answered: the engine goes straight on to its next step.
    const afterQuestion: UIMessage = {
      id: "m2",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "先问一句。", state: "done" },
        { type: "tool-askUserQuestions", toolCallId: "q1", state: "output-available", input: { questions: [] }, output: { answers: ["蓝色"] } },
      ] as UIMessage["parts"],
    };
    const next: UIMessageChunk[] = [
      { type: "start", messageId: "m2" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "那就用蓝色。" },
    ];
    // Unrepaired this does not throw: it quietly replaces the message with its tail.
    expect((await joined(streamOf(next))).message?.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual(["那就用蓝色。"]);

    const { message, errors } = await joined(withPrelude(streamOf(next), afterQuestion));
    expect(errors).toEqual([]);
    expect(message?.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual(["先问一句。", "那就用蓝色。"]);
    expect(message?.parts.find((part) => part.type === "tool-askUserQuestions")).toMatchObject({ state: "output-available", output: { answers: ["蓝色"] } });
  });

  it("puts the message behind `start`, wherever that comes: an empty replay's mark may precede it", async () => {
    const marked: UIMessageChunk[] = [{ type: "data-replayed", data: {}, transient: true }, ...continuation];
    const chunks: UIMessageChunk[] = [];
    for await (const chunk of withPrelude(streamOf(marked), answered)) chunks.push(chunk);
    expect(chunks.slice(0, 3).map((chunk) => chunk.type)).toEqual(["data-replayed", "start", "start-step"]);
    const { message, errors } = await joined(withPrelude(streamOf(marked), answered));
    expect(errors).toEqual([]);
    expect(message?.parts.find((part) => part.type === "tool-bash")).toMatchObject({ state: "output-available" });
  });

  it("leaves a turn that builds its own message alone", async () => {
    const fresh: UIMessageChunk[] = [
      { type: "start", messageId: "m3" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "hello" },
      { type: "text-end", id: "t1" },
      { type: "finish" },
    ];
    const stream = streamOf(fresh);
    expect(withPrelude(stream, undefined)).toBe(stream);
    expect((await joined(stream)).message?.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual(["hello"]);
  });

  it("says every kind of tool part the way it was built", () => {
    const message: UIMessage = {
      id: "m4",
      role: "assistant",
      parts: [
        { type: "tool-read", toolCallId: "a", state: "input-streaming", input: undefined },
        { type: "dynamic-tool", toolName: "bash", toolCallId: "b", state: "output-error", input: { command: "false" }, errorText: "exit 1" },
        { type: "tool-write", toolCallId: "c", state: "output-denied", input: { file_path: "a" }, approval: { id: "ap", approved: false, reason: "不要" } },
      ] as UIMessage["parts"],
    };
    expect(messageChunks(message).map((chunk) => chunk.type)).toEqual([
      "tool-input-start",
      "tool-input-available",
      "tool-output-error",
      "tool-input-available",
      "tool-approval-request",
      "tool-approval-response",
      "tool-output-denied",
    ]);
  });
});
