import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RUN_MODES, RunModePicker, runModeLabel } from "./RunModePicker";

describe("RunModePicker", () => {
  it("keeps the harness flags as ids and the prototype's names on screen: the last one is yolo", () => {
    expect(RUN_MODES.map((entry) => entry.id)).toEqual(["allow-reads", "allow-edits", "allow-all"]);
    expect(RUN_MODES.map((entry) => entry.label)).toEqual(["allow-reads", "allow-edits", "yolo"]);
    expect(runModeLabel("allow-all")).toBe("yolo");
  });

  it("is a chip that shows the current mode and says when a change takes effect", () => {
    const html = renderToStaticMarkup(<RunModePicker mode="allow-edits" onPick={() => {}} changesApplyNextTurn />);
    expect(html).toContain("allow-edits");
    expect(html).toContain("下一回合生效");
    expect(html).toContain('aria-haspopup="menu"');
  });

  it("shows allow-all for an engine that cannot ask, and says which engine locks it", () => {
    const html = renderToStaticMarkup(<RunModePicker mode="allow-reads" onPick={() => {}} lockedBy="Codex" />);
    expect(html).toContain(">yolo<");
    expect(html).not.toContain(">allow-reads<");
    expect(html).toContain("Codex 只支持 yolo");
  });
});
