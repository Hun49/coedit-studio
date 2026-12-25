import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveInside } from "../envPath.mjs";
import { loadPresetCatalog, loadTemplateCatalog, resolveMotionTheme } from "./templateRegistry.mjs";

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

function injectTemplateSlotsHtml(htmlSource, slotsObj) {
  const safeJson = JSON.stringify(slotsObj).replaceAll("<", "\\u003c");
  const scriptPattern = /<script\b[^>]*\bid=["']coedit-slots["'][^>]*>[\s\S]*?<\/script>/i;
  if (scriptPattern.test(htmlSource)) {
    return htmlSource.replace(
      scriptPattern,
      `<script id="coedit-slots" type="application/json">${safeJson}</script>`
    );
  }
  return htmlSource;
}

export async function runFastLaneRecipe({
  coeditRoot,
  slug,
  packet,
  pythonBridge,
  quality = "final",
  onBeforeHeavyRender = null,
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

  const isStillKind = recipe.kind === "thumbnail" || recipe.kind === "html_banner";
  const outRel =
    quality === "preview"
      ? packet?.targets?.previewPath || packet?.targets?.outputPath || ""
      : packet?.targets?.outputPath || "";
  const fallbackExt = isStillKind ? ".png" : ".mp4";
  const fallbackSuffix = quality === "preview" ? "-preview" : "-final";
  const rawBaseName = path.basename(outRel || `${slug}${fallbackSuffix}${fallbackExt}`);
  const outName = rawBaseName.replace(/\.(?:png|jpg|jpeg|webp|mp4|mov|webm)$/i, "") + fallbackExt;
  const outDir = path.join(projDir, quality === "preview" ? "preview" : "outputs");
  const workingDir = path.join(projDir, "working");
  await mkdir(outDir, { recursive: true });
  await mkdir(workingDir, { recursive: true });
  const outputPath = path.join(outDir, outName);
  const stagedOutPath = path.join(workingDir, `.stage-${quality}-${outName}`);

  const aspect = recipe.aspect || packet?.brief?.aspect || (isStillKind ? "16:9" : "9:16");
  const mood = recipe.mood || packet?.brief?.mood || "clean";
  const palette = MOOD_COLORS[mood] || MOOD_COLORS.clean;

  try {
    if (recipe.kind === "html_motion" || recipe.kind === "html_banner") {
      if (typeof onBeforeHeavyRender === "function") {
        try {
          onBeforeHeavyRender();
        } catch {}
      }
      const catalog = loadTemplateCatalog({ coeditRoot });
      const presets = loadPresetCatalog({ coeditRoot });
      const tpl = catalog.templates.find((t) => t.id === recipe.templateId);
      if (!tpl || !existsSync(tpl.absFile)) {
        return { ok: false, fallbackToCli: true, reason: "template_not_found" };
      }
      const theme = resolveMotionTheme(presets, recipe.presetId || tpl.defaultPreset, mood);
      const slotData = {
        ...(recipe.slots && typeof recipe.slots === "object" ? recipe.slots : {}),
        bg: theme.bg,
        bg2: theme.bg2,
        surface: theme.surface,
        text: theme.text,
        muted: theme.muted,
        accent: theme.accent,
      };
      const stagedHtmlPath = path.join(workingDir, `${slug}-${tpl.id}.html`);
      const renderedHtml = injectTemplateSlotsHtml(readFileSync(tpl.absFile, "utf8"), slotData);
      await writeFile(stagedHtmlPath, renderedHtml, "utf8");

      const isMotion = recipe.kind === "html_motion";
      const dims = ASPECT_DIMS[tpl.aspect] || { width: tpl.width || 1080, height: tpl.height || 1920 };
      const reqWidth = isMotion && quality === "preview" ? Math.round(dims.width / 2) : (tpl.width || dims.width);
      const reqHeight = isMotion && quality === "preview" ? Math.round(dims.height / 2) : (tpl.height || dims.height);
      const renderRes = unwrapBridge(
        await pythonBridge.call(
          "genai_render_html_motion_frames",
          {
            html_path: stagedHtmlPath,
            output_path: stagedOutPath,
            width: reqWidth,
            height: reqHeight,
            fps: isMotion ? (quality === "preview" ? 24 : tpl.fps || 30) : 1,
            duration_sec: isMotion ? Number(recipe.durationSec || tpl.defaultDurationSec || 5) : 1.0,
            mode: isMotion ? "mp4" : "png_still",
            quality: quality === "preview" ? "preview" : "final",
          },
          { timeoutMs: isMotion ? 240_000 : 45_000 }
        )
      );
      if (!renderRes?.ok) {
        await rm(stagedOutPath, { force: true }).catch(() => {});
        return { ok: false, fallbackToCli: true, reason: renderRes?.error || "html_template_render_failed" };
      }
      const qa = unwrapBridge(
        await pythonBridge.call(
          isMotion ? "vision_inspect_video_qc" : "vision_inspect_image_metrics",
          isMotion
            ? { video_path: stagedOutPath, expected_aspect: ASPECT_DIMS[tpl.aspect] ? tpl.aspect : null }
            : { image_path: stagedOutPath },
          { timeoutMs: 60_000 }
        )
      );
      await rename(stagedOutPath, outputPath);
      return {
        ok: true,
        direct: true,
        kind: recipe.kind,
        templateId: tpl.id,
        presetId: theme.id,
        outputPath,
        outputRel: path.relative(projDir, outputPath).split(path.sep).join("/"),
        render: renderRes,
        qa,
      };
    }

    if (recipe.kind === "thumbnail") {
      const dims = THUMB_DIMS[aspect] || THUMB_DIMS["16:9"];
      const bgRel = String(recipe.sourcePath || "").trim();
      const bgAbs = bgRel ? resolveInside(projDir, bgRel) : null;
      const titleText = String(recipe.titleText || packet?.brief?.title || slug).slice(0, 64);
      const subText = String(recipe.subtitleText || "").slice(0, 72);
      const renderRes = unwrapBridge(
        await pythonBridge.call(
          "media_create_thumbnail",
          {
            output_path: stagedOutPath,
            width: dims.width,
            height: dims.height,
            background_image: bgAbs && existsSync(bgAbs) ? bgAbs : null,
            bg_color: palette.bg,
            title_text: titleText,
            subtitle_text: subText,
            accent_color: palette.accent,
          },
          { timeoutMs: 45_000 }
        )
      );
      if (!renderRes?.ok) {
        await rm(stagedOutPath, { force: true }).catch(() => {});
        return { ok: false, fallbackToCli: true, reason: renderRes?.error || "thumbnail_render_failed" };
      }
      const qa = unwrapBridge(
        await pythonBridge.call("vision_inspect_image_metrics", { image_path: stagedOutPath }, { timeoutMs: 30_000 })
      );
      await rename(stagedOutPath, outputPath);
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

    if (recipe.kind === "reframe" || recipe.kind === "reframe_caption") {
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
      const reframePath = recipe.captions ? path.join(workingDir, `${slug}-reframe-raw.mp4`) : stagedOutPath;
      const renderRes = unwrapBridge(
        await pythonBridge.call(
          "media_trim_concat_reframe",
          {
            clips: [clipSpec],
            output_path: reframePath,
            width: quality === "preview" ? Math.round(dims.width / 2) : dims.width,
            height: quality === "preview" ? Math.round(dims.height / 2) : dims.height,
            fps: quality === "preview" ? 24 : 30,
            audio_path: audioAbs && existsSync(audioAbs) ? audioAbs : null,
            quality,
            title_text: String(recipe.titleText || "").slice(0, 48),
          },
          { timeoutMs: 180_000 }
        )
      );
      if (!renderRes?.ok) {
        await rm(stagedOutPath, { force: true }).catch(() => {});
        return { ok: false, fallbackToCli: true, reason: renderRes?.error || "reframe_render_failed" };
      }
      let finalRenderRes = renderRes;
      if (recipe.captions) {
        const capRes = unwrapBridge(
          await pythonBridge.call(
            "media_apply_captions_and_look",
            {
              video_path: reframePath,
              output_path: stagedOutPath,
              quality,
            },
            { timeoutMs: 180_000 }
          )
        );
        if (!capRes?.ok) {
          await rm(stagedOutPath, { force: true }).catch(() => {});
          return { ok: false, fallbackToCli: true, reason: capRes?.error || "caption_render_failed" };
        }
        finalRenderRes = capRes;
      }
      const qa = unwrapBridge(
        await pythonBridge.call(
          "vision_inspect_video_qc",
          {
            video_path: stagedOutPath,
            expected_aspect: ASPECT_DIMS[aspect] ? aspect : null,
          },
          { timeoutMs: 60_000 }
        )
      );
      await rename(stagedOutPath, outputPath);
      return {
        ok: true,
        direct: true,
        kind: recipe.kind,
        outputPath,
        outputRel: path.relative(projDir, outputPath).split(path.sep).join("/"),
        render: finalRenderRes,
        qa,
      };
    }

    return { ok: false, fallbackToCli: true, reason: `unsupported_direct_recipe:${recipe.kind}` };
  } catch (err) {
    await rm(stagedOutPath, { force: true }).catch(() => {});
    return { ok: false, fallbackToCli: true, reason: err?.message || "fast_lane_exception" };
  }
}
