/**
 * The turn itself: from a registered run to its ending written down. One
 * function, `runTurn`, and what only it uses. Everything it shares with the
 * rest of the manager it takes through `ctx` (state) and `deps` (the three
 * functions of other pieces it calls).
 */
import { classifyFailure } from "@vgent/engine";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getHarnessErrorMessage } from "@ai-sdk/harness/agent";
import {
  convertToModelMessages,
  isToolUIPart,
  readUIMessageStream,
  toUIMessageStream,
  type TextStreamPart,
  type ToolSet,
  type UIMessage,
} from "ai";
import { prepareAttachments } from "../attachments.js";
import { sinceCompaction } from "../compact.js";
import { compactionChunk, isCompactionPart } from "../compaction.js";
import { retryChunk, retryOf } from "../engine-retry.js";
import { effectivePermission } from "../engines/capabilities.js";
import type { EngineRunner } from "../engines/registry.js";
import { BadRequestError, NotFoundError, TurnResumeFailedError, VgentServerError } from "../errors.js";
import { addUsageInfo, toUsageInfo } from "../message-usage.js";
import { projectOfThread } from "../no-project.js";
import { expandSteers, steerChunk } from "../steer.js";
import type { ThreadPatch } from "../store/threads.js";
import type { ChangeStats, EngineId, QueuedMessage, ThreadMessageMetadata, ThreadRecord, UsageInfo } from "../types.js";
import { silentLogger } from "../types.js";
import { locked, type LiveRun, type RunContext, type RunHooks } from "./context.js";
import { deriveStatus, marksUnread, mergeIncoming, withRestoreNote, withRunRecord, withTurnEnd } from "./history.js";
import {
  ABANDONED_TURN_TEXT,
  RESTART_INTERRUPT_TEXT,
  RESTART_PENDING_TOOL_TEXT,
  RESUME_FAILED_TEXT,
  STOP_INTERRUPT_TEXT,
  rawErrorText,
} from "./texts.js";
import { closePendingToolParts, dropStreamingToolParts, settleStreamingToolParts, toClosedToolPart, withChunkInput } from "./tool-parts.js";

/** Mid-turn persists are at least this far apart; the final one always lands. */
const PERSIST_INTERVAL_MS = 1000;

/** Whether an engine counted anything at all — a Codex bridge's `finish` can carry all zeros. */
const counted = (usage: UsageInfo): boolean => (usage.inputTokens ?? 0) > 0 || (usage.outputTokens ?? 0) > 0;

export function createTurnRunner(
  ctx: Pick<
    RunContext,
    "threads" | "projects" | "settings" | "registry" | "dataDir" | "options" | "log" | "runs" | "owners" | "writing" | "finishing" | "parked" | "background" | "endBackground"
  >,
  deps: {
    /** `runs/steers.ts`: steers that arrived while the engine was starting go in as soon as it streams. */
    deliverSteer: (threadId: string, text: string, itemId: string) => Promise<boolean>;
    /** `runs/parked.ts` */
    clearContinueFrom: (threadId: string) => Promise<void>;
    /** `runs/turn-snapshots.ts` */
    snapshotTurnEnd: (threadId: string) => Promise<void>;
    /** `runs/dispatch.ts`: the last thing a turn does is let the queue look again. */
    scheduleDispatch: (threadId: string) => void;
  },
) {
  const { threads, projects, settings, registry, dataDir, options, log, runs, owners, writing, finishing, parked, background, endBackground } = ctx;
  const { deliverSteer, clearContinueFrom, snapshotTurnEnd, scheduleDispatch } = deps;

  /** Fire-and-forget: the runtime keeper's bookkeeping must never hold up or fail a turn. */
  const reportTurn = (engine: EngineId, ok: boolean, assistant: UIMessage | undefined): void => {
    const produced = (assistant?.parts.length ?? 0) > 0;
    void options
      .onTurnSettled?.({ engine, ok, produced })
      .catch((error: unknown) => (options.log ?? silentLogger).warn(`回报 ${engine} 的运行结果失败`, error));
  };

  /**
   * The 计划文档 a finished Plan turn leaves behind: the assistant message's text
   * parts, joined. Never throws, and an empty answer overwrites nothing.
   */
  const savePlanFrom = async (threadId: string, assistant: UIMessage | undefined): Promise<void> => {
    if (options.savePlan == null || assistant == null) return;
    // Only the text *after* the last tool call. Everything before it is the
    // agent narrating its research ("我先看一下 …"), and gluing that to the
    // plan gives the user a document whose first line is not part of the plan.
    const lastNonText = assistant.parts.findLastIndex((part) => part.type !== "text");
    const content = assistant.parts
      .slice(lastNonText + 1)
      .map((part) => (part as { text: string }).text)
      .join("\n\n")
      .trim();
    // The turn ended on a tool call, so it produced no plan; the previous one stands.
    if (content === "") return;
    await options.savePlan(threadId, content).catch((error: unknown) => log.warn(`保存线程 ${threadId} 的计划文档失败`, error));
  };

  /** Never throws: a diff we could not count must not turn a good turn into a failed one. */
  const measureChanges = async (thread: ThreadRecord): Promise<ChangeStats | undefined> => {
    if (options.changeStats == null) return undefined;
    try {
      return await options.changeStats(thread);
    } catch (error) {
      log.warn(`统计线程 ${thread.id} 的改动失败`, error);
      return undefined;
    }
  };

  /** What a call a stopped run left open says once it is closed: a stop, or the restart that stopped it. */
  const stoppedToolText = (run: LiveRun): string =>
    run.interruptReason === RESTART_INTERRUPT_TEXT ? RESTART_PENDING_TOOL_TEXT : STOP_INTERRUPT_TEXT;

  /**
   * A turn, start to finish. `turn` has its own cleanup — every ending it knows
   * of closes the stream, writes the task's status and gives the slot back —
   * but it starts with a few steps before that boundary (the project lookup),
   * and its cleanup can itself fail. Whatever gets out of it is caught here, so
   * no failure leaves the task 「运行中」 with a run nobody can stop.
   */
  const runTurn = async (thread: ThreadRecord, incoming: UIMessage[], run: LiveRun, note?: string): Promise<void> => {
    try {
      await turn(thread, incoming, run, note);
    } catch (error) {
      const message = error instanceof VgentServerError ? error.message : getHarnessErrorMessage(error);
      log.error(`线程 ${thread.id} 的回合没能正常收尾: ${message}`, error);
      run.hub.publish({ type: "error", errorText: message });
      run.hub.close();
      if (owners.get(thread.id) === run && !run.retired) {
        await locked(writing, thread.id, async () => {
          // Only a status nothing else has settled: the turn's own ending, when it got that far, stands.
          if ((await threads.get(thread.id))?.status !== "running") return;
          await threads.update(thread.id, { status: run.stopped ? "interrupted" : "error", ...(run.stopped ? {} : { error: message, unread: true }) });
        }).catch((failure: unknown) => log.error(`记录线程 ${thread.id} 的错误状态失败`, failure));
      }
      delete run.runner;
      if (runs.get(thread.id) === run) runs.delete(thread.id);
    }
  };

  const turn = async (thread: ThreadRecord, incoming: UIMessage[], run: LiveRun, note?: string): Promise<void> => {
    const stored = await projectOfThread(projects, dataDir, thread);
    if (stored == null) throw new NotFoundError(`项目不存在: ${thread.projectId}`, "project_not_found");
    // A worktree task sees its own directory as the repo. Nothing below the
    // engine factories knows the difference — they all read `repoPath` only.
    const project = thread.workspace != null ? { ...stored, repoPath: thread.workspace.path } : stored;

    const factory = registry[thread.engine];
    if (factory == null) throw new BadRequestError(`未知引擎: ${thread.engine}`, "unknown_engine");

    const runRecord: NonNullable<ThreadMessageMetadata["run"]> = {
      id: randomUUID(),
      engine: thread.engine,
      ...(thread.model ? { model: thread.model } : {}),
      startedAt: new Date().toISOString(),
      stopReason: "running",
    };
    const owns = () => owners.get(thread.id) === run && !run.retired;
    const writeRun = <T>(work: () => Promise<T>): Promise<T | undefined> =>
      locked(writing, thread.id, async () => owns() ? work() : undefined);
    const updateRun = (patch: ThreadPatch) => writeRun(() => threads.update(thread.id, patch));
    // 后台命令 of this turn. A retired run's were ended by the stop that retired
    // it, and the task may be on its next turn by the time that run gets here.
    const endTurnBackground = async (): Promise<void> => {
      if (!run.retired) await endBackground(thread.id);
    };
    let messages = withRunRecord(incoming, runRecord);
    const durableSteers = new Map<string, QueuedMessage>();
    const pushedSteers = new Set<string>();
    let runner: EngineRunner | undefined;
    let assistant: UIMessage | undefined;
    let lastPersistedAt = 0;
    /** Set from the first `error` chunk the engine stream produced, if any. */
    let streamError: string | undefined;
    /** The same error's raw, unmasked message — for the persisted thread record. */
    let rawStreamError: string | undefined;
    let park = false;
    let finishReason: string | undefined;
    let steps = 0;
    /** This turn's steps added up so far, so the context card's 累计 moves while the turn runs. */
    let turnUsage: UsageInfo | undefined;
    // At a host-input pause the SDK synthesizes a total and drops usage.raw.
    // Its preceding steps still identify whether this is a patched bridge.
    let openCodeInputTokensIncludeCache = false;

    /**
     * The history with this turn's assistant message folded in — or unchanged
     * when the turn produced nothing renderable. A turn that only errors out
     * still yields a message from `readUIMessageStream`, and storing that empty
     * shell leaves the thread with an assistant bubble that renders nothing,
     * converts to nothing, and confuses every later read of the history.
     */
    const withAssistant = (message: UIMessage | undefined): UIMessage[] => {
      let value = message;
      if (durableSteers.size > 0) {
        value ??= { id: runRecord.id, role: "assistant", parts: [] };
        const parts = [...value.parts];
        for (const item of durableSteers.values()) {
          if (!parts.some((part) => part.type === "data-steer" && (part as { id?: string }).id === item.id)) {
            parts.push({ type: "data-steer", id: item.id, data: { text: item.text, messageId: item.id, ...(pushedSteers.has(item.id) ? { receipt: true } : {}) } });
          }
        }
        value = { ...value, parts };
      }
      return withRunRecord(value != null && value.parts.length > 0 ? mergeIncoming(messages, [value]) : messages, runRecord);
    };
    const persist = async (message: UIMessage) => {
      if (message.parts.length === 0) return;
      const save = () => writeRun(() => threads.saveMessages(thread.id, withAssistant(message)));
      await save();
    };

    run.recordSteer = async (item) => {
      durableSteers.set(item.id, item);
      pushedSteers.add(item.id);
      run.hub.publish(steerChunk(item.text, item.id, true));
      await writeRun(() => threads.saveMessages(thread.id, withAssistant(assistant)));
    };
    run.flush = async () => {
      Object.assign(runRecord, { endedAt: new Date().toISOString(), stopReason: run.interruptReason === RESTART_INTERRUPT_TEXT ? "unknown" : "cancelled" });
      await updateRun({ messages: withTurnEnd(closePendingToolParts(withAssistant(assistant), stoppedToolText(run)), { status: "interrupted", reason: run.interruptReason ?? STOP_INTERRUPT_TEXT }) });
    };

    // A turn that continues the last assistant message (an approval answer, a
    // client tool result) streams chunks that address parts that message
    // already holds — `toUIMessageStream` reuses its id for exactly that
    // reason. The server rebuilds the same message the client does, so its
    // reader has to start from it, not from a blank one.
    const previous = incoming.at(-1);
    const resumed = previous?.role === "assistant" ? previous : undefined;
    // The paused step can leave a call half-announced (`tool-input-start` but no
    // input yet). The harness re-issues it in the continuation's *new* step, and
    // the SDK's reader only reconciles a `tool-input-start` against the parts of
    // the current step — so a seed still carrying the old `input-streaming` part
    // ends up with two parts for one `toolCallId`. They are dropped from the
    // seed (a copy; the stored history is untouched) and kept aside: whatever
    // the continuation never re-issues is closed when the turn ends.
    // `convertToModelMessages` skips `input-streaming` parts anyway, so nothing
    // about the messages the engine sees changes.
    const seed = resumed != null ? dropStreamingToolParts(resumed) : undefined;

    // Subscribe before the engine starts: the hub replays from chunk 0 anyway,
    // but this way the reader is already draining while the turn runs.
    //
    // The reader never waits on the disk. `readUIMessageStream` copies the
    // whole message for every chunk whether or not anyone is reading, so a
    // reader stuck behind a large thread's save queues one full copy per chunk.
    // A save still in flight just means a later chunk starts the next one; the
    // final save after the stream always lands last.
    //
    // A chunk that arrives inside the interval, or behind a save in flight, is
    // not left to the next chunk to be written: that next chunk can be a long
    // way off. A command that starts right after the model announced it sends
    // nothing until it ends, and for all that time the record would not show
    // the call — to a page that reads it, or to the next process if this one
    // dies. So what was held back is written when the interval is up.
    let saving: Promise<void> | undefined;
    let unsaved = false;
    let trailing: NodeJS.Timeout | undefined;
    const saveLatest = (): void => {
      const message = assistant;
      if (message == null) return;
      unsaved = false;
      lastPersistedAt = Date.now();
      saving = persist(message)
        .catch((error) => log.warn(`中途保存线程 ${thread.id} 失败`, error))
        .finally(() => {
          saving = undefined;
          if (unsaved) saveLater();
        });
    };
    const saveLater = (): void => {
      if (trailing != null) return;
      trailing = setTimeout(() => {
        trailing = undefined;
        // A save in flight picks this up when it is done.
        if (unsaved && saving == null) saveLatest();
      }, Math.max(0, lastPersistedAt + PERSIST_INTERVAL_MS - Date.now()));
      trailing.unref?.();
    };
    const reader = (async () => {
      try {
        for await (const message of readUIMessageStream({
          stream: run.hub.subscribe(),
          ...(seed != null ? { message: seed.message } : {}),
          onError: (error) => log.warn(`重建线程 ${thread.id} 的助手消息出错`, error),
        })) {
          assistant = message;
          unsaved = true;
          if (saving == null && Date.now() - lastPersistedAt >= PERSIST_INTERVAL_MS) saveLatest();
          else saveLater();
        }
      } finally {
        // The turn's own closing write is the last word from here on.
        clearTimeout(trailing);
        trailing = undefined;
        unsaved = false;
      }
      await saving;
    })();

    const runHooks: RunHooks = {
      // 插话, pulled: the engine drains the queue between its steps. Each
      // message shows up in the log at the point it went in.
      takeSteers: async () => {
        if (options.queue == null || run.stopped || !owns()) return [];
        const added: string[] = [];
        let items: QueuedMessage[];
        try {
          items = (await writeRun(() => options.queue!.takeSteers(thread.id, (taken) => {
            for (const item of taken) {
              durableSteers.set(item.id, item);
              added.push(item.id);
            }
            return withAssistant(assistant);
          }))) ?? [];
        } catch (error) {
          for (const id of added) durableSteers.delete(id);
          throw error;
        }
        for (const item of items) run.hub.publish(steerChunk(item.text, item.id));
        return items.map((item) => item.text);
      },
      steerApplied: async (messageId) => {
        await writeRun(async () => { await options.queue?.markApplied(thread.id, messageId); });
      },
      saveTaskState: async (state) => {
        await updateRun({ taskState: state });
      },
      saveHarnessState: async (state) => { await writeRun(() => threads.saveHarnessState(thread.id, state)); },
    };
    let hookBinding = { current: runHooks };

    try {
      // Include the durable start in the same cleanup boundary as the stream.
      // A disk failure must release this run's slot too.
      await writeRun(() => threads.saveMessages(thread.id, messages));
      // 恢复之后的第一轮: the note rides on the converted history rather than on
      // the stored message, so the log still shows what the user typed.
      // 附件: the stored messages keep their `file` parts for the log; the
      // engine gets them as paths, or as parts it can really read.
      // Keep partial outputs in the UI log, but never pass them to the model as
      // final tool success after an interrupted turn.
      let interrupted = false;
      // 压缩: the model reads on from the latest summary; the stored history
      // keeps every message for the log.
      const modelHistory = sinceCompaction(messages).map(message => {
        if (message.role === "user") interrupted = (message.metadata as ThreadMessageMetadata | undefined)?.turnEnd?.status === "interrupted";
        if (!interrupted || message.role !== "assistant") return message;
        return { ...message, parts: message.parts.map(part =>
          isToolUIPart(part) && part.state === "output-available" && part.preliminary === true
            ? toClosedToolPart(part, RESTART_PENDING_TOOL_TEXT) : part) };
      });
      const readable = await prepareAttachments(modelHistory, {
        fileParts: factory.readsFileParts === true,
        dir: join(dataDir, "attachments", thread.id),
      });
      // 插话 parts are read back as the user messages they were.
      const convert = async (tools?: ToolSet) =>
        withRestoreNote(await convertToModelMessages(expandSteers(readable, new Set(thread.queue?.filter(item => item.mode === "steer" && !item.applied).map(item => item.id))), ...(tools != null ? [{ tools }] : [])), note);
      let modelMessages = await convert();
      // The harness itself decides "continue the open turn" vs "start a new
      // one" by whether the last model message is `role: 'tool'` (approval
      // responses / tool results), so the run manager reads it the same way.
      const continuesTurn = modelMessages.at(-1)?.role === "tool";
      const parkedEntry = parked.get(thread.id);
      const parkedRunner = parkedEntry?.runner;

      if (parkedRunner != null && continuesTurn) {
        parked.delete(thread.id);
        runner = parkedRunner;
        hookBinding = parkedEntry!.hooks;
        hookBinding.current = runHooks;
      } else {
        if (parkedRunner != null) {
          // A fresh prompt abandons the parked turn. The session cannot take a
          // new prompt while its turn is unfinished (`requirePromptableTurn`
          // throws), so it is destroyed and a new one starts from the last
          // *finished* turn's resume state. The stored history has to be closed
          // too, or the client keeps rendering an approval button for a turn
          // that no longer exists (for a new user message `start()` has already
          // closed it; closing it again costs nothing). Closing to `output-error`
          // is also what makes the history convertible: `convertToModelMessages`
          // emits the closed parts as a `tool` message *before* the new user
          // message, so the trailing message stays `user` and the harness starts
          // a prompt turn.
          parked.delete(thread.id);
          await parkedRunner.destroy().catch((error) => log.warn(`销毁挂起的引擎失败 (thread ${thread.id})`, error));
          await writeRun(() => clearContinueFrom(thread.id));
          messages = closePendingToolParts(messages, ABANDONED_TURN_TEXT);
          modelMessages = await convert();
        }
        // 后台命令 belong to the logical turn, and a new prompt is a new one: the
        // turn it abandons above takes its commands with it, and this one owns
        // nothing yet. An answer that continues a turn never ends them here,
        // whichever runner picks it up.
        if (!continuesTurn) await endBackground(thread.id);
        // A fresh prompt abandons a turn an earlier server froze, too. No
        // runner is parked for it here — its bridge is only a process that
        // server left running — so the state that points at it is cleared and
        // the bridge ended before this turn starts on the same files.
        // Read after the abandon paths, so a cleared `continueFrom` is really
        // gone by the time the runner could act on it.
        let harnessState = await threads.loadHarnessState(thread.id);
        if (!continuesTurn && harnessState?.continueFrom != null) {
          await writeRun(() => clearContinueFrom(thread.id));
          harnessState = await threads.loadHarnessState(thread.id);
        }
        // 运行模式 is global and read here, at turn start: an engine that cannot
        // ask runs 全自动 whatever the setting says.
        const permission = effectivePermission(factory.descriptor.capabilities, await settings.get());
        await options.whenEngineReady?.(thread.engine);
        // 停止 can have come while the engine's runtime was still being
        // installed or started; nothing is built for a turn that is over.
        if (run.stopped) throw new Error(run.interruptReason ?? STOP_INTERRUPT_TEXT);
        runner = await factory.create({
          thread,
          project,
          projectPath: stored.repoPath,
          dataDir,
          permissionMode: permission.permissionMode,
          alwaysAllow: permission.alwaysAllow,
          currentAllowlist: async () => effectivePermission(factory.descriptor.capabilities, await settings.get()).alwaysAllow,
          planMode: thread.mode === "plan",
          ...(harnessState != null ? { harnessState } : {}),
          // A parked runner was reused above, so reaching here with
          // `continuesTurn` means the open turn lives in another process.
          continuesTurn,
          takeSteers: () => hookBinding.current.takeSteers(),
          steerApplied: (id) => hookBinding.current.steerApplied(id),
          saveTaskState: (state) => hookBinding.current.saveTaskState!(state),
          saveHarnessState: (state) => hookBinding.current.saveHarnessState(state),
          background: background.scope(thread.id),
          log,
        });
      }

      // … or while it was being built. The cleanup below puts the engine away;
      // but a stop that gave up waiting has retired this run, and that cleanup
      // leaves a retired run's engine to the stop — which never saw this one.
      // It is torn down here.
      if (run.stopped) {
        if (run.retired) {
          const late = runner;
          runner = undefined;
          await late.destroy().catch((error: unknown) => log.warn(`销毁线程 ${thread.id} 停止后才建好的引擎失败`, error));
        }
        throw new Error(run.interruptReason ?? STOP_INTERRUPT_TEXT);
      }

      // A runner with its own in-process tools has to convert the history with
      // them: `toModelOutput` is what turns a stored subagent transcript back
      // into the summary the model actually saw, and it only runs here. The
      // first conversion above cannot do it — the runner does not exist yet,
      // and picking it needs `continuesTurn`, which needs the conversion.
      if (runner.tools != null) modelMessages = await convert(runner.tools);

      const result = await runner.stream({ messages: modelMessages, abortSignal: run.abort.signal });
      run.runner = runner;
      for (const item of (await threads.get(thread.id))?.queue ?? []) {
        if (item.mode === "steer" && item.accepted) run.acceptedSteers.add(item.id);
      }
      // Messages submitted while the engine was still starting belong to this
      // turn. Explicit queue items never pass through this path.
      if (runner.steer != null && options.queue != null) {
        const pending = (await threads.get(thread.id))?.queue?.filter((item) => item.mode === "steer" && item.accepted !== true) ?? [];
        for (const item of pending) await deliverSteer(thread.id, item.text, item.id);
      }

      // `onError` below is asked about two different things and cannot tell
      // them apart: an `error` chunk, which ends the turn, and a tool call
      // that failed, which the agent reads and carries on from. Noting the
      // tool errors as they pass is what separates them.
      const toolErrors = new Set<unknown>();
      // When the engine last produced anything: what 「已等待」 counts from once
      // it reports that it is trying the model again.
      let lastOutputAt = Date.now();
      let retrying = false;
      const engineStream = result.stream.pipeThrough(
        new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>({
          transform(part, controller) {
            const retry = retryOf(part);
            if (retry != null) {
              retrying = true;
              run.hub.publish(retryChunk({ ...retry, since: new Date(lastOutputAt).toISOString() }));
              return;
            }
            if (part.type !== "raw") {
              lastOutputAt = Date.now();
              if (retrying) {
                retrying = false;
                run.hub.publish(retryChunk(null));
              }
            }
            runRecord.lastEvent = part.type;
            if (part.type === "finish") finishReason = part.finishReason;
            if (part.type === "finish-step") {
              steps += 1;
              runRecord.steps = steps;
            }
            const observed = runner?.outcome?.();
            if (observed) runRecord.providerAttempts = observed.providerAttempts;
            if (part.type === "tool-error") toolErrors.add(part.error);
            // A harness compacting its context is not something the UI stream
            // converter knows; it becomes a data part of this turn instead.
            if (isCompactionPart(part)) {
              run.hub.publish(compactionChunk(part));
              return;
            }
            controller.enqueue(part);
          },
        }),
      );

      const uiStream = toUIMessageStream({
        stream: engineStream,
        originalMessages: messages,
        generateMessageId: () => randomUUID(),
        onError: (error) => {
          // A failed tool call is part of the conversation: its text is what
          // the tool row shows and what the model is given again next turn, so
          // it stays as the tool wrote it. It is not the turn's error.
          if (toolErrors.has(error)) return rawErrorText(error);
          // The turn's own error: masked text to the client, raw text kept for
          // the thread record below.
          rawStreamError ??= rawErrorText(error);
          runRecord.errorClass = classifyFailure(error);
          return getHarnessErrorMessage(error);
        },
        // Token usage, attached to the assistant message so the composer's
        // context ring has a real number instead of an estimate. Every engine
        // funnels through here and the `HarnessV1` protocol carries the same
        // two parts, so this covers all three without per-engine wiring.
        //
        // `usage` is deliberately the *last* step's, not the sum: a step's
        // `inputTokens` is the prompt it sent, which is what "how full is the
        // context" means, while a sum over steps double-counts the history.
        // The reader merges each metadata object into the message, so a later
        // step simply overwrites the earlier one's numbers.
        //
        // `totalUsage` is the running sum of the steps until the turn's own
        // `finish` replaces it with the engine's figure — unless that figure
        // counts nothing, which would wipe out a sum that did.
        messageMetadata: ({ part }): ThreadMessageMetadata | undefined => {
          if (part.type === "finish-step") {
            openCodeInputTokensIncludeCache ||= part.usage.raw?.vgentInputTokensIncludeCache === true;
            const step = toUsageInfo(part.usage, thread.engine);
            if (!counted(step)) return { usage: step };
            turnUsage = turnUsage == null ? step : addUsageInfo(turnUsage, step);
            return { usage: step, totalUsage: turnUsage };
          }
          if (part.type === "finish") {
            const total = toUsageInfo(part.totalUsage, thread.engine, openCodeInputTokensIncludeCache || part.totalUsage.raw?.vgentInputTokensIncludeCache === true);
            return counted(total) || turnUsage == null ? { totalUsage: total } : { totalUsage: turnUsage };
          }
          return undefined;
        },
      });

      const streamReader = uiStream.getReader();
      for (;;) {
        const { done, value } = await streamReader.read();
        if (done) break;
        // An `error` part inside an otherwise well-formed stream still means the
        // turn failed; without this the thread would settle as a clean `idle`.
        if (value.type === "error") streamError ??= value.errorText;
        run.hub.publish(withChunkInput(value));
      }
      run.hub.close();
      await reader;

      const outcome = runner.outcome?.();
      const derived = deriveStatus(assistant);
      const incomplete = derived === "idle" && outcome != null && outcome.stopReason !== "response";
      const status = streamError != null ? "error" : incomplete ? "interrupted" : derived;
      Object.assign(runRecord, outcome ?? { steps, ...(finishReason ? { finishReason } : {}) }, {
        endedAt: new Date().toISOString(),
        stopReason: streamError
          ? "error"
          : park
            ? "waiting"
            : derived === "awaiting-approval" || derived === "awaiting-input"
              ? derived
              : (outcome?.stopReason ?? (finishReason ? "response" : "unknown")),
      });
      const incompleteReason =
        outcome?.stopReason === "budget" ? "执行预算已用尽；请根据已保存的进展继续。" : "这一轮没有完整结束；请核实已执行操作后继续。";
      run.completedNormally = status === "idle";
      if (!run.stopped) reportTurn(thread.engine, status !== "error", assistant);
      park = !run.stopped && (status === "awaiting-approval" || status === "awaiting-input");
      // 后台命令 go before the task is written down as over, so that 空闲 means
      // nothing of the turn is still running — and before its changes are counted.
      // A turn that parks on the human keeps them.
      if (!park) await endTurnBackground();
      // A turn that is over has nothing left that could finish a half-streamed
      // call: either the engine re-issued it in a later step, or it never will
      // (a denied approval ends the turn on the spot). A parked turn keeps its
      // open parts — its step is still running inside the engine.
      const settled = park || run.stopped ? assistant : settleStreamingToolParts(assistant, seed?.dropped);

      // Whether this turn ends normally is decided inside the write lock, at the
      // instant of writing — never before it. Counting the diff shells out to git,
      // and a 停止 that lands in there (or while this write waits its turn) has
      // already written `interrupted`: a normal ending written on top of it would
      // put the task back to 空闲 and let the queue send its next message behind
      // the user's back.
      let ended = false;
      if (!run.stopped && owns()) {
        const stats = await measureChanges(thread);
        ended =
          (await writeRun(async () => {
            if (run.stopped) return false;
            // 计划回合的最终回复就是计划文档。Only a turn that really ended writes it:
            // one parked on a question is still mid-research, and an interrupted or
            // failed one has no plan to speak of.
            if (thread.mode === "plan" && status === "idle") await savePlanFrom(thread.id, settled);
            // Saving the plan awaits the disk, and 停止 can land in there too.
            if (run.stopped) return false;
            // A 停止 that cancelled the start waiting behind this turn left the turn
            // alone but holds the queue (see `queuePaused`).
            const recorded = status === "idle" && run.queuePaused === true ? "interrupted" : status;
            try {
              await threads.update(thread.id, {
                messages: withTurnEnd(
                  withAssistant(settled),
                  streamError != null
                    ? { status: "error", reason: rawStreamError ?? streamError }
                    : incomplete
                      ? { status: "interrupted", reason: incompleteReason }
                      : undefined,
                ),
                status: recorded,
                error: streamError != null ? (rawStreamError ?? streamError) : incomplete ? incompleteReason : undefined,
                ...(stats != null ? { changeStats: stats } : {}),
                // 未读: the turn ended on its own, so whoever sent it has not seen
                // this yet. The client clears it when the task is really on screen.
                ...(marksUnread(recorded) ? { unread: true } : {}),
              });
            } catch (error) {
              // Never let a failed final write leave the thread stuck `running`.
              log.error(`保存线程 ${thread.id} 的最终状态失败`, error);
              park = false;
              await threads
                .update(thread.id, { status: "error", error: getHarnessErrorMessage(error), unread: true })
                .catch((fallback) => log.error(`记录线程 ${thread.id} 的错误状态也失败`, fallback));
            }
            return true;
          })) === true;
      }
      // From here the turn's own ending is on disk; see `LiveRun.recorded`.
      if (ended) run.recorded = true;
      if (!ended) {
        // 停止: recorded even when the turn had produced nothing yet, or the
        // question would sit in the log as if it had never been answered.
        // One that lands after the turn was already about to park on the human
        // leaves nobody to answer: the open calls are closed, as stopping a
        // parked turn does, and the engine is torn down rather than parked.
        //
        // Every call still open is closed, not only this stream's own (which
        // `hub.interrupt` saw): a turn that continues an answered approval
        // carries that call in from the message it continues, and stopped
        // before its result it would stay 「已批准」 for good — a call with no
        // result, which the model's provider refuses in every later request.
        park = false;
        Object.assign(runRecord, { endedAt: new Date().toISOString(), stopReason: run.interruptReason === RESTART_INTERRUPT_TEXT ? "unknown" : "cancelled" });
        await updateRun({
          messages: withTurnEnd(
            closePendingToolParts(withAssistant(settled), stoppedToolText(run)),
            { status: "interrupted", reason: run.interruptReason ?? STOP_INTERRUPT_TEXT },
          ),
        });
      }
    } catch (error) {
      park = false;
      await endTurnBackground();
      // The frozen turn is gone. That is not an engine failure to report as
      // one: the thread settles into the same interrupted shape a hard restart
      // leaves behind, with every pending call closed, so the client stops
      // offering to answer a turn nobody holds any more.
      const resumeFailed = error instanceof TurnResumeFailedError;
      Object.assign(runRecord, runner?.outcome?.() ?? {}, {
        endedAt: new Date().toISOString(),
        stopReason: run.stopped ? (run.interruptReason === RESTART_INTERRUPT_TEXT ? "unknown" : "cancelled") : resumeFailed ? "unknown" : "error",
        errorClass: classifyFailure(error),
      });
      if (resumeFailed) await writeRun(() => clearContinueFrom(thread.id));
      if (!run.stopped && !resumeFailed) reportTurn(thread.engine, false, assistant);
      const message = error instanceof VgentServerError ? error.message : getHarnessErrorMessage(error);
      // The masked `message` above is what the client sees; the thread record
      // keeps the raw text for debugging (see `rawErrorText`).
      const rawMessage = error instanceof VgentServerError ? error.message : rawErrorText(error);
      log.error(`线程 ${thread.id} 运行失败: ${message}`);
      // A failure before or during the turn reaches the client as an `error`
      // chunk; `useChat` surfaces it instead of ending on a silent close.
      run.hub.publish({ type: "error", errorText: message });
      run.hub.interrupt(run.stopped ? (run.interruptReason ?? STOP_INTERRUPT_TEXT) : message);
      run.hub.close();
      await reader.catch(() => {});
      // Like the normal ending, built inside the write lock: a 停止 that lands
      // while this write waits behind another must not be turned into `error`.
      await writeRun(() => {
        if (run.stopped) runRecord.stopReason = run.interruptReason === RESTART_INTERRUPT_TEXT ? "unknown" : "cancelled";
        return threads.update(thread.id, {
          messages: withTurnEnd(
            resumeFailed
              ? closePendingToolParts(withAssistant(assistant), RESUME_FAILED_TEXT)
              : // Stopped or failed, nothing waits on this turn any more: no call is left open (see the stop above).
                closePendingToolParts(
                  withAssistant(run.stopped ? assistant : settleStreamingToolParts(assistant, seed?.dropped)),
                  run.stopped ? stoppedToolText(run) : rawMessage,
                ),
            run.stopped
              ? { status: "interrupted", reason: run.interruptReason ?? STOP_INTERRUPT_TEXT }
              : resumeFailed
                ? { status: "interrupted", reason: RESUME_FAILED_TEXT }
                : { status: "error", reason: rawMessage },
          ),
          status: run.stopped || resumeFailed ? "interrupted" : "error",
          ...(run.stopped ? {} : { error: rawMessage }),
        });
      }).catch((updateError) => log.error(`记录线程 ${thread.id} 的错误状态失败`, updateError));
    } finally {
      await Promise.allSettled([...run.steerCalls]);
      run.hub.close();
      // 停止 that landed while the turn was being written down as parked — its
      // final write was already in flight — leaves nobody to hold it: the engine
      // is torn down below rather than parked, and the calls it left open are
      // closed the way stopping a parked turn closes them (see `releaseParked`),
      // or the client keeps an approval card for a turn that no longer exists.
      const stoppedWhileParking = park && run.stopped;
      if (stoppedWhileParking) park = false;
      const parking = runner != null && !run.retired && park && !run.stopped && owns();
      // 后台命令: every way a turn can end comes through here — answered, failed,
      // stopped, interrupted — and only a turn that parks on the human is not
      // over. The endings above have done this already, before they wrote the
      // task's status; this is the one place none of them can get around (a 停止
      // that lands while the turn is being written down as parked, say). Before
      // the engine is put away and the end-of-turn snapshot taken, so nothing is
      // still writing files under either.
      if (!parking) await endTurnBackground();
      if (runner != null && !run.retired) {
        if (parking) {
          // Alive on purpose, and no harness file is written: `<id>.harness.json`
          // must keep the last *finished* turn's state.
          parked.set(thread.id, { runner, hooks: hookBinding, stateless: factory.statelessTurns === true });
        } else {
          // `finish()` persists resume state, which only a runtime with no turn
          // in flight can produce; anything else is torn down and the previous
          // file is kept.
          const engine = runner;
          const cleanup = (engine.hasUnfinishedTurn() ? engine.destroy() : engine.finish()).catch((error) =>
            log.warn(`结束引擎失败 (thread ${thread.id})`, error),
          );
          finishing.set(thread.id, cleanup);
          await cleanup;
          if (finishing.get(thread.id) === cleanup) finishing.delete(thread.id);
        }
      }
      if (stoppedWhileParking) {
        await writeRun(async () => {
          const record = await threads.get(thread.id);
          if (record != null) await threads.update(thread.id, { messages: closePendingToolParts(record.messages, stoppedToolText(run)) });
        }).catch((error) => log.warn(`关闭线程 ${thread.id} 悬着的调用失败`, error));
      }
      if (!park) await writeRun(async () => {
        await options.queue?.settleSteers(thread.id,
          [...new Set([...run.acceptedSteers, ...durableSteers.keys()])], !run.completedNormally || run.stopped);
      }).catch(error => log.warn(`清理引导状态失败 (thread ${thread.id})`, error));
      // 回合结束后的快照, once the engine really is down and can write no more.
      // A parked turn is not over — its own continuation takes the snapshot when
      // it ends — so it is the one case with nothing to record yet.
      if (!park && owns()) await writeRun(() => snapshotTurnEnd(thread.id))
        .catch(error => log.warn(`保存回合结束快照失败 (thread ${thread.id})`, error));
      // 排队: the slot is free and the engine is put away, so the thread can
      // take its next queued message. `dispatchQueue` re-reads the record and
      // only acts on a clean `idle`, so a parked, stopped or failed turn here
      // simply leaves the queue where it is. A stop aimed at the start waiting
      // behind this turn holds it too (see `queuePaused`).
      delete run.runner;
      if (runs.get(thread.id) === run) runs.delete(thread.id);
      if (owns() && run.queuePaused !== true) scheduleDispatch(thread.id);
    }
  };

  return runTurn;
}
