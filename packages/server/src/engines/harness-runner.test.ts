import type { HarnessAgentContinueTurnState, HarnessAgentResumeSessionState } from "@vgent/engines";
import { convertToModelMessages, type TextStreamPart, type ToolSet, type UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { answerAllowlisted, createHarnessRunner, type HarnessSessionRuntime } from "./harness-runner.js";
import type { EngineContext } from "./registry.js";

function fixture(continuing = false) {
  const resumeFrom = { sessionId: "finished-session" } as unknown as HarnessAgentResumeSessionState;
  const continueFrom = { sessionId: "live-session" } as unknown as HarnessAgentContinueTurnState;
  const stream = new ReadableStream({ start: (controller) => controller.close() });
  const runtime = {
    session: { hasUnfinishedTurn: vi.fn(() => false) },
    harnessAgent: {
      stream: vi.fn(async () => ({ stream })),
      continueStream: vi.fn(async () => ({ stream })),
      experimental_steer: vi.fn(async () => {}),
    },
    stop: vi.fn(async () => resumeFrom),
    suspend: vi.fn(async () => continueFrom),
    dispose: vi.fn(async () => {}),
  };
  const saveHarnessState = vi.fn(async () => {});
  const log = { warn: vi.fn() };
  const ctx = {
    thread: { id: "thread-1" },
    harnessState: { resumeFrom },
    saveHarnessState,
    log,
  } as unknown as EngineContext;
  const cleanup = vi.fn(async () => {});
  const transform = vi.fn((input) => input);
  const runner = createHarnessRunner({
    engine: runtime as unknown as HarnessSessionRuntime, ctx, label: "test", continuing, cleanup, transform,
  });
  return { runner, runtime, resumeFrom, continueFrom, saveHarnessState, cleanup, transform, log };
}

describe("shared harness runner", () => {
  it("saves a finished session once and does not destroy its resume state", async () => {
    const f = fixture();
    await f.runner.finish();
    await f.runner.finish();
    await f.runner.destroy();
    expect(f.runtime.stop).toHaveBeenCalledTimes(1);
    expect(f.saveHarnessState).toHaveBeenCalledExactlyOnceWith({
      version: 1, sessionId: "thread-1", resumeFrom: f.resumeFrom, updatedAt: expect.any(String),
    });
    expect(f.runtime.dispose).not.toHaveBeenCalled();
    expect(f.cleanup).toHaveBeenCalledTimes(1);
  });

  it("suspends an open turn without stopping it and keeps both recovery states", async () => {
    const f = fixture();
    f.runtime.session.hasUnfinishedTurn.mockReturnValue(true);
    expect(f.runner.hasUnfinishedTurn()).toBe(true);
    const state = await f.runner.suspend!();
    expect(state).toEqual({
      version: 1, sessionId: "thread-1", resumeFrom: f.resumeFrom,
      continueFrom: f.continueFrom, keptRuntime: expect.any(String), updatedAt: expect.any(String),
    });
    // The runtime it leaves running is kept under the very name the state carries.
    expect(f.runtime.suspend).toHaveBeenCalledExactlyOnceWith(state.keptRuntime);
    await f.runner.destroy();
    await f.runner.finish();
    expect(f.runtime.stop).not.toHaveBeenCalled();
    expect(f.runtime.dispose).not.toHaveBeenCalled();
    expect(f.saveHarnessState).not.toHaveBeenCalled();
    expect(f.cleanup).toHaveBeenCalledTimes(1);
    await expect(f.runner.suspend!()).rejects.toThrow("已经结束");
  });

  it.each(["suspend", "stop", "save"] as const)("releases resources when %s fails", async (failure) => {
    const f = fixture();
    const error = new Error("failed");
    if (failure === "suspend") f.runtime.suspend.mockRejectedValue(error);
    else if (failure === "stop") f.runtime.stop.mockRejectedValue(error);
    else f.saveHarnessState.mockRejectedValue(error);
    if (failure === "suspend") await expect(f.runner.suspend!()).rejects.toBe(error);
    else await f.runner.finish();
    await f.runner.destroy();
    expect(f.runtime.dispose).toHaveBeenCalledTimes(1);
    expect(f.cleanup).toHaveBeenCalledTimes(1);
    if (failure !== "save") expect(f.saveHarnessState).not.toHaveBeenCalled();
  });

  it("destroys a discarded session without saving it, even when disposal fails", async () => {
    const f = fixture();
    f.runtime.dispose.mockRejectedValue(new Error("dispose failed"));
    await f.runner.destroy();
    await f.runner.finish();
    expect(f.runtime.stop).not.toHaveBeenCalled();
    expect(f.saveHarnessState).not.toHaveBeenCalled();
    expect(f.log.warn).toHaveBeenCalledTimes(1);
    expect(f.cleanup).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("continues an approval (%s) once and routes the next prompt normally", async (approved) => {
    const f = fixture(true);
    const abortSignal = new AbortController().signal;
    const messages = await convertToModelMessages([
      { id: "u1", role: "user", parts: [{ type: "text", text: "read a file" }] },
      { id: "a1", role: "assistant", parts: [{ type: "tool-read", toolCallId: "call-1", state: "approval-responded",
        input: { path: "file.txt" }, providerExecuted: true, approval: { id: "approval-1", approved } }] },
    ] as unknown as UIMessage[]);
    await f.runner.stream({ messages, abortSignal });
    expect(f.runtime.harnessAgent.continueStream).toHaveBeenCalledExactlyOnceWith({
      session: f.runtime.session, abortSignal,
      toolApprovalContinuations: [expect.objectContaining({ approvalId: "approval-1", approved })],
      // A denial comes with the `execution-denied` result `convertToModelMessages`
      // makes up for it. The harness is handed the history as it is — what its
      // own `stream()` does — and matches results to calls that wait for one,
      // so this one, for a built-in call that waited on an approval, is unused.
      toolResultContinuations: approved ? [] : [expect.objectContaining({ toolCallId: "call-1", output: expect.objectContaining({ type: "execution-denied" }) })],
    });
    const prompt = [{ role: "user" as const, content: "next" }];
    await f.runner.stream({ messages: prompt, abortSignal });
    expect(f.runtime.harnessAgent.stream).toHaveBeenCalledExactlyOnceWith({
      session: f.runtime.session, messages: prompt, abortSignal, options: undefined,
    });
    expect(f.transform).toHaveBeenCalledTimes(2);
    await f.runner.steer!("another instruction", "steer-1");
    expect(f.runtime.harnessAgent.experimental_steer).toHaveBeenCalledExactlyOnceWith({
      session: f.runtime.session, text: "another instruction", messageId: "steer-1",
    });
    await f.runner.destroy();
  });

  it("keeps the continuation available when attaching the stream fails", async () => {
    const f = fixture(true);
    f.runtime.harnessAgent.continueStream.mockRejectedValueOnce(new Error("attach failed"));
    const input = { messages: [], abortSignal: new AbortController().signal };
    await expect(f.runner.stream(input)).rejects.toThrow("attach failed");
    await f.runner.stream(input);
    expect(f.runtime.harnessAgent.continueStream).toHaveBeenCalledTimes(2);
    expect(f.runtime.harnessAgent.stream).not.toHaveBeenCalled();
    await f.runner.destroy();
  });

  type Part = TextStreamPart<ToolSet>;
  const streamOf = (parts: unknown[]) =>
    new ReadableStream<Part>({
      start(controller) {
        for (const part of parts) controller.enqueue(part as Part);
        controller.close();
      },
    });
  const drain = async (stream: ReadableStream<Part>) => {
    const parts: Part[] = [];
    for await (const part of stream as unknown as AsyncIterable<Part>) parts.push(part);
    return parts;
  };
  const call = (id: string, toolName: string, input: unknown) => ({ type: "tool-call", toolCallId: id, toolName, input, providerExecuted: true });
  const request = (id: string, toolName: string, input: unknown) => ({ type: "tool-approval-request", approvalId: `approval-${id}`, toolCall: call(id, toolName, input) });
  const finish = { type: "finish", finishReason: "stop", totalUsage: {} };

  it("answers an allowlisted approval itself and goes on with the turn in the same stream", async () => {
    const f = fixture();
    f.runtime.harnessAgent.stream
      .mockResolvedValueOnce({ stream: streamOf([{ type: "start" }, call("c1", "Bash", { command: "git status" }), request("c1", "Bash", { command: "git status" }), finish]) })
      .mockResolvedValueOnce({ stream: streamOf([{ type: "start" }, { type: "tool-result", toolCallId: "c1", toolName: "Bash", output: "clean" }, { type: "text-delta", id: "t", text: "done" }, finish]) });
    const ctx = { thread: { id: "thread-1" }, alwaysAllow: [], currentAllowlist: async () => ["Bash"], log: f.log } as unknown as EngineContext;
    const runner = createHarnessRunner({ engine: f.runtime as unknown as HarnessSessionRuntime, ctx, label: "test", continuing: false });
    const abortSignal = new AbortController().signal;
    const parts = await drain((await runner.stream({ messages: [{ role: "user", content: "check" }], abortSignal })).stream);

    expect(parts.map((part) => part.type)).toEqual(["start", "tool-call", "tool-approval-request", "tool-approval-response", "tool-result", "text-delta", "finish"]);
    expect(parts[3]).toMatchObject({ approvalId: "approval-c1", approved: true });
    // The second call is the answer a click on 允许 would have sent.
    expect(f.runtime.harnessAgent.stream).toHaveBeenCalledTimes(2);
    expect(f.runtime.harnessAgent.stream.mock.calls[1]![0]).toMatchObject({
      session: f.runtime.session,
      abortSignal,
      messages: [
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1" }, { type: "tool-approval-request", approvalId: "approval-c1", toolCallId: "c1" }] },
        { role: "tool", content: [{ type: "tool-approval-response", approvalId: "approval-c1", approved: true }] },
      ],
    });
  });

  it("leaves a request the list does not cover to the human, with the covered ones already approved", async () => {
    const resume = vi.fn();
    const parts = await drain(
      answerAllowlisted(
        streamOf([{ type: "start" }, request("c1", "Read", { path: "a" }), request("c2", "Bash", { command: "rm -rf build" }), finish]),
        { allowlist: async () => ["Read"], resume },
      ),
    );
    expect(parts.map((part) => part.type)).toEqual(["start", "tool-approval-request", "tool-approval-response", "tool-approval-request", "finish"]);
    expect(parts[2]).toMatchObject({ approvalId: "approval-c1", approved: true });
    expect(resume).not.toHaveBeenCalled();
  });

  it("passes a turn through untouched when nothing is allowlisted, and reads the list as it stands at each request", async () => {
    const untouched = [{ type: "start" }, request("c1", "Bash", { command: "ls" }), finish];
    expect(await drain(answerAllowlisted(streamOf(untouched), { allowlist: async () => [], resume: vi.fn() }))).toEqual(untouched);

    // 「一直允许」 clicked on the first card: the second request, later in the same turn, is covered.
    let list: string[] = [];
    const resume = vi
      .fn()
      .mockImplementationOnce(async () => streamOf([{ type: "start" }, request("c2", "Edit", { path: "b" }), finish]))
      .mockImplementationOnce(async () => streamOf([{ type: "start" }, finish]));
    const first = answerAllowlisted(streamOf([{ type: "start" }, request("c1", "Edit", { path: "a" }), finish]), { allowlist: async () => list, resume });
    expect((await drain(first)).map((part) => part.type)).toEqual(["start", "tool-approval-request", "finish"]);
    list = ["Edit"];
    const second = answerAllowlisted(await resume(), { allowlist: async () => list, resume });
    expect((await drain(second)).map((part) => part.type)).toEqual(["start", "tool-approval-request", "tool-approval-response", "finish"]);
    expect(resume).toHaveBeenCalledTimes(2);
  });
});
