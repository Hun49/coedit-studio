/**
 * CoEdit Brain 2.0 Service
 *
 * Bidirectional mediator between User <-> CoEdit Engine / CLI Agent:
 * 1. User -> Brain -> Agent: classifies everyday requests against CoEdit's closed action & skill playbook
 *    (local GGUF LLM -> Gemini Flash -> Playbook fallback), clears vague inputs via interactive choices,
 *    and sends clean structured briefs / preset recipes.
 * 2. During Execution: narrates live tool/step activity into cycling pulses + readable task explanations.
 * 3. Agent -> Brain -> User: reads authoritative engine/disk JSON (never trusting invented prose paths)
 *    and formats plain-English summaries or actionable error guidance.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCoeditSecrets, resolveInside } from "../envPath.mjs";
import { writeJsonAtomic } from "../projectStore.mjs";
import {
  loadPresetCatalog,
  loadTemplateCatalog,
  matchStarterTemplate,
  resolveMotionTheme,
} from "./templateRegistry.mjs";

const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const VALID_BRAIN_MODES = new Set(["auto", "local_llm", "gemini", "rules", "cli_planner"]);
const FILE_PATH_RE =
  /(?:projects\/[A-Za-z0-9._/\-]+|\b[A-Za-z0-9_\-]+\.(?:mp4|mov|mkv|webm|png|jpg|jpeg|webp|gif|svg|wav|mp3|blend|psd|aep|fcpxml|otio)\b)/gi;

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
    /\b(?:with|add|showing|saying|titled?)\s+(?:a\s+)?(?:(?:bold|white|black|punchy|big|large|clean|minimal|top|bottom|centered|main|custom|title|headline|text|caption)\s+){0,5}(?:title(?:\s+text)?|headline|text|caption|tagline)\s*(?:saying|reading|:)?\s*([A-Za-z0-9][A-Z0-9a-z\s!&'+\-]{1,42}?)(?=(?:\s*(?:,|and\s+polish|and\s+export|for\s+(?:reels|tiktok|shorts|youtube)|inside|on\s+|$)))/i.exec(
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

function extractThumbHeadline(prompt = "") {
  const explicit = extractExplicitOverlayTitle(prompt);
  if (explicit) return truncateWords(explicit, 40).toUpperCase();
  const clean = String(prompt || "").trim();
  const stripped = clean
    .replace(/^(please\s+)?(create|make|design|build|generate)\s+(a|an|me\s+a|me\s+an)?\s*/i, "")
    .replace(/\b\d{1,2}:\d{1,2}\b/g, " ")
    .replace(/\b(hype|cinematic|dark|clean|cool|awesome|epic|funny|viral|minimal|bold|modern|sleek|luxury|editorial|white|black)\b/gi, " ")
    .replace(/\b(youtube\s+channel\s+banner|youtube\s+thumbnail|yt\s+thumb|channel\s+banner|thumbnail|poster|banner|cover|text|headline|title|with|saying|vertical|horizontal)\b/gi, " ")
    .replace(/^\s*(about|for|of|with|that|showing)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return truncateWords(stripped || "FEATURED EDIT", 40).toUpperCase();
}

export function buildRulesPlan(intake, { instruction = "", currentPlan = null, coeditRoot = "", bundleRoot = MODULE_ROOT } = {}) {
  const prompt = String(intake?.prompt || currentPlan?.summary || "Creative edit").trim();
  const answers = intake?.answers || {};
  const platform = answers.platform || "tiktok";
  const aspect = answers.aspect || "9:16";
  const mood = answers.mood || "clean";
  const lengthSec = Number(answers.lengthSec ?? 20);
  const audioMode = answers.audioMode || "keep";
  const isStill = lengthSec === 0 || intake?.workflowId === "thumbnail_poster";
  const route = intake?.routeHint || (isStill ? "guided_direct" : "cli_agent");
  const slug = intake?.slug || "project";

  const hookBase = isStill
    ? mood === "hype" || mood === "dark"
      ? "Bold 2–4 word focal headline with strong contrast."
      : "Clean focal subject legible at small preview size."
    : mood === "hype"
    ? "Open with peak motion in the first 0.5s — zero slow intro."
    : mood === "cinematic"
    ? "Start with a quiet dramatic frame, then hit the reveal."
    : mood === "dark"
    ? "High-contrast dark opener with sharp focal typography."
    : mood === "funny"
    ? "Lead straight into the punchline frame before the title beat."
    : "Lead cleanly with the strongest subject inside frame.";

  const baseTitle = truncateWords(currentPlan?.title || prompt || slug, 56);
  const summary = instruction
    ? `${currentPlan?.summary || prompt} (Adjusted: ${String(instruction).trim()})`
    : `Create a ${mood} ${platform} ${isStill ? "visual" : `${lengthSec}s edit`} (${aspect}) using ${
        (intake?.media || []).length || "generated"
      } input(s)${isStill ? "" : ` with ${audioMode} audio`}.`;

  let script;
  if (Array.isArray(currentPlan?.script) && currentPlan.script.length && instruction) {
    script = [...currentPlan.script, `Adjustment: ${String(instruction).trim()}`];
  } else if (isStill) {
    script = [
      `Hero subject centered for ${aspect} framing (${mood} style)`,
      "Short bold 2–4 word focal headline with strong contrast",
      "Clean edge hierarchy legible at mobile preview size",
    ];
  } else if (lengthSec <= 6) {
    const mid = Math.max(1, Math.floor(lengthSec / 2));
    script = [
      `0–${mid}s Hook: ${hookBase}`,
      `${mid}–${lengthSec}s Core cut & clean ending inside ${aspect} safe zone (${audioMode === "beat_sync" ? "beat-synced" : mood})`,
    ];
  } else {
    const b1 = Math.max(1, Math.min(3, Math.floor(lengthSec * 0.2)));
    const b2 = Math.max(b1 + 1, Math.floor(lengthSec * 0.72));
    script = [
      `0–${b1}s Hook: ${hookBase}`,
      `${b1}–${b2}s Core build: tight cuts aligned to ${audioMode === "beat_sync" ? "audio beats" : "pacing"} (${mood})`,
      `${b2}–${lengthSec}s Payoff & clean ending inside ${aspect} safe zone`,
    ];
  }

  let baseRecipe = intake?.recipe || null;
  let templateMeta = currentPlan?.templateMeta || null;
  if (!baseRecipe) {
    const presets = loadPresetCatalog({ coeditRoot, bundleRoot });
    const catalog = loadTemplateCatalog({ coeditRoot, bundleRoot });
    const hit = matchStarterTemplate({
      prompt,
      workflowId: intake?.workflowId,
      answers,
      media: intake?.media || [],
      catalog,
      presets,
    });
    if (hit) {
      const headline = extractThumbHeadline(prompt);
      templateMeta = {
        templateId: hit.template.id,
        templateLabel: hit.template.label,
        presetId: hit.presetId,
        aspect: hit.template.aspect,
      };
      baseRecipe = {
        kind: hit.template.kind,
        templateId: hit.template.id,
        presetId: hit.presetId,
        aspect: hit.template.aspect,
        durationSec: hit.template.defaultDurationSec,
        slots: {
          headline,
          subheadline: truncateWords(prompt, 72),
          badge: platform.toUpperCase(),
          cta: hit.template.kind === "html_motion" ? "WATCH NOW" : "",
        },
      };
    }
  }

  const recipe =
    baseRecipe && baseRecipe.kind === "thumbnail" && !baseRecipe.titleText
      ? { ...baseRecipe, titleText: extractThumbHeadline(prompt) }
      : baseRecipe;

  const previewTarget = isStill ? `projects/${slug}/preview/${slug}-preview.png` : `projects/${slug}/preview/${slug}-preview.mp4`;
  const finalTarget = isStill ? `projects/${slug}/outputs/${slug}-final.png` : `projects/${slug}/outputs/${slug}-final.mp4`;
  const steps =
    route === "direct" || route === "guided_direct"
      ? [
          { id: "direct_render", title: `Run fast CoEdit recipe -> ${finalTarget}`, status: "pending" },
          { id: "qa", title: "Run automatic CoEdit Vision QA", status: "pending" },
        ]
      : [
          { id: "preview", title: `Render fast preview -> ${previewTarget}`, status: "pending" },
          { id: "approve", title: "Confirm preview with user", status: "pending" },
          { id: "final", title: `Render final -> ${finalTarget}`, status: "pending" },
          { id: "qa", title: "Run automatic CoEdit Vision QA", status: "pending" },
        ];

  return {
    version: 1,
    title: baseTitle,
    hook: currentPlan?.hook && instruction ? currentPlan.hook : hookBase,
    summary,
    script,
    steps,
    route,
    workflowId: intake?.workflowId || "short_form_default",
    recipe,
    templateMeta,
    brainSource: "rules",
    brainNote: instruction ? "Applied locally with built-in playbook." : "Built locally with built-in playbook.",
    updatedAtMs: Date.now(),
  };
}

function sanitizeToolCalls(rawCalls, schema, slug = "") {
  if (!Array.isArray(rawCalls)) return [];
  const validTools = new Set(schema?.tools || []);
  const sigs = schema?.tool_signatures || {};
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
    if (!name || (validTools.size && !validTools.has(name))) continue;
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
    if (!unsafePath) out.push({ name, args: cleanArgs });
  }
  return out;
}

function normalizeBrainPlan(parsed, fallbackPlan, brainSource, schema = null, slug = "") {
  if (!parsed || typeof parsed !== "object") return null;
  const cleanScript = Array.isArray(parsed.script)
    ? parsed.script.map((x) => (typeof x === "string" ? x.trim() : String(x?.text || x?.title || "").trim())).filter(Boolean).slice(0, 12)
    : fallbackPlan.script;
  const cleanSteps = Array.isArray(parsed.steps)
    ? parsed.steps
        .map((s, idx) =>
          typeof s === "string"
            ? { id: `step_${idx + 1}`, title: s.trim(), status: "pending" }
            : { id: String(s?.id || `step_${idx + 1}`), title: String(s?.title || "").trim(), status: "pending" }
        )
        .filter((s) => s.title)
        .slice(0, 8)
    : fallbackPlan.steps;
  const allowedRoute = ["direct", "guided_direct", "cli_agent"].includes(parsed.route)
    ? parsed.route
    : fallbackPlan.route;
  const toolCalls = sanitizeToolCalls(parsed.tool_calls, schema, slug);

  return {
    ...fallbackPlan,
    reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning.trim().slice(0, 240) : fallbackPlan.reasoning || "",
    title: String(parsed.title || fallbackPlan.title).trim().slice(0, 80),
    hook: String(parsed.hook || fallbackPlan.hook).trim().slice(0, 240),
    summary: String(parsed.summary || fallbackPlan.summary).trim().slice(0, 500),
    script: cleanScript.length ? cleanScript : fallbackPlan.script,
    steps: cleanSteps.length ? cleanSteps : fallbackPlan.steps,
    route: allowedRoute,
    recipe: parsed.recipe && typeof parsed.recipe === "object" ? { ...(fallbackPlan.recipe || {}), ...parsed.recipe } : fallbackPlan.recipe,
    toolCalls: toolCalls.length ? toolCalls : fallbackPlan.toolCalls || [],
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

async function callGeminiJson({
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  promptText,
  systemText = "",
  fetchFn = fetch,
  timeoutMs = 15_000,
  maxOutputTokens = 900,
}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const body = {
      contents: [{ role: "user", parts: [{ text: promptText }] }],
      generationConfig: {
        temperature: 0.25,
        maxOutputTokens,
        responseMimeType: "application/json",
      },
    };
    if (systemText) {
      body.systemInstruction = { parts: [{ text: systemText }] };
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
    const parsed = extractJsonObject(outText);
    if (!parsed) throw new Error("gemini_invalid_json");
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function runBrainJsonInference({
  coeditRoot = "",
  task = "route",
  systemText = "",
  userText = "",
  jsonSchema = null,
  brainMode = "auto",
  brainModel = DEFAULT_GEMINI_MODEL,
  localLlmModel = "",
  useOllama = false,
  localLlm = null,
  fetchFn = fetch,
  env = process.env,
  timeoutMs = 6000,
} = {}) {
  const mode = VALID_BRAIN_MODES.has(String(brainMode || "").toLowerCase())
    ? String(brainMode).toLowerCase()
    : "auto";
  if (mode === "rules") {
    return { ok: false, source: "rules", reason: "rules_mode" };
  }

  // Tier 1: Embedded / Local Brain 2.0 (llama-server GGUF or opted-in Ollama)
  const shouldTryLocal = Boolean(localLlm) && (mode === "local_llm" || mode === "auto");
  if (shouldTryLocal) {
    let st = typeof localLlm.getStatus === "function" ? localLlm.getStatus({ includeModels: true }) : {};
    if (useOllama && !st.ollamaDetected && typeof localLlm.probeOllama === "function") {
      await localLlm.probeOllama().catch(() => null);
      st = typeof localLlm.getStatus === "function" ? localLlm.getStatus({ includeModels: true }) : st;
    }
    const hasLocalCapability = Boolean(st.running || (st.models && st.models.length > 0) || (useOllama && st.ollamaDetected));
    if (hasLocalCapability) {
      try {
        const res = await localLlm.chatCompletionJson({
          messages: [
            ...(systemText ? [{ role: "system", content: systemText }] : []),
            { role: "user", content: userText },
          ],
          jsonSchema,
          maxTokens: task === "plan" ? 380 : task === "route" ? 320 : task === "think" ? 180 : 240,
          timeoutMs,
          modelId: localLlmModel || "",
          useOllama: Boolean(useOllama),
        });
        if (res?.ok && res.data) {
          return { ok: true, data: res.data, source: res.source || "local_llm", modelId: res.modelId || "", latencyMs: res.latencyMs };
        }
      } catch (err) {
        if (mode === "local_llm") {
          return { ok: false, source: "rules", error: err?.message || "local_llm_failed" };
        }
      }
    } else if (mode === "local_llm") {
      return { ok: false, source: "rules", error: "local_llm_not_installed" };
    }
  }

  // Tier 2: Gemini Flash if AI Studio key is configured
  const secrets = coeditRoot ? loadCoeditSecrets(coeditRoot) : {};
  const apiKey = String(env.GEMINI_API_KEY || secrets.GEMINI_API_KEY || "").trim();
  if ((mode === "gemini" || mode === "auto") && apiKey) {
    try {
      const parsed = await callGeminiJson({
        apiKey,
        model: brainModel || DEFAULT_GEMINI_MODEL,
        systemText,
        promptText: userText,
        fetchFn,
        timeoutMs: Math.max(timeoutMs, 15_000),
      });
      return { ok: true, data: parsed, source: "gemini", modelId: brainModel || DEFAULT_GEMINI_MODEL };
    } catch (err) {
      return {
        ok: false,
        source: "rules",
        error: err?.name === "AbortError" ? "gemini_timeout" : String(err?.message || "gemini_failed").slice(0, 140),
      };
    }
  }

  return { ok: false, source: "rules", error: mode === "gemini" ? "gemini_key_missing" : "no_llm_configured" };
}

export async function planWithBrain({
  coeditRoot = "",
  bundleRoot = MODULE_ROOT,
  intake = null,
  instruction = "",
  currentPlan = null,
  brainMode = "auto",
  brainModel = DEFAULT_GEMINI_MODEL,
  localLlmModel = "",
  useOllama = false,
  localLlm = null,
  fetchFn = fetch,
  cliPlannerFn = null,
  env = process.env,
} = {}) {
  const mode = VALID_BRAIN_MODES.has(String(brainMode || "").toLowerCase())
    ? String(brainMode).toLowerCase()
    : "auto";
  const fallback = buildRulesPlan(intake, { instruction, currentPlan, coeditRoot, bundleRoot });
  if (mode === "rules") return fallback;

  const schema = loadBrainPlaybookSchema(bundleRoot);
  if (mode === "cli_planner" && typeof cliPlannerFn === "function") {
    try {
      const rawOut = await cliPlannerFn(buildPlanPayload(intake, { instruction, currentPlan }));
      const parsed = typeof rawOut === "string" ? extractJsonObject(rawOut) : rawOut;
      const normalized = normalizeBrainPlan(parsed, fallback, "cli_planner", schema, intake?.slug || "");
      if (normalized) {
        return { ...normalized, brainNote: "Planned via a single one-shot CLI turn." };
      }
    } catch (err) {
      return {
        ...fallback,
        brainSource: "rules",
        brainWarning: String(err?.message || "cli_planner_failed").slice(0, 140),
        brainNote: "One-shot CLI planner unavailable — used built-in playbook instead.",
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
    timeoutMs: 6500,
  });

  if (inf.ok && inf.data) {
    const normalized = normalizeBrainPlan(inf.data, fallback, inf.source, schema, intake?.slug || "");
    if (normalized) {
      const label =
        inf.source === "local_llm"
          ? `Planned locally with Brain 2.1 (${inf.modelId || "GGUF"}).`
          : inf.source === "ollama"
          ? `Planned via local Ollama (${inf.modelId}).`
          : `Planned with Gemini Flash (${brainModel || DEFAULT_GEMINI_MODEL}).`;
      return { ...normalized, brainNote: label };
    }
  }

  if (inf.error && (mode === "gemini" || mode === "local_llm")) {
    return {
      ...fallback,
      brainSource: "rules",
      brainWarning: inf.error,
      brainNote:
        mode === "local_llm"
          ? "Local Brain 2.0 unavailable — used built-in playbook instead."
          : "Gemini Brain unavailable — fell back cleanly to built-in playbook.",
    };
  }
  return fallback;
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
  if (!coeditRoot || !slug) {
    return { goal: null, locked: {}, assets: [], open_question: null, recent_turns: [] };
  }
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir) return { goal: null, locked: {}, assets: [], open_question: null, recent_turns: [] };
  const p = path.join(projDir, "brain_state.json");
  if (!existsSync(p)) {
    return { goal: null, locked: {}, assets: [], open_question: null, recent_turns: [] };
  }
  try {
    const doc = JSON.parse(readFileSync(p, "utf8"));
    return {
      goal: doc?.goal || null,
      locked: doc?.locked && typeof doc.locked === "object" ? doc.locked : {},
      assets: Array.isArray(doc?.assets) ? doc.assets : [],
      open_question: doc?.open_question || null,
      recent_turns: Array.isArray(doc?.recent_turns) ? doc.recent_turns.slice(-3) : [],
    };
  } catch {
    return { goal: null, locked: {}, assets: [], open_question: null, recent_turns: [] };
  }
}

export async function updateBrainStateCard(coeditRoot, slug, patch = {}) {
  if (!coeditRoot || !slug) return null;
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir || !existsSync(projDir)) return null;
  const cur = readBrainStateCard(coeditRoot, slug);
  const next = {
    goal: patch.goal !== undefined ? patch.goal : cur.goal,
    locked: patch.locked ? { ...cur.locked, ...patch.locked } : cur.locked,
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

function heuristicRouteTurn({ userMsg, stateCard, detail, schema, presets, catalog }) {
  const msg = String(userMsg || "").trim();
  const hasInputs = Boolean((detail?.files?.inputs || []).length);
  const hasOutputs = Boolean((detail?.files?.outputs || []).length || (detail?.files?.preview || []).length);
  const workflowMap = [
    ["three_d", /\b(3d|blender|turntable|cyclorama|mesh)\b/i],
    ["animation_edit", /\b(stickman|stick figure|roblox|obby|doodle)\b/i],
    ["pc_app_control", /\b(capcut|premiere|photoshop|after effects|illustrator|resolve|davinci)\b/i],
    ["image_thumbnail", /\b(thumbnail|banner|poster|cover|flyer|graphic)\b/i],
    ["motion_graphics", /\b(motion graphic|launch card|remotion|kinetic|logo sting|stat|chapter|promo)\b/i],
    ["ai_video", /\b(veo|ai video|generate video|voiceover|narrate)\b/i],
    ["video_edit", /\b(tiktok|reel|short|shorts|clip|trim|cut|caption|subtitle|reframe|9:16|16:9|video|edit)\b/i],
  ];
  let workflow = "other";
  for (const [id, re] of workflowMap) {
    if (re.test(msg)) {
      workflow = id;
      break;
    }
  }
  const pb = schema.playbook?.[workflow] || schema.playbook?.other || {};
  const skills = (pb.default_skills || ["coedit-vision-director", "coedit-visual-qa"]).slice(0, 3);
  const tools = (pb.default_tools || ["coedit_preflight_check"]).slice(0, 4);

  const isVeryVague =
    !stateCard?.open_question &&
    msg.split(/\s+/).length <= 7 &&
    workflow === "other" &&
    !/\b(script|csv|ffmpeg|command|code|fix|debug|export)\b/i.test(msg);
  if (isVeryVague) {
    return {
      action: "ask_user",
      workflow: "other",
      skills: ["coedit-vision-director"],
      tools: ["coedit_preflight_check"],
      clarify_question: "Are we making a vertical short video (9:16), a widescreen video, or a banner/thumbnail?",
      choices: ["Vertical Short (9:16)", "Widescreen Video (16:9)", "Thumbnail / Banner", "Motion Launch Card"],
      card: defaultClarifyCardForPrompt(msg, workflow),
      agent_brief: "",
    };
  }

  const aspect = /\b(16:9|youtube|banner|landscape|thumbnail)\b/i.test(msg)
    ? "16:9"
    : /\b(1:1|square)\b/i.test(msg)
    ? "1:1"
    : /\b(4:5|poster)\b/i.test(msg)
    ? "4:5"
    : "9:16";

  const tplMatch = matchStarterTemplate({
    prompt: msg,
    workflowId: workflow === "image_thumbnail" ? "thumbnail_poster" : workflow === "motion_graphics" ? "motion_launch" : "",
    answers: { aspect, mood: stateCard?.locked?.mood || "clean" },
    media: detail?.files?.inputs || [],
    catalog,
    presets,
  });

  if (hasOutputs && /\b(darker|brighter|gold|blue|shorter|longer|punchier|change|tweak|redo|fix text|caption)\b/i.test(msg)) {
    return {
      action: "steer_agent",
      workflow: workflow === "other" ? stateCard?.locked?.workflow || "video_edit" : workflow,
      skills,
      tools,
      clarify_question: null,
      choices: [],
      agent_brief: `Apply user adjustment safely inside working/ (${aspect} target framing): ${msg}`,
    };
  }

  if (workflow === "pc_app_control") {
    return {
      action: "control_app",
      workflow,
      skills,
      tools,
      clarify_question: null,
      choices: [],
      agent_brief: `Verify consent and app readiness before executing desktop action: ${msg}`,
    };
  }

  if (tplMatch) {
    return {
      action: "run_preset_recipe",
      workflow,
      skills,
      tools,
      clarify_question: null,
      choices: [],
      templateId: tplMatch.template.id,
      presetId: tplMatch.presetId,
      agent_brief: `Populate template '${tplMatch.template.id}' with preset '${tplMatch.presetId}' (${aspect}) from prompt: ${truncateWords(msg, 180)}`,
    };
  }

  if (workflow === "other" && !hasInputs) {
    return {
      action: "handoff_raw",
      workflow: "other",
      skills,
      tools,
      clarify_question: null,
      choices: [],
      agent_brief: `Pass request directly to agent cleanly: ${msg}`,
    };
  }

  return {
    action: "dispatch_agent",
    workflow,
    skills,
    tools,
    clarify_question: null,
    choices: [],
    agent_brief: `Workflow=${workflow}, aspect=${aspect}${hasInputs ? ", using uploaded inputs/" : ""}. Use inferred skills cleanly and verify output with Vision QA: ${truncateWords(msg, 240)}`,
  };
}

export async function mediateUserTurn({
  coeditRoot = "",
  bundleRoot = MODULE_ROOT,
  slug = "",
  userMsg = "",
  detail = null,
  brainConfig = {},
  localLlm = null,
  fetchFn = fetch,
  env = process.env,
} = {}) {
  const schema = loadBrainPlaybookSchema(bundleRoot);
  const presets = loadPresetCatalog({ coeditRoot, bundleRoot });
  const catalog = loadTemplateCatalog({ coeditRoot, bundleRoot });
  const stateCard = readBrainStateCard(coeditRoot, slug);
  const fallback = heuristicRouteTurn({ userMsg, stateCard, detail, schema, presets, catalog });

  const mediaSummary = [...(detail?.files?.inputs || []), ...(detail?.files?.preview || []), ...(detail?.files?.outputs || [])]
    .slice(0, 8)
    .map((f) => ({ relPath: f.relPath || `${f.bucket}/${f.name}`, kind: f.kind || "other" }));

  const reqPayload = JSON.stringify({
    task: "route",
    input: {
      state_card: stateCard,
      media: mediaSummary,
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
    timeoutMs: 5500,
  });

  const validSkills = new Set(schema.skills || []);
  const validTools = new Set(schema.tools || []);
  let decision = fallback;
  let source = "playbook";

  if (inf.ok && inf.data && schema.closed_actions.includes(inf.data.action)) {
    const raw = inf.data;
    const wf = schema.workflows.includes(raw.workflow) ? raw.workflow : fallback.workflow;
    const skills = Array.isArray(raw.skills)
      ? raw.skills.filter((s) => !validSkills.size || validSkills.has(s)).slice(0, 3)
      : fallback.skills;
    const tools = Array.isArray(raw.tools)
      ? raw.tools.filter((t) => !validTools.size || validTools.has(t)).slice(0, 4)
      : fallback.tools;
    const isAsk = raw.action === "ask_user";
    const question = isAsk ? String(raw.clarify_question || fallback.clarify_question || "Could you clarify what format you want?").trim() : null;
    const choices = isAsk
      ? (Array.isArray(raw.choices) && raw.choices.length >= 2 ? raw.choices : ["Vertical Short (9:16)", "Widescreen (16:9)", "Banner / Thumbnail"]).slice(0, 4)
      : [];
    const card = isAsk ? normalizeBrainCard(raw.card) || defaultClarifyCardForPrompt(userMsg, wf) : null;
    const brief = isAsk ? "" : String(raw.agent_brief || fallback.agent_brief).trim().slice(0, 480);

    if (!isAsk ? Boolean(brief) : Boolean(question)) {
      decision = {
        action: raw.action,
        workflow: wf,
        skills: skills.length ? skills : fallback.skills,
        tools: tools.length ? tools : fallback.tools,
        clarify_question: question,
        choices,
        card,
        agent_brief: brief,
        templateId: raw.template_id || raw.templateId || fallback.templateId || null,
        presetId: raw.preset_id || raw.presetId || fallback.presetId || null,
      };
      source = inf.source;
    }
  }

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
  "Choosing the cleanest layout and pacing steps…",
  "Framing typography and visuals inside safe zones…",
  "Running automated visual and audio checks…",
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
  const fallback = {
    pulse: runningTool
      ? `Working through ${String(runningTool.name).replaceAll("_", " ")}…`
      : THINK_PHRASES[tickIndex % THINK_PHRASES.length],
    thinkingTitle: runningTool ? `Step: ${String(runningTool.name).replaceAll("_", " ")}` : "Thinking through your edit",
    steps: [
      `Understood goal: ${truncateWords(userGoal || "your creative request", 58)}`,
      skills.length ? `Applied workflow guidance (${skills.slice(0, 2).join(", ")})` : `Matched ${workflowId} workflow playbook`,
      toolNames.length
        ? `Running tools: ${toolNames.slice(-3).join(", ")}`
        : "Preparing clean preview and verifying visual quality",
    ],
    why: `Using CoEdit's ${workflowId.replaceAll("_", " ")} playbook${skills.length ? ` (${skills[0]})` : ""} so the preview renders cleanly and passes Vision QA.`,
    source: "playbook",
  };

  const canUseLlm = Boolean(localLlm && localLlm.getStatus?.().running);
  if (!canUseLlm) return fallback;

  const inf = await runBrainJsonInference({
    coeditRoot,
    task: "think",
    systemText: buildBrainSystemPrompt(schema, "think"),
    userText: `<task:think>\n${JSON.stringify({
      task: "think",
      input: { user_goal: userGoal, active_workflow: workflowId, selected_skills: skills, live_tools: activeTools.slice(-4), elapsed_s: elapsedSec },
    })}`,
    jsonSchema: schema.task_schemas?.think || null,
    brainMode: brainConfig.brainMode || "auto",
    localLlm,
    fetchFn,
    env,
    timeoutMs: 2800,
  });

  if (inf.ok && inf.data && typeof inf.data.pulse === "string" && Array.isArray(inf.data.steps) && inf.data.steps.length) {
    return {
      pulse: String(inf.data.pulse).trim().slice(0, 72),
      thinkingTitle: String(inf.data.thinking_title || fallback.thinkingTitle).trim().slice(0, 64),
      steps: inf.data.steps.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 5),
      why: String(inf.data.why || fallback.why).trim().slice(0, 240),
      source: inf.source,
    };
  }
  return fallback;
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

export function enforceReplyGrounding(summaryText = "", agentJson = {}) {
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
  return {
    grounded: ungrounded.length === 0 && !falseQa && !unresolvedTemplate,
    ungrounded,
    unresolvedTemplate,
    falseQa,
  };
}

function deterministicPlainReply(agentJson, rawText = "", errDetail = "") {
  if (agentJson.status === "delivered" && agentJson.output_files.length) {
    return {
      replyTemplate: "success_final",
      summary: `Done — your finished file is ready at ${agentJson.output_files[0]} and passed quality checks.`,
      nextChoices: agentJson.next_actions,
      source: "template",
    };
  }
  if (agentJson.status === "preview_ready" && agentJson.preview_files.length) {
    return {
      replyTemplate: "success_preview",
      summary: `Your preview draft is ready at ${agentJson.preview_files[0]}. Look it over before running the full final render.`,
      nextChoices: agentJson.next_actions,
      source: "template",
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
      source: "playbook",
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
  brainConfig = {},
  localLlm = null,
  fetchFn = fetch,
  env = process.env,
} = {}) {
  const schema = loadBrainPlaybookSchema(bundleRoot);
  const agentJson = buildAuthoritativeAgentJson({ detail, status, errorDetail: errDetail, tools });

  // Fixed fast template when output / preview + status are clear & verified
  if (agentJson.status === "delivered" || agentJson.status === "preview_ready") {
    const templated = deterministicPlainReply(agentJson, rawText, errDetail);
    return { ...templated, agentJson, rawContent: rawText };
  }

  const fallback = deterministicPlainReply(agentJson, rawText, errDetail);
  const canTryLlm = agentJson.status === "failed" || String(rawText || "").length > 340;
  if (!canTryLlm) {
    return { ...fallback, agentJson, rawContent: rawText };
  }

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
    brainMode: brainConfig.brainMode || "auto",
    brainModel: brainConfig.brainModel || DEFAULT_GEMINI_MODEL,
    localLlmModel: brainConfig.localLlmModel || "",
    useOllama: Boolean(brainConfig.useOllama),
    localLlm,
    fetchFn,
    env,
    timeoutMs: 4500,
  });

  if (inf.ok && inf.data && typeof inf.data.summary === "string" && inf.data.summary.trim().length >= 8) {
    const check = enforceReplyGrounding(inf.data.summary, agentJson);
    if (check.grounded) {
      return {
        replyTemplate: schema.reply_templates.includes(inf.data.reply_template) ? inf.data.reply_template : fallback.replyTemplate,
        summary: inf.data.summary.trim().slice(0, 320),
        nextChoices: Array.isArray(inf.data.next_choices) ? inf.data.next_choices.map((s) => String(s)).filter(Boolean).slice(0, 3) : fallback.nextChoices,
        nextCard: normalizeBrainCard(inf.data.next_card),
        agentJson,
        rawContent: rawText,
        source: inf.source,
      };
    }
  }

  return { ...fallback, nextCard: null, agentJson, rawContent: rawText };
}

const DIRECT_SAFE_TOOLS = new Set([
  "probe_media",
  "trim_concat_and_reframe",
  "apply_captions_and_look",
  "analyze_audio_beats",
  "auto_cut_to_beats",
  "mix_audio_duck_normalize",
  "create_thumbnail_or_poster",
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
        if (k === "output_path" || k === "output_png") mkdirSync(path.dirname(abs), { recursive: true });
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
        timeoutMs: 4500,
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
