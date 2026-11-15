import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_DATA_DIR = join(homedir(), ".vgent");

/**
 * Where a server writes down the processes it started for its tasks, one
 * directory per server instance (`@vgent/lifeline`). The next server of the
 * same data directory ends what an instance that is gone left running.
 */
export const processRegistryDir = (dataDir: string): string => join(dataDir, "processes");

/** Explicit option wins, then `VGENT_DATA_DIR`, then `~/.vgent`. */
export function resolveDataDir(dataDir?: string): string {
  return resolve(dataDir ?? process.env.VGENT_DATA_DIR ?? DEFAULT_DATA_DIR);
}
