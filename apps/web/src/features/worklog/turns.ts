import { getToolName, isToolUIPart, type UIMessage } from "ai";
import type { QueuedMessageSummary, ThreadMessageMetadata } from "@/lib/types";
import { sameItems } from "./runs";
import { isToolStreaming, type ToolPart } from "./toolMeta";

export type TextPart = Extract<UIMessage["parts"][number], { type: "text" }>;
export type ReasoningPart = Extract<UIMessage["parts"][number], { type: "reasoning" }>;

export type Block =
  | { kind: "reasoning"; key: string; part: ReasoningPart }
  | { kind: "text"; key: string; part: TextPart }
  | { kind: "tool"; key: string; part: ToolPart }
  /** 插话: what the user said while this turn was running, at the point it went in. */
  | { kind: "steer"; key: string; text: string; messageId?: string; pending?: boolean; legacy?: boolean; busy?: boolean; interrupt?: boolean }
  /** 压缩: the runtime compacted its context here (see `compaction.ts` on the server). */
  | { kind: "compaction"; key: string; data: CompactionData };

export interface CompactionData {
  trigger: "manual" | "auto";
  tokensBefore?: number;
  tokensAfter?: number;
}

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

/** One user message and everything the assistant did in answer to it. */
export interface Turn {
  key: string;
  user?: UIMessage;
  blocks: Block[];
  /** An assistant message exists for this turn — with no blocks, the model answered with nothing. */
  answered: boolean;
}

/** How this user message's turn ended, when it failed or was cut short; absent for a normal finish. */
export const turnEndOf = (message: UIMessage): ThreadMessageMetadata["turnEnd"] =>
  (message.metadata as ThreadMessageMetadata | undefined)?.turnEnd;

/** The anchor ids the right-pane queue scrolls to. */
export const approvalAnchor = (toolCallId: string): string => `approval-${toolCallId}`;
export const questionAnchor = (toolCallId: string): string => `question-${toolCallId}`;

/** True for the `askUserQuestions` call the human still has to answer. */
export const isOpenQuestion = (part: ToolPart): boolean =>
  getToolName(part) === "askUserQuestions" && part.state === "input-available";

export const isOpenApproval = (part: ToolPart): boolean => part.state === "approval-requested";

type Part = UIMessage["parts"][number];

const toolIdOf = (part: Part | undefined): string | undefined => (part != null && isToolUIPart(part) ? part.toolCallId : undefined);

/**
 * The block one part is drawn as, or nothing. `current` is false for a tool
 * part that a later part of the same call replaced; `ended` is the turn having
 * failed or been cut short, where a call still waiting was interrupted.
 */
function blockOf(messageId: string, part: Part, index: number, current: boolean, ended: boolean): Block | undefined {
  const key = `${messageId}:${index}`;
  const steer = steerTextOf(part);
  if (steer != null) {
    const data = (part as { id?: string; data?: { messageId?: string } });
    const id = data.data?.messageId ?? data.id;
    return { kind: "steer", key, text: steer, ...(id ? { messageId: id } : {}), ...(data.data?.messageId == null ? { legacy: true } : {}) };
  }
  const compaction = compactionOf(part);
  if (compaction != null) return { kind: "compaction", key, data: compaction };
  // Blank text is not a reply: some models open a step with a lone space, and
  // one that ends there has said nothing (the turn's `answered` covers that).
  if (part.type === "text") return /\S/.test(part.text) ? { kind: "text", key, part } : undefined;
  // A reasoning part with no text is what an engine sends when the model
  // reasoned but did not summarize it — the ChatGPT/Codex backend encrypts
  // its reasoning, so every turn carries one unless a summary was asked for.
  // An empty「思考」box says nothing, so it is dropped; the part reappears on
  // its own as soon as deltas start landing in it.
  if (part.type === "reasoning") {
    if (!/\S/.test(part.text)) return undefined;
    return { kind: "reasoning", key, part: ended && part.state === "streaming" ? { ...part, state: "done" } : part };
  }
  if (isToolUIPart(part)) {
    // A call the engine re-issues after an approval pause arrives as a second
    // part with the same id — the SDK only reconciles `tool-input-start`
    // inside the current step — and the stale one is stuck `input-streaming`
    // forever. Only the last part of a `toolCallId` is the real one.
    if (!current) return undefined;
    // Recovery can leave preliminary outputs on disk. Keep those bytes for
    // inspection; only the display projection loses its stale running state.
    return { kind: "tool", key, part: ended && isToolStreaming(part) ? { ...part, interrupted: true as const } : part };
  }
  return undefined;
}

/** The blocks of one assistant message, with what they were built from, so the next build keeps what did not move. */
interface MessageBlocks {
  message: UIMessage;
  ended: boolean;
  parts: readonly Part[];
  /** Where each `toolCallId` appears last. */
  lastOf: Map<string, number>;
  /** The block of each part, by the part's index. */
  byPart: (Block | undefined)[];
  blocks: Block[];
  /** Some block is a 插话: the turn has to go through the queue matching. */
  steers: boolean;
}

/**
 * A message's blocks, reusing `held` — the blocks built for it last time —
 * wherever a part is still the object it was. A streaming turn then costs a
 * walk over its parts to see which moved, and a block only for those.
 */
function blocksOf(message: UIMessage, ended: boolean, held: MessageBlocks | undefined): MessageBlocks {
  if (held != null && held.message === message && held.ended === ended) return held;
  const parts = message.parts;
  const before = held != null && held.message.id === message.id && held.ended === ended && held.parts.length <= parts.length ? held : undefined;
  // Calls are current or replaced by position alone, so that is kept up from
  // the parts that moved: a call added at the end takes over from an earlier
  // part with its id, and anything stranger starts over.
  let lastOf = before?.lastOf;
  const replaced = new Set<number>();
  if (before != null && lastOf != null) {
    for (let index = 0; index < parts.length; index += 1) {
      const was = before.parts[index];
      if (parts[index] === was) continue;
      const id = toolIdOf(parts[index]);
      if (id === toolIdOf(was)) continue;
      if (was != null || id == null) {
        lastOf = undefined;
        break;
      }
      // `held` keeps its own map: it may be built from again.
      if (lastOf === before.lastOf) lastOf = new Map(lastOf);
      const earlier = lastOf.get(id);
      if (earlier != null) replaced.add(earlier);
      lastOf.set(id, index);
    }
  }
  const kept = lastOf == null ? undefined : before;
  if (lastOf == null) {
    lastOf = new Map<string, number>();
    for (let index = 0; index < parts.length; index += 1) {
      const id = toolIdOf(parts[index]);
      if (id != null) lastOf.set(id, index);
    }
  }
  const byPart = new Array<Block | undefined>(parts.length);
  const blocks: Block[] = [];
  let steers = false;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    let block: Block | undefined;
    if (kept != null && kept.parts[index] === part && !replaced.has(index)) block = kept.byPart[index];
    else {
      const id = toolIdOf(part);
      block = blockOf(message.id, part, index, id == null || lastOf.get(id) === index, ended);
    }
    byPart[index] = block;
    if (block == null) continue;
    blocks.push(block);
    if (block.kind === "steer") steers = true;
  }
  return { message, ended, parts, lastOf, byPart, blocks: held != null && sameItems(held.blocks, blocks) ? held.blocks : blocks, steers };
}

const NO_BLOCKS: Block[] = [];
const NO_QUEUE: readonly QueuedMessageSummary[] = [];

/** A turn as the messages alone give it, before the queue has had its say about the 插话 in it. */
interface Draft {
  key: string;
  user?: UIMessage;
  answered: boolean;
  sources: Block[][];
  steers: boolean;
}

/** Every field of one 插话 block the same. */
const sameSteer = (a: Block, b: Block): boolean => {
  if (a.kind !== "steer" || b.kind !== "steer") return false;
  return a.key === b.key && a.text === b.text && a.messageId === b.messageId && a.pending === b.pending
    && a.legacy === b.legacy && a.busy === b.busy && a.interrupt === b.interrupt;
};

/**
 * `buildTurns` that remembers its last answer and gives back what it can of
 * it: a turn none of whose messages moved is the object it was, and so is
 * every block whose part did not change. The list is read the same way a
 * fresh `buildTurns` reads it — the two always agree on what is in a turn —
 * so identity is the only thing this adds: it is what lets the log skip the
 * turns and rows a streamed frame did not touch.
 *
 * Give it messages whose own identity means something (`useStableMessages`);
 * with a list that is new all the way down it still answers right, and
 * reuses nothing.
 */
export function createTurnBuilder(): (messages: readonly UIMessage[], queue?: readonly QueuedMessageSummary[], live?: boolean) => Turn[] {
  let byMessage = new Map<string, MessageBlocks>();
  let joined = new Map<string, { sources: Block[][]; blocks: Block[] }>();
  let byKey = new Map<string, Turn>();
  let last: { messages: readonly UIMessage[]; queue: readonly QueuedMessageSummary[]; live: boolean; turns: Turn[] } | undefined;

  return (messages, queue = NO_QUEUE, live = false) => {
    if (last != null && last.messages === messages && last.queue === queue && last.live === live) return last.turns;

    const drafts: Draft[] = [];
    const nextByMessage = new Map<string, MessageBlocks>();
    for (const message of messages) {
      if (message.role === "user") {
        drafts.push({ key: message.id, user: message, answered: false, sources: [], steers: false });
        continue;
      }
      if (message.role !== "assistant") continue;
      let draft = drafts.at(-1);
      if (draft == null) {
        draft = { key: `head-${message.id}`, answered: false, sources: [], steers: false };
        drafts.push(draft);
      }
      draft.answered = true;
      const ended = draft.user != null && turnEndOf(draft.user) != null;
      const built = blocksOf(message, ended, byMessage.get(message.id));
      nextByMessage.set(message.id, built);
      draft.sources.push(built.blocks);
      if (built.steers) draft.steers = true;
    }
    byMessage = nextByMessage;

    // A turn is nearly always one assistant message, whose blocks are then the turn's as they stand.
    const nextJoined = new Map<string, { sources: Block[][]; blocks: Block[] }>();
    const lists = drafts.map((draft): Block[] => {
      if (draft.sources.length === 0) return NO_BLOCKS;
      if (draft.sources.length === 1) return draft.sources[0]!;
      const known = joined.get(draft.key);
      const entry = known != null && sameItems(known.sources, draft.sources) ? known : { sources: draft.sources, blocks: draft.sources.flat() };
      nextJoined.set(draft.key, entry);
      return entry.blocks;
    });
    joined = nextJoined;

    // 插话: a receipt in the log is matched with its item in the queue, newest
    // first, and whatever the queue still holds unmatched goes under the last turn.
    const steering = queue.filter((item) => item.mode === "steer");
    if (steering.length > 0 || drafts.some((draft) => draft.steers)) {
      const unmatched = new Map(steering.map((item) => [item.id, item]));
      const userIds = new Set(messages.filter((message) => message.role === "user").map((message) => message.id));
      for (let at = drafts.length - 1; at >= 0; at -= 1) {
        if (!drafts[at]!.steers) continue;
        const blocks = lists[at]!.filter((block) => block.kind !== "steer" || !block.messageId || !userIds.has(block.messageId));
        for (let index = blocks.length - 1; index >= 0; index -= 1) {
          const block = blocks[index]!;
          if (block.kind !== "steer") continue;
          // Older builds assigned a different data-part id. Match those receipts once.
          const item = (block.messageId ? unmatched.get(block.messageId) : undefined)
            ?? (block.legacy ? [...unmatched.values()].find((entry) => entry.text === block.text) : undefined);
          if (!item) continue;
          unmatched.delete(item.id);
          blocks[index] = { ...block, messageId: item.id, pending: !item.applied, busy: !!(item.delivering || item.promoting || item.claimed), interrupt: live };
        }
        lists[at] = blocks;
      }
      let appended = false;
      for (const item of unmatched.values()) {
        if (userIds.has(item.id)) continue;
        if (drafts.length === 0) {
          drafts.push({ key: `pending-${item.id}`, answered: false, sources: [], steers: true });
          lists.push([]);
          appended = true;
        } else if (!appended) {
          lists[lists.length - 1] = [...lists.at(-1)!];
          appended = true;
        }
        lists.at(-1)!.push({ kind: "steer", key: item.id, messageId: item.id, text: item.text,
          pending: !item.applied, busy: !!(item.delivering || item.promoting || item.claimed), interrupt: live });
      }
      if (appended) drafts.at(-1)!.steers = true;
    }

    const nextByKey = new Map<string, Turn>();
    const turns = drafts.map((draft, at): Turn => {
      const known = byKey.get(draft.key);
      let blocks = lists[at]!;
      // The queue's word on a 插话 is written onto a copy every time; one that says what it said is the block it was.
      if (draft.steers && known != null && blocks !== known.blocks) {
        const steers = new Map(known.blocks.flatMap((block): [string, Block][] => (block.kind === "steer" ? [[block.key, block]] : [])));
        blocks = blocks.map((block) => {
          const was = block.kind === "steer" ? steers.get(block.key) : undefined;
          return was != null && sameSteer(was, block) ? was : block;
        });
        if (sameItems(known.blocks, blocks)) blocks = known.blocks;
      }
      const turn = known != null && known.user === draft.user && known.blocks === blocks && known.answered === draft.answered
        ? known
        : { key: draft.key, ...(draft.user != null ? { user: draft.user } : {}), blocks, answered: draft.answered };
      nextByKey.set(draft.key, turn);
      return turn;
    });
    byKey = nextByKey;

    const kept = last != null && sameItems(last.turns, turns) ? last.turns : turns;
    last = { messages, queue, live, turns: kept };
    return kept;
  };
}

/**
 * Splits the flat message list into turns. Every user message opens one; the
 * assistant messages that follow it belong to that turn. A history that starts
 * with an assistant message (a resumed thread) gets a leading turn with no user
 * box.
 */
export function buildTurns(messages: readonly UIMessage[], queue: readonly QueuedMessageSummary[] = [], live = false): Turn[] {
  return createTurnBuilder()(messages, queue, live);
}
