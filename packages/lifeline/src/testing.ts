/**
 * What the tests of process lifetimes share: a host process of their own to
 * kill, and ways to ask whether something is still running. Not part of the
 * package's surface — imported by path, from tests only.
 */
import { spawn, type ChildProcess } from "node:child_process";

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const answers = (target: number): boolean => {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Whether anything is left of the process group `pid` leads. */
export const groupAlive = (pid: number): boolean => answers(-pid);

/** Whether the one process `pid` is still there (a zombie counts: it has not been collected). */
export const pidAlive = (pid: number): boolean => answers(pid);

export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

export interface Host {
  child: ChildProcess;
  /** The next line of JSON the host prints. */
  said<T = Record<string, unknown>>(): Promise<T>;
  /** SIGKILL: none of the host's own code runs, only its descriptors close. */
  kill(): Promise<void>;
  /** Resolves when the host has exited by itself. */
  exited: Promise<number | null>;
}

/**
 * Runs `script` (an ES module; TypeScript sources may be imported by absolute
 * path) in a Node process of its own. Its standard error is this process's.
 * `cwd` is where its bare imports are resolved from.
 */
export function startHost(script: string, options: { cwd?: string } = {}): Host {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
    ...(options.cwd != null ? { cwd: options.cwd } : {}),
  });
  let text = "";
  const waiting: Array<{ resolve: (value: never) => void; reject: (error: Error) => void }> = [];
  const lines: string[] = [];
  const pump = (): void => {
    for (;;) {
      const end = text.indexOf("\n");
      if (end < 0) break;
      const line = text.slice(0, end).trim();
      text = text.slice(end + 1);
      if (line.startsWith("{")) lines.push(line);
    }
    while (lines.length > 0 && waiting.length > 0) waiting.shift()!.resolve(JSON.parse(lines.shift()!) as never);
  };
  child.stdout!.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
    pump();
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => {
      resolve(code);
      // Whatever it printed last is delivered before the waiters learn it is gone.
      setTimeout(() => {
        for (const waiter of waiting.splice(0)) waiter.reject(new Error(`the host exited (${code}) without saying more`));
      }, 100);
    });
  });
  return {
    child,
    said: () =>
      new Promise((resolve, reject) => {
        waiting.push({ resolve: resolve as (value: never) => void, reject });
        pump();
      }),
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
    exited,
  };
}

/** SIGKILLs a group a test started and may have left, by its leader's pid. Only ever a pid the test was told by its own host. */
export function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Gone already.
  }
}

export function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Gone already.
  }
}
