/** 设置: the global settings and their single-field writes (model picks, provider order, engine options, the allowlist), and the computer-use driver. */
import type { Hono } from "hono";
import { getCuaStatus, requestCuaPermissions, startCuaDriver, testCuaDriver } from "../computer-use/cua.js";
import { ENGINE_OPTION_DEFAULTS, readEngineOption, type EngineOptionKey } from "../engine-options.js";
import { BadRequestError } from "../errors.js";
import { mergeModelPick, type ModelPickPatch, type SettingsPatch } from "../store/settings.js";
import {
  asPermissionMode,
  readAllowlist,
  readComputerUseProvider,
  readContextWindow,
  readDensity,
  readMcpServers,
  readReasoningEffort,
  readServiceTier,
  readTheme,
  readToolName,
  readWorktreeMaxCount,
} from "./body.js";
import type { RouteDeps } from "./deps.js";

export function registerSettingsRoutes(app: Hono, deps: Pick<RouteDeps, "settings" | "asEngine">): void {
  const { settings, asEngine } = deps;

  app.get("/api/settings", async (c) => c.json(await settings.get()));

  app.put("/api/settings", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if ("defaultWorkspace" in (body ?? {}) && body?.defaultWorkspace != null && body.defaultWorkspace !== "project" && body.defaultWorkspace !== "worktree") {
      throw new BadRequestError('defaultWorkspace 只能是 "project" 或 "worktree"', "invalid_default_workspace");
    }
    const patch: SettingsPatch = {
      ...(asEngine(body?.defaultEngine) != null ? { defaultEngine: asEngine(body?.defaultEngine)! } : {}),
      ...(asPermissionMode(body?.runMode) != null ? { runMode: asPermissionMode(body?.runMode)! } : {}),
      ...("allowlist" in (body ?? {}) ? { allowlist: readAllowlist(body?.allowlist) } : {}),
      ...("defaultModel" in (body ?? {}) ? { defaultModel: typeof body?.defaultModel === "string" ? body.defaultModel : undefined } : {}),
      // 系统通知: anything but `false` is「开」, which is the absence of the field.
      ...("systemNotifications" in (body ?? {})
        ? { systemNotifications: body?.systemNotifications === false ? false : undefined }
        : {}),
      // Unlike the scalars above, a malformed server list is rejected rather
      // than dropped: silently ignoring it would look exactly like an MCP
      // server whose tools never showed up.
      // Same convention as 系统通知: absent is on, only `false` is stored.
      ...("autoUpgradeRuntimes" in (body ?? {})
        ? { autoUpgradeRuntimes: body?.autoUpgradeRuntimes === false ? false : undefined }
        : {}),
      ...("mcpServers" in (body ?? {}) ? { mcpServers: readMcpServers(body?.mcpServers) } : {}),
      ...("computerUseProvider" in (body ?? {})
        ? { computerUseProvider: readComputerUseProvider(body?.computerUseProvider) }
        : {}),
      ...("worktreeMaxCount" in (body ?? {}) ? { worktreeMaxCount: readWorktreeMaxCount(body?.worktreeMaxCount) } : {}),
      ...("defaultWorkspace" in (body ?? {}) ? { defaultWorkspace: body?.defaultWorkspace as SettingsPatch["defaultWorkspace"] } : {}),
      // 界面偏好: the title bar's two toggles write them here, so they survive
      // the desktop shell's per-launch origin.
      ...("theme" in (body ?? {}) ? { theme: readTheme(body?.theme) } : {}),
      ...("density" in (body ?? {}) ? { density: readDensity(body?.density) } : {}),
    };
    return c.json(await settings.update(patch));
  });

  app.get("/api/computer-use/cua/status", async (c) => c.json(await getCuaStatus()));
  app.post("/api/computer-use/cua/start", async (c) => c.json(await startCuaDriver()));
  app.post("/api/computer-use/cua/permissions", async (c) => c.json(await requestCuaPermissions()));
  app.post("/api/computer-use/cua/test", async (c) => c.json(await testCuaDriver()));

  // 「一直允许」 on an approval card, and the 撤销 next to it in 设置. One tool at
  // a time, because that is how the two buttons think about it.
  // 记住上次选择: one model's entry of a map, so it is a read-modify-write on
  // the server — two quick picks must not start from the same copy. Only the
  // fields sent change; `null` hands one back to the model's own default.
  app.put("/api/settings/model-picks", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    const modelKey = typeof body?.modelKey === "string" ? body.modelKey.trim() : "";
    if (modelKey === "" || modelKey.length > 300) throw new BadRequestError("需要 modelKey", "invalid_model_pick");
    const sent = (field: string) => body != null && field in body;
    const engine = asEngine(body?.engine);
    if (sent("engine") && body?.engine != null && engine == null) throw new BadRequestError("未知引擎", "invalid_model_pick");
    const patch: ModelPickPatch = {
      ...(sent("engine") ? { engine } : {}),
      ...(sent("reasoningEffort") ? { reasoningEffort: readReasoningEffort(body?.reasoningEffort) } : {}),
      ...(sent("serviceTier") ? { serviceTier: readServiceTier(body?.serviceTier) } : {}),
      ...(sent("contextWindow") ? { contextWindow: readContextWindow(body?.contextWindow) } : {}),
    };
    if (Object.keys(patch).length === 0) throw new BadRequestError("没有要记住的选项", "invalid_model_pick");
    return c.json(
      await settings.mutate((current) => {
        const { [modelKey]: before, ...others } = current.modelPicks ?? {};
        const after = mergeModelPick(before, patch);
        return { modelPicks: after == null ? others : { ...others, [modelKey]: after } };
      }),
    );
  });

  // 提供商排序: the whole order at once, as the drag on the settings page left it.
  app.put("/api/settings/provider-order", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { order?: unknown } | undefined;
    if (!Array.isArray(body?.order) || !body.order.every((id): id is string => typeof id === "string" && id !== "" && id.length <= 300)) {
      throw new BadRequestError("需要 order：提供商 id 的数组", "invalid_provider_order");
    }
    return c.json(await settings.update({ providerOrder: body.order }));
  });

  // 引擎选项: one switch of one engine, read-modify-write on the server so two
  // quick clicks cannot start from the same copy. A value equal to the
  // engine's default is not stored, so a later change of default reaches it.
  app.put("/api/settings/engine-options", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    const engine = asEngine(body?.engine);
    const key = typeof body?.key === "string" ? (body.key as EngineOptionKey) : undefined;
    const defaults = engine == null ? undefined : ENGINE_OPTION_DEFAULTS[engine];
    if (engine == null || defaults == null || key == null || !(key in defaults)) {
      throw new BadRequestError("这个引擎没有这个选项", "invalid_engine_option");
    }
    const value = readEngineOption(key, body?.value);
    if (value === undefined) throw new BadRequestError("选项的值不对", "invalid_engine_option");
    return c.json(
      await settings.mutate((current) => {
        const { [key]: _, ...others } = current.engineOptions?.[engine] ?? {};
        const options = value === defaults[key] ? others : { ...others, [key]: value };
        return { engineOptions: { ...current.engineOptions, [engine]: options } };
      }),
    );
  });

  app.post("/api/settings/allowlist", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { tool?: unknown } | undefined;
    const tool = readToolName(body?.tool);
    const current = (await settings.get()).allowlist;
    if (current.includes(tool)) return c.json(await settings.get());
    return c.json(await settings.update({ allowlist: [...current, tool] }));
  });

  app.delete("/api/settings/allowlist/:tool", async (c) => {
    // Hono has already decoded the segment; decoding again would turn `%41` into
    // `A` and throw on a lone `%` (`bash(date +%Y)`).
    const tool = readToolName(c.req.param("tool"));
    const current = (await settings.get()).allowlist;
    return c.json(await settings.update({ allowlist: current.filter((name) => name !== tool) }));
  });
}
