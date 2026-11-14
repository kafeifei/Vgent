import { describe, expect, it, vi } from "vitest";
import { exploreKindOf } from "./explore";
import { displayOf, exploreOf } from "./toolFacts";
import { describeTool, type ToolPart } from "./toolMeta";

vi.mock("./toolMeta", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./toolMeta")>();
  return { ...actual, describeTool: vi.fn(actual.describeTool) };
});

vi.mock("./explore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./explore")>();
  return { ...actual, exploreKindOf: vi.fn(actual.exploreKindOf) };
});

const bash = (command: string, extra: Record<string, unknown> = {}): ToolPart =>
  ({ type: "dynamic-tool", toolName: "Bash", toolCallId: "c", state: "output-available", input: { command }, ...extra }) as unknown as ToolPart;

describe("what the log keeps about a call", () => {
  it("is what describeTool and exploreKindOf say, for every kind of call", async () => {
    const actual = await vi.importActual<typeof import("./toolMeta")>("./toolMeta");
    const explore = await vi.importActual<typeof import("./explore")>("./explore");
    const parts = [
      bash("cd /repo && sed -n 1,20p a.ts"),
      bash("pnpm test", { title: "跑测试" }),
      bash("rg -n x src | head", { input: { command: "rg -n x src | head", commandActions: [] } }),
      { type: "tool-Read", toolCallId: "r", state: "input-available", input: { file_path: "a.ts" } },
      { type: "tool-Grep", toolCallId: "g", state: "output-available", input: { pattern: "x" } },
      { type: "tool-Edit", toolCallId: "e", state: "output-available", input: { patchText: "*** Update File: b.txt\n" } },
      { type: "dynamic-tool", toolName: "list", toolCallId: "l", state: "output-available", input: { path: "src" } },
      { type: "tool-TodoWrite", toolCallId: "p", state: "output-available", input: { todos: [1, 2] } },
      { type: "tool-mcp__x__y", toolCallId: "m", state: "input-streaming", input: undefined },
    ] as unknown as ToolPart[];
    for (const part of parts) {
      expect(displayOf(part)).toEqual(actual.describeTool(part));
      expect(exploreOf(part)).toBe(explore.exploreKindOf(part));
    }
  });

  it("is worked out once for a part, however often it is asked", () => {
    const part = bash("cat a.ts | head");
    vi.mocked(describeTool).mockClear();
    vi.mocked(exploreKindOf).mockClear();
    for (let asked = 0; asked < 5; asked += 1) {
      expect(displayOf(part).kind).toBe("bash");
      expect(exploreOf(part)).toBe("read");
    }
    expect(describeTool).toHaveBeenCalledTimes(1);
    expect(exploreKindOf).toHaveBeenCalledTimes(1);
    // A call that only looks is not parsed for a caller that only wants its line.
    const other = bash("ls");
    displayOf(other);
    expect(exploreKindOf).toHaveBeenCalledTimes(1);
  });

  it("is worked out again for a part that was edited in place", () => {
    const part = bash("cat a.ts") as ToolPart & { input: unknown; title?: string };
    expect(exploreOf(part)).toBe("read");
    part.input = { command: "rm a.ts" };
    expect(displayOf(part).target).toBe("rm a.ts");
    expect(exploreOf(part)).toBeUndefined();
    part.title = "删掉";
    expect(displayOf(part)).toMatchObject({ verb: "执行", target: "删掉" });
  });
});
