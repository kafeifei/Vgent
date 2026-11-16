import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

/**
 * The adapter forwards Claude Code's `rate_limit_event` to the host as a raw
 * part by itself (the hunk this repository used to patch in is gone). The
 * server takes the quota out of it and keeps the event out of the transcript:
 * `server/src/engines/account-usage.test.ts`.
 */
it("the shipped Claude bridge forwards native subscription quota events as raw parts", async () => {
  const require = createRequire(import.meta.url);
  const source = await readFile(join(dirname(require.resolve("@ai-sdk/harness-claude-code")), "bridge/index.mjs"), "utf8");
  const start = source.indexOf('type === "rate_limit_event"');
  expect(start).toBeGreaterThan(0);
  expect(source.slice(start, start + 400)).toContain('type: "raw"');
  expect(source.slice(start, start + 400)).toContain("rawValue: msg");
  expect(source).not.toContain("vgent-account-usage");
});
