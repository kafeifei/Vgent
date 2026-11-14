import { createElement, type ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { UIMessage } from "ai";
import { useStableMessages } from "@/lib/stableMessages";
import { renderTree, type Tree } from "@/lib/testing/renderTree";
import type { ThreadSummary } from "@/lib/types";
import { StreamedMessages, bashPart, longTranscript } from "./testing/longTranscript";
import type { TurnActions } from "./Turn";
import { WorkLog } from "./WorkLog";

/**
 * What one streamed frame costs, counted rather than timed: how many turns and
 * rows React rendered and how many per-call derivations ran. The counters sit
 * on functions the log calls across a module boundary — each one is called
 * once per render of one kind of row, or once per derivation actually worked
 * out — so they count the work itself: a memoised row that is skipped, or a
 * lookup answered from what was kept, does not reach them.
 *
 * Before the log kept anything, the frame below (30 finished turns, a running
 * one of 2000 parts, one text delta) rendered all 31 turns, 572 tool rows and
 * 150 replies, described 8041 calls and parsed 2117 shell commands.
 * `streamingCost.bench.test.tsx` times the same frame.
 */
const counts = vi.hoisted(() => ({ turns: 0, sections: 0, thoughts: 0, groups: 0, toolRows: 0, markdown: 0, describeTool: 0, exploreKind: 0 }));

vi.mock("./toolMeta", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./toolMeta")>();
  return {
    ...actual,
    describeTool: (...args: Parameters<typeof actual.describeTool>) => {
      counts.describeTool += 1;
      return actual.describeTool(...args);
    },
    // `ToolRow` asks once per render of a finished call; nothing else outside `toolMeta` does.
    exitCodeOf: (...args: Parameters<typeof actual.exitCodeOf>) => {
      counts.toolRows += 1;
      return actual.exitCodeOf(...args);
    },
  };
});

vi.mock("./explore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./explore")>();
  return {
    ...actual,
    // The shell parse: one per bash call asked about.
    exploreKindOf: (...args: Parameters<typeof actual.exploreKindOf>) => {
      counts.exploreKind += 1;
      return actual.exploreKindOf(...args);
    },
    // A group of looks writes its label once per render.
    exploreLabel: (...args: Parameters<typeof actual.exploreLabel>) => {
      counts.groups += 1;
      return actual.exploreLabel(...args);
    },
  };
});

vi.mock("./activity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./activity")>();
  return {
    ...actual,
    // A stretch of work counts its steps once per render, and a thought joins its text once per render.
    stepCount: (...args: Parameters<typeof actual.stepCount>) => {
      counts.sections += 1;
      return actual.stepCount(...args);
    },
    thoughtText: (...args: Parameters<typeof actual.thoughtText>) => {
      counts.thoughts += 1;
      return actual.thoughtText(...args);
    },
  };
});

vi.mock("@/lib/compaction", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/compaction")>();
  return {
    ...actual,
    // `Turn` asks exactly once per render.
    isCompactionRequest: (...args: Parameters<typeof actual.isCompactionRequest>) => {
      counts.turns += 1;
      return actual.isCompactionRequest(...args);
    },
  };
});

// Streamdown needs a real DOM; the log only has to hand it the text.
vi.mock("@/components/RichMarkdown", () => ({
  RichMarkdown: ({ children }: { children: string }) => {
    counts.markdown += 1;
    return createElement("div", null, children);
  },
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
function Log({ messages, live }: { messages: UIMessage[]; live: boolean }) {
  return createElement(WorkLog, { messages: useStableMessages(messages), thread, live, error: undefined, actions, allowlist, client });
}

const log = (messages: UIMessage[], live = true) => createElement(Log, { messages, live });

/** What the counters moved by while `work` ran. */
async function during(work: () => Promise<void>): Promise<typeof counts> {
  const before = { ...counts };
  await work();
  return Object.fromEntries(Object.entries(counts).map(([name, value]) => [name, value - before[name as keyof typeof counts]])) as typeof counts;
}

const NOTHING = { turns: 0, sections: 0, thoughts: 0, groups: 0, toolRows: 0, markdown: 0, describeTool: 0, exploreKind: 0 };

async function mount(runningParts: number) {
  const stream = new StreamedMessages(longTranscript({ turns: 30, partsPerTurn: 40, runningParts }));
  const tree = await renderTree(log(stream.messages));
  trees.push(tree);
  return { stream, tree };
}

describe("the cost of one streamed frame in a long task", () => {
  it("is the row the frame changed: no finished turn, no settled row, nothing worked out again", async () => {
    const { stream, tree } = await mount(2000);

    // Text arriving: the running turn renders, and in it the one reply being written.
    expect(await during(() => tree.rerender(log(stream.appendText("正在"))))).toEqual({ ...NOTHING, turns: 1, markdown: 1 });
    expect(await during(() => tree.rerender(log(stream.appendText("改"))))).toEqual({ ...NOTHING, turns: 1, markdown: 1 });
    expect(tree.text()).toContain("正在改");

    // A new call: its stretch of work renders with it, and it is described and classified once.
    expect(await during(() => tree.rerender(log(stream.write((parts) => parts.push(bashPart("new-call", "pnpm build")))))))
      .toEqual({ ...NOTHING, turns: 1, sections: 1, describeTool: 1, exploreKind: 1 });
    expect(tree.text()).toContain("pnpm build");

    // It finishes: a new part, so described once more, and its own row renders.
    expect(await during(() => tree.rerender(log(stream.write((parts) => {
      Object.assign(parts.at(-1)!, { state: "output-available", output: { stdout: "ok", exitCode: 0 } });
    }))))).toEqual({ ...NOTHING, turns: 1, sections: 1, toolRows: 1, describeTool: 1, exploreKind: 1 });
    expect(tree.text()).toContain("exit 0");

    // A call far back in the turn finishes while the end streams on: its row, and nothing else.
    await tree.rerender(log(stream.write((parts) => parts.splice(700, 0, { ...bashPart("mid-call", "node build.js"), state: "input-available" } as typeof parts[number]))));
    await tree.rerender(log(stream.appendText("同时")));
    expect(await during(() => tree.rerender(log(stream.write((parts) => {
      Object.assign(parts[700]!, { state: "output-available", output: { stdout: "ok", exitCode: 0 } });
    }))))).toEqual({ ...NOTHING, turns: 1, sections: 1, toolRows: 1, describeTool: 1, exploreKind: 1 });
  });

  it("does not grow with the turn", async () => {
    const frame = async (runningParts: number) => {
      const { stream, tree } = await mount(runningParts);
      await tree.rerender(log(stream.appendText("正在")));
      return during(() => tree.rerender(log(stream.appendText("改"))));
    };
    const short = await frame(200);
    expect(short).toEqual({ ...NOTHING, turns: 1, markdown: 1 });
    expect(await frame(4000)).toEqual(short);
  });

  it("renders nothing at all for a list that says nothing new", async () => {
    const { stream, tree } = await mount(500);
    // A step boundary is a part, but not one the log draws: the turns come out as the objects they were.
    expect(await during(() => tree.rerender(log(stream.write((parts) => parts.push({ type: "step-start" })))))).toEqual(NOTHING);
  });

  it("folds only the turn that ended", async () => {
    const { stream, tree } = await mount(500);
    await tree.rerender(log(stream.appendText("都改完了。")));
    const settled = await during(() => tree.rerender(log(stream.messages, false)));
    expect(settled.turns).toBe(1);
    expect(tree.text()).toContain("都改完了。");
    // Every stretch of the turn folds, which is a render of each — and of no row inside them.
    expect(settled.sections).toBeGreaterThan(20);
    expect(settled).toMatchObject({ thoughts: 0, groups: 0, toolRows: 0, describeTool: 0, exploreKind: 0 });
  });
});
