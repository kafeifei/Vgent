import { describe, expect, it } from "vitest";
import { RETRY_PART_TYPE, retryChunk, retryOf } from "./engine-retry.js";

describe("retryOf", () => {
  it("reads the attempt and the reason out of the bridge's raw part", () => {
    expect(retryOf({ type: "raw", rawValue: { type: "vgent-retry", status: { type: "retry", attempt: 3, message: " SSE read timed out ", next: 1 } } })).toEqual({
      attempt: 3,
      reason: "SSE read timed out",
    });
  });

  it("leaves the reason out when the engine gave none", () => {
    expect(retryOf({ type: "raw", rawValue: { type: "vgent-retry", status: { attempt: 1, message: "<none>" } } })).toEqual({ attempt: 1 });
    expect(retryOf({ type: "raw", rawValue: { type: "vgent-retry", status: { attempt: 2, message: "  " } } })).toEqual({ attempt: 2 });
    // A status the bridge could not read is still a retry.
    expect(retryOf({ type: "raw", rawValue: { type: "vgent-retry" } })).toEqual({ attempt: 1 });
  });

  it("is nothing for any other part", () => {
    expect(retryOf({ type: "raw", rawValue: { type: "rate_limit_event" } })).toBeUndefined();
    expect(retryOf({ type: "raw", rawValue: "vgent-retry" })).toBeUndefined();
    expect(retryOf({ type: "text-delta" })).toBeUndefined();
  });
});

describe("retryChunk", () => {
  it("is transient, so it is never part of the message", () => {
    const retry = { attempt: 1, since: "2026-01-01T00:00:00.000Z" };
    expect(retryChunk(retry)).toEqual({ type: RETRY_PART_TYPE, data: retry, transient: true });
    expect(retryChunk(null)).toEqual({ type: RETRY_PART_TYPE, data: null, transient: true });
  });
});
