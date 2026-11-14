/** 对话: starting a turn, re-attaching to its stream, stopping it. */
import { UI_MESSAGE_STREAM_HEADERS, createUIMessageStreamResponse } from "ai";
import type { Hono } from "hono";
import { readChatRequest } from "../chat-request.js";
import type { RouteDeps } from "./deps.js";

export function registerChatRoutes(app: Hono, deps: Pick<RouteDeps, "runs" | "recovered" | "threadOf" | "assertNotArchived">): void {
  const { runs, recovered, threadOf, assertNotArchived } = deps;

  app.post("/api/chat/:threadId", async (c) => {
    await recovered;
    const threadId = c.req.param("threadId");
    // What is new, not the conversation: a user message, or answers to the open
    // turn. The history is the stored one (see `chat-request.ts`).
    const request = readChatRequest(await c.req.json().catch(() => undefined));
    assertNotArchived(await threadOf(threadId));
    const hub = await runs.start(threadId, request);
    return createUIMessageStreamResponse({
      stream: hub.subscribe(c.req.raw.signal),
      headers: UI_MESSAGE_STREAM_HEADERS,
    });
  });

  app.get("/api/chat/:threadId/stream", (c) => {
    const stream = runs.subscribe(c.req.param("threadId"), c.req.raw.signal);
    if (stream == null) return c.body(null, 204);
    return createUIMessageStreamResponse({ stream, headers: UI_MESSAGE_STREAM_HEADERS });
  });

  app.post("/api/chat/:threadId/stop", async (c) => {
    await runs.stop(c.req.param("threadId"));
    return c.body(null, 204);
  });
}
