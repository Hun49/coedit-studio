import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveInside } from "./envPath.mjs";
import { updateJsonStateLocked } from "./stateStore.mjs";

export const GITHUB_OWNER = "Hun49";
export const GITHUB_REPO = "coedit-studio";
export const TRUSTED_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

export function parseSemver(raw) {
  const clean = String(raw || "").trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(clean);
  if (!m) return null;
  const pre = m[4] ? m[4].split(".") : [];
  return {
    raw: clean,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre,
  };
}

export function isBetaVersion(raw) {
  const p = parseSemver(raw);
  return Boolean(p && p.pre.length > 0);
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const k of ["major", "minor", "patch"]) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa);
    const nb = /^\d+$/.test(sb);
    if (na && nb) {
      const diff = Number(sa) - Number(sb);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1;
    }
  }
  return 0;
}

export function isTrustedGithubUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    if (!TRUSTED_DOWNLOAD_HOSTS.has(host)) return false;
    if (host === "github.com") {
      return u.pathname.startsWith(`/${GITHUB_OWNER}/${GITHUB_REPO}/`);
    }
    if (host === "api.github.com") {
      return u.pathname.startsWith(`/repos/${GITHUB_OWNER}/${GITHUB_REPO}/`);
    }
    return true;
  } catch {
    return false;
  }
}

export function parseSha256Sums(text = "") {
  const map = new Map();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const m = /^\s*([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(rawLine);
    if (m) {
      map.set(path.basename(m[2].trim()), m[1].toLowerCase());
    }
  }
  return map;
}

export function classifyReleaseImportance({ currentVersion, targetVersion, body = "", manifest = null } = {}) {
  const explicit = String(manifest?.importance || "").trim().toLowerCase();
  if (explicit === "major" || explicit === "important" || explicit === "optional") {
    return explicit;
  }
  const marker = /<!--\s*coedit-importance:\s*(major|important|optional)\s*-->/i.exec(String(body || ""));
  if (marker) {
    return marker[1].toLowerCase();
  }
  if (/\b(?:critical|security|mandatory)\s+update\b/i.test(String(body || ""))) {
    return "important";
  }
  const cur = parseSemver(currentVersion);
  const tgt = parseSemver(targetVersion);
  if (cur && tgt && tgt.major > cur.major) {
    return "major";
  }
  return "optional";
}

export function selectPlatformAsset(assets = [], { platform = process.platform, arch = process.arch } = {}) {
  const list = Array.isArray(assets) ? assets.filter((a) => a && a.name && a.browser_download_url) : [];
  const byPattern = (re) => list.find((a) => re.test(a.name));
  let asset = null;
  if (platform === "darwin") {
    if (arch === "arm64") {
      asset = byPattern(/-mac-arm64\.dmg$/i) || byPattern(/\.dmg$/i) || byPattern(/-mac.*\.zip$/i);
    } else {
      asset = byPattern(/-mac-(?:x64|universal)\.dmg$/i) || byPattern(/\.dmg$/i) || byPattern(/-mac.*\.zip$/i);
    }
  } else if (platform === "win32") {
    asset = byPattern(/-win-x64-setup\.exe$/i) || byPattern(/-setup\.exe$/i) || byPattern(/\.exe$/i);
  } else {
    asset = byPattern(/\.AppImage$/i) || byPattern(/\.deb$/i);
  }
  const shaAsset = list.find((a) => a.name === "SHA256SUMS.txt") || null;
  const manifestAsset = list.find((a) => a.name === "update-manifest.json") || null;
  return { asset: asset || null, shaAsset, manifestAsset };
}

export function pickTargetRelease(
  releases = [],
  { currentVersion, includeBeta = false, platform = process.platform, arch = process.arch } = {}
) {
  const candidates = [];
  for (const rel of releases || []) {
    if (!rel || rel.draft) continue;
    const tag = String(rel.tag_name || "").trim();
    if (!tag || /^studio-pack/i.test(tag)) continue;
    if (rel.prerelease && !includeBeta) continue;
    if (!parseSemver(tag)) continue;
    if (compareSemver(tag, currentVersion) > 0) {
      candidates.push(rel);
    }
  }
  candidates.sort((a, b) => compareSemver(b.tag_name, a.tag_name));
  const best = candidates[0] || null;
  if (!best) return null;

  const targetVersion = String(best.tag_name).replace(/^v/i, "");
  const { asset, shaAsset, manifestAsset } = selectPlatformAsset(best.assets, { platform, arch });
  const importance = classifyReleaseImportance({
    currentVersion,
    targetVersion,
    body: best.body || "",
  });
  return {
    tagName: best.tag_name,
    version: targetVersion,
    prerelease: Boolean(best.prerelease),
    importance,
    autoDownload: importance === "major" || importance === "important",
    notes: String(best.body || "").slice(0, 2000),
    htmlUrl: best.html_url || `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/${best.tag_name}`,
    publishedAt: best.published_at || null,
    asset: asset
      ? {
          name: asset.name,
          size: Number(asset.size || 0),
          url: asset.browser_download_url,
        }
      : null,
    shaUrl: shaAsset?.browser_download_url || null,
    manifestUrl: manifestAsset?.browser_download_url || null,
  };
}

export async function safeGithubFetch(url, { fetchFn = fetch, timeoutMs = 15_000, headers = {} } = {}) {
  let currentUrl = String(url || "").trim();
  for (let hop = 0; hop < 5; hop += 1) {
    if (!isTrustedGithubUrl(currentUrl)) {
      throw new Error(`untrusted_update_url:${currentUrl}`);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": "CoEdit-Studio-Updater",
          ...headers,
        },
        signal: ctrl.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers?.get?.("location");
        if (!loc) throw new Error("redirect_missing_location");
        currentUrl = new URL(loc, currentUrl).href;
        continue;
      }
      return resp;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("too_many_redirects");
}

export async function checkForAppUpdate({
  coeditRoot,
  currentVersion,
  includeBeta = false,
  platform = process.platform,
  arch = process.arch,
  fetchFn = fetch,
} = {}) {
  const apiUrl = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases?per_page=20`;
  const resp = await safeGithubFetch(apiUrl, {
    fetchFn,
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!resp.ok) {
    throw new Error(`github_releases_http_${resp.status}`);
  }
  const releases = await resp.json();
  let candidate = pickTargetRelease(releases, { currentVersion, includeBeta, platform, arch });

  if (candidate?.manifestUrl) {
    try {
      const mResp = await safeGithubFetch(candidate.manifestUrl, { fetchFn, timeoutMs: 8000 });
      if (mResp.ok) {
        const manifest = await mResp.json();
        const importance = classifyReleaseImportance({
          currentVersion,
          targetVersion: candidate.version,
          body: candidate.notes,
          manifest,
        });
        candidate = {
          ...candidate,
          importance,
          autoDownload: importance === "major" || importance === "important",
        };
      }
    } catch {}
  }

  const nextState = await updateJsonStateLocked(
    coeditRoot,
    "updates.mutex",
    "update_state.json",
    {},
    (cur) => ({
      ...(cur || {}),
      currentVersion,
      includeBeta: Boolean(includeBeta),
      lastCheckedAtMs: Date.now(),
      lastError: "",
      available: candidate,
    })
  );
  return { ok: true, currentVersion, includeBeta: Boolean(includeBeta), available: candidate, state: nextState };
}

export async function downloadAndVerifyUpdate({
  coeditRoot,
  release,
  fetchFn = fetch,
  timeoutMs = 120_000,
} = {}) {
  if (!release || !release.asset?.url || !release.asset?.name) {
    throw new Error("no_matching_platform_installer");
  }
  if (!release.shaUrl) {
    throw new Error("missing_sha256sums");
  }
  const shaResp = await safeGithubFetch(release.shaUrl, { fetchFn, timeoutMs: 15_000 });
  if (!shaResp.ok) {
    throw new Error(`sha256sums_http_${shaResp.status}`);
  }
  const sums = parseSha256Sums(await shaResp.text());
  const safeName = path.basename(String(release.asset.name)).replace(/[^A-Za-z0-9._-]+/g, "_");
  const expectedSha = sums.get(release.asset.name) || sums.get(safeName);
  if (!expectedSha) {
    throw new Error(`checksum_missing_for_${safeName}`);
  }

  const updatesDir = path.join(coeditRoot, ".coedit", "updates");
  mkdirSync(updatesDir, { recursive: true });
  const destPath = resolveInside(updatesDir, safeName);
  if (!destPath) {
    throw new Error("invalid_update_path");
  }

  if (existsSync(destPath)) {
    const existingSha = crypto.createHash("sha256").update(readFileSync(destPath)).digest("hex");
    if (existingSha === expectedSha) {
      const downloaded = {
        version: release.version,
        tagName: release.tagName,
        importance: release.importance || "optional",
        assetName: safeName,
        filePath: destPath,
        sha256: expectedSha,
        verifiedAtMs: Date.now(),
      };
      await updateJsonStateLocked(coeditRoot, "updates.mutex", "update_state.json", {}, (cur) => ({
        ...(cur || {}),
        downloaded,
        lastError: "",
      }));
      return { ok: true, cached: true, downloaded };
    }
  }

  const assetResp = await safeGithubFetch(release.asset.url, { fetchFn, timeoutMs });
  if (!assetResp.ok) {
    throw new Error(`installer_download_http_${assetResp.status}`);
  }
  const buf = Buffer.from(await assetResp.arrayBuffer());
  const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
  if (actualSha !== expectedSha) {
    try {
      if (existsSync(destPath)) unlinkSync(destPath);
    } catch {}
    throw new Error(`sha256_mismatch:expected_${expectedSha.slice(0, 12)}_got_${actualSha.slice(0, 12)}`);
  }
  writeFileSync(destPath, buf);

  const downloaded = {
    version: release.version,
    tagName: release.tagName,
    importance: release.importance || "optional",
    assetName: safeName,
    filePath: destPath,
    sha256: actualSha,
    verifiedAtMs: Date.now(),
  };
  await updateJsonStateLocked(coeditRoot, "updates.mutex", "update_state.json", {}, (cur) => ({
    ...(cur || {}),
    downloaded,
    lastError: "",
  }));
  return { ok: true, cached: false, downloaded };
}
