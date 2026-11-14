/** 账号: the Claude, Codex and GitHub accounts — listing, signing in and out, what each is used for. */
import type { Hono } from "hono";
import { AccountError } from "../accounts/service.js";
import { isAccountId } from "../accounts/spec.js";
import type { AccountKind, AccountUse } from "../accounts/types.js";
import { BadRequestError, NotFoundError, VgentServerError } from "../errors.js";
import type { RouteDeps } from "./deps.js";

export function registerAccountRoutes(app: Hono, deps: Pick<RouteDeps, "accounts" | "options" | "runtimeReady" | "harnessRuntime">): void {
  const { accounts, options, runtimeReady, harnessRuntime } = deps;

  app.get("/api/accounts", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await accounts.list({ usage: c.req.query("usage") === "1", refresh: c.req.query("refresh") === "1" }));
  });
  const accountKind = (value: unknown): AccountKind => {
    if (value === "claude" || value === "codex" || value === "github") return value;
    throw new BadRequestError("kind 只能是 claude、codex 或 github", "invalid_account_kind");
  };
  const accountFailure = (error: unknown): never => {
    if (error instanceof AccountError) throw new BadRequestError(error.message, "invalid_account");
    throw error;
  };
  // 登录: one at a time. A new account, or `accountId` to sign in to that one again.
  app.post("/api/accounts/login", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { kind?: unknown; accountId?: unknown } | undefined;
    const kind = accountKind(body?.kind);
    if (kind === "claude" && options.autoUpgradeRuntimes === true) {
      await runtimeReady;
      await harnessRuntime.install("claude-code");
    }
    if (body?.accountId != null && !isAccountId(body.accountId)) throw new BadRequestError("没有这个账号", "invalid_account");
    return c.json(await accounts.startLogin(kind, body?.accountId as string | undefined).catch(accountFailure));
  });
  app.get("/api/accounts/login", (c) => c.json(accounts.loginStatus()));
  app.delete("/api/accounts/login", (c) => c.json(accounts.cancelLogin()));
  app.delete("/api/accounts/:id", async (c) => {
    const id = c.req.param("id");
    if (!isAccountId(id)) throw new NotFoundError(`没有账号 ${JSON.stringify(id)}`, "account_not_found");
    try {
      await accounts.logout(id);
    } catch (error) {
      if (error instanceof AccountError) throw new BadRequestError(error.message, "invalid_account");
      throw new VgentServerError({ message: "退出失败，请检查命令行工具后重试", status: 502, code: "account_logout_failed" });
    }
    return c.json(await accounts.list());
  });
  app.put("/api/accounts/:id/uses", async (c) => {
    const id = c.req.param("id");
    if (!isAccountId(id)) throw new NotFoundError(`没有账号 ${JSON.stringify(id)}`, "account_not_found");
    const body = (await c.req.json().catch(() => undefined)) as { use?: unknown; enabled?: unknown } | undefined;
    if (typeof body?.use !== "string" || typeof body.enabled !== "boolean") throw new BadRequestError("需要 use 和 enabled", "invalid_account_use");
    await accounts.setUse(id, body.use as AccountUse, body.enabled).catch(accountFailure);
    return c.json(await accounts.list());
  });
}
