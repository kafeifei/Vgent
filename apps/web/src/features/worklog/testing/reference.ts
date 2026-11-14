import { isToolUIPart, type UIMessage } from "ai";
import { previewKindOf } from "@/lib/preview";
import type { QueuedMessageSummary } from "@/lib/types";
import type { ProcessSection } from "../activity";
import { describeTool, hasToolFailure, isToolStreaming } from "../toolMeta";
import { isOpenApproval, isOpenQuestion, turnEndOf, type Block, type CompactionData, type Turn } from "../turns";

/**
 * The log's derivations as they were before they learned to keep what a frame
 * did not change: each reads its whole input and builds everything anew. They
 * are what the incremental versions are checked against — whatever happened
 * to the task, and in whatever order, the two must say the same thing.
 */

function compactionOf(part: UIMessage["parts"][number]): CompactionData | undefined {
  if (part.type !== "data-compaction") return undefined;
  const data = (part as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return undefined;
  const { trigger, tokensBefore, tokensAfter } = data as { trigger?: unknown; tokensBefore?: unknown; tokensAfter?: unknown };
  return {
    trigger: trigger === "manual" ? "manual" : "auto",
    ...(typeof tokensBefore === "number" ? { tokensBefore } : {}),
    ...(typeof tokensAfter === "number" ? { tokensAfter } : {}),
  };
}

/** The server's `data-steer` part (see `steer.ts` there): a user message taken into a running turn. */
function steerTextOf(part: UIMessage["parts"][number]): string | undefined {
  if (part.type !== "data-steer") return undefined;
  const data = (part as { data?: unknown }).data;
  const text = typeof data === "object" && data !== null ? (data as { text?: unknown }).text : undefined;
  return typeof text === "string" ? text : undefined;
}

function blocksOf(message: UIMessage): Block[] {
  const blocks: Block[] = [];
  // Where each `toolCallId` appears last. Worked out once: this runs for the
  // whole message on every streamed frame, and a turn can hold thousands of calls.
  const lastOf = new Map<string, number>();
  message.parts.forEach((part, index) => {
    if (isToolUIPart(part)) lastOf.set(part.toolCallId, index);
  });
  message.parts.forEach((part, index) => {
    const key = `${message.id}:${index}`;
    const steer = steerTextOf(part);
    const compaction = compactionOf(part);
    if (steer != null) {
      const data = (part as { id?: string; data?: { messageId?: string } });
      const messageId = data.data?.messageId ?? data.id;
      blocks.push({ kind: "steer", key, text: steer, ...(messageId ? { messageId } : {}), ...(data.data?.messageId == null ? { legacy: true } : {}) });
    }
    else if (compaction != null) blocks.push({ kind: "compaction", key, data: compaction });
    // Blank text is not a reply: some models open a step with a lone space, and
    // one that ends there has said nothing (the turn's `answered` covers that).
    else if (part.type === "text") {
      if (part.text.trim() !== "") blocks.push({ kind: "text", key, part });
    }
    // A reasoning part with no text is what an engine sends when the model
    // reasoned but did not summarize it — the ChatGPT/Codex backend encrypts
    // its reasoning, so every turn carries one unless a summary was asked for.
    // An empty「思考」box says nothing, so it is dropped; the part reappears on
    // its own as soon as deltas start landing in it.
    else if (part.type === "reasoning") {
      if (part.text.trim() !== "") blocks.push({ kind: "reasoning", key, part });
    }
    else if (isToolUIPart(part)) {
      // A call the engine re-issues after an approval pause arrives as a second
      // part with the same id — the SDK only reconciles `tool-input-start`
      // inside the current step — and the stale one is stuck `input-streaming`
      // forever. Only the last part of a `toolCallId` is the real one.
      if (lastOf.get(part.toolCallId) === index) blocks.push({ kind: "tool", key, part });
    }
  });
  return blocks;
}

/** `buildTurns`, reading the whole list from scratch. */
export function referenceTurns(messages: readonly UIMessage[], queue: readonly QueuedMessageSummary[] = [], live = false): Turn[] {
  const turns: Turn[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      turns.push({ key: message.id, user: message, blocks: [], answered: false });
      continue;
    }
    if (message.role !== "assistant") continue;
    let turn = turns.at(-1);
    if (turn == null) {
      turn = { key: `head-${message.id}`, blocks: [], answered: false };
      turns.push(turn);
    }
    turn.answered = true;
    const ended = turn.user != null && turnEndOf(turn.user) != null;
    turn.blocks.push(...blocksOf(message).map((block): Block => {
      // Recovery can leave preliminary outputs on disk. Keep those bytes for
      // inspection; only the display projection loses its stale running state.
      if (ended && block.kind === "tool" && isToolStreaming(block.part)) {
        return { ...block, part: { ...block.part, interrupted: true as const } };
      }
      if (ended && block.kind === "reasoning" && block.part.state === "streaming") {
        return { ...block, part: { ...block.part, state: "done" } };
      }
      return block;
    }));
  }
  const unmatched = new Map(queue.filter(item => item.mode === "steer").map(item => [item.id, item]));
  const userIds = new Set(messages.filter(message => message.role === "user").map(message => message.id));
  for (const turn of [...turns].reverse()) {
    turn.blocks = turn.blocks.filter(block => block.kind !== "steer" || !block.messageId || !userIds.has(block.messageId));
    for (const block of [...turn.blocks].reverse()) {
      if (block.kind !== "steer") continue;
      // Older builds assigned a different data-part id. Match those receipts once.
      const item = (block.messageId ? unmatched.get(block.messageId) : undefined)
        ?? (block.legacy ? [...unmatched.values()].find(item => item.text === block.text) : undefined);
      if (!item) continue;
      unmatched.delete(item.id);
      Object.assign(block, { messageId: item.id, pending: !item.applied, busy: !!(item.delivering || item.promoting || item.claimed), interrupt: live });
    }
  }
  for (const item of unmatched.values()) {
    if (userIds.has(item.id)) continue;
    let turn = turns.at(-1);
    if (!turn) { turn = { key: `pending-${item.id}`, blocks: [], answered: false }; turns.push(turn); }
    turn.blocks.push({ kind: "steer", key: item.id, messageId: item.id, text: item.text,
      pending: !item.applied, busy: !!(item.delivering || item.promoting || item.claimed), interrupt: live });
  }
  return turns;
}

/** `processSectionsOf`, folding the whole list from scratch. */
export function referenceSections(blocks: readonly Block[]): ProcessSection[] {
  const sections: ProcessSection[] = [];
  for (const block of blocks) {
    if (block.kind === "text") {
      sections.push({ kind: "text", key: block.key, block });
    } else if (block.kind === "steer") {
      sections.push({ kind: "steer", key: block.key, block });
    } else if (block.kind === "tool" && (hasToolFailure(block.part) || isOpenApproval(block.part) || isOpenQuestion(block.part))) {
      sections.push({ kind: "attention", key: block.key, block });
    } else {
      const previous = sections.at(-1);
      if (previous?.kind === "activity") previous.blocks.push(block);
      else sections.push({ kind: "activity", key: block.key, blocks: [block] });
    }
  }
  return sections;
}

const field = (input: Record<string, unknown>, name: string): string | undefined => (typeof input[name] === "string" ? (input[name] as string) : undefined);

/** One `edit` applied to text the way the tool applied it; `undefined` when it does not fit, i.e. we lost track of the file. */
function applyEdit(text: string, edit: Record<string, unknown>): string | undefined {
  const from = field(edit, "old_string");
  const to = field(edit, "new_string");
  if (from == null || to == null || !text.includes(from)) return undefined;
  return edit.replace_all === true ? text.split(from).join(to) : text.replace(from, () => to);
}

/** `writtenDrawings`, replaying every call of the turn. */
function wholeTurnDrawings(blocks: readonly Block[], before?: ReadonlyMap<string, string>): Map<string, string> {
  const drawings = new Map<string, string>(before);
  for (const block of blocks) {
    if (block.kind !== "tool" || block.part.state !== "output-available") continue;
    const display = describeTool(block.part);
    const file = display.file;
    if (file == null || previewKindOf(file) !== "svg") continue;
    const input = (typeof block.part.input === "object" && block.part.input !== null ? block.part.input : {}) as Record<string, unknown>;
    if (display.kind === "write") {
      const content = field(input, "content");
      if (content != null) drawings.set(file, content);
      else drawings.delete(file);
    } else if (display.kind === "edit") {
      const before = drawings.get(file);
      if (before == null) continue;
      const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input];
      let after: string | undefined = before;
      for (const edit of edits) after = after == null ? undefined : applyEdit(after, edit);
      if (after == null) drawings.delete(file);
      else drawings.set(file, after);
    }
  }
  return drawings;
}

/** What every turn left in the SVGs the task writes, each turn starting from what the one before left. */
export function referenceDrawings(turns: readonly Turn[]): ReadonlyMap<string, string>[] {
  let held: ReadonlyMap<string, string> = new Map();
  return turns.map((turn) => (held = wholeTurnDrawings(turn.blocks, held)));
}
