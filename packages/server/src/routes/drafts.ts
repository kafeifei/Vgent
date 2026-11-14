/** 草稿: the composer's half-typed text and waiting attachments, per task. */
import type { Hono } from "hono";
import { BadRequestError } from "../errors.js";
import { isDraftKey, UnknownDraftAttachmentError } from "../store/drafts.js";
import { readDraftAttachments, readDraftKey, readDraftText } from "./body.js";
import type { RouteDeps } from "./deps.js";

export function registerDraftRoutes(app: Hono, deps: Pick<RouteDeps, "drafts">): void {
  const { drafts } = deps;

  // 草稿任何情况下不丢: the composer's half-typed text, per task (or `new` for
  // the empty state). It lives here rather than in the browser because the
  // desktop shell's WebView gets a new origin — and so an empty `localStorage` —
  // on every launch. The client still caches it locally for the first paint.
  // The text is cached in the browser too; the attachments only live here, so a
  // `GET` hands back their bytes as `data:` URLs — the same shape they take in
  // the message when it goes out.
  app.get("/api/drafts/:key", async (c) => c.json(await drafts.get(readDraftKey(c.req.param("key")))));

  app.put("/api/drafts/:key", async (c) => {
    const key = readDraftKey(c.req.param("key"));
    const body = (await c.req.json().catch(() => undefined)) as { text?: unknown; attachments?: unknown; writeId?: { clientId?: unknown; sequence?: unknown } } | undefined;
    const text = readDraftText(body?.text);
    const order = body?.writeId;
    if (order != null && (!isDraftKey(order.clientId) || !Number.isSafeInteger(order.sequence) || (order.sequence as number) < 1)) {
      throw new BadRequestError("草稿写入序号不合法", "invalid_draft");
    }
    const writeId = order == null ? undefined : { clientId: order.clientId as string, sequence: order.sequence as number };
    const attachments = await drafts.put(key, text, readDraftAttachments(body?.attachments), writeId).catch((error: unknown) => {
      if (error instanceof UnknownDraftAttachmentError) throw new BadRequestError(error.message, "unknown_draft_attachment");
      throw error;
    });
    return c.json({ text, attachments });
  });
}
