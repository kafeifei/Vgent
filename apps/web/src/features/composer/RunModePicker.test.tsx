import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RUN_MODES, RunModePicker, runModeLabel } from "./RunModePicker";

describe("RunModePicker", () => {
  it("uses freecode's names and order (after the Codex app), over the harness flags as ids", () => {
    expect(RUN_MODES.map((entry) => entry.id)).toEqual(["allow-edits", "allow-reads", "allow-all"]);
    expect(RUN_MODES.map((entry) => entry.label)).toEqual(["请求批准", "逐项批准", "完全访问"]);
    expect(runModeLabel("allow-reads")).toBe("逐项批准");
  });

  it("is a chip that shows the current mode and says when a change takes effect", () => {
    const html = renderToStaticMarkup(<RunModePicker mode="allow-edits" onPick={() => {}} changesApplyNextTurn />);
    expect(html).toContain("请求批准");
    expect(html).toContain("下一回合生效");
    expect(html).toContain('aria-haspopup="menu"');
  });

  it("shows allow-all for an engine that cannot ask, and says which engine locks it", () => {
    const html = renderToStaticMarkup(<RunModePicker mode="allow-reads" onPick={() => {}} lockedBy="Codex" />);
    expect(html).toContain(">完全访问<");
    expect(html).not.toContain(">逐项批准<");
    expect(html).toContain("Codex 只支持完全访问");
  });
});
