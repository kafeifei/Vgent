import { Chat } from "@ai-sdk/react";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { describe, expect, it } from "vitest";
import { createMessageStabilizer } from "./stableMessages";

type Part = UIMessage["parts"][number];

const text = (value: string, state: "streaming" | "done" = "done"): Part => ({ type: "text", text: value, state });
const call = (id: string, state: string, extra: Record<string, unknown> = {}): Part =>
  ({ type: "dynamic-tool", toolName: "bash", toolCallId: id, state, input: { command: "ls" }, ...extra }) as unknown as Part;

/** What `ReactChatState.snapshot` hands out: the message and every part of it copied one level deep. */
const snapshot = (message: UIMessage): UIMessage => ({ ...message, parts: message.parts.map((part) => ({ ...part })) });

describe("createMessageStabilizer", () => {
  it("gives a part that did not change the identity it had, and a changed one a new one", () => {
    const stabilize = createMessageStabilizer();
    const user: UIMessage = { id: "u", role: "user", parts: [text("改")] };
    const working: UIMessage = { id: "a", role: "assistant", parts: [call("c1", "output-available", { output: { exitCode: 0 } }), text("正在", "streaming")] };

    const first = stabilize([user, snapshot(working)]);
    (working.parts[1] as { text: string }).text += "改";
    const second = stabilize([user, snapshot(working)]);

    expect(second).not.toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1]!.parts[0]).toBe(first[1]!.parts[0]);
    expect(second[1]!.parts[1]).not.toBe(first[1]!.parts[1]);
    expect(second[1]!.parts[1]).toEqual(text("正在改", "streaming"));
  });

  it("gives back the same list when a new one says nothing new", () => {
    const stabilize = createMessageStabilizer();
    const working: UIMessage = { id: "a", role: "assistant", parts: [text("好")], metadata: { usage: { inputTokens: 10 } } };
    const first = stabilize([snapshot(working)]);
    // The SDK clones the metadata object for every snapshot as well.
    expect(stabilize([{ ...snapshot(working), metadata: { ...(working.metadata as object) } }])).toBe(first);
    expect(stabilize([snapshot(working)])).toBe(first);
  });

  it("gives a message whose metadata changed a new identity, with the parts it had", () => {
    const stabilize = createMessageStabilizer();
    const working: UIMessage = { id: "a", role: "assistant", parts: [text("好")] };
    const first = stabilize([snapshot(working)]);
    const second = stabilize([{ ...snapshot(working), metadata: { usage: { inputTokens: 10 } } }]);
    expect(second[0]).not.toBe(first[0]);
    expect(second[0]!.metadata).toEqual({ usage: { inputTokens: 10 } });
    expect(second[0]!.parts).toBe(first[0]!.parts);
  });

  it("notices a field that went away, and one that is there but undefined", () => {
    const stabilize = createMessageStabilizer();
    const first = stabilize([{ id: "a", role: "assistant", parts: [call("c", "output-available", { preliminary: true, output: 1 })] }]);
    const second = stabilize([{ id: "a", role: "assistant", parts: [call("c", "output-available", { output: 1 })] }]);
    expect(second[0]!.parts[0]).not.toBe(first[0]!.parts[0]);
    expect("preliminary" in second[0]!.parts[0]!).toBe(false);
    const third = stabilize([{ id: "a", role: "assistant", parts: [call("c", "output-available", { output: 1, errorText: undefined })] }]);
    expect(third[0]!.parts[0]).not.toBe(second[0]!.parts[0]);
  });

  it("never holds on to the SDK's working message, which goes on being edited in place", () => {
    const stabilize = createMessageStabilizer();
    const user: UIMessage = { id: "u", role: "user", parts: [text("改")] };
    // `pushMessage`: the first write of a response puts the working object itself in the list.
    const working: UIMessage = { id: "a", role: "assistant", parts: [text("正", "streaming")] };
    const first = stabilize([user, working]);
    expect(first[1]).not.toBe(working);
    expect(first[1]!.parts[0]).not.toBe(working.parts[0]);

    // Edited in place, then published the usual way: the copy before must not have moved with it.
    (working.parts[0] as { text: string }).text += "在";
    expect(first[1]!.parts[0]).toEqual(text("正", "streaming"));
    const second = stabilize([user, snapshot(working)]);
    expect(second[1]!.parts[0]).toEqual(text("正在", "streaming"));
    expect(second[1]!.parts[0]).not.toBe(first[1]!.parts[0]);
  });

  it("reads the last message again even when it is the object it was", () => {
    const stabilize = createMessageStabilizer();
    const working: UIMessage = { id: "a", role: "assistant", parts: [text("正", "streaming")] };
    const first = stabilize([working]);
    // Edited in place without a snapshot in between (a write the SDK skipped), seen through a new list.
    (working.parts[0] as { text: string }).text += "在";
    working.parts.push(call("c1", "input-available"));
    const second = stabilize([working]);
    expect(second).toEqual([working]);
    expect(second[0]).not.toBe(first[0]);
    expect(first[0]!.parts).toHaveLength(1);
  });

  it("takes a history read again from the server as it comes, keeping what is plainly the same", () => {
    const stabilize = createMessageStabilizer();
    const history: UIMessage[] = [
      { id: "u", role: "user", parts: [text("改")] },
      { id: "a", role: "assistant", parts: [call("c1", "output-available", { output: { exitCode: 0 } }), text("好了")] },
    ];
    const first = stabilize(history);
    const reread = JSON.parse(JSON.stringify(history)) as UIMessage[];
    const second = stabilize(reread);
    expect(second).toEqual(history);
    // Text is compared by value, so the user message is the one it was; a call's input is a new object.
    expect(second[0]).toBe(first[0]);
    expect(second[1]!.parts[1]).toBe(first[1]!.parts[1]);
    expect(second[1]!.parts[0]).not.toBe(first[1]!.parts[0]);
  });

  it("follows messages that moved: one taken out, one put in front", () => {
    const stabilize = createMessageStabilizer();
    const a: UIMessage = { id: "a", role: "user", parts: [text("一")] };
    const b: UIMessage = { id: "b", role: "assistant", parts: [text("二")] };
    const c: UIMessage = { id: "c", role: "user", parts: [text("三")] };
    const first = stabilize([a, b, c]);
    const second = stabilize([snapshot(b), snapshot(c)]);
    expect(second).toEqual([b, c]);
    expect(second[0]).toBe(first[1]);
    const third = stabilize([a, b, c]);
    expect(third).toEqual([a, b, c]);
    expect(third[1]).toBe(first[1]);
  });

  it("is asked twice about one list and answers the same (a render run twice)", () => {
    const stabilize = createMessageStabilizer();
    const list: UIMessage[] = [{ id: "a", role: "assistant", parts: [text("好")] }];
    expect(stabilize(list)).toBe(stabilize(list));
  });
});

describe("against the SDK's own chat", () => {
  /** A transport that plays `chunks` back as the one response. */
  const scripted = (chunks: UIMessageChunk[]): ChatTransport<UIMessage> => ({
    reconnectToStream: async () => null,
    sendMessages: async () => new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  });

  it("says exactly what the chat says after every chunk, with settled parts keeping their identity", async () => {
    const chunks: UIMessageChunk[] = [
      { type: "start", messageId: "a1" },
      { type: "start-step" },
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "先看" },
      { type: "reasoning-end", id: "r1" },
      { type: "tool-input-start", toolCallId: "c1", toolName: "bash", dynamic: true },
      { type: "tool-input-delta", toolCallId: "c1", inputTextDelta: '{"command":"l' },
      { type: "tool-input-delta", toolCallId: "c1", inputTextDelta: 's"}' },
      { type: "tool-input-available", toolCallId: "c1", toolName: "bash", input: { command: "ls" }, dynamic: true },
      { type: "tool-input-start", toolCallId: "c2", toolName: "bash", dynamic: true },
      { type: "tool-input-available", toolCallId: "c2", toolName: "bash", input: { command: "pwd" }, dynamic: true },
      { type: "tool-output-available", toolCallId: "c1", output: { stdout: "a.ts", exitCode: 0 }, preliminary: true },
      { type: "tool-output-available", toolCallId: "c1", output: { stdout: "a.ts\nb.ts", exitCode: 0 } },
      { type: "tool-output-available", toolCallId: "c2", output: { stdout: "/repo", exitCode: 0 } },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "两个" },
      { type: "text-delta", id: "t1", delta: "文件" },
      { type: "text-end", id: "t1" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ];
    const chat = new Chat<UIMessage>({ id: "t", messages: [], transport: scripted(chunks) });
    const stabilize = createMessageStabilizer();
    const seen: UIMessage[][] = [];
    const unsubscribe = chat["~registerMessagesCallback"](() => {
      const stable = stabilize(chat.messages);
      // The SDK's list may hold its working message: compare what each says, as a copy.
      expect(stable).toEqual(structuredClone(chat.messages));
      seen.push(stable);
    });
    await chat.sendMessage({ text: "看看有什么" });
    unsubscribe();

    expect(seen.length).toBeGreaterThan(12);
    const reply = seen.at(-1)!.at(-1)!;
    expect(reply.parts.map((part) => part.type)).toEqual(["step-start", "reasoning", "dynamic-tool", "dynamic-tool", "step-start", "text"]);

    // Between two frames, a part that reads the same is the same object — so identity says "changed".
    let kept = 0;
    for (let frame = 1; frame < seen.length; frame += 1) {
      const before = seen[frame - 1]!.at(-1)!;
      const after = seen[frame]!.at(-1)!;
      if (before.id !== after.id) continue;
      after.parts.forEach((part, index) => {
        const was = before.parts[index];
        if (was == null) return;
        if (JSON.stringify(was) === JSON.stringify(part)) {
          expect(part).toBe(was);
          kept += 1;
        } else expect(part).not.toBe(was);
      });
      // The user message before it is never touched.
      expect(seen[frame]![0]).toBe(seen[frame - 1]![0]);
    }
    expect(kept).toBeGreaterThan(20);
    // By the end the thought and both calls had sat untouched through the whole reply.
    const midReply = seen.at(-4)!.at(-1)!;
    expect(reply.parts.slice(0, 5).every((part, index) => part === midReply.parts[index])).toBe(true);
  });
});
