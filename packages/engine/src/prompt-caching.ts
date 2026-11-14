import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware, type ToolLoopAgentSettings } from "ai";
import { providerAgentOf, type ProviderConfig } from "@vgent/providers";

/** Use the SDK's cache key, as OpenCode does; Codex also needs backend session affinity. */
export function promptCaching(
  model: LanguageModel,
  sessionId: string,
  providers: readonly ProviderConfig[] = [],
): Pick<ToolLoopAgentSettings, "providerOptions" | "headers" | "allowSystemInMessages"> {
  if (typeof model === "string") return {};
  const codex = model.provider === "codex-subscription.responses";
  const responses = codex || model.provider === "openai.responses" || providerAgentOf(model, providers)?.protocol === "openai";
  const openai = responses || model.provider === "openai.chat" || (model.provider.startsWith("gateway") && model.modelId.startsWith("openai/"));
  return {
    ...(openai ? { providerOptions: { openai: { promptCacheKey: sessionId } } } : {}),
    ...(codex ? { headers: { "session-id": sessionId } } : {}),
    // Other protocols (notably Gemini / Bedrock) can reject mid-conversation system messages.
    ...(responses ? { allowSystemInMessages: true } : {}),
  };
}

type CallParams = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];

/** What Anthropic allows in one request; `@ai-sdk/anthropic` drops a fifth with a warning. */
export const ANTHROPIC_CACHE_BREAKPOINTS = 4;

/** `providerOptions.anthropic.cacheControl`, which `@ai-sdk/anthropic` sends as the block's `cache_control`: the default five-minute entry. */
const marked = <T extends { providerOptions?: Record<string, Record<string, unknown>> | undefined }>(item: T): T =>
  ({
    ...item,
    providerOptions: { ...item.providerOptions, anthropic: { ...item.providerOptions?.anthropic, cacheControl: { type: "ephemeral" } } },
  }) as T;

/**
 * The Messages protocol caches nothing unless the request says where a cached
 * prefix ends. The order on the wire is tools, system, messages, so the four
 * breakpoints go on:
 *
 * - the last tool definition and the last system message — what a task is told
 *   up front, the same on every request;
 * - the last message — this request, written to the cache for the next one;
 * - the message before the model's latest reply, which is where the previous
 *   request ended, so its entry is read by an exact match however many blocks
 *   the step in between added (a breakpoint only looks back twenty).
 *
 * Only the markers move. The agent's own instructions, tools and history are
 * not touched, and a cached prefix is keyed on its content, not on where the
 * markers sit.
 */
export function markCacheBreakpoints(params: CallParams): CallParams {
  const prompt = params.prompt.slice();
  let system = -1;
  while (prompt[system + 1]?.role === "system") system++;
  if (system >= 0) prompt[system] = marked(prompt[system]!);
  const tail = prompt.length - 1;
  if (tail > system) {
    prompt[tail] = marked(prompt[tail]!);
    const previous = prompt.findLastIndex((message) => message.role === "assistant") - 1;
    if (previous > system && previous !== tail) prompt[previous] = marked(prompt[previous]!);
  }
  const tools = params.tools?.slice();
  const last = tools?.findLastIndex((tool) => tool.type === "function") ?? -1;
  const tool = tools?.[last];
  if (tools != null && tool?.type === "function") tools[last] = marked(tool);
  return { ...params, prompt, ...(tools == null ? {} : { tools }) };
}

/**
 * The model an agent loop runs on. A model of a settings-page provider that
 * speaks the Anthropic Messages protocol (Anthropic itself or a compatible
 * endpoint) gets {@link markCacheBreakpoints} on every request; any other model
 * comes back as the same object. One-off requests — a compaction summary, a
 * condensed report — stay on the unmarked model: writing a cache entry costs
 * more than plain input and nothing would read theirs.
 */
export function withCacheBreakpoints(model: LanguageModel, providers: readonly ProviderConfig[] = []): LanguageModel {
  if (typeof model === "string" || providerAgentOf(model, providers)?.protocol !== "anthropic") return model;
  return wrapLanguageModel({
    model: model as Parameters<typeof wrapLanguageModel>[0]["model"],
    middleware: { transformParams: async ({ params }) => markCacheBreakpoints(params) },
  });
}
