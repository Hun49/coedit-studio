import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveInside } from "../envPath.mjs";
import { formatPreprocessedAssetsSummary, readMediaManifest } from "./mediaPreprocess.mjs";

const MAX_SNIPPET_CHARS = 700;
const MAX_SKILLS = 3;

function readLivingPrefsSafe(coeditRoot, slug) {
  if (!coeditRoot || !slug) return {};
  const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projDir) return {};
  const p = resolveInside(projDir, "brain_state.json");
  if (!p || !existsSync(p)) return {};
  try {
    if (lstatSync(p).isSymbolicLink()) return {};
    const doc = JSON.parse(readFileSync(p, "utf8"));
    return doc?.locked_preferences && typeof doc.locked_preferences === "object" ? doc.locked_preferences : {};
  } catch {
    return {};
  }
}

function extractSkillSnippet(skillId, roots = []) {
  for (const root of roots) {
    if (!root) continue;
    const candidates = [
      path.join(root, ".agents", "skills", skillId, "SKILL.md"),
      path.join(root, "skills", skillId, "SKILL.md"),
    ];
    for (const p of candidates) {
      if (!existsSync(p)) continue;
      try {
        const raw = readFileSync(p, "utf8");
        const withoutFrontmatter = raw.replace(/^---[\s\S]*?---\s*/, "").trim();
        const lines = withoutFrontmatter
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("```"));
        const summaryLines = [];
        let size = 0;
        for (const line of lines) {
          if (summaryLines.length >= 10 || size + line.length > MAX_SNIPPET_CHARS) break;
          summaryLines.push(line);
          size += line.length + 1;
        }
        return summaryLines.join("\n").slice(0, MAX_SNIPPET_CHARS);
      } catch {
        continue;
      }
    }
  }
  return "";
}

export function compileExecutionPacket({
  coeditRoot = "",
  bundleRoot = "",
  slug = "",
  intake = null,
  plan = null,
  revision = 1,
  previousPacket = null,
  deltaNote = "",
  mediaManifest = null,
  brainState = null,
} = {}) {
  const roots = [coeditRoot, bundleRoot].filter(Boolean);
  const manifest = mediaManifest || (coeditRoot && slug ? readMediaManifest(coeditRoot, slug) : null);
  const livingPrefs =
    brainState?.locked_preferences && typeof brainState.locked_preferences === "object"
      ? brainState.locked_preferences
      : readLivingPrefsSafe(coeditRoot, slug);
  const skillsList = Array.isArray(intake?.skills) ? intake.skills.slice(0, MAX_SKILLS) : ["coedit-visual-qa"];
  const curatedSkills = skillsList.map((id) => ({
    id,
    rules: extractSkillSnippet(id, roots),
  }));

  const recipeKind = plan?.recipe?.kind || intake?.recipe?.kind || "";
  const isStillRecipe = recipeKind === "thumbnail" || recipeKind === "html_banner";
  const isVideoRecipe = ["html_motion", "reframe", "reframe_caption", "beat_cut"].includes(recipeKind);
  const isStill =
    isStillRecipe ||
    (!isVideoRecipe &&
      (Number(intake?.answers?.lengthSec || 0) === 0 ||
        intake?.workflowId === "thumbnail_poster" ||
        intake?.workflowId === "image_thumbnail"));
  const outputPath = isStill
    ? `projects/${slug}/outputs/${slug}-final.png`
    : `projects/${slug}/outputs/${slug}-final.mp4`;
  const previewPath = isStill
    ? `projects/${slug}/preview/${slug}-preview.png`
    : `projects/${slug}/preview/${slug}-preview.mp4`;

  const qaChecks = isStill
    ? [{ tool: "inspect_image_metrics", target: outputPath }]
    : [
        {
          tool: "inspect_video_qc",
          target: outputPath,
          expected_aspect: intake?.answers?.aspect || "9:16",
        },
      ];

  const steps = Array.isArray(plan?.steps) && plan.steps.length
    ? plan.steps
    : [
        { id: "prep", title: "Confirm inputs & brief", status: "done" },
        { id: "preview", title: `Render fast preview to ${previewPath}`, status: "pending" },
        { id: "final", title: `Render final output to ${outputPath}`, status: "pending" },
        { id: "qa", title: "Run CoEdit Vision QA", status: "pending" },
      ];

  const resolvedPlatform = intake?.answers?.platform || livingPrefs.platform || "tiktok";
  const resolvedAspect = intake?.answers?.aspect || livingPrefs.aspect || "9:16";
  const resolvedMood = intake?.answers?.mood || livingPrefs.mood || "clean";
  const resolvedAudioMode = intake?.answers?.audioMode || livingPrefs.audioMode || "keep";
  const resolvedStripAudio =
    typeof intake?.answers?.stripAudio === "boolean"
      ? intake.answers.stripAudio
      : typeof livingPrefs.stripAudio === "boolean"
      ? livingPrefs.stripAudio
      : null;
  const resolvedCaptionsKeep =
    typeof intake?.answers?.captionsKeep === "boolean"
      ? intake.answers.captionsKeep
      : typeof livingPrefs.captionsKeep === "boolean"
      ? livingPrefs.captionsKeep
      : null;
  const resolvedPresetId = intake?.recipe?.presetId || plan?.recipe?.presetId || livingPrefs.presetId || "";
  const resolvedTemplateId = intake?.recipe?.templateId || plan?.recipe?.templateId || livingPrefs.templateId || "";
  const resolvedLengthSec = Number(intake?.answers?.lengthSec ?? livingPrefs.lengthSec ?? 20);

  const preprocessedMedia = Array.isArray(manifest?.items)
    ? manifest.items.map((it) => ({
        relPath: it.relPath,
        kind: it.kind || "other",
        durationSec: Number(it.durationSec || 0),
        width: Number(it.width || 0),
        height: Number(it.height || 0),
        hasAudio: Boolean(it.hasAudio),
        audioPath: it.audioPath || "",
        bpm: it.bpm ?? null,
        peakDropSec: it.peakDropSec ?? null,
        beats: Array.isArray(it.beats) ? it.beats.slice(0, 24) : [],
        waveformPng: it.waveformPng || "",
        captionsStatus: it.captionsStatus || "skipped",
        srtPath: it.srtPath || "",
        assPath: it.assPath || "",
        language: it.language || "",
        transcriptExcerpt: it.transcriptExcerpt || "",
        cutsPng: it.cutsPng || "",
        cutTimestamps: Array.isArray(it.cutTimestamps) ? it.cutTimestamps : [],
        proxyPath: it.proxyPath || "",
      }))
    : [];

  const packet = {
    version: 1,
    slug,
    revision: Math.max(1, Number(revision || previousPacket?.revision || 1)),
    route: plan?.route || intake?.routeHint || "cli_agent",
    brainSource: plan?.brainSource || "rules",
    workflowId: intake?.workflowId || plan?.workflowId || "short_form_default",
    brief: {
      title: plan?.title || intake?.prompt?.slice(0, 60) || slug,
      hook: plan?.hook || "",
      summary: plan?.summary || intake?.prompt || "",
      platform: resolvedPlatform,
      aspect: resolvedAspect,
      mood: resolvedMood,
      presetId: resolvedPresetId,
      templateId: resolvedTemplateId,
      lengthSec: resolvedLengthSec,
      audioMode: resolvedAudioMode,
      ...(resolvedStripAudio !== null ? { stripAudio: resolvedStripAudio } : {}),
      ...(resolvedCaptionsKeep !== null ? { captionsKeep: resolvedCaptionsKeep } : {}),
      speedProfile: intake?.answers?.speedProfile || "guided",
      notes: intake?.notes || "",
    },
    script: Array.isArray(plan?.script) ? plan.script : [],
    inputs: (intake?.media || []).map((m) => ({
      relPath: m.relPath,
      kind: m.kind,
      durationSec: m.durationSec || 0,
      width: m.width || 0,
      height: m.height || 0,
      hasAudio: Boolean(m.hasAudio),
    })),
    preprocessedMedia,
    skills: curatedSkills,
    tools: Array.isArray(intake?.tools) ? intake.tools : [],
    recipe: plan?.recipe || intake?.recipe || null,
    steps,
    targets: { previewPath, outputPath },
    qaChecks,
    delta: deltaNote ? { note: String(deltaNote).trim(), previousRevision: Number(previousPacket?.revision || 1) } : null,
    compiledAtMs: Date.now(),
  };
  return packet;
}

export function buildRevisionDeltaPacket(previousPacket, { reason = "", edits = null } = {}) {
  if (!previousPacket || typeof previousPacket !== "object") return null;
  const nextScript = Array.isArray(edits?.script) ? edits.script : previousPacket.script;
  return {
    ...previousPacket,
    revision: Number(previousPacket.revision || 1) + 1,
    script: nextScript,
    brief: {
      ...(previousPacket.brief || {}),
      ...(edits?.brief && typeof edits.brief === "object" ? edits.brief : {}),
    },
    delta: {
      note: String(reason || "Apply user-requested revision cleanly.").trim(),
      previousRevision: Number(previousPacket.revision || 1),
      updatedFields: edits && typeof edits === "object" ? Object.keys(edits) : ["feedback"],
    },
    compiledAtMs: Date.now(),
  };
}

export function buildCompactExecutionPrompt(packet, { slug = "" } = {}) {
  if (!packet) return "";
  const skillNames = (packet.skills || []).map((s) => s.id).filter(Boolean);
  const rulesBlock = (packet.skills || [])
    .filter((s) => s.rules)
    .map((s) => `[${s.id}]\n${s.rules}`)
    .join("\n\n");
  const preprocessedBlock = Array.isArray(packet.preprocessedMedia) && packet.preprocessedMedia.length
    ? formatPreprocessedAssetsSummary({ items: packet.preprocessedMedia }, { includePromptHints: true })
    : "";
  const captionChoiceText =
    packet.brief?.captionsKeep === true
      ? "captions=KEEP (use pre-transcribed .srt/.ass)"
      : packet.brief?.captionsKeep === false
      ? "captions=REMOVE (clean frame, no subtitles)"
      : "";
  const lines = [
    `[CoEdit Execution Packet v${packet.version} · rev v${packet.revision}]`,
    `Project: projects/${slug || packet.slug}/`,
    `Route: ${packet.route} | Workflow: ${packet.workflowId} | Skills (${skillNames.length}): ${skillNames.join(", ") || "none"}`,
    `Packet file: projects/${slug || packet.slug}/execution_packet.json`,
    "",
    packet.delta
      ? `REVISION DELTA ONLY (from v${packet.delta.previousRevision}): ${packet.delta.note}\nDo NOT re-run intake or re-plan unchanged steps.`
      : "EXECUTE ONLY — Intake, brief, and planning are already approved. Do NOT ask redundant Q&A or scan unrelated skills.",
    packet.brief?.speedProfile === "express"
      ? `SPEED MODE: Render fast preview AND final output to ${packet.targets?.outputPath || ""} and run single-pass Vision QA.`
      : !packet.delta
      ? `MID-WAY PREVIEW GATE FIRST: Render ONLY a fast draft preview (540p/720p, fast preset) to ${packet.targets?.previewPath || ""}, run Vision QA on that preview, summarize in 2–4 plain sentences, and STOP so the user can approve before rendering ${packet.targets?.outputPath || ""}. Keep intermediates inside working/ (never inputs/).`
      : `REVISION MODE: Apply the revision under working/, verify cleanly, and save to ${packet.targets?.previewPath || ""} / ${packet.targets?.outputPath || ""} (never write scratch assets into inputs/).`,
    "",
    `Target: ${packet.brief?.platform} (${packet.brief?.aspect}), mood=${packet.brief?.mood}${packet.brief?.presetId ? `, preset=${packet.brief.presetId}` : ""}${packet.brief?.templateId ? `, template=${packet.brief.templateId}` : ""}, length=${packet.brief?.lengthSec}s, audio=${packet.brief?.audioMode}${captionChoiceText ? `, ${captionChoiceText}` : ""}, speed=${packet.brief?.speedProfile}`,
    packet.brief?.hook ? `Hook: ${packet.brief.hook}` : "",
    packet.brief?.summary ? `Plan: ${packet.brief.summary}` : "",
    packet.inputs?.length
      ? `Inputs: ${packet.inputs.map((i) => `${i.relPath} (${i.kind}${i.durationSec ? `, ${i.durationSec.toFixed(1)}s` : ""}${i.width ? `, ${i.width}x${i.height}` : ""})`).join("; ")}`
      : "Inputs: (none)",
    preprocessedBlock
      ? `Pre-Processed Assets Ready in working/ingest/ (reuse directly — do NOT re-probe or re-transcribe):\n${preprocessedBlock}`
      : "",
    packet.script?.length
      ? `Script / Beats:\n${packet.script.map((b, i) => `${i + 1}. ${typeof b === "string" ? b : b.text || b.title || JSON.stringify(b)}`).join("\n")}`
      : "",
    `Outputs: preview -> ${packet.targets?.previewPath || ""} | final -> ${packet.targets?.outputPath || ""}`,
    packet.qaChecks?.length
      ? `QA: ${packet.qaChecks.map((q) => `${q.tool}(${q.target})`).join(", ")}`
      : "",
    packet.tools?.length ? `Preferred tools: ${packet.tools.join(", ")}` : "",
    rulesBlock ? `\nCurated Skill Rules:\n${rulesBlock}` : "",
  ].filter(Boolean);
  return lines.join("\n");
}
