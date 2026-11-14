import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createKeepAwake } from "./keep-awake.js";

function fakeSpawn() {
  const children: (EventEmitter & { kill: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> })[] = [];
  const spawn = vi.fn((_command: string, _args: readonly string[]) => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(), unref: vi.fn() });
    children.push(child);
    return child;
  });
  return { spawn: spawn as never, calls: spawn, children };
}

describe("keep awake", () => {
  it("holds one idle-sleep assertion while turns run, tied to this process, and lets go when the last one ends", () => {
    const f = fakeSpawn();
    const awake = createKeepAwake({ platform: "darwin", spawn: f.spawn });
    awake.sync(0);
    expect(f.calls).not.toHaveBeenCalled();

    awake.sync(1);
    awake.sync(2);
    expect(f.calls).toHaveBeenCalledExactlyOnceWith("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    expect(f.children[0]!.unref).toHaveBeenCalled();

    awake.sync(1);
    expect(f.children[0]!.kill).not.toHaveBeenCalled();
    awake.sync(0);
    expect(f.children[0]!.kill).toHaveBeenCalledTimes(1);

    // The next turn takes a new one.
    awake.sync(1);
    expect(f.calls).toHaveBeenCalledTimes(2);
    awake.release();
    expect(f.children[1]!.kill).toHaveBeenCalledTimes(1);
  });

  it("gives up quietly when caffeinate dies on its own, and does nothing off macOS", () => {
    const f = fakeSpawn();
    const warn = vi.fn();
    const awake = createKeepAwake({ platform: "darwin", spawn: f.spawn, log: { warn, info: vi.fn(), error: vi.fn() } as never });
    awake.sync(1);
    f.children[0]!.emit("exit", 1);
    awake.sync(2);
    expect(f.calls).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    const other = fakeSpawn();
    createKeepAwake({ platform: "linux", spawn: other.spawn }).sync(3);
    expect(other.calls).not.toHaveBeenCalled();
  });
});
