import {
  collectHarnessAgentToolApprovalContinuations,
  collectHarnessAgentToolResultContinuations,
  type HarnessAgent,
  type HarnessAgentSession,
} from "@ai-sdk/harness/agent";
import type { HarnessAgentContinueTurnState, HarnessAgentResumeSessionState } from "@vgent/engines";
import { isAllowlisted } from "@vgent/engine/allowlist";
import type { ModelMessage, TextStreamPart, ToolSet } from "ai";
import { randomUUID } from "node:crypto";
import { stripDeniedApprovalResults } from "./harness-messages.js";
import type { EngineContext, EngineRunner } from "./registry.js";

/** The shared session surface of the Claude Code and OpenCode adapters. */
export interface HarnessSessionRuntime {
  harnessAgent: Pick<HarnessAgent<any, any, any, any, any>, "stream" | "continueStream" | "experimental_steer">;
  session: HarnessAgentSession;
  stop(): Promise<HarnessAgentResumeSessionState>;
  /** Freezes the turn and lets its runtime outlive this process, recorded as kept under `keepAs`. */
  suspend(keepAs?: string): Promise<HarnessAgentContinueTurnState>;
  dispose(): Promise<void>;
}

type Part = TextStreamPart<ToolSet>;
type ApprovalRequest = Extract<Part, { type: "tool-approval-request" }>;

/**
 * The messages that answer `requests` with a yes, in the shape the harness
 * reads a human's answer from: the calls and their approval requests, then the
 * responses. The session holds the rest of the turn, so nothing else is needed.
 */
function approvalMessages(requests: readonly ApprovalRequest[]): ModelMessage[] {
  return [
    {
      role: "assistant",
      content: requests.flatMap((request) => [
        { type: "tool-call" as const, toolCallId: request.toolCall.toolCallId, toolName: request.toolCall.toolName, input: request.toolCall.input },
        { type: "tool-approval-request" as const, approvalId: request.approvalId, toolCallId: request.toolCall.toolCallId },
      ]),
    },
    { role: "tool", content: requests.map((request) => ({ type: "tool-approval-response" as const, approvalId: request.approvalId, approved: true })) },
  ];
}

/**
 * 「一直允许」, answered here instead of by whichever browser has the task open.
 * A harness engine decides approvals inside itself and stops the turn to ask;
 * every request the list already covers is answered on the spot, and when
 * nothing is left for the human the turn goes on in the same stream. A request
 * the list does not cover ends the stream as before, with the covered ones
 * already marked approved so the human is only asked about the rest.
 */
export function answerAllowlisted(
  first: ReadableStream<Part>,
  options: { allowlist: () => Promise<readonly string[]>; resume: (requests: readonly ApprovalRequest[]) => Promise<ReadableStream<Part>> },
): ReadableStream<Part> {
  let reader: ReadableStreamDefaultReader<Part> | undefined;
  return new ReadableStream<Part>({
    async start(controller) {
      try {
        let stream = first;
        for (let round = 0; ; round++) {
          const answered: ApprovalRequest[] = [];
          let waiting = 0;
          let finish: Part | undefined;
          reader = stream.getReader();
          for (;;) {
            const { done, value: part } = await reader.read();
            if (done) {
              reader.releaseLock();
              break;
            }
            // One turn to the consumer: a single start, and the finish of the round that really ends it.
            if (part.type === "start" && round > 0) continue;
            if (part.type === "finish") {
              finish = part;
              continue;
            }
            controller.enqueue(part);
            if (part.type !== "tool-approval-request") continue;
            const { toolName, input } = part.toolCall;
            if (isAllowlisted({ toolName, input, allowlist: await options.allowlist() })) {
              answered.push(part);
              controller.enqueue({ type: "tool-approval-response", approvalId: part.approvalId, toolCall: part.toolCall, approved: true });
            } else waiting += 1;
          }
          if (answered.length === 0 || waiting > 0) {
            if (finish != null) controller.enqueue(finish);
            break;
          }
          stream = await options.resume(answered);
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    cancel: (reason) => reader?.cancel(reason),
  });
}

/** Host lifecycle only; routing, authentication and stream semantics stay with each engine. */
export function createHarnessRunner(options: {
  engine: HarnessSessionRuntime;
  ctx: EngineContext;
  label: string;
  continuing: boolean;
  transform?: (stream: ReadableStream<TextStreamPart<ToolSet>>) => ReadableStream<TextStreamPart<ToolSet>>;
  cleanup?: () => Promise<void>;
}): EngineRunner {
  const { engine, ctx, label } = options;
  let ended = false;
  let pendingContinuation = options.continuing;
  const cleanup = async () => {
    await options.cleanup?.().catch((error: unknown) => ctx.log.warn(`清理 ${label} 宿主资源失败 (thread ${ctx.thread.id})`, error));
  };
  const dispose = async () => {
    await engine.dispose().catch((error: unknown) => ctx.log.warn(`销毁 ${label} session 失败 (thread ${ctx.thread.id})`, error));
  };

  return {
    hasUnfinishedTurn: () => engine.session.hasUnfinishedTurn(),
    async stream({ messages, abortSignal }) {
      const harnessMessages = stripDeniedApprovalResults(messages);
      const result = pendingContinuation
        ? await engine.harnessAgent.continueStream({
            session: engine.session,
            toolApprovalContinuations: collectHarnessAgentToolApprovalContinuations({ messages: harnessMessages }),
            toolResultContinuations: collectHarnessAgentToolResultContinuations({ messages: harnessMessages }),
            abortSignal,
          })
        : await engine.harnessAgent.stream({ session: engine.session, messages: harnessMessages, abortSignal, options: undefined });
      pendingContinuation = false;
      const stream = answerAllowlisted(result.stream as ReadableStream<Part>, {
        allowlist: async () => (await ctx.currentAllowlist?.()) ?? ctx.alwaysAllow ?? [],
        resume: async (requests) => {
          const next = await engine.harnessAgent.stream({ session: engine.session, messages: approvalMessages(requests), abortSignal, options: undefined });
          return next.stream as ReadableStream<Part>;
        },
      });
      return { stream: options.transform?.(stream) ?? stream };
    },
    steer: (text, messageId) => engine.harnessAgent.experimental_steer({ session: engine.session, text, messageId }),
    async destroy() {
      if (ended) return;
      ended = true;
      try { await dispose(); } finally { await cleanup(); }
    },
    async suspend() {
      if (ended) throw new Error(`${label} 引擎已经结束，无法挂起 (thread ${ctx.thread.id})`);
      ended = true;
      try {
        // The one thing this server starts that may outlive it. The name ties the
        // processes it leaves running to the state that says why: once that
        // state is gone or names another turn, they are a leftover like any other.
        const keptRuntime = randomUUID();
        const continueFrom = await engine.suspend(keptRuntime);
        return {
          version: 1,
          sessionId: ctx.thread.id,
          ...(ctx.harnessState?.resumeFrom != null ? { resumeFrom: ctx.harnessState.resumeFrom } : {}),
          continueFrom,
          keptRuntime,
          updatedAt: new Date().toISOString(),
        };
      } catch (error) {
        await dispose();
        throw error;
      } finally {
        await cleanup();
      }
    },
    async finish() {
      if (ended) return;
      ended = true;
      try {
        const resumeFrom = await engine.stop();
        await ctx.saveHarnessState({ version: 1, sessionId: ctx.thread.id, resumeFrom, updatedAt: new Date().toISOString() });
      } catch (error) {
        ctx.log.warn(`保存 ${label} resume 状态失败 (thread ${ctx.thread.id})`, error);
        await dispose();
      } finally {
        await cleanup();
      }
    },
  };
}
