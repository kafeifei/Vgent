import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApprovalPolicy, decideApproval } from "./permissions.js";

const bash = (mode: "allow-reads" | "allow-edits" | "allow-all", command: string) =>
  decideApproval({ mode, toolName: "bash", input: { command } });

describe("decideApproval", () => {
  it("allows Cua observation and asks before desktop actions", () => {
    for (const mode of ["allow-reads", "allow-edits"] as const) {
      expect(decideApproval({ mode, toolName: "cua__get_desktop_state", input: {} })).toBe("not-applicable");
      expect(decideApproval({ mode, toolName: "cua__click", input: {} })).toBe("user-approval");
      expect(decideApproval({ mode, toolName: "cua__type_text", input: {} })).toBe("user-approval");
    }
  });
  it("never asks in allow-all", () => {
    for (const toolName of ["read", "grep", "glob", "write", "edit", "bash", "askUserQuestions", "somethingNew"]) {
      expect(decideApproval({ mode: "allow-all", toolName, input: { command: "rm -rf /" } })).toBe("not-applicable");
    }
  });

  it("lets read-only tools through in every mode", () => {
    for (const mode of ["allow-reads", "allow-edits"] as const) {
      for (const toolName of ["read", "grep", "glob"]) {
        expect(decideApproval({ mode, toolName, input: {} })).toBe("not-applicable");
      }
    }
  });

  it("asks before writes and edits in allow-reads but not in allow-edits", () => {
    for (const toolName of ["write", "edit"]) {
      expect(decideApproval({ mode: "allow-reads", toolName, input: {} })).toBe("user-approval");
      expect(decideApproval({ mode: "allow-edits", toolName, input: {} })).toBe("not-applicable");
    }
  });

  it("asks before a write that leaves commands for the next worktree, even where edits are approved", () => {
    for (const toolName of ["write", "edit"]) {
      for (const file_path of [".vgent/worktrees.json", "/repo/.cursor/worktrees.json", "sub\\.vgent\\worktrees.json"]) {
        expect(decideApproval({ mode: "allow-edits", toolName, input: { file_path } }), `${toolName} ${file_path}`).toBe("user-approval");
      }
      // The same file under another spelling of its path is still that file.
      for (const file_path of [".vgent/./worktrees.json", ".vgent//worktrees.json", "src/../.vgent/worktrees.json", "./.cursor/worktrees.json", ".VGENT/Worktrees.JSON", "/repo/./.cursor//worktrees.json"]) {
        expect(decideApproval({ mode: "allow-edits", toolName, input: { file_path } }), `${toolName} ${file_path}`).toBe("user-approval");
      }
      // Ordinary files, and look-alikes, are edited as before.
      for (const file_path of ["src/worktrees.json", ".vgent/settings.json", "not.vgent/worktrees.json", ".vgent/worktrees.json.bak", ".vgent/x/../settings.json", "../.vgent/worktrees.json.d"]) {
        expect(decideApproval({ mode: "allow-edits", toolName, input: { file_path } }), `${toolName} ${file_path}`).toBe("not-applicable");
      }
      // A standing 「一直允许」 of the tool, and 全自动, are the user's own call.
      expect(decideApproval({ mode: "allow-edits", toolName, input: { file_path: ".vgent/worktrees.json" }, alwaysAllow: [toolName] })).toBe("not-applicable");
      expect(decideApproval({ mode: "allow-all", toolName, input: { file_path: ".vgent/worktrees.json" } })).toBe("not-applicable");
    }
  });

  // Spellings of `.vgent/worktrees.json` / `.cursor/worktrees.json` that a filesystem
  // may take for the file itself, and that ASCII-only `/i` matching missed.
  const setupConfigSpellings = [
    ".vgent/worktreeſ.json", // long s: APFS folds it to `s`
    ".curſor/worktrees.json",
    ".VGENT/WORKTREEſ.JSON",
    ".vgent/wor\u212atrees.json", // Kelvin sign: canonically `K`
    ".cursor/ｗｏｒｋｔｒｅｅｓ．ｊｓｏｎ", // fullwidth
    "．ｖｇｅｎｔ/worktrees.json",
    ".vg\u200cent/worktrees.json", // HFS+ ignores zero-width code points
    ".vgent\u034f/worktrees.json", // combining grapheme joiner, default-ignorable
    "sub/../.curſor/./worktreeſ.json",
  ];

  it("asks before a worktree setup config under any spelling the filesystem folds to it", () => {
    for (const toolName of ["write", "edit"]) {
      for (const file_path of setupConfigSpellings) {
        expect(decideApproval({ mode: "allow-edits", toolName, input: { file_path } }), `${toolName} ${JSON.stringify(file_path)}`).toBe("user-approval");
      }
      // A combining mark makes another name (`é` is not `e`), and a fullwidth
      // solidus is part of a name, not a separator.
      for (const file_path of [".vgent/worktree\u0301s.json", ".vgent／worktrees.json", "docs/worktrees.json", ".vgent/other.json"]) {
        expect(decideApproval({ mode: "allow-edits", toolName, input: { file_path } }), `${toolName} ${JSON.stringify(file_path)}`).toBe("not-applicable");
      }
    }
  });

  it("asks before every spelling this filesystem resolves to a worktree setup config", async () => {
    const root = await mkdtemp(join(tmpdir(), "vgent-setup-config-"));
    try {
      for (const dir of [".vgent", ".cursor"]) {
        await mkdir(join(root, dir));
        await writeFile(join(root, dir, "worktrees.json"), "{}");
      }
      // macOS's default volume is case-insensitive APFS, where the long s and the
      // Kelvin sign really are the file: without that the check below would say nothing.
      if (process.platform === "darwin" && existsSync(join(root, ".VGENT", "WORKTREES.JSON"))) {
        expect(existsSync(join(root, ".vgent", "worktreeſ.json"))).toBe(true);
        expect(existsSync(join(root, ".curſor", "worktrees.json"))).toBe(true);
        expect(existsSync(join(root, ".vgent", "wor\u212atrees.json"))).toBe(true);
      }
      const candidates = [...setupConfigSpellings, ".Vgent/WorkTrees.Json", ".vgent/worktrees.json\u200b", ".vgent/wor\u212atreeſ.json"];
      for (const file_path of candidates) {
        if (!existsSync(join(root, file_path))) continue;
        expect(decideApproval({ mode: "allow-edits", toolName: "write", input: { file_path: join(root, file_path) } }), JSON.stringify(file_path)).toBe("user-approval");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never asks before askUserQuestions, in any mode", () => {
    for (const mode of ["allow-reads", "allow-edits", "allow-all"] as const) {
      expect(decideApproval({ mode, toolName: "askUserQuestions", input: {} })).toBe("not-applicable");
    }
  });

  it("never asks before updatePlan, in any mode", () => {
    for (const mode of ["allow-reads", "allow-edits", "allow-all"] as const) {
      expect(decideApproval({ mode, toolName: "updatePlan", input: {} })).toBe("not-applicable");
    }
  });

  it("asks before every shell command in allow-reads, allowlist or not", () => {
    expect(bash("allow-reads", "git status")).toBe("user-approval");
    expect(bash("allow-reads", "rm -rf /")).toBe("user-approval");
  });

  it("judges a command started in the background exactly as the same command in the foreground", () => {
    const commands = ["ls -la", "git status", "pnpm dev", "rm -rf build", "git push", "sleep 30 && echo done"];
    const lists = [undefined, ["bash(pnpm dev)"], ["bash(git push)", "bash(rm)"]];
    for (const mode of ["allow-reads", "allow-edits", "allow-all"] as const) {
      for (const alwaysAllow of lists) {
        for (const command of commands) {
          const options = { mode, toolName: "bash", ...(alwaysAllow ? { alwaysAllow } : {}) };
          const foreground = decideApproval({ ...options, input: { command } });
          expect(decideApproval({ ...options, input: { command, run_in_background: true } }), `${mode} ${command}`).toBe(foreground);
          expect(createApprovalPolicy(mode, alwaysAllow).toolApproval({ toolCall: { toolName: "bash", input: { command, run_in_background: true } } })).toBe(foreground);
        }
      }
    }
    // And it does ask where the foreground would.
    expect(decideApproval({ mode: "allow-edits", toolName: "bash", input: { command: "pnpm dev", run_in_background: true } })).toBe("user-approval");
    expect(decideApproval({ mode: "allow-edits", toolName: "bash", input: { command: "git status", run_in_background: true } })).toBe("not-applicable");
  });

  it("never asks before listing or stopping background commands, in any mode", () => {
    for (const mode of ["allow-reads", "allow-edits", "allow-all"] as const) {
      expect(decideApproval({ mode, toolName: "background", input: { action: "list" } })).toBe("not-applicable");
      expect(decideApproval({ mode, toolName: "background", input: { action: "stop", id: "bg-1" } })).toBe("not-applicable");
    }
  });

  it("treats an unknown tool as side-effecting", () => {
    expect(decideApproval({ mode: "allow-edits", toolName: "deployToProd", input: {} })).toBe("user-approval");
  });

  it("asks when bash input has no command string", () => {
    expect(decideApproval({ mode: "allow-edits", toolName: "bash", input: {} })).toBe("user-approval");
    expect(decideApproval({ mode: "allow-edits", toolName: "bash", input: null })).toBe("user-approval");
    expect(decideApproval({ mode: "allow-edits", toolName: "bash", input: { command: 42 } })).toBe("user-approval");
  });
});

describe("createApprovalPolicy", () => {
  it("wires the decision into the shape toolApproval expects", () => {
    const { toolApproval: approval } = createApprovalPolicy("allow-edits");
    expect(approval({ toolCall: { toolName: "bash", input: { command: "git status" } } })).toBe("not-applicable");
    expect(approval({ toolCall: { toolName: "bash", input: { command: "cat x; rm -rf /" } } })).toBe("user-approval");
    expect(approval({ toolCall: { toolName: "write", input: { file_path: "a" } } })).toBe("not-applicable");
  });
});

describe("alwaysAllow", () => {
  it("lets a listed tool through whatever the mode would have said", () => {
    expect(decideApproval({ mode: "allow-reads", toolName: "write", input: {}, alwaysAllow: ["write"] })).toBe("not-applicable");
    expect(decideApproval({ mode: "allow-reads", toolName: "somethingNew", input: {}, alwaysAllow: ["somethingNew"] })).toBe(
      "not-applicable",
    );
  });

  it("is command-scoped for bash: an entry names a command, not the whole shell", () => {
    expect(bash("allow-reads", "echo hi")).toBe("user-approval");
    const withEcho = (command: string) =>
      decideApproval({ mode: "allow-reads", toolName: "bash", input: { command }, alwaysAllow: ["bash(echo)"] });
    expect(withEcho("echo hi")).toBe("not-applicable");
    expect(withEcho("echo a && echo b")).toBe("not-applicable");
    expect(withEcho("echo a && rm x")).toBe("user-approval");
    expect(withEcho("rm -rf /")).toBe("user-approval");
  });

  /**
   * The same table the browser runs (`pendingAutoApprovals`), here on the
   * decision the in-house engine actually makes for its own `bash` tool.
   */
  it("needs the sub-command for a composite head, in every mode that asks", () => {
    const decide = (command: string, alwaysAllow: string[], mode: "allow-reads" | "allow-edits" = "allow-reads") =>
      decideApproval({ mode, toolName: "bash", input: { command }, alwaysAllow });

    expect(decide("git push", ["bash(git push)"])).toBe("not-applicable");
    // The legacy entry: it no longer answers anything.
    expect(decide("git push", ["bash(git)"])).toBe("user-approval");
    expect(decide("git push", ["bash(git status)"])).toBe("user-approval");
    expect(decide("git commit -m wip && git push", ["bash(git commit)"])).toBe("user-approval");
    expect(decide("git -C /other push", ["bash(git push)"])).toBe("user-approval");
    // 自动改文件 does not widen shell commands: they still go through the list.
    expect(decide("git push", ["bash(git)"], "allow-edits")).toBe("user-approval");
    expect(decide("git push", ["bash(git push)"], "allow-edits")).toBe("not-applicable");
  });

  it("leaves every other tool alone", () => {
    expect(decideApproval({ mode: "allow-reads", toolName: "write", input: {}, alwaysAllow: ["bash(rm)"] })).toBe("user-approval");
    expect(decideApproval({ mode: "allow-reads", toolName: "write", input: {}, alwaysAllow: [] })).toBe("user-approval");
  });

  it("reaches the agent through createApprovalPolicy's second argument", () => {
    const { toolApproval: approval } = createApprovalPolicy("allow-reads", ["bash(rm)"]);
    expect(approval({ toolCall: { toolName: "bash", input: { command: "rm -rf /" } } })).toBe("not-applicable");
    expect(approval({ toolCall: { toolName: "write", input: {} } })).toBe("user-approval");
  });
});

describe("policy description and execution", () => {
  it.each(["allow-reads", "allow-edits", "allow-all"] as const)("describes a subagent's actual non-shell decisions in %s", (mode) => {
    const policy = createApprovalPolicy(mode, ["write"]);
    const names = ["read", "edit", "write", "unknown"];
    const lines = policy.describe(names, false).split("\n");
    for (const name of names) {
      const decision = policy.toolApproval({ toolCall: { toolName: name, input: {} } });
      const line = lines.find((line) => line.startsWith(decision === "not-applicable" ? "Run without tool approval:" : "Calls to "));
      expect(line).toContain(name);
    }
  });

  it("tells a subagent under allow-edits that worktree setup configs are still denied", () => {
    const line = (mode: "allow-reads" | "allow-edits" | "allow-all") =>
      createApprovalPolicy(mode).describe(["read", "write"], false).split("\n").find((text) => text.includes("worktree setup config"));
    expect(line("allow-edits")).toContain("are denied in this subagent");
    expect(line("allow-reads")).toBeUndefined();
    expect(line("allow-all")).toBeUndefined();
  });

  it("tells the interactive agent the same thing in every mode, so a mode change keeps the prompt cache", () => {
    const names = ["read", "edit", "write", "bash"];
    const descriptions = new Set(
      (["allow-reads", "allow-edits", "allow-all"] as const).flatMap((mode) => [
        createApprovalPolicy(mode).describe(names, true),
        createApprovalPolicy(mode, ["write", "bash(git)"]).describe(names, true),
      ]),
    );
    expect(descriptions.size).toBe(1);
    expect([...descriptions][0]).toContain("let the approval system handle it");
  });

  it("snapshots standing approvals and describes command checks without advertising obsolete entries", () => {
    const entries = ["bash(touch)", "bash(git)"];
    const policy = createApprovalPolicy("allow-reads", entries);
    entries.push("edit");
    const description = policy.describe(["bash", "edit"], false);
    expect(description).toContain("bash(touch)");
    expect(description).not.toContain("bash(git)");
    expect(description).toContain("every segment");
    expect(description).toContain("are denied in this subagent");
    expect(policy.toolApproval({ toolCall: { toolName: "edit", input: {} } })).toBe("user-approval");
    expect(policy.toolApproval({ toolCall: { toolName: "bash", input: { command: "touch x" } } })).toBe("not-applicable");
    expect(policy.toolApproval({ toolCall: { toolName: "bash", input: { command: "touch x && rm x" } } })).toBe("user-approval");
  });
});
