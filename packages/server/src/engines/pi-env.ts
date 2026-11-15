import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { guardProcess, type Tie } from "@vgent/lifeline";

/**
 * Pi's execution environment, with every command it runs tied to this process.
 *
 * `NodeExecutionEnv` spawns a command's shell itself — in a process group of
 * its own, with nothing a caller can put around the spawn. What it does keep is
 * the set of pids it has running, added to the moment a command starts and
 * deleted from when it ends (`activeChildPids`, what its own `cleanup` kills).
 * That set is replaced here by one that guards each pid for as long as it is
 * in it: the command's group is killed when the server goes away, however it
 * went.
 *
 * The guard stands outside the group and ends it only while its leader — the
 * shell — is alive, so what a command that has *returned* left running behind
 * it is not covered, as it never was for this engine.
 *
 * The field is not part of the package's published surface. An environment
 * that no longer has it cannot be tied, and a task must not run on it: this
 * throws, and `pi-env.test.ts` says so before a release does.
 */
export function createTiedPiEnv(options: { cwd: string; owner: string }): NodeExecutionEnv {
  const env = new NodeExecutionEnv({ cwd: options.cwd });
  const holder = env as unknown as { activeChildPids?: unknown };
  if (!(holder.activeChildPids instanceof Set)) {
    throw new Error("Pi Durable 的执行环境变了，Vgent 无法保证它启动的命令随服务一起结束；请回退 @earendil-works/pi-durable 或更新 pi-env.ts");
  }
  const ties = new Map<number, Tie>();
  holder.activeChildPids = new (class extends Set<number> {
    override add(pid: number): this {
      if (!ties.has(pid)) {
        const now = Date.now();
        // Added in the same breath as the spawn that made it.
        ties.set(pid, guardProcess(pid, { mode: "group", kind: "pi-bash", owner: options.owner, spawned: [now - 1_000, now] }));
      }
      return super.add(pid);
    }
    override delete(pid: number): boolean {
      ties.get(pid)?.done();
      ties.delete(pid);
      return super.delete(pid);
    }
    override clear(): void {
      for (const tie of ties.values()) tie.done();
      ties.clear();
      super.clear();
    }
  })();
  return env;
}
