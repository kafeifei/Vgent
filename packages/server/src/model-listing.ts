/** What an engine's model picker shows, and the model a turn runs on: the engine's catalog with everything the user has connected merged in. */
import { PROVIDER_AGENTS, createModelIndex, providerModelSpec, type ProviderConfig } from "@vgent/providers";
import type { AccountService } from "./accounts/service.js";
import type { EngineCapabilities } from "./engines/capabilities.js";
import type { EngineRegistry } from "./engines/registry.js";
import { contextOptionsFor, isWithdrawn, orderBySource, type ModelCatalog, type ModelCatalogService, type ModelEntry } from "./models.js";
import { reasoningFor } from "./reasoning.js";
import type { CatalogStore } from "./store/catalog.js";
import type { ProviderStore } from "./store/providers.js";
import type { SettingsStore } from "./store/settings.js";
import { markHidden } from "./subscriptions.js";
import type { EngineId, ThreadRecord } from "./types.js";

export function createModelListing(deps: {
  modelCatalog: ModelCatalogService;
  settings: SettingsStore;
  catalog: CatalogStore;
  providers: ProviderStore;
  registry: EngineRegistry;
  accounts: Pick<AccountService, "copilotModels">;
  capabilitiesOf(engine: EngineId): EngineCapabilities;
}) {
  const { modelCatalog, settings, catalog, providers, registry, accounts, capabilitiesOf } = deps;

  /**
   * One engine's catalog with the user's provider models merged in, and the
   * model a task with none named would run on. The list is cached per engine;
   * the default is a setting and the provider list is edited on the settings
   * page, so both are merged per request instead of baked into the cache.
   *
   * `defaultModel` is the last choice while it is still in the list and not
   * switched off, else the first model that is. A model id means something to
   * exactly one engine, so the stored one only answers for the engine it was
   * picked under.
   */
  /**
   * The maker's price for the model behind a row. `modelKey` names it without
   * the route (`codex-subscription/gpt-5.5`, `<provider>/<model>`), which is
   * what the catalog knows it by; a Claude Code alias (`opus`) names no model
   * and gets no price.
   */
  const withCost = (entry: ModelEntry, priceOf: ((modelId: string) => { cost?: ModelEntry["cost"] } | undefined) | undefined): ModelEntry => {
    const model = entry.modelKey != null ? entry.modelKey.slice(entry.modelKey.indexOf("/") + 1) : entry.id;
    const cost = priceOf?.(model)?.cost;
    return cost != null ? { ...entry, cost } : entry;
  };

  const listModels = async (engine: EngineId, refresh = false): Promise<ModelCatalog> => {
    const listing = await modelCatalog.list(engine, { refresh });
    const current = await settings.get();
    const remembered = engine === current.defaultEngine ? current.defaultModel : undefined;
    const known = capabilitiesOf(engine).customProviders ? (await catalog.get()).providers : undefined;
    const modelOf = known != null ? createModelIndex(known) : undefined;
    const hasLogo = new Set(known?.map((entry) => entry.id));
    // An engine without a column of its own lists what is ticked for the agent
    // it rides on, where it speaks that endpoint's protocol.
    const route = registry[engine].providerRoute;
    const agent = route?.agent ?? PROVIDER_AGENTS.find((entry) => entry === engine);
    const agentOf = (provider: ProviderConfig) => {
      const config = agent != null ? provider.agents[agent] : undefined;
      return config != null && (route == null || route.protocols.includes(config.protocol)) ? config : undefined;
    };
    const fromProviders: ModelEntry[] = modelOf != null
      ? (await providers.list()).flatMap((provider) =>
          (agentOf(provider)?.models ?? []).map((model) => {
            const listed = modelOf(model.id);
            // A window the user never stored is the catalog's word for the model.
            const window = model.contextWindow ?? listed?.contextWindow;
            return {
              id: providerModelSpec(provider.id, model.id),
              label: model.label ?? model.id,
              provider: provider.name,
              // One key across the agents it is switched on for: it is one model.
              modelKey: `${provider.id}/${model.id}`,
              source: { kind: "provider" as const, id: provider.id, name: provider.name, ...(hasLogo.has(provider.id) ? { logo: provider.id } : {}) },
              ...(listed?.vendor != null ? { vendor: listed.vendor } : {}),
              ...reasoningFor(engine, model.reasoningLevels ?? listed?.reasoningLevels),
              ...(window != null ? { contextWindow: window } : {}),
              // After the window: Claude Code runs a long-capable model on its standard one.
              ...contextOptionsFor(engine, model.contextWindow, listed?.contextWindow),
            };
          }),
        )
      : [];
    // What the 模型 table switched off stays in the list, marked: see `ModelEntry.hidden`.
    const copilotModels = await accounts.copilotModels(engine, refresh);
    const priceOf = modelOf ?? (await catalog.get().then((snapshot) => createModelIndex(snapshot.providers), () => undefined));
    // Such an engine has no switches of its own either: a model switched off for the agent it rides on is off here too.
    const models = orderBySource([...markHidden([...listing.models, ...copilotModels], current.hiddenModels?.[route?.agent ?? engine]), ...fromProviders], current.providerOrder)
      .map((entry) => withCost(entry, priceOf));
    const usable = models.filter((entry) => entry.hidden !== true);
    const defaultModel = remembered != null && usable.some((entry) => entry.id === remembered) ? remembered : usable[0]?.id;
    return { ...listing, models, ...(defaultModel != null ? { defaultModel } : {}) };
  };

  /**
   * The model a turn runs on: the task's own, unless the list has withdrawn it
   * (see `isWithdrawn`), else the engine's default. No list at all leaves the
   * task as it is, and the engine says what is missing.
   */
  const modelFor = async (thread: ThreadRecord): Promise<string | undefined> => {
    const catalog = await listModels(thread.engine).catch(() => undefined);
    if (catalog == null) return thread.model;
    if (thread.model != null && !isWithdrawn(thread.model, catalog)) return thread.model;
    return catalog.defaultModel ?? thread.model;
  };

  return { listModels, modelFor };
}
