import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { findToolPart, ToolDetail } from "@/features/rightpane/ToolDetail";
import { hasToolFailure, isToolStreaming } from "./toolMeta";
import { ToolRow } from "./ToolRow";

const files = { stdout: "/data/outputs/task/bg-1a2b3c4d.stdout.log", stderr: "/data/outputs/task/bg-1a2b3c4d.stderr.log" };
const command = { id: "bg-1a2b3c4d", command: "pnpm dev", pid: 48211, startedAt: "2026-11-14T08:00:00.000Z", outputFiles: files };
const messages: UIMessage[] = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "起开发服务" }] },
  {
    id: "a1",
    role: "assistant",
    parts: [
      { type: "tool-bash", toolCallId: "start", state: "output-available", input: { command: "pnpm dev", run_in_background: true }, output: { status: "started", id: command.id, pid: command.pid, startedAt: command.startedAt, outputFiles: files } },
      { type: "tool-background", toolCallId: "list", state: "output-available", input: { action: "list" }, output: { commands: [{ ...command, status: "running" }] } },
      { type: "tool-background", toolCallId: "stop", state: "output-available", input: { action: "stop", id: command.id }, output: { commands: [{ ...command, status: "exited", exitCode: 143 }] } },
    ] as UIMessage["parts"],
  },
];
const row = (id: string) => renderToStaticMarkup(createElement(ToolRow, { part: findToolPart(messages, id)!, onOpenFile: () => {}, onInspect: () => {} }));
const detail = (id: string) => renderToStaticMarkup(createElement(ToolDetail, { part: findToolPart(messages, id), onOpenFile: () => {} }));

describe("后台命令 in the work log", () => {
  it("shows a background start as its command, marked 后台 instead of an exit code or a spinner", () => {
    const part = findToolPart(messages, "start")!;
    expect(isToolStreaming(part)).toBe(false);
    expect(hasToolFailure(part)).toBe(false);
    const html = row("start");
    expect(html).toContain("pnpm dev");
    expect(html).toContain("后台");
    expect(html).not.toContain("exit ");
    expect(html).not.toContain("运行中");
    expect(html).not.toContain("失败");

    // The detail is where the id, the pid and the log paths are (the paths one click further in).
    const full = detail("start");
    expect(full).toContain("后台");
    expect(full).not.toContain("已完成");
    expect(full).toContain("bg-1a2b3c4d");
    expect(full).toContain("48211");
    expect(full).toContain("outputFiles");
  });

  it("names the background tool's two actions, and does not read a stopped command's exit code as the call's", () => {
    expect(row("list")).toContain("后台命令");
    const stop = row("stop");
    expect(stop).toContain("停止后台命令");
    expect(stop).toContain("bg-1a2b3c4d");
    // 143 belongs to the command that was stopped; the call itself did what it was asked.
    expect(stop).not.toContain("exit 143");
    expect(hasToolFailure(findToolPart(messages, "stop")!)).toBe(false);
    expect(detail("list")).toContain("commands");
  });
});
