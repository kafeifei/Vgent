import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { contextUsage } from "@/features/composer/contextUsage";
import { createMessageStabilizer } from "@/lib/stableMessages";
import { createSectionFolder, processSectionsOf } from "./activity";
import { createDrawingsLedger } from "./outputs";
import { createPendingQueue, pendingQueue } from "./queue";
import { RandomTask, seeded } from "./testing/randomTask";
import { StreamedMessages, bashPart, longTranscript, textPart } from "./testing/longTranscript";
import { referenceDrawings, referenceSections, referenceTurns } from "./testing/reference";
import { buildTurns, createTurnBuilder, type Block } from "./turns";

/**
 * The log's derivations keep what a frame did not change. These tests are the
 * other half of that bargain: whatever a task does, and in whatever order,
 * what they hand back is exactly what reading everything from scratch gives.
 */

const SEEDS = 60;
const STEPS = 90;

/** The characters `contextUsage` estimates from, counted the plain way. */
function plainEstimate(messages: readonly UIMessage[]): number {
  let chars = 0;
  for (const message of messages) {
    for (const part of message.parts as unknown as Record<string, unknown>[]) {
      if (part.type === "text" || part.type === "reasoning") chars += (part.text as string).length;
      else if (typeof part.toolCallId === "string") {
        if (part.input != null) chars += JSON.stringify(part.input).length;
        if (part.state === "output-available" && part.output != null) chars += JSON.stringify(part.output).length;
      }
    }
  }
  return Math.round(chars / 4);
}

describe("a task doing random things", () => {
  it("is read the same by the incremental derivations as from scratch, at every step", () => {
    let steps = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const task = new RandomTask(seeded(seed));
      const stabilize = createMessageStabilizer();
      const turnsOf = createTurnBuilder();
      const drawingsOf = createDrawingsLedger();
      const queueOf = createPendingQueue();
      const sectionsOf = new Map<string, ReturnType<typeof createSectionFolder>>();
      for (let step = 0; step < STEPS; step += 1) {
        task.step();
        steps += 1;
        const where = `seed ${seed}, step ${step}: ${task.did}`;
        const messages = stabilize(task.messages);
        // Putting identity right changes nothing else about the list.
        expect(messages, where).toEqual(task.messages);

        const turns = turnsOf(messages, task.queue, task.live);
        const reference = referenceTurns(task.messages, task.queue, task.live);
        expect(turns, where).toEqual(reference);
        expect(buildTurns(task.messages, task.queue, task.live), where).toEqual(reference);

        for (const turn of turns) {
          let fold = sectionsOf.get(turn.key);
          if (fold == null) sectionsOf.set(turn.key, (fold = createSectionFolder()));
          const sections = referenceSections(turn.blocks);
          expect(fold(turn.blocks), where).toEqual(sections);
          expect(processSectionsOf(turn.blocks), where).toEqual(sections);
        }

        expect(drawingsOf(turns), where).toEqual(referenceDrawings(reference));
        expect(queueOf(messages), where).toEqual(pendingQueue(task.messages));
        // No message of these tasks reports usage but the odd running one, so most steps are the estimate.
        const usage = contextUsage(messages);
        if (usage.source === "estimate") expect(usage.tokens, where).toBe(plainEstimate(task.messages));
      }
    }
    expect(steps).toBe(SEEDS * STEPS);
  });

  it("is read right after a derivation was asked about a list it then never saw committed", () => {
    // A render React throws away still ran the builders. What they kept from it must not leak into the next answer.
    for (let seed = 101; seed <= 120; seed += 1) {
      const task = new RandomTask(seeded(seed));
      const stabilize = createMessageStabilizer();
      const turnsOf = createTurnBuilder();
      const history: { messages: UIMessage[]; queue: typeof task.queue; live: boolean }[] = [];
      for (let step = 0; step < 60; step += 1) {
        task.step();
        history.push({ messages: task.messages, queue: task.queue, live: task.live });
        // Every third step goes back to an earlier list first, as a discarded render would have.
        const seen = step % 3 === 0 ? [history[Math.max(0, history.length - 3)]!, history.at(-1)!] : [history.at(-1)!];
        for (const entry of seen) {
          expect(turnsOf(stabilize(entry.messages), entry.queue, entry.live), `seed ${seed}, step ${step}`).toEqual(referenceTurns(entry.messages, entry.queue, entry.live));
        }
      }
    }
  });
});

describe("what a streamed frame leaves alone", () => {
  const frames = () => {
    const stream = new StreamedMessages(longTranscript({ turns: 3, partsPerTurn: 30, runningParts: 200 }));
    const stabilize = createMessageStabilizer();
    const turnsOf = createTurnBuilder();
    const read = (messages: UIMessage[]) => turnsOf(stabilize(messages), undefined, true);
    return { stream, read, before: read(stream.messages) };
  };

  it("keeps every finished turn, and every block of the running one but the last, as the objects they were", () => {
    const { stream, read, before } = frames();
    const after = read(stream.appendText("正在改"));
    expect(after).not.toBe(before);
    expect(after.slice(0, -1).every((turn, index) => turn === before[index])).toBe(true);
    const running = after.at(-1)!;
    expect(running).not.toBe(before.at(-1));
    expect(running.blocks.length).toBe(before.at(-1)!.blocks.length + 1);
    expect(running.blocks.slice(0, -1).every((block, index) => block === before.at(-1)!.blocks[index])).toBe(true);

    const next = read(stream.appendText("…"));
    expect(next.at(-1)!.blocks.slice(0, -1).every((block, index) => block === running.blocks[index])).toBe(true);
    expect(next.at(-1)!.blocks.at(-1)).not.toBe(running.blocks.at(-1));
  });

  it("gives a call that finished in the middle of the turn a new block, and no other", () => {
    const { stream, read } = frames();
    const started = read(stream.write((parts) => parts.splice(100, 0, bashPart("mid", "pnpm build"))));
    const at = started.at(-1)!.blocks.findIndex((block) => block.kind === "tool" && block.part.toolCallId === "mid");
    expect(at).toBeGreaterThan(0);
    const finished = read(stream.write((parts) => {
      Object.assign(parts[100]!, { state: "output-available", output: { exitCode: 0 } });
    }));
    const moved = finished.at(-1)!.blocks.flatMap((block, index) => (block === started.at(-1)!.blocks[index] ? [] : [index]));
    expect(moved).toEqual([at]);
    expect((finished.at(-1)!.blocks[at] as Extract<Block, { kind: "tool" }>).part.state).toBe("output-available");
  });

  it("hands back the very same turns when a frame changed nothing the log shows", () => {
    const { stream, read, before } = frames();
    // A step boundary is a part, but not one that is drawn.
    expect(read(stream.write((parts) => parts.push({ type: "step-start" })))).toBe(before);
  });

  it("lets a later part of a call take over from the earlier one", () => {
    const { stream, read } = frames();
    read(stream.write((parts) => parts.push(bashPart("twice", "pnpm test"), textPart("等批准"))));
    const again = read(stream.write((parts) => parts.push(bashPart("twice", "pnpm test", { exitCode: 0 }))));
    const calls = again.at(-1)!.blocks.filter((block) => block.kind === "tool" && block.part.toolCallId === "twice");
    expect(calls).toHaveLength(1);
    expect((calls[0] as Extract<Block, { kind: "tool" }>).part.state).toBe("output-available");
    expect(again).toEqual(referenceTurns(stream.messages, [], true));
  });

  it("keeps the sections before the one a frame landed in", () => {
    const { stream, read, before } = frames();
    const fold = createSectionFolder();
    const first = fold(before.at(-1)!.blocks);
    const second = fold(read(stream.appendText("正在改")).at(-1)!.blocks);
    expect(second).toHaveLength(first.length + 1);
    expect(first.every((section, index) => section === second[index])).toBe(true);
    const third = fold(read(stream.appendText("…")).at(-1)!.blocks);
    expect(third.slice(0, -1).every((section, index) => section === second[index])).toBe(true);
    expect(third.at(-1)).not.toBe(second.at(-1));
  });

  it("keeps each turn's drawings until a call on an SVG lands", () => {
    const { stream, read, before } = frames();
    const ledger = createDrawingsLedger();
    const first = ledger(before);
    expect(ledger(read(stream.appendText("正在改")))).toBe(first);
    const drawn = ledger(read(stream.write((parts) => parts.push({
      type: "tool-Write", toolCallId: "draw", state: "output-available", input: { file_path: "art/a.svg", content: "<svg>1</svg>" }, output: "ok",
    } as unknown as UIMessage["parts"][number]))));
    expect(drawn).not.toBe(first);
    expect(drawn.slice(0, -1).every((drawings, index) => drawings === first[index])).toBe(true);
    expect(drawn.at(-1)!.get("art/a.svg")).toBe("<svg>1</svg>");
  });
});

describe("what was kept is let go when what it came from changes", () => {
  const svg = (id: string, content: string): UIMessage["parts"][number] =>
    ({ type: "tool-Write", toolCallId: id, state: "output-available", input: { file_path: "art/a.svg", content }, output: "ok" }) as unknown as UIMessage["parts"][number];

  it("carries an earlier turn's changed drawing into the turns after it, though they did not change", () => {
    const stabilize = createMessageStabilizer();
    const turnsOf = createTurnBuilder();
    const ledger = createDrawingsLedger();
    const later: UIMessage[] = [
      { id: "u2", role: "user", parts: [textPart("再看看")] },
      { id: "a2", role: "assistant", parts: [textPart("看了，没动。")] },
      { id: "u3", role: "user", parts: [textPart("好")] },
    ];
    const first: UIMessage[] = [{ id: "u1", role: "user", parts: [textPart("画")] }, { id: "a1", role: "assistant", parts: [svg("w1", "<svg>1</svg>")] }];
    const before = turnsOf(stabilize([...first, ...later]));
    expect(ledger(before).map((drawings) => drawings.get("art/a.svg"))).toEqual(["<svg>1</svg>", "<svg>1</svg>", "<svg>1</svg>"]);
    // The first turn as the server has it turns out to have drawn something else.
    const changed: UIMessage[] = [first[0]!, { id: "a1", role: "assistant", parts: [svg("w1", "<svg>2</svg>")] }];
    const after = turnsOf(stabilize([...changed, ...later]));
    expect(after[1]).toBe(before[1]);
    expect(ledger(after).map((drawings) => drawings.get("art/a.svg"))).toEqual(["<svg>2</svg>", "<svg>2</svg>", "<svg>2</svg>"]);
  });

  it("replays a turn from its start when a call on an SVG changed behind later blocks", () => {
    const stabilize = createMessageStabilizer();
    const turnsOf = createTurnBuilder();
    const ledger = createDrawingsLedger();
    const stream = new StreamedMessages([
      { id: "u1", role: "user", parts: [textPart("画")] },
      { id: "a1", role: "assistant", parts: [{ ...svg("w1", "<svg>1</svg>"), state: "input-available" } as UIMessage["parts"][number], bashPart("c1", "ls", { exitCode: 0 })] },
    ]);
    expect(ledger(turnsOf(stabilize(stream.messages), undefined, true))[0]!.size).toBe(0);
    const done = stream.write((parts) => {
      Object.assign(parts[0]!, { state: "output-available" });
      parts.push(textPart("画好了"));
    });
    const turns = turnsOf(stabilize(done), undefined, true);
    expect(ledger(turns)[0]!.get("art/a.svg")).toBe("<svg>1</svg>");
    expect(ledger(turns)).toEqual(referenceDrawings(turns));
  });

  it("tells one waiting approval from another that took its place", () => {
    const stabilize = createMessageStabilizer();
    const queueOf = createPendingQueue();
    const asked = (id: string, command: string): UIMessage["parts"][number] =>
      ({ type: "dynamic-tool", toolName: "bash", toolCallId: id, state: "approval-requested", input: { command }, approval: { id: `ap-${id}` } }) as unknown as UIMessage["parts"][number];
    const stream = new StreamedMessages([{ id: "u1", role: "user", parts: [textPart("装依赖")] }, { id: "a1", role: "assistant", parts: [asked("c1", "pnpm install")] }]);
    const first = queueOf(stabilize(stream.messages));
    expect(first).toEqual([{ kind: "approval", anchor: "approval-c1", label: "$ pnpm install", mono: true }]);
    // Nothing about the queue moved: the very array, so nothing downstream is told.
    expect(queueOf(stabilize(stream.appendText("等你批准")))).toBe(first);
    const second = queueOf(stabilize(stream.write((parts) => {
      Object.assign(parts[0]!, { state: "output-available", output: { exitCode: 0 } });
      parts.push(asked("c2", "pnpm build"));
    })));
    expect(second).toEqual([{ kind: "approval", anchor: "approval-c2", label: "$ pnpm build", mono: true }]);
    expect(queueOf(stabilize(stream.write((parts) => Object.assign(parts.at(-1)!, { state: "approval-responded" }))))).toEqual([]);
  });
});

