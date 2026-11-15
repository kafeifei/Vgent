import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineExtension, defineTool, section, type Extension, type JsonObject, type ToolRegistration } from "@earendil-works/pi-durable";
import { createToolSearchExtension, TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import {
  createMcpToolName,
  limitMcpContent,
  McpClient,
  normalizeMcpInputSchema,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
  type CallToolResult,
  type ContentBlock,
  type McpTransport,
  type Tool,
} from "@earendil-works/pi-mcp";
import type { McpServerConfig } from "@vgent/engine";
import { guardProcess } from "@vgent/lifeline";
import type { Logger } from "../types.js";

/**
 * 设置页的 MCP 服务 for Pi Durable, through Pi's own client (`@earendil-works/pi-mcp`): one `McpClient` per server,
 * each of its tools a Pi tool named the way the package names them (`mcp__<server>__<tool>`).
 *
 * As for the in-house engine, a server that does not connect is a warning and the turn goes on without it, and a
 * local server is tied to this process. The servers are connected for one runner — one turn, or as long as it stays
 * parked — and closed with it.
 */
export interface PiMcpConnection {
  /** What to install and select: the servers' tools, and `tool_search` when they are deferred. Empty when nothing connected. */
  extensions: Extension[];
  /** Whether a tool is one of these servers'. */
  owns(toolName: string): boolean;
  /** Closes every client and ends every local server. Never throws. */
  close(): Promise<void>;
}

export interface PiMcpOptions {
  log: Pick<Logger, "warn">;
  /** Whose the local servers are — the task — for the record of processes this server started. */
  owner: string;
  /** Where the full text of a result too long for the model is saved, for it to `read`. */
  outputDir: string;
  /** Per server, to connect and list its tools; defaults to 30 s. */
  timeoutMs?: number;
}

/** A server that says nothing must not hold the turn: the in-house engine's limit. */
const CONNECT_TIMEOUT_MS = 30_000;

/**
 * Up to this many tools, all servers together, are offered to the model outright. Beyond it every one is deferred:
 * the model is told which servers there are and finds a tool with Pi's `tool_search`, so forty definitions do not
 * ride on every request of an engine whose whole prompt is a few hundred tokens.
 */
export const MCP_DIRECT_TOOL_LIMIT = 20;

/**
 * What a local server is started with: the handful of variables the AI SDK's transport — the one the in-house engine
 * starts the same servers through — passes on, over the entry's own. Not the server's whole environment, which is
 * what pi-mcp would hand it by default: the keys in it are not an MCP server's to read.
 */
function stdioEnv(custom: Record<string, string> | undefined): Record<string, string> {
  const env: Record<string, string> = { ...custom };
  for (const key of ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"]) {
    const value = process.env[key];
    if (value != null && !value.startsWith("()")) env[key] = value;
  }
  return env;
}

/**
 * A local server's transport, tied to this process. pi-mcp starts the server in a process group of its own and ends
 * the group when the transport closes, or when this process exits in an orderly way. A process that is killed
 * outright does neither, so the group also gets a guard, from the moment it exists until the server is gone.
 */
function tiedStdio(config: Extract<McpServerConfig, { command: string }>, owner: string): StdioTransport {
  const transport = new StdioTransport({
    command: config.command,
    ...(config.args != null ? { args: config.args } : {}),
    env: stdioEnv(config.env),
    inheritEnv: false,
  });
  const start = transport.start.bind(transport);
  transport.start = async () => {
    const before = Date.now();
    await start();
    const { pid } = transport;
    if (pid == null) return;
    const tie = guardProcess(pid, { mode: "group", kind: "mcp", owner, spawned: [before, Date.now()] });
    transport.onClose(() => tie.done());
  };
  return transport;
}

function transportFor(config: McpServerConfig, owner: string): McpTransport {
  if ("command" in config) return tiedStdio(config, owner);
  // pi-mcp 1.5.2 speaks stdio and Streamable HTTP. A server that only has the older SSE transport cannot be reached.
  if (config.transport === "sse") throw new Error("Pi Durable 的 MCP 客户端只支持 stdio 和 Streamable HTTP，这个服务配置的是 SSE");
  return new StreamableHttpTransport({ url: config.url });
}

async function connectWithin(config: McpServerConfig, owner: string, timeoutMs: number): Promise<{ client: McpClient; tools: Tool[] }> {
  const transport = transportFor(config, owner);
  const client = new McpClient({ name: "vgent", version: "1.0.0" });
  const attempt = (async () => {
    await client.connect(transport);
    return { client, tools: await client.listTools() };
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${timeoutMs / 1000} 秒内没有响应`)), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([attempt, deadline]);
  } catch (error) {
    // Whatever the attempt turns into after this is nobody's: end the server, should one have started.
    attempt.catch(() => {});
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    const stderr = transport instanceof StdioTransport ? transport.stderr.trim().slice(-500) : "";
    throw stderr !== "" && error instanceof Error ? new Error(`${error.message}\n${stderr}`, { cause: error }) : error;
  } finally {
    clearTimeout(timer);
  }
}

/** A result's blocks for the tool card: what the server said, without the bytes of an image, a sound or a file. */
function cardContent(content: readonly ContentBlock[]): JsonObject[] {
  return content.map((block) => {
    if (block.type === "image" || block.type === "audio") return { type: block.type, mimeType: block.mimeType };
    if (block.type === "resource" && "blob" in block.resource) return { type: "resource", resource: { uri: block.resource.uri, ...(block.resource.mimeType != null ? { mimeType: block.resource.mimeType } : {}) } };
    return JSON.parse(JSON.stringify(block)) as JsonObject;
  });
}

/**
 * Connects every configured server, in parallel, and returns their tools as Pi extensions. Each failure is logged
 * and skipped. A tool's result reaches the model as text and images (`toLlmContent`), cut in the middle when it is
 * too long with the whole of it saved under `outputDir`; its card gets the server's own blocks.
 */
export async function connectPiMcpServers(configs: readonly McpServerConfig[], options: PiMcpOptions): Promise<PiMcpConnection> {
  const { log } = options;
  const connected: { name: string; client: McpClient; tools: Tool[] }[] = [];
  await Promise.all(
    configs.map(async (config) => {
      try {
        connected.push({ name: config.name, ...(await connectWithin(config, options.owner, options.timeoutMs ?? CONNECT_TIMEOUT_MS)) });
      } catch (error) {
        log.warn(`MCP 服务 ${config.name} 连接失败，已跳过`, error);
      }
    }),
  );
  // In the order they are configured, whichever answered first: the tool list is part of the prompt.
  connected.sort((a, b) => configs.findIndex((config) => config.name === a.name) - configs.findIndex((config) => config.name === b.name));

  const close = async () => {
    await Promise.all(connected.map(({ client }) => client.close().catch(() => {})));
  };
  const total = connected.reduce((sum, server) => sum + server.tools.length, 0);
  if (total === 0) {
    await close();
    return { extensions: [], owns: () => false, close: async () => {} };
  }

  const deferred = total > MCP_DIRECT_TOOL_LIMIT;
  const names = new Set<string>();
  const saveOutput = async (data: string | Uint8Array, extension: string): Promise<string> => {
    await mkdir(options.outputDir, { recursive: true, mode: 0o700 });
    const path = join(options.outputDir, `mcp-${randomUUID()}${extension}`);
    await writeFile(path, data, { mode: 0o600 });
    return path;
  };
  const tools: ToolRegistration[] = connected.flatMap(({ name: server, client, tools: listed }) =>
    listed.map((tool) => {
      const name = createMcpToolName(server, tool.name, (candidate) => names.has(candidate));
      names.add(name);
      return defineTool({
        name,
        description: tool.description ?? tool.title ?? tool.name,
        parameters: normalizeMcpInputSchema(tool.inputSchema),
        ...(deferred ? { deferred: true as const } : {}),
        async execute(args, _api, callContext) {
          // No time limit of the client's own (it would give up after 30 s): a call takes as long as the server
          // takes, and ends with the turn when that is stopped.
          const result: CallToolResult = await client.callTool(tool.name, args as Record<string, unknown>, {
            timeoutMs: 0,
            ...(callContext.abortSignal != null ? { signal: callContext.abortSignal } : {}),
          });
          const { content } = await limitMcpContent(toLlmContent(result), saveOutput);
          return {
            output: content,
            ...(result.isError === true ? { isError: true } : {}),
            details: { content: cardContent(result.content), ...(result.isError === true ? { isError: true } : {}) },
          };
        },
      }) as ToolRegistration;
    }),
  );

  const listing = connected.filter((server) => server.tools.length > 0).map((server) => `${server.name} (${server.tools.length})`).join(", ");
  const mcp = defineExtension({
    name: "vgent-mcp",
    tools,
    // Offered outright, the tools speak for themselves. Deferred, the model has to be told there is something to find.
    ...(deferred
      ? { sections: [section("mcp-servers", () => `MCP servers connected, with how many tools each has: ${listing}. Their tools are not offered upfront: find the one you need with \`${TOOL_SEARCH_TOOL_NAME}\`, and it is yours to call from the next step on.`, { tag: false })] }
      : {}),
  });
  return { extensions: deferred ? [mcp, createToolSearchExtension()] : [mcp], owns: (toolName) => names.has(toolName), close };
}
