/**
 * `@vgent/sandbox-local` — a `HarnessV1SandboxProvider` that runs harness
 * bridges on the host machine, with every server they open pinned to loopback.
 */
export {
  createLocalSandboxSession,
  loopbackPreloadUrl,
  localProcessEnvironment,
  type LocalSandboxOptions,
  type LocalSandboxSession,
} from "./session.js";
export {
  BOOTSTRAP_MARKER,
  createLocalSandboxProvider,
  type LocalSandboxProvider,
  type LocalSandboxProviderOptions,
} from "./provider.js";
