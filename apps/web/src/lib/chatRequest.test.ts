import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import { shouldSendAutomatically } from "./autoSend";
import { chatRequestBody, turnAnswers } from "./chatRequest";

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
