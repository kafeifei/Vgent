import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SubscriptionAuthStatus } from "@vgent/providers";
import type { ClaudeLoginStatus } from "../subscriptions.js";
import { createGitHubAccounts } from "./github.js";
import { createAccountRegistry, type AccountRegistry } from "./registry.js";
import { createAccountService } from "./service.js";
import { copilotEntry, createCopilotAccess, fitLevel } from "./copilot.js";
import { LapsedTokenError, parseClaudeUsage, parseCodexUsage, parseCopilotUsage } from "./usage.js";
import { USAGE_FALLBACK_INTERVAL } from "./usage-cache.js";

const signedOutCodex = async () => ({ codex: { available: false, source: null } });
function remoteFixture() {
  let loggedIn = true, revision = 0;
  return {
    getState: async () => ({ account: loggedIn ? { username: "example", name: "Example" } : null }),
    githubAccess: async () => { if (!loggedIn) throw new Error("signed out"); return { accessToken: "one-github-login", accountId: "123", revision }; },
    logout: async () => { loggedIn = false; revision++; },
  };
}

describe("quota adapters", () => {
  it("keeps missing data unknown, preserves real zeros and never invents reset dates", () => {
    expect(parseCodexUsage({}).status).toBe("unavailable");
    const codex = parseCodexUsage({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 2000000000 } } });
    expect(codex.windows[0]).toMatchObject({ usedPercent: 0, label: "5 小时", resetsAt: new Date(2000000000000).toISOString() });
    expect(parseClaudeUsage({ five_hour: null, seven_day: { utilization: 31, resets_at: null } }).windows).toEqual([{ id: "seven_day", label: "每周", usedPercent: 31 }]);
    expect(parseCopilotUsage({ quota_snapshots: { chat: { unlimited: true } } }).windows).toEqual([{ id: "chat", label: "聊天", unlimited: true }]);
  });
  it("maps model-specific windows, extra spending and AI credits without double counting", () => {
    const claude = parseClaudeUsage({ seven_day_opus: { utilization: 65 }, extra_usage: { is_enabled: true, used_credits: 250, monthly_limit: 1000, utilization: 25 } });
    expect(claude.windows[1]).toMatchObject({ used: 2.5, limit: 10, unit: "USD" });
    const copilot = parseCopilotUsage({ quota_snapshots: { premium_interactions: { percent_remaining: 72, credits_used: 40 }, chat: { unlimited: true, credits_used: 40 } } });
    expect(copilot.windows[0]?.usedPercent).toBe(28);
    expect(copilot.windows.filter(w => w.id === "ai-credits")).toHaveLength(1);
  });
});

/** A fake keychain and GitHub, behind the real GitHub account store. */
function githubFixture(registry: AccountRegistry, users: Array<{ id: number; username: string }> = [{ id: 7, username: "octo" }]) {
  const items = new Map<string, string>();
  let next = 0;
  const command = vi.fn(async (args: string[], input?: string) => {
    if (input != null) {
      const [, , , account, , , , value] = input.trim().split(" ");
      items.set(account!, value!);
      return "";
    }
    const account = args[args.indexOf("-a") + 1]!;
    if (args[0] === "delete-generic-password") { items.delete(account); return ""; }
    const value = items.get(account);
    if (value == null) throw Object.assign(new Error("not found"), { code: 44 });
    return value;
  });
  const client = {
    beginGitHubLogin: async () => ({ deviceCode: "device", userCode: "ABCD-EFGH", verificationUri: "https://github.com/login/device", expiresAt: Date.now() + 60_000, interval: 1 }),
    waitGitHubLogin: async () => ({ accessToken: `token-${next++}` }),
    getGitHubAccount: async (token: string) => {
      const index = Number(token.slice("token-".length));
      const user = users[Math.min(index, users.length - 1)]!;
      return { ...user, name: user.username };
    },
    refreshGitHubCredential: async () => ({ accessToken: "refreshed" }),
    exchangeGitHubCode: async () => ({ status: "pending" as const }),
  };
  const github = createGitHubAccounts({ dataDir: "/isolated/vgent", registry, command, client, platform: "darwin" });
  return { github, items, command };
}

const probeByDir = (who: Record<string, ClaudeLoginStatus>) => async (env?: NodeJS.ProcessEnv): Promise<ClaudeLoginStatus> => who[env?.CLAUDE_CONFIG_DIR ?? "machine"] ?? { loggedIn: false };

async function serviceFixture(options: { claude?: Record<string, ClaudeLoginStatus>; users?: Array<{ id: number; username: string }>; fetch?: typeof fetch; claudeToken?: (home: string | undefined) => Promise<string | undefined> } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "vgent-accounts-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const registry = createAccountRegistry(dataDir);
  const { github, items } = githubFixture(registry, options.users);
  const claude = { ...(options.claude ?? {}) };
  const codex: Record<string, SubscriptionAuthStatus> = {};
  const logouts: Array<string | undefined> = [];
  const logins: Array<{ home: string | undefined; finish: () => void; fail: () => void }> = [];
  const service = createAccountService({
    dataDir, registry, github,
    probeClaude: probeByDir(claude),
    probeCodex: async ({ env } = {}) => ({ codex: codex[env?.CODEX_HOME ?? ""] ?? { available: false, source: null } }),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.claudeToken ? { claudeToken: options.claudeToken } : {}),
    cli: {
      login: async (_kind, home) => {
        let finish!: () => void, fail!: () => void;
        const done = new Promise<void>((resolve, reject) => { finish = resolve; fail = () => reject(new Error("exit 1")); });
        done.catch(() => {});
        logins.push({ home, finish, fail });
        return { url: () => "https://claude.ai/oauth/authorize?x=1", done, cancel: () => fail() };
      },
      logout: async (kind, home) => {
        logouts.push(home);
        if (kind === "claude") delete claude[home ?? "machine"];
        else delete codex[home!];
      },
    },
  });
  return { dataDir, registry, service, claude, codex, logins, logouts, items };
}

async function cliAccountFixture(kind: "claude" | "codex") {
  const fixture = await serviceFixture();
  const homeOf = (id: string) => kind === "codex" ? fixture.service.codexHome(id) : id === "claude" ? undefined : join(fixture.dataDir, "accounts", id);
  const signIn = (id: string, email = "a@example.com", group = "o1") => {
    const home = homeOf(id);
    if (kind === "claude") fixture.claude[home ?? "machine"] = { loggedIn: true, email, orgId: group };
    else fixture.codex[home!] = { available: true, source: null, email, accountId: group };
  };
  return { ...fixture, homeOf, signIn };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

describe("account service", () => {
  it("uses passive data on identity reads and forced refreshes without upstream requests; old reporters expire on account changes", async () => {
    const fetcher = vi.fn(async () => Response.json({ quota_snapshots: { chat: { unlimited: true } } })) as unknown as typeof fetch;
    const { service, registry, items } = await serviceFixture({ fetch: fetcher });
    await registry.add({ id: "github", kind: "github" });
    items.set("github", Buffer.from(JSON.stringify({ accessToken: "token-0" })).toString("base64"));
    const report = await service.bindUsage("github");
    await report(parseCopilotUsage({ quota_snapshots: { premium_interactions: { percent_remaining: 70 } } }));
    expect((await service.list()).accounts[0]?.usage?.windows[0]?.usedPercent).toBe(30);
    await service.list({ usage: true, refresh: true });
    await service.list({ usage: true, refresh: true });
    expect(fetcher).not.toHaveBeenCalled();
    service.invalidate();
    await report(parseCopilotUsage({ quota_snapshots: { premium_interactions: { percent_remaining: 5 } } }));
    expect((await service.list()).accounts[0]?.usage?.windows[0]?.usedPercent).toBe(30);
  });

  it("lists the machine's login and every added account, and projects no secrets", async () => {
    const { registry, dataDir } = await serviceFixture();
    const home = join(dataDir, "accounts", "claude-0a1b2c3d");
    await registry.add({ id: "claude-0a1b2c3d", kind: "claude" });
    const probe = probeByDir({ machine: { loggedIn: true, email: "a@example.com", orgId: "o1" }, [home]: { loggedIn: true, email: "b@example.com", orgId: "o2" } });
    const listed = createAccountService({ dataDir, registry, probeClaude: probe, probeCodex: signedOutCodex });
    const snapshot = await listed.list();
    expect(snapshot.accounts.map((a) => [a.id, a.kind, a.email, a.machine ?? false])).toEqual([
      ["claude", "claude", "a@example.com", true],
      ["claude-0a1b2c3d", "claude", "b@example.com", false],
    ]);
    expect(snapshot.accounts[0]?.uses).toEqual([{ id: "models", enabled: true }]);
    expect(JSON.stringify(snapshot)).not.toContain("orgId");
  });

  it("signs a second Claude account in to a directory of its own, and keeps it", async () => {
    const { service, claude, logins, registry, dataDir } = await serviceFixture({ claude: { machine: { loggedIn: true, email: "a@example.com", orgId: "o1" } } });
    const started = await service.startLogin("claude");
    expect(started).toMatchObject({ kind: "claude", state: "running", url: "https://claude.ai/oauth/authorize?x=1" });
    const home = logins[0]!.home!;
    expect(home.startsWith(join(dataDir, "accounts", "claude-"))).toBe(true);
    claude[home] = { loggedIn: true, email: "b@example.com", orgId: "o2" };
    logins[0]!.finish();
    await vi.waitFor(() => expect(service.loginStatus().state).toBe("succeeded"));
    const id = service.loginStatus().accountId!;
    expect(id).toMatch(/^claude-[0-9a-f]{8}$/);
    expect((await registry.list()).map((record) => record.id)).toEqual([id]);
    expect((await service.list({ refresh: true })).accounts.map((a) => a.email)).toEqual(["a@example.com", "b@example.com"]);
  });

  it("undoes a second login as someone already here", async () => {
    const { service, claude, logins, logouts, registry } = await serviceFixture({ claude: { machine: { loggedIn: true, email: "a@example.com", orgId: "o1" } } });
    await service.startLogin("claude");
    const home = logins[0]!.home!;
    claude[home] = { loggedIn: true, email: "a@example.com", orgId: "o1" };
    logins[0]!.finish();
    await vi.waitFor(() => expect(service.loginStatus().state).toBe("failed"));
    expect(service.loginStatus().error).toContain("已经添加过了");
    expect(logouts).toEqual([home]);
    expect(await registry.list()).toEqual([]);
    await expect(access(home)).rejects.toThrow();
  });

  describe.each(["claude", "codex"] as const)("%s login recovery", (kind) => {
    it.each([false, true])("rejects a duplicate when an empty machine slot is signed in (re-login: %s)", async relogin => {
      const { service, registry, signIn, logins, logouts, homeOf } = await cliAccountFixture(kind);
      const existing = `${kind}-0a1b2c3d`;
      await registry.add({ id: existing, kind });
      signIn(existing);
      await service.startLogin(kind, relogin ? kind : undefined);
      expect(logins[0]?.home).toBe(homeOf(kind));
      signIn(kind);
      logins[0]!.finish();
      await vi.waitFor(() => expect(service.loginStatus().state).toBe("failed"));
      expect(service.loginStatus().error).toContain("已经添加过了");
      expect(logouts).toEqual([homeOf(kind)]);
      expect((await service.list({ refresh: true })).accounts.map(a => a.id)).toEqual([existing]);
    });

    it("rejects a re-login into another account's identity and keeps the account's switches", async () => {
      const { service, registry, signIn, logins, logouts, homeOf } = await cliAccountFixture(kind);
      const target = `${kind}-0a1b2c3d`;
      signIn(kind);
      await registry.add({ id: target, kind, uses: { models: false } });
      signIn(target, "b@example.com", "o2");
      await service.startLogin(kind, target);
      signIn(target);
      logins[0]!.finish();
      await vi.waitFor(() => expect(service.loginStatus().state).toBe("failed"));
      expect(service.loginStatus().error).toContain("已经添加过了");
      expect(logouts).toEqual([homeOf(target)]);
      expect(await registry.get(target)).toMatchObject({ uses: { models: false } });
      const accounts = (await service.list({ refresh: true })).accounts;
      expect(accounts.find(a => a.id === kind)?.loggedIn).toBe(true);
      expect(accounts.find(a => a.id === target)?.loggedIn).toBe(false);
    });

    it("renews the original slot without duplicating it or confusing another workspace on the same email", async () => {
      const { service, registry, signIn, logins, logouts, homeOf } = await cliAccountFixture(kind);
      const target = `${kind}-0a1b2c3d`;
      signIn(kind);
      await registry.add({ id: target, kind, uses: { models: false } });
      signIn(target, "a@example.com", "o2");
      await service.startLogin(kind, target);
      expect(logins[0]?.home).toBe(homeOf(target));
      logins[0]!.finish();
      await vi.waitFor(() => expect(service.loginStatus()).toMatchObject({ state: "succeeded", accountId: target }));
      expect(logouts).toEqual([]);
      expect(await registry.list()).toEqual([expect.objectContaining({ id: target, uses: { models: false } })]);
      expect((await service.list({ refresh: true })).accounts.map(a => a.id)).toEqual([kind, target]);
    });

    it("restores a missing account at the id pinned by the task, and cleans up an unsuccessful recovery", async () => {
      const { service, registry, signIn, logins, homeOf } = await cliAccountFixture(kind);
      const target = `${kind}-0a1b2c3d`;
      signIn(kind);
      await mkdir(homeOf(target)!, { recursive: true });
      await service.startLogin(kind, target);
      logins[0]!.fail();
      await vi.waitFor(() => expect(service.loginStatus().state).toBe("failed"));
      await expect(access(homeOf(target)!)).rejects.toThrow();
      expect(await registry.list()).toEqual([]);
      await service.startLogin(kind, target);
      signIn(target, "b@example.com", "o2");
      logins[1]!.finish();
      await vi.waitFor(() => expect(service.loginStatus()).toMatchObject({ state: "succeeded", accountId: target }));
      expect((await registry.list()).map(a => a.id)).toEqual([target]);
      expect((await service.list({ refresh: true })).accounts.map(a => a.id)).toEqual([kind, target]);
    });
  });

  it("signs in to the machine's own login while it is free, and cancels cleanly", async () => {
    const { service, logins } = await serviceFixture();
    await service.startLogin("claude");
    expect(logins[0]?.home).toBeUndefined();
    expect(service.cancelLogin()).toEqual({ state: "idle" });
  });

  it("switches a use off for one account only, and signs an added account out with its directory", async () => {
    const { service, registry, dataDir, logouts } = await serviceFixture();
    const home = join(dataDir, "accounts", "claude-0a1b2c3d");
    await mkdir(home, { recursive: true });
    await registry.add({ id: "claude-0a1b2c3d", kind: "claude" });
    await service.setUse("claude-0a1b2c3d", "models", false);
    expect((await registry.get("claude-0a1b2c3d"))?.uses).toEqual({ models: false });
    await expect(service.setUse("claude", "remote", true)).rejects.toThrow("没有这个用途");
    await service.logout("claude-0a1b2c3d");
    expect(logouts).toEqual([home]);
    expect(await registry.list()).toEqual([]);
    await expect(access(home)).rejects.toThrow();
  });

  it("keeps each GitHub account apart, renews a login for the same user, and forgets one on sign-out", async () => {
    const { service, registry, items } = await serviceFixture({ users: [{ id: 7, username: "octo" }, { id: 8, username: "cat" }, { id: 7, username: "octo" }] });
    const signIn = async () => {
      const started = await service.startLogin("github");
      expect(started).toMatchObject({ state: "running", userCode: "ABCD-EFGH" });
      await vi.waitFor(() => expect(service.loginStatus().state).toBe("succeeded"));
      return service.loginStatus().accountId!;
    };
    expect(await signIn()).toBe("github");
    const second = await signIn();
    expect(second).toMatch(/^github-[0-9a-f]{8}$/);
    expect(await signIn()).toBe("github");
    expect((await registry.list()).map((record) => record.id)).toEqual(["github", second]);
    expect([...items.keys()].sort()).toEqual(["github", second].sort());
    expect(JSON.stringify(await service.list({ refresh: true }))).not.toContain("token-");
    await service.logout("github");
    expect([...items.keys()]).toEqual([second]);
    expect((await service.list({ refresh: true })).accounts.map((a) => a.username)).toEqual(["cat"]);
  });

  it("drops the per-engine switches an earlier build kept, and keeps a switched-off account off", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vgent-accounts-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    await writeFile(join(dataDir, "accounts.json"), JSON.stringify({ version: 1, accounts: [
      { id: "codex-0a1b2c3d", kind: "codex", uses: { vgent: false }, addedAt: "2026-09-29T00:00:00.000Z" },
      { id: "claude-0a1b2c3d", kind: "claude", uses: { models: false, "claude-code": false }, addedAt: "2026-09-29T00:00:00.000Z" },
    ] }));
    const registry = createAccountRegistry(dataDir);
    expect((await registry.get("codex-0a1b2c3d"))?.uses).toBeUndefined();
    expect((await registry.get("claude-0a1b2c3d"))?.uses).toEqual({ models: false });
  });

  it("does not read subscription credentials for a Claude API-key login", async () => {
    const token = vi.fn();
    const dataDir = await mkdtemp(join(tmpdir(), "vgent-accounts-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const service = createAccountService({ dataDir, probeClaude: async () => ({ loggedIn: true, method: "api_key" }), probeCodex: signedOutCodex, claudeToken: token });
    const result = await service.list({ usage: true });
    expect(result.accounts[0]?.method).toBe("api_key"); expect(token).not.toHaveBeenCalled();
  });

  it("does not call a lapsed stored token a lost login, and asks a fresh login for its quota at once", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      let token = async (): Promise<string | undefined> => { throw new LapsedTokenError(); };
      let status = 200;
      const fetcher = vi.fn(async (url: string) => status !== 200 ? new Response(null, { status })
        : url.endsWith("/profile") ? Response.json({ account: { email: "a@example.com" } }) : Response.json({ five_hour: { utilization: 40 } })) as unknown as typeof fetch;
      const { service, logins } = await serviceFixture({ claude: { machine: { loggedIn: true, email: "a@example.com" } }, fetch: fetcher, claudeToken: () => token() });
      const lapsed = (await service.list({ usage: true })).accounts[0]?.usage;
      expect(lapsed?.status).toBe("unavailable");
      expect(fetcher).not.toHaveBeenCalled();

      now += USAGE_FALLBACK_INTERVAL;
      token = async () => "revoked";
      status = 401;
      expect((await service.list({ usage: true, refresh: true })).accounts[0]?.usage?.status).toBe("reauth");

      await service.startLogin("claude", "claude");
      status = 200;
      logins[0]!.finish();
      await vi.waitFor(() => expect(service.loginStatus()).toMatchObject({ state: "succeeded", accountId: "claude" }));
      const renewed = (await service.list({ usage: true })).accounts[0]?.usage;
      expect(renewed?.status).toBe("ready");
      expect(renewed?.windows[0]?.usedPercent).toBe(40);
    } finally { clock.mockRestore(); }
  });

  it("identity-only reads retain quotas without postponing their next refresh", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const fetcher = vi.fn(async () => Response.json({ copilot_plan: "individual", quota_snapshots: { chat: { unlimited: true } } })) as unknown as typeof fetch;
      const { service, registry, items } = await serviceFixture({ fetch: fetcher });
      await registry.add({ id: "github", kind: "github" });
      items.set("github", Buffer.from(JSON.stringify({ accessToken: "token-0" })).toString("base64"));
      const full = await service.list({ usage: true });
      now += 61_000;
      const identity = await service.list();
      expect(identity.accounts[0]?.usage).toEqual(full.accounts[0]?.usage);
      expect(identity.accounts[0]?.plan).toBe("individual");
      await service.list({ usage: true });
      expect(fetcher).toHaveBeenCalledTimes(1);
      now += USAGE_FALLBACK_INTERVAL;
      await service.list({ usage: true });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { clock.mockRestore(); }
  });
});

describe("GitHub credentials", () => {
  it("sends the credential over stdin, never argv, and reads back what was saved", async () => {
    const registry = createAccountRegistry(await mkdtemp(join(tmpdir(), "vgent-accounts-")));
    const { github, command } = githubFixture(registry);
    const { done } = await github.beginLogin(new AbortController().signal);
    await done;
    const write = command.mock.calls.find(([args]) => args[0] === "-i");
    expect(write?.[1]).toContain("add-generic-password -U -a github");
    expect(JSON.stringify(command.mock.calls.map(([args]) => args))).not.toContain(Buffer.from(JSON.stringify({ accessToken: "token-0" })).toString("base64"));
    expect(await github.token("github")).toBe("token-0");
  });

  it("each data directory uses its own keychain item", async () => {
    const names: string[] = [];
    for (const dataDir of ["/isolated/vgent-a", "/isolated/vgent-b"]) {
      const github = createGitHubAccounts({ dataDir, registry: createAccountRegistry(await mkdtemp(join(tmpdir(), "vgent-accounts-"))), platform: "darwin", command: async (args) => {
        names.push(args[args.indexOf("-s") + 1]!);
        throw Object.assign(new Error("not found"), { code: 44 });
      } });
      await expect(github.token("github")).rejects.toThrow("not signed in");
    }
    expect(names.every((name) => name.startsWith("dev.vgent.remote."))).toBe(true);
    expect(names[0]).not.toBe(names[1]);
  });
});

/** One entry of Copilot's `/models`, the way it answers today. */
const copilotModel = (id: string, endpoints: string[], extra: { effort?: string[]; prompt?: number; context?: number; output?: number; vendor?: string } = {}) => ({
  id, name: id.toUpperCase(), ...(extra.vendor != null ? { vendor: extra.vendor } : {}), supported_endpoints: endpoints,
  capabilities: { type: "chat", limits: { max_context_window_tokens: extra.context ?? 328_000, max_prompt_tokens: extra.prompt ?? 200_000, max_output_tokens: extra.output ?? 128_000 }, supports: { tool_calls: true, ...(extra.effort != null ? { reasoning_effort: extra.effort } : {}) } },
});

describe("Copilot model access", () => {
  it("derives model access from the same GitHub login and rejects calls after logout", async () => {
    const remote = remoteFixture(), sent: { url: string; authorization: string | null }[] = [];
    const access = createCopilotAccess(remote.githubAccess, async (input, init) => {
      const url = String(input), authorization = new Headers(init?.headers).get("Authorization");
      sent.push({ url, authorization });
      if (url.endsWith("/token")) return Response.json({ token: "derived", expires_at: Date.now() / 1000 + 600 });
      if (url.endsWith("/models")) return Response.json({ data: [
        { id: "usable", capabilities: { type: "chat", supports: { tool_calls: true } }, supported_endpoints: ["/chat/completions"] },
        { id: "responses-only", capabilities: { type: "chat", supports: { tool_calls: true } }, supported_endpoints: ["/responses"] },
      ] });
      return Response.json({ id: "fixture", created: 1, model: "usable", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    });
    const models = await access.models();
    expect(models.map(m => [m.id, m.protocols])).toEqual([["usable", ["chat-completions"]], ["responses-only", ["responses"]]]);
    const { generateText } = await import("ai");
    const result = await generateText({ model: await access.model("usable"), prompt: "test", maxRetries: 0 });
    expect(result.text).toBe("ok");
    expect(sent[0]?.authorization).toBe("Bearer one-github-login");
    expect(sent.at(-1)?.authorization).toBe("Bearer derived");
    expect(sent.at(-1)?.url).toBe("https://api.githubcopilot.com/chat/completions");
    await remote.logout();
    await expect(access.available()).rejects.toThrow("signed out");
  });

  it("reads each model's prompt limit, effort levels, maker and protocols, and offers it to the engines that speak one", async () => {
    const access = createCopilotAccess(remoteFixture().githubAccess, async (input) => {
      const url = String(input);
      if (url.endsWith("/token")) return Response.json({ token: "derived", expires_at: Date.now() / 1000 + 600 });
      return Response.json({ data: [
        copilotModel("claude", ["/v1/messages", "/chat/completions"], { effort: ["low", "medium", "high", "xhigh", "max"], vendor: "Anthropic" }),
        copilotModel("gpt", ["/responses", "ws:/responses"], { effort: ["none", "low", "medium", "high", "xhigh", "max"], prompt: 272_000, context: 400_000, vendor: "Azure OpenAI" }),
        copilotModel("gemini", ["/chat/completions"], { effort: ["low", "medium", "high"], vendor: "Google" }),
        copilotModel("haiku", ["/chat/completions", "/v1/messages"], { prompt: 128_000, context: 200_000, vendor: "Anthropic" }),
        { ...copilotModel("old", ["/chat/completions"]), capabilities: { type: "chat", limits: { max_context_window_tokens: 128_000, max_output_tokens: 16_000 }, supports: { tool_calls: true } } },
      ] });
    });
    const models = await access.models();
    // The prompt limit, not the context window that counts the reply too; without one, the window less the reply.
    expect(models.map(m => [m.id, m.contextWindow])).toEqual([["claude", 200_000], ["gpt", 272_000], ["gemini", 200_000], ["haiku", 128_000], ["old", 112_000]]);
    expect(models.map(m => m.vendor)).toEqual(["anthropic", "openai", "google", "anthropic", undefined]);
    const offered = (engine: Parameters<typeof copilotEntry>[1]) => models.flatMap(m => copilotEntry(m, engine)?.id ?? []);
    expect(offered("claude-code")).toEqual(["github-copilot:claude", "github-copilot:haiku"]);
    expect(offered("codex")).toEqual(["github-copilot:gpt"]);
    expect(offered("opencode")).toEqual(models.map(m => `github-copilot:${m.id}`));
    expect(offered("vgent")).toEqual(models.map(m => `github-copilot:${m.id}`));
    // The levels the engine can carry, and none at all for a model that takes none.
    const claude = models[0]!, haiku = models[3]!;
    expect(copilotEntry(claude, "vgent")).toMatchObject({ reasoningLevels: ["low", "medium", "high", "xhigh"], defaultReasoningLevel: "high", contextWindow: 200_000, vendor: "anthropic", modelKey: "github-copilot/claude" });
    expect(copilotEntry(claude, "claude-code")?.reasoningLevels).toContain("max");
    expect(copilotEntry(haiku, "vgent")).not.toHaveProperty("reasoningLevels");
  });

  it("sends each request to the account's own host with an effort the model takes, and counts a tool result as the agent's", async () => {
    const sent: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
    const access = createCopilotAccess(remoteFixture().githubAccess, async (input, init) => {
      const url = String(input);
      if (url.endsWith("/token")) return Response.json({ token: "derived", expires_at: Date.now() / 1000 + 600, endpoints: { api: "https://api.individual.githubcopilot.com" } });
      if (url.endsWith("/models")) return Response.json({ data: [
        copilotModel("claude", ["/v1/messages"], { effort: ["low", "medium", "high"] }),
        copilotModel("haiku", ["/v1/messages"]),
        copilotModel("gpt", ["/responses"], { effort: ["none", "low", "medium", "high", "xhigh"] }),
      ] });
      sent.push({ url, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
      return Response.json({});
    });
    const post = (path: string, body: unknown) => access.fetch(`https://api.githubcopilot.com${path}`, { method: "POST", headers: { "x-api-key": "relay-key" }, body: JSON.stringify(body) });
    await post("/v1/messages", { model: "claude", output_config: { effort: "max" }, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }, { type: "text", text: "<reminder>" }] }] });
    await post("/v1/messages", { model: "haiku", output_config: { effort: "high" }, messages: [{ role: "user", content: "hi" }] });
    await post("/responses", { model: "gpt", reasoning: { effort: "max", summary: "auto" }, input: [{ role: "user", content: "hi" }, { type: "function_call_output", call_id: "c", output: "x" }] });
    await post("/responses", { model: "gpt", reasoning: { effort: "minimal" }, input: [{ role: "user", content: "hi" }] });
    expect(sent.map(s => s.url)).toEqual(["/v1/messages", "/v1/messages", "/responses", "/responses"].map(path => `https://api.individual.githubcopilot.com${path}`));
    expect(sent.map(s => s.body.output_config ?? s.body.reasoning)).toEqual([{ effort: "high" }, {}, { effort: "xhigh", summary: "auto" }, { effort: "none" }]);
    expect(sent.map(s => s.headers.get("X-Initiator"))).toEqual(["agent", "user", "agent", "user"]);
    expect(sent.every(s => s.headers.get("x-api-key") == null && s.headers.get("Authorization") === "Bearer derived")).toBe(true);
    await expect(access.fetch("https://example.com/v1/messages", {})).rejects.toThrow("Unexpected Copilot endpoint");
  });

  it("fits an effort level to what a model offers", () => {
    expect(fitLevel("high", ["low", "medium", "high"])).toBe("high");
    expect(fitLevel("max", ["low", "medium", "high", "xhigh"])).toBe("xhigh");
    expect(fitLevel("medium", ["low", "high", "max"])).toBe("low");
    expect(fitLevel("minimal", ["low", "high"])).toBe("low");
    expect(fitLevel("high", [])).toBeUndefined();
  });
});

it("executes Responses-only Copilot models, including a tool continuation, using the same login", async () => {
  const bodies: Record<string, unknown>[] = [], initiators: (string | null)[] = [];
  const access = createCopilotAccess(remoteFixture().githubAccess, async (input, init) => {
    const url = String(input);
    if (url.endsWith("/token")) return Response.json({ token: "derived", expires_at: Date.now() / 1000 + 600 });
    if (url.endsWith("/models")) return Response.json({ data: [
      { id: "responses-only", capabilities: { type: "chat", supports: { tool_calls: true } }, supported_endpoints: ["/responses"] },
      { id: "disabled", capabilities: { type: "chat", supports: { tool_calls: true } }, policy: { state: "disabled" }, supported_endpoints: ["/responses"] },
    ] });
    expect(url).toBe("https://api.githubcopilot.com/responses");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer derived");
    bodies.push(JSON.parse(String(init?.body)));
    initiators.push(new Headers(init?.headers).get("X-Initiator"));
    const output = bodies.length === 1
      ? [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}", status: "completed" }]
      : [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }];
    return Response.json({ id: `resp_${bodies.length}`, created_at: 1, model: "responses-only", status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  });
  const { generateText, tool, jsonSchema, stepCountIs } = await import("ai");
  const result = await generateText({ model: await access.model("responses-only"), prompt: "read it", maxRetries: 0,
    tools: { read: tool({ inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {} }), execute: async () => "file contents" }) }, stopWhen: stepCountIs(2) });
  expect(result.text).toBe("ok");
  expect(bodies.map(b => b.store)).toEqual([false, false]);
  expect(initiators).toEqual(["user", "agent"]);
  expect(bodies[1]?.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_1", output: "file contents" }));
  await expect(access.model("disabled")).rejects.toThrow("unavailable");
});
