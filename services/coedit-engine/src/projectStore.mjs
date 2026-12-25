import crypto from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, utimes } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";
import { buildAugmentedEnv, findBinary, normalizeSlug, resolveInside } from "./envPath.mjs";
import { clearProjectQaState, withNamedMutex, writeJsonAtomic } from "./stateStore.mjs";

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

export function safeProjectSlug(slug) {
  const clean = String(slug || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return clean || "untitled";
}

function pathEntryExists(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isSymlinkPath(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function withProjectLock(coeditRoot, slug, fn) {
  const key = `${path.resolve(coeditRoot)}:${slug}`;
  const mutexName = `proj_${safeProjectSlug(slug)}.mutex`;
  const prev = projectWriteQueues.get(key) || Promise.resolve();
  const run = () => withNamedMutex(coeditRoot, mutexName, fn, { timeoutMs: 15000, staleMs: 30000 });
  const next = prev.then(run, run);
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

function resolveCanonicalRoots(coeditRoot) {
  const lexRoot = path.resolve(coeditRoot);
  const lexProjects = path.join(lexRoot, "projects");
  let realRoot;
  let realProjects;
  try {
    realRoot = realpathSync(lexRoot);
    realProjects = realpathSync(lexProjects);
  } catch {
    return null;
  }
  if (realProjects !== path.join(realRoot, "projects")) return null;
  const pst = statSync(realProjects);
  if (!pst.isDirectory()) return null;
  return { lexRoot, realRoot, realProjects };
}

/**
 * Resolve an existing project directory with canonical symlink containment.
 * Rejects traversal, symlinked project directories, and symlinked buckets.
 */
export function resolveProjectDir(coeditRoot, slug) {
  const raw = String(slug || "");
  if (!raw || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\\") || raw.includes("\0")) {
    return null;
  }
  const roots = resolveCanonicalRoots(coeditRoot);
  if (!roots) return null;
  const expectedProj = path.resolve(roots.realProjects, raw);
  if (expectedProj === roots.realProjects || !expectedProj.startsWith(roots.realProjects + path.sep)) {
    return null;
  }
  let realProj;
  try {
    realProj = realpathSync(expectedProj);
  } catch {
    return null;
  }
  if (realProj !== expectedProj) return null;
  try {
    if (!statSync(realProj).isDirectory()) return null;
  } catch {
    return null;
  }
  return { projDir: realProj, ...roots };
}

function resolveBucketDir(projectInfo, bucket, { create = false } = {}) {
  const bucketDir = path.join(projectInfo.projDir, bucket);
  if (!pathEntryExists(bucketDir)) {
    if (!create) return null;
    try {
      mkdirSync(bucketDir, { recursive: true });
    } catch {
      return null;
    }
  }
  if (isSymlinkPath(bucketDir)) return null;
  let realBucket;
  try {
    realBucket = realpathSync(bucketDir);
  } catch {
    return null;
  }
  if (realBucket !== bucketDir) return null;
  try {
    if (!statSync(realBucket).isDirectory()) return null;
  } catch {
    return null;
  }
  return realBucket;
}


function resolveProjectFile(projectInfo, bucket, fileName, { createBucket = false } = {}) {
  const bucketDir = resolveBucketDir(projectInfo, bucket, { create: createBucket });
  if (!bucketDir) return null;
  const expected = resolveInside(bucketDir, fileName);
  if (!expected) return null;
  let realFull;
  try {
    realFull = realpathSync(expected);
  } catch {
    return null;
  }
  if (realFull !== expected) return null;
  if (!realFull.startsWith(bucketDir + path.sep)) return null;
  try {
    const st = statSync(realFull);
    if (!st.isFile()) return null;
    return { full: realFull, stat: st };
  } catch {
    return null;
  }
}

function safeFsPath(rootDir, name) {
  const full = path.join(rootDir, name);
  if (isSymlinkPath(full)) return null;
  return full;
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
    const projectInfo = resolveProjectDir(coeditRoot, slug);
    if (!projectInfo) return null;
    const projDir = projectInfo.projDir;
    const pjson = safeFsPath(projDir, "project.json");
    if (!pjson) return null;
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
  if (isSymlinkPath(dir)) return [];
  try {
    if (realpathSync(dir) !== dir) return [];
  } catch {
    return [];
  }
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
  const projectInfo = resolveProjectDir(coeditRoot, slug);
  if (!projectInfo) return null;
  const projDir = projectInfo.projDir;

  const pjsonPath = safeFsPath(projDir, "project.json");
  const msgPath = safeFsPath(projDir, "messages.json");
  if (!pjsonPath || !msgPath) return null;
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
  const baseSlug = normalizeSlug(name || (prompt ? prompt.split(/\s+/).slice(0, 4).join("-") : "project")).slice(0, 36) || "untitled";
  const finalSlug = uniqueSuffix ? `${baseSlug}-${timestampSuffix()}` : baseSlug;
  let unique = finalSlug;
  let counter = 2;
  const lexRoot = path.resolve(coeditRoot);
  const projectsRoot = path.join(lexRoot, "projects");
  await mkdir(projectsRoot, { recursive: true });
  const roots = resolveCanonicalRoots(lexRoot);
  if (!roots) throw new Error("unsafe_workspace_projects_root");
  while (pathEntryExists(path.join(projectsRoot, unique))) {
    unique = `${finalSlug}-${counter}`;
    counter += 1;
  }

  const projDir = path.join(roots.realProjects, unique);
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

async function readIngestManifestAsync(projDir) {
  const workingDir = path.join(projDir, "working");
  const ingestDir = path.join(workingDir, "ingest");
  const manifestPath = path.join(ingestDir, "media_manifest.json");
  if (isSymlinkPath(workingDir) || isSymlinkPath(ingestDir) || isSymlinkPath(manifestPath)) {
    return null;
  }
  try {
    const realManifest = realpathSync(manifestPath);
    if (!realManifest.startsWith(projDir + path.sep)) return null;
    return await readJsonFileAsync(realManifest, null);
  } catch {
    return null;
  }
}

export async function getProjectTurnContext(coeditRoot, slug) {
  const projectInfo = resolveProjectDir(coeditRoot, slug);
  if (!projectInfo) return null;
  const projDir = projectInfo.projDir;
  const brainStatePath = safeFsPath(projDir, "brain_state.json");
  const [state, inputs, brainState, mediaManifest] = await Promise.all([
    readJsonFileAsync(path.join(projDir, "project.json"), {
      slug,
      title: slug,
      phase: "intake",
      history: [],
    }),
    listBucketFilesAsync(projDir, "inputs"),
    brainStatePath ? readJsonFileAsync(brainStatePath, null) : Promise.resolve(null),
    readIngestManifestAsync(projDir),
  ]);
  return { slug, projectDir: projDir, state, inputs, brainState, mediaManifest };
}

export async function getProjectDetail(coeditRoot, slug) {
  const projectInfo = resolveProjectDir(coeditRoot, slug);
  if (!projectInfo) return null;
  const projDir = projectInfo.projDir;

  const pjsonPath = safeFsPath(projDir, "project.json");
  const briefPath = safeFsPath(projDir, "brief.json");
  const intakePath = safeFsPath(projDir, "intake.json");
  const planPath = safeFsPath(projDir, "plan.json");
  const packetPath = safeFsPath(projDir, "execution_packet.json");
  const brainStatePath = safeFsPath(projDir, "brain_state.json");
  const messagesPath = safeFsPath(projDir, "messages.json");
  const qaReportPath = safeFsPath(projDir, "qa-report.md");
  if (!pjsonPath || !messagesPath) return null;
  const [state, brief, intake, plan, executionPacket, brainState, mediaManifest, messagesDoc, qaReport, inputs, working, preview, outputs] = await Promise.all([
    readJsonFileAsync(pjsonPath, {
      slug,
      title: slug,
      phase: "intake",
      history: [],
    }),
    briefPath ? readJsonFileAsync(briefPath, null) : Promise.resolve(null),
    intakePath ? readJsonFileAsync(intakePath, null) : Promise.resolve(null),
    planPath ? readJsonFileAsync(planPath, null) : Promise.resolve(null),
    packetPath ? readJsonFileAsync(packetPath, null) : Promise.resolve(null),
    brainStatePath ? readJsonFileAsync(brainStatePath, null) : Promise.resolve(null),
    readIngestManifestAsync(projDir),
    readJsonFileAsync(messagesPath, { slug, messages: [] }),
    qaReportPath ? readFile(qaReportPath, "utf8").catch(() => "") : Promise.resolve(""),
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
    intake,
    plan,
    executionPacket,
    brainState,
    mediaManifest,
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
    const projectInfo = resolveProjectDir(coeditRoot, slug);
    if (!projectInfo) return false;
    const projDir = projectInfo.projDir;
    const lexProjDir = path.resolve(projectInfo.lexRoot, "projects", slug);
    await rm(projDir, { recursive: true, force: true });
    invalidateProjectCache(coeditRoot, slug);
    await clearProjectQaState(coeditRoot, projDir, [lexProjDir]).catch(() => 0);
    return true;
  });
}

export async function syncProjectMediaCounters(coeditRoot, slug) {
  return updateProjectJsonLocked(coeditRoot, slug, async (state) => {
    const projectInfo = resolveProjectDir(coeditRoot, slug);
    if (!projectInfo) return state;
    const projDir = projectInfo.projDir;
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
    const projectInfo = resolveProjectDir(coeditRoot, slug);
    if (!projectInfo) return null;
    const projDir = projectInfo.projDir;
    const msgPath = safeFsPath(projDir, "messages.json");
    const pjson = safeFsPath(projDir, "project.json");
    if (!msgPath || !pjson) return null;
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
      ...(message.rawContent ? { rawContent: String(message.rawContent) } : {}),
      ...(message.brainSummary ? { brainSummary: String(message.brainSummary) } : {}),
      ...(message.brainReplyTemplate ? { brainReplyTemplate: String(message.brainReplyTemplate) } : {}),
      ...(Array.isArray(message.nextChoices) && message.nextChoices.length ? { nextChoices: message.nextChoices } : {}),
      ...(message.nextCard && typeof message.nextCard === "object" ? { nextCard: message.nextCard } : {}),
      ...(message.agentJson ? { agentJson: message.agentJson } : {}),
      ...(message.clarifyQuestion ? { clarifyQuestion: String(message.clarifyQuestion) } : {}),
      ...(Array.isArray(message.clarifyChoices) && message.clarifyChoices.length ? { clarifyChoices: message.clarifyChoices } : {}),
      ...(message.brainCard && typeof message.brainCard === "object" ? { brainCard: message.brainCard } : {}),
      ...(message.brainAction ? { brainAction: String(message.brainAction) } : {}),
      ...(message.brainWorkflow ? { brainWorkflow: String(message.brainWorkflow) } : {}),
      status: message.status || "done",
      createdAtMs: message.createdAtMs || Date.now(),
    };
    doc.messages.push(entry);
    await writeJsonAtomic(msgPath, doc);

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
  const projectInfo = resolveProjectDir(coeditRoot, slug);
  if (!projectInfo) {
    return { ok: false, error: "project_not_found" };
  }
  const projDir = projectInfo.projDir;
  const inputsDir = resolveBucketDir(projectInfo, "inputs", { create: true });
  if (!inputsDir) {
    return { ok: false, error: "unsafe_project_bucket" };
  }

  const resolvedCoeditRoot = path.resolve(coeditRoot);
  const realCoeditRoot = projectInfo.realRoot;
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
  const projectInfo = resolveProjectDir(coeditRoot, slug);
  if (!projectInfo) {
    return Promise.resolve({ ok: false, error: "project_not_found" });
  }
  const inputsDir = resolveBucketDir(projectInfo, "inputs", { create: true });
  if (!inputsDir) {
    return Promise.resolve({ ok: false, error: "unsafe_project_bucket" });
  }

  return (async () => {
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
  const projectInfo = resolveProjectDir(coeditRoot, slug);
  if (!projectInfo) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "project_not_found" }));
    return;
  }
  const bucketDir = resolveBucketDir(projectInfo, bucket);
  if (!bucketDir) {
    const lexBucket = path.join(projectInfo.projDir, bucket);
    const symlinkBucket = pathEntryExists(lexBucket);
    res.writeHead(symlinkBucket ? 403 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: symlinkBucket ? "symlink_outside_project" : "media_not_found" }));
    return;
  }
  const lexicalFull = resolveInside(bucketDir, fileName);
  if (!lexicalFull) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "media_not_found" }));
    return;
  }
  if (pathEntryExists(lexicalFull)) {
    let realFull = null;
    try {
      realFull = realpathSync(lexicalFull);
    } catch {}
    if (!realFull || realFull !== lexicalFull) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "symlink_outside_project" }));
      return;
    }
  }
  const resolvedFile = resolveProjectFile(projectInfo, bucket, fileName);
  if (!resolvedFile) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "media_not_found" }));
    return;
  }
  const full = resolvedFile.full;
  const st = resolvedFile.stat;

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
  const projectInfo = resolveProjectDir(coeditRoot, slug);
  if (!projectInfo) {
    return { ok: false, status: 404, error: "project_not_found" };
  }
  const resolvedFile = resolveProjectFile(projectInfo, bucket, fileName);
  if (!resolvedFile) {
    return { ok: false, status: 404, error: "media_not_found" };
  }
  const full = resolvedFile.full;

  const kind = classifyFileKind(full);
  if (kind === "image") {
    return { ok: true, filePath: full, contentType: MIME_BY_EXT[path.extname(full).toLowerCase()] || "image/png" };
  }
  if (kind !== "video") {
    return { ok: false, status: 415, error: "thumbnail_not_supported_for_kind", kind };
  }

  const st = resolvedFile.stat;
  const hash = crypto.createHash("sha1").update(`${full}:${st.size}:${st.mtimeMs}`).digest("hex").slice(0, 16);
  const thumbsDir = path.join(path.resolve(coeditRoot), ".coedit", "thumbs");
  await mkdir(thumbsDir, { recursive: true });
  try {
    const expectedThumbs = path.join(projectInfo.realRoot, ".coedit", "thumbs");
    if (isSymlinkPath(path.join(projectInfo.realRoot, ".coedit")) || isSymlinkPath(thumbsDir) || realpathSync(thumbsDir) !== expectedThumbs) {
      return { ok: false, status: 500, error: "unsafe_thumbnail_cache" };
    }
  } catch {
    return { ok: false, status: 500, error: "unsafe_thumbnail_cache" };
  }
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
