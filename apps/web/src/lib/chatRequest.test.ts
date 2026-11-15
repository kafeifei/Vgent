import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import { shouldSendAutomatically } from "./autoSend";
import { chatRequestBody, stillOpen, turnAnswers } from "./chatRequest";

const user = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
const assistant = (id: string, ...parts: unknown[]): UIMessage => ({ id, role: "assistant", parts } as unknown as UIMessage);

const STEP = { type: "step-start" };
const bash = (toolCallId: string, state: string, extra: object = {}) => ({ type: "tool-bash", toolCallId, state, input: { command: "ls" }, providerExecuted: true, ...extra });
const ask = (toolCallId: string, state: string, extra: object = {}) => ({ type: "tool-askUserQuestions", toolCallId, state, input: { questions: [] }, ...extra });

describe("chatRequestBody", () => {
  it("is the new user message and nothing of the conversation before it", () => {
    const history = [user("u1", "第一轮"), assistant("a1", { type: "text", text: "x".repeat(100_000) })];
    const prompt: UIMessage = { id: "u2", role: "user", parts: [{ type: "file", mediaType: "image/png", url: "data:image/png;base64,AAAA" }, { type: "text", text: "第二轮" }] };

    expect(chatRequestBody([...history, prompt])).toEqual({ message: prompt });
    expect(JSON.stringify(chatRequestBody([...history, prompt])).length).toBeLessThan(250);
  });

  it("is the answers when the chat continues the assistant's turn", () => {
    const paused = assistant("a1", STEP, { type: "text", text: "x".repeat(100_000) }, STEP, bash("c1", "approval-responded", { approval: { id: "ap1", approved: true } }));
    expect(chatRequestBody([user("u1", "跑"), paused])).toEqual({ answers: { messageId: "a1", approvals: [{ id: "ap1", approved: true }], outputs: [] } });
  });

  it("leaves a chat with neither to the transport's own body", () => {
    expect(chatRequestBody([])).toBeUndefined();
    expect(chatRequestBody([{ id: "s1", role: "system", parts: [{ type: "text", text: "规则" }] }])).toBeUndefined();
  });
});

describe("turnAnswers", () => {
  it("lists 允许 and 拒绝 by the approval's id, with the reason when one was given", () => {
    const message = assistant(
      "a1",
      STEP,
      bash("c1", "approval-responded", { approval: { id: "ap1", approved: true } }),
      bash("c2", "approval-responded", { approval: { id: "ap2", approved: false, reason: "太危险" } }),
      bash("c3", "approval-requested", { approval: { id: "ap3" } }),
    );
    expect(turnAnswers(message)).toEqual({
      messageId: "a1",
      approvals: [{ id: "ap1", approved: true }, { id: "ap2", approved: false, reason: "太危险" }],
      outputs: [],
    });
  });

  it("lists a question card's answer, or the error it was closed with", () => {
    const message = assistant("a1", STEP, ask("q1", "output-available", { output: { action: "answer", answers: ["蓝色"] } }), ask("q2", "output-error", { errorText: "用户取消了" }), ask("q3", "input-available"));
    expect(turnAnswers(message).outputs).toEqual([{ toolCallId: "q1", output: { action: "answer", answers: ["蓝色"] } }, { toolCallId: "q2", errorText: "用户取消了" }]);
  });

  it("sends no output of a call the engine ran, nor of an earlier step", () => {
    const message = assistant(
      "a1",
      STEP,
      { type: "tool-read", toolCallId: "r0", state: "output-available", input: {}, output: "x".repeat(50_000) },
      ask("q0", "output-available", { output: "早先答过的" }),
      STEP,
      bash("c1", "output-available", { output: "x".repeat(50_000) }),
      ask("q1", "output-available", { output: "这次的" }),
    );
    expect(turnAnswers(message)).toEqual({ messageId: "a1", approvals: [], outputs: [{ toolCallId: "q1", output: "这次的" }] });
  });

  it("has an answer to send whenever the chat decides to continue on one", () => {
    // Every shape `shouldSendAutomatically` continues from because of a human
    // answer carries that answer in the request.
    const continued = [
      assistant("a1", STEP, bash("c1", "approval-responded", { approval: { id: "ap1", approved: true } })),
      assistant("a1", STEP, bash("c1", "approval-responded", { approval: { id: "ap1", approved: false } }), { type: "tool-write", toolCallId: "w1", state: "input-streaming" }),
      assistant("a1", STEP, bash("c1", "approval-responded", { approval: { id: "ap1", approved: true } }), { type: "tool-grep", toolCallId: "g1", state: "input-available", input: {}, providerExecuted: true }),
      assistant("a1", STEP, ask("q1", "output-available", { output: 1 })),
    ];
    for (const message of continued) {
      expect(shouldSendAutomatically({ messages: [user("u1", "跑"), message] })).toBe(true);
      const { approvals, outputs } = turnAnswers(message);
      expect(approvals.length + outputs.length).toBeGreaterThan(0);
    }
  });
});

describe("stillOpen", () => {
  const lost = { messageId: "a1", approvals: [{ id: "ap1", approved: true }], outputs: [] };

  it("is the answers themselves while the message still asks for them", () => {
    const record = assistant("a1", STEP, bash("c1", "approval-requested", { approval: { id: "ap1" } }));
    expect(stillOpen(record, lost)).toEqual({ approvals: [{ id: "ap1", approved: true }], outputs: [] });
  });

  it("is nothing once the card was answered elsewhere, ran, was denied or was closed — whatever the verdict was", () => {
    const moved = [
      bash("c1", "approval-responded", { approval: { id: "ap1", approved: true } }),
      bash("c1", "approval-responded", { approval: { id: "ap1", approved: false } }),
      bash("c1", "output-available", { approval: { id: "ap1", approved: true }, output: 1 }),
      bash("c1", "output-denied", { approval: { id: "ap1", approved: false } }),
      bash("c1", "output-error", { approval: { id: "ap1" }, errorText: "回合被停止" }),
    ];
    for (const part of moved) expect(stillOpen(assistant("a1", STEP, part), lost), JSON.stringify(part)).toBeUndefined();
  });

  it("is nothing for another message, another card, or no assistant message at all", () => {
    expect(stillOpen(assistant("a2", STEP, bash("c1", "approval-requested", { approval: { id: "ap1" } })), lost)).toBeUndefined();
    // A new card in the same message: a new approval id, which the old answer does not name.
    expect(stillOpen(assistant("a1", STEP, bash("c1", "output-available", { output: 1 }), STEP, bash("c2", "approval-requested", { approval: { id: "ap2" } })), lost)).toBeUndefined();
    expect(stillOpen(user("u2", "换个话题"), lost)).toBeUndefined();
    expect(stillOpen(undefined, lost)).toBeUndefined();
  });

  it("drops all of it when one of two approvals is no longer asked for", () => {
    const both = { messageId: "a1", approvals: [{ id: "ap1", approved: true }, { id: "ap2", approved: false }], outputs: [] };
    const record = assistant("a1", STEP, bash("c1", "approval-responded", { approval: { id: "ap1", approved: false } }), bash("c2", "approval-requested", { approval: { id: "ap2" } }));
    expect(stillOpen(record, both)).toBeUndefined();
  });

  it("keeps the output a question card still waits for, with its tool's name, and none of the engine's own listed beside it", () => {
    const answers = { messageId: "a1", approvals: [], outputs: [{ toolCallId: "r1", output: "文件内容" }, { toolCallId: "q1", output: { answers: ["蓝色"] } }] };
    const record = assistant("a1", STEP, { type: "tool-read", toolCallId: "r1", state: "output-available", input: {}, output: "文件内容" }, ask("q1", "input-available"));
    expect(stillOpen(record, answers)).toEqual({ approvals: [], outputs: [{ toolCallId: "q1", output: { answers: ["蓝色"] }, tool: "askUserQuestions" }] });
    // Answered elsewhere since: nothing of it is news.
    expect(stillOpen(assistant("a1", STEP, ask("q1", "output-available", { output: { answers: ["红色"] } })), answers)).toBeUndefined();
  });
});
