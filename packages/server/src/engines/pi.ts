import { homedir } from "node:os";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai/models";
import type { CompactionSettings, Harness, ModelRef } from "@earendil-works/pi-durable";
import { agentInstructionsSection, loadAgentInstructions, loadSkillsIndex, planModeInstructions, type McpServerConfig, type SkillSummary } from "@vgent/engine";
import { describeSubscriptionAuth, type ProviderAgent, type ProviderProtocol } from "@vgent/providers";
import { DEFAULT_ACCOUNT } from "../accounts/spec.js";
import { EngineUnavailableError } from "../errors.js";
import { createProviderStore } from "../store/providers.js";
import { createSettingsStore } from "../store/settings.js";
import type { EngineDescriptor } from "./capabilities.js";
import { buildPiModelRoute, PI_PROVIDER_PROTOCOLS, piThinkingLevel, planPiModel, type PiModelFacts } from "./pi-models.js";
import { createPiRunner, type PiPromptSection } from "./pi-runner.js";
import type { EngineAccounts, EngineContext, EngineFactory, EngineRunner } from "./registry.js";

/**
 * 引擎能力表, the Pi Durable row. It asks before a tool runs, puts questions
 * to the user, takes a message mid-turn, compacts when asked and plans
 * read-only. Of「MCP、技能、记忆」it has the first two — the settings page's MCP
 * servers and the skills index — and no memory, so that row stays off.
 */
const DESCRIPTOR: EngineDescriptor = {
  id: "pi",
  label: "Pi Durable",
  capabilities: {
    approvals: true,
    // The in-house `askUserQuestions`, as a Pi tool that waits for the card's answer.
    askUser: true,
    // A 计划 turn has `read`, `grep`, `glob` and the question tool, and nothing that writes or runs a command.
    planMode: true,
    // `/compact` is not a prompt here: the runner starts Pi's own compaction task instead of submitting it.
    compact: true,
    // MCP servers and skills are there; memory is not, and the row means all three.
    extensions: false,
    // Pushed: an input submitted while the run is busy is placed after the current tool round.
    steer: true,
    customProviders: true,
  },
};

/**
 * Which settings-page agent's endpoint and ticked models a provider's models
 * run on here. Pi Durable has no column of its own: it rides on the in-house
 * engine's, for the protocols pi-ai can be pointed at an endpoint for.
 */
const PROVIDER_ROUTE: { agent: ProviderAgent; protocols: readonly ProviderProtocol[] } = { agent: "vgent", protocols: PI_PROVIDER_PROTOCOLS };

/**
 * The whole prompt of the engine, in the spirit of Pi's own: who it is, how to
 * work, and nothing that changes between turns — Pi resends a section only
 * when its text changed, so a stable one keeps the provider's prompt cache.
 */
const PREAMBLE = `You are a coding agent working in the user's repository through Vgent, a desktop app for coding agents. You get things done with four tools: \`read\`, \`bash\`, \`edit\` and \`write\`.

- Be direct. Say what you found and what you did; no preamble, no filler, no restating the request.
- Read the relevant code before changing it, and follow the conventions already there.
- Look at files with \`read\`. Change them with \`edit\` (the old text must match exactly); use \`write\` for new files and full rewrites. Everything else is \`bash\`: searching with rg, git, builds, tests.
- Keep changes to what was asked. Do not revert or overwrite work that is not yours.
- Some tool calls wait for the user's approval, depending on the run mode they picked. Just make the call. A call that comes back blocked was denied: respect that, and do not route the same operation through another tool.
- When a decision is the user's to make and nothing you can read settles it, ask with \`askUserQuestions\` instead of guessing; it waits for their answer. Never use it to ask permission to run a tool.
- Verify before you say something is done: run the build, the tests or the command that shows it, and report what you ran and what it printed. If you could not verify, say so.
- Reply in the user's language, and end with a short account of the verified result and anything left open.`;

const skillsSection = (skills: readonly SkillSummary[]): string =>
  `Available skills — instructions for specific kinds of work. Read a skill's SKILL.md with \`read\` before relying on it, and only when the task matches it.\n${skills
    .map((skill) => `- ${skill.name}: ${skill.description}（${skill.path}）`)
    .join("\n")}`;

/**
 * What a 计划 turn is told: the plan-document requirements every Plan-capable engine shares, and which tools the
 * turn has — the preamble above describes four, and three of them are gone for the turn.
 */
const PLAN_SECTION: PiPromptSection = {
  key: "plan-mode",
  text: `${planModeInstructions({ askTool: true })}
- In this turn your tools are \`read\`, \`grep\` (search file contents), \`glob\` (find files and directories by pattern) — all inside the working directory — and \`askUserQuestions\`. \`bash\`, \`edit\` and \`write\` are not available until the user leaves plan mode.`,
  tag: false,
};

/** The prompt's sections, in order. The working directory is its own, so a moved task rewrites one line. */
async function promptSections(repoPath: string): Promise<PiPromptSection[]> {
  // ~/.agents/AGENTS.md plus the repository's AGENTS.md, and the same skill directories the in-house engine indexes.
  const standing = agentInstructionsSection(await loadAgentInstructions({ repoPath }));
  const skills = await loadSkillsIndex([
    join(repoPath, ".agents", "skills"),
    join(repoPath, ".claude", "skills"),
    join(homedir(), ".vgent", "skills"),
    join(homedir(), ".agents", "skills"),
    join(homedir(), ".claude", "skills"),
  ]);
  return [
    { key: "preamble", text: PREAMBLE, tag: false },
    { key: "cwd", text: repoPath },
    ...(standing === "" ? [] : [{ key: "standing-instructions", text: standing, tag: false }]),
    ...(skills.length === 0 ? [] : [{ key: "skills", text: skillsSection(skills), tag: false }]),
  ];
}

export interface PiEngineFactoryOptions {
  /** Where a Codex account keeps its login, whether an account is still there, and its quota observer. */
  accounts?: Pick<EngineAccounts, "codexHome" | "ensure" | "bindUsage">;
  /** What the model list says about a task's model: its 思考 levels and its window. */
  modelOf?: (model: string) => Promise<PiModelFacts | undefined>;
  /**
   * Test seam: run every task on this pi-ai model collection instead of the
   * one its model spec names. Skips the availability probe, since an injected
   * model needs no credential.
   */
  models?: { models: Models; model: ModelRef };
  /** Test seam: see `PiRunnerOptions.onHarness`. */
  onHarness?: (harness: Harness) => void;
  /** Test seam: see `PiRunnerOptions.compaction`. */
  compaction?: CompactionSettings;
  /** Test seam: these MCP servers instead of the ones in the settings. */
  mcpServers?: readonly McpServerConfig[];
  /** Test seam: see `PiRunnerOptions.mcpTimeoutMs`. */
  mcpTimeoutMs?: number;
}

/**
 * Pi Durable (`@earendil-works/pi-durable`) behind the `EngineRunner` contract:
 * an agent loop that is not built on the AI SDK and keeps its own session — the
 * transcript, the run, each tool call — in one SQLite file per task, committed
 * before anything is shown. A runner is that file opened for one turn; a turn
 * the last process died under is still in it, and the next runner continues it.
 */
export function createPiEngineFactory(options: PiEngineFactoryOptions = {}): EngineFactory {
  return {
    descriptor: DESCRIPTOR,
    providerRoute: PROVIDER_ROUTE,

    async ensureAvailable({ thread, dataDir }) {
      if (options.models != null) return;
      const plan = planPiModel(thread.model, await createProviderStore(dataDir).list());
      if (plan.kind !== "codex") return;
      if (plan.accountId != null) {
        await options.accounts?.ensure(plan.accountId);
        return;
      }
      const home = options.accounts?.codexHome(DEFAULT_ACCOUNT.codex);
      const report = await describeSubscriptionAuth(home != null ? { env: { ...process.env, CODEX_HOME: home } } : {});
      if (!report.codex.available) throw new EngineUnavailableError("Codex 未登录：在「账号」里添加一个 Codex 账号");
    },

    async create(ctx: EngineContext): Promise<EngineRunner> {
      const sections = await promptSections(ctx.project.repoPath);
      // Read per turn, like the in-house engine: a server added in settings is there on the next message.
      const mcpServers = options.mcpServers ?? (await createSettingsStore(ctx.dataDir, ctx.log).get()).mcpServers ?? [];
      const hooks = {
        planSection: PLAN_SECTION,
        mcpServers,
        ...(options.mcpTimeoutMs != null ? { mcpTimeoutMs: options.mcpTimeoutMs } : {}),
        ...(options.onHarness != null ? { onHarness: options.onHarness } : {}),
        ...(options.compaction != null ? { compaction: options.compaction } : {}),
      };
      if (options.models != null) {
        const { level } = piThinkingLevel(ctx.thread.reasoningEffort, undefined);
        return createPiRunner(ctx, { ...options.models, thinkingLevel: level, sections, ...hooks });
      }
      const plan = planPiModel(ctx.thread.model, await createProviderStore(ctx.dataDir, ctx.log).list());
      const facts = ctx.thread.model != null ? await options.modelOf?.(ctx.thread.model).catch(() => undefined) : undefined;
      const account = plan.kind === "codex" ? (plan.accountId ?? DEFAULT_ACCOUNT.codex) : undefined;
      const reportUsage = account != null ? await options.accounts?.bindUsage?.(account).catch(() => undefined) : undefined;
      const route = buildPiModelRoute(
        plan,
        { reasoningEffort: ctx.thread.reasoningEffort, contextWindow: ctx.thread.contextWindow, facts },
        {
          ...(options.accounts != null ? { codexHome: (id) => options.accounts!.codexHome(id ?? DEFAULT_ACCOUNT.codex) } : {}),
          ...(reportUsage != null ? { reportUsage } : {}),
        },
      );
      return createPiRunner(ctx, { models: route.models, model: route.ref, thinkingLevel: route.thinkingLevel, stream: route.stream, sections, ...hooks });
    },
  };
}
