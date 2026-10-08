// The optional native Codex asset is published once per Codex version, not once
// per app commit: its bytes are the pinned `@openai/codex-darwin-*` vendor tree,
// which only changes when the dependency does. A debug build that is installed
// locally without a release of its own (most builds) therefore points at an
// asset that already exists, instead of a `runtime-<gitSha>` nobody published.
export const REPO = "kafeifei/Vgent";
export const SUMS_NAME = "SHA256SUMS.txt";

export const codexReleaseTag = (version) => `codex-runtime-${version}`;
export const codexAssetName = (target, version) => `Vgent-codex-${target}-${version}.tar.gz`;
export const codexAssetUrl = (target, version) =>
  `https://github.com/${REPO}/releases/download/${codexReleaseTag(version)}/${codexAssetName(target, version)}`;

/** `sha256sum` output: one `<hex>  <name>` per line. */
export function parseSha256Sums(text) {
  const sums = new Map();
  for (const line of text.split("\n")) {
    const match = /^([a-f0-9]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match) sums.set(match[2], match[1]);
  }
  return sums;
}

export const renderSha256Sums = (sums) =>
  [...sums.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, sha]) => `${sha}  ${name}`).join("\n") + "\n";

/**
 * The published asset for this target in a GitHub release object, or null.
 * The download URL has to be the one the manifest will carry, byte for byte.
 */
export function publishedCodexAsset(release, target, version) {
  if (release == null || typeof release !== "object" || !Array.isArray(release.assets)) return null;
  const name = codexAssetName(target, version);
  const asset = release.assets.find((entry) => entry?.name === name);
  if (asset == null || asset.browser_download_url !== codexAssetUrl(target, version)) return null;
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0) return null;
  const sums = release.assets.find((entry) => entry?.name === SUMS_NAME);
  return { name, size: asset.size, url: asset.browser_download_url, sumsUrl: sums?.browser_download_url ?? null };
}

/**
 * Looks the asset up on GitHub: `{ size, sha256, url }` when this Codex version
 * is published for this target, `null` when it is not. Anything else — no
 * network, a release without checksums — throws: a manifest guessed in that
 * state would send every user to a 404 or, worse, past the checksum.
 */
export async function lookupPublishedCodex({ target, version, fetchJson = defaultFetch }) {
  const release = await fetchJson(`https://api.github.com/repos/${REPO}/releases/tags/${codexReleaseTag(version)}`);
  if (release == null) return null;
  const asset = publishedCodexAsset(release, target, version);
  if (asset == null) return null;
  if (asset.sumsUrl == null) throw new Error(`Release ${codexReleaseTag(version)} 缺少 ${SUMS_NAME}`);
  const sha256 = parseSha256Sums(await fetchJson(asset.sumsUrl, "text")).get(asset.name);
  if (sha256 == null) throw new Error(`${SUMS_NAME} 里没有 ${asset.name}`);
  return { name: asset.name, size: asset.size, sha256, url: asset.url };
}

async function defaultFetch(url, kind = "json") {
  const response = await fetch(url, { headers: { accept: kind === "json" ? "application/vnd.github+json" : "*/*" }, signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub 请求失败：HTTP ${response.status} ${url}`);
  return kind === "json" ? response.json() : response.text();
}
