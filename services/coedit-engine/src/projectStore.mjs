import crypto from "node:crypto";
import { createReadStream, createWriteStream, existsSync, realpathSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, utimes } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";
import { buildAugmentedEnv, findBinary, normalizeSlug, resolveInside } from "./envPath.mjs";
import { clearProjectQaState, writeJsonAtomic } from "./stateStore.mjs";

export { writeJsonAtomic };

const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".bmp", ".tiff"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"]);
const MODEL3D_EXTS = new Set([".glb", ".gltf", ".obj", ".fbx", ".stl"]);
const TEXT_EXTS = new Set([".txt", ".md", ".srt", ".ass", ".vtt", ".json", ".fcpxml", ".otio"]);

export const SUPPORTED_IMPORT_EXTS = new Set([
  ...VIDEO_EXTS,
  ...IMAGE_EXTS,
  ...AUDIO_EXTS,
  ...MODEL3D_EXTS,
  ...TEXT_EXTS,
]);

const MIME_BY_EXT = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".json": "application/json",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".srt": "text/plain; charset=utf-8",
  ".ass": "text/plain; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".fcpxml": "application/xml",
  ".otio": "application/json",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

export function classifyFileKind(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return "video";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (MODEL3D_EXTS.has(ext)) return "3d";
  if (TEXT_EXTS.has(ext)) return "text";
  return "unsupported";
}

const projectWriteQueues = new Map();

export function withProjectLock(coeditRoot, slug, fn) {
  const key = `${path.resolve(coeditRoot)}:${slug}`;
  const prev = projectWriteQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => {
      if (projectWriteQueues.get(key) === cleanup) projectWriteQueues.delete(key);
    },
    () => {
      if (projectWriteQueues.get(key) === cleanup) projectWriteQueues.delete(key);
    }
  );
  projectWriteQueues.set(key, cleanup);
  return next;
}

const PROJECT_INDEX_BY_ROOT = new Map();
const INFLIGHT_THUMBNAILS = new Map();
const MAX_THUMBS_FILES = 256;
const MAX_THUMBS_BYTES = 32 * 1024 * 1024;

function getWorkspaceProjectIndex(coeditRoot) {
  const key = path.resolve(coeditRoot);
  let map = PROJECT_INDEX_BY_ROOT.get(key);
  if (!map) {
    map = new Map();
    PROJECT_INDEX_BY_ROOT.set(key, map);
  }
  return map;
}

export function invalidateProjectCache(coeditRoot, slug = null) {
  const key = path.resolve(coeditRoot);
  const map = PROJECT_INDEX_BY_ROOT.get(key);
  if (!map) return;
  if (slug) map.delete(slug);
  else map.clear();
}

async function readJsonFileAsync(filePath, fallback) {
  try {
    const text = await readFile(filePath, "utf8");
    const parsed = JSON.parse(text);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

async function safeStat(targetPath) {
  try {
    return await stat(targetPath);
  } catch {
    return null;
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function updateProjectJsonLocked(coeditRoot, slug, updaterFn) {
  return withProjectLock(coeditRoot, slug, async () => {
    const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
    if (!projDir || !existsSync(projDir)) return null;
    const pjson = path.join(projDir, "project.json");
    const state = await readJsonFileAsync(pjson, { slug, phase: "intake" });
    const nextState = (await updaterFn(state)) || state;
    await writeJsonAtomic(pjson, nextState);
    invalidateProjectCache(coeditRoot, slug);
    return nextState;
  });
}

function timestampSuffix() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

async function listBucketFilesAsync(projDir, bucket) {
  const dir = path.join(projDir, bucket);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = entries.filter((e) => e.isFile() && !e.name.startsWith("."));
  const items = await mapWithConcurrency(files, 16, async (entry) => {
    const full = path.join(dir, entry.name);
    const st = await safeStat(full);
    if (!st) return null;
    return {
      name: entry.name,
      bucket,
      kind: classifyFileKind(entry.name),
      sizeBytes: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      path: full,
      relPath: `${bucket}/${entry.name}`,
    };
  });
  return items
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
}

async function computeProjectSummary(coeditRoot, slug, cacheMap = getWorkspaceProjectIndex(coeditRoot)) {
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir) return null;

  const pjsonPath = path.join(projDir, "project.json");
  const msgPath = path.join(projDir, "messages.json");
  const [projDirSt, pjSt, msgSt, inSt, prevSt, outSt] = await Promise.all([
    safeStat(projDir),
    safeStat(pjsonPath),
    safeStat(msgPath),
    safeStat(path.join(projDir, "inputs")),
    safeStat(path.join(projDir, "preview")),
    safeStat(path.join(projDir, "outputs")),
  ]);
  if (!projDirSt || !projDirSt.isDirectory()) return null;

  const pjMtime = pjSt ? Math.round(pjSt.mtimeMs) : 0;
  const msgMtime = msgSt ? Math.round(msgSt.mtimeMs) : 0;
  const bucketSig = `${inSt ? Math.round(inSt.mtimeMs) : 0}:${prevSt ? Math.round(prevSt.mtimeMs) : 0}:${outSt ? Math.round(outSt.mtimeMs) : 0}`;
  const cached = cacheMap.get(slug);

  if (
    cached &&
    cached.projJsonMtimeMs === pjMtime &&
    cached.messagesMtimeMs === msgMtime &&
    cached.bucketSig === bucketSig
  ) {
    return cached.summary;
  }

  const state = await readJsonFileAsync(pjsonPath, {
    slug,
    phase: "intake",
    created_at_ms: 0,
    updated_at_ms: 0,
  });

  let inputsCount;
  let previewsCount;
  let outputsCount;
  let latestThumbTarget;

  const canReuseBucketStats =
    cached &&
    cached.bucketSig === bucketSig &&
    typeof cached.summary.inputsCount === "number";
  const stateHasBucketCounts =
    typeof state.inputsCount === "number" &&
    typeof state.previewsCount === "number" &&
    typeof state.outputsCount === "number" &&
    (!cached || cached.bucketSig === bucketSig);

  if (canReuseBucketStats) {
    inputsCount = cached.summary.inputsCount;
    previewsCount = cached.summary.previewsCount;
    outputsCount = cached.summary.outputsCount;
    latestThumbTarget = cached.summary.latestThumbTarget;
  } else if (stateHasBucketCounts && !cached) {
    // Trust persisted counters on cold startup when bucket mtimes match project.json freshness, or scan if buckets are newer than project.json
    const maxBucketMtime = Math.max(
      inSt ? Math.round(inSt.mtimeMs) : 0,
      prevSt ? Math.round(prevSt.mtimeMs) : 0,
      outSt ? Math.round(outSt.mtimeMs) : 0
    );
    if (maxBucketMtime <= pjMtime + 50) {
      inputsCount = state.inputsCount;
      previewsCount = state.previewsCount;
      outputsCount = state.outputsCount;
      latestThumbTarget = state.latestThumbTarget ?? null;
    }
  }

  if (typeof outputsCount !== "number") {
    const [inputs, previews, outputs] = await Promise.all([
      listBucketFilesAsync(projDir, "inputs"),
      listBucketFilesAsync(projDir, "preview"),
      listBucketFilesAsync(projDir, "outputs"),
    ]);
    const latestMedia = outputs[0] || previews[0] || inputs[0] || null;
    inputsCount = inputs.length;
    previewsCount = previews.length;
    outputsCount = outputs.length;
    latestThumbTarget = latestMedia
      ? { bucket: latestMedia.bucket, name: latestMedia.name, kind: latestMedia.kind }
      : null;
  }

  let messageCount;
  if (typeof state.messageCount === "number" && msgMtime <= pjMtime + 50) {
    messageCount = state.messageCount;
  } else if (cached && cached.messagesMtimeMs === msgMtime && typeof cached.summary.messageCount === "number") {
    messageCount = cached.summary.messageCount;
  } else if (!msgSt) {
    messageCount = 0;
  } else {
    const transcript = await readJsonFileAsync(msgPath, { messages: [] });
    messageCount = Array.isArray(transcript.messages) ? transcript.messages.length : 0;
  }

  const title =
    state.title ||
    (state.user_prompt ? state.user_prompt.slice(0, 60) : slug.replace(/-\d{8}-\d{6}$/, ""));

  const summary = {
    slug,
    title,
    phase: state.phase || "intake",
    user_prompt: state.user_prompt || "",
    brief_approved: Boolean(state.brief_approved),
    midway_preview_approved: Boolean(state.midway_preview_approved),
    qa_verified: Boolean(state.qa_verified),
    created_at_ms: Number(state.created_at_ms || 0),
    updated_at_ms: Number(state.updated_at_ms || projDirSt.mtimeMs || 0),
    messageCount,
    inputsCount,
    previewsCount,
    outputsCount,
    latestThumbTarget,
    projectDir: projDir,
  };

  cacheMap.set(slug, {
    summary,
    projJsonMtimeMs: pjMtime,
    messagesMtimeMs: msgMtime,
    bucketSig,
  });
  return summary;
}

export async function getProjectSummary(coeditRoot, slug) {
  return computeProjectSummary(coeditRoot, slug);
}

export async function listProjects(coeditRoot) {
  const root = path.join(coeditRoot, "projects");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const slugs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name);

  const cacheMap = getWorkspaceProjectIndex(coeditRoot);
  const activeSet = new Set(slugs);
  for (const cachedSlug of cacheMap.keys()) {
    if (!activeSet.has(cachedSlug)) cacheMap.delete(cachedSlug);
  }

  const list = await mapWithConcurrency(slugs, 16, (slug) => computeProjectSummary(coeditRoot, slug, cacheMap));
  return list
    .filter(Boolean)
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
}

export async function createProject(coeditRoot, { name = "", prompt = "", uniqueSuffix = true } = {}) {
  const baseSlug = normalizeSlug(name || (prompt ? prompt.split(/\s+/).slice(0, 4).join("-") : "project")).slice(0, 36);
  const finalSlug = uniqueSuffix ? `${baseSlug}-${timestampSuffix()}` : baseSlug;
  let unique = finalSlug;
  let counter = 2;
  const projectsRoot = path.join(coeditRoot, "projects");
  await mkdir(projectsRoot, { recursive: true });
  while (existsSync(path.join(projectsRoot, unique))) {
    unique = `${finalSlug}-${counter}`;
    counter += 1;
  }

  const projDir = path.join(projectsRoot, unique);
  await Promise.all(
    ["inputs", "working", "preview", "outputs"].map((sub) => mkdir(path.join(projDir, sub), { recursive: true }))
  );
  const now = Date.now();
  const state = {
    slug: unique,
    title: name ? name.trim() : prompt ? prompt.trim().slice(0, 60) : unique,
    user_prompt: prompt.trim(),
    phase: "intake",
    brief_approved: false,
    midway_preview_approved: false,
    qa_verified: false,
    previews: [],
    outputs: [],
    messageCount: 0,
    inputsCount: 0,
    previewsCount: 0,
    outputsCount: 0,
    latestThumbTarget: null,
    created_at_ms: now,
    updated_at_ms: now,
    history: [{ event: "init", ts: now }],
  };
  await writeJsonAtomic(path.join(projDir, "project.json"), state);
  await writeJsonAtomic(path.join(projDir, "messages.json"), { slug: unique, messages: [] });
  invalidateProjectCache(coeditRoot, unique);
  return getProjectDetail(coeditRoot, unique);
}

export async function getProjectTurnContext(coeditRoot, slug) {
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) return null;
  const [state, inputs] = await Promise.all([
    readJsonFileAsync(path.join(projDir, "project.json"), {
      slug,
      title: slug,
      phase: "intake",
      history: [],
    }),
    listBucketFilesAsync(projDir, "inputs"),
  ]);
  return { slug, projectDir: projDir, state, inputs };
}

export async function getProjectDetail(coeditRoot, slug) {
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) return null;

  const qaReportPath = path.join(projDir, "qa-report.md");
  const [state, brief, messagesDoc, qaReport, inputs, working, preview, outputs] = await Promise.all([
    readJsonFileAsync(path.join(projDir, "project.json"), {
      slug,
      title: slug,
      phase: "intake",
      history: [],
    }),
    readJsonFileAsync(path.join(projDir, "brief.json"), null),
    readJsonFileAsync(path.join(projDir, "messages.json"), { slug, messages: [] }),
    readFile(qaReportPath, "utf8").catch(() => ""),
    listBucketFilesAsync(projDir, "inputs"),
    listBucketFilesAsync(projDir, "working"),
    listBucketFilesAsync(projDir, "preview"),
    listBucketFilesAsync(projDir, "outputs"),
  ]);

  return {
    slug,
    title: state.title || (state.user_prompt ? state.user_prompt.slice(0, 60) : slug),
    projectDir: projDir,
    state,
    brief,
    qaReport,
    messages: Array.isArray(messagesDoc.messages) ? messagesDoc.messages : [],
    files: {
      inputs,
      working,
      preview,
      outputs,
    },
  };
}

export async function updateProjectTitle(coeditRoot, slug, title) {
  const updated = await updateProjectJsonLocked(coeditRoot, slug, (state) => {
    state.title = String(title || "").trim() || state.title || slug;
    state.updated_at_ms = Date.now();
    return state;
  });
  if (!updated) return null;
  return getProjectDetail(coeditRoot, slug);
}

export async function deleteProject(coeditRoot, slug) {
  return withProjectLock(coeditRoot, slug, async () => {
    const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
    if (!projDir || !existsSync(projDir)) return false;
    await rm(projDir, { recursive: true, force: true });
    invalidateProjectCache(coeditRoot, slug);
    await clearProjectQaState(coeditRoot, projDir).catch(() => 0);
    return true;
  });
}

export async function syncProjectMediaCounters(coeditRoot, slug) {
  return updateProjectJsonLocked(coeditRoot, slug, async (state) => {
    const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
    if (!projDir) return state;
    const [inputs, previews, outputs] = await Promise.all([
      listBucketFilesAsync(projDir, "inputs"),
      listBucketFilesAsync(projDir, "preview"),
      listBucketFilesAsync(projDir, "outputs"),
    ]);
    const latestMedia = outputs[0] || previews[0] || inputs[0] || null;
    state.inputsCount = inputs.length;
    state.previewsCount = previews.length;
    state.outputsCount = outputs.length;
    state.latestThumbTarget = latestMedia
      ? { bucket: latestMedia.bucket, name: latestMedia.name, kind: latestMedia.kind }
      : null;
    state.updated_at_ms = Date.now();
    return state;
  });
}

export function appendProjectMessage(coeditRoot, slug, message) {
  return withProjectLock(coeditRoot, slug, async () => {
    const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
    if (!projDir || !existsSync(projDir)) return null;
    const msgPath = path.join(projDir, "messages.json");
    const doc = await readJsonFileAsync(msgPath, { slug, messages: [] });
    if (!Array.isArray(doc.messages)) doc.messages = [];
    const entry = {
      id: message.id || `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: message.role || "user",
      content: String(message.content || ""),
      attachments: Array.isArray(message.attachments) ? message.attachments : [],
      tools: Array.isArray(message.tools) ? message.tools : [],
      subagents: Array.isArray(message.subagents) ? message.subagents : [],
      callout: message.callout || null,
      status: message.status || "done",
      createdAtMs: message.createdAtMs || Date.now(),
    };
    doc.messages.push(entry);
    await writeJsonAtomic(msgPath, doc);

    const pjson = path.join(projDir, "project.json");
    const state = await readJsonFileAsync(pjson, { slug, phase: "intake" });
    if (!state.user_prompt && entry.role === "user" && entry.content.trim()) {
      state.user_prompt = entry.content.trim();
      if (!state.title || state.title === slug) {
        state.title = entry.content.trim().slice(0, 60);
      }
    }
    state.messageCount = doc.messages.length;
    state.updated_at_ms = Date.now();
    await writeJsonAtomic(pjson, state);
    invalidateProjectCache(coeditRoot, slug);
    return entry;
  });
}

const RESERVED_DEST_PATHS = new Set();

function reserveUniqueDestPath(dir, rawFilename) {
  const cleanName = path.basename(rawFilename || "upload").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_") || "upload";
  const parsed = path.parse(cleanName);
  let candidate = path.join(dir, cleanName);
  let i = 2;
  while (existsSync(candidate) || RESERVED_DEST_PATHS.has(candidate)) {
    candidate = path.join(dir, `${parsed.name}-${i}${parsed.ext}`);
    i += 1;
  }
  RESERVED_DEST_PATHS.add(candidate);
  return {
    dest: candidate,
    release: () => RESERVED_DEST_PATHS.delete(candidate),
  };
}

export async function importFilePaths(coeditRoot, slug, filePaths, { authorizedPaths = null } = {}) {
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) {
    return { ok: false, error: "project_not_found" };
  }
  const inputsDir = path.join(projDir, "inputs");
  await mkdir(inputsDir, { recursive: true });

  const resolvedCoeditRoot = path.resolve(coeditRoot);
  let realCoeditRoot = resolvedCoeditRoot;
  try {
    realCoeditRoot = realpathSync(resolvedCoeditRoot);
  } catch {}
  const rawStateDir = path.join(resolvedCoeditRoot, ".coedit");
  let realStateDir = path.join(realCoeditRoot, ".coedit");
  try {
    realStateDir = realpathSync(realStateDir);
  } catch {}

  const accepted = [];
  const rejected = [];
  for (const srcRaw of filePaths || []) {
    const srcRawStr = typeof srcRaw === "string" ? srcRaw : "";
    if (!srcRawStr.trim()) {
      rejected.push({ source: srcRaw, reason: "file_not_found" });
      continue;
    }
    const src = path.resolve(srcRawStr);
    if (!existsSync(src)) {
      rejected.push({ source: srcRaw, reason: "file_not_found" });
      continue;
    }
    let realSrc = src;
    try {
      realSrc = realpathSync(src);
    } catch {
      rejected.push({ source: srcRaw, reason: "file_not_found" });
      continue;
    }
    const inGovernanceState =
      Boolean(resolveInside(rawStateDir, realSrc)) ||
      Boolean(resolveInside(realStateDir, realSrc));
    const inWorkspace = Boolean(resolveInside(realCoeditRoot, realSrc));
    const explicitlyAuthorized = Boolean(authorizedPaths instanceof Set && authorizedPaths.has(realSrc));
    if (inGovernanceState || (!inWorkspace && !explicitlyAuthorized)) {
      rejected.push({ source: srcRaw, reason: "path_not_authorized" });
      continue;
    }
    try {
      const st = await stat(realSrc);
      if (!st.isFile()) {
        rejected.push({ source: srcRaw, name: path.basename(src), reason: "not_a_file" });
        continue;
      }
      const ext = path.extname(realSrc).toLowerCase();
      if (!SUPPORTED_IMPORT_EXTS.has(ext)) {
        rejected.push({
          source: src,
          name: path.basename(src),
          ext,
          reason: `Unsupported: ${ext || "unknown"} — CoEdit takes video, image, audio, 3D, and text.`,
        });
        continue;
      }
      const { dest, release } = reserveUniqueDestPath(inputsDir, path.basename(src));
      try {
        await copyFile(realSrc, dest);
      } finally {
        release();
      }
      const dstStat = await stat(dest);
      accepted.push({
        name: path.basename(dest),
        bucket: "inputs",
        kind: classifyFileKind(dest),
        sizeBytes: dstStat.size,
        mtimeMs: Math.round(dstStat.mtimeMs),
        path: dest,
        relPath: `inputs/${path.basename(dest)}`,
      });
    } catch (err) {
      rejected.push({ source: srcRaw, reason: err.message });
    }
  }

  if (accepted.length > 0) {
    await syncProjectMediaCounters(coeditRoot, slug);
  }
  return { ok: true, accepted, rejected };
}

export function handleMultipartUpload(req, coeditRoot, slug, { maxFileBytes = 4 * 1024 * 1024 * 1024 } = {}) {
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) {
    return Promise.resolve({ ok: false, error: "project_not_found" });
  }
  const inputsDir = path.join(projDir, "inputs");

  return (async () => {
    await mkdir(inputsDir, { recursive: true });
    return new Promise((resolve) => {
    const bb = Busboy({
      headers: req.headers,
      limits: { fileSize: maxFileBytes, files: 32 },
    });
    const accepted = [];
    const rejected = [];
    const writes = [];

    bb.on("file", (_field, file, info) => {
      const filename = info?.filename || "upload.bin";
      const ext = path.extname(filename).toLowerCase();
      if (!SUPPORTED_IMPORT_EXTS.has(ext)) {
        file.resume();
        rejected.push({
          name: filename,
          ext,
          reason: `Unsupported: ${ext || "unknown"} — CoEdit takes video, image, audio, 3D, and text.`,
        });
        return;
      }
      const { dest, release } = reserveUniqueDestPath(inputsDir, filename);
      const tmpDest = `${dest}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.part`;
      const outStream = createWriteStream(tmpDest);
      let truncated = false;
      file.on("limit", () => {
        truncated = true;
      });
      writes.push(
        pipeline(file, outStream)
          .then(async () => {
            if (truncated) {
              await unlink(tmpDest).catch(() => {});
              rejected.push({ name: filename, reason: "file_too_large" });
              return;
            }
            await rename(tmpDest, dest);
            const st = await stat(dest);
            accepted.push({
              name: path.basename(dest),
              bucket: "inputs",
              kind: classifyFileKind(dest),
              sizeBytes: st.size,
              mtimeMs: Math.round(st.mtimeMs),
              path: dest,
              relPath: `inputs/${path.basename(dest)}`,
            });
          })
          .catch(async (err) => {
            await unlink(tmpDest).catch(() => {});
            rejected.push({ name: filename, reason: err.message });
          })
          .finally(() => {
            release();
          })
      );
    });

    bb.on("error", (err) => resolve({ ok: false, error: err.message }));
    bb.on("finish", async () => {
      await Promise.all(writes);
      if (accepted.length > 0) {
        await syncProjectMediaCounters(coeditRoot, slug);
      }
      resolve({ ok: true, accepted, rejected });
    });

    req.pipe(bb);
  });
  })();
}

export function pipeFileResponse(res, fullPath, rangeOpts = undefined) {
  const stream = rangeOpts ? createReadStream(fullPath, rangeOpts) : createReadStream(fullPath);
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  res.on("close", () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

export function streamProjectMedia(req, res, coeditRoot, slug, bucket, fileName) {
  if (!["inputs", "preview", "outputs", "working"].includes(bucket)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "invalid_bucket" }));
    return;
  }
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "project_not_found" }));
    return;
  }
  const bucketDir = path.join(projDir, bucket);
  const full = resolveInside(bucketDir, fileName);
  if (!full || !existsSync(full)) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "media_not_found" }));
    return;
  }
  try {
    const realBucket = realpathSync(bucketDir);
    const realFull = realpathSync(full);
    if (realFull !== realBucket && !realFull.startsWith(realBucket + path.sep)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "symlink_outside_project" }));
      return;
    }
  } catch {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "media_not_found" }));
    return;
  }

  let st;
  try {
    st = statSync(full);
    if (!st.isFile()) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "media_not_a_file" }));
      return;
    }
  } catch {
    res.writeHead(404);
    res.end();
    return;
  }

  const ext = path.extname(full).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || "application/octet-stream";
  const range = req.headers.range;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) {
      res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
      res.end();
      return;
    }
    const start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2] || 0));
    const end = m[2] && m[1] ? Math.min(st.size - 1, Number(m[2])) : st.size - 1;
    if (start > end || start >= st.size || start < 0) {
      res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
      res.end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${st.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": chunkSize,
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none';",
    });
    pipeFileResponse(res, full, { start, end });
    return;
  }

  res.writeHead(200, {
    "Accept-Ranges": "bytes",
    "Content-Length": st.size,
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none';",
  });
  pipeFileResponse(res, full);
}

async function pruneThumbsCache(
  thumbsDir,
  { maxFiles = MAX_THUMBS_FILES, maxBytes = MAX_THUMBS_BYTES } = {}
) {
  let names;
  try {
    names = await readdir(thumbsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const entries = (
    await mapWithConcurrency(
      names.filter((e) => e.isFile() && !e.name.startsWith(".")),
      16,
      async (e) => {
        const full = path.join(thumbsDir, e.name);
        const st = await safeStat(full);
        if (!st) return null;
        return { full, size: st.size, atimeMs: st.atimeMs || st.mtimeMs || 0 };
      }
    )
  ).filter(Boolean);

  let totalBytes = entries.reduce((acc, e) => acc + e.size, 0);
  if (entries.length <= maxFiles && totalBytes <= maxBytes) return 0;

  entries.sort((a, b) => a.atimeMs - b.atimeMs);
  let remaining = entries.length;
  let removed = 0;
  for (const item of entries) {
    if (remaining <= maxFiles && totalBytes <= maxBytes) break;
    await unlink(item.full).catch(() => {});
    remaining -= 1;
    totalBytes -= item.size;
    removed += 1;
  }
  return removed;
}

function runFfmpegThumb(ffmpeg, args, env, thumbFile, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, args, { env, stdio: "ignore", windowsHide: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    timer.unref?.();
    child.on("close", async (code) => {
      clearTimeout(timer);
      if (timedOut || code !== 0) {
        resolve(false);
        return;
      }
      const st = await safeStat(thumbFile);
      resolve(Boolean(st && st.size > 0));
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export async function getOrCreateMediaThumbnail(
  coeditRoot,
  slug,
  bucket,
  fileName,
  { maxFiles = MAX_THUMBS_FILES, maxBytes = MAX_THUMBS_BYTES } = {}
) {
  if (!["inputs", "preview", "outputs"].includes(bucket)) {
    return { ok: false, status: 400, error: "invalid_bucket" };
  }
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) {
    return { ok: false, status: 404, error: "project_not_found" };
  }
  const bucketDir = path.join(projDir, bucket);
  const full = resolveInside(bucketDir, fileName);
  if (!full || !existsSync(full)) {
    return { ok: false, status: 404, error: "media_not_found" };
  }
  try {
    const realBucket = realpathSync(bucketDir);
    const realFull = realpathSync(full);
    if (realFull !== realBucket && !realFull.startsWith(realBucket + path.sep)) {
      return { ok: false, status: 403, error: "symlink_outside_project" };
    }
  } catch {
    return { ok: false, status: 404, error: "media_not_found" };
  }

  const kind = classifyFileKind(full);
  if (kind === "image") {
    return { ok: true, filePath: full, contentType: MIME_BY_EXT[path.extname(full).toLowerCase()] || "image/png" };
  }
  if (kind !== "video") {
    return { ok: false, status: 415, error: "thumbnail_not_supported_for_kind", kind };
  }

  const st = await safeStat(full);
  if (!st) return { ok: false, status: 404, error: "media_not_found" };
  const hash = crypto.createHash("sha1").update(`${full}:${st.size}:${st.mtimeMs}`).digest("hex").slice(0, 16);
  const thumbsDir = path.join(coeditRoot, ".coedit", "thumbs");
  await mkdir(thumbsDir, { recursive: true });
  const thumbFile = path.join(thumbsDir, `${hash}.jpg`);
  const cachedThumb = await safeStat(thumbFile);
  if (cachedThumb && cachedThumb.size > 0) {
    if (Date.now() - cachedThumb.atimeMs > 3600_000) {
      const now = new Date();
      utimes(thumbFile, now, cachedThumb.mtime).catch(() => {});
    }
    return { ok: true, filePath: thumbFile, contentType: "image/jpeg" };
  }

  const flightKey = thumbFile;
  if (INFLIGHT_THUMBNAILS.has(flightKey)) {
    return INFLIGHT_THUMBNAILS.get(flightKey);
  }

  const job = (async () => {
    const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);
    const ffmpeg = findBinary(process.platform === "win32" ? ["ffmpeg.exe", "ffmpeg"] : ["ffmpeg"], env);
    if (!ffmpeg) {
      return { ok: false, status: 503, error: "ffmpeg_unavailable" };
    }

    const tmpThumbFile = path.join(thumbsDir, `.${hash}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp.jpg`);
    try {
      let ok = await runFfmpegThumb(
        ffmpeg,
        ["-y", "-ss", "0.25", "-i", full, "-vframes", "1", "-vf", "scale=320:-2", "-q:v", "4", "-f", "mjpeg", tmpThumbFile],
        env,
        tmpThumbFile
      );
      if (!ok) {
        ok = await runFfmpegThumb(
          ffmpeg,
          ["-y", "-i", full, "-vframes", "1", "-vf", "scale=320:-2", "-q:v", "4", "-f", "mjpeg", tmpThumbFile],
          env,
          tmpThumbFile
        );
      }
      if (!ok) {
        return { ok: false, status: 500, error: "thumbnail_generation_failed" };
      }
      await rename(tmpThumbFile, thumbFile);
    } finally {
      await unlink(tmpThumbFile).catch(() => {});
    }
    await pruneThumbsCache(thumbsDir, { maxFiles, maxBytes }).catch(() => 0);
    return { ok: true, filePath: thumbFile, contentType: "image/jpeg" };
  })().finally(() => {
    INFLIGHT_THUMBNAILS.delete(flightKey);
  });

  INFLIGHT_THUMBNAILS.set(flightKey, job);
  return job;
}
