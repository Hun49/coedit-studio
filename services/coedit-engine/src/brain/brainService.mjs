/**
 * CoEdit Brain 2.1 Model-First Service
 *
 * Bidirectional AI mediator between User <-> CoEdit Engine / CLI Agent:
 * 1. User -> Brain -> Agent: uses the Brain 2.1 LLM (local Qwen2.5-0.5B GGUF via llama-server,
 *    local Ollama, Gemini Flash, or one-shot CLI planner) against CoEdit's closed action & skill
 *    playbook to classify requests, ask clarifying follow-ups with interactive cards, plan
 *    structured briefs / tool_calls, and run safe direct MCP tool chains.
 * 2. During Execution: narrates live tool/step activity into cycling pulses + detailed reasoning.
 * 3. Agent -> Brain -> User: reads authoritative engine/disk JSON (post-checked by grounding guards)
 *    and composes plain-English summaries, next choices, interactive cards, or clear error guidance.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCoeditSecrets, resolveInside } from "../envPath.mjs";
import { writeJsonAtomic } from "../projectStore.mjs";
import { formatPreprocessedAssetsSummary } from "./mediaPreprocess.mjs";
import {
  loadPresetCatalog,
  loadTemplateCatalog,
  matchStarterTemplate,
  resolveMotionTheme,
} from "./templateRegistry.mjs";

const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const VALID_BRAIN_MODES = new Set(["auto", "local_llm", "gemini", "cli_planner"]);
export function normalizeBrainMode(raw = "auto") {
  const m = String(raw || "").trim().toLowerCase();
  if (m === "rules") return "auto";
  return VALID_BRAIN_MODES.has(m) ? m : "auto";
}
const FILE_PATH_RE =
  /(?:projects\/[A-Za-z0-9._/\-]+|\b[A-Za-z0-9_\-]+\.(?:mp4|mov|mkv|webm|png|jpg|jpeg|webp|gif|svg|wav|mp3|blend|psd|aep|fcpxml|otio)\b)/gi;
const CONSULT_PATH_OR_SYMBOL_RE =
  /(?:[A-Za-z0-9._\-]+\.(?:mp4|mov|mkv|webm|png|jpg|jpeg|webp|gif|svg|wav|mp3|blend|psd|aep|fcpxml|otio|mjs|js|cjs|ts|tsx|jsx|py|json|html|css)|`([^`]+)`|\b[a-z]+_[a-z0-9_]+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\(\))/gi;

const DEFAULT_PLAYBOOK_SCHEMA = {
  closed_actions: ["ask_user", "run_preset_recipe", "dispatch_agent", "steer_agent", "control_app", "handoff_raw"],
  workflows: ["ai_video", "video_edit", "motion_graphics", "animation_edit", "image_thumbnail", "three_d", "pc_app_control", "other"],
  reply_templates: ["success_preview", "success_final", "error_explain", "need_user_input", "custom"],
  skills: [],
  tools: [],
  playbook: {},
  task_schemas: {},
};

let cachedSchema = null;
export function loadBrainPlaybookSchema(bundleRoot = MODULE_ROOT) {
  if (cachedSchema && cachedSchema.skills?.length) return cachedSchema;
  for (const root of [bundleRoot, MODULE_ROOT]) {
    const p = path.join(root, "training", "brain2", "schema.json");
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      if (parsed && Array.isArray(parsed.closed_actions)) {
        cachedSchema = parsed;
        return cachedSchema;
      }
    } catch {}
  }
  return DEFAULT_PLAYBOOK_SCHEMA;
}

function extractJsonObject(text = "") {
  const raw = String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!raw) return null;
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(cleaned.slice(first, last + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function truncateWords(text = "", maxLen = 56) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.45 ? cut.slice(0, lastSpace) : cut).trim();
}

export function extractExplicitOverlayTitle(prompt = "") {
  const raw = String(prompt || "").trim();
  if (!raw) return "";
  const quoted = /["“”']([^"“”']{2,48})["“”']/.exec(raw);
  if (quoted && quoted[1].trim()) return quoted[1].trim();
  const explicitCue =
    /\b(?:with|add|showing|saying|titled?)\s+(?:a\s+)?(?:(?:bold|white|black|punchy|big|large|clean|minimal|top|bottom|centered|main|custom|title|headline|text|caption)\s+){0,5}(?:title(?:\s+text)?|headline|text|caption|tagline)\s*(?:saying|reading|:)?\s*(?!on\s+(?:a|the)\b|in\s+(?:a|the)\b|at\s+(?:a|the)\b|with\s+(?:a|the)\b|for\s+(?:a|the)\b|and\s+)([A-Za-z0-9][A-Z0-9a-z\s!&'+\-]{1,42}?)(?=(?:\s*(?:,|and\s+(?:polish|run|export|verify)|for\s+(?:reels|tiktok|shorts|youtube)|inside|on\s+|$)))/i.exec(
      raw
    );
  if (explicitCue && explicitCue[1].trim()) {
    return explicitCue[1].trim();
  }
  const suffixCaps = /\b(?:text|title|headline|tagline)\s+([A-Z0-9][A-Z0-9\s!&'+\-]{1,36})$/.exec(raw);
  if (suffixCaps && suffixCaps[1].trim()) {
    return suffixCaps[1].trim();
  }
  return "";
}

function resolveCatalogTemplateHit({
  templateId = "",
  prompt = "",
  workflowId = "",
  answers = {},
  media = [],
  catalog = { templates: [] },
  presets = {},
} = {}) {
  const rawId = String(templateId || "").trim();
  const list = catalog?.templates || [];
  let explicitTpl = rawId ? list.find((t) => t.id === rawId) : null;
  if (!explicitTpl && rawId) {
    const lowId = rawId.toLowerCase();
    explicitTpl =
      list.find((t) => String(t.label || "").toLowerCase() === lowId) ||
      (/\byoutube\b.*\b(thumb|thumbnail|banner)\b|\b16[:x]9\b.*\b(thumb|banner)\b/.test(lowId)
        ? list.find((t) => t.id === "youtube_banner_16x9")
        : /\bstickman\b/.test(lowId)
        ? list.find((t) => t.id === "stickman_story_9x16")
        : /\broblox\b/.test(lowId)
        ? list.find((t) => t.id === "roblox_story_9x16")
        : /\b(chapter|reel)\b/.test(lowId)
        ? list.find((t) => t.id === "chapter_reel_9x16")
        : /\b(stat|metric)\b/.test(lowId)
        ? list.find((t) => t.id === "stat_callout_9x16")
        : null);
  }
  if (explicitTpl) {
    const wantsStill = /\b(banner|thumbnail|poster|flyer|social card|promo graphic|youtube art|cover)\b/i.test(prompt);
    const wantsStickman = /\b(stickman|stick figure|whiteboard animation|doodle)\b/i.test(prompt);
    const wantsRoblox = /\b(roblox|obby|r6|r15)\b/i.test(prompt);
    const wantsVideo = /\b(9:16|short|shorts|reel|reels|tiktok|video|animation|story|trailer)\b/i.test(prompt);
    const domainMismatch =
      (wantsStickman && !wantsStill && explicitTpl.id !== "stickman_story_9x16") ||
      (wantsRoblox && !wantsStill && explicitTpl.id !== "roblox_story_9x16") ||
      (wantsVideo && !wantsStill && explicitTpl.kind === "html_banner");
    if (!domainMismatch) {
      return {
        template: explicitTpl,
        presetId: resolveMotionTheme(presets, explicitTpl.defaultPreset, answers?.mood).id,
      };
    }
  }
  return matchStarterTemplate({ prompt, workflowId, answers, media, catalog, presets });
}

function sanitizeGeneratedText(candidate, fallback, userGoal = "") {
  const clean = String(candidate || "").trim();
  if (!clean) return fallback;
  const promptHasNonAscii = /[^\x00-\x7F]/.test(String(userGoal || ""));
  if (!promptHasNonAscii && /[\u3000-\u9FFF\u0400-\u04FF\uAC00-\uD7AF]/.test(clean)) {
    return fallback;
  }
  return clean;
}

function extractThumbHeadline(prompt = "") {
  const explicit = extractExplicitOverlayTitle(prompt);
  if (explicit) return truncateWords(explicit, 40).toUpperCase();
  const clean = String(prompt || "").trim();
  const stripped = clean
    .replace(/^(?:please\s+)?(?:create|make|design|build|generate)\s+(?:(?:me\s+)?an|(?:me\s+)?a)?\s*/i, "")
    .replace(/\b\d{1,2}:\d{1,2}\b/g, " ")
    .replace(/\b(hype|cinematic|dark|clean|cool|awesome|epic|funny|viral|minimal|bold|modern|sleek|luxury|editorial|white|black)\b/gi, " ")
    .replace(/\b(youtube\s+channel\s+banner|youtube\s+thumbnail|yt\s+thumb|channel\s+banner|thumbnail|poster|banner|cover|text|headline|title|with|saying|vertical|horizontal)\b/gi, " ")
    .replace(/^\s*(about|for|of|with|that|showing)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return truncateWords(stripped || "FEATURED EDIT", 40).toUpperCase();
}

export function hydrateTemplateRecipe({
  prompt = "",
  workflowId = "",
  templateId = "",
  presetId = "",
  answers = {},
  media = [],
  coeditRoot = "",
  bundleRoot = MODULE_ROOT,
} = {}) {
  const presets = loadPresetCatalog({ coeditRoot, bundleRoot });
  const catalog = loadTemplateCatalog({ coeditRoot, bundleRoot });
  const hit = resolveCatalogTemplateHit({
    templateId,
    prompt,
    workflowId,
    answers,
    media,
    catalog,
    presets,
  });
  if (!hit) return { recipe: null, templateMeta: null };
  const tpl = hit.template;
  const resolvedPreset = resolveMotionTheme(presets, presetId || hit.presetId || tpl.defaultPreset, answers?.mood).id;
  const platform = String(answers?.platform || "tiktok");
  return {
    templateMeta: {
      templateId: tpl.id,
      templateLabel: tpl.label,
      presetId: resolvedPreset,
      aspect: tpl.aspect,
    },
    recipe: {
      kind: tpl.kind,
      templateId: tpl.id,
      presetId: resolvedPreset,
      aspect: tpl.aspect,
      durationSec: tpl.defaultDurationSec,
      slots: {
        headline: extractThumbHeadline(prompt),
        subheadline: truncateWords(prompt, 72),
        badge: platform.toUpperCase(),
        cta: tpl.kind === "html_motion" ? "WATCH NOW" : "",
      },
    },
  };
}

function buildPlanScaffold(
  intake,
  { instruction = "", currentPlan = null, coeditRoot = "", bundleRoot = MODULE_ROOT, templateId = "", presetId = "" } = {}
) {
  const prompt = String(intake?.prompt || currentPlan?.summary || "Creative edit").trim();
  const answers = intake?.answers || {};
  const lengthSec = Number(answers.lengthSec ?? 20);
  const isStill = lengthSec === 0 || intake?.workflowId === "thumbnail_poster" || intake?.workflowId === "image_thumbnail";
  const slug = intake?.slug || "project";
  const route = intake?.routeHint || (isStill ? "guided_direct" : "cli_agent");
  const hydrated = !intake?.recipe
    ? hydrateTemplateRecipe({
        prompt,
        workflowId: intake?.workflowId,
        templateId,
        presetId,
        answers,
        media: intake?.media || [],
        coeditRoot,
        bundleRoot,
      })
    : { recipe: intake.recipe, templateMeta: currentPlan?.templateMeta || null };

  const effectiveRoute = hydrated.recipe && route === "cli_agent" ? "guided_direct" : route;

  const baseRecipe = hydrated.recipe;
  const recipe =
    baseRecipe && baseRecipe.kind === "thumbnail" && !baseRecipe.titleText
      ? { ...baseRecipe, titleText: extractThumbHeadline(prompt) }
      : baseRecipe;

  const previewTarget = isStill ? `projects/${slug}/preview/${slug}-preview.png` : `projects/${slug}/preview/${slug}-preview.mp4`;
  const finalTarget = isStill ? `projects/${slug}/outputs/${slug}-final.png` : `projects/${slug}/outputs/${slug}-final.mp4`;
  const defaultSteps = [
    { id: "preview", title: `Render preview -> ${previewTarget}`, status: "pending" },
    { id: "final", title: `Render final -> ${finalTarget}`, status: "pending" },
    { id: "qa", title: "Run automatic CoEdit Vision QA", status: "pending" },
  ];

  return {
    version: 1,
    title: truncateWords(currentPlan?.title || prompt || slug, 56),
    hook: currentPlan?.hook && instruction ? currentPlan.hook : "",
    summary: instruction ? `${currentPlan?.summary || prompt} (${String(instruction).trim()})` : prompt,
    script: Array.isArray(currentPlan?.script) ? [...currentPlan.script] : [],
    steps: defaultSteps,
    route: effectiveRoute,
    workflowId: intake?.workflowId || "other",
    recipe,
    templateMeta: hydrated.templateMeta,
    toolCalls: [],
    updatedAtMs: Date.now(),
  };
}

const BLOCKED_PLAN_TOOLS = new Set([
  "record_user_consent",
  "install_official_bridge",
  "request_capability_install",
  "scaffold_and_register_mcp",
  "reset_project_for_revision",
  "acquire_ui_lock",
  "release_ui_lock",
  "run_ui_macro",
  "click_element",
  "type_text",
  "send_hotkey",
  "open_file_in_app",
]);

function sanitizeToolCalls(rawCalls, schema, slug = "", { coeditRoot = "", workflowId = "", userGoal = "", hasExecutableRecipe = false } = {}) {
  if (!Array.isArray(rawCalls)) return [];
  const validTools = new Set(schema?.tools || []);
  const sigs = schema?.tool_signatures || {};
  const wantCapcut = workflowId === "capcut_app" || /\bcapcut\b/i.test(userGoal);
  const wantBlender = workflowId === "three_d" || /\bblender\b/i.test(userGoal);
  const wantAdobe = workflowId === "adobe_app" || /\b(photoshop|after effects|premiere|illustrator)\b/i.test(userGoal);
  const wantResolve = workflowId === "resolve_app" || /\b(davinci|resolve)\b/i.test(userGoal);
  const pathKeys = new Set([
    "output_path",
    "output_png",
    "output_psd",
    "output_aep",
    "output_svg",
    "html_path",
    "save_blend_path",
    "subtitle_path",
    "video_path",
    "image_path",
    "audio_path",
    "media_path",
    "background_image",
  ]);
  const out = [];
  for (const call of rawCalls.slice(0, 5)) {
    if (!call || typeof call !== "object") continue;
    const name = String(call.name || "").trim();
    if (!name || BLOCKED_PLAN_TOOLS.has(name) || (validTools.size && !validTools.has(name))) continue;
    if (!wantCapcut && /(?:capcut|create_or_update_draft)/.test(name)) continue;
    if (!wantBlender && /blender|stage_and_render|stage_product|animate_camera/.test(name)) continue;
    if (!wantAdobe && /photoshop|after_effects|illustrator|extendscript|adobe/.test(name)) continue;
    if (!wantResolve && /resolve|import_and_build_timeline/.test(name)) continue;

    const rawArgs = call.args && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : {};
    const allowed = Array.isArray(sigs[name]) ? new Set(sigs[name]) : null;
    const cleanArgs = {};
    let unsafePath = false;
    for (const [k, v] of Object.entries(rawArgs)) {
      if (allowed && !allowed.has(k)) continue;
      if (pathKeys.has(k) && typeof v === "string" && v.trim()) {
        const clean = v.trim().replaceAll("\\", "/");
        if (clean.startsWith("/") || clean.split("/").includes("..")) {
          unsafePath = true;
          break;
        }
        if (slug && clean.startsWith("projects/") && !clean.startsWith(`projects/${slug}/`)) {
          unsafePath = true;
          break;
        }
        cleanArgs[k] = clean;
      } else {
        cleanArgs[k] = v;
      }
    }
    if (unsafePath) continue;

    if (name === "render_html_motion_frames") {
      const hp = String(cleanArgs.html_path || "");
      const htmlExists = Boolean(hp && coeditRoot && existsSync(path.join(coeditRoot, hp)));
      if (hasExecutableRecipe || !htmlExists) continue;
    }
    if (name === "inspect_image_metrics" && /\.(?:mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a)$/i.test(String(cleanArgs.image_path || ""))) {
      continue;
    }
    if (name === "inspect_video_qc" && /\.(?:html|htm|png|jpg|jpeg|webp)$/i.test(String(cleanArgs.video_path || ""))) {
      continue;
    }
    if (name === "trim_concat_and_reframe" && Array.isArray(cleanArgs.clips)) {
      cleanArgs.clips = cleanArgs.clips.map((c) => {
        if (!c || typeof c !== "object") return c;
        const nextC = { ...c };
        if (nextC.start !== undefined && nextC.start_sec === undefined) {
          nextC.start_sec = Math.max(0, Number(nextC.start) || 0);
          delete nextC.start;
        }
        if (nextC.end !== undefined && nextC.duration_sec === undefined) {
          const st = Number(nextC.start_sec || 0);
          const en = Number(nextC.end);
          if (Number.isFinite(en) && en > st) nextC.duration_sec = +(en - st).toFixed(3);
          delete nextC.end;
        }
        return nextC;
      });
    }
    out.push({ name, args: cleanArgs });
  }
  return out;
}

function normalizeBrainPlan(parsed, fallbackPlan, brainSource, schema = null, slug = "", { coeditRoot = "", bundleRoot = MODULE_ROOT } = {}) {
  if (!parsed || typeof parsed !== "object") return null;
  const userGoal = String(fallbackPlan?.summary || fallbackPlan?.title || "");
  const presets = loadPresetCatalog({ coeditRoot, bundleRoot });
  const catalog = loadTemplateCatalog({ coeditRoot, bundleRoot });
  const cleanScript = Array.isArray(parsed.script)
    ? parsed.script
        .map((x) => (typeof x === "string" ? x.trim() : String(x?.text || x?.title || "").trim()))
        .map((x) => sanitizeGeneratedText(x, "", userGoal))
        .filter(Boolean)
        .slice(0, 12)
    : fallbackPlan.script;
  const cleanSteps = Array.isArray(parsed.steps)
    ? parsed.steps
        .map((s, idx) =>
          typeof s === "string"
            ? { id: `step_${idx + 1}`, title: s.trim(), status: "pending" }
            : { id: String(s?.id || `step_${idx + 1}`), title: String(s?.title || "").trim(), status: "pending" }
        )
        .filter((s) => s.title && sanitizeGeneratedText(s.title, "", userGoal))
        .slice(0, 8)
    : fallbackPlan.steps;

  let mergedRecipe = fallbackPlan.recipe || null;
  if (parsed.recipe && typeof parsed.recipe === "object" && !Array.isArray(parsed.recipe)) {
    const allowedKinds = new Set(["html_motion", "html_banner", "thumbnail", "reframe", "reframe_caption", "beat_cut"]);
    const baseKind = fallbackPlan.recipe?.kind;
    const lockKind = baseKind && ["html_motion", "html_banner", "reframe", "reframe_caption", "beat_cut"].includes(baseKind);
    const nextKind = !lockKind && allowedKinds.has(parsed.recipe.kind) ? parsed.recipe.kind : baseKind || parsed.recipe.kind;

    let resolvedTplId = fallbackPlan.recipe?.templateId || "";
    if (parsed.recipe.templateId) {
      const hit = resolveCatalogTemplateHit({
        templateId: parsed.recipe.templateId,
        prompt: userGoal,
        workflowId: fallbackPlan.workflowId,
        catalog,
        presets,
      });
      if (hit?.template?.id && (!lockKind || hit.template.kind === baseKind)) {
        resolvedTplId = hit.template.id;
      }
    }
    const candidatePreset = String(parsed.recipe.presetId || "").trim();
    const isSpecialtyPreset = ["stickman-neon-3d", "stickman-paper", "roblox-blockbuster"].includes(fallbackPlan.recipe?.presetId || "");
    const userRequestedTheme = candidatePreset && new RegExp(candidatePreset.replace(/[-_]/g, "[-\\s_]*"), "i").test(userGoal);
    const resolvedPresetId =
      candidatePreset && presets?.motion_themes?.[candidatePreset] && (!isSpecialtyPreset || userRequestedTheme)
        ? candidatePreset
        : fallbackPlan.recipe?.presetId || parsed.recipe.presetId || "";

    const baseSlots = fallbackPlan.recipe?.slots && typeof fallbackPlan.recipe.slots === "object" ? fallbackPlan.recipe.slots : {};
    const parsedSlots = parsed.recipe.slots && typeof parsed.recipe.slots === "object" ? parsed.recipe.slots : {};
    const cleanSlots = { ...baseSlots };
    const goalTokens = new Set((userGoal.toLowerCase().match(/[a-z0-9]{3,}/g) || []));
    const hasExplicitUserCopy = Boolean(extractExplicitOverlayTitle(userGoal));
    const hasWordOverlap = (text) => {
      const toks = String(text || "").toLowerCase().match(/[a-z0-9]{3,}/g) || [];
      return toks.some((t) => goalTokens.has(t));
    };
    for (const [sk, sv] of Object.entries(parsedSlots)) {
      if (typeof sv !== "string") continue;
      const trimmed = sv.trim();
      if (!trimmed) continue;
      if (/^(?:captions_only|beat_sync|voiceover|keep|none|tiktok|youtube|shorts|reels|guided|express|clean|dark|hype|cinematic|funny|kinetic-dark|warm-gold|clean-editorial|neon-launch|stickman-paper|stickman-neon-3d|roblox-blockbuster)$/i.test(trimmed)) continue;
      if (/\b(?:animation tutorial|podcast episode|indie app milestone|lorem ipsum|captions needed|needs captions|quick edit|video edit|sticky v2|sticker v2|30-day transformation|5 mistakes|viral secret|secret lucky)\b/i.test(trimmed)) continue;
      const sanitized = sanitizeGeneratedText(trimmed, "", userGoal);
      if (!sanitized) continue;
      if ((sk === "headline" || sk === "subheadline") && baseSlots[sk] && /youtube thumbnail/i.test(userGoal) && sk === "headline") {
        continue;
      }
      if (
        brainSource === "local_llm" &&
        (sk === "headline" || sk === "subheadline") &&
        baseSlots[sk] &&
        !hasExplicitUserCopy &&
        !hasWordOverlap(sanitized)
      ) {
        continue;
      }
      cleanSlots[sk] = sanitized.slice(0, 80);
    }

    const baseAspect = fallbackPlan.recipe?.aspect || "";
    const parsedAspect = ["9:16", "16:9", "1:1", "4:5"].includes(parsed.recipe.aspect) ? parsed.recipe.aspect : "";
    mergedRecipe = {
      ...(fallbackPlan.recipe || {}),
      ...(nextKind ? { kind: nextKind } : {}),
      ...(resolvedTplId ? { templateId: resolvedTplId } : {}),
      ...(resolvedPresetId ? { presetId: resolvedPresetId } : {}),
      ...(baseAspect ? { aspect: baseAspect } : parsedAspect ? { aspect: parsedAspect } : {}),
      ...(Object.keys(cleanSlots).length ? { slots: cleanSlots } : {}),
    };
  }

  const hasExecutableRecipe = Boolean(
    mergedRecipe && ["html_motion", "html_banner", "reframe", "reframe_caption"].includes(mergedRecipe.kind)
  );
  const toolCalls = sanitizeToolCalls(parsed.tool_calls, schema, slug, {
    coeditRoot,
    workflowId: fallbackPlan.workflowId,
    userGoal,
    hasExecutableRecipe,
  });
  const rawRoute = ["direct", "guided_direct", "cli_agent"].includes(parsed.route)
    ? parsed.route
    : fallbackPlan.route;
  const externalAppWf = ["three_d", "blender", "capcut_app", "adobe_app", "resolve_app"].includes(fallbackPlan.workflowId);
  const allowedRoute =
    rawRoute === "cli_agent" && !externalAppWf && hasExecutableRecipe
      ? (fallbackPlan.route === "direct" ? "direct" : "guided_direct")
      : rawRoute === "cli_agent" && !toolCalls.length && fallbackPlan.recipe?.templateId &&
        ["html_motion", "html_banner"].includes(fallbackPlan.recipe?.kind)
      ? "guided_direct"
      : rawRoute;

  return {
    ...fallbackPlan,
    reasoning: sanitizeGeneratedText(typeof parsed.reasoning === "string" ? parsed.reasoning.trim().slice(0, 240) : "", fallbackPlan.reasoning || "", userGoal),
    title: sanitizeGeneratedText(String(parsed.title || "").trim().slice(0, 80), fallbackPlan.title, userGoal) || fallbackPlan.title,
    hook: sanitizeGeneratedText(String(parsed.hook || "").trim().slice(0, 240), fallbackPlan.hook, userGoal),
    summary: sanitizeGeneratedText(String(parsed.summary || "").trim().slice(0, 500), fallbackPlan.summary, userGoal) || fallbackPlan.summary,
    script: cleanScript.length ? cleanScript : fallbackPlan.script,
    steps: cleanSteps.length ? cleanSteps : fallbackPlan.steps,
    route: allowedRoute,
    recipe: mergedRecipe,
    toolCalls:
      mergedRecipe?.kind === "html_motion"
        ? []
        : toolCalls.length
        ? toolCalls
        : hasExecutableRecipe
        ? []
        : fallbackPlan.toolCalls || [],
    brainSource,
    updatedAtMs: Date.now(),
  };
}

function buildPlanPayload(intake, { instruction = "", currentPlan = null } = {}) {
  return JSON.stringify({
    task: "plan",
    input: {
      user_goal: instruction
        ? `${intake?.prompt || currentPlan?.title || "Creative project"} (${instruction})`
        : String(intake?.prompt || currentPlan?.summary || "Creative project"),
      slug: intake?.slug || "project",
      workflow: intake?.workflowId || "other",
      answers: intake?.answers || {},
      media: (intake?.media || []).slice(0, 6).map((m) => ({
        relPath: m.relPath || `inputs/${m.name}`,
        kind: m.kind || "other",
        ...(m.durationSec ? { durationSec: m.durationSec } : {}),
        ...(m.width ? { width: m.width, height: m.height } : {}),
      })),
    },
  });
}

async function callGeminiContent({
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  promptText = "",
  systemText = "",
  messages = null,
  expectJson = true,
  fetchFn = fetch,
  timeoutMs = 15_000,
  temperature = 0.25,
  maxOutputTokens = 900,
}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let sysText = systemText;
    let contents;
    if (Array.isArray(messages) && messages.length) {
      const nonSys = [];
      for (const m of messages) {
        if (!m || !m.content) continue;
        if (m.role === "system") {
          sysText = sysText ? `${sysText}\n${m.content}` : String(m.content);
        } else {
          nonSys.push({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: String(m.content) }] });
        }
      }
      contents = nonSys.length ? nonSys : [{ role: "user", parts: [{ text: String(promptText || "") }] }];
    } else {
      contents = [{ role: "user", parts: [{ text: promptText }] }];
    }
    const body = {
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens,
        ...(expectJson ? { responseMimeType: "application/json" } : {}),
      },
    };
    if (sysText) {
      body.systemInstruction = { parts: [{ text: sysText }] };
    }
    const resp = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(`gemini_http_${resp.status}:${errText.slice(0, 140)}`);
    }
    const data = await resp.json();
    const outText =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text || "")
        .join("")
        .trim() || "";
    if (!expectJson) {
      if (!outText) throw new Error("gemini_empty_reply");
      return outText;
    }
    const parsed = extractJsonObject(outText);
    if (!parsed) throw new Error("gemini_invalid_json");
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function runBrainInference({
  coeditRoot = "",
  task = "route",
  expectJson = true,
  systemText = "",
  userText = "",
  messages = null,
  jsonSchema = null,
  maxTokens = null,
  temperature = 0.25,
  brainMode = "auto",
  brainModel = DEFAULT_GEMINI_MODEL,
  localLlmModel = "",
  useOllama = false,
  localLlm = null,
  fetchFn = fetch,
  env = process.env,
  timeoutMs = 8500,
} = {}) {
  const mode = normalizeBrainMode(brainMode);

  // Enforce nullable interactive-card / template fields under strict GBNF json_schema decoding
  const strictJsonSchema =
    expectJson && jsonSchema && typeof jsonSchema === "object"
      ? task === "route"
        ? {
            ...jsonSchema,
            required: Array.from(new Set([...(jsonSchema.required || []), "card", "template_id", "preset_id"])),
          }
        : task === "reply"
        ? {
            ...jsonSchema,
            required: Array.from(new Set([...(jsonSchema.required || []), "next_card"])),
          }
        : jsonSchema
      : jsonSchema;

  const msgList =
    Array.isArray(messages) && messages.length
      ? messages
      : [
          ...(systemText ? [{ role: "system", content: systemText }] : []),
          { role: "user", content: userText },
        ];
  const tokenBudget =
    maxTokens ||
    (task === "plan" ? 560 : task === "route" ? 440 : task === "tool_call" ? 300 : task === "think" ? 220 : expectJson ? 300 : 180);

  // Tier 1: Embedded / Local Brain 2.1 (llama-server GGUF or opted-in Ollama)
  let localErr = "";
  const shouldTryLocal = Boolean(localLlm) && (mode === "local_llm" || mode === "auto");
  if (shouldTryLocal) {
    let st = typeof localLlm.getStatus === "function" ? localLlm.getStatus({ includeModels: true }) : {};
    if (useOllama && !st.ollamaDetected && typeof localLlm.probeOllama === "function") {
      await localLlm.probeOllama().catch(() => null);
      st = typeof localLlm.getStatus === "function" ? localLlm.getStatus({ includeModels: true }) : st;
    }
    const hasLocalCapability = Boolean(st.running || st.endpoint || (st.models && st.models.length > 0) || (useOllama && st.ollamaDetected));
    if (hasLocalCapability) {
      try {
        const res = expectJson
          ? await localLlm.chatCompletionJson({
              messages: msgList,
              jsonSchema: strictJsonSchema,
              maxTokens: tokenBudget,
              timeoutMs,
              modelId: localLlmModel || "",
              useOllama: Boolean(useOllama),
            })
          : await localLlm.chatCompletionText({
              messages: msgList,
              maxTokens: tokenBudget,
              temperature,
              timeoutMs,
              modelId: localLlmModel || "",
              useOllama: Boolean(useOllama),
            });
        if (expectJson ? Boolean(res?.ok && res.data) : Boolean(res?.ok && res.text)) {
          return {
            ok: true,
            ...(expectJson ? { data: res.data } : { text: res.text }),
            source: res.source || "local_llm",
            modelId: res.modelId || "",
            latencyMs: res.latencyMs,
          };
        }
        localErr = String(res?.error || "local_llm_failed");
      } catch (err) {
        localErr = err?.name === "AbortError" ? "local_llm_timeout" : String(err?.message || "local_llm_failed");
      }
      if (mode === "local_llm") {
        return { ok: false, source: "unavailable", error: localErr };
      }
    } else if (mode === "local_llm") {
      return { ok: false, source: "unavailable", error: "local_llm_not_installed" };
    }
  }

  // Tier 2: Gemini Flash if AI Studio key is configured
  const secrets = coeditRoot ? loadCoeditSecrets(coeditRoot) : {};
  const apiKey = String(env.GEMINI_API_KEY || secrets.GEMINI_API_KEY || "").trim();
  if ((mode === "gemini" || mode === "auto") && apiKey) {
    try {
      const out = await callGeminiContent({
        apiKey,
        model: brainModel || DEFAULT_GEMINI_MODEL,
        systemText,
        promptText: userText,
        messages: Array.isArray(messages) ? messages : null,
        expectJson,
        fetchFn,
        temperature: expectJson ? 0.25 : temperature,
        maxOutputTokens: Math.max(240, tokenBudget),
        timeoutMs: Math.max(timeoutMs, 15_000),
      });
      return {
        ok: true,
        ...(expectJson ? { data: out } : { text: out }),
        source: "gemini",
        modelId: brainModel || DEFAULT_GEMINI_MODEL,
      };
    } catch (err) {
      return {
        ok: false,
        source: "unavailable",
        error: err?.name === "AbortError" ? "gemini_timeout" : String(err?.message || "gemini_failed").slice(0, 140),
      };
    }
  }

  return {
    ok: false,
    source: "unavailable",
    error: localErr || (mode === "gemini" ? "gemini_key_missing" : "no_llm_configured"),
  };
}

async function runBrainJsonInference(opts = {}) {
  return runBrainInference({ ...opts, expectJson: true });
}

async function runBrainTextInference(opts = {}) {
  return runBrainInference({ ...opts, expectJson: false });
}

export async function planWithBrain({
  coeditRoot = "",
  bundleRoot = MODULE_ROOT,
  intake = null,
  instruction = "",
  currentPlan = null,
  templateId = "",
  presetId = "",
  brainMode = "auto",
  brainModel = DEFAULT_GEMINI_MODEL,
  localLlmModel = "",
  useOllama = false,
  localLlm = null,
  fetchFn = fetch,
  cliPlannerFn = null,
  env = process.env,
} = {}) {
  const mode = normalizeBrainMode(brainMode);
  const scaffold = buildPlanScaffold(intake, {
    instruction,
    currentPlan,
    coeditRoot,
    bundleRoot,
    templateId,
    presetId,
  });

  const schema = loadBrainPlaybookSchema(bundleRoot);
  if (mode === "cli_planner" && typeof cliPlannerFn === "function") {
    try {
      const rawOut = await cliPlannerFn(buildPlanPayload(intake, { instruction, currentPlan }));
      const parsed = typeof rawOut === "string" ? extractJsonObject(rawOut) : rawOut;
      const normalized = normalizeBrainPlan(parsed, scaffold, "cli_planner", schema, intake?.slug || "", { coeditRoot, bundleRoot });
      if (normalized) {
        return { ok: true, ...normalized, brainNote: "Planned via a single one-shot CLI turn." };
      }
    } catch (err) {
      return {
        ...scaffold,
        ok: false,
        unavailable: true,
        script: [],
        steps: [],
        toolCalls: [],
        brainSource: "unavailable",
        brainWarning: String(err?.message || "cli_planner_failed").slice(0, 140),
        brainNote: "One-shot CLI planner failed.",
      };
    }
  }

  const promptText = `<task:plan>\n${buildPlanPayload(intake, { instruction, currentPlan })}`;
  const inf = await runBrainJsonInference({
    coeditRoot,
    task: "plan",
    systemText: buildBrainSystemPrompt(schema, "plan"),
    userText: promptText,
    jsonSchema: schema.task_schemas?.plan || null,
    brainMode: mode,
    brainModel,
    localLlmModel,
    useOllama,
    localLlm,
    fetchFn,
    env,
    timeoutMs: 10000,
  });

  if (inf.ok && inf.data) {
    const normalized = normalizeBrainPlan(inf.data, scaffold, inf.source, schema, intake?.slug || "", { coeditRoot, bundleRoot });
    if (normalized) {
      const label =
        inf.source === "local_llm"
          ? `Planned locally with Brain 2.1 (${inf.modelId || "GGUF"}).`
          : inf.source === "ollama"
          ? `Planned via local Ollama (${inf.modelId}).`
          : `Planned with Gemini Flash (${brainModel || DEFAULT_GEMINI_MODEL}).`;
      return { ok: true, ...normalized, brainNote: label };
    }
  }

  return {
    ...scaffold,
    ok: false,
    unavailable: true,
    script: [],
    steps: [],
    toolCalls: [],
    brainSource: "unavailable",
    error: inf.error || "no_llm_configured",
    brainWarning: inf.error || "no_llm_configured",
    brainNote:
      mode === "gemini"
        ? "Gemini Flash unavailable — check your API key in Settings or switch to Local Brain 2.1."
        : "CoEdit Brain 2.1 model is not loaded — install or start Local Brain 2.1 in Settings.",
  };
}

export function applyDirectPlanEdits(currentPlan, edits = {}) {
  if (!currentPlan || typeof currentPlan !== "object") return null;
  const next = { ...currentPlan };
  if (typeof edits.title === "string") next.title = edits.title.trim().slice(0, 80) || next.title;
  if (typeof edits.hook === "string") next.hook = edits.hook.trim().slice(0, 240);
  if (typeof edits.summary === "string") next.summary = edits.summary.trim().slice(0, 500);
  if (Array.isArray(edits.script)) {
    next.script = edits.script
      .map((line) => String(line ?? "").trim())
      .filter(Boolean)
      .slice(0, 16);
  }
  if (edits.route && ["direct", "guided_direct", "cli_agent"].includes(edits.route)) {
    next.route = edits.route;
  }
  if (typeof edits.presetId === "string" && edits.presetId.trim() && next.recipe) {
    next.recipe = { ...next.recipe, presetId: edits.presetId.trim() };
    if (next.templateMeta) next.templateMeta = { ...next.templateMeta, presetId: edits.presetId.trim() };
  }
  next.editedByUser = true;
  next.updatedAtMs = Date.now();
  return next;
}

export function readBrainStateCard(coeditRoot, slug) {
  const emptyPrefs = {};
  if (!coeditRoot || !slug) {
    return { goal: null, locked: {}, locked_preferences: emptyPrefs, assets: [], open_question: null, recent_turns: [] };
  }
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir) return { goal: null, locked: {}, locked_preferences: emptyPrefs, assets: [], open_question: null, recent_turns: [] };
  const p = path.join(projDir, "brain_state.json");
  if (!existsSync(p)) {
    return { goal: null, locked: {}, locked_preferences: emptyPrefs, assets: [], open_question: null, recent_turns: [] };
  }
  try {
    const doc = JSON.parse(readFileSync(p, "utf8"));
    return {
      goal: doc?.goal || null,
      locked: doc?.locked && typeof doc.locked === "object" ? doc.locked : {},
      locked_preferences:
        doc?.locked_preferences && typeof doc.locked_preferences === "object" ? doc.locked_preferences : {},
      assets: Array.isArray(doc?.assets) ? doc.assets : [],
      open_question: doc?.open_question || null,
      recent_turns: Array.isArray(doc?.recent_turns) ? doc.recent_turns.slice(-3) : [],
    };
  } catch {
    return { goal: null, locked: {}, locked_preferences: emptyPrefs, assets: [], open_question: null, recent_turns: [] };
  }
}

export async function updateBrainStateCard(coeditRoot, slug, patch = {}) {
  if (!coeditRoot || !slug) return null;
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) return null;
  const cur = readBrainStateCard(coeditRoot, slug);
  const nextPrefs =
    patch.locked_preferences && typeof patch.locked_preferences === "object"
      ? { ...cur.locked_preferences, ...patch.locked_preferences }
      : cur.locked_preferences;
  const next = {
    goal: patch.goal !== undefined ? patch.goal : cur.goal,
    locked: patch.locked ? { ...cur.locked, ...patch.locked } : cur.locked,
    locked_preferences: nextPrefs,
    assets: Array.isArray(patch.assets) ? patch.assets.slice(0, 12) : cur.assets,
    open_question: patch.open_question !== undefined ? patch.open_question : cur.open_question,
    recent_turns: Array.isArray(cur.recent_turns) ? [...cur.recent_turns] : [],
    updatedAtMs: Date.now(),
  };
  if (patch.pushTurn) {
    next.recent_turns.push({
      user: String(patch.pushTurn.user || "").slice(0, 140),
      action: String(patch.pushTurn.action || ""),
      outcome: String(patch.pushTurn.outcome || "").slice(0, 120),
    });
    next.recent_turns = next.recent_turns.slice(-3);
  }
  await writeJsonAtomic(path.join(projDir, "brain_state.json"), next);
  return next;
}

export function buildBrainSystemPrompt(schema, task = "route") {
  if (task === "think") {
    return "You are CoEdit Brain 2.1. Return JSON {pulse, thinking_title, steps, why}. Use calm plain English. Never invent tools not listed.";
  }
  if (task === "reply") {
    return "You are CoEdit Brain 2.1. Read agent_json strictly. Write 1-3 calm plain-English sentences + next_choices/next_card. NEVER invent filenames or claim QA passed if qa.passed is false.";
  }
  if (task === "plan") {
    return "You are CoEdit Brain 2.1. Return valid JSON {reasoning, title, hook, summary, script, steps, route, recipe, tool_calls}. Plan concrete tool_calls inside projects/<slug>/ using valid CoEdit MCP tool args, preview quality before final, and Vision QA.";
  }
  if (task === "tool_call") {
    return "You are CoEdit Brain 2.1. Return valid JSON {reasoning, tool_call, done, status_hint}. Pick the next safe MCP tool with valid args inside projects/<slug>/. Never run desktop/app tools if consent is false; always run Vision QA before done=true.";
  }
  const actions = schema.closed_actions.join(", ");
  const workflows = schema.workflows.join(", ");
  const playbookLines = Object.entries(schema.playbook || {}).map(
    ([wf, cfg]) => `- ${wf}: skills=${(cfg.default_skills || []).join(",")} | tools=${(cfg.default_tools || []).join(",")}`
  );
  return [
    "You are CoEdit Brain 2.1. Return strictly valid JSON and nothing else.",
    "Task=route. Choose one closed action, infer implicit skills & tools from playbook, ask one clarify_question + choices + interactive card if ambiguous (agent_brief=''), otherwise fill template_id/preset_id if matching and write a concise agent_brief.",
    `Closed actions: ${actions}`,
    `Workflows: ${workflows}`,
    "Playbook:",
    ...playbookLines,
  ].join("\n");
}

function normalizeBrainCard(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return null;
  const title = String(card.title || "").trim().slice(0, 72);
  if (title.length < 2 || !Array.isArray(card.fields) || !card.fields.length) return null;
  const fields = [];
  for (const f of card.fields.slice(0, 3)) {
    if (!f || typeof f !== "object") continue;
    const kind = ["chips", "multi", "text"].includes(f.kind) ? f.kind : "chips";
    const opts = Array.isArray(f.options)
      ? f.options
          .map((o) =>
            o && typeof o === "object" && String(o.value || "").trim() && String(o.label || "").trim()
              ? { value: String(o.value).trim().slice(0, 40), label: String(o.label).trim().slice(0, 48) }
              : null
          )
          .filter(Boolean)
          .slice(0, 4)
      : [];
    if (kind !== "text" && opts.length < 2) continue;
    fields.push({
      id: String(f.id || `field_${fields.length + 1}`).trim().slice(0, 32),
      label: String(f.label || "Choose option").trim().slice(0, 64),
      kind,
      options: opts,
    });
  }
  return fields.length ? { title, fields } : null;
}

function defaultClarifyCardForPrompt(msg = "", workflow = "other") {
  if (workflow === "image_thumbnail" || /\b(thumb|banner|poster|cover|graphic|design)\b/i.test(msg)) {
    return {
      title: "Design Card Choices",
      fields: [
        {
          id: "format",
          label: "What format should we build?",
          kind: "chips",
          options: [
            { value: "thumbnail_16x9", label: "YouTube Thumbnail (16:9)" },
            { value: "banner_16x9", label: "Channel Banner (2560x1440)" },
            { value: "poster_4x5", label: "Promo Poster (4:5)" },
            { value: "carousel", label: "Multi-Slide Carousel" },
          ],
        },
        { id: "headline", label: "Main headline text (2-4 words)", kind: "text", options: [] },
      ],
    };
  }
  if (workflow === "three_d" || /\b(3d|blender|mesh|spin|turntable)\b/i.test(msg)) {
    return {
      title: "3D Studio Setup",
      fields: [
        {
          id: "move_type",
          label: "Camera motion",
          kind: "chips",
          options: [
            { value: "orbit", label: "360 Turntable Orbit" },
            { value: "push_in", label: "Smooth Push-In" },
            { value: "reveal", label: "Low-Angle Reveal" },
          ],
        },
        {
          id: "lighting",
          label: "Studio lighting",
          kind: "chips",
          options: [
            { value: "dark_rim", label: "Dark Rim Cyclorama" },
            { value: "white_minimal", label: "Clean White Studio" },
            { value: "warm_gold", label: "Warm Sunset Gold" },
          ],
        },
      ],
    };
  }
  return {
    title: "Quick Project Setup",
    fields: [
      {
        id: "platform",
        label: "Where is this going?",
        kind: "chips",
        options: [
          { value: "tiktok", label: "TikTok / Reels 9:16" },
          { value: "youtube", label: "YouTube 16:9" },
          { value: "square", label: "Square 1:1" },
          { value: "poster", label: "Thumbnail / Poster" },
        ],
      },
      {
        id: "audioMode",
        label: "Audio & captions",
        kind: "chips",
        options: [
          { value: "keep", label: "Keep clip sound" },
          { value: "beat_sync", label: "Music beat-sync" },
          { value: "voiceover", label: "AI voiceover" },
          { value: "captions_only", label: "Punchy captions" },
        ],
      },
    ],
  };
}

const CONVERSE_CLASSIFY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["mode"],
  properties: {
    mode: { type: "string", enum: ["chat", "consult_agent", "creative"] },
    needs_agent: { type: "boolean" },
  },
};

let cachedVisionDirectorNote = "";
function loadVisionDirectorGuidance(bundleRoot = MODULE_ROOT) {
  if (cachedVisionDirectorNote) return cachedVisionDirectorNote;
  for (const root of [bundleRoot, MODULE_ROOT]) {
    const p = path.join(root, ".agents", "skills", "coedit-vision-director", "SKILL.md");
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, "utf8");
      const lines = raw
        .split(/\r?\n/)
        .filter((l) => /non-technical|ask 3|platform|mood|story flow|plain-english|live steering/i.test(l))
        .map((l) => l.replace(/^[-*\s]+/, "").trim())
        .slice(0, 4);
      if (lines.length) {
        cachedVisionDirectorNote = lines.join(" ");
        return cachedVisionDirectorNote;
      }
    } catch {}
  }
  cachedVisionDirectorNote =
    "Use calm, warm plain language with zero jargon. Ask simple questions about platform, mood, story flow, sound, and software when clarifying creative ideas.";
  return cachedVisionDirectorNote;
}

export function isTrivialGreeting(text = "") {
  const clean = String(text || "").trim().toLowerCase().replace(/[!?.]+$/g, "");
  return /^(hey|hi|hello|yo|hiya|sup|whats up|what's up|good morning|good afternoon|good evening|hola|hey there|hi there)$/.test(clean);
}

function buildConversationMessages(detail = null, maxItems = 6) {
  const list = Array.isArray(detail?.messages) ? detail.messages : [];
  return list
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: truncateWords(String(m.brainSummary || m.content || "").trim(), 220),
    }))
    .filter((m) => m.content)
    .slice(-maxItems);
}

function combineRecentCreativeGoal(detail = null, userMsg = "") {
  const current = String(userMsg || "").trim();
  const prevUserMsgs = (Array.isArray(detail?.messages) ? detail.messages : [])
    .filter((m) => m && m.role === "user")
    .map((m) => String(m.content || "").trim())
    .filter((txt) => txt && !isTrivialGreeting(txt) && txt !== current)
    .slice(-2);
  if (!prevUserMsgs.length) return current;
  return `${current} (earlier context: ${prevUserMsgs.join(" · ")})`.slice(0, 360);
}

let cachedChatBank = null;
export function loadChatBank(bundleRoot = MODULE_ROOT) {
  if (cachedChatBank && bundleRoot === MODULE_ROOT) return cachedChatBank;
  for (const root of [bundleRoot, MODULE_ROOT]) {
    const p = path.join(root, "presets", "chat_bank.json");
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.categories) {
        if (root === MODULE_ROOT) cachedChatBank = parsed;
        return parsed;
      }
    } catch {}
  }
  return {
    version: 1,
    categories: {
      greeting: ["Hey! Good to see you — what are we creating or figuring out today?"],
      explore_open: ["Take your time — tell me where you'll post it or what mood you want."],
      suggest_format_ratio: ["Use 9:16 for TikTok/Reels/Shorts, 16:9 for YouTube, or 4:5 for feed cards."],
      suggest_style_templates: ["Starters: Kinetic Dark, Warm Gold, Neon Launch, or Clean Editorial."],
      clip_ingested_summary: ["Clip prepped with audio and scene cuts — want beat-sync or keep original sound?"],
      pivot_acknowledged: ["Got it — updated {changed_summary}. Want any more adjustments before building?"],
      consult_handoff_intro: ["Checking with your CLI agent…"],
      consult_relay_frame: ["Checked with your agent: {answer}"],
      ready_to_build_nudge: ["Current direction: {pref_summary}. Say build it whenever you're ready."],
    },
    word_bank: { transitions: ["Got it", "Sounds good"], confirm_cues: ["Say build it whenever ready."] },
  };
}

export function extractPreferencePatch(text = "", { bundleRoot = MODULE_ROOT, coeditRoot = "" } = {}) {
  const s = String(text || "").trim();
  if (!s) return {};
  const low = s.toLowerCase();
  const patch = {};

  if (/\b9\s*[:x]\s*16\b|\btiktok\b|\breels?\b|\byoutube shorts?\b|\bshorts\b|\bvertical\b/.test(low)) {
    patch.aspect = "9:16";
  } else if (/\b16\s*[:x]\s*9\b|\byoutube\b|\bwidescreen\b|\bbanner\b|\bthumbnail\b|\blandscape\b/.test(low)) {
    patch.aspect = "16:9";
  } else if (/\b4\s*[:x]\s*5\b|\bportrait\b/.test(low)) {
    patch.aspect = "4:5";
  } else if (/\b1\s*[:x]\s*1\b|\bsquare\b/.test(low)) {
    patch.aspect = "1:1";
  }

  if (/\btiktok\b/.test(low)) patch.platform = "tiktok";
  else if (/\breels?\b|\binstagram\b|\big\b/.test(low)) patch.platform = "instagram";
  else if (/\byoutube\b|\bshorts?\b/.test(low)) patch.platform = "youtube";

  if (/\bwarm[\s_-]*gold\b|\bgold(?:en)?\b/.test(low)) {
    patch.presetId = "warm-gold";
    patch.mood = "warm-gold";
  } else if (/\broblox[\s_-]*blockbuster\b/.test(low)) {
    patch.presetId = "roblox-blockbuster";
    patch.mood = "roblox-blockbuster";
  } else if (/\bstickman[\s_-]*paper\b|\b(?:whiteboard|paper|sketch)\b.*\bstick(?:man| figure)\b|\bstick(?:man| figure)\b.*\b(?:whiteboard|paper|sketch)\b/.test(low)) {
    patch.presetId = "stickman-paper";
    patch.mood = "stickman-paper";
  } else if (/\bstickman[\s_-]*neon[\s_-]*3d\b|\b3d\b.*\bstick(?:man| figure)\b/.test(low)) {
    patch.presetId = "stickman-neon-3d";
    patch.mood = "stickman-neon-3d";
  } else if (/\bkinetic[\s_-]*dark\b|\bdark\b|\bmoody\b|\bcinematic dark\b/.test(low)) {
    patch.presetId = "kinetic-dark";
    patch.mood = "kinetic-dark";
  } else if (/\bneon[\s_-]*launch\b|\bneon\b|\bcyber\b|\bhype\b/.test(low)) {
    patch.presetId = "neon-launch";
    patch.mood = "neon-launch";
  } else if (/\bclean[\s_-]*editorial\b|\beditorial\b|\bminimal\b|\blight theme\b/.test(low)) {
    patch.presetId = "clean-editorial";
    patch.mood = "clean-editorial";
  }

  if (/\b(remove|no|without|drop|disable|off|hide)\s+(?:auto[- ]?)?captions?\b|\bcaptions?\s*(?:off|removed?|none)\b/.test(low)) {
    patch.captionsKeep = false;
  } else if (/\b(keep|add|with|include|enable|on)\s+(?:auto[- ]?)?captions?\b/.test(low)) {
    patch.captionsKeep = true;
  }

  if (/\b(strip\s*(?:sound|audio)|no\s*sound|nosound|mute\s*(?:clip|audio)|remove\s*(?:original\s*)?audio)\b/.test(low)) {
    patch.audioMode = "beat_sync";
    patch.stripAudio = true;
  } else if (/\b(music\s*only|beat[\s_-]*sync)\b/.test(low)) {
    patch.audioMode = "beat_sync";
  } else if (/\b(keep\s*(?:original\s*)?(?:clip\s*)?(?:audio|sound|voice|dialogue)|original\s*(?:audio|sound))\b/.test(low)) {
    patch.audioMode = "keep";
    patch.stripAudio = false;
  } else if (/\b(voiceover|narration|tts)\b/.test(low)) {
    patch.audioMode = "voiceover";
  }

  const lenMatch = /\b(\d{1,3})\s*(?:s|sec|secs|seconds?)\b/.exec(low);
  if (lenMatch) {
    const secs = Number(lenMatch[1]);
    if (secs >= 3 && secs <= 180) patch.lengthSec = secs;
  }

  const catalog = loadTemplateCatalog(coeditRoot, bundleRoot);
  const explicitTpl = (catalog.templates || []).find((t) => t?.id && low.includes(t.id.toLowerCase()));
  if (explicitTpl) {
    patch.templateId = explicitTpl.id;
    if (!patch.aspect && explicitTpl.aspect) patch.aspect = explicitTpl.aspect;
    if (!patch.presetId && explicitTpl.defaultPreset) patch.presetId = explicitTpl.defaultPreset;
  }
  return patch;
}

function pickBankCategoriesForTurn(cleanMsg, { prefPatch = {}, mediaManifest = null, stateCard = null } = {}) {
  const low = String(cleanMsg || "").toLowerCase();
  const cats = [];
  if (isTrivialGreeting(cleanMsg)) cats.push("greeting");
  if (Object.keys(prefPatch).length > 0 && stateCard?.goal && /\b(actually|instead|switch|change|wait|nevermind|never mind|rather)\b/i.test(low)) {
    cats.push("pivot_acknowledged");
  }
  if (/\b(ratio|aspect|dimension|size|9:16|16:9|4:5|1:1|tiktok|reels|shorts|youtube)\b/i.test(low)) {
    cats.push("suggest_format_ratio");
  }
  if (/\b(template|preset|style|vibe|mood|theme|look)\b/i.test(low)) {
    cats.push("suggest_style_templates");
  }
  if (/\b(roblox|obby|r6|r15|studiomcp)\b/i.test(low)) {
    cats.push("suggest_roblox_story");
  }
  if (/\b(stickman|stick\s*figure|whiteboard|doodle)\b/i.test(low)) {
    cats.push("suggest_stickman_3d");
  }
  if (Array.isArray(mediaManifest?.items) && mediaManifest.items.length > 0) {
    cats.push("clip_ingested_summary");
  }
  if (!cats.length) cats.push("explore_open");
  if (Object.keys(stateCard?.locked_preferences || {}).length > 0 || Object.keys(prefPatch).length > 0) {
    cats.push("ready_to_build_nudge");
  }
  return [...new Set(cats)];
}

export async function converseWithBrain({
  coeditRoot = "",
  bundleRoot = MODULE_ROOT,
  slug = "",
  userMsg = "",
  detail = null,
  attachments = [],
  cardSelections = null,
  allowCards = false,
  brainConfig = {},
  localLlm = null,
  fetchFn = fetch,
  env = process.env,
} = {}) {
  const cleanMsg = String(userMsg || "").trim();
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
  const hasSelections = Boolean(cardSelections && typeof cardSelections === "object" && Object.keys(cardSelections).length > 0);
  const mediaCount = (detail?.files?.inputs?.length || 0) + (detail?.files?.preview?.length || 0) + (detail?.files?.outputs?.length || 0);
  const stateCardBefore = coeditRoot && slug ? readBrainStateCard(coeditRoot, slug) : { locked_preferences: {} };
  const prefPatch = extractPreferencePatch(cleanMsg, { bundleRoot, coeditRoot });
  const mergedPrefs = {
    ...(stateCardBefore?.locked_preferences || {}),
    ...(hasSelections ? cardSelections : {}),
    ...prefPatch,
  };
  const ingestSummary = formatPreprocessedAssetsSummary(detail?.mediaManifest, { includePromptHints: true });
  const bank = loadChatBank(bundleRoot);
  const catalog = loadTemplateCatalog(coeditRoot, bundleRoot);
  const presets = loadPresetCatalog(coeditRoot, bundleRoot);
  const history = buildConversationMessages(detail, 6);
  const historySnippet = history.length
    ? `\nRecent chat context:\n${history.slice(-4).map((m) => `${m.role === "assistant" ? "CoEdit" : "User"}: ${m.content}`).join("\n")}`
    : "";

  // Empty prompt with new file attachments -> warmly summarize what CoEdit just ingested in chat
  let cls = { ok: false, mode: "creative", needs_agent: false, source: "direct" };
  let preRouted = null;
  if (hasAttachments && !cleanMsg) {
    cls = { ok: true, mode: "chat", needs_agent: false, source: "ingest_chat" };
  } else if (!hasAttachments && !hasSelections) {
    const shortFollowup = cleanMsg.split(/\s+/).length <= 4 && !isTrivialGreeting(cleanMsg);
    const clsContext = shortFollowup && stateCardBefore?.goal ? `Context goal: ${stateCardBefore.goal}\n` : "";
    const clsMessages = [
      {
        role: "system",
        content: `<task:converse_classify>\nClassify the user message into chat, consult_agent, or creative.\n- creative: ANY request to create, build, make, design, generate, render, trim, edit, caption, or stage a video, short, reel, thumbnail, poster, clip, stickman, roblox, or 3D scene.\n- consult_agent: inspecting source code files, logs, crashes, git, or debugging engineering errors.\n- chat: greetings, asking what format/aspect ratio/templates/styles exist, or changing style preferences mid-chat.`,
      },
      { role: "user", content: "hey" },
      { role: "assistant", content: "{\"mode\":\"chat\"}" },
      { role: "user", content: "what styles or templates do we have for stickman?" },
      { role: "assistant", content: "{\"mode\":\"chat\"}" },
      { role: "user", content: "what aspect ratio should i use for tiktok?" },
      { role: "assistant", content: "{\"mode\":\"chat\"}" },
      { role: "user", content: "actually switch vibe to warm gold and remove captions" },
      { role: "assistant", content: "{\"mode\":\"chat\"}" },
      { role: "user", content: "check why services/coedit-engine/src/server.mjs returns 403 on OPTIONS" },
      { role: "assistant", content: "{\"mode\":\"consult_agent\"}" },
      { role: "user", content: "inspect my logs to see why export failed" },
      { role: "assistant", content: "{\"mode\":\"consult_agent\"}" },
      { role: "user", content: "Create an 8-beat viral 3D stickman story 9:16 Short with bold captions" },
      { role: "assistant", content: "{\"mode\":\"creative\"}" },
      { role: "user", content: "Create an 8-beat viral Roblox R6 story 9:16 Short with Studio staging" },
      { role: "assistant", content: "{\"mode\":\"creative\"}" },
      { role: "user", content: "Design a clean dark 16:9 YouTube thumbnail with text UX CHECK" },
      { role: "assistant", content: "{\"mode\":\"creative\"}" },
      { role: "user", content: "Trim this clip to 1s 9:16 vertical for TikTok keep audio" },
      { role: "assistant", content: "{\"mode\":\"creative\"}" },
      { role: "user", content: "Stage a 3D product shot in Blender with moody rim lighting" },
      { role: "assistant", content: "{\"mode\":\"creative\"}" },
      { role: "user", content: clsContext ? `${clsContext}${cleanMsg}` : cleanMsg },
    ];
    const inf = await runBrainJsonInference({
      coeditRoot,
      task: "converse_classify",
      messages: clsMessages,
      jsonSchema: CONVERSE_CLASSIFY_SCHEMA,
      maxTokens: 24,
      brainMode: brainConfig.brainMode || "auto",
      brainModel: brainConfig.brainModel || DEFAULT_GEMINI_MODEL,
      localLlmModel: brainConfig.localLlmModel || "",
      useOllama: Boolean(brainConfig.useOllama),
      localLlm,
      fetchFn,
      env,
      timeoutMs: 5000,
    });
    if (!inf.ok) {
      return {
        kind: "unavailable",
        source: "direct_handoff",
        brainUnavailable: true,
        error: inf.error || "no_llm_configured",
        decision: {
          action: "handoff_raw",
          workflow: "other",
          skills: [],
          tools: [],
          clarify_question: null,
          choices: [],
          card: null,
          templateId: null,
          presetId: null,
          agent_brief: cleanMsg,
        },
      };
    }
    if (inf.data && ["chat", "consult_agent", "creative"].includes(inf.data.mode)) {
      const needsAgent =
        typeof inf.data.needs_agent === "boolean" ? Boolean(inf.data.needs_agent) : inf.data.mode === "consult_agent";
      cls = { ok: true, mode: inf.data.mode, needs_agent: needsAgent, source: inf.source };
    }
  }

  // Disambiguate false-positive consult_agent on non-question creative requests using fine-tuned <task:route>
  const looksLikeCodeOrQuestion =
    cleanMsg.endsWith("?") ||
    /\b(?:log|logs|stack|traceback|stderr|console|error|crash|bug|git|package\.json|server\.mjs|audit|inspect)\b|\.[a-z]{1,4}\b/i.test(cleanMsg);
  if ((cls.needs_agent || cls.mode === "consult_agent") && !looksLikeCodeOrQuestion) {
    const combinedProbeGoal = combineRecentCreativeGoal(detail, cleanMsg);
    const routeCheck = await mediateUserTurn({
      coeditRoot,
      bundleRoot,
      slug,
      userMsg: combinedProbeGoal,
      detail,
      allowCards,
      brainConfig,
      localLlm,
      fetchFn,
      env,
    });
    if (
      routeCheck?.decision &&
      ["dispatch_agent", "run_preset_recipe"].includes(routeCheck.decision.action) &&
      routeCheck.decision.workflow &&
      routeCheck.decision.workflow !== "other"
    ) {
      cls = { ok: true, mode: "creative", needs_agent: false, source: routeCheck.source };
      preRouted = { kind: "creative", ...routeCheck, combinedGoal: combinedProbeGoal };
    }
  }

  // Path 1: Technical or deep design question -> consult the user's selected CLI agent & mediate answer back
  if (cls.needs_agent || cls.mode === "consult_agent") {
    const consultBrief = [
      history.length ? `Conversation context:\n${history.slice(-4).map((m) => `${m.role === "assistant" ? "CoEdit" : "User"}: ${m.content}`).join("\n")}` : "",
      Object.keys(mergedPrefs).length ? `Current user preferences: ${JSON.stringify(mergedPrefs)}` : "",
      ingestSummary ? `Preprocessed clips summary:\n${ingestSummary}` : "",
      `Question from user: ${cleanMsg}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (slug && coeditRoot) {
      await updateBrainStateCard(coeditRoot, slug, {
        goal: isTrivialGreeting(cleanMsg) ? stateCardBefore.goal : stateCardBefore.goal || truncateWords(cleanMsg, 100),
        ...(Object.keys(prefPatch).length ? { locked_preferences: prefPatch } : {}),
        open_question: null,
        pushTurn: { user: cleanMsg, action: "consult_agent", outcome: "middleman_consult" },
      }).catch(() => null);
    }
    return {
      kind: "consult_agent",
      source: cls.source,
      consultPrompt: consultBrief,
      userMsg: cleanMsg,
    };
  }

  // Path 2: Conversational chat / greeting / brainstorming / easy Q&A / preference pivots -> reply via Curated Bank
  if (cls.mode === "chat") {
    if (slug && coeditRoot && Object.keys(prefPatch).length > 0) {
      await updateBrainStateCard(coeditRoot, slug, {
        locked_preferences: prefPatch,
      }).catch(() => null);
    }
    const isGreet = isTrivialGreeting(cleanMsg);
    const visionGuidance = isGreet ? "" : ` (${loadVisionDirectorGuidance(bundleRoot)})`;
    const matchedCats = pickBankCategoriesForTurn(cleanMsg, {
      prefPatch,
      mediaManifest: detail?.mediaManifest,
      stateCard: stateCardBefore,
    });
    const bankSamples = matchedCats
      .flatMap((cat) => (Array.isArray(bank?.categories?.[cat]) ? bank.categories[cat].slice(0, 2) : []))
      .slice(0, 4);
    const themeLabels = Object.values(presets?.motion_themes || {})
      .map((t) => t?.label)
      .filter(Boolean);
    const templateLabels = (catalog?.templates || [])
      .map((t) => `${t.label || t.id} (${t.aspect})`)
      .slice(0, 5);
    const plainClipLines = !isGreet && Array.isArray(detail?.mediaManifest?.items)
      ? detail.mediaManifest.items.slice(0, 4).map((it) => {
          const bits = [];
          if (it.width && it.height) bits.push(`${it.width}x${it.height}`);
          if (Number(it.durationSec) > 0) bits.push(`${Number(it.durationSec).toFixed(1)}s`);
          if (it.hasAudio) bits.push(Number(it.bpm) > 0 ? `${Math.round(it.bpm)} BPM` : "audio ready");
          if (it.captionsStatus === "ready") bits.push("captions transcribed");
          return `- ${it.name || it.relPath}${bits.length ? ` (${bits.join(", ")})` : ""}`;
        })
      : [];
    const describePrefsPlain = (prefsObj = {}) => {
      const p = [];
      if (prefsObj.platform) p.push(prefsObj.platform);
      if (prefsObj.aspect) p.push(prefsObj.aspect);
      if (prefsObj.mood || prefsObj.presetId) p.push(String(prefsObj.mood || prefsObj.presetId).replace(/-/g, " "));
      if (prefsObj.templateId) p.push(String(prefsObj.templateId));
      if (prefsObj.audioMode) p.push(`audio: ${String(prefsObj.audioMode).replace(/_/g, " ")}`);
      if (prefsObj.captionsKeep === true) p.push("captions kept");
      else if (prefsObj.captionsKeep === false) p.push("captions off");
      if (prefsObj.lengthSec) p.push(`${prefsObj.lengthSec}s`);
      return p.join(", ");
    };
    const plainPrefsText = !isGreet ? describePrefsPlain(mergedPrefs) : "";
    const chatSys = [
      "You are CoEdit AI — CoEdit Studio's warm, helpful AI middleman.",
      `Reply naturally like ChatGPT or Gemini in 1-3 plain everyday sentences — adapt a starter from Reply Bank cleanly to match the user's words. Never mention internal tool names, snake_case identifiers, or robotic forms.${visionGuidance}`,
      bankSamples.length ? `Reply Bank Starters (${matchedCats.join(", ")}):\n${bankSamples.map((b) => `- ${b}`).join("\n")}` : "",
      !isGreet && themeLabels.length ? `Studio Themes: ${themeLabels.join(", ")} | Starter Templates: ${templateLabels.join("; ")}` : "",
      plainPrefsText ? `Saved Preferences So Far: ${plainPrefsText}` : "",
      plainClipLines.length ? `Uploaded Clip Facts:\n${plainClipLines.join("\n")}` : "",
      "If a question requires inspecting codebase files, logs, or deep creative/technical debugging you cannot verify here, reply ONLY with: [[CONSULT_AGENT]]",
    ]
      .filter(Boolean)
      .join("\n");
    const chatUserTurn =
      cleanMsg ||
      (hasAttachments
        ? `I just attached ${attachments.map((a) => a.name).filter(Boolean).join(", ") || "media clips"}.`
        : "hey");
    const chatMsgs = [
      { role: "system", content: chatSys },
      { role: "user", content: "hey" },
      { role: "assistant", content: "Hey! Good to see you — what are we creating or working on today?" },
      { role: "user", content: "any tips to make my reel hook stronger?" },
      { role: "assistant", content: "Lead with your strongest visual moment in the first 2 seconds and pair it with a bold 2-4 word headline instead of a slow intro. Want to brainstorm a few hooks together?" },
      { role: "user", content: "actually switch vibe to warm gold and remove captions for now" },
      { role: "assistant", content: "Got it — switched to Warm Gold with captions off. Want to adjust anything else before we map out a plan?" },
      ...history.slice(-4),
      { role: "user", content: chatUserTurn },
    ];
    const textInf = await runBrainTextInference({
      coeditRoot,
      task: "converse_chat",
      messages: chatMsgs,
      maxTokens: 135,
      temperature: 0.1,
      brainMode: brainConfig.brainMode || "auto",
      brainModel: brainConfig.brainModel || DEFAULT_GEMINI_MODEL,
      localLlmModel: brainConfig.localLlmModel || "",
      useOllama: Boolean(brainConfig.useOllama),
      localLlm,
      fetchFn,
      env,
      timeoutMs: 6500,
    });
    if (textInf.ok && textInf.text) {
      let cleanReply = textInf.text.trim();
      if (/\[\[CONSULT_AGENT\]\]/i.test(cleanReply)) {
        return {
          kind: "consult_agent",
          source: textInf.source,
          consultPrompt: cleanMsg,
          userMsg: cleanMsg,
        };
      }
      const leakedToolOrTrainingArtifact =
        /\b(?:inspect|render|create|extract|transcribe|apply|auto|trim|mix|stage|import|acquire|release|update|reset|check|probe|generate|start|wait)_[a-z0-9_]+\b/i.test(cleanReply) ||
        /\b(?:SECRET LUCKY|DROP READY|COEDIT_)\b/.test(cleanReply) ||
        /\b(?:composed|encoded|rendered|exported|transcribed and burned|saved final|low-sample|phase \d|inspecting codebase|midway preview|exporting a|project settings|re-render a fast preview)\b/i.test(cleanReply) ||
        /(?:outputs|preview|working)\/|\b540x\d{3}\b|\bqa passed\b|\bwait until\b/i.test(cleanReply) ||
        /^\s*\{/.test(cleanReply);
      if (leakedToolOrTrainingArtifact) {
        const changedPlain = describePrefsPlain(Object.keys(prefPatch).length ? prefPatch : mergedPrefs) || "your style notes";
        const allPlain = describePrefsPlain(mergedPrefs) || "your current direction";
        const tplCat = Object.keys(prefPatch).length > 0 ? "pivot_acknowledged" : matchedCats[0] || "explore_open";
        const starter =
          (Array.isArray(bank?.categories?.[tplCat]) && bank.categories[tplCat][0]) ||
          "Got it — updated {changed_summary}. Want to tweak anything else before we draft the plan?";
        const firstClip = Array.isArray(detail?.mediaManifest?.items) ? detail.mediaManifest.items[0] : null;
        cleanReply = starter
          .replace(/\{changed_summary\}/g, changedPlain)
          .replace(/\{pref_summary\}/g, allPlain)
          .replace(/\{clip_name\}/g, firstClip?.name || "your clip")
          .replace(/\{duration\}/g, firstClip?.durationSec ? `${Number(firstClip.durationSec).toFixed(1)}s` : "ready")
          .replace(/\{audio_note\}/g, firstClip?.hasAudio ? "audio extracted cleanly." : "video frames analyzed.")
          .replace(/\{captions_note\}/g, firstClip?.captionsStatus === "ready" ? "Captions are ready if you want them." : "");
      }
      if (slug && coeditRoot) {
        await updateBrainStateCard(coeditRoot, slug, {
          ...(isGreet ? {} : { goal: stateCardBefore.goal || truncateWords(chatUserTurn, 100) }),
          ...(Object.keys(prefPatch).length ? { locked_preferences: prefPatch } : {}),
          open_question: null,
          pushTurn: { user: chatUserTurn, action: "chat", outcome: "replied_in_chat" },
        }).catch(() => null);
      }
      return {
        kind: "chat",
        source: textInf.source,
        reply: cleanReply,
        preferences: mergedPrefs,
      };
    }
    if (hasAttachments && !cleanMsg) {
      return {
        kind: "unavailable",
        source: "direct_handoff",
        brainUnavailable: true,
        error: textInf.error || "no_llm_configured",
        decision: {
          action: "handoff_raw",
          workflow: "video_edit",
          skills: ["coedit-media-ffmpeg", "coedit-visual-qa"],
          tools: ["probe_media", "inspect_video_qc"],
          clarify_question: null,
          choices: [],
          card: null,
          templateId: null,
          presetId: null,
          agent_brief: "Inspect the attached media clips and propose a concrete edit plan.",
        },
      };
    }
  }

  // Path 3: Creative task / edit / vague project exploration -> trained Brain 2.1 <task:route>
  if (slug && coeditRoot && Object.keys(prefPatch).length > 0) {
    await updateBrainStateCard(coeditRoot, slug, {
      locked_preferences: prefPatch,
    }).catch(() => null);
  }
  const combinedGoal = preRouted?.combinedGoal || (isTrivialGreeting(cleanMsg) ? cleanMsg : combineRecentCreativeGoal(detail, cleanMsg));
  const routed =
    preRouted ||
    (await mediateUserTurn({
      coeditRoot,
      bundleRoot,
      slug,
      userMsg: combinedGoal,
      detail,
      allowCards,
      brainConfig,
      localLlm,
      fetchFn,
      env,
    }));
  return {
    kind: routed.decision?.action === "ask_user" ? "clarify" : "creative",
    ...routed,
    combinedGoal,
  };
}

export async function mediateUserTurn({
  coeditRoot = "",
  bundleRoot = MODULE_ROOT,
  slug = "",
  userMsg = "",
  detail = null,
  allowCards = false,
  brainConfig = {},
  localLlm = null,
  fetchFn = fetch,
  env = process.env,
} = {}) {
  const schema = loadBrainPlaybookSchema(bundleRoot);
  const stateCard = readBrainStateCard(coeditRoot, slug);

  const mediaSummary = [...(detail?.files?.inputs || []), ...(detail?.files?.preview || []), ...(detail?.files?.outputs || [])]
    .slice(0, 8)
    .map((f) => ({ relPath: f.relPath || `${f.bucket}/${f.name}`, kind: f.kind || "other" }));
  const ingestMeta = formatPreprocessedAssetsSummary(detail?.mediaManifest, { includePromptHints: false });

  const reqPayload = JSON.stringify({
    task: "route",
    input: {
      state_card: stateCard,
      media: mediaSummary,
      ...(ingestMeta ? { preprocessed_summary: ingestMeta } : {}),
      user_msg: String(userMsg || ""),
    },
  });

  const inf = await runBrainJsonInference({
    coeditRoot,
    task: "route",
    systemText: buildBrainSystemPrompt(schema, "route"),
    userText: `<task:route>\n${reqPayload}`,
    jsonSchema: schema.task_schemas?.route || null,
    brainMode: brainConfig.brainMode || "auto",
    brainModel: brainConfig.brainModel || DEFAULT_GEMINI_MODEL,
    localLlmModel: brainConfig.localLlmModel || "",
    useOllama: Boolean(brainConfig.useOllama),
    localLlm,
    fetchFn,
    env,
    timeoutMs: 8500,
  });

  if (!inf.ok || !inf.data || !schema.closed_actions.includes(inf.data.action)) {
    return {
      ok: true,
      source: "direct_handoff",
      brainUnavailable: true,
      error: inf.error || "no_llm_configured",
      decision: {
        action: "handoff_raw",
        workflow: stateCard?.locked?.workflow || "other",
        skills: [],
        tools: [],
        clarify_question: null,
        choices: [],
        card: null,
        templateId: null,
        presetId: null,
        agent_brief: String(userMsg || "").trim(),
      },
    };
  }

  const validSkills = new Set(schema.skills || []);
  const validTools = new Set(schema.tools || []);
  const raw = inf.data;
  let wf = schema.workflows.includes(raw.workflow) ? raw.workflow : stateCard?.locked?.workflow || "other";
  const wantsExplicitStill = /\b(thumbnail|poster|banner|flyer|cover|still image|graphic)\b/i.test(userMsg);
  const isStickmanGoal = !wantsExplicitStill && /\b(stickman|stick figure|whiteboard animation|doodle)\b/i.test(userMsg);
  const isRobloxGoal = !wantsExplicitStill && /\b(roblox|obby|r6|r15)\b/i.test(userMsg);
  const isMotionGoal = !wantsExplicitStill && /\b(9:16|short|shorts|reel|reels|tiktok|video|animation|story|trailer|clip)\b/i.test(userMsg);
  if ((isStickmanGoal || isRobloxGoal || isMotionGoal) && (wf === "image_thumbnail" || ((isStickmanGoal || isRobloxGoal) && wf === "three_d"))) {
    wf = isStickmanGoal || isRobloxGoal ? "animation_edit" : "video_edit";
  }
  const pb = schema.playbook?.[wf] || schema.playbook?.other || {};
  const modelSkills = Array.isArray(raw.skills)
    ? raw.skills.filter((s) => !validSkills.size || validSkills.has(s)).slice(0, 3)
    : [];
  const modelTools = Array.isArray(raw.tools)
    ? raw.tools.filter((t) => !validTools.size || validTools.has(t)).slice(0, 4)
    : [];
  const skills = isStickmanGoal
    ? ["coedit-stickman-studio", "coedit-directing-craft", "coedit-visual-qa"]
    : isRobloxGoal
    ? ["coedit-roblox-content", "coedit-directing-craft", "coedit-visual-qa"]
    : modelSkills.length
    ? modelSkills
    : (pb.default_skills || []).slice(0, 3);
  const tools = isStickmanGoal
    ? ["generate_speech_gemini", "render_html_motion_frames", "inspect_video_qc"]
    : isRobloxGoal
    ? ["generate_speech_gemini", "trim_concat_and_reframe", "inspect_video_qc"]
    : modelTools.length
    ? modelTools
    : (pb.default_tools || []).slice(0, 4);

  const isAsk = raw.action === "ask_user";
  const question = isAsk ? String(raw.clarify_question || "Tell me a bit more about what we're creating — like where it's going or the vibe you have in mind?").trim() : null;
  const choices = isAsk
    ? (Array.isArray(raw.choices) && raw.choices.length >= 2 ? raw.choices : ["Vertical Short (9:16)", "Widescreen (16:9)", "Thumbnail / Banner"]).slice(0, 4)
    : [];
  const card = isAsk && allowCards ? normalizeBrainCard(raw.card) || defaultClarifyCardForPrompt(userMsg, wf) : null;
  const brief = isAsk ? "" : String(raw.agent_brief || truncateWords(userMsg, 240)).trim().slice(0, 480);

  const rawTplId = String(raw.template_id || raw.templateId || "").trim() || null;
  const resolvedTplDecision = isStickmanGoal
    ? "stickman_story_9x16"
    : isRobloxGoal
    ? "roblox_story_9x16"
    : isMotionGoal && !wantsExplicitStill && rawTplId && /banner|promo_card/i.test(rawTplId)
    ? null
    : rawTplId;
  const decision = {
    action: raw.action,
    workflow: wf,
    skills,
    tools,
    clarify_question: question,
    choices,
    card,
    agent_brief: brief,
    templateId: resolvedTplDecision,
    presetId: raw.preset_id || raw.presetId || null,
    reason: typeof raw.reason === "string" ? raw.reason.trim().slice(0, 200) : "",
  };
  const source = inf.source;

  if (slug && coeditRoot) {
    await updateBrainStateCard(coeditRoot, slug, {
      goal: stateCard.goal || truncateWords(userMsg, 100),
      locked: { workflow: decision.workflow },
      open_question: decision.action === "ask_user" ? decision.clarify_question : null,
      pushTurn: { user: userMsg, action: decision.action, outcome: decision.workflow },
    }).catch(() => null);
  }

  return { ok: true, source, decision };
}

const THINK_PHRASES = [
  "Checking your files and workspace setup…",
  "Coordinating tools and rendering steps…",
  "Checking output frames and audio levels…",
  "Running final verification checks…",
];

export async function narrateLiveProgress({
  coeditRoot = "",
  bundleRoot = MODULE_ROOT,
  userGoal = "",
  workflowId = "other",
  skills = [],
  activeTools = [],
  elapsedSec = 0,
  tickIndex = 0,
  brainConfig = {},
  localLlm = null,
  fetchFn = fetch,
  env = process.env,
} = {}) {
  const schema = loadBrainPlaybookSchema(bundleRoot);
  const runningTool = [...(activeTools || [])].reverse().find((t) => String(t?.state || "").toLowerCase() === "active" || String(t?.state || "").toLowerCase() === "running");
  const toolNames = [...new Set((activeTools || []).map((t) => String(t?.name || "")).filter(Boolean))];
  const neutralStatus = {
    pulse: runningTool
      ? `Working through ${String(runningTool.name).replaceAll("_", " ")}…`
      : THINK_PHRASES[tickIndex % THINK_PHRASES.length],
    thinkingTitle: runningTool ? `Running ${String(runningTool.name).replaceAll("_", " ")}` : "Working on your request",
    steps: [
      `Goal: ${truncateWords(userGoal || "your creative request", 58)}`,
      ...(skills.length ? [`Skills: ${skills.slice(0, 3).join(", ")}`] : []),
      toolNames.length
        ? `Active tools: ${toolNames.slice(-3).join(", ")}`
        : "Coordinating engine tools",
    ],
    why: runningTool
      ? `Running ${runningTool.name} to advance this step cleanly.`
      : "Coordinating agent work toward preview and Vision QA.",
    source: "status",
  };

  const st = localLlm && typeof localLlm.getStatus === "function" ? localLlm.getStatus() : {};
  const pausedForRender = Boolean(st.pausedForRender);
  const mode = normalizeBrainMode(brainConfig.brainMode || "auto");
  const canTryModel = !pausedForRender && mode !== "cli_planner" && (Boolean(localLlm) || mode === "gemini");
  if (!canTryModel) return neutralStatus;

  const inf = await runBrainJsonInference({
    coeditRoot,
    task: "think",
    systemText: buildBrainSystemPrompt(schema, "think"),
    userText: `<task:think>\n${JSON.stringify({
      task: "think",
      input: { user_goal: userGoal, active_workflow: workflowId, selected_skills: skills, live_tools: activeTools.slice(-4), elapsed_s: elapsedSec },
    })}`,
    jsonSchema: schema.task_schemas?.think || null,
    brainMode: mode,
    brainModel: brainConfig.brainModel || DEFAULT_GEMINI_MODEL,
    localLlmModel: brainConfig.localLlmModel || "",
    useOllama: Boolean(brainConfig.useOllama),
    localLlm,
    fetchFn,
    env,
    timeoutMs: 3200,
  });

  if (inf.ok && inf.data && typeof inf.data.pulse === "string" && Array.isArray(inf.data.steps) && inf.data.steps.length) {
    return {
      pulse: String(inf.data.pulse).trim().slice(0, 72),
      thinkingTitle: String(inf.data.thinking_title || neutralStatus.thinkingTitle).trim().slice(0, 64),
      steps: inf.data.steps.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 5),
      why: String(inf.data.why || neutralStatus.why).trim().slice(0, 240),
      source: inf.source,
    };
  }
  return neutralStatus;
}

export function buildAuthoritativeAgentJson({ detail = null, status = "SUCCESS", errorDetail = "", tools = [] } = {}) {
  const slug = detail?.slug || "";
  const previews = (detail?.files?.preview || []).map((f) => f.relPath || `projects/${slug}/preview/${f.name}`);
  const outputs = (detail?.files?.outputs || []).map((f) => f.relPath || `projects/${slug}/outputs/${f.name}`);
  const qaVerified = Boolean(detail?.state?.qa_verified);
  const phase = String(detail?.state?.phase || "intake");
  const isErr = String(status).toUpperCase() === "ERROR" || Boolean(errorDetail);

  let derivedStatus = "working";
  let waitingOn = "none";
  if (isErr) {
    derivedStatus = "failed";
    waitingOn = "user_answer";
  } else if (outputs.length > 0 && qaVerified && phase === "delivered") {
    derivedStatus = "delivered";
  } else if (outputs.length > 0) {
    derivedStatus = "awaiting_qa";
  } else if (previews.length > 0) {
    derivedStatus = "preview_ready";
    waitingOn = detail?.state?.midway_preview_approved ? "none" : "preview_approval";
  } else {
    derivedStatus = "needs_input";
  }

  return {
    status: derivedStatus,
    job_type: detail?.intake?.workflowId || detail?.plan?.workflowId || "other",
    preview_files: previews,
    output_files: outputs,
    qa: {
      checked: qaVerified || phase === "delivered" || phase === "qa_pending",
      passed: qaVerified,
      warning: "",
    },
    waiting_on: waitingOn,
    error: {
      code: isErr ? "agent_error" : "",
      detail: isErr ? String(errorDetail || "").slice(0, 220) : "",
    },
    tools_count: Array.isArray(tools) ? tools.length : 0,
    next_actions:
      derivedStatus === "preview_ready"
        ? ["Approve & Render Final", "Tweak Draft", "Re-script & Redo"]
        : derivedStatus === "delivered"
        ? ["Open Output", "Make a New Version", "Tweak Style"]
        : isErr
        ? ["Retry Step", "Try Different Approach"]
        : [],
  };
}

export function enforceReplyGrounding(summaryText = "", agentJson = {}, replyTemplate = "") {
  const allowed = new Set();
  for (const listKey of ["preview_files", "output_files"]) {
    for (const p of agentJson[listKey] || []) {
      const clean = String(p || "").trim().toLowerCase();
      if (clean) {
        allowed.add(clean);
        allowed.add(path.basename(clean).toLowerCase());
      }
    }
  }
  const refs = (String(summaryText).match(FILE_PATH_RE) || []).map((r) => r.trim().toLowerCase());
  const ungrounded = refs.filter((r) => !allowed.has(r));
  const unresolvedTemplate = /\$\{[^}]+\}|\{\{[^{}]+\}\}/.test(String(summaryText));
  const qaFailed = Boolean(agentJson?.qa?.checked && !agentJson?.qa?.passed);
  const failed = agentJson?.status === "failed" || agentJson?.status === "blocked";
  const falseQa = (qaFailed || failed) && /\b(qa passed|verified ready|delivered cleanly|ready to publish)\b/i.test(summaryText);
  const templateMismatch =
    (failed && (replyTemplate === "success_final" || replyTemplate === "success_preview")) ||
    ((agentJson?.status === "preview_ready" || agentJson?.status === "delivered") && replyTemplate === "error_explain");
  return {
    grounded: ungrounded.length === 0 && !falseQa && !unresolvedTemplate && !templateMismatch,
    ungrounded,
    unresolvedTemplate,
    falseQa,
    templateMismatch,
  };
}

function deterministicPlainReply(agentJson, rawText = "", errDetail = "") {
  if (agentJson.status === "delivered" && agentJson.output_files.length) {
    return {
      replyTemplate: "success_final",
      summary: `Done — your finished file is ready at ${agentJson.output_files[0]} and passed quality checks.`,
      nextChoices: agentJson.next_actions,
      source: "grounding_fallback",
    };
  }
  if (agentJson.status === "preview_ready" && agentJson.preview_files.length) {
    return {
      replyTemplate: "success_preview",
      summary: `Your preview draft is ready at ${agentJson.preview_files[0]}. Look it over before running the full final render.`,
      nextChoices: agentJson.next_actions,
      source: "grounding_fallback",
    };
  }
  if (agentJson.status === "failed" || agentJson.status === "blocked" || errDetail) {
    const low = String(errDetail || agentJson.error?.detail || rawText || "").toLowerCase();
    let human = "Something interrupted this step before finishing. Try running it again or adjust what you asked for.";
    if (/vision_qa|low_contrast|luma|brightness|contrast|qa_failed/.test(low)) {
      human = "Visual checks flagged low contrast or dark framing on this draft. Brighten the colors or choose a lighter theme preset and retry.";
    } else if (/not found|enoent|missing/.test(low)) {
      human = "A required app or file couldn't be found on this computer. Check Settings or re-attach the missing file and retry.";
    } else if (/ffmpeg|codec|truncated|corrupt/.test(low)) {
      human = "The video encoder hit an issue with this clip format. Let's re-encode cleanly or adjust the export settings.";
    } else if (/auth|api key|401|403|rate|429/.test(low)) {
      human = "The AI service couldn't be reached cleanly (key limit or sign-in issue). Check your settings or try again in a moment.";
    } else if (/consent|permission/.test(low)) {
      human = "CoEdit paused because this desktop action needs your permission first. Approve it above to continue.";
    }
    return {
      replyTemplate: "error_explain",
      summary: human,
      nextChoices: agentJson.next_actions.length ? agentJson.next_actions : ["Retry", "Explain Error"],
      source: "grounding_fallback",
    };
  }
  const cleanRaw = truncateWords(String(rawText || "").replace(/[#*`]/g, " "), 240);
  return {
    replyTemplate: "custom",
    summary: cleanRaw || "Finished that step — check the files or reply with any adjustments you want.",
    nextChoices: [],
    source: "passthrough",
  };
}

export async function mediateAgentOutcome({
  coeditRoot = "",
  bundleRoot = MODULE_ROOT,
  userGoal = "",
  rawText = "",
  status = "SUCCESS",
  errDetail = "",
  tools = [],
  detail = null,
  turnKind = "build",
  brainConfig = {},
  localLlm = null,
  fetchFn = fetch,
  env = process.env,
} = {}) {
  const schema = loadBrainPlaybookSchema(bundleRoot);
  const agentJson = buildAuthoritativeAgentJson({ detail, status, errorDetail: errDetail, tools });
  const mode = normalizeBrainMode(brainConfig.brainMode || "auto");

  // Technical consultation answer from CLI agent -> relay clearly & conversationally in CoEdit AI's voice
  if (turnKind === "consult" && String(status).toUpperCase() !== "ERROR" && String(rawText || "").trim()) {
    const cleanAgentText = String(rawText || "").trim();
    if (mode !== "cli_planner") {
      const relayInf = await runBrainTextInference({
        coeditRoot,
        task: "converse_chat",
        systemText:
          "You are CoEdit AI relaying a technical answer checked by your CLI agent. Rewrite agent_findings into clear, friendly ChatGPT/Gemini-style prose. Keep file paths, symbols, commands, and facts strictly faithful to agent_findings and never invent paths or run results not present there.",
        userText: `User question: ${userGoal}\n\nAgent findings:\n${cleanAgentText.slice(0, 2200)}`,
        maxTokens: 220,
        temperature: 0.2,
        brainMode: mode,
        brainModel: brainConfig.brainModel || DEFAULT_GEMINI_MODEL,
        localLlmModel: brainConfig.localLlmModel || "",
        useOllama: Boolean(brainConfig.useOllama),
        localLlm,
        fetchFn,
        env,
        timeoutMs: 7500,
      });
      if (relayInf.ok && relayInf.text && relayInf.text.trim().length >= 8) {
        const candidate = relayInf.text.trim();
        const lowAllowed = `${userGoal}\n${cleanAgentText}`.toLowerCase();
        const items = [...candidate.matchAll(CONSULT_PATH_OR_SYMBOL_RE)]
          .map((m) => (m[1] || m[0] || "").replace(/\(\)$/, "").trim().toLowerCase())
          .filter(Boolean);
        const ungrounded = items.filter((item) => !lowAllowed.includes(item) && !lowAllowed.includes(path.basename(item)));
        if (ungrounded.length === 0) {
          return {
            replyTemplate: "custom",
            summary: candidate.slice(0, 700),
            nextChoices: [],
            nextCard: null,
            agentJson,
            rawContent: cleanAgentText,
            source: relayInf.source,
          };
        }
      }
    }
    return {
      replyTemplate: "custom",
      summary: cleanAgentText.slice(0, 1200),
      nextChoices: [],
      nextCard: null,
      agentJson,
      rawContent: cleanAgentText,
      source: "agent_passthrough",
    };
  }

  const safetyFallback = deterministicPlainReply(agentJson, rawText, errDetail);

  if (mode !== "cli_planner") {
    const inf = await runBrainJsonInference({
      coeditRoot,
      task: "reply",
      systemText: buildBrainSystemPrompt(schema, "reply"),
      userText: `<task:reply>\n${JSON.stringify({
        task: "reply",
        input: {
          user_goal: userGoal,
          agent_json: agentJson,
        },
      })}`,
      jsonSchema: schema.task_schemas?.reply || null,
      brainMode: mode,
      brainModel: brainConfig.brainModel || DEFAULT_GEMINI_MODEL,
      localLlmModel: brainConfig.localLlmModel || "",
      useOllama: Boolean(brainConfig.useOllama),
      localLlm,
      fetchFn,
      env,
      timeoutMs: 7000,
    });

    if (inf.ok && inf.data && typeof inf.data.summary === "string" && inf.data.summary.trim().length >= 8) {
      const candidateTpl = schema.reply_templates.includes(inf.data.reply_template)
        ? inf.data.reply_template
        : safetyFallback.replyTemplate;
      const check = enforceReplyGrounding(inf.data.summary, agentJson, candidateTpl);
      if (check.grounded) {
        return {
          replyTemplate: candidateTpl,
          summary: inf.data.summary.trim().slice(0, 320),
          nextChoices: Array.isArray(inf.data.next_choices)
            ? inf.data.next_choices.map((s) => String(s)).filter(Boolean).slice(0, 3)
            : safetyFallback.nextChoices,
          nextCard: normalizeBrainCard(inf.data.next_card),
          agentJson,
          rawContent: rawText,
          source: inf.source,
        };
      }
    }
  }

  return { ...safetyFallback, nextCard: null, agentJson, rawContent: rawText };
}

const DIRECT_SAFE_TOOLS = new Set([
  "probe_media",
  "trim_concat_and_reframe",
  "apply_captions_and_look",
  "analyze_audio_beats",
  "auto_cut_to_beats",
  "mix_audio_duck_normalize",
  "create_thumbnail_or_poster",
  "create_media_proxy",
  "extract_audio_from_media",
  "transcribe_captions",
  "export_timeline_interchange",
  "inspect_video_qc",
  "inspect_image_metrics",
  "inspect_audio_qc",
  "extract_contact_sheet",
  "extract_cut_frames",
  "render_audio_waveform_png",
  "genai_status",
  "generate_image_gemini",
  "generate_speech_gemini",
  "generate_video_gemini",
  "render_html_motion_frames",
  "batch_generate_assets",
  "start_video_jobs",
  "wait_for_video_jobs",
  "coedit_preflight_check",
  "discover_installed_apps",
  "check_task_requirements",
  "check_os_permissions",
  "get_project_state",
  "get_consent_status",
]);

function resolveProjectToolArgs(args, coeditRoot, slug) {
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir) return args;
  const out = {};
  const pathKeys = new Set([
    "output_path",
    "output_png",
    "output_audio_path",
    "strip_video_path",
    "html_path",
    "subtitle_path",
    "video_path",
    "image_path",
    "audio_path",
    "media_path",
    "background_image",
    "music_path",
    "contact_sheet_png",
    "cut_frames_png",
  ]);
  for (const [k, v] of Object.entries(args || {})) {
    if (k === "clips" && Array.isArray(v)) {
      out.clips = v.map((item) => {
        if (typeof item === "string") {
          const p = item.startsWith("projects/") ? resolveInside(coeditRoot, item) : resolveInside(projDir, item);
          return p || item;
        }
        if (item && typeof item === "object" && typeof item.path === "string") {
          const p = item.path.startsWith("projects/") ? resolveInside(coeditRoot, item.path) : resolveInside(projDir, item.path);
          return { ...item, path: p || item.path };
        }
        return item;
      });
      continue;
    }
    if (pathKeys.has(k) && typeof v === "string" && v.trim()) {
      const clean = v.trim().replaceAll("\\", "/");
      const abs = clean.startsWith("projects/") ? resolveInside(coeditRoot, clean) : resolveInside(projDir, clean);
      if (abs) {
        if (k === "output_path" || k === "output_png" || k === "output_audio_path" || k === "strip_video_path") {
          mkdirSync(path.dirname(abs), { recursive: true });
        }
        out[k] = abs;
      } else {
        out[k] = v;
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

export async function runBrainToolChain({
  coeditRoot,
  bundleRoot = MODULE_ROOT,
  slug,
  userGoal = "",
  plannedCalls = [],
  detail = null,
  brainConfig = {},
  localLlm = null,
  pythonBridge = null,
  fetchFn = fetch,
  env = process.env,
  onBeforeHeavyRender = null,
  onStep = null,
} = {}) {
  if (!pythonBridge || typeof pythonBridge.call !== "function") {
    return { ok: false, fallbackToCli: true, reason: "python_bridge_unavailable" };
  }
  const schema = loadBrainPlaybookSchema(bundleRoot);
  const cleanedPlan = sanitizeToolCalls(plannedCalls, schema, slug);
  if (cleanedPlan.length && cleanedPlan.some((c) => !DIRECT_SAFE_TOOLS.has(c.name))) {
    return { ok: false, fallbackToCli: true, reason: "requires_external_or_cli_tool" };
  }

  const trace = [];
  const priorResults = [];
  let outputRel = "";
  let qaResult = null;
  let calls = [...cleanedPlan];

  // If no explicit plan tool_calls were supplied, let Brain's <task:tool_call> drive up to 4 safe steps
  const dynamicLoop = calls.length === 0;
  const maxSteps = dynamicLoop ? 4 : calls.length;

  for (let stepIdx = 0; stepIdx < maxSteps; stepIdx += 1) {
    let nextCall = dynamicLoop ? null : calls[stepIdx];
    let statusHint = nextCall ? `Running ${nextCall.name.replaceAll("_", " ")}…` : "";

    if (dynamicLoop) {
      const payload = JSON.stringify({
        task: "tool_call",
        input: {
          user_goal: userGoal,
          slug,
          media: (detail?.files?.inputs || []).slice(0, 4).map((m) => ({ relPath: m.relPath || `inputs/${m.name}`, kind: m.kind })),
          consent: {},
          step_index: stepIdx,
          prior_results: priorResults.slice(-3),
        },
      });
      const inf = await runBrainJsonInference({
        coeditRoot,
        task: "tool_call",
        systemText: buildBrainSystemPrompt(schema, "tool_call"),
        userText: `<task:tool_call>\n${payload}`,
        jsonSchema: schema.task_schemas?.tool_call || null,
        brainMode: brainConfig.brainMode || "auto",
        brainModel: brainConfig.brainModel || DEFAULT_GEMINI_MODEL,
        localLlmModel: brainConfig.localLlmModel || "",
        useOllama: Boolean(brainConfig.useOllama),
        localLlm,
        fetchFn,
        env,
        timeoutMs: 7500,
      });
      if (!inf.ok || !inf.data) {
        return { ok: false, fallbackToCli: true, reason: "tool_call_inference_failed", trace };
      }
      if (inf.data.done) {
        break;
      }
      const valid = sanitizeToolCalls([inf.data.tool_call], schema, slug);
      if (!valid.length || !DIRECT_SAFE_TOOLS.has(valid[0].name)) {
        return { ok: false, fallbackToCli: true, reason: "tool_call_requires_cli", trace };
      }
      nextCall = valid[0];
      statusHint = String(inf.data.status_hint || `Running ${nextCall.name}…`);
    }

    if (!nextCall) break;
    if (typeof onStep === "function") {
      try {
        onStep({ stepIndex: stepIdx, tool: nextCall.name, statusHint });
      } catch {}
    }
    if (typeof onBeforeHeavyRender === "function" && /reframe|captions|beat|thumbnail|render|generate/.test(nextCall.name)) {
      try {
        onBeforeHeavyRender();
      } catch {}
    }

    const resolvedArgs = resolveProjectToolArgs(nextCall.args, coeditRoot, slug);
    const resp = await pythonBridge.call("tool_dispatch", { tool_name: nextCall.name, args: resolvedArgs }, { timeoutMs: 120_000 });
    const inner = resp?.result && typeof resp.result === "object" ? resp.result : resp;
    trace.push({ tool: nextCall.name, args: nextCall.args, ok: Boolean(inner?.ok !== false && !inner?.error), result: inner });
    priorResults.push({ tool: nextCall.name, ok: Boolean(inner?.ok !== false && !inner?.error), ...(inner?.output_path ? { output_path: nextCall.args.output_path || nextCall.args.output_png } : {}), ...(typeof inner?.passed === "boolean" ? { passed: inner.passed } : {}) });

    if (inner?.error || inner?.ok === false) {
      return { ok: false, fallbackToCli: true, reason: inner?.error || `${nextCall.name}_failed`, trace };
    }
    if (nextCall.args?.output_path || nextCall.args?.output_png) {
      const cand = String(nextCall.args.output_path || nextCall.args.output_png);
      if (cand.startsWith(`projects/${slug}/preview/`) || cand.startsWith(`projects/${slug}/outputs/`)) {
        outputRel = cand;
      }
    }
    if (nextCall.name === "inspect_video_qc" || nextCall.name === "inspect_image_metrics" || nextCall.name === "inspect_audio_qc") {
      qaResult = inner;
    }
  }

  if (!outputRel) {
    return { ok: false, fallbackToCli: true, reason: "no_media_output_produced", trace };
  }
  return {
    ok: true,
    direct: true,
    outputRel,
    qa: qaResult,
    trace,
  };
}
