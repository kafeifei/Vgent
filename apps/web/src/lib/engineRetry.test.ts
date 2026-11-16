import { describe, expect, it } from "vitest";
import { bindRetryBoard, createRetryBoard, readRetry, retryBoardOf } from "./engineRetry";

describe("the retry board", () => {
  it("tells subscribers when the retry changes, and only then", () => {
    const board = createRetryBoard();
    let told = 0;
    const off = board.subscribe(() => (told += 1));
    const retry = { attempt: 1, since: "2026-01-01T00:00:00.000Z" };
    board.set(retry);
    board.set(retry);
    expect(told).toBe(1);
    expect(board.get()).toBe(retry);
    board.set(undefined);
    expect(told).toBe(2);
    expect(board.get()).toBeUndefined();
    off();
    board.set(retry);
    expect(told).toBe(2);
  });

  it("is one per chat", () => {
    const chat = {};
    const board = createRetryBoard();
    bindRetryBoard(chat, board);
    expect(retryBoardOf(chat)).toBe(board);
    expect(retryBoardOf({})).not.toBe(board);
  });
});

describe("readRetry", () => {
  it("reads what the server sent, and nothing out of the part that takes it back", () => {
    expect(readRetry({ attempt: 2, reason: "ENOTFOUND", since: "2026-01-01T00:00:00.000Z" })).toEqual({ attempt: 2, reason: "ENOTFOUND", since: "2026-01-01T00:00:00.000Z" });
    expect(readRetry({ attempt: 1, since: "2026-01-01T00:00:00.000Z" })).toEqual({ attempt: 1, since: "2026-01-01T00:00:00.000Z" });
    expect(readRetry(null)).toBeUndefined();
    expect(readRetry({ attempt: "1" })).toBeUndefined();
  });
});
