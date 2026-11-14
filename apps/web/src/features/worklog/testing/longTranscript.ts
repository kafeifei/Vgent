import type { UIMessage } from "ai";

type Part = UIMessage["parts"][number];

const part = (value: Record<string, unknown>): Part => value as unknown as Part;

/** A text part, as a reply or as a line of commentary between calls. */
export const textPart = (text: string, state: "streaming" | "done" = "done"): Part => part({ type: "text", text, state });

/** A shell call the way Claude Code and Codex report one. */
export const bashPart = (id: string, command: string, output?: Record<string, unknown>): Part =>
  part({ type: "dynamic-tool", toolName: "Bash", toolCallId: id, state: output == null ? "input-available" : "output-available", input: { command }, ...(output != null ? { output } : {}) });

/** What a `Read` hands back: a file of ordinary size. */
const FILE = "export const value = 1;\n".repeat(120);

/**
 * One step of an agent at work: a thought, two looks, an edit, a test run —
 * and now and then a line of commentary or a command that fails, so the log has
 * every kind of row and section in it.
 */
export function stepParts(prefix: string, step: number): Part[] {
  const id = (name: string) => `${prefix}-${step}-${name}`;
  const parts: Part[] = [
    part({ type: "step-start" }),
    part({ type: "reasoning", text: `第 ${step} 步：先看 src/module-${step}.ts 再决定怎么改。`, state: "done" }),
    part({ type: "tool-Read", toolCallId: id("read"), state: "output-available", input: { file_path: `/repo/src/module-${step}.ts` }, output: { content: FILE } }),
    bashPart(id("sed"), `cd /repo && sed -n 1,80p src/module-${step}.ts | head -40`, { stdout: "…", exitCode: 0 }),
    bashPart(id("rg"), `rg -n "value" src --glob '*.ts' | sort | uniq`, { stdout: "…", exitCode: 0 }),
    part({ type: "tool-Edit", toolCallId: id("edit"), state: "output-available", input: { file_path: `/repo/src/module-${step}.ts`, old_string: "1", new_string: "2" }, output: { diff: "--- a\n+++ b\n-export const value = 1;\n+export const value = 2;\n" } }),
    bashPart(id("test"), `pnpm vitest run src/module-${step}.test.ts`, { stdout: "ok", exitCode: 0 }),
  ];
  if (step % 3 === 0) parts.push(textPart(`模块 ${step} 改好了，接着看下一个。`));
  if (step % 7 === 0) parts.push(bashPart(id("lint"), "pnpm lint", { stderr: "1 problem", exitCode: 1 }));
  return parts;
}

/** `count` parts of work, cut to length. */
export function workParts(prefix: string, count: number): Part[] {
  const parts: Part[] = [];
  for (let step = 1; parts.length < count; step += 1) parts.push(...stepParts(prefix, step));
  return parts.slice(0, count);
}

/**
 * A long task: `turns` finished turns of `partsPerTurn` parts each, then one
 * more turn whose assistant message — `runningParts` of it so far — is the one
 * still streaming.
 */
export function longTranscript({ turns = 30, partsPerTurn = 40, runningParts = 2000 } = {}): UIMessage[] {
  const messages: UIMessage[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    messages.push({ id: `u${turn}`, role: "user", parts: [textPart(`第 ${turn + 1} 个目标`)] });
    messages.push({ id: `a${turn}`, role: "assistant", parts: [...workParts(`t${turn}`, partsPerTurn - 1), textPart(`第 ${turn + 1} 个目标完成，见 \`src/module-1.ts\`。`)] });
  }
  messages.push({ id: "u-running", role: "user", parts: [textPart("把剩下的模块都改完")] });
  messages.push({ id: "a-running", role: "assistant", parts: workParts("run", runningParts) });
  return messages;
}

/**
 * The message list as `@ai-sdk/react` publishes it while a turn streams
 * (`ReactChatState.replaceMessage` and `snapshot`): the running message is
 * edited in place, and every chunk hands out a new array whose last message is
 * a fresh object with every part shallow-copied. Earlier messages keep their
 * identity; nothing in the running one does, changed or not.
 */
export class StreamedMessages {
  private readonly live: UIMessage;
  private current: UIMessage[];

  constructor(history: readonly UIMessage[]) {
    const last = history.at(-1);
    if (last?.role !== "assistant") throw new Error("the transcript must end in the running assistant message");
    this.live = { ...last, parts: last.parts.map((value) => ({ ...value })) };
    this.current = [...history.slice(0, -1), this.snapshot()];
  }

  get messages(): UIMessage[] {
    return this.current;
  }

  /** One chunk: `edit` changes the running message's parts in place, and the list is published again. */
  write(edit: (parts: Part[]) => void): UIMessage[] {
    edit(this.live.parts);
    this.current = [...this.current.slice(0, -1), this.snapshot()];
    return this.current;
  }

  /** A text delta onto the last part, starting a text part when the last one is something else. */
  appendText(delta: string): UIMessage[] {
    return this.write((parts) => {
      const last = parts.at(-1);
      if (last?.type === "text" && last.state === "streaming") last.text += delta;
      else parts.push(textPart(delta, "streaming"));
    });
  }

  private snapshot(): UIMessage {
    return { ...this.live, parts: this.live.parts.map((value) => ({ ...value })) };
  }
}
