import { isWorktreeSetupPath } from "@vgent/engine";
import { isAllowlisted } from "@vgent/engine/allowlist";
import { realpath } from "node:fs/promises";
import { isInsideGitMetadata, resolveToolPath } from "@vgent/tools";
import { CHATGPT_CODEX_BASE_URL, getCodexTokenProvider } from "@vgent/providers";
import { DEFAULT_CODEX_DATA_DIR, prepareCodexHome, type CodexAuthEnvironment } from "@vgent/engines";
import type { LanguageModelUsage, ModelMessage, TextStreamPart, ToolSet } from "ai";
import { ensureNativeCodex } from "../native-codex-runtime.js";
import { CodexAppServer, type CodexNotification, type CodexRequest } from "./codex-app-server.js";
import type { EngineContext, EngineRunner } from "./registry.js";
import { prepareCodexSpeedCatalog } from "../codex-catalog.js";
import type { AccountUsage } from "../accounts/types.js";
import { parseCodexRateLimit } from "../accounts/usage.js";

type Part = TextStreamPart<ToolSet>;
type Obj = Record<string, unknown>;
const asObject = (value: unknown): Obj => value != null && typeof value === "object" ? value as Obj : {};
const asString = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;

/** Old harness sessions already contain the native Codex thread id. */
export function codexThreadIdOf(ctx: EngineContext): string | undefined {
  const saved = ctx.harnessState;
  if (saved?.codexThreadId != null) return saved.codexThreadId;
  const resume = asObject(saved?.resumeFrom);
  return asString(asObject(resume.data).threadId);
}

function lastUserText(messages: readonly ModelMessage[]): string {
  const last = [...messages].reverse().find((message) => message.role === "user");
  if (last == null) throw new Error("Codex turn has no user message");
  if (typeof last.content === "string") return last.content;
  return last.content.map((part) => "text" in part && typeof part.text === "string" ? part.text : "").join("\n");
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Codex's `TokenUsageBreakdown` → v7 usage. OpenAI counts a cache hit inside
 * the input and the reasoning inside the output, which is v7's reading too, so
 * the numbers carry over as they are.
 */
function toUsage(raw: unknown): LanguageModelUsage {
  const breakdown = asObject(raw);
  const input = count(breakdown.inputTokens);
  const cacheRead = count(breakdown.cachedInputTokens);
  const output = count(breakdown.outputTokens);
  const reasoning = count(breakdown.reasoningOutputTokens);
  return {
    inputTokens: input,
    inputTokenDetails: { noCacheTokens: Math.max(0, input - cacheRead), cacheReadTokens: cacheRead, cacheWriteTokens: count(breakdown.cacheWriteInputTokens) },
    outputTokens: output,
    outputTokenDetails: { textTokens: Math.max(0, output - reasoning), reasoningTokens: reasoning },
    totalTokens: count(breakdown.totalTokens) || input + output,
  };
}

export function addUsage(a: LanguageModelUsage, b: LanguageModelUsage): LanguageModelUsage {
  const sum = (x: number | undefined, y: number | undefined) => (x ?? 0) + (y ?? 0);
  return {
    inputTokens: sum(a.inputTokens, b.inputTokens),
    inputTokenDetails: {
      noCacheTokens: sum(a.inputTokenDetails.noCacheTokens, b.inputTokenDetails.noCacheTokens),
      cacheReadTokens: sum(a.inputTokenDetails.cacheReadTokens, b.inputTokenDetails.cacheReadTokens),
      cacheWriteTokens: sum(a.inputTokenDetails.cacheWriteTokens, b.inputTokenDetails.cacheWriteTokens),
    },
    outputTokens: sum(a.outputTokens, b.outputTokens),
    outputTokenDetails: {
      textTokens: sum(a.outputTokenDetails.textTokens, b.outputTokenDetails.textTokens),
      reasoningTokens: sum(a.outputTokenDetails.reasoningTokens, b.outputTokenDetails.reasoningTokens),
    },
    totalTokens: sum(a.totalTokens, b.totalTokens),
  };
}

/**
 * One model call of the turn, as the step the rest of the server counts and
 * takes usage from. Codex reports the call's tokens and nothing about its
 * timing, so the performance figures are zeros rather than guesses.
 */
export function finishStep(usage: LanguageModelUsage, modelId: string): Extract<Part, { type: "finish-step" }> {
  return {
    type: "finish-step",
    response: { id: "", timestamp: new Date(), modelId },
    usage,
    performance: {
      effectiveOutputTokensPerSecond: 0,
      outputTokensPerSecond: undefined,
      inputTokensPerSecond: undefined,
      effectiveTotalTokensPerSecond: 0,
      stepTimeMs: 0,
      responseTimeMs: 0,
      timeToFirstOutputMs: undefined,
      toolExecutionMs: {},
    },
    finishReason: "stop",
    rawFinishReason: undefined,
    providerMetadata: undefined,
  };
}

function toolName(type: string): string {
  if (type === "commandExecution") return "bash";
  if (type === "fileChange") return "edit";
  if (type === "webSearch") return "Search";
  return type;
}

/** `untrusted` asks for every patch, even in workspace-write mode. Only
 * automatically approve a complete patch whose source and move targets stay
 * in this workspace; unresolved paths still go to the human.
 *
 * `setup` says whether a worktree setup config may be among them. The run mode
 * does not let one through — its commands run unattended when the next
 * worktree is made, which is the in-house `edit`'s rule too — while an `edit`
 * the user put on the 「一直允许」 list does, as it does there. Nothing lets a
 * patch into `.git` or out of the workspace through by itself. */
async function isWorkspaceEdit(root: string, input: unknown, setup: "allowed" | "asks"): Promise<boolean> {
  const changes = asObject(input).changes;
  if (!Array.isArray(changes) || changes.length === 0) return false;
  try {
    const canonicalRoot = await realpath(root);
    for (const raw of changes) {
      const change = asObject(raw);
      const path = asString(change.path);
      if (path == null) return false;
      const moved = asString(asObject(change.kind).move_path);
      for (const target of moved == null ? [path] : [path, moved]) {
        const resolved = await resolveToolPath(root, target);
        if (isInsideGitMetadata(canonicalRoot, resolved)) return false;
        if (setup === "asks" && (isWorktreeSetupPath(target) || isWorktreeSetupPath(resolved))) return false;
      }
    }
    return true;
  } catch { return false; }
}

/** Native Codex app-server runner. Unlike `codex exec`, it owns `turn/steer`. */
export async function createNativeCodexRunner(
  ctx: EngineContext,
  options: { model?: string; effort?: string; serviceTier?: string; codexConfig?: Obj; auth?: CodexAuthEnvironment; codexHome?: string; reportUsage?: (usage: AccountUsage) => Promise<void> },
): Promise<EngineRunner> {
  const home = await prepareCodexHome(DEFAULT_CODEX_DATA_DIR);
  // The login the turn runs on: the account's home when it names one, else the machine's.
  const credential = options.auth == null
    ? await getCodexTokenProvider(options.codexHome != null ? { env: { ...process.env, CODEX_HOME: options.codexHome } } : {}).getAccessToken()
    : undefined;
  const baseUrl = options.auth?.OPENAI_BASE_URL ?? CHATGPT_CODEX_BASE_URL;
  const key = options.auth?.OPENAI_API_KEY ?? credential?.accessToken;
  if (key == null) throw new Error("Codex credential is unavailable");
  const catalog = options.auth == null && options.serviceTier != null && options.model != null
    ? await prepareCodexSpeedCatalog(home, options.model, options.serviceTier)
    : undefined;
  const provider = {
    name: "Vgent Codex",
    base_url: baseUrl,
    env_key: "CODEX_API_KEY",
    wire_api: "responses",
    supports_websockets: false,
    ...(credential?.accountId != null ? { http_headers: { "ChatGPT-Account-ID": credential.accountId } } : {}),
  };
  const config: Obj = {
    model_provider: "agent_bridge_openai",
    model_providers: { agent_bridge_openai: provider },
    ...options.codexConfig,
  };
  const nativeCommand = await ensureNativeCodex(ctx.dataDir, message => ctx.log.info(message));
  const server = new CodexAppServer({
    ...(nativeCommand != null ? { nativeCommand } : {}),
    cwd: ctx.project.repoPath,
    env: { ...process.env, CODEX_HOME: home, CODEX_API_KEY: key },
    owner: ctx.thread.id,
    ...(catalog != null ? { modelCatalogPath: catalog.path } : {}),
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= server.close().finally(() => catalog?.dispose());
  let threadId: string;
  try {
    await server.initialize();
    const prior = codexThreadIdOf(ctx);
    const params: Obj = {
      cwd: ctx.project.repoPath,
      model: options.model ?? null,
      config,
      sandbox: ctx.permissionMode === "allow-all" ? "danger-full-access" : ctx.permissionMode === "allow-edits" ? "workspace-write" : "read-only",
      approvalPolicy: ctx.permissionMode === "allow-all" ? "never" : "untrusted",
      approvalsReviewer: "user",
    };
    const result = prior == null
      ? await server.request("thread/start", params)
      : await server.request("thread/resume", { ...params, threadId: prior });
    threadId = asString(asObject(result.thread).id) ?? "";
    if (threadId === "") throw new Error("Codex app-server did not return a thread id");
    await ctx.saveHarnessState({ version: 1, sessionId: ctx.thread.id, codexThreadId: threadId, updatedAt: new Date().toISOString() });
  } catch (error) {
    await close();
    throw error;
  }

  let turnId: string | undefined;
  // 「一直允许」 as of the last time this runner was handed the turn. Read
  // between requests, never inside one: two callbacks for one command must not
  // interleave before each has claimed its card.
  let allowlist: readonly string[] = ctx.alwaysAllow;
  let ended = false;
  let sink: ((part: Part) => void) | undefined;
  const buffered: Part[] = [];
  const emit = (part: Part) => { if (sink != null) sink(part); else buffered.push(part); };
  let streamError: Error | undefined;
  let completed = false;
  let removeAbort: (() => void) | undefined;
  const approvals = new Map<string, { request: CodexRequest; toolCall: Extract<Part, { type: "tool-call" }> }>();
  let closeStream: (() => void) | undefined;
  let failStream: ((error: Error) => void) | undefined;
  const textOpen = new Set<string>();
  const reasoningOpen = new Set<string>();
  const toolOpen = new Map<string, { name: string; input: unknown }>();
  const textSeen = new Set<string>();
  let lastError: string | undefined;
  /** The turn's calls added up, for its `finish`. */
  let turnUsage: LanguageModelUsage | undefined;

  const handle = (event: CodexNotification): void => {
    const params = event.params;
    // This is account-scoped and has no threadId. Handle it before the thread filter.
    if (event.method === "account/rateLimits/updated") {
      const usage = parseCodexRateLimit(params.rateLimits);
      if (options.auth == null && usage) void options.reportUsage?.(usage).catch(() => {});
      return;
    }
    if (event.method === "process/exited") {
      streamError = new Error(asString(params.message) ?? "Codex app-server exited");
      failStream?.(streamError);
      return;
    }
    const item = asObject(params.item);
    const id = asString(item.id) ?? asString(params.itemId);
    const type = asString(item.type);
    if (ended) return;
    // This process belongs to one task, including its native child threads.
    // Keep their approvable operations, while text/usage still belongs to the
    // parent transcript. File approval requests alone do not carry the patch.
    if (asString(params.threadId) !== threadId && !(
      (event.method === "item/started" || event.method === "item/completed")
      && (type === "commandExecution" || type === "fileChange")
    )) return;
    if (event.method === "turn/started" && turnId == null) {
      turnId = asString(asObject(params.turn).id);
      return;
    }
    // Sent after every model call: `last` is that call — its input is how full
    // the context is now — while `total` runs over the whole Codex thread, so
    // the turn's own sum is kept here from the `last`s.
    if (event.method === "thread/tokenUsage/updated") {
      if (turnId == null || asString(params.turnId) !== turnId) return;
      const usage = toUsage(asObject(params.tokenUsage).last);
      turnUsage = turnUsage == null ? usage : addUsage(turnUsage, usage);
      emit(finishStep(usage, options.model ?? ""));
      return;
    }
    if (event.method === "error") {
      lastError = asString(asObject(params.error).message) ?? asString(params.message) ?? "Codex 执行失败";
      return;
    }
    if (event.method === "item/started" && id != null && type != null) {
      if (type === "userMessage") {
        const clientId = asString(item.clientId);
        if (clientId != null) void ctx.steerApplied(clientId)
          .catch(error => ctx.log.warn(`保存 Codex 引导回执失败 (${clientId})`, error));
      } else if (type === "agentMessage") {
        textOpen.add(id);
        emit({ type: "text-start", id });
      } else if (type === "reasoning") {
        reasoningOpen.add(id);
        emit({ type: "reasoning-start", id });
      } else if (type === "commandExecution" || type === "fileChange" || type === "webSearch") {
        const name = toolName(type);
        const input = type === "commandExecution"
          ? { command: item.command, cwd: item.cwd, ...(Array.isArray(item.commandActions) ? { commandActions: item.commandActions } : {}) }
          : type === "fileChange" ? { changes: item.changes } : { query: item.query };
        if (toolOpen.has(id)) return;
        toolOpen.set(id, { name, input });
        emit({ type: "tool-input-start", id, toolName: name, dynamic: true });
        emit({ type: "tool-input-delta", id, delta: JSON.stringify(input) });
        emit({ type: "tool-input-end", id });
        emit({ type: "tool-call", toolCallId: id, toolName: name, input, dynamic: true, providerExecuted: true });
      }
      return;
    }
    if (event.method === "item/agentMessage/delta" && id != null) {
      if (!textOpen.has(id)) { textOpen.add(id); emit({ type: "text-start", id }); }
      const delta = asString(params.delta);
      if (delta != null) { textSeen.add(id); emit({ type: "text-delta", id, text: delta }); }
      return;
    }
    if (event.method === "item/reasoning/summaryTextDelta" && id != null) {
      if (!reasoningOpen.has(id)) { reasoningOpen.add(id); emit({ type: "reasoning-start", id }); }
      const delta = asString(params.delta);
      if (delta != null) emit({ type: "reasoning-delta", id, text: delta });
      return;
    }
    if (event.method === "item/completed" && id != null) {
      if (textOpen.delete(id)) {
        if (!textSeen.has(id) && asString(item.text)) emit({ type: "text-delta", id, text: String(item.text) });
        emit({ type: "text-end", id });
      }
      if (reasoningOpen.delete(id)) emit({ type: "reasoning-end", id });
      const tool = toolOpen.get(id);
      if (tool != null) {
        toolOpen.delete(id);
        if (item.status === "declined") {
          emit({ type: "tool-output-denied", toolCallId: id, toolName: tool.name, providerExecuted: true });
          return;
        }
        const output = type === "commandExecution"
          ? { output: item.aggregatedOutput ?? "", exitCode: item.exitCode, durationMs: item.durationMs }
          : type === "fileChange" ? { changes: item.changes, status: item.status } : item;
        emit({ type: "tool-result", toolCallId: id, toolName: tool.name, input: tool.input, output, dynamic: true, providerExecuted: true });
      }
      return;
    }
    if (event.method === "turn/completed" && asString(asObject(params.turn).id) === turnId) {
      const status = asString(asObject(params.turn).status);
      for (const id of textOpen) emit({ type: "text-end", id });
      for (const id of reasoningOpen) emit({ type: "reasoning-end", id });
      textOpen.clear(); reasoningOpen.clear();
      completed = true;
      if (status === "failed") {
        streamError = new Error(lastError ?? "Codex 回合失败");
        failStream?.(streamError);
      }
      else {
        if (status === "completed" && turnUsage != null) emit({ type: "finish", finishReason: "stop", rawFinishReason: undefined, totalUsage: turnUsage });
        closeStream?.();
      }
    }
  };
  const unsubscribe = server.onNotification(handle);
  const pause = () => {
    // Close text fragments at the stream boundary; native deltas can reopen them.
    for (const id of textOpen) emit({ type: "text-end", id });
    for (const id of reasoningOpen) emit({ type: "reasoning-end", id });
    textOpen.clear(); reasoningOpen.clear();
    closeStream?.();
  };
  const respond = (request: CodexRequest, approved: boolean) => {
    if (request.method === "item/permissions/requestApproval") {
      const permissions = approved ? Object.fromEntries(Object.entries(asObject(request.params.permissions)).filter(([, value]) => value != null)) : {};
      server.respond(request.id, { permissions, scope: "turn" });
    } else server.respond(request.id, { decision: approved ? "accept" : "decline" });
  };
  const handleRequest = async (request: CodexRequest) => {
    const { method, params } = request;
    const type = method === "item/commandExecution/requestApproval" ? "commandExecution"
      : method === "item/fileChange/requestApproval" ? "fileChange"
      : method === "item/permissions/requestApproval" ? "permissions" : undefined;
    if (type == null || typeof params.threadId !== "string" || ended) {
      server.rejectRequest(request.id, `Unsupported Codex request: ${method}`);
      return;
    }
    const itemId = asString(params.itemId);
    if (itemId == null) { server.rejectRequest(request.id, "Missing approval item ID"); return; }
    const approvalId = `codex:${typeof request.id}:${request.id}`;
    // One parent command may have concurrent subcommand/stdin callbacks.
    // Give those cards distinct call IDs so one cannot overwrite another.
    const id = params.approvalId != null || [...approvals.values()].some(pending => pending.toolCall.toolCallId === itemId)
      ? `${itemId}:${approvalId}` : itemId;
    // Requests can precede item/started; subcommand requests may also carry a
    // more specific command than the parent item. Display the actual request.
    const prior = toolOpen.get(itemId);
    const input = type === "commandExecution"
      ? { ...asObject(prior?.input), ...(params.command != null ? { command: params.command } : {}), ...(params.cwd != null ? { cwd: params.cwd } : {}) }
      : type === "permissions" ? { permissions: params.permissions, cwd: params.cwd } : prior?.input ?? { grantRoot: params.grantRoot };
    const name = type === "permissions" ? "request_permissions" : toolName(type);
    const toolCall: Extract<Part, { type: "tool-call" }> = { type: "tool-call", toolCallId: id, toolName: name, input, dynamic: true, providerExecuted: true };
    if (id !== itemId || prior == null || JSON.stringify(prior.input) !== JSON.stringify(input)) {
      toolOpen.set(id, { name, input });
      emit(toolCall);
    }
    const listed = isAllowlisted({ toolName: name, input, allowlist });
    const automatic = ctx.permissionMode === "allow-all"
      || (type === "fileChange"
        ? (listed && await isWorkspaceEdit(ctx.project.repoPath, input, "allowed"))
          || (ctx.permissionMode === "allow-edits" && await isWorkspaceEdit(ctx.project.repoPath, input, "asks"))
        : listed);
    if (ended) return;
    if (automatic) {
      respond(request, true);
      if (id !== itemId) {
        toolOpen.delete(id);
        emit({ type: "tool-result", toolCallId: id, toolName: name, input, output: { approved: true }, dynamic: true, providerExecuted: true });
      }
      return;
    }
    approvals.set(approvalId, { request, toolCall });
    emit({ type: "tool-approval-request", approvalId, toolCall, ...(asString(params.reason) != null ? { reason: String(params.reason) } : {}) });
    pause();
  };
  const unsubscribeRequests = server.onRequest(request => {
    void handleRequest(request).catch(error => {
      streamError = error instanceof Error ? error : new Error(String(error));
      failStream?.(streamError);
    });
  });

  return {
    hasUnfinishedTurn: () => !completed && turnId != null,
    async stream({ messages, abortSignal }) {
      const stream = new ReadableStream<Part>({
        start(controller) {
          sink = (part) => controller.enqueue(part);
          closeStream = () => { if (sink != null) { sink = undefined; removeAbort?.(); controller.close(); } };
          failStream = (error) => { if (sink != null) { sink = undefined; removeAbort?.(); controller.error(error); } };
          controller.enqueue({ type: "start" });
          for (const part of buffered.splice(0)) controller.enqueue(part);
        },
        cancel() { void close(); },
      });
      const onAbort = () => {
        if (turnId != null) void server.request("turn/interrupt", { threadId, turnId }, 10_000).catch(() => {});
        void close();
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => abortSignal.removeEventListener("abort", onAbort);
      try {
        if (streamError != null) throw streamError;
        // An entry added from the card just answered applies to the rest of this turn.
        allowlist = (await ctx.currentAllowlist?.()) ?? allowlist;
        if (abortSignal.aborted) { onAbort(); throw new Error("Codex turn aborted"); }
        if (turnId != null) {
          const last = messages.at(-1);
          if (last?.role !== "tool") throw new Error("Codex approval continuation has no tool response");
          for (const part of last.content) {
            if (part.type !== "tool-approval-response") continue;
            const pending = approvals.get(part.approvalId);
            if (pending == null) continue;
            approvals.delete(part.approvalId);
            emit({ type: "tool-approval-response", approvalId: part.approvalId, toolCall: pending.toolCall, approved: part.approved, ...(part.reason != null ? { reason: part.reason } : {}) });
            respond(pending.request, part.approved);
            if (pending.toolCall.toolCallId !== pending.request.params.itemId) {
              const call = pending.toolCall;
              toolOpen.delete(call.toolCallId);
              emit(part.approved
                ? { ...call, type: "tool-result", output: { approved: true } }
                : { type: "tool-output-denied", toolCallId: call.toolCallId, toolName: call.toolName, providerExecuted: true });
            }
          }
          if (approvals.size > 0) pause();
          else if (completed) closeStream?.();
          return { stream };
        }
        const result = await server.request("turn/start", {
          threadId,
          input: [{ type: "text", text: lastUserText(messages) }],
          ...(options.model != null ? { model: options.model } : {}),
          ...(options.effort != null ? { effort: options.effort } : {}),
          // Null clears the previous turn's tier; omission would inherit it.
          serviceTier: options.serviceTier ?? null,
        });
        turnId = asString(asObject(result.turn).id);
        if (turnId == null) throw new Error("Codex app-server did not return a turn id");
        if (abortSignal.aborted) onAbort();
        return { stream };
      } catch (error) {
        abortSignal.removeEventListener("abort", onAbort);
        unsubscribe();
        unsubscribeRequests();
        await close();
        throw error;
      }
    },
    async steer(text, messageId) {
      if (turnId == null || sink == null) throw new Error("Codex turn is no longer accepting guidance");
      await server.request("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: [{ type: "text", text }],
        clientUserMessageId: messageId,
      }, 15_000);
    },
    async finish() {
      if (ended) return;
      ended = true;
      removeAbort?.();
      unsubscribe();
      unsubscribeRequests();
      await close();
    },
    async destroy() {
      if (ended) return;
      ended = true;
      removeAbort?.();
      unsubscribe();
      unsubscribeRequests();
      await close();
    },
  };
}
