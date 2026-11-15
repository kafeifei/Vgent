import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { guardProcess } from "@vgent/lifeline";

type JsonObject = Record<string, unknown>;

export interface CodexNotification {
  method: string;
  params: JsonObject;
}

export interface CodexRequest extends CodexNotification {
  id: string | number;
}

/** Resolve the CLI we package with the server, independent of the desktop app's PATH. */
function codexCli(): string {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("@openai/codex/package.json")), "bin", "codex.js");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch { return false; }
}

/** Stop what is left of a process group after its leader exited. */
async function drainGroup(pgid: number): Promise<void> {
  if (!groupAlive(pgid)) return;
  // Members started after the first SIGTERM never received it.
  try { process.kill(-pgid, "SIGTERM"); } catch { return; }
  const killAt = Date.now() + 2_000;
  const giveUpAt = killAt + 3_000;
  let killed = false;
  while (groupAlive(pgid) && Date.now() < giveUpAt) {
    if (!killed && Date.now() >= killAt) {
      try { process.kill(-pgid, "SIGKILL"); } catch { return; }
      killed = true;
    }
    await delay(20);
  }
}

/** One native Codex app-server process, scoped to one active Vgent turn. */
export class CodexAppServer {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve: (value: JsonObject) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  readonly #listeners = new Set<(event: CodexNotification) => void>();
  #requestHandler: ((request: CodexRequest) => void) | undefined;
  #nextId = 1;
  #buffer = "";
  #closed = false;
  #exit: Promise<void>;

  constructor(options: { cwd: string; env: NodeJS.ProcessEnv; modelCatalogPath?: string; nativeCommand?: string; /** The task it runs for. */ owner?: string }) {
    // Model metadata is loaded when the process starts, before thread/start.
    const catalogArgs = options.modelCatalogPath == null ? [] : ["-c", `model_catalog_json=${JSON.stringify(options.modelCatalogPath)}`];
    const before = Date.now();
    this.#child = spawn(options.nativeCommand ?? process.execPath, [...(options.nativeCommand == null ? [codexCli()] : []), "--enable", "fast_mode", ...catalogArgs, "app-server", "--stdio"], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      // The package shim spawns the native binary. Keep both in one process
      // group so stopping a Vgent turn also stops its Codex runtime.
      detached: process.platform !== "win32",
    });
    // That group is tied to this process: it is killed when the server goes
    // away, however it went. From outside the group — its standard input is the
    // protocol, and stopping it (`close`) has to see the group exactly as it is.
    if (this.#child.pid != null && process.platform !== "win32") {
      const tie = guardProcess(this.#child.pid, { mode: "group", kind: "codex", spawned: [before, Date.now()], ...(options.owner != null ? { owner: options.owner } : {}) });
      this.#child.once("exit", () => tie.done());
    }
    this.#exit = new Promise((resolve) => {
      this.#child.once("close", (code, signal) => {
        this.#closed = true;
        const error = new Error(`Codex app-server exited (${signal ?? code ?? "unknown"})`);
        for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
        this.#pending.clear();
        for (const listener of this.#listeners) listener({ method: "process/exited", params: { message: error.message } });
        resolve();
      });
    });
    this.#child.once("error", (error) => {
      for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
      this.#pending.clear();
    });
    // A write to a process that has just gone fails on the stream, not on the
    // call: without a listener that `EPIPE` is an uncaught error, and takes the
    // server down with the turn. `close` above is what ends the turn.
    this.#child.stdin.on("error", () => {});
    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => this.#read(chunk));
    // stderr may contain runtime diagnostics or request details. It is never
    // forwarded into the task transcript or logged with credentials.
    this.#child.stderr.resume();
  }

  onNotification(listener: (event: CodexNotification) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onRequest(handler: (request: CodexRequest) => void): () => void {
    this.#requestHandler = handler;
    return () => { this.#requestHandler = undefined; };
  }

  respond(id: string | number, result: JsonObject): void {
    if (this.#closed) throw new Error("Codex app-server is closed");
    this.#child.stdin.write(`${JSON.stringify({ id, result })}\n`);
  }

  rejectRequest(id: string | number, message: string): void {
    if (!this.#closed) this.#child.stdin.write(`${JSON.stringify({ id, error: { code: -32601, message } })}\n`);
  }

  async initialize(): Promise<void> {
    await this.request("initialize", { clientInfo: { name: "Vgent", version: "0.1" } });
    this.notify("initialized");
  }

  request(method: string, params: JsonObject, timeoutMs = 120_000): Promise<JsonObject> {
    if (this.#closed) return Promise.reject(new Error("Codex app-server is closed"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Codex ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (error != null) {
          this.#pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    });
  }

  notify(method: string, params?: JsonObject): void {
    if (!this.#closed) this.#child.stdin.write(`${JSON.stringify({ method, ...(params == null ? {} : { params }) })}\n`);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    const pid = this.#child.pid;
    if (pid != null && process.platform !== "win32") {
      try { process.kill(-pid, "SIGTERM"); } catch { this.#child.kill("SIGTERM"); }
    } else {
      this.#child.kill("SIGTERM");
    }
    await Promise.race([this.#exit, delay(3_000)]);
    if (!this.#closed && pid != null && process.platform !== "win32") {
      try { process.kill(-pid, "SIGKILL"); } catch { this.#child.kill("SIGKILL"); }
    }
    await this.#exit;
    // The shim exits with the native binary, but helpers the binary started
    // (the startup plugin sync runs git inside CODEX_HOME) can still be
    // writing. Return only once the whole group is gone.
    if (pid != null && process.platform !== "win32") await drainGroup(pid);
  }

  #read(chunk: string): void {
    this.#buffer += chunk;
    for (;;) {
      const end = this.#buffer.indexOf("\n");
      if (end < 0) return;
      const line = this.#buffer.slice(0, end).trim();
      this.#buffer = this.#buffer.slice(end + 1);
      if (line === "") continue;
      let message: JsonObject;
      try { message = JSON.parse(line) as JsonObject; } catch { continue; }
      // Both peers allocate request IDs. A server request can have the same
      // numeric ID as one of ours; inspect its method before the pending map.
      if (typeof message.method === "string" && (typeof message.id === "number" || typeof message.id === "string")) {
        const request = { id: message.id, method: message.method, params: (message.params as JsonObject | undefined) ?? {} };
        if (this.#requestHandler != null) this.#requestHandler(request);
        else this.rejectRequest(request.id, `Unsupported Codex request: ${request.method}`);
        continue;
      }
      if (typeof message.id === "number") {
        const pending = this.#pending.get(message.id);
        if (pending == null) continue;
        this.#pending.delete(message.id);
        clearTimeout(pending.timer);
        const fault = message.error as JsonObject | undefined;
        if (fault != null) pending.reject(new Error(String(fault.message ?? "Codex request failed")));
        else pending.resolve((message.result as JsonObject | undefined) ?? {});
        continue;
      }
      if (typeof message.method === "string") {
        const event = { method: message.method, params: (message.params as JsonObject | undefined) ?? {} };
        for (const listener of this.#listeners) listener(event);
      }
    }
  }
}
