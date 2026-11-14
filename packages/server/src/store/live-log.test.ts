import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UIMessage } from "ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadRecord } from "../types.js";
import { createThreadStore } from "./threads.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "vgent-live-log-"));
  dirs.push(dir);
  return dir;
};

const user = (id: string, text: string, metadata?: unknown): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }], ...(metadata ? { metadata } : {}) });
const text = (value: string, state: "streaming" | "done" = "done") => ({ type: "text" as const, text: value, state });
const tool = (id: string, output?: string) =>
  ({
    type: "tool-bash",
    toolCallId: id,
    input: { command: "ls" },
    ...(output == null ? { state: "input-available" } : { state: "output-available", output }),
  }) as UIMessage["parts"][number];
const assistant = (parts: UIMessage["parts"]): UIMessage => ({ id: "a1", role: "assistant", parts });

/** A task with some history, and a turn that has just started on a new message. */
async function runningTurn() {
  const dir = await tempDir();
  const threads = createThreadStore(dir);
  const created = await threads.create({ projectId: "p1", engine: "vgent", messages: [user("u0", "earlier"), { id: "a0", role: "assistant", parts: [text("earlier answer")] }] });
  await threads.update(created.id, { status: "running" });
  const history = (await threads.get(created.id))!.messages;
  const start = [...history, user("u1", "do the thing")];
  await threads.saveMessages(created.id, start);
  const onDisk = async () => JSON.parse(await readFile(join(dir, "threads", `${created.id}.json`), "utf8")) as ThreadRecord;
  const logPath = join(dir, "threads", `${created.id}.live.jsonl`);
  const logLines = async () => (await readFile(logPath, "utf8").catch(() => "")).split("\n").filter(Boolean);
  /** One save of the turn: the history untouched, the turn's message restamped, the answer so far. */
  const save = (parts: UIMessage["parts"], step: number) => {
    const next = [...history, { ...start.at(-1)!, metadata: { run: { engine: "vgent", steps: step } } }, assistant(parts)];
    return threads.saveMessages(created.id, next).then(() => next);
  };
  return { dir, threads, id: created.id, history, start, onDisk, logPath, logLines, save };
}

describe("a running turn's saves", () => {
  it("go to a log instead of rewriting the thread file, and read back whole", async () => {
    const t = await runningTurn();
    const before = await stat(join(t.dir, "threads", `${t.id}.json`));
    const saved = await t.save([text("Looking", "streaming")], 1);

    // The file still holds the turn as it started; the log holds the rest.
    expect((await stat(join(t.dir, "threads", `${t.id}.json`))).mtimeMs).toBe(before.mtimeMs);
    expect((await t.onDisk()).messages).toHaveLength(3);
    expect(await t.logLines()).not.toHaveLength(0);
    expect((await t.threads.get(t.id))!.messages).toEqual(saved);
  });

  it("write a settled part once and a changing one each time", async () => {
    const t = await runningTurn();
    await t.save([text("Reading the code."), tool("c1")], 1);
    const first = (await t.logLines()).length;
    await t.save([text("Reading the code."), tool("c1", "a.ts\nb.ts"), text("Found", "streaming")], 1);
    const added = (await t.logLines()).slice(first);

    // The finished text is not written again; the tool call that got its result and the new text are.
    expect(added).toHaveLength(2);
    expect(added.map((line) => JSON.parse(line).p)).toEqual([1, 2]);
  });

  it("are all there for the next process after a crash, including a line cut short", async () => {
    const t = await runningTurn();
    await t.save([text("Reading the code."), tool("c1")], 1);
    const saved = await t.save([text("Reading the code."), tool("c1", "a.ts"), text("Found it", "streaming")], 2);
    await appendFile(t.logPath, '{"m":1,"p":2,"v":{"type":"text","te');

    const reopened = createThreadStore(t.dir);
    expect((await reopened.get(t.id))!.messages).toEqual(saved);
    // The first full write folds the log into the file and drops it.
    const closed = await reopened.update(t.id, { status: "interrupted" });
    expect(closed.messages).toEqual(saved);
    expect((await t.onDisk()).messages).toEqual(saved);
    await expect(stat(t.logPath)).rejects.toThrow();
    expect((await createThreadStore(t.dir).get(t.id))!.messages).toEqual(saved);
  });

  it("end in the thread file when the turn ends, with no log left", async () => {
    const t = await runningTurn();
    const saved = await t.save([text("Done.")], 3);
    const ended = await t.threads.update(t.id, { status: "idle", messages: saved });

    expect(ended.messages).toEqual(saved);
    expect((await t.onDisk()).messages).toEqual(saved);
    await expect(stat(t.logPath)).rejects.toThrow();
    // Nothing is logged for a task that is not running: the next save is a full write.
    await t.threads.saveMessages(t.id, [...saved, user("u2", "next")]);
    expect((await t.onDisk()).messages).toHaveLength(5);
  });

  it("survive a change to another field in the middle of the turn", async () => {
    const t = await runningTurn();
    await t.save([text("Working", "streaming")], 1);
    await t.threads.update(t.id, { unread: true });
    expect((await t.onDisk()).messages.at(-1)).toMatchObject({ id: "a1" });
    await expect(stat(t.logPath)).rejects.toThrow();

    const saved = await t.save([text("Working on it."), tool("c1")], 2);
    expect((await t.logLines()).length).toBeGreaterThan(0);
    expect((await createThreadStore(t.dir).get(t.id))!.messages).toEqual(saved);
  });

  it("are ignored when the log was written over another version of the file", async () => {
    const t = await runningTurn();
    await t.save([text("Working", "streaming")], 1);
    const stale = await readFile(t.logPath, "utf8");
    const ended = await t.threads.update(t.id, { status: "idle", messages: [...t.start, assistant([text("Final.")])] });
    // A crash between the full write and dropping the log leaves the old log behind.
    await appendFile(t.logPath, stale);

    expect((await createThreadStore(t.dir).get(t.id))!.messages).toEqual(ended.messages);
  });

  it("fall back to a full write when the change is not at the end of the conversation", async () => {
    const t = await runningTurn();
    // The first message changed and nine follow it: more than the end of a turn.
    const rewritten = [user("u0", "edited history"), ...t.start.slice(1), ...Array.from({ length: 7 }, (_, i) => user(`x${i}`, `more ${i}`))];
    await t.threads.saveMessages(t.id, rewritten);

    expect((await t.onDisk()).messages).toEqual(rewritten);
    expect(await t.logLines()).toHaveLength(0);
  });

  it("do not cover a thread file written since: a reader between a full write and the log being dropped gets the file", async () => {
    const t = await runningTurn();
    await t.save([text("Working", "streaming")], 1);
    // What a full write leaves on disk the instant before it drops the log.
    const final = [...t.start, assistant([text("Final.")])];
    const { writeJsonAtomic } = await import("./atomic-file.js");
    await writeJsonAtomic(join(t.dir, "threads", `${t.id}.json`), { ...(await t.onDisk()), status: "idle", messages: final, updatedAt: new Date(Date.now() + 1000).toISOString() });

    const read = (await t.threads.get(t.id))!;
    expect(read.status).toBe("idle");
    expect(read.messages).toEqual(final);
  });

  it("hand a reader messages of its own", async () => {
    const t = await runningTurn();
    const saved = await t.save([text("Working", "streaming")], 1);
    const read = (await t.threads.get(t.id))!;
    (read.messages.at(-1)!.parts[0] as { text: string }).text = "changed by the reader";

    expect((await t.threads.get(t.id))!.messages).toEqual(saved);
  });
});
