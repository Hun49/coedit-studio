import crypto from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { syncPackagedStudioBundle } from "./bundleSync.mjs";
import { resolveInside } from "./envPath.mjs";
import { readJsonSafe, updateJsonStateLocked } from "./stateStore.mjs";
import { compareSemver, GITHUB_OWNER, GITHUB_REPO, safeGithubFetch } from "./updateManager.mjs";

const STUDIO_PACK_TAG = "studio-pack-latest";
const MAX_TAR_BYTES = 64 * 1024 * 1024;

function writeOctal(buf, offset, len, val) {
  const oct = val.toString(8).padStart(len - 1, "0") + "\0";
  buf.write(oct.slice(-len), offset, len, "ascii");
}

function splitTarPath(relPath) {
  const norm = String(relPath).replace(/\\/g, "/").replace(/^\/+/, "");
  const nameBytes = Buffer.byteLength(norm, "utf8");
  if (nameBytes <= 100) return { name: norm, prefix: "" };
  const idx = norm.lastIndexOf("/");
  if (idx > 0 && idx <= 155 && norm.length - idx - 1 <= 100) {
    return { prefix: norm.slice(0, idx), name: norm.slice(idx + 1) };
  }
  throw new Error(`tar_path_too_long:${norm}`);
}

export function createStudioTarGz(entries = []) {
  const chunks = [];
  for (const { relPath, data } of entries) {
    const content = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
    const { name, prefix } = splitTarPath(relPath);
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
    writeOctal(hdr, 100, 8, 0o644);
    writeOctal(hdr, 108, 8, 0);
    writeOctal(hdr, 116, 8, 0);
    writeOctal(hdr, 124, 12, content.length);
    writeOctal(hdr, 136, 12, Math.floor(Date.now() / 1000));
    hdr.fill(0x20, 148, 156); // checksum blanks
    hdr[156] = 0x30; // '0' regular file
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    if (prefix) hdr.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix)), "utf8");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    chunks.push(hdr, content);
    const rem = content.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

function parseOctal(buf, offset, len) {
  const raw = buf.toString("ascii", offset, offset + len).replace(/\0.*$/, "").trim();
  if (!raw) return 0;
  return parseInt(raw, 8);
}

export function extractSafeTarGz(gzBuffer, destDir, { maxBytes = MAX_TAR_BYTES } = {}) {
  const raw = zlib.gunzipSync(gzBuffer, { maxOutputLength: maxBytes });
  if (raw.length > maxBytes) {
    throw new Error("studio_pack_too_large");
  }
  const filesWritten = [];
  let offset = 0;
  let paxPath = "";

  while (offset + 512 <= raw.length) {
    const hdr = raw.subarray(offset, offset + 512);
    offset += 512;
    if (hdr.every((b) => b === 0)) break;

    const name = hdr.toString("utf8", 0, 100).replace(/\0.*$/, "");
    const prefix = hdr.toString("utf8", 345, 500).replace(/\0.*$/, "");
    const size = parseOctal(hdr, 124, 12);
    const typeFlag = String.fromCharCode(hdr[156] || 0x30);
    if (!Number.isFinite(size) || size < 0 || offset + size > raw.length) {
      throw new Error("corrupt_tar_entry_size");
    }
    const payload = raw.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (typeFlag === "x") {
      // Only allow standard PAX 'path=' override; reject symlink/linkpath overrides.
      const paxText = payload.toString("utf8");
      const linkMatch = /\blinkpath=/.test(paxText);
      if (linkMatch) throw new Error("forbidden_pax_linkpath");
      const m = /(?:^|\n)\d+\s+path=([^\n]+)/.exec(paxText);
      if (m) paxPath = m[1];
      continue;
    }

    const rel = paxPath || (prefix ? `${prefix}/${name}` : name);
    paxPath = "";

    if (typeFlag === "5") {
      // Directory entries validated cleanly without creating outside destDir
      const cleanDir = rel.replace(/\/+$/, "");
      if (cleanDir && cleanDir !== "." && !resolveInside(destDir, cleanDir)) {
        throw new Error(`unsafe_tar_dir:${rel}`);
      }
      continue;
    }

    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(`forbidden_tar_entry_type:${typeFlag}:${rel}`);
    }
    if (!rel || rel.includes("\0") || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
      throw new Error(`unsafe_tar_path:${rel}`);
    }
    const parts = rel.split(/[\\/]+/);
    if (parts.some((p) => p === "..")) {
      throw new Error(`tar_path_traversal:${rel}`);
    }
    const target = resolveInside(destDir, parts.join(path.sep));
    if (!target) {
      throw new Error(`tar_escape_blocked:${rel}`);
    }
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, payload);
    filesWritten.push(parts.join("/"));
  }
  return filesWritten;
}

export function collectStudioPackEntries(repoRoot) {
  const entries = [];
  const addFile = (rel) => {
    const full = path.join(repoRoot, rel);
    if (!existsSync(full)) return;
    entries.push({ relPath: rel.replace(/\\/g, "/"), data: readFileSync(full) });
  };
  const walk = (relDir, skipFn = null) => {
    const absDir = path.join(repoRoot, relDir);
    if (!existsSync(absDir)) return;
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === ".DS_Store" || ent.name === "__pycache__" || ent.name === "node_modules") continue;
      if (ent.name.endsWith(".pyc") || ent.name.endsWith(".pyo")) continue;
      const rel = path.join(relDir, ent.name).replace(/\\/g, "/");
      if (skipFn && skipFn(rel, ent)) continue;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) walk(rel, skipFn);
      else if (ent.isFile()) addFile(rel);
    }
  };

  for (const f of ["AGENTS.md", "GEMINI.md", "THIRD_PARTY_NOTICES.md", "package.json", "pyproject.toml", "uv.lock", ".mcp.json", ".cursor/mcp.json", "opencode.json", "training/brain2/schema.json"]) {
    addFile(f);
  }
  walk(".agents/skills");
  walk("skills");
  walk("mcp-servers", (rel) => rel === "mcp-servers/custom" || rel.startsWith("mcp-servers/custom/"));
  walk("presets");
  walk("templates", (rel) => rel.includes("/node_modules/") || rel.endsWith("/node_modules") || rel.includes("/out/") || rel.endsWith("/out"));
  walk("scripts");
  walk("plugins/coedit");
  walk(".claude");
  return entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

export function buildStudioPackArtifacts({ repoRoot, outDir, packVersion, minAppVersion = "" } = {}) {
  const rootPkg = readJsonSafe(path.join(repoRoot, "package.json"), {});
  const appVer = String(rootPkg.version || "0.9.0-beta.1");
  const ver = String(packVersion || appVer);
  const minVer = String(minAppVersion || appVer);
  const entries = collectStudioPackEntries(repoRoot);
  const gz = createStudioTarGz(entries);
  const sha256 = crypto.createHash("sha256").update(gz).digest("hex");
  const skills = new Set(entries.map((e) => e.relPath).filter((p) => p.includes("/skills/") && p.endsWith("/SKILL.md")));
  const servers = new Set(
    entries
      .map((e) => e.relPath)
      .filter((p) => /^mcp-servers\/coedit_[^/]+\/server\.py$/.test(p))
      .map((p) => p.split("/")[1])
  );
  const manifest = {
    schema: 1,
    packVersion: ver,
    minAppVersion: minVer,
    archiveName: "studio-pack.tar.gz",
    sha256,
    sizeBytes: gz.length,
    fileCount: entries.length,
    skillsCount: skills.size,
    mcpServersCount: servers.size,
    createdAt: new Date().toISOString(),
  };
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, "studio-pack.tar.gz"), gz);
    writeFileSync(path.join(outDir, "studio-pack.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }
  return { manifest, tarBuffer: gz };
}

export async function checkAndSyncStudioPack({
  coeditRoot,
  appVersion,
  releaseTag = STUDIO_PACK_TAG,
  manifestUrl = "",
  fetchFn = fetch,
  autoApply = true,
  force = false,
} = {}) {
  const mUrl =
    manifestUrl ||
    `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/download/${encodeURIComponent(releaseTag)}/studio-pack.json`;
  const mResp = await safeGithubFetch(mUrl, { fetchFn, timeoutMs: 12_000 });
  if (!mResp.ok) {
    throw new Error(`studio_pack_manifest_http_${mResp.status}`);
  }
  const manifest = await mResp.json();
  const packVersion = String(manifest?.packVersion || "").trim();
  const minAppVersion = String(manifest?.minAppVersion || "").trim();
  const expectedSha = String(manifest?.sha256 || "").trim().toLowerCase();
  if (!packVersion || !/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new Error("invalid_studio_pack_manifest");
  }

  const markerPath = path.join(coeditRoot, ".coedit", ".studio_pack_version");
  const curPackVersion = existsSync(markerPath) ? readFileSync(markerPath, "utf8").trim() : "";

  if (minAppVersion && compareSemver(appVersion, minAppVersion) < 0) {
    const out = {
      ok: true,
      upToDate: false,
      applied: false,
      requiresAppUpdate: true,
      minAppVersion,
      availablePackVersion: packVersion,
      manifest,
    };
    await updateJsonStateLocked(coeditRoot, "studio_sync.mutex", "studio_sync_state.json", {}, (cur) => ({
      ...(cur || {}),
      lastCheckedAtMs: Date.now(),
      currentPackVersion: curPackVersion || appVersion,
      ...out,
    }));
    return out;
  }

  const cmp = compareSemver(packVersion, appVersion);
  const remotePackNum = /\+pack\.(\d+)/i.exec(packVersion)?.[1] || "";
  const curPackNum = /\+pack\.(\d+)/i.exec(curPackVersion)?.[1] || "";
  const sameBaseNoNewerPack = cmp === 0 && (!remotePackNum || (curPackVersion && remotePackNum === curPackNum));
  if (!force && (curPackVersion === packVersion || cmp < 0 || (!curPackVersion && sameBaseNoNewerPack))) {
    const out = {
      ok: true,
      upToDate: true,
      applied: false,
      requiresAppUpdate: false,
      currentPackVersion: curPackVersion || appVersion,
      manifest,
    };
    await updateJsonStateLocked(coeditRoot, "studio_sync.mutex", "studio_sync_state.json", {}, (cur) => ({
      ...(cur || {}),
      lastCheckedAtMs: Date.now(),
      ...out,
    }));
    return out;
  }

  if (!autoApply) {
    const out = {
      ok: true,
      upToDate: false,
      applied: false,
      requiresAppUpdate: false,
      availablePackVersion: packVersion,
      manifest,
    };
    await updateJsonStateLocked(coeditRoot, "studio_sync.mutex", "studio_sync_state.json", {}, (cur) => ({
      ...(cur || {}),
      lastCheckedAtMs: Date.now(),
      currentPackVersion: curPackVersion || appVersion,
      ...out,
    }));
    return out;
  }

  const archiveName = path.basename(String(manifest.archiveName || "studio-pack.tar.gz"));
  const aUrl = manifest.archiveUrl || new URL(archiveName, mUrl).href;
  const aResp = await safeGithubFetch(aUrl, { fetchFn, timeoutMs: 60_000 });
  if (!aResp.ok) {
    throw new Error(`studio_pack_archive_http_${aResp.status}`);
  }
  const gzBuf = Buffer.from(await aResp.arrayBuffer());
  const actualSha = crypto.createHash("sha256").update(gzBuf).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(`studio_pack_sha256_mismatch`);
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "coedit-pack-"));
  try {
    const files = extractSafeTarGz(gzBuf, tmpDir);
    const syncRes = syncPackagedStudioBundle(tmpDir, coeditRoot, { force: true, packVersion });
    const out = {
      ok: true,
      upToDate: true,
      applied: true,
      requiresAppUpdate: false,
      currentPackVersion: packVersion,
      filesCount: files.length,
      uvSyncNeeded: Boolean(syncRes?.uvSyncNeeded),
      manifest,
    };
    await updateJsonStateLocked(coeditRoot, "studio_sync.mutex", "studio_sync_state.json", {}, (cur) => ({
      ...(cur || {}),
      lastCheckedAtMs: Date.now(),
      lastSyncedAtMs: Date.now(),
      lastError: "",
      ...out,
    }));
    return out;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
