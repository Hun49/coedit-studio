import { loadCoeditSecrets } from "../envPath.mjs";

const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

function extractJsonObject(text = "") {
  const raw = String(text || "").trim();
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
    /\b(?:with|add|showing|saying|titled?)\s+(?:a\s+)?(?:(?:bold|white|black|punchy|big|large|clean|minimal|top|bottom|centered|main|custom|title|headline|text|caption)\s+){0,5}(?:title(?:\s+text)?|headline|text|caption|tagline)\s*(?:saying|reading|:)?\s*([A-Za-z0-9][A-Za-z0-9\s!&'+\-]{1,42}?)(?=(?:\s*(?:,|and\s+polish|and\s+export|for\s+(?:reels|tiktok|shorts|youtube)|inside|on\s+|$)))/i.exec(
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

export function buildRulesPlan(intake, { instruction = "", currentPlan = null } = {}) {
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

  const baseRecipe = intake?.recipe || null;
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
    brainSource: "rules",
    brainNote: instruction ? "Applied locally with built-in rules." : "Built locally with zero tokens.",
    updatedAtMs: Date.now(),
  };
}

function normalizeBrainPlan(parsed, fallbackPlan, brainSource) {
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

  return {
    ...fallbackPlan,
    title: String(parsed.title || fallbackPlan.title).trim().slice(0, 80),
    hook: String(parsed.hook || fallbackPlan.hook).trim().slice(0, 240),
    summary: String(parsed.summary || fallbackPlan.summary).trim().slice(0, 500),
    script: cleanScript.length ? cleanScript : fallbackPlan.script,
    steps: cleanSteps.length ? cleanSteps : fallbackPlan.steps,
    route: allowedRoute,
    recipe: parsed.recipe && typeof parsed.recipe === "object" ? { ...(fallbackPlan.recipe || {}), ...parsed.recipe } : fallbackPlan.recipe,
    brainSource,
    updatedAtMs: Date.now(),
  };
}

function buildPlannerPrompt(intake, { instruction = "", currentPlan = null } = {}) {
  const payload = {
    userPrompt: intake?.prompt || "",
    notes: intake?.notes || "",
    answers: intake?.answers || {},
    workflowId: intake?.workflowId || "",
    routeHint: intake?.routeHint || "cli_agent",
    skills: intake?.skills || [],
    tools: intake?.tools || [],
    media: (intake?.media || []).map((m) => ({
      name: m.name,
      kind: m.kind,
      durationSec: m.durationSec || 0,
      width: m.width || 0,
      height: m.height || 0,
      hasAudio: Boolean(m.hasAudio),
    })),
    currentPlan: currentPlan
      ? { title: currentPlan.title, hook: currentPlan.hook, summary: currentPlan.summary, script: currentPlan.script }
      : null,
    userAdjustment: instruction || "",
  };
  return [
    "You are CoEdit Brain, a concise creative producer.",
    "Return ONLY valid JSON with keys: title (string), hook (string), summary (string), script (array of short beat strings, max 8), steps (array of short step strings, max 6), route ('direct'|'guided_direct'|'cli_agent'), recipe (object or null).",
    "Keep language plain and non-technical. Do NOT include markdown fences or extra text.",
    JSON.stringify(payload),
  ].join("\n");
}

async function callGeminiFlash({ apiKey, model = DEFAULT_GEMINI_MODEL, promptText, fetchFn = fetch, timeoutMs = 15_000 }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: promptText }] }],
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 900,
          responseMimeType: "application/json",
        },
      }),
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

export async function planWithBrain({
  coeditRoot = "",
  intake = null,
  instruction = "",
  currentPlan = null,
  brainMode = "auto",
  brainModel = DEFAULT_GEMINI_MODEL,
  fetchFn = fetch,
  cliPlannerFn = null,
  env = process.env,
} = {}) {
  const mode = ["auto", "gemini", "rules", "cli_planner"].includes(String(brainMode || "").toLowerCase())
    ? String(brainMode).toLowerCase()
    : "auto";
  const fallback = buildRulesPlan(intake, { instruction, currentPlan });
  if (mode === "rules") {
    return fallback;
  }

  const promptText = buildPlannerPrompt(intake, { instruction, currentPlan });
  const secrets = loadCoeditSecrets(coeditRoot);
  const apiKey = String(env.GEMINI_API_KEY || secrets.GEMINI_API_KEY || "").trim();

  if (mode === "gemini" || (mode === "auto" && apiKey)) {
    if (!apiKey) {
      return {
        ...fallback,
        brainSource: "rules",
        brainNote: "No Gemini API key saved — used built-in rules instead.",
      };
    }
    try {
      const parsed = await callGeminiFlash({ apiKey, model: brainModel || DEFAULT_GEMINI_MODEL, promptText, fetchFn });
      const normalized = normalizeBrainPlan(parsed, fallback, "gemini");
      if (normalized) {
        return {
          ...normalized,
          brainNote: `Planned with Gemini Flash (${brainModel || DEFAULT_GEMINI_MODEL}).`,
        };
      }
    } catch (err) {
      return {
        ...fallback,
        brainSource: "rules",
        brainWarning: err?.name === "AbortError" ? "gemini_timeout" : String(err?.message || "gemini_failed").slice(0, 140),
        brainNote: "Gemini Brain unavailable — fell back cleanly to built-in rules.",
      };
    }
  }

  if (mode === "cli_planner" && typeof cliPlannerFn === "function") {
    try {
      const rawOut = await cliPlannerFn(promptText);
      const parsed = typeof rawOut === "string" ? extractJsonObject(rawOut) : rawOut;
      const normalized = normalizeBrainPlan(parsed, fallback, "cli_planner");
      if (normalized) {
        return {
          ...normalized,
          brainNote: "Planned via a single one-shot CLI turn.",
        };
      }
    } catch (err) {
      return {
        ...fallback,
        brainSource: "rules",
        brainWarning: String(err?.message || "cli_planner_failed").slice(0, 140),
        brainNote: "One-shot CLI planner unavailable — used built-in rules instead.",
      };
    }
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
  next.editedByUser = true;
  next.updatedAtMs = Date.now();
  return next;
}
