import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { resolveInside } from "../envPath.mjs";

const ASPECT_DIMS = {
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  "4:5": { width: 1080, height: 1350 },
};

const THUMB_DIMS = {
  "16:9": { width: 1280, height: 720 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
  "4:5": { width: 1080, height: 1350 },
};

const MOOD_COLORS = {
  hype: { bg: "#090D16", accent: "#F97316" },
  cinematic: { bg: "#0B1020", accent: "#EAB308" },
  clean: { bg: "#0F172A", accent: "#38BDF8" },
  dark: { bg: "#0E1526", accent: "#38BDF8" },
  funny: { bg: "#141026", accent: "#EC4899" },
};

function unwrapBridge(resp) {
  if (resp && typeof resp === "object" && "result" in resp && resp.result && typeof resp.result === "object") {
    return resp.result;
  }
  return resp;
}

export async function runFastLaneRecipe({
  coeditRoot,
  slug,
  packet,
  pythonBridge,
  quality = "final",
} = {}) {
  const recipe = packet?.recipe;
  if (!recipe || !recipe.kind) {
    return { ok: false, fallbackToCli: true, reason: "no_direct_recipe" };
  }
  if (!pythonBridge || typeof pythonBridge.call !== "function") {
    return { ok: false, fallbackToCli: true, reason: "python_bridge_unavailable" };
  }
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) {
    return { ok: false, fallbackToCli: false, error: "project_not_found" };
  }

  const outRel = packet?.targets?.outputPath || "";
  const outName = path.basename(outRel || (recipe.kind === "thumbnail" ? `${slug}-final.png` : `${slug}-final.mp4`));
  const outDir = path.join(projDir, quality === "preview" ? "preview" : "outputs");
  await mkdir(outDir, { recursive: true });
  const outputPath = path.join(outDir, outName);

  const aspect = recipe.aspect || packet?.brief?.aspect || (recipe.kind === "thumbnail" ? "16:9" : "9:16");
  const mood = recipe.mood || packet?.brief?.mood || "clean";
  const palette = MOOD_COLORS[mood] || MOOD_COLORS.clean;

  try {
    if (recipe.kind === "thumbnail") {
      const dims = THUMB_DIMS[aspect] || THUMB_DIMS["16:9"];
      const bgRel = String(recipe.sourcePath || "").trim();
      const bgAbs = bgRel ? resolveInside(projDir, bgRel) : null;
      const titleText = String(recipe.titleText || packet?.brief?.title || slug).slice(0, 64);
      const subText = String(recipe.subtitleText || "").slice(0, 72);
      const renderRes = unwrapBridge(
        await pythonBridge.call("media_create_thumbnail", {
          output_path: outputPath,
          width: dims.width,
          height: dims.height,
          background_image: bgAbs && existsSync(bgAbs) ? bgAbs : null,
          bg_color: palette.bg,
          title_text: titleText,
          subtitle_text: subText,
          accent_color: palette.accent,
        })
      );
      if (!renderRes?.ok) {
        return { ok: false, fallbackToCli: true, reason: renderRes?.error || "thumbnail_render_failed" };
      }
      const qa = unwrapBridge(
        await pythonBridge.call("vision_inspect_image_metrics", { image_path: outputPath })
      );
      return {
        ok: true,
        direct: true,
        kind: "thumbnail",
        outputPath,
        outputRel: path.relative(projDir, outputPath).split(path.sep).join("/"),
        render: renderRes,
        qa,
      };
    }

    if (recipe.kind === "reframe") {
      const srcRel = String(recipe.sourcePath || "").trim();
      const srcAbs = srcRel ? resolveInside(projDir, srcRel) : null;
      if (!srcAbs || !existsSync(srcAbs)) {
        return { ok: false, fallbackToCli: true, reason: "source_video_missing" };
      }
      const audioRel = String(recipe.audioPath || "").trim();
      const audioAbs = audioRel ? resolveInside(projDir, audioRel) : null;
      const dims = ASPECT_DIMS[aspect] || ASPECT_DIMS["9:16"];
      const startSec = Math.max(0, Number(recipe.startSec || 0));
      const targetLen = Number(recipe.targetLengthSec || 0);
      const clipSpec = { path: srcAbs, start_sec: startSec };
      if (targetLen > 0) clipSpec.duration_sec = targetLen;
      const renderRes = unwrapBridge(
        await pythonBridge.call("media_trim_concat_reframe", {
          clips: [clipSpec],
          output_path: outputPath,
          width: quality === "preview" ? Math.round(dims.width / 2) : dims.width,
          height: quality === "preview" ? Math.round(dims.height / 2) : dims.height,
          fps: quality === "preview" ? 24 : 30,
          audio_path: audioAbs && existsSync(audioAbs) ? audioAbs : null,
          quality,
          title_text: String(recipe.titleText || "").slice(0, 48),
        })
      );
      if (!renderRes?.ok) {
        return { ok: false, fallbackToCli: true, reason: renderRes?.error || "reframe_render_failed" };
      }
      const qa = unwrapBridge(
        await pythonBridge.call("vision_inspect_video_qc", {
          video_path: outputPath,
          expected_aspect: ASPECT_DIMS[aspect] ? aspect : null,
        })
      );
      return {
        ok: true,
        direct: true,
        kind: "reframe",
        outputPath,
        outputRel: path.relative(projDir, outputPath).split(path.sep).join("/"),
        render: renderRes,
        qa,
      };
    }

    // Recipes like reframe_caption / beat_cut with transcription/creative cuts fall back to CLI cleanly for now.
    return { ok: false, fallbackToCli: true, reason: `unsupported_direct_recipe:${recipe.kind}` };
  } catch (err) {
    return { ok: false, fallbackToCli: true, reason: err?.message || "fast_lane_exception" };
  }
}
