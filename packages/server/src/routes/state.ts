/** 状态流: the one SSE stream every window keeps open — projects, tasks and settings, pushed whenever one changes. */
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { REMOTE_REQUEST_HEADER } from "../remote/policy.js";
import type { RouteDeps } from "./deps.js";

const KEEPALIVE_MS = 15_000;

/** One open state stream. */
export type StateClient = { send(payload: string): void; remote: boolean };

export function registerStateRoute(app: Hono, deps: Pick<RouteDeps, "recovered" | "clients" | "buildState">): void {
  const { recovered, clients, buildState } = deps;

  app.get("/api/state", (c) =>
    streamSSE(c, async (stream) => {
      await recovered;
      let closed = false;
      const remote = c.req.header(REMOTE_REQUEST_HEADER) != null;
      const client: StateClient = {
        remote,
        send: (payload) => {
          if (closed) return;
          void stream.writeSSE({ event: "state", data: payload }).catch(() => {});
        },
      };
      clients.add(client);
      const keepalive = setInterval(() => {
        if (!closed) void stream.write(": keepalive\n\n").catch(() => {});
      }, KEEPALIVE_MS);
      keepalive.unref?.();

      // A first state that cannot be built ends this stream, and takes it off the list with it.
      try {
        await stream.writeSSE({ event: "state", data: await buildState(remote) });
        await new Promise<void>((resolve) => {
          stream.onAbort(resolve);
        });
      } finally {
        closed = true;
        clearInterval(keepalive);
        clients.delete(client);
      }
    }),
  );
}
