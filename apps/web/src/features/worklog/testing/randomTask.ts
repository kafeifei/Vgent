import type { UIMessage } from "ai";
import type { QueuedMessageSummary } from "@/lib/types";

type Part = UIMessage["parts"][number];
type Loose = Record<string, unknown>;

const part = (value: Loose): Part => value as unknown as Part;

/** A small seeded generator (mulberry32): the same seed walks the same task. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const COMMANDS = ["cat src/a.ts", "rg -n title src | head", "ls -la", "pnpm test", "node -e 'console.log(1)'", "git status --short", "cd /repo && sed -n 1,20p a.ts"];
const FILES = ["src/a.ts", "docs/plan.md", "art/pelican.svg", "art/logo.svg"];

/**
 * A task that does random things, one at a time, published the way
 * `@ai-sdk/react` publishes a chat: finished messages keep their identity, the
 * running one is edited in place and handed out as a fresh shallow copy part
 * by part — and, on its first write, as the working object itself. Everything
 * the log has a row or a rule for can happen: text and thoughts arriving in
 * deltas, calls starting, finishing and failing (anywhere in the turn, not
 * only at its end), approvals and questions asked and answered, 插话 queued,
 * received and applied, compaction marks, a call issued twice, a step taken
 * back, a turn finishing or being cut short, the next one starting, and the
 * whole history being read again from the server.
 */
export class RandomTask {
  messages: UIMessage[] = [];
  queue: QueuedMessageSummary[] = [];
  live = false;
  /** What the last step did, for a failing test to say. */
  did = "nothing yet";

  private working: UIMessage | undefined;
  private ids = 0;

  constructor(private readonly random: () => number) {
    this.startTurn();
  }

  private pick<T>(values: readonly T[]): T {
    return values[Math.floor(this.random() * values.length)]!;
  }

  private id(prefix: string): string {
    this.ids += 1;
    return `${prefix}${this.ids}`;
  }

  /** The list as `replaceMessage` leaves it. */
  private publish(): void {
    const working = this.working;
    if (working == null) return;
    const snapshot: UIMessage = { ...working, parts: working.parts.map((value) => ({ ...value })) };
    if ("metadata" in working && typeof working.metadata === "object" && working.metadata !== null) snapshot.metadata = { ...working.metadata };
    this.messages = [...this.messages.slice(0, -1), snapshot];
  }

  private startTurn(): void {
    const user: UIMessage = { id: this.id("u"), role: "user", parts: [part({ type: "text", text: `目标 ${this.ids}` })] };
    this.working = { id: this.id("a"), role: "assistant", parts: [] };
    // `pushMessage`: the working object itself goes into the list, and is edited in place from here on.
    this.messages = [...this.messages, user, this.working];
    this.live = true;
    this.did = "started a turn";
  }

  private tools(test: (value: Loose) => boolean): Loose[] {
    return (this.working?.parts ?? []).filter((value) => {
      const loose = value as unknown as Loose;
      return typeof loose.toolCallId === "string" && test(loose);
    }) as unknown as Loose[];
  }

  private stepLive(): void {
    const parts = this.working!.parts;
    const last = parts.at(-1) as unknown as Loose | undefined;
    const roll = this.random();
    if (roll < 0.16) {
      if (last?.type === "text" && last.state === "streaming") last.text = `${last.text as string}续写`;
      else parts.push(part({ type: "text", text: this.pick(["", " ", "正在看 `art/pelican.svg`。", "改好了，见 [计划](docs/plan.md)。"]), state: "streaming" }));
      this.did = "text delta";
    } else if (roll < 0.22) {
      const open = parts.filter((value) => (value.type === "text" || value.type === "reasoning") && value.state === "streaming") as unknown as Loose[];
      if (open.length > 0) this.pick(open).state = "done";
      this.did = "ended a text or a thought";
    } else if (roll < 0.34) {
      if (last?.type === "reasoning" && last.state === "streaming") last.text = `${last.text as string}再想想。`;
      else parts.push(part({ type: "reasoning", text: this.pick(["", "先看看。"]), state: "streaming" }));
      this.did = "reasoning delta";
    } else if (roll < 0.52) {
      const kind = this.random();
      const toolCallId = this.id("c");
      if (kind < 0.5) parts.push(part({ type: "dynamic-tool", toolName: "Bash", toolCallId, state: "input-streaming", input: undefined }));
      else if (kind < 0.7) parts.push(part({ type: "tool-Read", toolCallId, state: "input-available", input: { file_path: this.pick(FILES) } }));
      else if (kind < 0.85) parts.push(part({ type: "tool-Write", toolCallId, state: "input-available", input: { file_path: this.pick(FILES), content: `<svg>${toolCallId}</svg>` } }));
      else if (kind < 0.93) parts.push(part({ type: "tool-Edit", toolCallId, state: "input-available", input: { file_path: this.pick(FILES), old_string: "<svg>", new_string: "<svg><g/>" } }));
      else parts.push(part({ type: "tool-askUserQuestions", toolCallId, state: "input-available", input: { questions: [{ id: "q", header: "问", question: "怎么改？", options: [{ id: "a", label: "甲" }] }] } }));
      if (this.random() < 0.3) parts.push(part({ type: "step-start" }));
      this.did = "started a call";
    } else if (roll < 0.74) {
      // Any call still going, wherever it sits in the turn.
      const going = this.tools((value) => value.state === "input-streaming" || value.state === "input-available" || value.state === "approval-responded" || (value.state === "output-available" && value.preliminary === true));
      if (going.length === 0) return this.stepLive();
      const call = this.pick(going);
      const move = this.random();
      if (call.state === "input-streaming") {
        call.state = "input-available";
        call.input = { command: this.pick(COMMANDS), ...(this.random() < 0.2 ? { description: "跑一下" } : {}) };
      } else if (move < 0.3 && call.state === "input-available" && call.toolName === "Bash") {
        call.state = "approval-requested";
        call.approval = { id: this.id("ap") };
      } else if (move < 0.4) {
        call.state = "output-error";
        call.errorText = "失败了";
      } else if (move < 0.5 && call.preliminary !== true) {
        call.state = "output-available";
        call.preliminary = true;
        call.output = { stdout: "…" };
      } else {
        call.state = "output-available";
        call.preliminary = undefined;
        call.output = { stdout: "ok", exitCode: this.random() < 0.2 ? 1 : 0, diff: "--- a\n+++ b\n-1\n+2\n" };
      }
      this.did = `moved call ${String(call.toolCallId)} to ${String(call.state)}`;
    } else if (roll < 0.79) {
      const asked = this.tools((value) => value.state === "approval-requested");
      if (asked.length === 0) return this.stepLive();
      const call = this.pick(asked);
      const approved = this.random() < 0.7;
      // `addToolApprovalResponse` replaces the part rather than editing it.
      const at = parts.indexOf(call as unknown as Part);
      parts[at] = part({ ...call, state: approved ? "approval-responded" : "output-denied", approval: { ...(call.approval as Loose), approved } });
      this.did = "answered an approval";
    } else if (roll < 0.84) {
      const item: QueuedMessageSummary = { id: this.id("s"), text: `插话 ${this.ids}`, createdAt: "2026-01-01T00:00:00.000Z", mode: this.random() < 0.8 ? "steer" : "queue" };
      this.queue = [...this.queue, item];
      this.did = "queued a 插话";
    } else if (roll < 0.9) {
      const waiting = this.queue.filter((item) => item.mode === "steer");
      if (waiting.length === 0) return this.stepLive();
      const item = this.pick(waiting);
      const received = parts.some((value) => value.type === "data-steer" && (value as unknown as { data: Loose }).data.messageId === item.id);
      if (!received) {
        // Older builds named the receipt differently; both shapes are in real histories.
        parts.push(part(this.random() < 0.8
          ? { type: "data-steer", id: item.id, data: { text: item.text, messageId: item.id, receipt: true } }
          : { type: "data-steer", data: { text: item.text, id: `old-${item.id}` } }));
        this.queue = this.queue.map((entry) => (entry.id === item.id ? { ...entry, accepted: true, delivering: this.random() < 0.3 } : entry));
        this.did = "received a 插话";
      } else if (item.applied !== true) {
        this.queue = this.queue.map((entry) => (entry.id === item.id ? { ...entry, applied: true, delivering: false } : entry));
        this.did = "applied a 插话";
      } else {
        this.queue = this.queue.filter((entry) => entry.id !== item.id);
        this.did = "dropped an applied 插话 from the queue";
      }
    } else if (roll < 0.92) {
      parts.push(part({ type: "data-compaction", data: { trigger: this.pick(["manual", "auto"]), tokensBefore: 180000, tokensAfter: 24000 } }));
      this.did = "compaction mark";
    } else if (roll < 0.95) {
      // A call issued again after a pause: a second part with the same id.
      const calls = this.tools(() => true);
      if (calls.length === 0) return this.stepLive();
      const call = this.pick(calls);
      parts.push(part({ ...call, state: "input-available", output: undefined, preliminary: undefined, approval: undefined }));
      this.did = "issued a call again";
    } else if (roll < 0.97) {
      // `reset-step`: the step's parts are taken back.
      parts.splice(Math.max(0, parts.length - 1 - Math.floor(this.random() * 3)));
      this.did = "took a step back";
    } else {
      const working = this.working!;
      working.metadata = { ...(working.metadata as Loose | undefined), usage: { inputTokens: Math.floor(this.random() * 100000) } };
      this.did = "message metadata";
    }
    this.publish();
  }

  /** One thing happens. */
  step(): void {
    const roll = this.random();
    if (!this.live) {
      if (roll < 0.25) {
        // `refreshIfStale`: the history is read again, every object new.
        this.messages = JSON.parse(JSON.stringify(this.messages)) as UIMessage[];
        this.working = undefined;
        this.did = "read the history again";
      } else if (roll < 0.35 && this.queue.length > 0) {
        this.queue = this.queue.slice(1);
        this.did = "dropped a queued item";
      } else this.startTurn();
      return;
    }
    if (roll < 0.03) {
      // The turn is over. Sometimes it was cut short, which the user message is told.
      this.live = false;
      if (this.random() < 0.4) {
        const at = this.messages.findLastIndex((message) => message.role === "user");
        const user = this.messages[at]!;
        const turnEnd = this.random() < 0.5 ? { status: "interrupted", reason: "已由你停止" } : { status: "error", reason: "连接中断" };
        this.messages = this.messages.map((message, index) => (index === at ? { ...user, metadata: { turnEnd } } : message));
      }
      this.did = "ended the turn";
      return;
    }
    if (roll < 0.045) {
      // A 插话 that became a message of its own: its receipt in the turn before is no longer shown.
      const steer = this.queue.find((item) => item.mode === "steer");
      if (steer != null) {
        this.queue = this.queue.filter((item) => item.id !== steer.id);
        this.publish();
        this.messages = [...this.messages, { id: steer.id, role: "user", parts: [part({ type: "text", text: steer.text })] }];
        this.working = { id: this.id("a"), role: "assistant", parts: [] };
        this.messages = [...this.messages, this.working];
        this.did = "promoted a 插话 to a turn";
        return;
      }
    }
    this.stepLive();
  }
}
