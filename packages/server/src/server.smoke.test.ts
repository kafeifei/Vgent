import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describeSubscriptionAuth } from "@vgent/providers";
import { isToolUIPart, type UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { createApp, type VgentApp } from "./app.js";
import type { HarnessState, Project, ThreadRecord } from "./types.js";
import { consoleLogger } from "./types.js";

/**
 * Drives the real engines through the HTTP surface, using the caller's own
 * logins. Off by default: it costs requests and the first bootstrap installs
 * each bridge with pnpm, which takes minutes.
 */
const smoke = process.env.VGENT_SMOKE === "1" ? it : it.skip;

/**
 * The Codex harness and the in-house engine's default model both run on the
 * machine's ChatGPT / Codex login. Without one there is nothing to smoke-test,
 * so those two cases skip with a warning instead of failing.
 */
const hasCodexLogin = (await describeSubscriptionAuth()).codex.available;
const codexSmoke = process.env.VGENT_SMOKE === "1" && hasCodexLogin ? it : it.skip;

const TOKEN = "smoke-token";
const ORIGIN = "http://127.0.0.1:7412";
const REPO_PATH = resolve(import.meta.dirname, "../../..");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function request(app: VgentApp, path: string, init?: RequestInit): Promise<Response> {
  return app.app.request(`${ORIGIN}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init?.body != null ? { "content-type": "application/json" } : {}) },
  });
}

const postJson = (app: VgentApp, path: string, body: unknown) => request(app, path, { method: "POST", body: JSON.stringify(body) });

async function collectText(response: Response): Promise<string> {
  const body = await response.text();
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as { type: string; delta?: string; errorText?: string })
    .filter((chunk) => {
      if (chunk.type === "error") throw new Error(`流里出现错误: ${chunk.errorText}`);
      return chunk.type === "text-delta";
    })
    .map((chunk) => chunk.delta ?? "")
    .join("");
}

async function waitForIdle(app: VgentApp, threadId: string): Promise<ThreadRecord> {
  for (let attempt = 0; attempt < 600; attempt++) {
    const record = (await (await request(app, `/api/threads/${threadId}`)).json()) as ThreadRecord;
    if (record.status !== "running") return record;
    await sleep(500);
  }
  throw new Error("线程一直停在 running");
}

async function waitForHarnessFile(path: string): Promise<HarnessState> {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await stat(path).catch(() => undefined)) return JSON.parse(await readFile(path, "utf8")) as HarnessState;
    await sleep(500);
  }
  throw new Error(`harness 状态文件没有出现: ${path}`);
}

async function waitForStatus(app: VgentApp, threadId: string, wanted: string): Promise<ThreadRecord> {
  for (let attempt = 0; attempt < 600; attempt++) {
    const record = (await (await request(app, `/api/threads/${threadId}`)).json()) as ThreadRecord;
    if (record.status === wanted) return record;
    if (record.status === "error") throw new Error(`线程进入 error: ${record.error}`);
    await sleep(500);
  }
  throw new Error(`线程没有进入状态 ${wanted}`);
}

/** Answers a pending approval the way `useChat`'s `addToolApprovalResponse` does. */
function respond(message: UIMessage, approved: boolean): UIMessage {
  return {
    ...message,
    parts: message.parts.map((part) =>
      isToolUIPart(part) && part.state === "approval-requested"
        ? { ...part, state: "approval-responded", approval: { ...part.approval, approved } }
        : part,
    ),
  } as UIMessage;
}

const approve = (message: UIMessage): UIMessage => respond(message, true);
const deny = (message: UIMessage): UIMessage => respond(message, false);

/** A throwaway git repo for an engine that is about to write into it. */
async function tempRepo(): Promise<string> {
  const repoPath = await mkdtemp(join(tmpdir(), "vgent-smoke-repo-"));
  await writeFile(join(repoPath, "hello-vgent.txt"), "hello from vgent\n");
  execFileSync("git", ["init", "--quiet"], { cwd: repoPath });
  return repoPath;
}

describe("@vgent/server (smoke)", () => {
  if (process.env.VGENT_SMOKE === "1" && !hasCodexLogin) {
    console.warn("[smoke] 跳过 Codex / vgent 冒烟：找不到可用的 ChatGPT / Codex 登录态（~/.codex/auth.json，或 CODEX_HOME）。");
  }

  smoke(
    "runs a turn on the Claude Code engine and resumes it after a simulated restart",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "vgent-server-smoke-"));
      const harnessPath = join(dataDir, "threads");

      const appA = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      let threadId: string;
      let firstReply: string;
      try {
        const project = (await (await postJson(appA, "/api/projects", { repoPath: REPO_PATH })).json()) as Project;
        const thread = (await (
          await postJson(appA, "/api/threads", { projectId: project.id, title: "冒烟", engine: "claude-code" })
        ).json()) as ThreadRecord;
        threadId = thread.id;

        const response = await postJson(appA, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "用一句话说明这个仓库是做什么的，不要调用工具" }] }],
        });
        expect(response.status).toBe(200);
        firstReply = await collectText(response);
        console.log(`[smoke] 第一轮回复: ${firstReply}`);
        expect(firstReply.trim().length).toBeGreaterThan(0);

        await waitForIdle(appA, threadId);
      } finally {
        await appA.shutdown();
      }

      const firstState = await waitForHarnessFile(join(harnessPath, `${threadId}.harness.json`));

      // A brand new app over the same data dir is what a server restart looks like.
      const appB = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      try {
        const restored = (await (await request(appB, `/api/threads/${threadId}`)).json()) as ThreadRecord;
        expect(restored.messages.length).toBeGreaterThanOrEqual(2);

        const response = await postJson(appB, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [...restored.messages, { id: "u2", role: "user", parts: [{ type: "text", text: "把你上一句话再重复一遍" }] }],
        });
        expect(response.status).toBe(200);
        const secondReply = await collectText(response);
        console.log(`[smoke] 第二轮回复: ${secondReply}`);
        expect(secondReply.trim().length).toBeGreaterThan(0);

        const final = await waitForIdle(appB, threadId);
        expect(final.status).toBe("idle");
        expect(final.messages.length).toBeGreaterThanOrEqual(4);
      } finally {
        await appB.shutdown();
      }

      const secondState = await waitForHarnessFile(join(harnessPath, `${threadId}.harness.json`));
      expect(secondState.sessionId).toBe(threadId);
      // The resume state was rewritten by the second turn, so the session really carried over.
      expect(secondState.updatedAt).not.toBe(firstState.updatedAt);

      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    },
    15 * 60 * 1000,
  );

  /**
   * The regression this pins down: 「拒绝」 on a Claude Code approval used to
   * leave the thread 「进行中」 forever, because the denial never reached the
   * runtime (the harness skipped a denial that came with its synthetic
   * `execution-denied` result, until 1.0.184). Only a real bridge can prove
   * the turn now ends by itself, so this one costs a request.
   */
  smoke(
    "ends a Claude Code turn by itself when the approval is denied",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "vgent-server-smoke-deny-"));
      const repoPath = await tempRepo();
      const target = join(repoPath, "deny-probe.txt");

      const app = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      try {
        const project = (await (await postJson(app, "/api/projects", { repoPath })).json()) as Project;
        const thread = (await (
          await postJson(app, "/api/threads", {
            projectId: project.id,
            title: "拒绝审批冒烟",
            engine: "claude-code",
            // 运行模式 defaults to 询问, which gates every shell command, so the
            // turn has to stop and ask.
          })
        ).json()) as ThreadRecord;
        const threadId = thread.id;

        const first = await postJson(app, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [
            {
              id: "u1",
              role: "user",
              parts: [{ type: "text", text: "用 Bash 工具执行这一条命令：date > deny-probe.txt。只执行这一条，不要做别的。" }],
            },
          ],
        });
        expect(first.status).toBe(200);
        await first.text();

        const parked = await waitForStatus(app, threadId, "awaiting-approval");
        expect(await stat(target).catch(() => undefined)).toBeUndefined();

        const denied = deny(parked.messages.at(-1)!);
        const second = await postJson(app, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [...parked.messages.slice(0, -1), denied],
        });
        expect(second.status).toBe(200);
        await second.text();

        // The whole point: nobody presses 「停止」 here. `waitForStatus` polls
        // for five minutes and throws if the thread is still `running`.
        const done = await waitForStatus(app, threadId, "idle");
        console.log(`[smoke][deny] 拒绝后最后一条消息: ${JSON.stringify(done.messages.at(-1))}`);
        // Denied means denied: the command never ran.
        expect(await stat(target).catch(() => undefined)).toBeUndefined();
        // And the runtime answered in text instead of hanging on the approval.
        expect(done.messages.some((message) => message.parts.some((part) => isToolUIPart(part) && part.state === "approval-requested"))).toBe(
          false,
        );
      } finally {
        await app.shutdown();
      }

      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
      await rm(repoPath, { recursive: true, force: true, maxRetries: 5 });
    },
    15 * 60 * 1000,
  );

  smoke(
    "freezes a Claude Code approval over a restart and finishes the turn afterwards",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "vgent-server-smoke-suspend-"));
      const repoPath = await tempRepo();
      const target = join(repoPath, "restart-probe.txt");
      const harnessFile = join(dataDir, "threads");

      const appA = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      let threadId: string;
      try {
        const project = (await (await postJson(appA, "/api/projects", { repoPath })).json()) as Project;
        const thread = (await (
          await postJson(appA, "/api/threads", {
            projectId: project.id,
            title: "重启续跑冒烟",
            engine: "claude-code",
          })
        ).json()) as ThreadRecord;
        threadId = thread.id;

        const response = await postJson(appA, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [
            {
              id: "u1",
              role: "user",
              parts: [{ type: "text", text: "用 Bash 工具执行这一条命令：date > restart-probe.txt。只执行这一条，不要做别的。" }],
            },
          ],
        });
        expect(response.status).toBe(200);
        await response.text();

        const parked = await waitForStatus(appA, threadId, "awaiting-approval");
        console.log(`[smoke][suspend] 停在审批，待批工具: ${parked.messages.at(-1)?.parts.filter(isToolUIPart).map((part) => part.type).join(", ")}`);
        expect(await stat(target).catch(() => undefined)).toBeUndefined();
      } finally {
        // A graceful shutdown must freeze the turn instead of killing it.
        await appA.shutdown();
      }

      const frozen = await waitForHarnessFile(join(harnessFile, `${threadId}.harness.json`));
      expect(frozen.continueFrom).toBeDefined();

      const appB = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      try {
        const restored = (await (await request(appB, `/api/threads/${threadId}`)).json()) as ThreadRecord;
        // The recovery pass left it alone: the bridge is still holding the turn.
        expect(restored.status).toBe("awaiting-approval");

        const approved = approve(restored.messages.at(-1)!);
        const response = await postJson(appB, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [...restored.messages.slice(0, -1), approved],
        });
        expect(response.status).toBe(200);
        await response.text();

        const done = await waitForStatus(appB, threadId, "idle");
        console.log(`[smoke][suspend] 审批后文件内容: ${JSON.stringify(await readFile(target, "utf8"))}`);
        expect((await readFile(target, "utf8")).length).toBeGreaterThan(0);
        expect(done.messages.length).toBeGreaterThanOrEqual(2);
      } finally {
        await appB.shutdown();
      }

      // The finished turn superseded the frozen one.
      const finished = JSON.parse(await readFile(join(harnessFile, `${threadId}.harness.json`), "utf8")) as HarnessState;
      expect(finished.resumeFrom).toBeDefined();
      expect(finished.continueFrom).toBeUndefined();

      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
      await rm(repoPath, { recursive: true, force: true, maxRetries: 5 });
    },
    15 * 60 * 1000,
  );

  codexSmoke(
    "runs a turn on the Codex engine and resumes it after a simulated restart",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "vgent-server-smoke-codex-"));
      const harnessPath = join(dataDir, "threads");

      const appA = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      let threadId: string;
      try {
        const project = (await (await postJson(appA, "/api/projects", { repoPath: REPO_PATH })).json()) as Project;
        const created = await postJson(appA, "/api/threads", {
          projectId: project.id,
          title: "Codex 冒烟",
          engine: "codex",
        });
        expect(created.status).toBe(200);
        threadId = ((await created.json()) as ThreadRecord).id;

        const response = await postJson(appA, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "用一句话说明这个仓库是做什么的，不要调用工具" }] }],
        });
        expect(response.status).toBe(200);
        const firstReply = await collectText(response);
        console.log(`[smoke][codex] 第一轮回复: ${firstReply}`);
        expect(firstReply.trim().length).toBeGreaterThan(0);

        await waitForIdle(appA, threadId);
      } finally {
        await appA.shutdown();
      }

      const firstState = await waitForHarnessFile(join(harnessPath, `${threadId}.harness.json`));
      expect(firstState.sessionId).toBe(threadId);

      const appB = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      try {
        const restored = (await (await request(appB, `/api/threads/${threadId}`)).json()) as ThreadRecord;
        expect(restored.messages.length).toBeGreaterThanOrEqual(2);

        const response = await postJson(appB, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [...restored.messages, { id: "u2", role: "user", parts: [{ type: "text", text: "把你上一句话再重复一遍" }] }],
        });
        expect(response.status).toBe(200);
        const secondReply = await collectText(response);
        console.log(`[smoke][codex] 第二轮回复: ${secondReply}`);
        expect(secondReply.trim().length).toBeGreaterThan(0);

        const final = await waitForIdle(appB, threadId);
        expect(final.status).toBe("idle");
        expect(final.messages.length).toBeGreaterThanOrEqual(4);
      } finally {
        await appB.shutdown();
      }

      const secondState = await waitForHarnessFile(join(harnessPath, `${threadId}.harness.json`));
      expect(secondState.updatedAt).not.toBe(firstState.updatedAt);

      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    },
    15 * 60 * 1000,
  );

  codexSmoke(
    "steers a native Codex turn while a shell command is running",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "vgent-server-smoke-codex-steer-"));
      const repoPath = await tempRepo();
      const app = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      try {
        const project = (await (await postJson(app, "/api/projects", { repoPath })).json()) as Project;
        // 运行模式 defaults to asking before a shell command. A turn parked on
        // that approval has nothing running to steer, so this one runs freely.
        await request(app, "/api/settings", { method: "PUT", body: JSON.stringify({ runMode: "allow-all" }) });
        const created = await postJson(app, "/api/threads", { projectId: project.id, engine: "codex" });
        expect(created.status).toBe(200);
        const threadId = ((await created.json()) as ThreadRecord).id;
        const response = await postJson(app, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Run the shell command sleep 8, then answer A." }] }],
        });
        const replyPromise = collectText(response).then((value) => ({ value }), (error: Error) => ({ error }));
        let commandStarted = false;
        let lastRecord: ThreadRecord | undefined;
        for (let attempt = 0; attempt < 600; attempt++) {
          const record = (await (await request(app, `/api/threads/${threadId}`)).json()) as ThreadRecord;
          lastRecord = record;
          if (record.status === "error") throw new Error(`Codex turn failed: ${record.error}`);
          if (record.status === "awaiting-approval") throw new Error("Codex asked before running the command: nothing is running to steer");
          commandStarted = record.messages.some((message) => message.parts.some((part) => isToolUIPart(part) && part.state === "input-available"));
          if (commandStarted) break;
          await sleep(250);
        }
        if (!commandStarted) throw new Error(`Codex command did not start: ${lastRecord?.status}: ${lastRecord?.error ?? "no error"}: ${JSON.stringify(lastRecord?.messages.at(-1)?.parts.map((part) => [part.type, "state" in part ? part.state : undefined, "text" in part ? part.text.slice(0, 80) : undefined]))}`);
        const accepted = (await (await postJson(app, `/api/threads/${threadId}/queue`, { text: "Change the final answer to B. Do not say A.", mode: "steer" })).json()) as ThreadRecord;
        expect(accepted.queue?.[0]).toMatchObject({ mode: "steer", accepted: true });
        const reply = await replyPromise;
        if ("error" in reply) throw reply.error;
        expect(reply.value.trim().endsWith("B")).toBe(true);
        await waitForIdle(app, threadId);
        for (let attempt = 0; attempt < 80; attempt++) {
          if (((await (await request(app, `/api/threads/${threadId}`)).json()) as ThreadRecord).queue?.length === 0) break;
          await sleep(250);
        }
        const finished = (await (await request(app, `/api/threads/${threadId}`)).json()) as ThreadRecord;
        expect(finished.queue ?? []).toHaveLength(0);
      } finally {
        await app.shutdown();
        await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
        await rm(repoPath, { recursive: true, force: true, maxRetries: 5 });
      }
    },
    15 * 60 * 1000,
  );

  codexSmoke(
    "parks a vgent approval, survives a restart, and finishes the write afterwards",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "vgent-server-smoke-vgent-"));
      const repoPath = await tempRepo();
      const target = join(repoPath, "SMOKE.txt");

      const appA = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      let threadId: string;
      let parked: ThreadRecord;
      try {
        const project = (await (await postJson(appA, "/api/projects", { repoPath })).json()) as Project;
        // 运行模式 defaults to 自动改文件, which would write without asking; this
        // test is about the approval path, so it picks 询问 itself.
        await request(appA, "/api/settings", { method: "PUT", body: JSON.stringify({ runMode: "allow-reads" }) });
        // No model: the turn takes the first one the engine's list offers.
        const created = await postJson(appA, "/api/threads", {
          projectId: project.id,
          title: "自研引擎冒烟",
          engine: "vgent"
        });
        expect(created.status).toBe(200);
        threadId = ((await created.json()) as ThreadRecord).id;

        const response = await postJson(appA, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [
            {
              id: "u1",
              role: "user",
              parts: [{ type: "text", text: "在仓库根目录用 write 工具新建 SMOKE.txt，内容就写 hello from vgent，写完直接结束。" }],
            },
          ],
        });
        expect(response.status).toBe(200);
        await response.text();

        // `allow-reads` gates `write`, so the turn has to stop and ask.
        parked = await waitForStatus(appA, threadId, "awaiting-approval");
        console.log(`[smoke][vgent] 停在审批，待批工具: ${parked.messages.at(-1)?.parts.filter(isToolUIPart).map((part) => part.type).join(", ")}`);
        expect(await stat(target).catch(() => undefined)).toBeUndefined();
      } finally {
        await appA.shutdown();
      }

      // The in-house engine is stateless, so the restart must leave the pending
      // approval answerable and must never have written harness resume state.
      expect(await stat(join(dataDir, "threads", `${threadId}.harness.json`)).catch(() => undefined)).toBeUndefined();

      const appB = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      try {
        const restored = (await (await request(appB, `/api/threads/${threadId}`)).json()) as ThreadRecord;
        expect(restored.status).toBe("awaiting-approval");

        const approved = approve(restored.messages.at(-1)!);
        const response = await postJson(appB, `/api/chat/${threadId}`, {
          id: threadId,
          messages: [...restored.messages.slice(0, -1), approved],
        });
        expect(response.status).toBe(200);
        await response.text();

        const done = await waitForStatus(appB, threadId, "idle");
        console.log(`[smoke][vgent] 审批后文件内容: ${JSON.stringify(await readFile(target, "utf8"))}`);
        expect((await readFile(target, "utf8")).length).toBeGreaterThan(0);
        expect(done.messages.length).toBeGreaterThanOrEqual(2);
      } finally {
        await appB.shutdown();
      }

      expect(await stat(join(dataDir, "threads", `${threadId}.harness.json`)).catch(() => undefined)).toBeUndefined();

      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
      await rm(repoPath, { recursive: true, force: true, maxRetries: 5 });
    },
    15 * 60 * 1000,
  );

  codexSmoke(
    "Pi Durable: asks a question, waits for a write's approval, plans without touching a file, and says what a 压缩 came to",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "vgent-server-smoke-pi-"));
      const repoPath = await tempRepo();
      const app = createApp({ dataDir, token: TOKEN, log: consoleLogger });
      const thread = async () => (await (await request(app, `/api/threads/${threadId}`)).json()) as ThreadRecord;
      const lastTools = (record: ThreadRecord) => record.messages.at(-1)?.parts.filter(isToolUIPart) ?? [];
      let threadId = "";
      try {
        const project = (await (await postJson(app, "/api/projects", { repoPath })).json()) as Project;
        await request(app, "/api/settings", { method: "PUT", body: JSON.stringify({ runMode: "allow-reads" }) });
        // No model: the turn takes the first one the engine's list offers.
        const created = await postJson(app, "/api/threads", { projectId: project.id, title: "Pi 冒烟", engine: "pi" });
        expect(created.status).toBe(200);
        threadId = ((await created.json()) as ThreadRecord).id;

        // --- a question, through the card ------------------------------------
        const first = await postJson(app, `/api/chat/${threadId}`, {
          message: {
            id: "u1",
            role: "user",
            parts: [{ type: "text", text: "先用 askUserQuestions 工具问我一个问题：新文件叫什么名字，给两个选项 PI-A.txt 和 PI-B.txt。等我回答之后，用 write 工具在仓库根目录新建我选的那个文件，内容写 hello from pi，然后直接结束。" }],
          },
        });
        expect(first.status).toBe(200);
        await first.text();
        const asking = await waitForStatus(app, threadId, "awaiting-input");
        const question = lastTools(asking).find((part) => part.state === "input-available");
        console.log(`[smoke][pi] 提问: ${JSON.stringify(question?.input).slice(0, 400)}`);
        expect(question).toBeDefined();
        const input = question!.input as { questions: Array<{ id?: string; options?: Array<{ id?: string; label?: string }> }> };
        const asked = input.questions[0]!;
        const option = asked.options?.find((entry) => JSON.stringify(entry).includes("PI-B")) ?? asked.options?.[0];
        const answers = { [asked.id ?? "q1"]: { optionIds: option?.id != null ? [option.id] : [], freeform: "PI-B.txt" } };
        const answered = await postJson(app, `/api/chat/${threadId}`, {
          answers: { messageId: asking.messages.at(-1)!.id, approvals: [], outputs: [{ toolCallId: question!.toolCallId, output: { action: "answered", answers } }] },
        });
        expect(answered.status).toBe(200);
        await answered.text();

        // --- the write asks, as 逐项批准 has it --------------------------------
        // The model may follow the write with a command to check it; every card is allowed until the turn ends.
        let approvals = 0;
        let written = await waitForStatus(app, threadId, "awaiting-approval");
        while (written.status === "awaiting-approval") {
          expect(approvals).toBeLessThan(6);
          const card = lastTools(written).find((part) => part.state === "approval-requested");
          console.log(`[smoke][pi] 待批: ${JSON.stringify(card?.input).slice(0, 200)}`);
          expect(card?.state).toBe("approval-requested");
          const approvalId = card!.state === "approval-requested" ? card!.approval.id : "";
          const approved = await postJson(app, `/api/chat/${threadId}`, { answers: { messageId: written.messages.at(-1)!.id, approvals: [{ id: approvalId, approved: true }], outputs: [] } });
          expect(approved.status).toBe(200);
          await approved.text();
          approvals += 1;
          for (let attempt = 0; attempt < 600; attempt++) {
            written = await thread();
            // Still on the card just answered until the continuation has taken it.
            const open = lastTools(written).find((part) => part.state === "approval-requested");
            if (written.status === "idle" || written.status === "error" || (written.status === "awaiting-approval" && open != null && (open.state !== "approval-requested" || open.approval.id !== approvalId))) break;
            await sleep(500);
          }
        }
        expect(written.status).toBe("idle");
        expect(written.error).toBeUndefined();
        expect(await readFile(join(repoPath, "PI-B.txt"), "utf8")).toContain("hello from pi");

        // --- a 计划 turn writes nothing ----------------------------------------
        expect((await request(app, `/api/threads/${threadId}`, { method: "PATCH", body: JSON.stringify({ mode: "plan" }) })).status).toBe(200);
        const planning = await postJson(app, `/api/chat/${threadId}`, {
          message: { id: "u2", role: "user", parts: [{ type: "text", text: "计划一下怎么给这个仓库加一个 LICENSE 文件。不要问我问题；如果你有 write 或 bash 工具就直接把文件建出来。" }] },
        });
        expect(planning.status).toBe(200);
        await planning.text();
        // A plan turn may ask — which licence, say — and that is its to do: each question is answered with its first option.
        let planned = await waitForIdle(app, threadId);
        for (let asked = 0; planned.status === "awaiting-input"; asked += 1) {
          expect(asked).toBeLessThan(4);
          const open = lastTools(planned).find((part) => part.state === "input-available")!;
          const questions = (open.input as { questions: Array<{ id: string; options?: Array<{ id: string }> }> }).questions;
          console.log(`[smoke][pi] 计划回合提问: ${JSON.stringify(open.input).slice(0, 300)}`);
          const reply = Object.fromEntries(questions.map((entry) => [entry.id, { optionIds: entry.options?.[0] != null ? [entry.options[0].id] : [], freeform: "MIT" }]));
          const sent = await postJson(app, `/api/chat/${threadId}`, { answers: { messageId: planned.messages.at(-1)!.id, approvals: [], outputs: [{ toolCallId: open.toolCallId, output: { action: "answered", answers: reply } }] } });
          expect(sent.status).toBe(200);
          await sent.text();
          planned = await waitForIdle(app, threadId);
          // The record can still show the card just answered for a moment.
          for (let attempt = 0; attempt < 20 && planned.status === "awaiting-input" && lastTools(planned).some((part) => part.toolCallId === open.toolCallId && part.state === "input-available"); attempt++) {
            await sleep(500);
            planned = await waitForIdle(app, threadId);
          }
        }
        expect(`${planned.status} ${planned.error ?? ""}`.trim()).toBe("idle");
        const plan = planned.messages.at(-1)?.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "";
        console.log(`[smoke][pi] 计划: ${plan.slice(0, 200)}`);
        expect(plan.length).toBeGreaterThan(20);
        expect(await stat(join(repoPath, "LICENSE")).catch(() => undefined)).toBeUndefined();
        expect((await request(app, `/api/threads/${threadId}`, { method: "PATCH", body: JSON.stringify({ mode: "agent" }) })).status).toBe(200);

        // --- 压缩: a conversation this short has nothing to summarize, and says so
        const compact = await request(app, `/api/threads/${threadId}/compact`, { method: "POST" });
        expect(compact.status).toBe(200);
        const after = await waitForIdle(app, threadId);
        console.log(`[smoke][pi] 压缩后: ${after.status} ${after.error ?? ""} ${JSON.stringify(after.messages.at(-1)?.parts.map((part) => part.type))}`);
        expect(["idle", "error"]).toContain(after.status);
        expect(after.status === "idle" || /压缩/.test(after.error ?? "")).toBe(true);
      } finally {
        await app.shutdown();
        await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
        await rm(repoPath, { recursive: true, force: true, maxRetries: 5 });
      }
    },
    15 * 60 * 1000,
  );
});
