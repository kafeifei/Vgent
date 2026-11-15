import { randomUUID } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessV1NetworkSandboxSession, HarnessV1SandboxProvider } from "@ai-sdk/harness";
import { createLocalSandboxSession, type LocalSandboxOptions, type LocalSandboxSession } from "./session.js";

export type LocalSandboxProviderOptions = Pick<
  LocalSandboxOptions,
  "cwd" | "env" | "pathExtensions" | "ports" | "allowDynamicPorts" | "loopbackOnly"
>;

/**
 * The provider, plus `release`: let what its sessions started outlive this
 * process. A harness session that is suspended rather than stopped keeps its
 * runtime up, and this is what keeps that runtime from dying with the host.
 */
export interface LocalSandboxProvider extends HarnessV1SandboxProvider {
  release(name: string): Promise<void>;
}

/** Written into `cwd` once the first-create hook has run for that directory. */
export const BOOTSTRAP_MARKER = ".vgent-bootstrapped";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * A `HarnessV1SandboxProvider` backed by the host machine. Every session runs in
 * the same `cwd`, so `onFirstCreate` — where the harness installs its bridge
 * bootstrap — only runs until that directory carries the marker file.
 *
 * This is not a security boundary: processes run as the current user. Tool
 * permissions are enforced by `permissionMode` / `toolApproval` in the harness.
 */
export function createLocalSandboxProvider(options: LocalSandboxProviderOptions): LocalSandboxProvider {
  const sessionOptions = (id: string): LocalSandboxOptions => ({ ...options, id });
  const markerPath = join(options.cwd, BOOTSTRAP_MARKER);
  /** A detached harness session and the one that reattached to it are two sandbox sessions over one runtime. */
  const sessions = new Set<LocalSandboxSession>();
  const track = (session: LocalSandboxSession): LocalSandboxSession => {
    sessions.add(session);
    return session;
  };

  return {
    specificationVersion: "harness-sandbox-v1",
    providerId: "vgent-local",
    createSession: async ({ sessionId, onFirstCreate, abortSignal } = {}) => {
      const session = track(await createLocalSandboxSession(sessionOptions(sessionId ?? randomUUID())));
      if (onFirstCreate != null && !(await exists(markerPath))) {
        try {
          await onFirstCreate(session.restricted(), { ...(abortSignal ? { abortSignal } : {}) });
        } catch (error) {
          await session.destroy();
          throw error;
        }
        await writeFile(markerPath, "", { mode: 0o600 });
      }
      return session;
    },
    // Resuming is where a runtime frozen by an earlier process is picked up again.
    resumeSession: async ({ sessionId }): Promise<HarnessV1NetworkSandboxSession> =>
      track(await createLocalSandboxSession({ ...sessionOptions(sessionId), adopt: true })),
    release: async name => {
      await Promise.all([...sessions].map(session => session.release(name)));
    },
  };
}
