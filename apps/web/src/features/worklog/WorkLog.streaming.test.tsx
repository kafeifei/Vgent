import { StrictMode, createElement, type ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { UIMessage } from "ai";
import { FileAccessProvider, type FileAccess } from "@/features/files/fileAccess";
import { useStableMessages } from "@/lib/stableMessages";
import { renderTree, type Tree, type TreeNode } from "@/lib/testing/renderTree";
import type { QueuedMessageSummary, ThreadSummary } from "@/lib/types";
import { RandomTask, seeded } from "./testing/randomTask";
import { StreamedMessages, bashPart, textPart } from "./testing/longTranscript";
import type { TurnActions } from "./Turn";
import { WorkLog } from "./WorkLog";

/**
 * The log is memoised from the turn down to the row, so a streamed frame
 * renders only what it changed. These tests are about the other side of that:
 * everything that does change still reaches the screen. They drive the log
 * the way a stream does — a new message list per frame, the running message
 * copied part by part — and look at what is drawn after each one.
 */

// Streamdown and the picture components need a real DOM; the log only has to hand them their text and their drawing.
vi.mock("@/components/RichMarkdown", () => ({
  RichMarkdown: ({ children }: { children: string }) => createElement("div", { "data-markdown": "" }, children),
  TurnDrawingProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/ai-elements/shimmer", () => ({
  Shimmer: ({ children }: { children: ReactNode }) => createElement("span", { "data-shimmer": "" }, children),
}));
vi.mock("@/features/files/TaskPicture", () => ({
  DrawnPicture: ({ svg }: { svg: string }) => createElement("figure", { "data-drawn": svg }),
  TaskPicture: ({ path }: { path: string }) => createElement("figure", { "data-file": path }),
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

const base: ThreadSummary = {
  version: 1,
  id: "thread-1",
  title: "任务",
  projectId: "project-1",
  engine: "claude-code",
  status: "running",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  messageCount: 2,
  pendingApprovals: 0,
};

type Part = UIMessage["parts"][number];
const part = (value: Record<string, unknown>): Part => value as unknown as Part;
const user = (id: string, text: string, metadata?: unknown): UIMessage => ({ id, role: "user", parts: [textPart(text)], ...(metadata != null ? { metadata } : {}) });
const assistant = (id: string, parts: Part[] = []): UIMessage => ({ id, role: "assistant", parts });

function spies() {
  return {
    respondToApproval: vi.fn(), alwaysAllow: vi.fn(), answerQuestions: vi.fn(), openFile: vi.fn(), inspect: vi.fn(),
    fork: vi.fn(), restoreLatest: vi.fn(), sendSteer: vi.fn(), openSummary: vi.fn(),
  } satisfies TurnActions;
}

const allowlist: readonly string[] = [];
const client = { getSetupLog: vi.fn() };

interface View {
  messages: UIMessage[];
  thread?: ThreadSummary;
  live?: boolean;
}

/** The log as `ThreadView` mounts it: on the message list with its identity put right. */
function Log({ messages, thread, live, actions, access }: Required<View> & { actions: TurnActions; access: FileAccess | undefined }) {
  const log = createElement(WorkLog, { messages: useStableMessages(messages), thread, live, error: undefined, actions, allowlist, client });
  return access == null ? log : createElement(FileAccessProvider, { value: access }, log);
}

async function show(first: View, options: { actions?: TurnActions; access?: FileAccess; strict?: boolean } = {}) {
  const actions = options.actions ?? spies();
  const element = (view: View) => {
    const log = createElement(Log, { messages: view.messages, thread: view.thread ?? base, live: view.live ?? true, actions, access: options.access });
    return options.strict ? createElement(StrictMode, null, log) : log;
  };
  const tree = await renderTree(element(first));
  trees.push(tree);
  return { tree, actions, frame: (view: View) => tree.rerender(element(view)) };
}

/** What is drawn, as markup: elements, their attributes and their text. */
function markup(node: TreeNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  const attributes = [...node.attributes].sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => ` ${name}="${value}"`).join("");
  const tag = node.tagName.toLowerCase();
  return `<${tag}${attributes}>${node.childNodes.map(markup).join("")}</${tag}>`;
}

const button = (tree: Tree, label: string | RegExp): TreeNode[] =>
  tree.all((node) => node.tagName === "BUTTON" && (typeof label === "string" ? node.textContent.includes(label) : label.test(node.textContent)));
const spinning = (tree: Tree): number => tree.all((node) => (node.getAttribute("class") ?? "").includes("animate-spin")).length;

describe("a call", () => {
  it("goes from running to finished on the row it has, and a failed one steps out of its group", async () => {
    const stream = new StreamedMessages([
      user("u1", "改一下"),
      assistant("a1", [
        part({ type: "reasoning", text: "先改再测。", state: "done" }),
        part({ type: "tool-Edit", toolCallId: "e1", state: "input-available", input: { file_path: "/repo/src/app.ts", old_string: "1", new_string: "2" } }),
      ]),
    ]);
    const { tree, frame } = await show({ messages: stream.messages });
    expect(tree.text()).toContain("编辑");
    expect(tree.text()).toContain("运行中");
    expect(spinning(tree)).toBe(1);
    expect(tree.text()).not.toContain("app.ts+");

    await frame({ messages: stream.write((parts) => Object.assign(parts[1]!, { state: "output-available", output: { diff: "--- a\n+++ b\n-1\n+2\n+3\n" } })) });
    expect(tree.text()).not.toContain("运行中");
    expect(spinning(tree)).toBe(0);
    // The file chip with its stat only exists for a finished edit.
    expect(tree.text()).toContain("app.ts+2−1");

    // Two commands side by side fold into one row, which spins while either runs.
    await frame({ messages: stream.write((parts) => parts.push(bashPart("c1", "pnpm test"), bashPart("c2", "pnpm lint"))) });
    expect(tree.text()).toContain("执行 2 条命令");
    expect(spinning(tree)).toBe(1);
    // The first of them — not the last part of the turn — finishes clean: still one row, still spinning for the other.
    await frame({ messages: stream.write((parts) => Object.assign(parts[2]!, { state: "output-available", output: { exitCode: 0 } })) });
    expect(tree.text()).toContain("执行 2 条命令");
    expect(spinning(tree)).toBe(1);
    // The other fails: it leaves the group and stands on its own, and nothing runs any more.
    await frame({ messages: stream.write((parts) => Object.assign(parts[3]!, { state: "output-available", output: { exitCode: 1 } })) });
    expect(tree.text()).not.toContain("执行 2 条命令");
    expect(tree.text()).toContain("exit 1");
    expect(tree.text()).toContain("exit 0");
    expect(spinning(tree)).toBe(0);
  });

  it("is a card while it waits for approval, and a row again once answered", async () => {
    const stream = new StreamedMessages([user("u1", "装依赖"), assistant("a1", [textPart("先装依赖。"), bashPart("c1", "pnpm install")])]);
    const { tree, actions, frame } = await show({ messages: stream.messages });
    expect(tree.text()).not.toContain("等待批准");

    await frame({ messages: stream.write((parts) => Object.assign(parts[1]!, { state: "approval-requested", approval: { id: "ap-1" } })) });
    expect(tree.text()).toContain("等待批准");
    expect(tree.all((node) => node.getAttribute("id") === "approval-c1")).toHaveLength(1);
    expect(button(tree, "一直允许")).toHaveLength(1);
    await tree.click(button(tree, /^允许$/)[0]!);
    expect(actions.respondToApproval).toHaveBeenCalledWith("ap-1", true);

    // The SDK swaps the part for an answered one; the engine then runs it.
    await frame({ messages: stream.write((parts) => { parts[1] = part({ ...parts[1], state: "approval-responded", approval: { id: "ap-1", approved: true } }); }) });
    expect(tree.text()).not.toContain("等待批准");
    expect(button(tree, /^允许$/)).toHaveLength(0);
    await frame({ messages: stream.write((parts) => Object.assign(parts[1]!, { state: "output-available", output: { exitCode: 0 } })) });
    expect(tree.text()).toContain("exit 0");

    // Refused, it says so.
    await frame({ messages: stream.write((parts) => parts.push(part({ ...bashPart("c2", "rm -rf build"), state: "approval-requested", approval: { id: "ap-2" } }))) });
    await tree.click(button(tree, "拒绝")[0]!);
    expect(actions.respondToApproval).toHaveBeenLastCalledWith("ap-2", false);
    await frame({ messages: stream.write((parts) => { parts[2] = part({ ...parts[2], state: "output-denied", approval: { id: "ap-2", approved: false } }); }) });
    expect(tree.text()).toContain("已拒绝");
    expect(tree.text()).not.toContain("等待批准");
  });

  it("is a question card until it is answered", async () => {
    const question = part({ type: "tool-askUserQuestions", toolCallId: "q1", state: "input-available", input: { questions: [{ id: "density", header: "布局", question: "要多紧凑？", options: [{ id: "a", label: "舒适" }, { id: "b", label: "紧凑" }] }] } });
    const stream = new StreamedMessages([user("u1", "调布局"), assistant("a1", [bashPart("c1", "ls", { exitCode: 0 })])]);
    const { tree, frame } = await show({ messages: stream.messages });
    await frame({ messages: stream.write((parts) => parts.push(question)) });
    expect(tree.text()).toContain("要多紧凑？");
    expect(tree.all((node) => node.getAttribute("id") === "question-q1")).toHaveLength(1);
    await frame({ messages: stream.write((parts) => Object.assign(parts[1]!, { state: "output-available", output: { action: "answered", answers: { density: { optionIds: ["b"] } } } })) });
    expect(tree.text()).not.toContain("要多紧凑？");
    expect(tree.text()).toContain("已回答");
  });
});

describe("a 插话", () => {
  const steer: QueuedMessageSummary = { id: "s1", text: "先别动配色", createdAt: base.createdAt, mode: "steer" };

  it("lands where the turn took it in, with its send button only while it is pending", async () => {
    const stream = new StreamedMessages([user("u1", "检查布局"), assistant("a1", [bashPart("c1", "cat a.ts", { exitCode: 0 }), textPart("看完了一个文件。")])]);
    const { tree, actions, frame } = await show({ messages: stream.messages });
    expect(tree.text()).not.toContain("先别动配色");

    // Typed while the turn runs: it waits under the turn, and can be pushed in right away.
    await frame({ messages: stream.messages, thread: { ...base, queue: [steer] } });
    expect(tree.text()).toContain("先别动配色");
    expect(tree.text().indexOf("先别动配色")).toBeGreaterThan(tree.text().indexOf("看完了一个文件。"));
    await tree.click(button(tree, "立即打断并发送")[0]!);
    expect(actions.sendSteer).toHaveBeenCalledWith("s1", true);
    await tree.act(async () => {});

    // The engine took it: the receipt is a part of the turn, and what comes after is drawn after it.
    const queued = { ...base, queue: [{ ...steer, accepted: true }] };
    await frame({
      messages: stream.write((parts) => parts.push(part({ type: "data-steer", id: "s1", data: { text: steer.text, messageId: "s1", receipt: true } }), textPart("好，先不动配色。", "streaming"))),
      thread: queued,
    });
    expect(tree.all((node) => node.getAttribute("data-steer-id") === "s1")).toHaveLength(1);
    expect(tree.text().indexOf("先别动配色")).toBeLessThan(tree.text().indexOf("好，先不动配色。"));
    expect(button(tree, "立即打断并发送")).toHaveLength(1);

    // Applied: nothing left to send.
    await frame({ messages: stream.messages, thread: { ...base, queue: [{ ...steer, accepted: true, applied: true }] } });
    expect(button(tree, "立即打断并发送")).toHaveLength(0);
    expect(tree.text()).toContain("先别动配色");

    // Off the queue, and the stream goes on: the 插话 stays where it was.
    await frame({ messages: stream.appendText("接着看输入框。"), thread: base });
    expect(tree.text()).toContain("先别动配色好，先不动配色。接着看输入框。");
  });

  it("offers a plain send once the turn has stopped", async () => {
    const stream = new StreamedMessages([user("u1", "检查布局"), assistant("a1", [textPart("看完了。")])]);
    const { tree, frame } = await show({ messages: stream.messages, thread: { ...base, queue: [steer] } });
    expect(button(tree, "立即打断并发送")).toHaveLength(1);
    await frame({ messages: stream.messages, thread: { ...base, status: "interrupted", queue: [steer] }, live: false });
    expect(button(tree, "立即打断并发送")).toHaveLength(0);
    expect(button(tree, "立即发送")).toHaveLength(1);
  });
});

describe("a turn", () => {
  const work = (): Part[] => [
    part({ type: "reasoning", text: "先看再跑。", state: "done" }),
    bashPart("c1", "cat a.ts", { exitCode: 0 }),
    bashPart("c2", "cat b.ts", { exitCode: 0 }),
    bashPart("c3", "pnpm test", { exitCode: 0 }),
  ];

  it("is a list while it runs and folds to 「工作了 N 步」 with its reply once it ends", async () => {
    const stream = new StreamedMessages([user("u1", "跑测试"), assistant("a1", work())]);
    const { tree, frame } = await show({ messages: stream.messages });
    expect(tree.text()).toContain("读取 2 次");
    expect(tree.text()).toContain("pnpm test");
    expect(tree.text()).not.toContain("工作了");
    expect(button(tree, "")).not.toHaveLength(0);
    expect(tree.all((node) => node.getAttribute("aria-label") === "复制回复")).toHaveLength(0);

    await frame({ messages: stream.appendText("都通过了。") });
    expect(tree.text()).toContain("都通过了。");
    expect(tree.text()).not.toContain("工作了");

    // The same messages, and the turn is over.
    await frame({ messages: stream.messages, thread: { ...base, status: "idle" }, live: false });
    expect(tree.text()).toContain("工作了 3 步");
    expect(tree.text()).not.toContain("读取 2 次");
    expect(tree.text()).not.toContain("pnpm test");
    expect(tree.text()).toContain("都通过了。");
    expect(tree.all((node) => node.getAttribute("aria-label") === "复制回复")).toHaveLength(1);
    expect(tree.all((node) => node.getAttribute("aria-label") === "从这里分叉")).toHaveLength(1);

    // Opened, the fold is the list as it ran.
    await tree.click(button(tree, "工作了 3 步")[0]!);
    expect(tree.text()).toContain("读取 2 次");
    expect(tree.text()).toContain("pnpm test");
  });

  it("keeps a fold open, and the element it is drawn in, while the next turn streams", async () => {
    const history = [user("u1", "跑测试"), assistant("a1", [...work(), textPart("都通过了。")])];
    const { tree, frame } = await show({ messages: history, thread: { ...base, status: "idle" }, live: false });
    await tree.click(button(tree, "工作了 3 步")[0]!);
    expect(tree.text()).toContain("pnpm test");
    const firstTurn = tree.all((node) => node.tagName === "SECTION")[0]!;

    const stream = new StreamedMessages([...history, user("u2", "再跑一次"), assistant("a2", [bashPart("c4", "pnpm lint")])]);
    await frame({ messages: stream.messages });
    for (const delta of ["正在", "跑", "…"]) await frame({ messages: stream.appendText(delta) });
    expect(tree.text()).toContain("正在跑…");
    expect(tree.all((node) => node.tagName === "SECTION")[0]).toBe(firstTurn);
    expect(button(tree, "工作了 3 步")[0]!.getAttribute("aria-expanded")).toBe("true");
    expect(tree.text()).toContain("pnpm test");
    // The first turn's reply actions are still there; the running one has none yet.
    expect(tree.all((node) => node.getAttribute("aria-label") === "复制回复")).toHaveLength(1);
  });

  it("says how it ended when it was cut short, and marks what was still running", async () => {
    const stream = new StreamedMessages([user("u1", "跑测试"), assistant("a1", [bashPart("c1", "pnpm test"), part({ type: "reasoning", text: "等结果。", state: "streaming" })])]);
    const { tree, frame } = await show({ messages: stream.messages });
    expect(tree.text()).toContain("思考中…");
    expect(spinning(tree)).toBe(1);
    const stopped = [user("u1", "跑测试", { turnEnd: { status: "interrupted", reason: "已由你停止" } }), stream.messages[1]!];
    await frame({ messages: stopped, thread: { ...base, status: "interrupted" }, live: false });
    expect(tree.text()).toContain("已由你停止");
    expect(tree.text()).toContain("已中断");
    expect(tree.text()).not.toContain("思考中…");
    expect(spinning(tree)).toBe(0);
  });

  it("shows 「思考中…」 only on the thought that is the turn's live edge", async () => {
    const stream = new StreamedMessages([user("u1", "想想"), assistant("a1", [])]);
    const { tree, frame } = await show({ messages: stream.messages });
    // Nothing yet: the turn itself says it is alive.
    expect(tree.all((node) => node.getAttribute("data-shimmer") != null)).toHaveLength(1);
    await frame({ messages: stream.write((parts) => parts.push(part({ type: "reasoning", text: "先看结构。", state: "done" }))) });
    // The thought is over as far as the engine goes, but it is still the last thing in a running turn.
    expect(tree.text()).toContain("思考中…");
    await frame({ messages: stream.write((parts) => parts.push(bashPart("c1", "ls"))) });
    expect(tree.text()).not.toContain("思考中…");
    expect(tree.text()).toContain("思考");
    await frame({ messages: stream.write((parts) => parts.push(part({ type: "reasoning", text: "再看细节。", state: "streaming" }))) });
    expect(tree.all((node) => node.getAttribute("data-shimmer") != null)).toHaveLength(1);
  });
});

describe("what a row has open", () => {
  it("stays open while the turn streams on, and grows with its group", async () => {
    const stream = new StreamedMessages([
      user("u1", "看看"),
      assistant("a1", [part({ type: "reasoning", text: "先看两个文件。", state: "streaming" }), bashPart("c1", "cat a.ts", { exitCode: 0 }), bashPart("c2", "cat b.ts", { exitCode: 0 })]),
    ]);
    const { tree, frame } = await show({ messages: stream.messages });
    await tree.click(button(tree, "读取 2 次")[0]!);
    expect(tree.text()).toContain("cat a.ts");
    await tree.click(button(tree, "思考")[0]!);
    expect(tree.text()).toContain("先看两个文件。");

    // The thought grows, a third look joins the group, text follows.
    await frame({ messages: stream.write((parts) => { (parts[0] as { text: string }).text += "再看第三个。"; }) });
    expect(tree.text()).toContain("先看两个文件。再看第三个。");
    await frame({ messages: stream.write((parts) => parts.push(bashPart("c3", "cat c.ts"))) });
    expect(button(tree, "读取 3 次")[0]!.getAttribute("aria-expanded")).toBe("true");
    expect(tree.text()).toContain("cat c.ts");
    for (const delta of ["三个", "都看了。"]) await frame({ messages: stream.appendText(delta) });
    expect(button(tree, "读取 3 次")[0]!.getAttribute("aria-expanded")).toBe("true");
    expect(tree.text()).toContain("cat a.ts");
    expect(tree.text()).toContain("先看两个文件。再看第三个。");
  });

  it("stays open across a bucket boundary far into a long turn", async () => {
    // Enough parts that the turn's sections span several buckets, with rows opened in more than one.
    const parts: Part[] = [];
    for (let step = 0; step < 60; step += 1) {
      parts.push(bashPart(`r${step}a`, `cat a${step}.ts`, { exitCode: 0 }), bashPart(`r${step}b`, `cat b${step}.ts`, { exitCode: 0 }));
      // Two long-running scripts early on, each in the same stretch as the looks before it.
      if (step === 3 || step === 4) parts.push(bashPart(`slow${step}`, "node build.js"));
      parts.push(textPart(`第 ${step} 组看完。`));
    }
    const stream = new StreamedMessages([user("u1", "全看一遍"), assistant("a1", parts)]);
    const { tree, frame } = await show({ messages: stream.messages });
    const groups = button(tree, "读取 2 次");
    expect(groups).toHaveLength(60);
    // Every third group is opened, so some sit right at the edges of their buckets.
    for (let at = 0; at < groups.length; at += 3) await tree.click(groups[at]!);
    const open = () => button(tree, "读取 2 次").map((node) => node.getAttribute("aria-expanded") === "true");
    const expected = open();
    expect(expected.filter(Boolean)).toHaveLength(20);

    for (let step = 60; step < 70; step += 1) {
      await frame({ messages: stream.write((list) => list.push(bashPart(`r${step}a`, `cat a${step}.ts`, { exitCode: 0 }), bashPart(`r${step}b`, `cat b${step}.ts`, { exitCode: 0 }))) });
      await frame({ messages: stream.appendText(`第 ${step} 组看完。`) });
      await frame({ messages: stream.write((list) => Object.assign(list.at(-1)!, { state: "done" })) });
    }
    expect(open().slice(0, 60)).toEqual(expected);
    expect(button(tree, "读取 2 次")).toHaveLength(70);

    // The early scripts fail, one after the other: each leaves its stretch for a section
    // of its own, and every section after it moves down one — none of them to another parent.
    for (const id of ["slow3", "slow4"]) {
      const sections = tree.all((node) => node.tagName === "SECTION")[0]!.childNodes.length;
      await frame({ messages: stream.write((list) => Object.assign(list.find((entry) => (entry as { toolCallId?: string }).toolCallId === id)!, { state: "output-available", output: { exitCode: 1 } })) });
      expect(tree.all((node) => node.tagName === "SECTION")[0]!.childNodes.length).toBe(sections + 1);
      expect(open().slice(0, 60)).toEqual(expected);
    }
    expect(tree.text()).toContain("exit 1");
  });
});

describe("the rest of the log", () => {
  it("marks a compaction where it happened, and opens the summary a marker carries", async () => {
    const summary = user("sum", "上下文已压缩，以下是之前对话的摘要：\n\n看过三个文件。", { compacted: { before: 2, at: base.createdAt } });
    const stream = new StreamedMessages([user("u1", "看看"), assistant("a0", [textPart("看了。")]), summary, user("u2", "继续"), assistant("a1", [bashPart("c1", "ls", { exitCode: 0 })])]);
    const { tree, actions, frame } = await show({ messages: stream.messages });
    await tree.click(button(tree, "上下文已压缩")[0]!);
    expect(actions.openSummary).toHaveBeenCalledWith("sum");

    await frame({ messages: stream.write((parts) => parts.push(part({ type: "data-compaction", data: { trigger: "auto", tokensBefore: 180000, tokensAfter: 24000 } }))) });
    expect(tree.text()).toContain("上下文快满，已自动压缩");
    await frame({ messages: stream.messages, thread: { ...base, compaction: { startedAt: base.createdAt } } as ThreadSummary });
    expect(tree.text()).toContain("正在压缩上下文…");
    await frame({ messages: stream.messages });
    expect(tree.text()).not.toContain("正在压缩上下文…");
  });

  it("dims the turns after a restore point, finished ones included, and undims them", async () => {
    const history = [user("u1", "第一步"), assistant("a1", [textPart("做了。")]), user("u2", "第二步"), assistant("a2", [textPart("也做了。")]), user("u3", "第三步"), assistant("a3", [textPart("都做了。")])];
    const idle = { ...base, status: "idle" as const };
    const { tree, actions, frame } = await show({ messages: history, thread: idle, live: false });
    const dimmed = () => tree.all((node) => node.tagName === "SECTION").map((node) => (node.getAttribute("class") ?? "").includes("opacity-45"));
    expect(dimmed()).toEqual([false, false, false]);

    await frame({ messages: history, thread: { ...idle, restoredTo: { messageId: "u2", undoCommit: "abc", at: base.createdAt } } as ThreadSummary, live: false });
    expect(dimmed()).toEqual([false, true, true]);
    expect(tree.text()).toContain("已恢复到这里，后面的改动已撤销");
    await tree.click(button(tree, "回到最新")[0]!);
    expect(actions.restoreLatest).toHaveBeenCalledTimes(1);

    await frame({ messages: history, thread: idle, live: false });
    expect(dimmed()).toEqual([false, false, false]);
    expect(tree.text()).not.toContain("已恢复到这里");
  });

  it("puts under each reply the drawing as that turn left it", async () => {
    const resolveFiles = vi.fn(async (_thread: string, paths: string[]) => paths.map((raw) => ({ raw, path: raw })));
    const access = { client: { resolveFiles, getFileBlob: vi.fn(), downloadFile: vi.fn() }, threadId: "thread-1", refreshKey: "k", openFile: vi.fn() } as unknown as FileAccess;
    const draw = (id: string, content: string, state = "output-available") =>
      part({ type: "tool-Write", toolCallId: id, state, input: { file_path: "art/pelican.svg", content }, ...(state === "output-available" ? { output: "ok" } : {}) });
    const history = [user("u1", "画一只鹈鹕"), assistant("a1", [draw("w1", "<svg>1</svg>"), textPart("画好了。")])];
    const drawn = (tree: Tree) => tree.all((node) => node.getAttribute("data-drawn") != null).map((node) => node.getAttribute("data-drawn"));

    const { tree, frame } = await show({ messages: history, thread: { ...base, status: "idle" }, live: false }, { access });
    await tree.act(async () => {});
    expect(drawn(tree)).toEqual(["<svg>1</svg>"]);

    // 「再来一次」 writes the same path. While it runs, only the first turn has anything under it.
    const stream = new StreamedMessages([...history, user("u2", "再来一次"), assistant("a2", [draw("w2", "<svg>2</svg>", "input-available")])]);
    await frame({ messages: stream.messages });
    await frame({ messages: stream.write((parts) => Object.assign(parts[0]!, { state: "output-available", output: "ok" })) });
    await frame({ messages: stream.appendText("这只更好。") });
    await tree.act(async () => {});
    expect(drawn(tree)).toEqual(["<svg>1</svg>"]);

    await frame({ messages: stream.messages, thread: { ...base, status: "idle" }, live: false });
    await tree.act(async () => {});
    expect(drawn(tree)).toEqual(["<svg>1</svg>", "<svg>2</svg>"]);
  });
});

describe("a task doing random things", () => {
  it("is drawn after every frame exactly as a fresh log of the same messages draws it", async () => {
    let frames = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const task = new RandomTask(seeded(seed * 7919));
      const actions = spies();
      const view = (): View => ({ messages: task.messages, thread: { ...base, status: task.live ? "running" : "idle", queue: task.queue }, live: task.live });
      // Half of them under StrictMode, where every render and every memo runs twice.
      const strict = seed % 2 === 0;
      const { tree, frame } = await show(view(), { actions, strict });
      for (let step = 0; step < 70; step += 1) {
        task.step();
        await frame(view());
        const fresh = await show(view(), { actions, strict });
        expect(markup(tree.container), `seed ${seed}, step ${step}: ${task.did}`).toBe(markup(fresh.tree.container));
        await fresh.tree.unmount();
        trees.splice(trees.indexOf(fresh.tree), 1);
        frames += 1;
      }
      await tree.unmount();
      trees.splice(trees.indexOf(tree), 1);
    }
    expect(frames).toBe(12 * 70);
  }, 120_000);
});
