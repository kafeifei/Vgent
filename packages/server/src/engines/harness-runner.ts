import {
  collectHarnessAgentToolApprovalContinuations,
  collectHarnessAgentToolResultContinuations,
  type HarnessAgent,
  type HarnessAgentSession,
} from "@ai-sdk/harness/agent";
import type { HarnessAgentContinueTurnState, HarnessAgentResumeSessionState } from "@vgent/engines";
import type { TextStreamPart, ToolSet } from "ai";
import { stripDeniedApprovalResults } from "./harness-messages.js";
import type { EngineContext, EngineRunner } from "./registry.js";

/** The shared session surface of the Claude Code and OpenCode adapters. */
export interface HarnessSessionRuntime {
  harnessAgent: Pick<HarnessAgent<any, any, any, any, any>, "stream" | "continueStream" | "experimental_steer">;
  session: HarnessAgentSession;
  stop(): Promise<HarnessAgentResumeSessionState>;
  suspend(): Promise<HarnessAgentContinueTurnState>;
  dispose(): Promise<void>;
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
      const stream = result.stream as ReadableStream<TextStreamPart<ToolSet>>;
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
        const continueFrom = await engine.suspend();
        return {
          version: 1,
          sessionId: ctx.thread.id,
          ...(ctx.harnessState?.resumeFrom != null ? { resumeFrom: ctx.harnessState.resumeFrom } : {}),
          continueFrom,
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
