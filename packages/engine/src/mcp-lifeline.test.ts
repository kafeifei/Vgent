import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { killPid, pidAlive, startHost, until, type Host } from "../../lifeline/src/testing.js";

const mcp = fileURLToPath(new URL("./mcp.ts", import.meta.url));

describe("a local MCP server and the host that started it", () => {
  let dir: string;
  let pids: number[];
  let hosts: Host[];

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "vgent-mcp-lifeline-")));
    pids = [];
    hosts = [];
  });

  afterEach(async () => {
    for (const host of hosts) await host.kill();
    for (const pid of pids) killPid(pid);
    for (const pid of pids) await until(`process ${pid} to be gone`, () => !pidAlive(pid));
    await rm(dir, { recursive: true, force: true });
  });

  it("is killed with what it started when the host is killed outright, even if it ignores its closed input", { timeout: 40_000 }, async () => {
    const marker = join(dir, "server.json");
    // A server that breaks the protocol's one rule about going away: it never looks at its standard input,
    // so it does not notice the pipe closing. It also has a child of its own, as an `npx` launcher does.
    const server =
      `const child = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 300"], { stdio: "ignore" });` +
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ server: process.pid, child: child.pid }));` +
      `setInterval(() => {}, 1000);`;
    const host = startHost(
      [
        `import { connectMcpServers } from ${JSON.stringify(mcp)};`,
        `void connectMcpServers([{ name: "stubborn", command: process.execPath, args: ["-e", ${JSON.stringify(server)}] }], { timeoutMs: 120_000 });`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    hosts.push(host);
    await until("the server to say who it is", async () => (await readFile(marker, "utf8").catch(() => "")).endsWith("}"));
    const ids = JSON.parse(await readFile(marker, "utf8")) as { server: number; child: number };
    pids.push(ids.server, ids.child);
    // The guard has to have looked at the server before the host goes.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(pidAlive(ids.server)).toBe(true);
    await host.kill();
    await until("the server to be killed", () => !pidAlive(ids.server), 5_000);
    await until("what it started to be killed", () => !pidAlive(ids.child), 5_000);
  });
});
