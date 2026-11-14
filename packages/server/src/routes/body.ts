/** Request bodies, read: each reader turns what a client sent into a value, or a 400 / 413 that says what was wrong. */
import { BadRequestError, VgentServerError } from "../errors.js";
import {
  isDraftKey,
  isDraftMediaType,
  MAX_DRAFT_ATTACHMENT_BYTES,
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFT_BYTES,
  type DraftAttachmentInput,
} from "../store/drafts.js";
import { MAX_PLAN_BYTES } from "../store/plans.js";
import { asMcpServers } from "../store/settings.js";
import type { PermissionMode, ThreadMode, UiDensity, UiTheme } from "../types.js";

const PERMISSION_MODES: readonly PermissionMode[] = ["allow-reads", "allow-edits", "allow-all"];

export function asPermissionMode(value: unknown): PermissionMode | undefined {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value) ? (value as PermissionMode) : undefined;
}

/**
 * A thread's「思考等级」, as a request body spells it. Kept as an opaque string
 * because each engine names its own levels — the model catalog is what tells
 * the client which ones are on offer — so this only rejects what could never be
 * one: a non-string, blank, or absurdly long value. `null` means「清掉」and is
 * the caller's business, so it passes straight through.
 */
export const MAX_REASONING_EFFORT_LEN = 32;

/** Same shape and same reasoning as `readReasoningEffort`: the catalog names the ids, this only refuses nonsense. */
export function readServiceTier(value: unknown): string | undefined {
  if (value == null) return undefined;
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed === "" || trimmed.length > MAX_REASONING_EFFORT_LEN) {
    throw new BadRequestError("serviceTier 必须是非空短字符串", "invalid_service_tier");
  }
  return trimmed;
}

/** Tokens. The catalog names the choices; this only refuses what is not a window at all. */
export function readContextWindow(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1_000 || value > 100_000_000) {
    throw new BadRequestError("contextWindow 必须是 token 数", "invalid_context_window");
  }
  return value;
}

export function readReasoningEffort(value: unknown): string | undefined {
  if (value == null) return undefined;
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed === "" || trimmed.length > MAX_REASONING_EFFORT_LEN) {
    throw new BadRequestError("reasoningEffort 必须是非空短字符串", "invalid_reasoning_effort");
  }
  return trimmed;
}

/** 归档 / 回收's confirmation that uncommitted changes go along. Absent is「没确认」. */
export function readPreserveChanges(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value !== "boolean") throw new BadRequestError("preserveChanges 只能是布尔值", "invalid_preserve_changes");
  return value;
}

/** 模式 from a request body. Absent means「不改」; anything but the two words is a 400. */
/** 「创建 worktree」's span, ending now. */

export function readThreadMode(value: unknown): ThreadMode {
  if (value === "plan" || value === "agent") return value;
  throw new BadRequestError('mode 只能是 "plan" 或 "agent"', "invalid_mode");
}

/** The 草稿 key from a URL segment: a thread id, or `new` for the empty state. */
export function readDraftKey(value: unknown): string {
  if (!isDraftKey(value)) throw new BadRequestError("草稿 key 不合法", "invalid_draft_key");
  return value;
}

/** The 草稿 text from a `PUT` body. `""` with no attachments deletes it, which is how a sent message clears it. */
export function readDraftText(value: unknown): string {
  if (typeof value !== "string") throw new BadRequestError("text 必须是字符串", "invalid_draft");
  if (Buffer.byteLength(value, "utf8") > MAX_DRAFT_BYTES) {
    throw new VgentServerError({ message: `草稿超过 ${MAX_DRAFT_BYTES / 1024} KB`, status: 413, code: "draft_too_large" });
  }
  return value;
}

/**
 * The 草稿 attachments from a `PUT` body: the files waiting in the composer.
 * Each names itself by id; the first mention carries a `data:` URL, later ones
 * only the id. Omitted means none — a text-only client clears the files.
 */
export function readDraftAttachments(value: unknown): DraftAttachmentInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new BadRequestError("attachments 必须是数组", "invalid_draft");
  if (value.length > MAX_DRAFT_ATTACHMENTS) {
    throw new VgentServerError({ message: `草稿最多 ${MAX_DRAFT_ATTACHMENTS} 个附件`, status: 413, code: "draft_too_large" });
  }
  const seen = new Set<string>();
  return value.map((entry: unknown): DraftAttachmentInput => {
    const item = entry as Record<string, unknown> | null;
    if (item == null || typeof item !== "object") throw new BadRequestError("附件必须是对象", "invalid_draft");
    const { id, name, mediaType, size, url } = item;
    if (!isDraftKey(id) || seen.has(id)) throw new BadRequestError("附件 id 不合法或重复", "invalid_draft");
    seen.add(id);
    if (typeof name !== "string" || name === "" || name.length > 255) throw new BadRequestError("附件 name 不合法", "invalid_draft");
    if (!isDraftMediaType(mediaType)) throw new BadRequestError("附件 mediaType 不合法", "invalid_draft");
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) throw new BadRequestError("附件 size 不合法", "invalid_draft");
    if (url !== undefined) {
      if (typeof url !== "string" || !url.startsWith("data:")) throw new BadRequestError("附件 url 必须是 data URL", "invalid_draft");
      // base64 is 4/3 of the bytes; checking the string spares decoding a file that will be refused anyway.
      if (url.length > Math.ceil((MAX_DRAFT_ATTACHMENT_BYTES * 4) / 3) + 256) {
        throw new VgentServerError({
          message: `附件 ${name} 超过 ${MAX_DRAFT_ATTACHMENT_BYTES / 1024 / 1024} MB`,
          status: 413,
          code: "draft_too_large",
        });
      }
    }
    return { id, name, mediaType, size, ...(url === undefined ? {} : { url }) };
  });
}

/** 界面偏好 from a settings body. `null` puts the default back; anything unknown is a 400. */
export function readTheme(value: unknown): UiTheme | undefined {
  if (value == null) return undefined;
  if (value !== "dark" && value !== "light" && value !== "system") {
    throw new BadRequestError('theme 只能是 "dark"、"light" 或 "system"', "invalid_theme");
  }
  return value;
}

export function readDensity(value: unknown): UiDensity | undefined {
  if (value == null) return undefined;
  if (value !== "comfortable" && value !== "compact") {
    throw new BadRequestError('density 只能是 "comfortable" 或 "compact"', "invalid_density");
  }
  return value;
}

/** The plan document from a `PUT` body: a string, and not an absurd one. */
export function readPlanContent(value: unknown): string {
  if (typeof value !== "string") throw new BadRequestError("content 必须是字符串", "invalid_plan");
  if (Buffer.byteLength(value, "utf8") > MAX_PLAN_BYTES) {
    throw new VgentServerError({ message: `计划文档超过 ${MAX_PLAN_BYTES / 1024} KB`, status: 413, code: "plan_too_large" });
  }
  return value;
}

export const PICK_KINDS = ["folder", "file"] as const;
export type PickKind = (typeof PICK_KINDS)[number];

/** Defaults to `"folder"`, the route's original (and only) behaviour. */
export function asPickKind(value: unknown): PickKind {
  if (value === undefined) return "folder";
  if (typeof value === "string" && (PICK_KINDS as readonly string[]).includes(value)) return value as PickKind;
  throw new BadRequestError('kind 只能是 "folder" 或 "file"', "invalid_pick_kind");
}

/** One tool name for the global allowlist, from a request body or a URL segment. */
export function readToolName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name === "") throw new BadRequestError("tool 必须是非空字符串", "invalid_tool");
  return name;
}

/** An endpoint's identity for comparison: scheme, host and path, without a trailing slash. */
export function endpointIdentity(value: string): string {
  try {
    const url = new URL(value.trim());
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return value.trim().replace(/\/+$/, "");
  }
}

/** The whole global allowlist from a settings body: non-empty names, deduped. */
export function readAllowlist(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || name.trim() === "")) {
    throw new BadRequestError("allowlist 只能是非空字符串的数组", "invalid_allowlist");
  }
  return [...new Set((value as string[]).map((name) => name.trim()))];
}

/** The worktree cap from a settings body. `null` restores the built-in default. */
export function readWorktreeMaxCount(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new BadRequestError("worktreeMaxCount 必须是不小于 1 的整数", "invalid_worktree_max_count");
  }
  return value;
}

/** `mcpServers` from a request body, as a 400 instead of an exception. */
export function readMcpServers(value: unknown) {
  try {
    return asMcpServers(value);
  } catch (error) {
    throw new BadRequestError(`mcpServers 不合法: ${error instanceof Error ? error.message : String(error)}`, "invalid_mcp_servers");
  }
}

export function readComputerUseProvider(value: unknown): "cua" | undefined {
  if (value == null) return undefined;
  if (value === "cua") return value;
  throw new BadRequestError("computerUseProvider 只能是 cua 或 null", "invalid_computer_use_provider");
}
