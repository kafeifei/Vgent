import type { Api, Model, ModelThinkingLevel, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { clampThinkingLevel, createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { ConversationStreamOptions, ModelRef } from "@earendil-works/pi-durable";
import { describeModelSpec, getCodexTokenProvider, SDK_KINDS, type ProviderAgentConfig, type ProviderConfig, type ProviderProtocol } from "@vgent/providers";
import { COPILOT_SPEC_PREFIX } from "../accounts/copilot.js";
import { splitAccountSpec } from "../accounts/spec.js";
import type { AccountId, AccountUsage } from "../accounts/types.js";
import { parseCodexRateLimitHeaders } from "../accounts/usage.js";
import { BadRequestError, EngineUnavailableError } from "../errors.js";
import { DEFAULT_REASONING_LEVEL, PROVIDER_DEFAULT_LEVEL } from "../reasoning.js";
import { NO_MODEL } from "./vgent.js";

/**
 * The provider protocols pi-ai can be pointed at a custom endpoint for: Chat
 * Completions, the Responses API and Anthropic's Messages. The rest of
 * `PROVIDER_PROTOCOLS` are vendors' own packages on the AI SDK side, and pi-ai
 * only knows those vendors at their own fixed addresses and env keys.
 */
export const PI_PROVIDER_PROTOCOLS: readonly ProviderProtocol[] = ["openai-compatible", "openai", "anthropic"];

const API_OF: Partial<Record<ProviderProtocol, Api>> = {
  "openai-compatible": "openai-completions",
  openai: "openai-responses",
  anthropic: "anthropic-messages",
};

/** What a task's model spec routes to on this engine, worked out without building anything. */
export type PiModelPlan =
  | { kind: "codex"; slug: string; accountId?: AccountId }
  | { kind: "provider"; provider: ProviderConfig; agent: ProviderAgentConfig; api: Api; modelId: string };

/**
 * Classifies a task's model for Pi Durable, or says in the user's words why it
 * cannot run here. Shared by the availability check and `create`, so the two
 * cannot disagree. Specs are the in-house engine's: a provider's model rides on
 * the endpoint configured for that engine.
 */
export function planPiModel(model: string | undefined, providers: readonly ProviderConfig[]): PiModelPlan {
  if (model == null) throw new EngineUnavailableError(NO_MODEL);
  const { accountId, spec } = splitAccountSpec(model);
  if (spec.startsWith(COPILOT_SPEC_PREFIX)) {
    throw new BadRequestError("Pi Durable 跑不了 GitHub Copilot 的模型，请换一个引擎或模型", "invalid_model");
  }
  const described = describeModelSpec(spec, providers);
  switch (described.kind) {
    case "invalid":
      throw new BadRequestError(`模型标识不合法: ${JSON.stringify(spec)}，${described.reason}`, "invalid_model");
    case "gateway":
      throw new BadRequestError(`Pi Durable 不走 AI Gateway，跑不了 ${JSON.stringify(spec)}；请换自研引擎或换一个模型`, "invalid_model");
    case "codex-subscription":
      return { kind: "codex", slug: described.modelId, ...(accountId != null ? { accountId } : {}) };
    case "provider": {
      // `describeModelSpec` has already refused a provider with no in-house endpoint.
      const agent = described.provider.agents.vgent!;
      const api = API_OF[agent.protocol];
      if (api == null) {
        throw new BadRequestError(
          `Pi Durable 接不了提供商「${described.provider.name}」的 ${SDK_KINDS[agent.protocol].label} 协议（只支持 OpenAI 兼容、OpenAI 和 Anthropic）；请换一个引擎`,
          "invalid_model",
        );
      }
      return { kind: "provider", provider: described.provider, agent, api, modelId: described.modelId };
    }
  }
}

/** What the model list says about the task's model; absent for a model it has never heard of. */
export interface PiModelFacts {
  /** The 思考 levels the list offers for it. Empty: it has no effort to set. */
  reasoningLevels?: readonly string[];
  contextWindow?: number;
  label?: string;
}

export interface PiModelRoute {
  models: Models;
  ref: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  stream: ConversationStreamOptions;
}

const PI_THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * 推理强度 as Pi's thinking level. `none` is Pi's `off`; 「不指定」 and a model
 * with no effort to set send nothing at all, which on Pi means a model declared
 * as not reasoning (see `reasons`).
 */
export function piThinkingLevel(effort: string | undefined, facts: PiModelFacts | undefined): { level: ModelThinkingLevel; reasons: boolean } {
  const available = facts?.reasoningLevels;
  if (effort === PROVIDER_DEFAULT_LEVEL || available?.length === 0) return { level: "off", reasons: false };
  let wanted = effort ?? DEFAULT_REASONING_LEVEL;
  // A task can keep an effort from its previous model. Pi rejects an extended
  // level unless this model declares it, so use the new model's own default.
  if (available != null && !available.includes(wanted)) {
    wanted = available.includes(DEFAULT_REASONING_LEVEL) ? DEFAULT_REASONING_LEVEL : available.at(-1)!;
  } else if (available == null && (wanted === "xhigh" || wanted === "max")) {
    wanted = DEFAULT_REASONING_LEVEL;
  }
  if (wanted === PROVIDER_DEFAULT_LEVEL) return { level: "off", reasons: false };
  const level = wanted === "none" ? "off" : PI_THINKING_LEVELS.find((entry) => entry === wanted) ?? "high";
  return { level, reasons: true };
}

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Window assumed for a model nothing says anything about; only Pi's own compaction threshold reads it. */
const UNKNOWN_CONTEXT_WINDOW = 128_000;

/**
 * Output cap sent to an Anthropic-compatible endpoint for a model pi-ai has no
 * row for — the Messages API requires one. The same figure the in-house engine
 * sends such endpoints; the thinking budgets are cut to fit inside it.
 */
const ANTHROPIC_COMPATIBLE_MAX_TOKENS = 16_000;
const ANTHROPIC_COMPATIBLE_BUDGETS = { minimal: 1024, low: 2048, medium: 4096, high: 8192 };

/** `xhigh` and `max` are opt-in on a pi-ai model: it sends them only when its map names them. */
function withExtendedLevels<T extends Api>(model: Model<T>, levels: readonly string[] | undefined): Model<T> {
  const extra = (["xhigh", "max"] as const).filter((level) => levels?.includes(level) === true && model.thinkingLevelMap?.[level] === undefined);
  if (extra.length === 0) return model;
  return { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, ...Object.fromEntries(extra.map((level) => [level, level])) } };
}

const hostOf = (baseURL: string): string | undefined => {
  try {
    return new URL(baseURL).hostname;
  } catch {
    return undefined;
  }
};

/** The row pi-ai's own catalog has for a vendor's model, when the endpoint is that vendor's. */
function knownModel(api: Api, baseURL: string, modelId: string): Model<Api> | undefined {
  const host = hostOf(baseURL);
  if (api === "anthropic-messages" && host === "api.anthropic.com") return anthropicProvider().getModels().find((entry) => entry.id === modelId);
  if (api === "openai-responses" && host === "api.openai.com") return openaiProvider().getModels().find((entry) => entry.id === modelId && entry.api === api);
  return undefined;
}

/** Feeds a Codex account's quota observer from the rate-limit headers of its own responses. */
function reportingUsage(streams: ProviderStreams, report: (usage: AccountUsage) => Promise<void>): ProviderStreams {
  const observed = <T extends StreamOptions>(options: T | undefined): T => ({
    ...(options as T),
    onResponse: async (response, model) => {
      await options?.onResponse?.(response, model);
      const usage = parseCodexRateLimitHeaders(new Headers(response.headers));
      if (usage) void report(usage).catch(() => {});
    },
  });
  return {
    ...streams,
    stream: (model, context, options) => streams.stream(model, context, observed(options)),
    streamSimple: (model, context, options) => streams.streamSimple(model, context, observed(options)),
  };
}

/**
 * The Codex / ChatGPT login as a pi-ai provider. pi-ai's own `openai-codex`
 * provider signs in by itself and keeps the token in its credential store; this
 * one has the same id, models and wire API, and is handed the access token
 * Vgent already resolves — read fresh for every request, never stored.
 */
function codexRoute(
  plan: Extract<PiModelPlan, { kind: "codex" }>,
  facts: PiModelFacts | undefined,
  window: number | undefined,
  deps: PiModelDeps,
): { models: Models; ref: ModelRef; stream: ConversationStreamOptions } {
  const builtin = openaiCodexProvider();
  const known = builtin.getModels().find((entry) => entry.id === plan.slug);
  const base: Model<"openai-codex-responses"> = known ?? {
    id: plan.slug,
    name: facts?.label ?? plan.slug,
    api: "openai-codex-responses",
    provider: builtin.id,
    baseUrl: builtin.baseUrl ?? "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text", "image"],
    cost: NO_COST,
    contextWindow: 272_000,
    maxTokens: 128_000,
  };
  const context = window ?? facts?.contextWindow;
  const model = withExtendedLevels({ ...base, ...(context != null ? { contextWindow: context } : {}) }, facts?.reasoningLevels);
  const home = deps.codexHome?.(plan.accountId);
  const tokens = getCodexTokenProvider(home != null ? { env: { ...process.env, CODEX_HOME: home } } : {});
  const api = openAICodexResponsesApi();
  const models = createModels();
  models.setProvider(
    createProvider({
      id: builtin.id,
      name: "Codex",
      baseUrl: model.baseUrl,
      auth: { apiKey: { name: "Codex 订阅", resolve: async () => ({ auth: { apiKey: (await tokens.getAccessToken()).accessToken } }) } },
      models: [model],
      api: deps.reportUsage != null ? reportingUsage(api, deps.reportUsage) : api,
    }),
  );
  // Server-sent events: one request per model call, with response headers to read the quota from.
  return { models, ref: { provider: builtin.id, modelId: model.id }, stream: { transport: "sse" } };
}

/** A settings-page provider as a pi-ai provider: its endpoint and key for the in-house engine, on the wire API its protocol names. */
function providerRoute(
  plan: Extract<PiModelPlan, { kind: "provider" }>,
  facts: PiModelFacts | undefined,
  window: number | undefined,
  reasons: boolean,
): { models: Models; ref: ModelRef; stream: ConversationStreamOptions } {
  const { provider, agent, api, modelId } = plan;
  const trimmed = agent.baseURL.replace(/\/+$/, "");
  // The Anthropic client appends `/v1/messages` itself.
  const baseUrl = api === "anthropic-messages" ? trimmed.replace(/\/v\d+$/, "") : trimmed;
  const known = knownModel(api, agent.baseURL, modelId);
  const stored = agent.models.find((entry) => entry.id === modelId);
  const context = window ?? facts?.contextWindow ?? stored?.contextWindow;
  // What the settings page declares wins over a guess: an endpoint nobody knows is text only unless it says images.
  const images = stored?.imageInput === true;
  const unknownAnthropic = known == null && api === "anthropic-messages";
  const model = withExtendedLevels<Api>(
    {
      ...(known ?? {
        id: modelId,
        name: facts?.label ?? modelId,
        input: images ? ["text", "image"] : ["text"],
        cost: NO_COST,
        // Chat Completions and Responses leave the cap to the endpoint when none is sent; Messages cannot.
        maxTokens: unknownAnthropic ? ANTHROPIC_COMPATIBLE_MAX_TOKENS : 0,
        // An endpoint nobody knows: the request fields every compatible server takes.
        ...(api === "openai-completions" ? { compat: { supportsStore: false, supportsDeveloperRole: false } } : {}),
      }),
      ...(known != null && images && !known.input.includes("image") ? { input: [...known.input, "image"] } : {}),
      api,
      provider: provider.id,
      baseUrl,
      reasoning: reasons && (known?.reasoning ?? true),
      contextWindow: context ?? known?.contextWindow ?? UNKNOWN_CONTEXT_WINDOW,
    },
    facts?.reasoningLevels,
  );
  const key = provider.apiKey != null && provider.apiKey !== "" ? provider.apiKey : undefined;
  // Anthropic's own API takes `x-api-key`; the compatible endpoints document the Bearer form.
  // A local server has no key, and pi-ai refuses to send a request without one.
  const auth =
    api === "anthropic-messages" && key != null && hostOf(agent.baseURL) !== "api.anthropic.com"
      ? { headers: { Authorization: `Bearer ${key}` } }
      : { apiKey: key ?? "vgent-keyless" };
  const streams: Record<string, () => ProviderStreams> = {
    "anthropic-messages": anthropicMessagesApi,
    "openai-responses": openAIResponsesApi,
    "openai-completions": openAICompletionsApi,
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: provider.id,
      name: provider.name,
      baseUrl,
      auth: { apiKey: { name: provider.name, resolve: async () => ({ auth }) } },
      models: [model],
      api: streams[api]!(),
    }),
  );
  return { models, ref: { provider: provider.id, modelId }, stream: unknownAnthropic ? { thinkingBudgets: ANTHROPIC_COMPATIBLE_BUDGETS } : {} };
}

export interface PiModelDeps {
  /** Where a Codex account keeps its login; unset, the machine's own. */
  codexHome?: (account: AccountId | undefined) => string | undefined;
  reportUsage?: (usage: AccountUsage) => Promise<void>;
}

/** The pi-ai model collection one task's turn runs on: a single provider holding a single model. */
export function buildPiModelRoute(
  plan: PiModelPlan,
  input: { reasoningEffort: string | undefined; contextWindow: number | undefined; facts: PiModelFacts | undefined },
  deps: PiModelDeps = {},
): PiModelRoute {
  const { level, reasons } = piThinkingLevel(input.reasoningEffort, input.facts);
  const route = plan.kind === "codex" ? codexRoute(plan, input.facts, input.contextWindow, deps) : providerRoute(plan, input.facts, input.contextWindow, reasons);
  const model = route.models.getModel(route.ref.provider, route.ref.modelId)!;
  return { ...route, thinkingLevel: clampThinkingLevel(model, level) };
}
