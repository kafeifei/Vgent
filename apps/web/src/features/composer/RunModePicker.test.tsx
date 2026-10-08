import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RUN_MODES, RunModePicker, runModeLabel } from "./RunModePicker";

describe("RunModePicker", () => {
  it("covers the three harness permission modes, in words about what each does to you", () => {
    expect(RUN_MODES.map((entry) => entry.id)).toEqual(["allow-reads", "allow-edits", "allow-all"]);
    expect(runModeLabel("allow-reads")).toBe("询问");
    expect(runModeLabel("allow-all")).toBe("全自动");
  });

  it("is a chip that names the current mode and says when a change takes effect", () => {
    const html = renderToStaticMarkup(<RunModePicker mode="allow-edits" onPick={() => {}} changesApplyNextTurn />);
    expect(html).toContain("自动改文件");
    expect(html).toContain("下一回合生效");
    expect(html).toContain('aria-haspopup="menu"');
  });
});
