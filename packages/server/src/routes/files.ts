/** 文件: the task's working tree — listing, reading, the bytes of a picture, a copy into Downloads. */
import type { Hono } from "hono";
import { defaultDownloadsDir, saveDownload } from "../downloads.js";
import { BadRequestError } from "../errors.js";
import type { RouteDeps } from "./deps.js";

export function registerFileRoutes(app: Hono, deps: Pick<RouteDeps, "files" | "options" | "targetOf" | "guardRemoteFile">): void {
  const { files, options, targetOf, guardRemoteFile } = deps;

  app.get("/api/threads/:id/files", async (c) => {
    const { repoPath: root } = await targetOf(c.req.param("id"));
    const q = c.req.query("q");
    const limit = c.req.query("limit");
    return c.json(
      await files.list(root, {
        ...(q != null ? { q } : {}),
        ...(limit != null ? { limit: Number.parseInt(limit, 10) } : {}),
      }),
    );
  });

  app.get("/api/threads/:id/files/content", async (c) => {
    const { repoPath: root } = await targetOf(c.req.param("id"));
    const path = c.req.query("path");
    if (path == null || path.length === 0) throw new BadRequestError("缺少 path", "invalid_path");
    await guardRemoteFile(c, root, path);
    return c.json(await files.content(root, path));
  });

  /**
   * The file itself, for the previews that show a picture as a picture. The
   * client fetches it with its token and hands the bytes to an `<img>`; nothing
   * here is ever navigated to, and the headers say so for whoever tries.
   */
  app.get("/api/threads/:id/files/raw", async (c) => {
    const { repoPath: root } = await targetOf(c.req.param("id"));
    const path = c.req.query("path");
    if (path == null || path.length === 0) throw new BadRequestError("缺少 path", "invalid_path");
    await guardRemoteFile(c, root, path);
    const file = await files.bytes(root, path);
    return c.body(new Uint8Array(file.bytes), 200, { "content-type": file.mediaType, ...PICTURE_HEADERS });
  });

  /** The client fetches this and hands the bytes to an `<img>`; whoever navigates to it instead gets a picture that runs nothing. */
  const PICTURE_HEADERS = {
    "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
  /** A drawing that exists only in a reply is small; a file has `files.bytes`' own cap. */
  const MAX_INLINE_SVG_CHARS = 2_000_000;

  /**
   * 「下载」: a copy in the Downloads folder — of one of the task's files
   * (`path`), or of a drawing that exists only in a reply (`svg`). What the
   * user then opens it with is theirs to decide.
   */
  app.post("/api/threads/:id/files/download", async (c) => {
    const { repoPath: root } = await targetOf(c.req.param("id"));
    const body = (await c.req.json().catch(() => null)) as { path?: unknown; svg?: unknown } | null;
    const dir = options.downloadsDir ?? defaultDownloadsDir();
    if (typeof body?.path === "string" && body.path.length > 0) {
      await guardRemoteFile(c, root, body.path);
      const file = await files.bytes(root, body.path);
      return c.json({ savedTo: await saveDownload(dir, file.path, file.bytes) });
    }
    if (typeof body?.svg === "string" && body.svg.length > 0 && body.svg.length <= MAX_INLINE_SVG_CHARS) {
      return c.json({ savedTo: await saveDownload(dir, "drawing.svg", new TextEncoder().encode(body.svg)) });
    }
    throw new BadRequestError("缺少 path 或 svg", "invalid_path");
  });

  /** Which of these paths — as tools and replies wrote them — are files of this task, right now. */
  app.post("/api/threads/:id/files/resolve", async (c) => {
    const { repoPath: root } = await targetOf(c.req.param("id"));
    const body = (await c.req.json().catch(() => null)) as { paths?: unknown } | null;
    const paths = Array.isArray(body?.paths) ? body.paths.filter((entry): entry is string => typeof entry === "string") : null;
    if (paths == null) throw new BadRequestError("缺少 paths", "invalid_path");
    return c.json({ files: await files.resolve(root, paths) });
  });
}
