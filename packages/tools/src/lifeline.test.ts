import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupAlive, killGroup, sleep, startHost, until, type Host } from "../../lifeline/src/testing.js";
import { createLocalRunner } from "./local-runner.js";

const runner = fileURLToPath(new URL("./local-runner.ts", import.meta.url));

describe("foreground commands and the host that runs them", () => {
  let dir: string;
  let groups: number[];
  let hosts: Host[];

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "vgent-tools-lifeline-")));
    groups = [];
    hosts = [];
  });

  afterEach(async () => {
    for (const host of hosts) await host.kill();
    for (const pid of groups) killGroup(pid);
    for (const pid of groups) await until(`process group ${pid} to be gone`, () => !groupAlive(pid));
    await rm(dir, { recursive: true, force: true });
  });

  const pidIn = async (path: string): Promise<number> => {
    await until(`${path} to be written`, async () => Number(await readFile(path, "utf8").catch(() => "")) > 0);
    return Number(await readFile(path, "utf8"));
  };

  it("kills a running command when the host is killed outright", { timeout: 30_000 }, async () => {
    const marker = join(dir, "shell.pid");
    const host = startHost(
      [
        `import { createLocalRunner } from ${JSON.stringify(runner)};`,
        `void createLocalRunner(${JSON.stringify(dir)}, { outputDir: ${JSON.stringify(join(dir, "outputs"))}, maxOutputChars: 1000 })`,
        `  .run({ command: ${JSON.stringify(`echo $$ > ${marker}; sleep 300 & sleep 300`)} });`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    hosts.push(host);
    const pid = await pidIn(marker);
    groups.push(pid);
    expect(groupAlive(pid)).toBe(true);
    await host.kill();
    await until("the command's group to be killed", () => !groupAlive(pid), 5_000);
  });

  it("kills what a finished command left running when the host is killed, and not before", { timeout: 30_000 }, async () => {
    const marker = join(dir, "left.pid");
    const shell = join(dir, "shell.pid");
    const host = startHost(
      [
        `import { createLocalRunner } from ${JSON.stringify(runner)};`,
        `const result = await createLocalRunner(${JSON.stringify(dir)}).run({ command: ${JSON.stringify(`echo $$ > ${shell}; sleep 300 >/dev/null 2>&1 & echo $! > ${marker}; echo started`)} });`,
        `console.log(JSON.stringify(result));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    hosts.push(host);
    // The command returned as it always did, with the server it started still running.
    expect(await host.said()).toMatchObject({ exitCode: 0, stdout: "started\n" });
    const left = await pidIn(marker);
    groups.push(await pidIn(shell));
    const alive = (): boolean => {
      try {
        process.kill(left, 0);
        return true;
      } catch {
        return false;
      }
    };
    await sleep(500);
    expect(alive()).toBe(true);
    await host.kill();
    await until("what the command left behind to be killed", () => !alive(), 5_000);
  });

  it("leaves no watchdog behind for a command that left nothing", async () => {
    const marker = join(dir, "shell.pid");
    const result = await createLocalRunner(dir).run({ command: `echo $$ > ${marker}; echo done` });
    expect(result).toMatchObject({ exitCode: 0, stdout: "done\n" });
    const pid = await pidIn(marker);
    groups.push(pid);
    await until("the command's group to be empty", () => !groupAlive(pid), 5_000);
  });
});
