import { createElement, type ReactNode } from "react";
import { afterEach, beforeAll, describe, it, vi } from "vitest";
import type { UIMessage } from "ai";
import { contextUsage, taskUsage } from "@/features/composer/contextUsage";
import { createMessageStabilizer, useStableMessages } from "@/lib/stableMessages";
import { renderTree, type Tree } from "@/lib/testing/renderTree";
import type { ThreadSummary } from "@/lib/types";
import { createPendingQueue } from "./queue";
import { StreamedMessages, longTranscript } from "./testing/longTranscript";
import type { TurnActions } from "./Turn";
import { WorkLog } from "./WorkLog";

/**
 * How long one streamed frame takes as the running turn grows — timed, where
 * `streamingCost.test.tsx` counts. Not part of the suite: run it with
 *
 *   VGENT_BENCH=1 pnpm vitest run --project @vgent/web --silent=false streamingCost.bench
 *
 * The DOM is the hand-made one of `renderTree`, so this is React's render and
 * the log's own derivations, without layout or paint. No engine in the
 * transcript reports usage, so the ring is on its estimate — the costly case.
 */
vi.mock("@/components/RichMarkdown", () => ({
  RichMarkdown: ({ children }: { children: string }) => createElement("div", null, children),
  TurnDrawingProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/components/ai-elements/shimmer", () => ({
  Shimmer: ({ children }: { children: ReactNode }) => createElement("span", null, children),
}));

beforeAll(() => {
  vi.stubGlobal("IntersectionObserver", class {
    observe(): void {}
    disconnect(): void {}
  });
});

const trees: Tree[] = [];
afterEach(async () => {
  for (const tree of trees.splice(0)) await tree.unmount();
});

const thread: ThreadSummary = {
  version: 1,
  id: "thread-1",
  title: "长任务",
  projectId: "project-1",
  engine: "claude-code",
  status: "running",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  messageCount: 62,
  pendingApprovals: 0,
};

const actions: TurnActions = {
  respondToApproval: () => {}, alwaysAllow: () => {}, answerQuestions: () => {},
  openFile: () => {}, inspect: () => {}, fork: () => {}, restoreLatest: () => {},
};
const allowlist: readonly string[] = [];
const client = { getSetupLog: vi.fn() };

/** The log as `ThreadView` mounts it: on the message list with its identity put right. */
function Log({ messages }: { messages: UIMessage[] }) {
  return createElement(WorkLog, { messages: useStableMessages(messages), thread, live: true, error: undefined, actions, allowlist, client });
}

const log = (messages: UIMessage[]) => createElement(Log, { messages });

const median = (samples: number[]): number => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
const ms = (value: number): string => `${value.toFixed(2)} ms`;

/** Frames thrown away first, while the engine is still compiling what it runs. */
const WARM_UP = 40;
const FRAMES = 200;

describe.runIf(process.env.VGENT_BENCH === "1")("one streamed frame, timed", () => {
  for (const runningParts of [500, 2000, 8000]) {
    it(`30 finished turns and a running turn of ${runningParts} parts`, async () => {
      const stream = new StreamedMessages(longTranscript({ turns: 30, partsPerTurn: 40, runningParts }));
      const tree = await renderTree(log(stream.messages));
      trees.push(tree);

      // What `ThreadView` and the composer's ring work out from the same list.
      const stabilize = createMessageStabilizer();
      const pendingQueue = createPendingQueue();
      const render: number[] = [];
      const derive: number[] = [];
      for (let frame = 0; frame < WARM_UP + FRAMES; frame += 1) {
        const streamed = stream.appendText("字");
        let start = performance.now();
        await tree.rerender(log(streamed));
        const rendered = performance.now() - start;
        const messages = stabilize(streamed);
        start = performance.now();
        pendingQueue(messages);
        contextUsage(messages);
        taskUsage(messages);
        const derived = performance.now() - start;
        if (frame < WARM_UP) continue;
        render.push(rendered);
        derive.push(derived);
      }
      console.log(`${runningParts} parts: log ${ms(median(render))} · queue and ring ${ms(median(derive))} per frame (median of ${FRAMES})`);
    }, 120_000);
  }
});
