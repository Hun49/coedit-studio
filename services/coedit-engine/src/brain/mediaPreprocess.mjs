/**
 * CoEdit Automatic Background Media Ingest Pipeline
 *
 * Runs asynchronously on `upload` / `import-paths` to extract clean `.m4a` audio,
 * BPM/beat onsets/waveform PNGs, scene-cut contact sheets, cached faster-whisper captions
 * (`.srt`/`.ass`), and conditional `540p` preview proxies (for inputs >1080p or >120 MB).
 * Stores all outputs strictly inside `projects/<slug>/working/ingest/`.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { resolveInside } from "../envPath.mjs";
import { resolveProjectDir } from "../projectStore.mjs";
import { writeJsonAtomic } from "../stateStore.mjs";

export const INGEST_MANIFEST_VERSION = 1;
const OVERSIZED_FILE_BYTES = 120 * 1024 * 1024;
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff"]);

function isSafeNonSymlink(targetPath) {
  try {
    return !lstatSync(targetPath).isSymbolicLink();
  } catch {
    return true;
  }
}

function classifyKind(fileName) {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (IMAGE_EXTS.has(ext)) return "image";
  return "other";
}

function toRelProjPath(projDir, absPath) {
  if (!absPath) return "";
  const rel = path.relative(projDir, absPath).split(path.sep).join("/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
  return rel;
}

function readBrainPrefsSummary(projDir) {
  const p = path.join(projDir, "brain_state.json");
  if (!existsSync(p) || !isSafeNonSymlink(p)) return null;
  try {
    const doc = JSON.parse(readFileSync(p, "utf8"));
    return doc?.locked_preferences || null;
  } catch {
    return null;
  }
}

function parseExcerptFromSrt(srtAbsPath, wordsList = []) {
  const cleanWords = (Array.isArray(wordsList) ? wordsList : [])
    .map((w) => String(w?.word || "").trim())
    .filter(Boolean);
  if (cleanWords.length > 0) {
    return cleanWords.join(" ").replace(/\s+/g, " ").trim().slice(0, 420);
  }
  if (!srtAbsPath || !existsSync(srtAbsPath) || !isSafeNonSymlink(srtAbsPath)) return "";
  try {
    const raw = readFileSync(srtAbsPath, "utf8");
    const text = raw
      .split(/\r?\n/)
      .filter((line) => {
        const t = line.trim();
        return t && !/^\d+$/.test(t) && !/^\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(t);
      })
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return text.slice(0, 420);
  } catch {
    return "";
  }
}

/**
 * Read `projects/<slug>/working/ingest/media_manifest.json` safely.
 */
export function readMediaManifest(coeditRoot, slug) {
  const projInfo = resolveProjectDir(coeditRoot, slug);
  if (!projInfo) return null;
  const projDir = projInfo.projDir;
  const workingDir = path.join(projDir, "working");
  const ingestDir = path.join(workingDir, "ingest");
  const manifestPath = path.join(ingestDir, "media_manifest.json");
  if (
    !existsSync(manifestPath) ||
    !isSafeNonSymlink(workingDir) ||
    !isSafeNonSymlink(ingestDir) ||
    !isSafeNonSymlink(manifestPath)
  ) {
    return null;
  }
  try {
    const realManifest = realpathSync(manifestPath);
    if (!realManifest.startsWith(projDir + path.sep)) return null;
    const doc = JSON.parse(readFileSync(realManifest, "utf8"));
    return doc && typeof doc === "object" ? doc : null;
  } catch {
    return null;
  }
}

/**
 * Format a compact plain-text summary of preprocessed assets for Brain / Packet / Agent prompts.
 */
export function formatPreprocessedAssetsSummary(manifest, { includePromptHints = true } = {}) {
  const items = Array.isArray(manifest?.items) ? manifest.items : [];
  if (!items.length) return "";
  const lines = [];
  for (const it of items.slice(0, 8)) {
    if (!it || typeof it !== "object") continue;
    const parts = [`${it.relPath || it.name} (${it.kind || "media"})`];
    if (it.status === "error") {
      parts.push(`probe_error=${it.error || "failed"}`);
      lines.push(`- ${parts.join(" · ")}`);
      continue;
    }
    if (it.width && it.height) parts.push(`${it.width}x${it.height}`);
    if (Number(it.durationSec) > 0) parts.push(`${Number(it.durationSec).toFixed(1)}s`);
    if (it.hasAudio && it.audioPath) {
      let audioMeta = `audio=${it.audioPath}`;
      if (Number(it.bpm) > 0) audioMeta += ` (${it.bpm} BPM`;
      if (Number(it.peakDropSec) >= 0 && Number(it.bpm) > 0) audioMeta += `, drop@${it.peakDropSec}s)`;
      else if (Number(it.bpm) > 0) audioMeta += ")";
      parts.push(audioMeta);
    }
    if (it.waveformPng) parts.push(`waveform=${it.waveformPng}`);
    if (it.captionsStatus === "ready" && it.srtPath) {
      parts.push(`captions=${it.srtPath}${it.assPath ? `/${it.assPath}` : ""}`);
    } else if (it.captionsStatus === "silent") {
      parts.push("captions=no_speech");
    } else if (it.captionsStatus === "not_installed") {
      parts.push("captions=faster_whisper_not_installed");
    }
    if (it.cutsPng) {
      const cutsCount = Array.isArray(it.cutTimestamps) ? it.cutTimestamps.length : 0;
      parts.push(`cuts=${it.cutsPng} (${cutsCount} frames)`);
    }
    if (it.proxyPath) parts.push(`proxy_540p=${it.proxyPath}`);
    lines.push(`- ${parts.join(" · ")}`);
    if (includePromptHints && it.transcriptExcerpt) {
      lines.push(`  Transcript excerpt (${it.language || "auto"}): "${it.transcriptExcerpt}"`);
    }
  }
  return lines.join("\n");
}

function buildStemMap(entries) {
  const counts = new Map();
  for (const e of entries) {
    const base = path.parse(e.name).name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "media";
    counts.set(base, (counts.get(base) || 0) + 1);
  }
  const map = new Map();
  const seen = new Map();
  for (const e of entries) {
    const base = path.parse(e.name).name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "media";
    const extTag = path.extname(e.name).replace(/^\./, "").replace(/[^a-zA-Z0-9]+/g, "") || "bin";
    if ((counts.get(base) || 0) <= 1) {
      map.set(e.name, base);
    } else {
      const idx = (seen.get(base) || 0) + 1;
      seen.set(base, idx);
      map.set(e.name, `${base}_${extTag}_${idx}`);
    }
  }
  return map;
}

/**
 * Create a per-engine background media preprocessor coordinator.
 */
export function createMediaIngestManager({
  getCoeditRoot,
  getPythonBridge,
  onBeforeHeavyRender = null,
  emitEvent = null,
} = {}) {
  const activeRuns = new Map();
  const rerunQueued = new Set();
  let closed = false;

  const keyFor = (coeditRoot, slug) => `${path.resolve(coeditRoot)}:${slug}`;

  const ensureSafeIngestDir = (projDir) => {
    if (!existsSync(path.join(projDir, "project.json"))) return null;
    const workingDir = path.join(projDir, "working");
    const ingestDir = path.join(workingDir, "ingest");
    if (!isSafeNonSymlink(workingDir) || !isSafeNonSymlink(ingestDir)) return null;
    try {
      mkdirSync(ingestDir, { recursive: true });
      const realWorking = realpathSync(workingDir);
      const realIngest = realpathSync(ingestDir);
      if (realWorking !== workingDir || realIngest !== ingestDir) return null;
      if (!realIngest.startsWith(projDir + path.sep)) return null;
      return realIngest;
    } catch {
      return null;
    }
  };

  const listSafeInputEntries = async (projDir) => {
    const inputsDir = path.join(projDir, "inputs");
    if (!existsSync(inputsDir) || !isSafeNonSymlink(inputsDir)) return [];
    let realInputs;
    try {
      realInputs = realpathSync(inputsDir);
      if (realInputs !== inputsDir) return [];
    } catch {
      return [];
    }
    let dirEntries = [];
    try {
      dirEntries = await readdir(realInputs, { withFileTypes: true });
    } catch {
      return [];
    }
    const results = [];
    for (const ent of dirEntries) {
      if (!ent.isFile() || ent.name.startsWith(".")) continue;
      const full = resolveInside(realInputs, ent.name);
      if (!full || !isSafeNonSymlink(full)) continue;
      try {
        const realFile = realpathSync(full);
        if (realFile !== full) continue;
        const st = statSync(realFile);
        if (!st.isFile()) continue;
        const kind = classifyKind(ent.name);
        if (kind === "other") continue;
        results.push({
          name: ent.name,
          relPath: `inputs/${ent.name}`,
          fullPath: realFile,
          kind,
          sizeBytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        });
      } catch {}
    }
    return results.sort((a, b) => a.name.localeCompare(b.name));
  };

  const runIngestPass = async (coeditRoot, slug, { force = false } = {}) => {
    if (closed) return null;
    const projInfo = resolveProjectDir(coeditRoot, slug);
    if (!projInfo) return null;
    const projDir = projInfo.projDir;
    const entries = await listSafeInputEntries(projDir);
    if (!entries.length) return null;

    const existing = readMediaManifest(coeditRoot, slug);
    const existingByRel = new Map(
      (Array.isArray(existing?.items) ? existing.items : [])
        .filter((it) => it && it.relPath)
        .map((it) => [it.relPath, it])
    );

    const staleOrNew = entries.filter((ent) => {
      if (force) return true;
      const prev = existingByRel.get(ent.relPath);
      return (
        !prev ||
        prev.version !== INGEST_MANIFEST_VERSION ||
        Number(prev.sizeBytes) !== ent.sizeBytes ||
        Number(prev.mtimeMs) !== ent.mtimeMs ||
        (prev.status !== "ready" && prev.status !== "error")
      );
    });

    if (staleOrNew.length === 0 && existing) {
      return existing;
    }

    const ingestDir = ensureSafeIngestDir(projDir);
    if (!ingestDir) return null;
    const manifestPath = path.join(ingestDir, "media_manifest.json");
    if (!isSafeNonSymlink(manifestPath)) return null;

    const hasAvWork = staleOrNew.some((e) => e.kind === "video" || e.kind === "audio");
    if (hasAvWork && !closed) {
      await writeJsonAtomic(manifestPath, {
        version: INGEST_MANIFEST_VERSION,
        slug,
        status: "processing",
        updated_at_ms: Date.now(),
        items: entries.map((e) => existingByRel.get(e.relPath) || {
          relPath: e.relPath,
          name: e.name,
          kind: e.kind,
          sizeBytes: e.sizeBytes,
          mtimeMs: e.mtimeMs,
          version: INGEST_MANIFEST_VERSION,
          status: "processing",
        }),
      }).catch(() => {});
      emitEvent?.("media.ingested", {
        slug,
        status: "processing",
        total: entries.length,
        pending: staleOrNew.length,
      });
    }

    const stemMap = buildStemMap(entries);
    const bridge = getPythonBridge?.();
    if (!bridge || closed) return existing;

    const nextItems = [];
    for (const ent of entries) {
      if (closed || !existsSync(path.join(projDir, "project.json"))) break;
      const cached = !force ? existingByRel.get(ent.relPath) : null;
      if (
        cached &&
        cached.version === INGEST_MANIFEST_VERSION &&
        Number(cached.sizeBytes) === ent.sizeBytes &&
        Number(cached.mtimeMs) === ent.mtimeMs &&
        (cached.status === "ready" || cached.status === "error")
      ) {
        nextItems.push(cached);
        continue;
      }

      const stem = stemMap.get(ent.name) || "media";
      const probeEnvelope = await bridge
        .call("tool_dispatch", { tool_name: "probe_media", args: { media_path: ent.fullPath } }, { timeoutMs: 25_000 })
        .catch(() => null);
      const probe = probeEnvelope?.ok ? probeEnvelope.result : null;
      if (!probe || !probe.ok) {
        nextItems.push({
          relPath: ent.relPath,
          name: ent.name,
          kind: ent.kind,
          sizeBytes: ent.sizeBytes,
          mtimeMs: ent.mtimeMs,
          version: INGEST_MANIFEST_VERSION,
          status: "error",
          error: probe?.error || probeEnvelope?.error || "probe_failed",
        });
        continue;
      }

      const item = {
        relPath: ent.relPath,
        name: ent.name,
        kind: ent.kind,
        sizeBytes: ent.sizeBytes,
        mtimeMs: ent.mtimeMs,
        version: INGEST_MANIFEST_VERSION,
        status: "ready",
        durationSec: Number(probe.duration_sec || 0),
        width: probe.width ?? null,
        height: probe.height ?? null,
        fps: probe.fps ?? null,
        videoCodec: probe.video_codec || null,
        audioCodec: probe.audio_codec || null,
        hasVideo: Boolean(probe.has_video),
        hasAudio: Boolean(probe.has_audio),
        audioPath: "",
        bpm: null,
        peakDropSec: null,
        beats: [],
        silenceIntervals: [],
        waveformPng: "",
        captionsStatus: probe.has_audio ? "pending" : "skipped",
        srtPath: "",
        assPath: "",
        language: "",
        cardsCount: 0,
        transcriptExcerpt: "",
        cutsPng: "",
        cutTimestamps: [],
        detectedSceneChanges: 0,
        proxyStatus: ent.kind === "video" ? "skipped_small" : "not_applicable",
        proxyPath: "",
      };

      if (ent.kind === "image") {
        nextItems.push(item);
        continue;
      }

      if (probe.has_audio && !closed) {
        const outAudioAbs = resolveInside(ingestDir, `${stem}_audio.m4a`);
        if (outAudioAbs && isSafeNonSymlink(outAudioAbs)) {
          const extAudioEnv = await bridge
            .call(
              "tool_dispatch",
              {
                tool_name: "extract_audio_from_media",
                args: { media_path: ent.fullPath, output_audio_path: outAudioAbs, output_format: "m4a" },
              },
              { timeoutMs: 90_000 }
            )
            .catch(() => null);
          const extRes = extAudioEnv?.ok ? extAudioEnv.result : null;
          if (extRes?.ok && extRes.has_audio && extRes.audio_path) {
            item.audioPath = toRelProjPath(projDir, extRes.audio_path);
          }
        }

        const audioAnalysisTarget =
          item.audioPath && resolveInside(projDir, item.audioPath) ? resolveInside(projDir, item.audioPath) : ent.fullPath;

        if (!closed) {
          const beatEnv = await bridge
            .call("tool_dispatch", { tool_name: "analyze_audio_beats", args: { audio_path: audioAnalysisTarget } }, { timeoutMs: 60_000 })
            .catch(() => null);
          const beatRes = beatEnv?.ok ? beatEnv.result : null;
          if (beatRes?.ok) {
            item.bpm = beatRes.estimated_bpm ?? null;
            item.peakDropSec = beatRes.peak_drop_sec ?? null;
            item.beats = Array.isArray(beatRes.beats_sec) ? beatRes.beats_sec.slice(0, 48) : [];
            item.silenceIntervals = Array.isArray(beatRes.silence_intervals) ? beatRes.silence_intervals.slice(0, 16) : [];
          }
        }

        if (!closed) {
          const waveAbs = resolveInside(ingestDir, `${stem}_waveform.png`);
          if (waveAbs && isSafeNonSymlink(waveAbs)) {
            const waveEnv = await bridge
              .call(
                "tool_dispatch",
                {
                  tool_name: "render_audio_waveform_png",
                  args: { media_path: audioAnalysisTarget, output_png: waveAbs },
                },
                { timeoutMs: 60_000 }
              )
              .catch(() => null);
            const waveRes = waveEnv?.ok ? waveEnv.result : null;
            const waveOut = waveRes?.output_png || waveRes?.output_path || "";
            if (waveRes?.ok && waveOut) {
              item.waveformPng = toRelProjPath(projDir, waveOut);
            }
          }
        }

        if (!closed) {
          const capEnv = await bridge
            .call(
              "tool_dispatch",
              {
                tool_name: "transcribe_captions",
                args: {
                  media_path: ent.fullPath,
                  output_dir: ingestDir,
                  model_size: "base",
                  style_preset: "bold-9x16",
                },
              },
              { timeoutMs: 120_000 }
            )
            .catch(() => null);
          const capRes = capEnv?.ok ? capEnv.result : null;
          if (capRes?.ok) {
            item.srtPath = toRelProjPath(projDir, capRes.srt_path);
            item.assPath = toRelProjPath(projDir, capRes.ass_path);
            item.language = String(capRes.language || "");
            item.cardsCount = Number(capRes.cards_count || 0);
            item.transcriptExcerpt = parseExcerptFromSrt(capRes.srt_path, capRes.words);
            item.captionsStatus = item.transcriptExcerpt || item.cardsCount > 0 ? "ready" : "silent";
          } else if (capRes?.error === "faster_whisper_not_installed") {
            item.captionsStatus = "not_installed";
          } else {
            item.captionsStatus = "error";
          }
        }
      }

      if (probe.has_video && !closed) {
        const cutsAbs = resolveInside(ingestDir, `${stem}_cuts.png`);
        if (cutsAbs && isSafeNonSymlink(cutsAbs)) {
          const cutsEnv = await bridge
            .call(
              "tool_dispatch",
              {
                tool_name: "extract_cut_frames",
                args: { video_path: ent.fullPath, output_png: cutsAbs, max_frames: 6, safe_zone_9x16: false },
              },
              { timeoutMs: 60_000 }
            )
            .catch(() => null);
          const cutsRes = cutsEnv?.ok ? cutsEnv.result : null;
          const cutsOut = cutsRes?.output_png || cutsRes?.output_path || "";
          if (cutsRes?.ok && cutsOut) {
            item.cutsPng = toRelProjPath(projDir, cutsOut);
            item.cutTimestamps = Array.isArray(cutsRes.extracted_timestamps) ? cutsRes.extracted_timestamps : [];
            item.detectedSceneChanges = Number(cutsRes.detected_scene_changes || 0);
          }
        }

        const w = Number(probe.width || 0);
        const h = Number(probe.height || 0);
        const needsProxy =
          w > 1920 ||
          h > 1920 ||
          (w > 0 && h > 0 && Math.min(w, h) > 1080) ||
          ent.sizeBytes > OVERSIZED_FILE_BYTES;
        if (needsProxy && !closed) {
          await Promise.resolve(onBeforeHeavyRender?.()).catch(() => {});
          const proxyAbs = resolveInside(ingestDir, `${stem}_proxy_540p.mp4`);
          if (proxyAbs && isSafeNonSymlink(proxyAbs)) {
            const proxyEnv = await bridge
              .call(
                "tool_dispatch",
                {
                  tool_name: "create_media_proxy",
                  args: { video_path: ent.fullPath, output_path: proxyAbs, max_short_side: 540, fps: 24 },
                },
                { timeoutMs: 240_000 }
              )
              .catch(() => null);
            const proxyRes = proxyEnv?.ok ? proxyEnv.result : null;
            if (proxyRes?.ok && proxyRes.output_path) {
              item.proxyPath = toRelProjPath(projDir, proxyRes.output_path);
              item.proxyStatus = "ready";
            } else {
              item.proxyStatus = "error";
            }
          }
        }
      }

      nextItems.push(item);
    }

    if (closed || !existsSync(path.join(projDir, "project.json"))) return null;

    const finalManifest = {
      version: INGEST_MANIFEST_VERSION,
      slug,
      status: nextItems.some((it) => it.status === "error") && nextItems.every((it) => it.status === "error") ? "error" : "ready",
      updated_at_ms: Date.now(),
      preferences: readBrainPrefsSummary(projDir),
      items: nextItems,
    };

    const recheckIngestDir = ensureSafeIngestDir(projDir);
    if (!recheckIngestDir || !isSafeNonSymlink(manifestPath)) return null;
    await writeJsonAtomic(manifestPath, finalManifest).catch(() => {});
    emitEvent?.("media.ingested", {
      slug,
      status: finalManifest.status,
      itemsCount: nextItems.length,
      manifest: finalManifest,
    });
    return finalManifest;
  };

  const schedule = (slug, { force = false } = {}) => {
    const cleanSlug = String(slug || "").trim();
    const coeditRoot = getCoeditRoot?.();
    if (closed || !cleanSlug || !coeditRoot) return Promise.resolve(null);
    const k = keyFor(coeditRoot, cleanSlug);
    if (activeRuns.has(k)) {
      rerunQueued.add(k);
      return activeRuns.get(k);
    }
    const p = (async () => {
      try {
        let out = await runIngestPass(coeditRoot, cleanSlug, { force });
        while (!closed && rerunQueued.has(k)) {
          rerunQueued.delete(k);
          out = await runIngestPass(coeditRoot, cleanSlug, { force: false });
        }
        return out;
      } catch {
        return null;
      } finally {
        activeRuns.delete(k);
        rerunQueued.delete(k);
      }
    })();
    activeRuns.set(k, p);
    return p;
  };

  const ensureIngested = async (slug, { timeoutMs = 4500 } = {}) => {
    const cleanSlug = String(slug || "").trim();
    const coeditRoot = getCoeditRoot?.();
    if (closed || !cleanSlug || !coeditRoot) return null;
    const k = keyFor(coeditRoot, cleanSlug);
    const projInfo = resolveProjectDir(coeditRoot, cleanSlug);
    if (!projInfo) return null;
    let task = activeRuns.get(k);
    if (!task) {
      const inputs = await listSafeInputEntries(projInfo.projDir);
      if (inputs.length === 0) return readMediaManifest(coeditRoot, cleanSlug);
      const existing = readMediaManifest(coeditRoot, cleanSlug);
      const byRel = new Map((existing?.items || []).map((it) => [it.relPath, it]));
      const needsWork = inputs.some((ent) => {
        const prev = byRel.get(ent.relPath);
        return (
          !prev ||
          prev.version !== INGEST_MANIFEST_VERSION ||
          Number(prev.sizeBytes) !== ent.sizeBytes ||
          Number(prev.mtimeMs) !== ent.mtimeMs
        );
      });
      if (!needsWork && existing) return existing;
      task = schedule(cleanSlug);
    }
    await Promise.race([
      task,
      new Promise((resolve) => {
        const t = setTimeout(resolve, Math.max(250, Number(timeoutMs) || 4500));
        t.unref?.();
      }),
    ]);
    return readMediaManifest(coeditRoot, cleanSlug);
  };

  const getStatus = (slug) => {
    const cleanSlug = String(slug || "").trim();
    const coeditRoot = getCoeditRoot?.();
    const k = coeditRoot ? keyFor(coeditRoot, cleanSlug) : "";
    const manifest = coeditRoot && cleanSlug ? readMediaManifest(coeditRoot, cleanSlug) : null;
    return {
      ok: true,
      slug: cleanSlug,
      inProgress: Boolean(k && activeRuns.has(k)),
      manifest,
    };
  };

  const shutdown = () => {
    closed = true;
    rerunQueued.clear();
  };

  return { schedule, ensureIngested, getStatus, shutdown };
}
