/**
 * Loads CoEdit presets (presets/defaults.json) and parametric templates (templates/catalog.json)
 * and matches user requests against starter templates cleanly.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function readJsonFirstExisting(relPath, roots) {
  for (const root of roots) {
    if (!root) continue;
    const candidate = path.join(root, relPath);
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      if (parsed && typeof parsed === "object") return { data: parsed, root };
    } catch {}
  }
  return { data: null, root: "" };
}

export function loadPresetCatalog({ coeditRoot = "", bundleRoot = MODULE_ROOT } = {}) {
  const { data } = readJsonFirstExisting("presets/defaults.json", [coeditRoot, bundleRoot]);
  return data || { captions: {}, color_looks: {}, audio_targets: {}, motion_themes: {}, banner_layouts: {} };
}

export function loadTemplateCatalog({ coeditRoot = "", bundleRoot = MODULE_ROOT } = {}) {
  const { data, root } = readJsonFirstExisting("templates/catalog.json", [coeditRoot, bundleRoot]);
  const templates = Array.isArray(data?.templates) ? data.templates : [];
  return {
    root: root || bundleRoot,
    templates: templates.map((t) => ({
      ...t,
      absFile: path.join(root || bundleRoot, String(t.file || "")),
    })),
  };
}

export function resolveMotionTheme(presets = {}, preferredId = "", mood = "clean") {
  const themes = presets?.motion_themes || {};
  if (preferredId && themes[preferredId]) {
    return { id: preferredId, ...themes[preferredId] };
  }
  const moodMap = {
    hype: "neon-launch",
    cinematic: "warm-gold",
    dark: "kinetic-dark",
    funny: "neon-launch",
    clean: "clean-editorial",
  };
  const fallbackId = moodMap[String(mood || "").toLowerCase()] || "kinetic-dark";
  const resolvedId = themes[fallbackId] ? fallbackId : Object.keys(themes)[0] || "kinetic-dark";
  return {
    id: resolvedId,
    ...(themes[resolvedId] || {
      bg: "#0A0E17",
      bg2: "#131C2E",
      surface: "rgba(255,255,255,0.06)",
      text: "#F8FAFC",
      muted: "#94A3B8",
      accent: "#38BDF8",
    }),
  };
}

export function matchStarterTemplate({
  prompt = "",
  workflowId = "",
  answers = {},
  media = [],
  catalog = { templates: [] },
  presets = {},
} = {}) {
  const text = String(prompt || "");
  const list = catalog?.templates || [];
  if (!list.length) return null;

  const hasVideo = (media || []).some((m) => m.kind === "video");
  const isHeavyCustom3d = /\b(illustration|clockwork|character|mascot|blender|3d scene|product shot|turntable|studio mcp|studiomcp|luau|machinima|custom svg|custom logo|custom animation|from scratch|kinetic spring|remotion|launch film|product launch video|screen recording|photoshop|after effects|premiere|bespoke|ai video|veo)\b/i.test(text);
  if (isHeavyCustom3d || hasVideo) return null;

  const aspect = answers?.aspect || "9:16";
  const wantsStillGraphic = /\b(banner|thumbnail|poster|flyer|social card|promo graphic|youtube art|cover)\b/i.test(text);
  const isBannerLike =
    wantsStillGraphic ||
    workflowId === "thumbnail_poster" ||
    answers?.lengthSec === 0 ||
    /\b(16:9|4:5|1:1)\b/i.test(text);

  let chosen = null;
  if (!wantsStillGraphic && (workflowId === "stickman" || /\b(stickman|stick figure|whiteboard animation|doodle)\b/i.test(text))) {
    chosen = list.find((t) => t.id === "stickman_story_9x16");
    if (chosen) {
      const wantPaper = /\b(paper|whiteboard|doodle|sketch|minimal)\b/i.test(text) || answers?.mood === "funny" || answers?.mood === "clean";
      const presetId = wantPaper ? "stickman-paper" : chosen.defaultPreset;
      const theme = resolveMotionTheme(presets, presetId, answers?.mood);
      return { template: chosen, presetId: theme.id, theme };
    }
  } else if (!wantsStillGraphic && (workflowId === "roblox" || /\b(roblox|r6|r15|obby)\b/i.test(text))) {
    chosen = list.find((t) => t.id === "roblox_story_9x16");
  } else if (isBannerLike) {
    chosen =
      /\b(youtube|banner|16:9)\b/i.test(text) || aspect === "16:9"
        ? list.find((t) => t.id === "youtube_banner_16x9")
        : list.find((t) => t.id === "promo_card_square_portrait");
  } else if (
    /\b(launch card|title card|promo card|stat|metric|chapter|checklist|listicle|takeaway|reel card|motion card|ad card)\b/i.test(text)
  ) {
    if (/\b(chapter|takeaway|steps?|tips?|reasons?|checklist)\b/i.test(text)) {
      chosen = list.find((t) => t.id === "chapter_reel_9x16");
    } else if (/\b(\d+%|\d+x|stat|metric|numbers?|results?|kpi)\b/i.test(text)) {
      chosen = list.find((t) => t.id === "stat_callout_9x16");
    } else {
      chosen = list.find((t) => t.id === "launch_card_9x16");
    }
  }
  if (!chosen) return null;

  const theme = resolveMotionTheme(presets, chosen.defaultPreset, answers?.mood);
  return {
    template: chosen,
    presetId: theme.id,
    theme,
  };
}
