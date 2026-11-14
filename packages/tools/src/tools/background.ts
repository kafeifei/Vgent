import { tool } from "ai";
import { z } from "zod";
import type { BackgroundScope } from "../background.js";

const commandSchema = z.object({
  id: z.string(),
  command: z.string(),
  pid: z.number(),
  status: z.enum(["running", "exited"]),
  exitCode: z.number().optional(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  outputFiles: z.object({ stdout: z.string(), stderr: z.string() }),
  note: z.string().optional(),
});

/** The other half of `bash`'s `run_in_background`: see what is running, and stop it. */
export function createBackgroundTool(scope: BackgroundScope) {
  return tool({
    description:
      "List or stop the commands this turn started with bash's run_in_background. " +
      "`list` gives each one's id, status, exit code and log files; `stop` ends one by id.",
    inputSchema: z.object({
      action: z.enum(["list", "stop"]),
      id: z.string().optional().describe("The command to stop. Required for `stop`."),
    }),
    outputSchema: z.object({ commands: z.array(commandSchema) }),
    execute: async ({ action, id }) => {
      if (action === "list") return { commands: scope.list() };
      if (id == null || id === "") throw new Error("`stop` needs the id of a background command; `list` shows them.");
      return { commands: [await scope.stop(id)] };
    },
  });
}
