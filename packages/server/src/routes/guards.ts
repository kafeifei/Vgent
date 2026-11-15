/**
 * The three guards in front of every `/api` route, in the order they run: the
 * loopback Host and the token, the remote policy, the thread-id check. They
 * are security boundaries; `createApp` registers them before any route.
 */
import { timingSafeEqual } from "node:crypto";
import type { Hono, MiddlewareHandler } from "hono";
import { NotFoundError, UnauthorizedError } from "../errors.js";
import { carriesSettings, isChatPost, isHostOnly, isSettingsWrite, redactSettingsForRemote, remoteForbidden, REMOTE_REQUEST_HEADER } from "../remote/policy.js";
import { isThreadId } from "../store/threads.js";

/** Local-only listener: anything but a loopback Host header is a DNS-rebinding attempt. */
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export const isLoopbackHostname = (hostname: string): boolean => LOOPBACK_HOSTNAMES.has(hostname);

function tokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerGuards(app: Hono, deps: { token: string }): void {
  const { token } = deps;

  app.use("/api/*", async (c, next) => {
    // `@hono/node-server` builds `c.req.url` from the Host header; a synthetic
    // `Request` (tests, fetch handlers) carries the host only in the URL.
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    const hostname = host.replace(/:\d+$/, "");
    if (!isLoopbackHostname(hostname)) {
      return c.json({ error: { code: "forbidden_host", message: "只接受来自本机的请求" } }, 403);
    }
    if (c.req.path === "/api/health") return next();

    const header = c.req.header("authorization");
    const bearer = header?.toLowerCase().startsWith("bearer ") === true ? header.slice(7) : undefined;
    // EventSource cannot set headers, so the two SSE GETs also take `?token=`.
    const isSse = c.req.method === "GET" && (c.req.path === "/api/state" || c.req.path.endsWith("/stream"));
    const query = isSse ? c.req.query("token") : undefined;
    const provided = bearer ?? c.req.header("x-vgent-token") ?? query;
    if (provided == null || !tokensMatch(provided, token)) throw new UnauthorizedError();
    return next();
  });

  // A request the remote gateway forwarded is a session on the far side of the
  // relay: it drives tasks, but how this machine is allowed to behave — run mode,
  // standing approvals, MCP servers, engine options, credentials, accounts,
  // installed software — stays with whoever sits at it.
  app.use("/api/*", async (c, next) => {
    if (c.req.header(REMOTE_REQUEST_HEADER) == null) return next();
    // `c.req.json()` is cached: the handler reads the same body again.
    const body = isSettingsWrite(c.req.method, c.req.path) || isChatPost(c.req.method, c.req.path) ? await c.req.json().catch(() => undefined) : undefined;
    if (isHostOnly(c.req.method, c.req.path, body)) throw remoteForbidden();
    await next();
    // The settings can be read from far away; the secrets an MCP server is
    // started with are not part of what the remote page is shown. Every
    // settings answer goes out as the remote view, whatever its shape — one
    // that cannot be read as settings goes out empty, never as it was.
    if (carriesSettings(c.req.path) && c.res.ok && c.res.headers.get("content-type")?.includes("application/json") === true) {
      const document: unknown = await c.res.clone().json().catch(() => undefined);
      const { status } = c.res;
      const headers = new Headers(c.res.headers);
      headers.delete("content-length");
      // Cleared first: Hono carries the old response's headers over onto a new one, its length included.
      c.res = undefined;
      c.res = new Response(JSON.stringify(redactSettingsForRemote(document)), { status, headers });
    }
  });

  // A thread id names files on disk (`threads/<id>.json`, `attachments/<id>`).
  // Hono decodes `%2F` in a route parameter, so `x%2F..%2F..` would reach a
  // handler as `x/../..` and climb out of the data directory: whatever is not a
  // plain id is a thread that does not exist, before any route or store looks.
  const requireThreadId: MiddlewareHandler = async (c, next) => {
    const id = c.req.param("id") ?? c.req.param("threadId");
    if (id != null && !isThreadId(id)) throw new NotFoundError("线程不存在", "thread_not_found");
    return next();
  };
  for (const pattern of ["/api/threads/:id", "/api/threads/:id/*", "/api/chat/:threadId", "/api/chat/:threadId/*"]) {
    app.use(pattern, requireThreadId);
  }
}
