import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { buildAugmentedEnv, findBinary } from "../envPath.mjs";
import { extractExplicitOverlayTitle } from "./brainService.mjs";

const PLATFORM_PRESETS = {
  tiktok: { platform: "tiktok", label: "TikTok / Reels / Shorts", aspect: "9:16", defaultLengthSec: 20 },
  reels: { platform: "reels", label: "Instagram Reels", aspect: "9:16", defaultLengthSec: 20 },
  shorts: { platform: "shorts", label: "YouTube Shorts", aspect: "9:16", defaultLengthSec: 30 },
  youtube: { platform: "youtube", label: "YouTube Video", aspect: "16:9", defaultLengthSec: 60 },
  thumbnail: { platform: "thumbnail", label: "YouTube Thumbnail", aspect: "16:9", defaultLengthSec: 0 },
  poster: { platform: "poster", label: "Poster / Graphic", aspect: "4:5", defaultLengthSec: 0 },
  square: { platform: "square", label: "Square Social Post", aspect: "1:1", defaultLengthSec: 0 },
  three_d: { platform: "3d", label: "3D Scene / Render", aspect: "16:9", defaultLengthSec: 8 },
};

const SKILL_ROUTES = [
  {
    id: "stickman",
    match: /\b(stickman|stick figure|whiteboard animation|doodle)\b/i,
    skills: ["coedit-stickman-studio", "coedit-directing-craft", "coedit-visual-qa"],
    tools: ["generate_speech_gemini", "render_html_motion_frames", "inspect_video_qc"],
    routeHint: "cli_agent",
  },
  {
    id: "roblox",
    match: /\b(roblox|obby|r6|r15)\b/i,
    skills: ["coedit-roblox-content", "coedit-directing-craft", "coedit-visual-qa"],
    tools: ["generate_speech_gemini", "trim_concat_and_reframe", "inspect_video_qc"],
    routeHint: "cli_agent",
  },
  {
    id: "three_d",
    match: /\b(3d|blender|render|turntable|cyclorama|product stage|model)\b/i,
    skills: ["coedit-blender-studio", "coedit-directing-craft", "coedit-visual-qa"],
    tools: ["discover_blender", "stage_product_studio", "render_blender_preview", "render_blender_final"],
    routeHint: "cli_agent",
  },
  {
    id: "adobe_app",
    match: /\b(photoshop|after effects|premiere|illustrator|psd|aep|svg)\b/i,
    skills: ["coedit-adobe-suite", "coedit-ui-graphic-design"],
    tools: ["discover_adobe_apps", "photoshop_build_poster", "create_illustrator_svg"],
    routeHint: "cli_agent",
  },
  {
    id: "capcut_app",
    match: /\b(capcut)\b/i,
    skills: ["coedit-capcut-bridge", "coedit-visual-qa"],
    tools: ["discover_capcut_install", "create_or_update_draft", "inspect_video_qc"],
    routeHint: "cli_agent",
  },
  {
    id: "resolve_app",
    match: /\b(davinci|resolve|color grade)\b/i,
    skills: ["davinci-resolve", "coedit-directing-craft", "coedit-visual-qa"],
    tools: ["discover_resolve", "import_and_build_timeline", "inspect_video_qc"],
    routeHint: "cli_agent",
  },
  {
    id: "motion_launch",
    match: /\b(motion graphic|launch film|launch video|product launch|remotion|kinetic|logo sting|promo|ad card|ui animation|ui reveal|test video|title card|intro video)\b/i,
    skills: ["coedit-motion-graphics", "coedit-remotion-motion", "coedit-visual-qa"],
    tools: ["render_html_motion_frames", "inspect_video_qc"],
    routeHint: "cli_agent",
  },
  {
    id: "thumbnail_poster",
    match: /\b(thumbnail|banner|poster|cover|flyer|social graphic|youtube art)\b/i,
    skills: ["thumbnail-design", "coedit-image-design", "coedit-visual-qa"],
    tools: ["create_thumbnail_or_poster", "inspect_image_metrics"],
    routeHint: "guided_direct",
  },
  {
    id: "beat_cut",
    match: /\b(beat[- ]?sync|to the beat|montage|highlight reel)\b/i,
    skills: ["coedit-media-ffmpeg", "coedit-directing-craft", "coedit-visual-qa"],
    tools: ["analyze_audio_beats", "auto_cut_to_beats", "mix_audio_duck_normalize", "inspect_video_qc"],
    routeHint: "guided_direct",
  },
  {
    id: "reframe_caption",
    match: /\b(caption|subtitle|transcribe|reframe|vertical|9:16|crop|resize|trim|cut|clip|speed up|slow down)\b/i,
    skills: ["coedit-media-ffmpeg", "coedit-visual-qa"],
    tools: ["probe_media", "trim_concat_and_reframe", "apply_captions_and_look", "inspect_video_qc"],
    routeHint: "direct",
  },
  {
    id: "short_form_default",
    match: /\b(tiktok|reel|short|edit|video|viral|aura|hook|trailer)\b/i,
    skills: ["coedit-media-ffmpeg", "coedit-directing-craft", "coedit-visual-qa"],
    tools: ["probe_media", "trim_concat_and_reframe", "apply_captions_and_look", "inspect_video_qc"],
    routeHint: "cli_agent",
  },
];

export const INTAKE_CHIP_OPTIONS = {
  platform: [
    { value: "tiktok", label: "TikTok / Reels 9:16" },
    { value: "youtube", label: "YouTube 16:9" },
    { value: "thumbnail", label: "Thumbnail 16:9" },
    { value: "poster", label: "Poster 4:5" },
    { value: "square", label: "Square 1:1" },
    { value: "3d", label: "3D Render" },
  ],
  mood: [
    { value: "hype", label: "High-energy" },
    { value: "cinematic", label: "Cinematic" },
    { value: "clean", label: "Clean / Minimal" },
    { value: "dark", label: "Dark / Bold" },
    { value: "funny", label: "Funny / Punchy" },
  ],
  lengthSec: [
    { value: 15, label: "10–15s fast" },
    { value: 30, label: "30s balanced" },
    { value: 60, label: "60s story" },
    { value: 0, label: "Still image" },
  ],
  audioMode: [
    { value: "keep", label: "Keep clip audio" },
    { value: "beat_sync", label: "Music beat-sync" },
    { value: "voiceover", label: "AI voiceover" },
    { value: "captions_only", label: "Captions / silent" },
  ],
  speedProfile: [
    { value: "guided", label: "Guided (preview first)" },
    { value: "express", label: "Express (fast draft)" },
  ],
};

function defaultFfprobe(filePath, coeditRoot) {
  const isWin = process.platform === "win32";
  const env = buildAugmentedEnv({}, coeditRoot);
  const bin = findBinary(isWin ? ["ffprobe.exe", "ffprobe"] : ["ffprobe"], env);
  if (!bin) return null;
  const res = spawnSync(
    bin,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { encoding: "utf8", timeout: 8000, windowsHide: true }
  );
  if (res.status !== 0 || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    const v = (parsed.streams || []).find((s) => s.codec_type === "video");
    const a = (parsed.streams || []).find((s) => s.codec_type === "audio");
    return {
      durationSec: Number(parsed.format?.duration || 0) || 0,
      width: Number(v?.width || 0) || 0,
      height: Number(v?.height || 0) || 0,
      codec: String(v?.codec_name || a?.codec_name || ""),
      hasVideo: Boolean(v),
      hasAudio: Boolean(a),
    };
  } catch {
    return null;
  }
}

export function probeInputsMetadata(inputs = [], { coeditRoot = "", ffprobeFn = null } = {}) {
  const prober = typeof ffprobeFn === "function" ? ffprobeFn : (fp) => defaultFfprobe(fp, coeditRoot);
  const out = [];
  for (const f of (inputs || []).slice(0, 12)) {
    const entry = {
      name: String(f.name || ""),
      relPath: `inputs/${String(f.name || "")}`,
      kind: String(f.kind || "other"),
      sizeBytes: Number(f.sizeBytes || 0),
    };
    if (f.path && existsSync(f.path) && (entry.kind === "video" || entry.kind === "audio" || entry.kind === "image")) {
      const meta = prober(f.path);
      if (meta) Object.assign(entry, meta);
    }
    out.push(entry);
  }
  return out;
}

export function detectAnswersFromPrompt(prompt = "", media = [], defaultSpeed = "guided") {
  const text = String(prompt || "");
  const lower = text.toLowerCase();
  const detected = {};
  const missing = [];

  // Platform & aspect
  if (/\b(thumbnail|yt thumb|youtube cover)\b/i.test(text)) {
    detected.platform = "thumbnail";
    detected.aspect = "16:9";
    detected.lengthSec = 0;
  } else if (/\b(poster|flyer|banner|graphic|card)\b/i.test(text)) {
    detected.platform = /\b(banner|youtube)\b/i.test(text) ? "youtube" : "poster";
    detected.aspect = /\b(banner|16:9|youtube)\b/i.test(text) ? "16:9" : "4:5";
    detected.lengthSec = 0;
  } else if (/\b(3d|blender|turntable|product render)\b/i.test(text)) {
    detected.platform = "3d";
    detected.aspect = "16:9";
  } else if (/\b(1:1|square)\b/i.test(text)) {
    detected.platform = "square";
    detected.aspect = "1:1";
  } else if (/\b(tiktok|reel|reels|short|shorts|9:16|vertical)\b/i.test(text)) {
    detected.platform = /\breel/.test(lower) ? "reels" : /\bshort/.test(lower) ? "shorts" : "tiktok";
    detected.aspect = "9:16";
  } else if (/\b(youtube|16:9|landscape|widescreen)\b/i.test(text)) {
    detected.platform = "youtube";
    detected.aspect = "16:9";
  } else {
    missing.push("platform");
  }

  // Mood / style
  if (/\b(hype|aura|energy|energetic|aggressive|phonk|fast|explosive|epic)\b/i.test(text)) {
    detected.mood = "hype";
  } else if (/\b(cinematic|film|movie|moody|dramatic|luxury|slow)\b/i.test(text)) {
    detected.mood = "cinematic";
  } else if (/\b(clean|minimal|modern|apple|sleek|professional|calm)\b/i.test(text)) {
    detected.mood = "clean";
  } else if (/\b(dark|noir|cyber|black|neon|shadow|horror)\b/i.test(text)) {
    detected.mood = "dark";
  } else if (/\b(funny|meme|comedy|joke|playful|silly)\b/i.test(text)) {
    detected.mood = "funny";
  } else {
    missing.push("mood");
  }

  // Length (skip for still images)
  const isStill = detected.lengthSec === 0 || detected.platform === "thumbnail" || detected.platform === "poster";
  if (!isStill) {
    const mSec = /\b(\d{1,3})[\s-]*(?:s|sec|secs|second|seconds)\b/i.exec(text);
    const mMin = /\b(\d{1,2})[\s-]*(?:m|min|mins|minute|minutes)\b/i.exec(text);
    if (mSec) detected.lengthSec = Math.max(3, Math.min(300, Number(mSec[1])));
    else if (mMin) detected.lengthSec = Math.max(15, Math.min(300, Number(mMin[1]) * 60));
    else {
      const firstVid = media.find((m) => m.hasVideo && m.durationSec > 0);
      if (firstVid && /\b(trim|caption|subtitle|reframe|crop|resize)\b/i.test(text)) {
        detected.lengthSec = Math.max(3, Math.round(firstVid.durationSec));
      } else {
        missing.push("lengthSec");
      }
    }
  }

  // Audio mode
  const hasAnyMedia = media.length > 0;
  if (isStill) {
    detected.audioMode = "none";
  } else if (/\b(voiceover|narrat|tts|speak|voice)\b/i.test(text)) {
    detected.audioMode = "voiceover";
  } else if (/\b(beat[- ]?sync|beat[- ]?drops?|music|song|track|phonk|audio track)\b/i.test(text) || media.some((m) => m.kind === "audio")) {
    detected.audioMode = "beat_sync";
  } else if (/\b(silent|no audio|mute|captions? only)\b/i.test(text)) {
    detected.audioMode = "captions_only";
  } else if (/\b(keep audio|original audio|keep sound)\b/i.test(text)) {
    detected.audioMode = "keep";
  } else {
    missing.push("audioMode");
  }

  detected.speedProfile = /\b(express(?:\s+mode)?|skip\s+(?:intake|questions)|dont ask|don't ask|just do it|magic)\b/i.test(text)
    ? "express"
    : defaultSpeed === "express"
    ? "express"
    : "guided";

  const preset = PLATFORM_PRESETS[detected.platform] || PLATFORM_PRESETS.tiktok;
  return {
    answers: {
      platform: detected.platform || preset.platform,
      aspect: detected.aspect || preset.aspect,
      mood: detected.mood || "clean",
      lengthSec: detected.lengthSec !== undefined ? detected.lengthSec : preset.defaultLengthSec,
      audioMode: detected.audioMode || (isStill ? "none" : hasAnyMedia ? "keep" : "captions_only"),
      speedProfile: detected.speedProfile,
    },
    detectedFields: Object.keys(detected),
    missingFields: missing,
  };
}

export function selectSkillsAndTools({ prompt = "", answers = {}, media = [], availableApps = [] } = {}) {
  const text = `${prompt} ${answers.platform || ""} ${answers.mood || ""}`;
  const hasVideo = media.some((m) => m.kind === "video");
  const hasImage = media.some((m) => m.kind === "image");
  const isSimpleSingleOp =
    hasVideo &&
    /\b(trim|cut from|reframe|resize|crop to|add captions|auto[- ]?caption|subtitle)\b/i.test(prompt) &&
    !/\b(motion graphic|remotion|blender|3d|stickman|roblox|capcut|after effects|premiere|photoshop|davinci|aura|montage)\b/i.test(
      prompt
    );

  const isBespokeArtwork =
    /\b(illustration|clockwork|geometry|vector|artwork|mascot|logo|bespoke|editorial .* layout|minimalist .* layout|brand system|scene|character|photoreal|generate .* image|custom .* graphic)\b/i.test(
      prompt
    );

  let matched = SKILL_ROUTES.find((r) => r.match.test(text));
  if (matched?.id === "reframe_caption" && !hasVideo) {
    matched = SKILL_ROUTES.find((r) => r.id === "motion_launch");
  }
  if (!matched) {
    if (answers.platform === "thumbnail" || answers.platform === "poster" || (!hasVideo && hasImage)) {
      matched = SKILL_ROUTES.find((r) => r.id === "thumbnail_poster");
    } else if (!hasVideo) {
      matched = SKILL_ROUTES.find((r) => r.id === "motion_launch");
    } else {
      matched = SKILL_ROUTES.find((r) => r.id === "short_form_default");
    }
  }

  let routeHint = matched.routeHint;
  let skills = matched.skills.slice(0, 3);
  let tools = [...matched.tools];
  if (matched.id === "thumbnail_poster" && isBespokeArtwork && !hasImage) {
    routeHint = "cli_agent";
    skills = ["coedit-ui-graphic-design", "coedit-image-design", "coedit-visual-qa"];
    tools = ["create_illustrator_svg", "generate_image_gemini", "inspect_image_metrics"];
  } else if (isSimpleSingleOp) {
    routeHint = "direct";
    matched = SKILL_ROUTES.find((r) => r.id === "reframe_caption") || matched;
    skills = matched.skills.slice(0, 3);
    tools = [...matched.tools];
  }
  const installedSet = new Set(
    (availableApps || []).filter((a) => a && a.installed).map((a) => String(a.id || "").toLowerCase())
  );

  // Recommend concrete fast recipe when route is direct / guided_direct
  let recipe = null;
  if (routeHint === "direct" || routeHint === "guided_direct") {
    const primaryVideo = media.find((m) => m.kind === "video");
    const primaryAudio = media.find((m) => m.kind === "audio");
    const primaryImage = media.find((m) => m.kind === "image");
    if (matched.id === "thumbnail_poster") {
      recipe = {
        kind: "thumbnail",
        sourcePath: primaryImage?.relPath || "",
        aspect: answers.aspect || "16:9",
        mood: answers.mood || "clean",
      };
    } else if (primaryVideo && /\b(caption|subtitle|transcribe)\b/i.test(prompt)) {
      recipe = {
        kind: "reframe_caption",
        sourcePath: primaryVideo.relPath,
        aspect: answers.aspect || "9:16",
        captions: true,
        targetLengthSec: answers.lengthSec || Math.round(primaryVideo.durationSec || 0),
      };
    } else if (primaryVideo) {
      const vidDur = Number(primaryVideo.durationSec || 0);
      const targetLengthSec = answers.lengthSec || Math.round(vidDur);
      const startSec =
        /\bbest\b/i.test(prompt) && vidDur > targetLengthSec + 3
          ? Math.max(0, Math.round((vidDur - targetLengthSec) * 0.25))
          : 0;
      recipe = {
        kind: matched.id === "beat_cut" && primaryAudio ? "beat_cut" : "reframe",
        sourcePath: primaryVideo.relPath,
        audioPath: primaryAudio?.relPath || "",
        aspect: answers.aspect || "9:16",
        startSec,
        targetLengthSec,
        titleText: extractExplicitOverlayTitle(prompt),
      };
    }
  }

  const requiredApps = [];
  if (matched.id === "three_d" && !installedSet.has("blender")) requiredApps.push("blender");
  if (matched.id === "capcut_app" && !installedSet.has("capcut")) requiredApps.push("capcut");
  if (matched.id === "resolve_app" && !installedSet.has("davinci_resolve")) requiredApps.push("davinci_resolve");

  return {
    workflowId: matched.id,
    routeHint,
    skills,
    tools,
    recipe,
    missingApps: requiredApps,
  };
}

export function buildIntakeState({
  coeditRoot = "",
  slug = "",
  prompt = "",
  detail = null,
  answersOverride = null,
  notes = "",
  speedProfile = "guided",
  availableApps = [],
  ffprobeFn = null,
} = {}) {
  const basePrompt = String(prompt || detail?.state?.user_prompt || "").trim();
  const media = probeInputsMetadata(detail?.files?.inputs || [], { coeditRoot, ffprobeFn });
  const det = detectAnswersFromPrompt(basePrompt, media, speedProfile);

  const mergedAnswers = {
    ...det.answers,
    ...(answersOverride && typeof answersOverride === "object" ? answersOverride : {}),
  };
  if (answersOverride && typeof answersOverride === "object") {
    // User explicitly confirmed or edited fields -> clear those from missingFields.
    det.missingFields = det.missingFields.filter((f) => !(f in answersOverride));
  }

  const routing = selectSkillsAndTools({
    prompt: basePrompt,
    answers: mergedAnswers,
    media,
    availableApps,
  });

  const confirmed = Boolean(answersOverride) || det.missingFields.length === 0;
  return {
    version: 1,
    slug,
    prompt: basePrompt,
    notes: String(notes || "").trim(),
    media,
    answers: mergedAnswers,
    detectedFields: det.detectedFields,
    missingFields: confirmed ? [] : det.missingFields,
    chipOptions: INTAKE_CHIP_OPTIONS,
    workflowId: routing.workflowId,
    routeHint: routing.routeHint,
    skills: routing.skills,
    tools: routing.tools,
    recipe: routing.recipe,
    missingApps: routing.missingApps,
    confirmed,
    updatedAtMs: Date.now(),
  };
}

export function buildIntakeQuestions(intake) {
  const fields = Array.isArray(intake?.missingFields) ? intake.missingFields : [];
  const opts = intake?.chipOptions || INTAKE_CHIP_OPTIONS;
  return fields
    .filter((f) => Array.isArray(opts[f]))
    .map((field) => ({
      field,
      label:
        field === "platform"
          ? "Where is this going?"
          : field === "mood"
          ? "What vibe?"
          : field === "lengthSec"
          ? "How long?"
          : field === "audioMode"
          ? "Audio style?"
          : "Speed?",
      options: opts[field],
      current: intake?.answers?.[field],
    }));
}
