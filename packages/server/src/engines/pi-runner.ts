import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Models, ModelThinkingLevel, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  AssistantEntry,
  createRegistry,
  DEFAULT_COMPACTION_POLICY,
  defineExtension,
  defineTool,
  Harness,
  hook,
  LiveDoc,
  section,
  ToolResultEntry,
  ToolTask,
  type AgentChange,
  type CompactionSettings,
  type ConversationStreamOptions,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type Extension,
  type JsonObject,
  type LiveState,
  type ModelRef,
  type RunFailure,
  type SettledSubmissionRecord,
  type Submission,
  type SubmissionDraft,
  type ToolDiagnostic,
  type ToolHookCall,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createBashTool, createCodingTools, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { askUserQuestionsInputSchema, askUserQuestionsTool, decideApproval, type McpServerConfig } from "@vgent/engine";
import { isAllowlisted } from "@vgent/engine/allowlist";
import { commandBaseEnv, createCodingTools as createInHouseTools, isInsideGitMetadata, resolveToolPath, type GrepMatch } from "@vgent/tools";
import { asSchema, type LanguageModelUsage, type ModelMessage, type TextStreamPart, type ToolSet } from "ai";
import type { CompactionStreamPart } from "../compaction.js";
import { TurnResumeFailedError } from "../errors.js";
import { RESTART_RESUME_TEXT } from "../restart.js";
import type { ThreadMessageMetadata } from "../types.js";
import { addUsage, finishStep } from "./codex-native.js";
import { createTiedPiEnv } from "./pi-env.js";
import { connectPiMcpServers, type PiMcpConnection } from "./pi-mcp.js";
import type { EngineContext, EngineRunner } from "./registry.js";

type Part = TextStreamPart<ToolSet>;
type ToolCallPart = Extract<Part, { type: "tool-call" }>;
type Obj = Record<string, unknown>;

/** One section of the system prompt. Pi stores each by key and resends only the ones whose text changed. */
export interface PiPromptSection {
  key: string;
  text: string;
  /** Wrap the text as `<key>…</key>`; off for text that carries its own heading. */
  tag?: boolean;
}

export interface PiRunnerOptions {
  models: Models;
  model: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  stream?: ConversationStreamOptions;
  sections: readonly PiPromptSection[];
  /** What a 计划 turn is told on top of `sections`; it is in the prompt for exactly as long as the task is in that mode. */
  planSection: PiPromptSection;
  /** 设置页的 MCP 服务: connected for the runner's life, their tools offered beside Pi's own. */
  mcpServers?: readonly McpServerConfig[];
  /** Test seam: how long a server gets to connect, instead of 30 s. */
  mcpTimeoutMs?: number;
  /** Test seam: when Pi compacts and how much it keeps word for word, instead of the package's defaults. */
  compaction?: CompactionSettings;
  /**
   * Test seam: the open Harness, so a suite can close it under a running turn
   * the way a dying process leaves it.
   */
  onHarness?: (harness: Harness) => void;
}

/** Where a task's Pi session lives: under the task's outputs, so it goes when the task does. */
export const piSessionDir = (dataDir: string, threadId: string): string => join(dataDir, "outputs", threadId, "pi-durable");

/** A call's approval card, named after the call so the two can be told to belong together. */
const approvalIdOf = (callId: string): string => `pi-approval:${callId}`;

/** How long an approval lets results that are about to land through before the stream is handed back to the human. */
const PAUSE_DELAY_MS = 20;
/** The longest that hand-back waits for a sibling call of the round to reach its own approval. */
const PAUSE_MAX_WAIT_MS = 1_000;
/** How long an approval waits for the watch to show the answer that made the call, before announcing the call itself. */
const ANNOUNCE_WAIT_MS = 2_000;
/** A running command's output is shown at most this often. */
const PRELIMINARY_INTERVAL_MS = 400;

const DENIED_TEXT = "The user denied this tool call. Respect that: do not retry it and do not route the same operation through another tool.";

/** Why a run ended without an answer, in the user's words. */
const FAILURE_TEXT: Record<string, string> = {
  model_error: "模型请求失败",
  no_model: "找不到这个模型",
  aborted: "这一轮被中止了",
  reset: "对话被重置了",
  faulted: "运行任务出错",
  orphaned: "运行任务无法继续",
  interrupted: "模型回答时进程反复中断",
  restart_limit: "任务连续中断的次数太多",
  nothing_to_answer: "没有等待回答的内容",
  turn_limit: "工具轮数到了上限",
  run_failed: "排在它前面的那一轮失败了",
};

/**
 * 手动压缩 reaches an engine that keeps its own transcript as a turn: the user message `/compact`, marked as the
 * client's request rather than something the user wrote (`POST /threads/:id/compact`).
 */
const isCompactRequest = (message: EngineContext["thread"]["messages"][number] | undefined): boolean =>
  message?.role === "user" && (message.metadata as ThreadMessageMetadata | undefined)?.compactRequested != null;

/** How large a context is, by estimate alone: after a compaction no answer has measured it yet. */
const estimatedTokens = (messages: readonly Message[]): number => messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

function lastUserText(messages: readonly ModelMessage[]): string {
  const last = messages.findLast((message) => message.role === "user");
  if (last == null) throw new Error("Pi turn has no user message");
  if (typeof last.content === "string") return last.content;
  return last.content.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("\n");
}

/**
 * pi-ai's usage → v7 usage. pi-ai keeps the cached part of the prompt out of
 * `input` (and counts thinking inside `output`), while v7's `inputTokens` is
 * the whole prompt, so the three are added back together.
 */
function toUsage(usage: Usage): LanguageModelUsage {
  const input = usage.input + usage.cacheRead + usage.cacheWrite;
  const reasoning = usage.reasoning ?? 0;
  return {
    inputTokens: input,
    inputTokenDetails: { noCacheTokens: usage.input, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite },
    outputTokens: usage.output,
    outputTokenDetails: { textTokens: Math.max(0, usage.output - reasoning), reasoningTokens: reasoning },
    totalTokens: usage.totalTokens || input + usage.output,
  };
}

const NO_USAGE: LanguageModelUsage = toUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

/**
 * A Pi tool call's arguments as the in-house tools spell them, which is what
 * the tool cards, the diff preview and the approval policy read: `file_path`
 * for Pi's `path`, `old_string` / `new_string` for an edit's `oldText` /
 * `newText`, a timeout in milliseconds.
 */
export function piToolInput(name: string, args: Obj): Obj {
  const { path, ...rest } = args;
  const file = typeof path === "string" ? { file_path: path } : {};
  if (name === "read" || name === "write") return { ...file, ...rest };
  if (name === "edit") {
    const { edits, oldText, newText, ...others } = rest;
    const list = (Array.isArray(edits) ? edits : oldText != null || newText != null ? [{ oldText, newText }] : []).map((edit) => {
      const { oldText: from, newText: to } = (edit ?? {}) as Obj;
      return { old_string: from, new_string: to };
    });
    return { ...file, ...others, ...(list.length === 1 ? list[0] : { edits: list }) };
  }
  if (name === "bash") {
    const { timeout, ...others } = args;
    return { ...others, ...(typeof timeout === "number" ? { timeout_ms: timeout * 1000 } : {}) };
  }
  return args;
}

/** A result's text as the tool wrote it: without Pi's own remarks about the call, which it appends as a last block. */
function resultText(message: ToolResultMessage, diagnostics: readonly ToolDiagnostic[]): string {
  const content = diagnostics.length > 0 ? message.content.slice(0, -1) : message.content;
  return content.map((part) => (part.type === "text" ? part.text : `[图片 ${part.mimeType}]`)).join("\n");
}

/** A finished call's output in the shape the in-house tool of that name returns, so the same card draws it. */
function piToolOutput(name: string, input: Obj, message: ToolResultMessage, diagnostics: readonly ToolDiagnostic[]): Obj {
  const text = resultText(message, diagnostics);
  const notes = diagnostics.filter((entry) => entry.code !== "exit_code").map((entry) => entry.message);
  const noted = notes.length > 0 ? { notes } : {};
  if (name === "bash") {
    const exit = diagnostics.find((entry) => entry.code === "exit_code");
    const code = Number(/(-?\d+)\s*$/.exec(exit?.message ?? "")?.[1] ?? (message.isError ? 1 : 0));
    return {
      exitCode: code,
      stdout: text,
      stderr: "",
      truncated: diagnostics.some((entry) => entry.code === "truncated" || entry.code === "full_output"),
      ...(message.durationMs != null ? { durationMs: message.durationMs } : {}),
      ...noted,
    };
  }
  if (name === "read") return { content: text, ...noted };
  if (name === "edit") {
    // Pi reports the change twice; the unified patch is the form the in-house `edit` returns and the cards count.
    const details = message.details as { diff?: unknown; patch?: unknown } | undefined;
    const diff = typeof details?.patch === "string" ? details.patch : details?.diff;
    return { path: input.file_path, ...(typeof diff === "string" ? { diff } : { output: text }), ...noted };
  }
  if (name === "write") {
    return { path: input.file_path, ...(typeof input.content === "string" ? { bytes: Buffer.byteLength(input.content, "utf8") } : {}), ...noted };
  }
  // The in-house tools themselves ran these, and an MCP tool's details are the server's own content blocks
  // (`pi-mcp.ts`): either way the shape the tool's card reads.
  if ((name === "grep" || name === "glob" || name.startsWith("mcp__")) && typeof message.details === "object" && message.details != null) return { ...(message.details as Obj), ...noted };
  return { output: text, ...(message.details != null ? { details: message.details } : {}), ...noted };
}

/**
 * What prepares an image `read` hands the model: turned upright, scaled into the model's limits, and converted when
 * its format is not one providers take inline (BMP). One for the process — Photon's WebAssembly loads in a worker
 * thread on the first image and the worker leaves again when idle, so a server that reads no image loads nothing.
 */
let images: Promise<ImageProcessor> | undefined;
const imageProcessor = (): Promise<ImageProcessor> => (images ??= createNodePhotonImages());

/** The question tool, under the name the workbench draws its card for. */
const ASK_TOOL_NAME = "askUserQuestions";

/** What came back for a question: the human's answer, or why the workbench could not get one. */
type QuestionAnswer = { output: unknown } | { error: string };

/**
 * What a 计划 turn may call, as the in-house engine's plan turn has it: tools that look, no shell and nothing that
 * writes. Everything else is taken out of the conversation's tools for as long as the task is in the mode. Pi
 * resolves a call against those when it is about to run, so a call to anything else — one the model makes anyway, or
 * one an Agent turn made and a restart left waiting — ends as `tool_unavailable` without running.
 */
const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "grep", "glob", ASK_TOOL_NAME]);

/** What the in-house `grep` and `glob` found, as lines the model reads; the cards get the tools' own output. */
function searchText(name: "grep" | "glob", output: Obj): string {
  const lines =
    name === "grep"
      ? ((output.matches ?? []) as GrepMatch[]).map((match) => `${match.file}:${match.line}: ${match.text}`)
      : ((output.paths ?? []) as string[]);
  if (lines.length === 0) return "No matches.";
  return output.truncated === true ? `${lines.join("\n")}\n[More matches than listed; narrow the search to see the rest.]` : lines.join("\n");
}

/**
 * The in-house `grep` and `glob` as Pi tools, for a 计划 turn. Pi searches through `bash`, which that turn does not
 * have; without these it could open only files it already knew the path of. They stay inside the working directory.
 */
async function createSearchTools(cwd: string): Promise<ToolRegistration[]> {
  const source = createInHouseTools({ workDir: cwd });
  return Promise.all(
    (["grep", "glob"] as const).map(async (name) => {
      const tool = source[name]!;
      return defineTool({
        name,
        description: typeof tool.description === "string" ? tool.description : name,
        parameters: (await asSchema(tool.inputSchema).jsonSchema) as object,
        // Reading only: a call cut off by a restart may simply run again.
        replay: "safe",
        async execute(args, api, callContext) {
          const signal = callContext.abortSignal ?? new AbortController().signal;
          const output = (await tool.execute!(args as never, { toolCallId: api.callId, messages: [], abortSignal: signal, context: undefined })) as Obj;
          return { output: [{ type: "text", text: searchText(name, output) }], details: output as JsonObject };
        },
      }) as ToolRegistration;
    }),
  );
}

/** `allow-edits` lets an edit through by itself only when it lands inside the working directory, outside `.git`. */
async function isWorkspaceEdit(root: string, input: Obj): Promise<boolean> {
  if (typeof input.file_path !== "string") return false;
  try {
    return !isInsideGitMetadata(await realpath(root), await resolveToolPath(root, input.file_path));
  } catch {
    return false;
  }
}

/**
 * One task's Pi Durable session behind `EngineRunner`.
 *
 * Pi commits everything it does — the user's input, each model response, each
 * tool result, the partial answer being generated — to the session's storage,
 * and nothing is shown before its commit. So the turn is not driven from here:
 * the input is submitted, and the stream is whatever the watch on the
 * conversation shows from then on, translated commit by commit.
 *
 * Approvals are a `beforeTool` hook that holds the call until the human
 * answers. Version 1.5.2 has no durable gate (a call parked on a signal came
 * later), so the wait lives in this process: one that dies while waiting
 * reruns the hook when the session is reopened, and the question is asked again.
 */
export async function createPiRunner(ctx: EngineContext, options: PiRunnerOptions): Promise<EngineRunner> {
  const context = BACKGROUND_CONTEXT;
  const cwd = ctx.project.repoPath;
  const modelId = options.model.modelId;

  // --- the stream handed to the run manager ---------------------------------
  let sink: ((part: Part) => void) | undefined;
  let closeStream: (() => void) | undefined;
  let failStream: ((error: Error) => void) | undefined;
  let removeAbort: (() => void) | undefined;
  const buffered: Part[] = [];
  const emit = (part: Part) => {
    if (sink != null) sink(part);
    else buffered.push(part);
  };

  // --- the turn ----------------------------------------------------------------
  /** A turn was handed to this runner. */
  let started = false;
  /** … and it is over: answered, failed or stopped. */
  let completed = false;
  let stopping = false;
  let ended = false;
  let streamError: Error | undefined;
  /** Submissions the turn still waits on: its input, and every steer it took. */
  let outstanding = 0;
  /** The newest entry any of them was answered by; the turn is not over before the watch has shown it. */
  let answerAt = 0;
  let failure: SettledSubmissionRecord | undefined;
  let lastFailure: RunFailure | undefined;
  let turnUsage: LanguageModelUsage | undefined;

  // --- what has been shown ------------------------------------------------------
  /** The newest transcript entry already translated. Entry ids only ever grow. */
  let lastEntry = 0;
  /** Every call the transcript has made, shown or not. */
  const knownCalls = new Map<string, { name: string; arguments: Obj }>();
  /** The calls this turn's stream has announced, with the input it showed. */
  const calls = new Map<string, { name: string; input: Obj }>();
  const callWaiters = new Map<string, () => void>();
  const denied = new Set<string>();
  const preliminary = new Map<string, { at: number; length: number }>();
  /** The answer being generated: one open text or reasoning part per content block. */
  let partial: { key: string; blocks: Map<number, { kind: "text" | "reasoning"; id: string; sent: number; ended?: true }> } | undefined;
  let blockSeq = 0;

  // --- approvals -----------------------------------------------------------------
  interface Gate {
    toolCall: ToolCallPart;
    resolve(decision: { approved: boolean; reason?: string | undefined }): void;
  }
  const gates = new Map<string, Gate>();
  /** `askUserQuestions` calls the human has not answered yet, by call id. */
  const questions = new Map<string, { resolve(answer: QuestionAnswer): void }>();
  /** … and the ones they have: the card already shows the answer, so the call's result is not shown again. */
  const answeredQuestions = new Set<string>();
  let pauseTimer: NodeJS.Timeout | undefined;
  /** Calls the human has just let through, until their result is out: a quick one finishes before the turn parks again. */
  const answering = new Set<string>();
  /** The calls of the current round whose task has started and has neither run nor been refused yet. */
  let undecided: readonly string[] = [];
  const undecidedIn = (live: LiveState): string[] => (live.tools ?? []).flatMap((slot) => (slot.status === "pending" && slot.taskId != null ? [slot.callId] : []));

  const steers = new Map<number, { messageId: string; submission: Submission; applied: boolean }>();

  const closeBlocks = () => {
    for (const block of partial?.blocks.values() ?? []) endBlock(block);
    partial = undefined;
  };
  const endBlock = (block: { kind: "text" | "reasoning"; id: string; ended?: true }) => {
    if (block.ended) return;
    block.ended = true;
    emit({ type: block.kind === "text" ? "text-end" : "reasoning-end", id: block.id });
  };

  /** Bring one content block of the answer up to `text`, opening its part on first sight. */
  const showBlock = (index: number, kind: "text" | "reasoning", text: string) => {
    if (partial == null || text === "") return;
    // A response is written block after block: once a later one has text, the ones before it are complete.
    for (const [at, earlier] of partial.blocks) if (at < index) endBlock(earlier);
    let block = partial.blocks.get(index);
    if (block == null) {
      block = { kind, id: `pi-${++blockSeq}`, sent: 0 };
      partial.blocks.set(index, block);
      emit({ type: kind === "text" ? "text-start" : "reasoning-start", id: block.id });
    }
    if (text.length <= block.sent || block.ended) return;
    emit({ type: kind === "text" ? "text-delta" : "reasoning-delta", id: block.id, text: text.slice(block.sent) });
    block.sent = text.length;
  };

  const showContent = (content: AssistantMessage["content"]) => {
    content.forEach((part, index) => {
      if (part.type === "text") showBlock(index, "text", part.text);
      else if (part.type === "thinking" && part.redacted !== true) showBlock(index, "reasoning", part.thinking);
    });
    // The same for a block followed by a tool call.
    for (const [index, block] of partial?.blocks ?? []) if (index < content.length - 1) endBlock(block);
  };

  /** Announce a call once: its input parts, then the call itself. Returns what was shown. */
  const announce = (call: { id: string; name: string; arguments: Obj }): { name: string; input: Obj } => {
    const shown = calls.get(call.id);
    if (shown != null) return shown;
    const record = { name: call.name, input: piToolInput(call.name, call.arguments) };
    calls.set(call.id, record);
    emit({ type: "tool-input-start", id: call.id, toolName: record.name, dynamic: true });
    emit({ type: "tool-input-delta", id: call.id, delta: JSON.stringify(record.input) });
    emit({ type: "tool-input-end", id: call.id });
    // A question is the human's to answer, not the engine's to run: the workbench draws its card for a call that is
    // not marked as executed here, and sends the answer back as the call's output.
    emit({ type: "tool-call", toolCallId: call.id, toolName: record.name, input: record.input, dynamic: true, ...(record.name === ASK_TOOL_NAME ? {} : { providerExecuted: true }) });
    callWaiters.get(call.id)?.();
    callWaiters.delete(call.id);
    return record;
  };

  const onAssistant = (message: AssistantMessage) => {
    // The partial on screen is this very response: a generation commits its answer before the next one starts.
    partial ??= { key: "", blocks: new Map() };
    showContent(message.content);
    closeBlocks();
    for (const part of message.content) {
      if (part.type !== "toolCall") continue;
      knownCalls.set(part.id, { name: part.name, arguments: part.arguments });
      // Only a response that stopped *for* its tools runs them; a cut-off one never does.
      if (message.stopReason === "toolUse") announce(part);
    }
    const failed = message.stopReason === "error" || message.stopReason === "aborted";
    if (failed && message.usage.totalTokens === 0) return;
    const usage = toUsage(message.usage);
    turnUsage = turnUsage == null ? usage : addUsage(turnUsage, usage);
    emit({
      ...finishStep(usage, message.responseModel ?? message.model ?? modelId),
      finishReason: message.stopReason === "toolUse" ? "tool-calls" : message.stopReason === "length" ? "length" : failed ? "error" : "stop",
    });
  };

  const onToolResult = (message: ToolResultMessage, diagnostics: readonly ToolDiagnostic[]) => {
    const id = message.toolCallId;
    answering.delete(id);
    // A run picked up after a crash delivers results of calls an earlier process announced.
    const { name, input } = announce({ id, ...(knownCalls.get(id) ?? { name: message.toolName, arguments: {} }) });
    preliminary.delete(id);
    if (name === ASK_TOOL_NAME) {
      // Answered: the card holds what the human chose. Anything else — arguments Pi refused, a wait a stop or a
      // restart cut off — closes the card with why, so it is not left asking.
      if (answeredQuestions.delete(id) && !message.isError) return;
      const error = [resultText(message, diagnostics), ...diagnostics.map((entry) => entry.message)].filter((line) => line !== "").join("\n");
      emit({ type: "tool-error", toolCallId: id, toolName: name, input, error, dynamic: true });
      return;
    }
    if (denied.delete(id)) {
      emit({ type: "tool-output-denied", toolCallId: id, toolName: name, providerExecuted: true });
      return;
    }
    // A command that exits non-zero ran and has output: a result, as the in-house `bash` reports it.
    if (message.isError && !(name === "bash" && diagnostics.some((entry) => entry.code === "exit_code"))) {
      const error = [resultText(message, diagnostics), ...diagnostics.map((entry) => entry.message)].filter((line) => line !== "").join("\n");
      emit({ type: "tool-error", toolCallId: id, toolName: name, input, error, dynamic: true, providerExecuted: true });
      return;
    }
    emit({ type: "tool-result", toolCallId: id, toolName: name, input, output: piToolOutput(name, input, message, diagnostics), dynamic: true, providerExecuted: true });
  };

  /** 引导 that left the inbox has been placed in the transcript, or withdrawn; the record says which. */
  const checkSteers = () => {
    for (const steer of steers.values()) {
      if (steer.applied) continue;
      void steer.submission.status(context).then((record) => {
        if (steer.applied || record.entry == null) return;
        steer.applied = true;
        return ctx.steerApplied(steer.messageId);
      }).catch((error) => ctx.log.warn(`保存 Pi 引导回执失败 (${steer.messageId})`, error));
    }
  };

  const onEntry = (entry: EntryRecord) => {
    if (AssistantEntry.is(entry)) {
      const message = entry.model?.[0];
      if (message?.role === "assistant") onAssistant(message);
    } else if (ToolResultEntry.is(entry)) {
      const message = entry.model?.[0];
      if (message?.role === "toolResult") onToolResult(message, entry.data.diagnostics);
    } else if (entry.model?.[0]?.role === "user") {
      checkSteers();
    }
  };

  /** The answer being generated, as far as its last progress commit. */
  const onPartial = (live: LiveState) => {
    const message = live.generation?.message;
    if (message == null || live.run == null) return;
    const key = `${live.run.taskId}:${live.generation?.attempt ?? 0}`;
    // Another attempt: whatever the last one had open stays as it was shown.
    if (partial != null && partial.key !== key) closeBlocks();
    partial ??= { key, blocks: new Map() };
    showContent(message.content as AssistantMessage["content"]);
  };

  /** A running command's output so far, as a preliminary result of its call. */
  const onSlots = (live: LiveState) => {
    for (const slot of live.tools ?? []) {
      const call = calls.get(slot.callId);
      if (call == null || call.name !== "bash" || slot.status !== "running" || slot.output == null || slot.output === "") continue;
      const last = preliminary.get(slot.callId);
      const now = Date.now();
      if (last != null && (last.length === slot.output.length || now - last.at < PRELIMINARY_INTERVAL_MS)) continue;
      preliminary.set(slot.callId, { at: now, length: slot.output.length });
      emit({
        type: "tool-result",
        toolCallId: slot.callId,
        toolName: call.name,
        input: call.input,
        output: { stdout: slot.output, stderr: "" },
        preliminary: true,
        dynamic: true,
        providerExecuted: true,
      });
    }
  };

  const failureMessage = (record: SettledSubmissionRecord): string => {
    // An input withdrawn behind a failed run says only that; the run itself says why.
    const reason = record.reason === "run_failed" && lastFailure != null ? lastFailure.reason : (record.reason ?? "unknown");
    const raw = record.reason === "run_failed" && lastFailure != null ? lastFailure.detail : record.detail;
    const detail = raw == null ? "" : typeof raw === "string" ? raw : JSON.stringify(raw);
    return `Pi Durable 这一轮没有完成：${FAILURE_TEXT[reason] ?? reason}（${reason}）${detail !== "" ? `：${detail}` : ""}`;
  };

  /** Ends the turn once nothing is waited on any more and the watch has shown how it ended. */
  const settle = () => {
    if (!started || completed || outstanding > 0) return;
    if (failure != null && !stopping && failure.reason !== "nothing_to_answer") {
      completed = true;
      closeBlocks();
      streamError = new Error(failureMessage(failure));
      failStream?.(streamError);
      return;
    }
    if (failure == null && lastEntry < answerAt) return;
    completed = true;
    closeBlocks();
    if (!stopping) emit({ type: "finish", finishReason: "stop", rawFinishReason: undefined, totalUsage: turnUsage ?? NO_USAGE });
    closeStream?.();
  };

  const fail = (error: unknown) => {
    if (completed || stopping || ended) return;
    completed = true;
    streamError = error instanceof Error ? error : new Error(String(error));
    failStream?.(streamError);
  };

  const onView = (view: ConversationView) => {
    const live = (view.docs["pi.live"] ?? {}) as LiveState;
    if (live.runFailure != null) lastFailure = live.runFailure;
    for (const entry of view.entries) {
      if (entry.id <= lastEntry) continue;
      lastEntry = entry.id;
      onEntry(entry);
    }
    onPartial(live);
    onSlots(live);
    undecided = undecidedIn(live);
    settle();
  };

  /** Hand the stream back to the human, who has an approval or a question to answer. */
  const pause = () => {
    closeBlocks();
    closeStream?.();
  };
  const schedulePause = () => {
    if (pauseTimer != null) return;
    const deadline = Date.now() + PAUSE_MAX_WAIT_MS;
    const tick = () => {
      pauseTimer = undefined;
      if (gates.size + questions.size === 0 || completed) return;
      // A sibling call still on its way to its own approval: the cards of one round reach the human together.
      // Or a call just let through that is about to report: its result belongs with the answer that released it.
      if (Date.now() < deadline && (answering.size > 0 || undecided.some((id) => !gates.has(approvalIdOf(id))))) pauseTimer = setTimeout(tick, PAUSE_DELAY_MS);
      else pause();
    };
    pauseTimer = setTimeout(tick, PAUSE_DELAY_MS);
  };

  /** Whether the human has to be asked: the in-house policy, read against the allowlist as it stands now. */
  const needsApproval = async (name: string, input: Obj): Promise<boolean> => {
    if (ctx.permissionMode === "allow-all") return false;
    const allowlist = (await ctx.currentAllowlist?.()) ?? ctx.alwaysAllow;
    if (decideApproval({ mode: ctx.permissionMode, alwaysAllow: allowlist, toolName: name, input }) === "user-approval") return true;
    // Pi's `write` and `edit` take any path. The mode approves edits to the task's files, not to the machine's.
    if (ctx.permissionMode === "allow-edits" && (name === "write" || name === "edit") && !isAllowlisted({ toolName: name, input: undefined, allowlist })) {
      return !(await isWorkspaceEdit(cwd, input));
    }
    return false;
  };

  /** The answer that made a call comes through the watch; its text and the call go out before the card. */
  const announced = async (call: { id: string; name: string; arguments: Obj }): Promise<{ name: string; input: Obj }> => {
    if (!calls.has(call.id) && !knownCalls.has(call.id)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ANNOUNCE_WAIT_MS);
        callWaiters.set(call.id, () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return announce(call);
  };

  const beforeTool = async (call: ToolHookCall, _api: unknown, hookContext: Context): Promise<{ block: string } | undefined> => {
    if (!(await needsApproval(call.name, piToolInput(call.name, call.arguments)))) return undefined;
    const shown = await announced(call);
    const approvalId = approvalIdOf(call.id);
    const toolCall: ToolCallPart = { type: "tool-call", toolCallId: call.id, toolName: shown.name, input: shown.input, dynamic: true, providerExecuted: true };
    const decision = await new Promise<{ approved: boolean; reason?: string | undefined }>((resolve, reject) => {
      // Stop, and a session being closed, end the wait; the call settles as aborted.
      const signal = hookContext.abortSignal;
      const onAbort = () => {
        gates.delete(approvalId);
        reject(new Error("Tool approval was cancelled"));
      };
      if (signal?.aborted === true) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      gates.set(approvalId, {
        toolCall,
        resolve: (answer) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(answer);
        },
      });
      emit({ type: "tool-approval-request", approvalId, toolCall });
      schedulePause();
    });
    if (decision.approved) return undefined;
    denied.add(call.id);
    return { block: decision.reason != null && decision.reason !== "" ? `${DENIED_TEXT} Their reason: ${decision.reason}` : DENIED_TEXT };
  };

  /**
   * `askUserQuestions`, with the in-house tool's name, description and schemas, so the same card asks. The in-house
   * tool has no `execute` and ends its loop; Pi's loop is not ours to end, so the call waits here until the answer
   * comes in with the next `stream()`, as an approval does — and like an approval's, the wait is this process's:
   * 1.5.2 has no durable gate. A stop ends it as aborted; a restart ends it as interrupted, and the model reads that.
   */
  const askUserQuestions = defineTool({
    name: ASK_TOOL_NAME,
    description: typeof askUserQuestionsTool.description === "string" ? askUserQuestionsTool.description : ASK_TOOL_NAME,
    parameters: (await asSchema(askUserQuestionsInputSchema).jsonSchema) as object,
    async execute(args, api, callContext) {
      await announced({ id: api.callId, name: ASK_TOOL_NAME, arguments: args as Obj });
      const answer = await new Promise<QuestionAnswer>((resolve, reject) => {
        const signal = callContext.abortSignal;
        const onAbort = () => {
          questions.delete(api.callId);
          reject(new Error("The question was cancelled before the user answered"));
        };
        if (signal?.aborted === true) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        questions.set(api.callId, {
          resolve: (value) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(value);
          },
        });
        schedulePause();
      });
      // The workbench could not put the question to the human, and said why.
      if ("error" in answer) return { output: [{ type: "text", text: answer.error }], isError: true };
      return { output: [{ type: "text", text: JSON.stringify(answer.output) }] };
    },
  });

  // --- the session ------------------------------------------------------------------
  const registry = createRegistry();
  const coding = createCodingTools({ images: await imageProcessor() });
  const host = defineExtension({
    name: "vgent",
    // Pi's `bash` hands a command the whole environment of the process it runs in — here the server's, keys and
    // all. Same tool, with what the in-house `bash` passes on: `PATH`, `HOME`, `LANG`.
    tools: [
      createBashTool({
        prepare: (execution) => {
          execution.inheritEnv = false;
          execution.env = { ...commandBaseEnv(), ...execution.env };
        },
      }),
      askUserQuestions,
    ],
    sections: options.sections.map((entry) => section(entry.key, () => entry.text, { tag: entry.tag !== false })),
    hooks: [hook(ToolTask, { beforeTool })],
  });
  // 计划模式, the way the package's own plan-mode example does it: an extension a conversation selects for as long as
  // it is in the mode, and a tool list cut down to what the mode allows. Pi tells the model about either change as a
  // change to its system prompt and tools. Here the plan is not a tool's argument: the turn's last reply is, which the
  // run manager saves as the task's 计划文档, as it does for every engine.
  const plan = defineExtension({
    name: "vgent-plan",
    tools: await createSearchTools(cwd),
    sections: [section(options.planSection.key, () => options.planSection.text, { tag: options.planSection.tag !== false })],
  });
  registry.install(coding);
  registry.install(host);
  registry.install(plan);
  /** What a conversation runs with unless it says otherwise: everything but the plan extension. */
  const selected: Extension[] = [coding, host];
  let mcp: PiMcpConnection | undefined;
  const planTools = [...coding.tools!, ...host.tools!, ...plan.tools!].filter((tool) => PLAN_TOOL_NAMES.has(tool.name));

  const dir = piSessionDir(ctx.dataDir, ctx.thread.id);
  // The session holds the whole transcript, file contents included: private, like the rest of a task's outputs.
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Loaded here rather than with the module: `node:sqlite` announces itself as experimental on stderr the moment it is
  // imported, and a server that never runs a Pi task has no reason to say so.
  const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
  const storage = await openNodeSqliteStorage(join(dir, "session.sqlite"));
  let harness: Harness;
  try {
    // 设置页的 MCP 服务, connected for this runner. A 计划 turn has none of their tools and a 压缩 turn asks the model
    // for nothing but a summary, so neither starts any of them.
    const wantsTools = !ctx.planMode && !isCompactRequest(ctx.thread.messages.findLast((message) => message.role === "user"));
    if (wantsTools && (options.mcpServers?.length ?? 0) > 0) {
      mcp = await connectPiMcpServers(options.mcpServers!, {
        log: ctx.log,
        owner: ctx.thread.id,
        outputDir: join(ctx.dataDir, "outputs", ctx.thread.id, "pi-mcp"),
        ...(options.mcpTimeoutMs != null ? { timeoutMs: options.mcpTimeoutMs } : {}),
      });
      for (const extension of mcp.extensions) {
        registry.install(extension);
        selected.push(extension);
      }
    }
    harness = await Harness.open(
      storage,
      {
        models: options.models,
        registry,
        // Vgent is not pi: no provider is told this traffic is.
        identity: { attribution: null },
        settings: {
          extensions: selected,
          ...(options.stream != null ? { stream: options.stream } : {}),
          ...(options.compaction != null ? { compaction: options.compaction } : {}),
          // An input queued behind a run that failed is given back rather than left waiting for a next one.
          afterFailedRun: "withdraw",
        },
        // Every command the session runs dies with this server (`pi-env.ts`).
        env: (target) => createTiedPiEnv({ cwd: target.cwd ?? cwd, owner: ctx.thread.id }),
        onReport: (report) => ctx.log.warn(`Pi Durable 报告 ${report.kind} (thread ${ctx.thread.id})`, report.error),
      },
      context,
    );
  } catch (error) {
    await mcp?.close();
    await storage.close(context).catch(() => {});
    throw error;
  }
  options.onHarness?.(harness);

  const close = async (abort: boolean) => {
    if (ended) return;
    ended = true;
    removeAbort?.();
    clearTimeout(pauseTimer);
    if (abort && started && !completed) {
      stopping = true;
      await root.abort(context).catch((error) => ctx.log.warn(`中止 Pi 会话失败 (thread ${ctx.thread.id})`, error));
    }
    await watch.stop().catch(() => {});
    await harness.close(context).catch((error) => ctx.log.warn(`关闭 Pi 会话失败 (thread ${ctx.thread.id})`, error));
    await mcp?.close();
  };

  const agent: AgentChange = {
    model: options.model,
    thinkingLevel: options.thinkingLevel,
    cwd,
    // The mode is the task's and can change between turns: every turn says which one it is in.
    ...(ctx.planMode ? { extensions: { add: [plan] }, tools: planTools } : { extensions: null, tools: null }),
  };
  const { root, watch } = await (async () => {
    try {
      const conversation = await harness.root(context, { agent });
      // The task's model, 推理强度 and mode can change between turns; an existing conversation keeps its own until told.
      await conversation.configure(agent, context);
      // Everything already in the transcript is history. A run an earlier process left unfinished continues from here.
      return { root: conversation, watch: await conversation.watch(context, { min: 200, max: 400 }) };
    } catch (error) {
      await harness.close(context).catch(() => {});
      await mcp?.close();
      throw error;
    }
  })();
  undecided = undecidedIn((watch.value.docs["pi.live"] ?? {}) as LiveState);
  for (const entry of watch.value.entries) {
    lastEntry = Math.max(lastEntry, entry.id);
    if (!AssistantEntry.is(entry)) continue;
    const message = entry.model?.[0];
    if (message?.role !== "assistant") continue;
    for (const part of message.content) if (part.type === "toolCall") knownCalls.set(part.id, { name: part.name, arguments: part.arguments });
  }
  watch.start(async (call) => {
    if (call.kind !== "value") return;
    try {
      onView(call.value);
    } catch (error) {
      fail(error);
    }
  });

  /** Wait on a submission the turn hangs on. The caller has already counted it in `outstanding`. */
  const follow = (submission: Submission, answeredBefore?: number) => {
    void (async () => {
      const record = await submission.wait(context);
      if (record.status === "done" && record.answer != null) {
        answerAt = Math.max(answerAt, record.answer);
        // A turn sent twice finds its input already answered: show that answer instead of asking again.
        if (answeredBefore != null && record.answer <= answeredBefore) await replay(record.answer);
      } else failure ??= record;
      outstanding -= 1;
      settle();
    })().catch((error) => {
      outstanding -= 1;
      fail(error);
    });
  };

  const replay = async (answer: EntryId) => {
    const { items } = await root.entries({ minEntryId: answer, maxEntryId: answer }, 1, undefined, context);
    const message = items[0]?.model?.[0];
    if (message?.role === "assistant") onAssistant(message);
  };

  /**
   * Admit a draft under the id of the message it came from, so that a message sent twice is one submission: still
   * running, or answered already. One that ended *without* an answer — its run failed, or was stopped — is not what
   * a second send asks about; that send is a new attempt, under the next id.
   */
  const admit = async (draft: SubmissionDraft, messageId: string | undefined): Promise<Submission> => {
    if (messageId == null) return root.submit(draft, context);
    for (let attempt = 1; ; attempt += 1) {
      const submission = await root.submit({ ...draft, requestId: attempt === 1 ? messageId : `${messageId}#${attempt}` }, context);
      if ((await submission.status(context)).status !== "unanswered") return submission;
    }
  };

  const stop = async () => {
    if (stopping || completed) return;
    stopping = true;
    clearTimeout(pauseTimer);
    // Withdraws what is queued and aborts the run's tasks; the gates' contexts are cancelled with them.
    await root.abort(context).catch((error) => ctx.log.warn(`中止 Pi 会话失败 (thread ${ctx.thread.id})`, error));
    completed = true;
    closeBlocks();
    closeStream?.();
  };

  /**
   * 手动压缩: Pi summarizes the old part of the context and places the summary as the context's new start. The turn
   * is that task and ends when the summary is in the transcript; nothing is submitted, and the model is asked for
   * nothing but the summary. The turn says how it went: a `compaction` part with the context's size before and
   * after, or an error naming why nothing was compacted.
   */
  const compact = async () => {
    const tokensBefore = estimateContextTokens([...(await root.context(context)).messages]).tokens;
    started = true;
    outstanding += 1;
    const taskId = await root.compact(undefined, context);
    void (async () => {
      const { outcome } = (await harness.waitForTask(taskId, context)).state;
      if (outcome.status !== "completed") {
        const detail = outcome.status === "failed" || outcome.status === "faulted" ? outcome.error.message : (outcome.reason ?? outcome.status);
        throw new Error(`Pi Durable 没有压缩上下文：${detail}`);
      }
      const { entryId, submissionId } = outcome.result;
      if (entryId == null && submissionId == null) {
        const kept = Math.round((options.compaction?.keepRecentTokens ?? DEFAULT_COMPACTION_POLICY.keepRecentTokens) / 1000);
        throw new Error(`没有可压缩的内容：Pi Durable 原样保留最近约 ${kept}k token 的对话，这之前还没有可以摘要的部分`);
      }
      // An idle conversation places the summary at once; its record says whether it went in.
      const placed = submissionId != null ? await (await harness.submission(submissionId, context))?.wait(context) : undefined;
      if (submissionId != null && placed?.status !== "done") throw new Error(`Pi Durable 写好了摘要，但没能放进对话（${placed?.reason ?? "unknown"}）`);
      const tokensAfter = estimatedTokens((await root.context(context)).messages);
      emit({ type: "compaction", trigger: "manual", tokensBefore, tokensAfter } satisfies CompactionStreamPart as unknown as Part);
      outstanding -= 1;
      settle();
    })().catch((error) => {
      outstanding -= 1;
      fail(error);
    });
  };

  /** Starts — or picks up — the run this turn's stream follows. */
  const begin = async (messages: readonly ModelMessage[]) => {
    const text = lastUserText(messages);
    const request = ctx.thread.messages.findLast((message) => message.role === "user");
    const messageId = request?.id;
    const restart = text.startsWith(RESTART_RESUME_TEXT);
    const live = await harness.snapshot(LiveDoc, root.id, context);
    const baseline = lastEntry;
    if (isCompactRequest(request)) {
      // A run a dead process left behind would start up again under the summary: a message continues it first.
      if (live?.run != null) throw new Error("上一轮还没有跑完：先发一条消息让它继续，结束后再压缩");
      return compact();
    }
    started = true;
    if (live?.run != null) {
      // The process that started this run died under it. It continues from its last commit.
      harness.resume();
      if (restart) {
        const inputs = (await Promise.all(live.run.inputs.map((id) => harness.submission(id, context)))).filter((entry) => entry != null);
        outstanding += inputs.length;
        for (const input of inputs) follow(input);
        if (inputs.length > 0) return;
        // Its inputs are settled already and only its closing work is left: the turn ends when that does.
        outstanding += 1;
        void root.waitForIdle(context).then(() => {
          outstanding -= 1;
          settle();
        }, fail);
        return;
      }
      // What the user says now joins that run instead of racing it.
      outstanding += 1;
      follow(await admit({ type: "input", content: text, whenBusy: "steer" }, messageId), baseline);
      return;
    }
    outstanding += 1;
    // The automatic restart message is not something the user said: a run that had already ended in a failure is continued as it stands.
    const draft = restart && live?.runFailure != null ? ({ type: "continue" } as const) : ({ type: "input", content: text } as const);
    follow(await admit(draft, messageId), baseline);
  };

  return {
    hasUnfinishedTurn: () => started && !completed,

    async stream({ messages, abortSignal }) {
      const stream = new ReadableStream<Part>({
        start(controller) {
          sink = (part) => controller.enqueue(part);
          closeStream = () => {
            if (sink == null) return;
            sink = undefined;
            removeAbort?.();
            controller.close();
          };
          failStream = (error) => {
            if (sink == null) return;
            sink = undefined;
            removeAbort?.();
            controller.error(error);
          };
          controller.enqueue({ type: "start" });
          for (const part of buffered.splice(0)) controller.enqueue(part);
        },
        cancel() {
          void stop();
        },
      });
      const onAbort = () => void stop();
      abortSignal.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => abortSignal.removeEventListener("abort", onAbort);
      try {
        if (streamError != null) throw streamError;
        if (abortSignal.aborted) throw new Error("Pi turn aborted");
        const last = messages.at(-1);
        if (started && !completed) {
          if (last?.role !== "tool") throw new Error("Pi approval continuation has no tool response");
          for (const part of last.content) {
            if (part.type === "tool-result") {
              // A question card's answer: the call that asked has been waiting for it.
              const question = questions.get(part.toolCallId);
              if (question == null) continue;
              questions.delete(part.toolCallId);
              const { output } = part;
              const failed = output.type === "error-text" || output.type === "error-json" || output.type === "execution-denied";
              if (!failed) answeredQuestions.add(part.toolCallId);
              question.resolve(
                failed
                  ? { error: output.type === "error-text" ? output.value : output.type === "error-json" ? JSON.stringify(output.value) : (output.reason ?? "The question was declined") }
                  : { output: "value" in output ? output.value : null },
              );
              continue;
            }
            if (part.type !== "tool-approval-response") continue;
            const gate = gates.get(part.approvalId);
            if (gate == null) continue;
            gates.delete(part.approvalId);
            if (part.approved) answering.add(gate.toolCall.toolCallId);
            emit({ type: "tool-approval-response", approvalId: part.approvalId, toolCall: gate.toolCall, approved: part.approved, ...(part.reason != null ? { reason: part.reason } : {}) });
            gate.resolve({ approved: part.approved, reason: part.reason });
          }
          // Cards still unanswered keep the turn parked.
          if (gates.size + questions.size > 0) schedulePause();
          return { stream };
        }
        // An approval answered after the process that asked is gone: the wait went with it.
        if (last?.role === "tool") throw new TurnResumeFailedError("服务重启后未能恢复这一轮，请重新发送");
        await begin(messages);
        if (abortSignal.aborted) await stop();
        return { stream };
      } catch (error) {
        abortSignal.removeEventListener("abort", onAbort);
        await close(true);
        throw error;
      }
    },

    async steer(text, messageId) {
      if (!started || completed || stopping || sink == null) throw new Error("Pi turn is no longer accepting guidance");
      // Counted before it is admitted, so the turn cannot end between the two.
      outstanding += 1;
      let submission: Submission;
      try {
        submission = await admit({ type: "input", content: text, whenBusy: "steer", whenIdle: "reject" }, messageId);
      } catch (error) {
        outstanding -= 1;
        settle();
        throw error;
      }
      steers.set(submission.id, { messageId, submission, applied: false });
      follow(submission);
      checkSteers();
    },

    finish: () => close(false),
    destroy: () => close(true),
  };
}
