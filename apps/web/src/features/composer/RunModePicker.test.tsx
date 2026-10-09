import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RUN_MODES, RunModePicker } from "./RunModePicker";

describe("RunModePicker", () => {
  it("names the three modes by the harness flag, as the original 权限 pill and the CLI do", () => {
    expect(RUN_MODES.map((entry) => entry.id)).toEqual(["allow-reads", "allow-edits", "allow-all"]);
  });

  it("is a chip that shows the current mode and says when a change takes effect", () => {
    const html = renderToStaticMarkup(<RunModePicker mode="allow-edits" onPick={() => {}} changesApplyNextTurn />);
    expect(html).toContain("allow-edits");
    expect(html).toContain("下一回合生效");
    expect(html).toContain('aria-haspopup="menu"');
  });

  it("shows allow-all for an engine that cannot ask, and says which engine locks it", () => {
    const html = renderToStaticMarkup(<RunModePicker mode="allow-reads" onPick={() => {}} lockedBy="Codex" />);
    expect(html).toContain(">allow-all<");
    expect(html).not.toContain(">allow-reads<");
    expect(html).toContain("Codex 只支持 allow-all");
  });
});
