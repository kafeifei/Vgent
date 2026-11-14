import { tool } from "ai";
import { z } from "zod";
import type { BackgroundScope } from "../background.js";
import { truncateKeepingEnds } from "../output.js";

/** Shape shared by `Experimental_SandboxSession.run` and the local runner, so the tool treats both identically. */
export interface Runner {
  run(options: {
    command: string;
    workingDirectory?: string;
    env?: Record<string, string>;
    abortSignal?: AbortSignal;
    onOutput?: (output: { stdout: string; stderr: string }) => void;
    onStart?: (started: { outputFiles?: { stdout: string; stderr: string } }) => void;
  }): PromiseLike<{
    exitCode: number;
    stdout: string;
    stderr: string;
    outputFiles?: { stdout: string; stderr: string };
    outputTruncated?: boolean;
  }>;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 3_600_000;
/** What `timeout(1)` exits with: the command did not fail, it ran out of time. */
const TIMEOUT_EXIT_CODE = 124;

export interface BashToolDeps {
  runner: Runner;
  workDir: string;
  /** Resolves and validates `working_directory` against the working directory. */
  resolveDir: (path: string) => Promise<string>;
  maxOutputChars: number;
  /**
   * Where `run_in_background` starts its commands and where their logs go.
   * Absent, the parameter is not offered at all: a subagent, a sandbox and a
   * host with nobody to end the commands have no background.
   */
  background?: { scope: BackgroundScope; outputDir: string };
}

export const bashOutputSchema = z.object({
  exitCode: z.number().describe("The command's exit code."),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean().describe("True when stdout or stderr was truncated."),
  durationMs: z.number(),
  outputFiles: z.object({ stdout: z.string(), stderr: z.string() }).optional(),
});

/** What a `run_in_background` call returns: the command is running, and this is how to follow it. */
export const bashStartedSchema = z.object({
  status: z.literal("started"),
  id: z.string().describe("Names the command to the background tool."),
  pid: z.number().describe("The command's shell, which is also its process group."),
  startedAt: z.string(),
  outputFiles: z.object({ stdout: z.string(), stderr: z.string() }).describe("Growing logs; read them with the read tool."),
});

export function createBashTool({ runner, workDir, resolveDir, maxOutputChars, background }: BashToolDeps) {
  const inputSchema = z.object({
    command: z.string().min(1).describe("The shell command to execute via `/bin/sh -c`."),
    timeout_ms: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(`Timeout in milliseconds. Defaults to ${DEFAULT_TIMEOUT_MS}, capped at ${MAX_TIMEOUT_MS}.`),
    working_directory: z
      .string()
      .optional()
      .describe("Working directory for the command, relative to the task working directory. Defaults to the working directory."),
    run_in_background: z
      .boolean()
      .optional()
      .describe(
        "Start the command and return at once with its id, pid and log files, for a dev server, a watcher or a long build to check on later. " +
          "No timeout applies. Read its progress from the log files with the read tool; list or stop it with the background tool. " +
          "Do not append `&`: the command ends when its shell exits, and it is stopped when this turn ends.",
      ),
  });
  return tool({
    description:
      "Run a shell command in the working directory and return its output. " +
      `Defaults to a ${DEFAULT_TIMEOUT_MS}ms timeout (max ${MAX_TIMEOUT_MS}ms); a command that runs out of time is stopped and ` +
      `returns what it printed so far with exit code ${TIMEOUT_EXIT_CODE}. Output is truncated ` +
      `to ${maxOutputChars} characters, keeping the start and the end. When outputFiles are returned, read those paths for the complete output.`,
    // Without a background the parameter is not in the schema the model is sent.
    inputSchema: background ? inputSchema : (inputSchema.omit({ run_in_background: true }) as unknown as typeof inputSchema),
    outputSchema: z.union([bashOutputSchema, bashStartedSchema]),
    execute: async ({ command, timeout_ms, working_directory, run_in_background }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      const timeoutMs = Math.min(timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
      const cwd = working_directory ? await resolveDir(working_directory) : workDir;

      if (run_in_background === true && background != null) {
        const started = await background.scope.start({
          command,
          cwd,
          outputDir: background.outputDir,
          ...(abortSignal ? { abortSignal } : {}),
        });
        return { status: "started" as const, id: started.id, pid: started.pid, startedAt: started.startedAt, outputFiles: started.outputFiles };
      }

      const controller = new AbortController();
      const forwardAbort = () => controller.abort(abortSignal?.reason);
      if (abortSignal) {
        if (abortSignal.aborted) forwardAbort();
        else abortSignal.addEventListener("abort", forwardAbort, { once: true });
      }

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException(`Command timed out after ${timeoutMs}ms`, "TimeoutError"));
      }, timeoutMs);

      const start = Date.now();
      let latest = { stdout: "", stderr: "" };
      let outputFiles: { stdout: string; stderr: string } | undefined;
      try {
        const result = await runner.run({
          command,
          workingDirectory: cwd,
          abortSignal: controller.signal,
          onOutput: (output) => {
            latest = output;
          },
          onStart: (started) => {
            outputFiles = started.outputFiles;
          },
        });
        const stdout = truncateKeepingEnds(result.stdout, maxOutputChars);
        const stderr = truncateKeepingEnds(result.stderr, maxOutputChars);
        return {
          exitCode: result.exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          truncated: result.outputTruncated === true || stdout.truncated || stderr.truncated,
          ...(result.outputFiles ? { outputFiles: result.outputFiles } : {}),
          durationMs: Date.now() - start,
        };
      } catch (error) {
        // Stopped by the user, or failed to start: that is not a result.
        if (!timedOut || abortSignal?.aborted) throw error;
        // Out of time is. What a build or a test run printed before it was
        // stopped is usually what the model needs to decide what to do next.
        const note = `[Command timed out after ${timeoutMs}ms and was terminated.]`;
        const stdout = truncateKeepingEnds(latest.stdout, maxOutputChars);
        const stderr = truncateKeepingEnds(latest.stderr === "" ? note : `${latest.stderr}\n${note}`, maxOutputChars);
        return {
          exitCode: TIMEOUT_EXIT_CODE,
          stdout: stdout.text,
          stderr: stderr.text,
          truncated: stdout.truncated || stderr.truncated,
          ...(outputFiles ? { outputFiles } : {}),
          durationMs: Date.now() - start,
        };
      } finally {
        clearTimeout(timer);
        if (abortSignal) abortSignal.removeEventListener("abort", forwardAbort);
      }
    },
  });
}
