import { randomUUID } from "node:crypto";
import { rename, rm, stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ensureDirectory } from "./shared.js";

/**
 * What the server's native Codex runner (`codex app-server`) starts Codex
 * with: the directory Vgent keeps for it, the private `CODEX_HOME` inside, and
 * the endpoint and key of a provider from the settings page. Codex itself is
 * not an engine of this package — it is not run through a harness adapter.
 */

/** Vgent's own directory for Codex. Holds the private `CODEX_HOME`; never the user's repository. */
export const DEFAULT_CODEX_DATA_DIR = join(homedir(), ".vgent", "harness", "codex");

/**
 * The private `CODEX_HOME` under `dataDir`, with the user's own global
 * `AGENTS.md` linked in. Codex is pointed here instead of the real `~/.codex`
 * so that it does not load the config of the user's own Codex install, which
 * the Codex version Vgent runs may not be able to parse; isolating the config
 * must not also drop the rules Codex follows everywhere else. A symlink, so
 * edits apply on the next turn; replaced by rename, so concurrent turns never
 * see it missing.
 */
export async function prepareCodexHome(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const home = await ensureDirectory(join(dataDir, "codex-home"), 0o700);
  const own = join(resolve(env.CODEX_HOME ?? join(homedir(), ".codex")), "AGENTS.md");
  const link = join(home, "AGENTS.md");
  if (own === link) return home;
  if (await stat(own).then(() => false, () => true)) {
    await rm(link, { force: true });
    return home;
  }
  const staged = `${link}.${randomUUID()}`;
  await symlink(own, staged);
  await rename(staged, link);
  return home;
}

/** A provider's endpoint and the key for it, under the names OpenAI's own tools use. */
export type CodexAuthEnvironment = Readonly<Record<string, string>> & {
  readonly OPENAI_BASE_URL: string;
  readonly OPENAI_API_KEY: string;
};

/**
 * Points Codex at a provider from the settings page. Given one, the runner
 * does not read the subscription login and writes the endpoint into a Codex
 * `model_providers` entry with `wire_api = "responses"` — so the endpoint has
 * to speak OpenAI's Responses API (`POST <baseURL>/responses`);
 * chat-completions alone is not enough.
 *
 * A keyless endpoint (a server on this machine) still gets a placeholder: the
 * provider entry names the environment variable its key is read from, and
 * that variable has to hold something.
 */
export function codexProviderEnv(input: { baseURL: string; apiKey?: string }): CodexAuthEnvironment {
  return { OPENAI_BASE_URL: input.baseURL.replace(/\/+$/, ""), OPENAI_API_KEY: input.apiKey != null && input.apiKey !== "" ? input.apiKey : "unused" };
}
