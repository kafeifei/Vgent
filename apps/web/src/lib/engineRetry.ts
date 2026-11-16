import { useSyncExternalStore } from "react";
import type { EngineRetry } from "@vgent/server";

export type { EngineRetry };

/** The server's 「the engine is trying the model again」 (`engine-retry.ts`); transient, so it never lands in a message. */
export const RETRY_PART_TYPE = "data-retry";

/**
 * 重试: what the engine of one task is waiting on right now. It is said on the
 * stream and nowhere else — not in the messages, not in the record — so it is
 * kept beside the chat that stream belongs to, and gone with it.
 */
export interface RetryBoard {
  get(): EngineRetry | undefined;
  set(retry: EngineRetry | undefined): void;
  subscribe(listener: () => void): () => void;
}

const boards = new WeakMap<object, RetryBoard>();

export function createRetryBoard(): RetryBoard {
  let current: EngineRetry | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(retry) {
      if (retry === current) return;
      current = retry;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Ties a board to its chat — for the code that makes both and needs the board before the chat exists. */
export function bindRetryBoard(chat: object, board: RetryBoard): void {
  boards.set(chat, board);
}

/** The board of one chat, made on first use. */
export function retryBoardOf(chat: object): RetryBoard {
  let board = boards.get(chat);
  if (board == null) {
    board = createRetryBoard();
    boards.set(chat, board);
  }
  return board;
}

/** A `data-retry` part's payload as a retry, or nothing — `null` is the server taking it back. */
export function readRetry(data: unknown): EngineRetry | undefined {
  if (data == null || typeof data !== "object") return undefined;
  const { attempt, reason, since } = data as { attempt?: unknown; reason?: unknown; since?: unknown };
  if (typeof attempt !== "number" || typeof since !== "string") return undefined;
  return { attempt, since, ...(typeof reason === "string" && reason !== "" ? { reason } : {}) };
}

export function useEngineRetry(chat: object): EngineRetry | undefined {
  const board = retryBoardOf(chat);
  return useSyncExternalStore(board.subscribe, board.get, board.get);
}
