#!/usr/bin/env node
// Publish the native Codex asset the last desktop build promised, if GitHub
// does not have it yet. One release per Codex version (`codex-runtime-<ver>`),
// one asset per target, plus SHA256SUMS.txt; `prepare-desktop` already reused
// a published asset when there was one, so this is usually a no-op.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO, SUMS_NAME, lookupPublishedCodex, parseSha256Sums, renderSha256Sums } from "./codex-release.mjs";

const desktopRoot = fileURLToPath(new URL("..", import.meta.url));
const statePath = join(desktopRoot, ".local/runtime/codex-publish.json");
const state = JSON.parse(await readFile(statePath, "utf8").catch(() => {
  throw new Error("没有找到上次构建的 Codex 资产记录，先运行 pnpm desktop:build。");
}));
const gh = (args, options = {}) => execFileSync("gh", ["-R", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options }).trim();

if (state.published) {
  console.log(`Codex ${state.version} 已发布在 ${state.tag}，无需上传。`);
  process.exit(0);
}

// Someone may have published it since the build. The bytes on GitHub are the
// ones every manifest has to agree with, so a different local archive must
// never replace them: rebuild, and the build reuses what is published.
const remote = await lookupPublishedCodex({ target: state.target, version: state.version });
if (remote != null) {
  if (remote.sha256 === state.sha256 && remote.size === state.size) {
    console.log(`Codex ${state.version} 已发布在 ${state.tag}，与本地一致。`);
    process.exit(0);
  }
  throw new Error(`${state.tag} 已经有 ${state.name}，但与本地打包的不同；重新运行 pnpm desktop:build 以复用已发布的资产。`);
}

const exists = (() => {
  try { gh(["release", "view", state.tag, "--json", "tagName"]); return true; } catch { return false; }
})();
if (!exists) {
  gh(["release", "create", state.tag, "--prerelease", "--title", `Codex ${state.version} · 可选引擎资源`, "--notes",
    `Vgent 可选的原生 Codex ${state.version} 引擎资源，由应用按架构、大小和 SHA-256 下载并校验。同一 Codex 版本的所有应用构建共用这一份。`]);
}
console.log(`上传 ${state.name}（${state.size} 字节）…`);
gh(["release", "upload", state.tag, state.archive], { stdio: "inherit" });

const staging = await mkdtemp(join(tmpdir(), "vgent-codex-sums-"));
try {
  const sumsPath = join(staging, SUMS_NAME);
  let sums = new Map();
  try {
    gh(["release", "download", state.tag, "-p", SUMS_NAME, "-D", staging]);
    sums = parseSha256Sums(await readFile(sumsPath, "utf8"));
  } catch { /* First asset of this release. */ }
  sums.set(state.name, state.sha256);
  await writeFile(sumsPath, renderSha256Sums(sums));
  gh(["release", "upload", state.tag, sumsPath, "--clobber"]);
} finally { await rm(staging, { recursive: true, force: true }); }

const check = await lookupPublishedCodex({ target: state.target, version: state.version });
if (check == null || check.sha256 !== state.sha256 || check.size !== state.size || check.url !== state.url) {
  throw new Error(`发布后核对失败：GitHub 上的 ${state.name} 与清单不一致。`);
}
await writeFile(statePath, JSON.stringify({ ...state, published: true }, null, 2) + "\n");
console.log(`已发布 Codex ${state.version} 到 ${state.tag}：${state.url}`);
