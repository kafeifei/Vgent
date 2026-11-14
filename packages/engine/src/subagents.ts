import { promptCaching, withCacheBreakpoints } from "./prompt-caching.js";
import { isRuntimeContext } from "./runtime-context.js";
import { restoreContext, saveContext } from "./context-cache.js";
import type { ProviderConfig } from "@vgent/providers";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fitContext, estimateTokens, SUMMARY_INSTRUCTIONS } from "./context.js";
/**
 * Subagents packaged as tools: `explore` (read-only research) and `coder`
 * (delegated mechanical edits).
 *
 * Both follow the AI SDK's subagent pattern: the `execute` is an async
 * generator that yields the child's accumulated `UIMessage`, so the UI can
 * render the child's transcript live, while `toModelOutput` hands the *parent*
 * model only the child's closing summary. That asymmetry is the whole point —
 * the child may burn a large context exploring, the parent pays for a paragraph.
 */
import { createAgentSetup, type AgentSetupOptions } from "./agent-setup.js";
import {
  ToolLoopAgent,
  asSchema,
  generateText,
  convertToModelMessages,
  isStepCount,
  readUIMessageStream,
  tool,
  toUIMessageStream,
  type LanguageModel,
  type ToolSet,
  type ToolLoopAgentSettings,
  type UIMessage,
} from "ai";
import { z } from "zod";

const EXPLORE_MAX_STEPS = 150;
const CODER_MAX_STEPS = 300;
/** What the child is asked to keep its closing report under. */
const REPORT_TARGET_CHARS = 12_000;
/** How much of the child's closing text the parent model gets to see; a longer report is condensed by a second call. */
const SUMMARY_MAX_CHARS = 16_000;
/**
 * How often a child's streaming text refreshes the live transcript. Every
 * snapshot is a full copy of the child's transcript that the server relays to
 * each open page, so one per token adds up to gigabytes over a long child.
 */
const LIVE_SNAPSHOT_INTERVAL_MS = 100;

/** Which parts the transcript has and what state each is in — everything but streamed text. */
const transcriptShape = (message: UIMessage): string =>
  message.parts.map((part) => `${part.type}:${"state" in part ? part.state : ""}`).join("|");

const EXPLORE_INSTRUCTIONS = `You are Vgent's exploration subagent. You research a repository and report back; you never change it.

Search with the available tools, read what matters, and stop as soon as you can answer. Do not speculate about code you have not read.

IMPORTANT: your final response is the only thing the parent agent sees. Make it a self-contained answer:
what you found, in which files (absolute paths and line numbers), and anything the parent still has to
decide. No preamble, no narration of your search.`;

const CODER_INSTRUCTIONS = `You are Vgent's coding subagent. You carry out one delegated, already-decided change.

Work inside the change you were given. Read before you edit, match the surrounding code, and verify with the
narrowest relevant check when one exists. If the task turns out to need a decision nobody made (an API shape,
a behavioural tradeoff, files outside the stated scope), stop and say so instead of deciding yourself.

IMPORTANT: your final response is the only thing the parent agent sees. Make it a self-contained report:
what you changed, in which files, how you verified it, and anything left open. No preamble, no pasted diffs.`;

export interface CreateSubagentToolsOptions extends AgentSetupOptions {
  model: LanguageModel;
  providers?: readonly ProviderConfig[] | undefined;
  /** Defaults to 150 for explore and 300 for coder; the last step is a hand-off without tools. */
  maxSteps?: number;
  contextTokenBudget?: number;
  taskContext?: () => string;
  /** Displayable reasoning summaries, without changing the child's reasoning effort. */
  providerOptions?: ToolLoopAgentSettings["providerOptions"];
}

export interface ChildResult {
  taskId: string;
  status: "completed" | "incomplete" | "failed" | "cancelled";
  stopReason: string;
  summary: string;
  details?: string;
  transcript?: string;
}

/** Legacy transcripts remain readable, but are not silently treated as completed. */
export function summarizeSubagentMessage(message: UIMessage | undefined): string {
  const result = (message?.metadata as { subagentResult?: ChildResult } | undefined)?.subagentResult;
  if (result) return JSON.stringify(result);
  const text = message?.parts.findLast((part) => part.type === "text")?.text.trim();
  if (!text) return "子代理没有返回文本。状态未知，不能视为完成。";
  return text.length <= SUMMARY_MAX_CHARS ? text : `${text.slice(0, SUMMARY_MAX_CHARS / 2)}\n…（历史摘要已截断，完成状态未知）…\n${text.slice(-SUMMARY_MAX_CHARS / 2)}`;
}

async function* streamChild(
  options: CreateSubagentToolsOptions,
  kind: "explore" | "coder",
  prompt: string,
  abortSignal?: AbortSignal,
  resumeTaskId?: string,
): AsyncGenerator<UIMessage> {
  const taskId = resumeTaskId ?? randomUUID();
  const caching = promptCaching(options.model, taskId, options.providers);
  // The parent's plan as it stands now. It rides on the message that hands the
  // child its task, never on the instructions: a resumed child gets the newer
  // plan appended, and its earlier requests stay a cached prefix.
  const taskContext = options.taskContext?.() ?? "";
  const planNote =
    taskContext === "" || taskContext === "{}"
      ? ""
      : `The parent task's saved plan (verify its evidence; the delegated task below governs):\n${taskContext}\n\n`;
  const contextDir = options.outputDir ? join(options.outputDir, `child-${taskId}`) : undefined;
  let closing = false;
  const setup = createAgentSetup({
    ...options,
    // A child may use a different model from its parent.
    context: { ...options.context, modelId: typeof options.model === "string" ? options.model : options.model.modelId },
    interactive: false,
    ...(kind === "explore" ? { allowedTools: ["read", "grep", "glob"] } : {}),
    role: [
      kind === "coder" ? CODER_INSTRUCTIONS : EXPLORE_INSTRUCTIONS,
      `Keep the final report under ${REPORT_TARGET_CHARS} characters: findings/changes, evidence, risks, unfinished work. State limitations explicitly.`,
    ].filter(Boolean).join("\n\n"),
    canExecute: () => !closing,
  });
  const { tools } = setup;
  const maxSteps = options.maxSteps ?? (kind === "coder" ? CODER_MAX_STEPS : EXPLORE_MAX_STEPS);
  const agent = new ToolLoopAgent({
    model: withCacheBreakpoints(options.model, options.providers),
    ...caching,
    ...(options.providerOptions == null ? {} : { providerOptions: {
      ...caching.providerOptions,
      ...options.providerOptions,
      openai: { ...caching.providerOptions?.openai, ...options.providerOptions.openai },
    } }),
    instructions: setup.instructions,
    tools,
    stopWhen: [isStepCount(maxSteps)],
    prepareStep: async ({ messages, stepNumber, initialInstructions, initialMessages, responseMessages }) => {
      closing = stepNumber >= maxSteps - 1 && maxSteps > 1;
      const instructions = [
        initialInstructions,
        closing ? "Budget exhausted: make no more tool calls. Summarize verified progress and remaining work." : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      let restored = stepNumber === 0 && contextDir ? await restoreContext(contextDir, messages) : messages;
      // Older builds put state snapshots into the history; protocols without mid-conversation system messages reject them.
      if (caching.allowSystemInMessages !== true && restored.some(isRuntimeContext)) restored = restored.filter((message) => !isRuntimeContext(message));
      const fitted = await fitContext({
        model: options.model,
        messages: restored,
        budget: options.contextTokenBudget ?? 150000,
        overhead:
          estimateTokens(instructions) +
          1024 +
          estimateTokens(
            await Promise.all(
              Object.entries(tools).map(async ([name, definition]) => ({
                name,
                description: definition.description,
                inputSchema: await asSchema(definition.inputSchema).jsonSchema,
              })),
            ),
          ),
        ...(abortSignal ? { abortSignal } : {}),
      });
      // Only a compaction makes the history differ from the transcript; a resumed child reuses it.
      if (contextDir && (fitted.compacted || restored !== messages)) await saveContext(contextDir, [...initialMessages, ...responseMessages], fitted.messages);
      return { messages: fitted.messages, instructions, ...(closing ? { activeTools: [], toolChoice: "none" as const } : {}) };
    },
  });
  let history: UIMessage[] = [];
  if (resumeTaskId) {
    if (!options.outputDir || !z.uuid().safeParse(resumeTaskId).success)
      throw new Error("Invalid subtask resume ID or no persistent output directory.");
    const saved = JSON.parse(await readFile(join(options.outputDir, `child-${resumeTaskId}.json`), "utf8")) as {
      taskId?: string;
      kind?: string;
      messages?: UIMessage[];
    };
    if (saved.taskId !== resumeTaskId || saved.kind !== kind || !Array.isArray(saved.messages))
      throw new Error("Subtask state is incompatible; inspect its report before starting a new task.");
    history = saved.messages;
  }
  history = [
    ...history,
    {
      id: randomUUID(),
      role: "user",
      parts: [
        {
          type: "text",
          text: `${resumeTaskId ? "Resume carefully: verify uncertain prior side effects before retrying.\n" : ""}${planNote}${prompt}`,
        },
      ],
    },
  ];
  let message: UIMessage = {
    id: taskId, role: "assistant", parts: [],
    metadata: { subagent: {
      modelId: typeof options.model === "string" ? options.model : options.model.modelId,
      ...(typeof options.model === "string" ? {} : { provider: options.model.provider }),
    } },
  };
  // Available before the first token and retained in live, saved and failed transcripts.
  yield structuredClone(message);
  let finishReason = "unknown";
  let failure: string | undefined;
  try {
    const result = await agent.stream({
      messages: await convertToModelMessages(history, { tools, ignoreIncompleteToolCalls: true }),
      ...(abortSignal ? { abortSignal } : {}),
    });
    const stream = result.stream.pipeThrough(
      new TransformStream({
        transform(part, controller) {
          if (part.type === "finish") finishReason = part.finishReason;
          if (part.type === "error") failure = part.error instanceof Error ? part.error.message : String(part.error);
          controller.enqueue(part);
        },
      }),
    );
    // A new part or a part changing state goes out at once; streamed text waits
    // for the interval. The final transcript is always yielded below.
    let sentShape = transcriptShape(message);
    let sentAt = Date.now();
    for await (const next of readUIMessageStream({
      message,
      stream: toUIMessageStream({ stream, onError: (error) => (error instanceof Error ? error.message : String(error)) }),
    })) {
      message = next;
      const shape = transcriptShape(message);
      const now = Date.now();
      if (shape === sentShape && now - sentAt < LIVE_SNAPSHOT_INTERVAL_MS) continue;
      sentShape = shape;
      sentAt = now;
      yield message;
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const boundary = message.parts.findLastIndex(
    (part) => part.type === "step-start" || part.type.startsWith("tool-") || part.type === "dynamic-tool",
  );
  const text = message.parts
    .slice(boundary + 1)
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  let summary = text || failure || "子任务没有最终报告，需要核实已执行操作后继续。";
  let summaryComplete = true;
  if (summary.length > SUMMARY_MAX_CHARS && !abortSignal?.aborted) {
    try {
      const condensed = await generateText({
        model: options.model,
        instructions: SUMMARY_INSTRUCTIONS,
        prompt: summary,
        // Room for a summary as long as the parent is allowed to read.
        maxOutputTokens: SUMMARY_MAX_CHARS / 4,
        maxRetries: 0,
        ...(abortSignal ? { abortSignal } : {}),
      });
      if (!condensed.text.trim()) throw new Error("Empty summary");
      summary = condensed.text.trim();
    } catch {
      summaryComplete = false;
    }
  }
  let details: string | undefined;
  let transcript: string | undefined;
  if (options.outputDir) {
    await mkdir(options.outputDir, { recursive: true, mode: 0o700 });
    details = join(options.outputDir, `child-${taskId}.md`);
    transcript = join(options.outputDir, `child-${taskId}.json`);
    await writeFile(details, text || summary, { mode: 0o600 });
    const temporary = `${transcript}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ taskId, kind, messages: [...history, message] }), { mode: 0o600 });
    await rename(temporary, transcript);
  }
  if (summary.length > SUMMARY_MAX_CHARS) {
    summaryComplete = false;
    const half = SUMMARY_MAX_CHARS / 2 - 100;
    summary = `${summary.slice(0, half)}\n[Report abbreviated; read details before deciding completion]\n${summary.slice(-half)}`;
  }
  const status: ChildResult["status"] = abortSignal?.aborted
    ? "cancelled"
    : failure
      ? "failed"
      : finishReason === "stop" && text && !closing && summaryComplete
        ? "completed"
        : "incomplete";
  const subagentResult: ChildResult = {
    taskId,
    status,
    stopReason: abortSignal?.aborted ? "cancelled" : failure ? "error" : closing ? "budget" : !text ? "empty" : finishReason,
    summary,
    ...(details ? { details, ...(transcript ? { transcript } : {}) } : {}),
  };
  yield { ...message, metadata: { ...(message.metadata as object), subagentResult } };
}

/**
 * The two subagent tools. Their names are known to `decideApproval`: `explore`
 * counts as read-only, `coder` as an edit, so launching a `coder` needs the
 * user's approval in `allow-reads` exactly like a `write` would.
 */
export function createSubagentTools(options: CreateSubagentToolsOptions): ToolSet {
  return {
    explore: tool({
      description:
        "Delegate a read-only research task to an exploration subagent: where something is defined, how a " +
        "subsystem is wired, which files a pattern touches. It searches with its own context and returns a " +
        "summary, so use it instead of reading many files yourself. State what you already know, so it does " +
        "not repeat your work. The result includes status, summary and available full-report references.",
      inputSchema: z.object({
        prompt: z.string().describe("The research task, self-contained: what to find and what is already known."),
        resume_task_id: z
          .uuid()
          .optional()
          .describe("Continue an existing subtask by the taskId in its result; prior transcript is loaded."),
        thoroughness: z.enum(["quick", "medium", "very thorough"]).optional().describe("How far to search. Defaults to medium."),
      }),
      execute: async function* ({ prompt, thoroughness, resume_task_id }, { abortSignal }) {
        const task = thoroughness == null ? prompt : `${prompt}\n\nThoroughness: ${thoroughness}.`;
        yield* streamChild(options, "explore", task, abortSignal, resume_task_id);
      },
      toModelOutput: ({ output }) => ({ type: "text", value: summarizeSubagentMessage(output) }),
    }),

    coder: tool({
      description:
        "Delegate one already-decided, mechanical change to a coding subagent: it reads, edits and verifies on " +
        "its own and returns a report. Give it the complete context — exact files, the change to make, how to " +
        "verify — because it cannot see this conversation. Decide the design yourself first; it will stop and " +
        "report missing decisions rather than choose. It cannot ask the user for approval; blocked calls are reported to the parent.",
      inputSchema: z.object({
        task: z.string().describe("The change to make, self-contained: files, the edit, and how to verify it."),
        resume_task_id: z.uuid().optional().describe("Continue an existing subtask after verifying uncertain prior side effects."),
      }),
      execute: async function* ({ task, resume_task_id }, { abortSignal }) {
        yield* streamChild(options, "coder", task, abortSignal, resume_task_id);
      },
      toModelOutput: ({ output }) => ({ type: "text", value: summarizeSubagentMessage(output) }),
    }),
  };
}
