import type { HarnessAgentContinueTurnState, HarnessAgentResumeSessionState } from "@vgent/engines";
import { convertToModelMessages, type UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { createHarnessRunner, type HarnessSessionRuntime } from "./harness-runner.js";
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
    expect(await f.runner.suspend!()).toEqual({
      version: 1, sessionId: "thread-1", resumeFrom: f.resumeFrom,
      continueFrom: f.continueFrom, updatedAt: expect.any(String),
    });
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
      toolResultContinuations: [],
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
});
