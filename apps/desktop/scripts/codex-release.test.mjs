import { describe, expect, it } from "vitest";
import { codexAssetName, codexAssetUrl, codexReleaseTag, lookupPublishedCodex, parseSha256Sums, publishedCodexAsset, renderSha256Sums } from "./codex-release.mjs";

const target = "aarch64-apple-darwin", version = "0.156.1";
const name = codexAssetName(target, version);
const sha = "01511c3c286c43e09817f6d16720f63c25f2477f34ad6483b5ec554788ec97b1";
const release = (assets) => ({ tag_name: codexReleaseTag(version), assets });
const asset = { name, size: 125566373, browser_download_url: codexAssetUrl(target, version) };
const sums = { name: "SHA256SUMS.txt", size: 100, browser_download_url: `https://github.com/kafeifei/Vgent/releases/download/${codexReleaseTag(version)}/SHA256SUMS.txt` };

describe("按 Codex 版本发布的原生引擎资产", () => {
  it("tag 和资产名只随 Codex 版本变，不随应用提交变", () => {
    expect(codexReleaseTag(version)).toBe("codex-runtime-0.156.1");
    expect(name).toBe("Vgent-codex-aarch64-apple-darwin-0.156.1.tar.gz");
    expect(codexAssetUrl(target, version)).toBe(`https://github.com/kafeifei/Vgent/releases/download/codex-runtime-0.156.1/${name}`);
  });

  it("只认本架构、URL 与清单一致、大小有效的资产", () => {
    expect(publishedCodexAsset(release([asset, sums]), target, version)).toEqual({ name, size: asset.size, url: asset.browser_download_url, sumsUrl: sums.browser_download_url });
    expect(publishedCodexAsset(release([sums]), target, version)).toBeNull();
    expect(publishedCodexAsset(release([{ ...asset, browser_download_url: "https://evil.test/x.tar.gz" }]), target, version)).toBeNull();
    expect(publishedCodexAsset(release([{ ...asset, size: 0 }]), target, version)).toBeNull();
    expect(publishedCodexAsset(release([asset]), "x86_64-apple-darwin", version)).toBeNull();
    expect(publishedCodexAsset(null, target, version)).toBeNull();
  });

  it("校验和文件按 sha256sum 格式读写，按名字排序", () => {
    const parsed = parseSha256Sums(`${sha}  ${name}\n${"b".repeat(64)} *other.tar.gz\nnonsense\n`);
    expect(parsed.get(name)).toBe(sha);
    expect(parsed.get("other.tar.gz")).toBe("b".repeat(64));
    expect(renderSha256Sums(new Map([["z.tar.gz", "c".repeat(64)], [name, sha]]))).toBe(`${sha}  ${name}\n${"c".repeat(64)}  z.tar.gz\n`);
  });

  it("查到已发布资产时给出大小、SHA-256 和 URL；没发布返回 null；缺校验和就报错", async () => {
    const fetchJson = async (url, kind) => url.endsWith("SHA256SUMS.txt") ? `${sha}  ${name}\n` : release([asset, sums]);
    expect(await lookupPublishedCodex({ target, version, fetchJson })).toEqual({ name, size: asset.size, sha256: sha, url: asset.browser_download_url });
    expect(await lookupPublishedCodex({ target, version, fetchJson: async () => null })).toBeNull();
    await expect(lookupPublishedCodex({ target, version, fetchJson: async () => release([asset]) })).rejects.toThrow("SHA256SUMS");
    await expect(lookupPublishedCodex({ target, version, fetchJson: async (url) => url.endsWith("SHA256SUMS.txt") ? "" : release([asset, sums]) })).rejects.toThrow(name);
  });
});
