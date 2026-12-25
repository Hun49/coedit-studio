/* CoEdit UI helpers: icons, escaping, markdown, formatters, semantic maps. */

export function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  "arrow-up": '<path d="M12 19V5M6 11l6-6 6 6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  "panel-left": '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  "panel-left-open":
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 9l-3 3 3 3"/>',
  "panel-right": '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  "panel-right-open":
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16M9 9l3 3-3 3"/>',
  settings:
    '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
  download: '<path d="M12 4v11M7 11l5 5 5-5"/><path d="M5 19h14"/>',
  refresh:
    '<path d="M20 12a8 8 0 1 1-2.35-5.65"/><path d="M20 4v4h-4"/>',
  "chevron-right": '<path d="M9 6l6 6-6 6"/>',
  "chevron-down": '<path d="M6 9l6 6 6-6"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  "alert-triangle":
    '<path d="M12 4l9.2 15.2H2.8z"/><path d="M12 10v4"/><path d="M12 17.2h.01"/>',
  "alert-circle":
    '<circle cx="12" cy="12" r="8.5"/><path d="M12 8v5"/><path d="M12 16.2h.01"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  "check-circle":
    '<circle cx="12" cy="12" r="8.5"/><path d="M8.2 12.4l2.6 2.6 5-5.4"/>',
  message: '<path d="M4 5h16v11H9l-5 4z"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  terminal: '<path d="M5 8l4 4-4 4"/><path d="M12 16h7"/>',
  paperclip:
    '<path d="M20 11.5l-7.6 7.6a4 4 0 0 1-5.7-5.7l8-8a2.7 2.7 0 0 1 3.8 3.8l-8 8a1.3 1.3 0 0 1-1.9-1.9l7-7"/>',
  square: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  play: '<path d="M8 5.5v13l10-6.5z" fill="currentColor" stroke="none"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  "file-text":
    '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h6"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3"/>',
  image:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-5 4 4 3-3 4 4"/>',
  music:
    '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
  box: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5"/><path d="M12 12v9"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.2 7.6-8 9-4.8-1.4-8-4.5-8-9V6z"/><path d="M9 12l2.2 2.2L15.5 10"/>',
  sparkle:
    '<path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7z"/><path d="M18.5 16l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
  wrench:
    '<path d="M14.7 6.3a4 4 0 0 0-5.1 5.1L4 17l3 3 5.6-5.6a4 4 0 0 0 5.1-5.1l-2.5 2.5-2.5-2.5z"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.3 3.8 5.2 3.8 8.5s-1.3 6.2-3.8 8.5c-2.5-2.3-3.8-5.2-3.8-8.5s1.3-6.2 3.8-8.5z"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"/>',
  "arrow-right": '<path d="M5 12h14M13 6l6 6-6 6"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>',
};

export function icon(name, size = 16) {
  const paths = ICONS[name] || ICONS.info;
  return `<svg class="ico ico-${name}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

/* ---------- formatters ---------- */

export function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "";
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function relTime(ms) {
  const t = Number(ms) || 0;
  if (!t) return "";
  const diff = Date.now() - t;
  if (diff < 45000) return "just now";
  if (diff < 3600000) return `${Math.max(1, Math.round(diff / 60000))}m ago`;
  if (diff < 86400000) return `${Math.round(diff / 3600000)}h ago`;
  if (diff < 86400000 * 7) return `${Math.round(diff / 86400000)}d ago`;
  try {
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

export function fmtDuration(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s)) return "";
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return `${m}:${String(r).padStart(2, "0")}`;
}

export const PHASES = {
  intake: { label: "Intake", tone: "yellow", dot: "yellow" },
  brief_pending: { label: "Brief pending", tone: "yellow", dot: "yellow" },
  production: { label: "Production", tone: "blue", dot: "blue" },
  preview_pending: { label: "Preview pending", tone: "cyan", dot: "cyan" },
  final_render: { label: "Final render", tone: "blue", dot: "blue" },
  qa_pending: { label: "QA pending", tone: "blue", dot: "blue" },
  delivered: { label: "Delivered", tone: "green", dot: "green" },
};

export function phaseInfo(phase) {
  return PHASES[phase] || { label: String(phase || "Intake").replaceAll("_", " "), tone: "yellow", dot: "yellow" };
}

export function phaseDotClass(phase) {
  return phaseInfo(phase).dot;
}

export const APP_LABELS = {
  ffmpeg_media: "FFmpeg",
  capcut: "CapCut",
  blender: "Blender",
  davinci_resolve: "DaVinci Resolve",
  photoshop: "Photoshop",
  after_effects: "After Effects",
  premiere_pro: "Premiere Pro",
  illustrator: "Illustrator",
  obs: "OBS Studio",
  gimp: "GIMP",
  inkscape: "Inkscape",
  krita: "Krita",
  audacity: "Audacity",
  reaper: "REAPER",
  kdenlive: "Kdenlive",
  shotcut: "Shotcut",
  handbrake: "HandBrake",
  vlc: "VLC",
  figma: "Figma",
  roblox_studio: "Roblox Studio",
  roblox: "Roblox Player",
  stick_man: "Stick Man 3D",
  canva: "Canva",
  cinema4d: "Cinema 4D",
  darktable: "darktable",
  logic_pro: "Logic Pro",
  final_cut: "Final Cut Pro",
};

export function friendlyAppName(app) {
  const id = typeof app === "string" ? app : app?.id;
  if (id && APP_LABELS[id]) return APP_LABELS[id];
  return (typeof app === "object" && app?.label) || id || "App";
}

export function appTierLabel(app) {
  const id = app?.id;
  if (id === "ffmpeg_media") return "Video, captions & thumbnails";
  if (id === "capcut") return "Prepare drafts & sync exports";
  if (id === "blender") return "3D scenes & product shots";
  if (id === "roblox_studio") return "StudioMCP, Luau scripts & playtests";
  if (id === "roblox") return "Roblox gameplay capture";
  if (id === "stick_man") return "3D stick-figure rigs, .glb & MCP";
  if (id === "davinci_resolve") return "Timeline grading & delivery";
  if (["photoshop", "after_effects", "premiere_pro", "illustrator"].includes(id)) return "Adobe creative suite";
  if (app?.category) return app.category;
  return "";
}

export function installHint(id, platform) {
  const mac = platform === "darwin";
  const win = platform === "win32";
  const hints = {
    ffmpeg_media: mac ? "brew install ffmpeg" : win ? "winget install Gyan.FFmpeg" : "sudo apt install ffmpeg",
    node: mac ? "brew install node" : win ? "winget install OpenJS.NodeJS.LTS" : "Install Node.js 22 LTS from nodejs.org",
    uv: mac ? "brew install uv" : win ? "winget install astral-sh.uv" : "Install uv via astral.sh",
    blender: mac
      ? "brew install --cask blender"
      : win
      ? "winget install BlenderFoundation.Blender"
      : "sudo snap install blender --classic",
    roblox_studio: mac
      ? "brew install --cask robloxstudio"
      : win
      ? "Install Roblox Studio from create.roblox.com"
      : "Use Roblox Studio on macOS/Windows",
    roblox: mac ? "brew install --cask roblox" : "Install Roblox from roblox.com",
    stick_man: "Download Stick Man 3D (LynnColeArt/stickman) from github.com/LynnColeArt/stickman/releases",
    canva: mac ? "Use Canva Web in Chrome CDP or install Canva Desktop" : "Use Canva Web in Chrome CDP",
    capcut: "Install CapCut Desktop from capcut.com and open it once.",
    davinci_resolve: "Install DaVinci Resolve, then enable External Scripting in Preferences.",
    photoshop: "Install Adobe Photoshop via Creative Cloud.",
    after_effects: "Install Adobe After Effects via Creative Cloud.",
    premiere_pro: "Install Adobe Premiere Pro via Creative Cloud.",
    illustrator: "Install Adobe Illustrator via Creative Cloud.",
    rea: "npm install -g rea-agents && rea setup --client antigravity",
    faster_whisper: "uv sync --extra captions",
    playwright: "uv sync --extra motion && .venv/bin/playwright install chromium",
    obs: "Download OBS Studio from obsproject.com.",
    gimp: "Install GIMP from gimp.org.",
    inkscape: "Install Inkscape from inkscape.org.",
  };
  return hints[id] || "";
}

export const CONSENT_DEFS = [
  {
    key: "capcut",
    label: "CapCut Desktop",
    desc: "Prepare drafts in your CapCut projects folder and open them for you.",
    needsApp: "capcut",
  },
  {
    key: "blender",
    label: "Blender live bridge",
    desc: "Control an open Blender scene through the official add-on.",
    needsApp: "blender",
  },
  {
    key: "adobe",
    label: "Adobe apps",
    desc: "Run ExtendScript in Photoshop, After Effects, Premiere, or Illustrator.",
    needsAppAny: ["photoshop", "after_effects", "premiere_pro", "illustrator"],
  },
  {
    key: "davinci_resolve",
    label: "DaVinci Resolve",
    desc: "Build timelines through Resolve's official scripting API.",
    needsApp: "davinci_resolve",
  },
  {
    key: "all-desktop-apps",
    label: "Desktop control",
    desc: "Click and type in other apps when a task has no API.",
    always: true,
  },
  {
    key: "browser",
    label: "Browser automation",
    desc: "Control Figma, Canva, or Penpot in a browser (pauses for login/2FA).",
    always: true,
  },
  {
    key: "coedit-toolchain",
    label: "Managed runtime installer",
    desc: "Download and update Node, uv, FFmpeg, Playwright & approved tools in ~/.coedit/tools.",
    always: true,
  },
  {
    key: "mcp-factory",
    label: "MCP factory",
    desc: "Scaffold and register connectors for apps that aren't listed yet.",
    always: true,
  },
];

/* ---------- markdown (escaped, no raw HTML passes through) ---------- */

function inlineMd(raw) {
  let s = esc(raw);
  const slots = [];
  const stash = (html) => {
    const token = `\u0000S${slots.length}\u0000`;
    slots.push(html);
    return token;
  };
  s = s.replace(/`([^`]+)`/g, (_m, code) => stash(`<code>${code}</code>`));
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const safeUrl = url.replaceAll('"', "&quot;");
    return stash(`<a href="${safeUrl}" target="_blank" rel="noreferrer noopener">${label}</a>`);
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[\s(])_([^_\s][^_]*)_(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");
  s = s.replace(/\u0000S(\d+)\u0000/g, (_m, i) => slots[Number(i)] || "");
  return s;
}

const CALLOUT_LABELS = {
  IMPORTANT: { tone: "important", label: "IMPORTANT", icon: "info" },
  WARNING: { tone: "warning", label: "WARNING", icon: "alert-triangle" },
  DANGER: { tone: "danger", label: "DANGER", icon: "alert-circle" },
  GOOD: { tone: "good", label: "GOOD", icon: "check-circle" },
  DONE: { tone: "good", label: "DONE", icon: "check-circle" },
  SUCCESS: { tone: "good", label: "SUCCESS", icon: "check-circle" },
};

export function calloutHtml({ tone, label, iconName, bodyHtml, actionsHtml = "" }) {
  return `<div class="callout ${esc(tone)}" role="${tone === "danger" ? "alert" : "status"}">
    <span class="callout-icon">${icon(iconName, 16)}</span>
    <div class="callout-content">
      <span class="callout-label">${esc(label)}</span>
      <div class="callout-text">${bodyHtml}</div>
      ${actionsHtml ? `<div class="callout-actions">${actionsHtml}</div>` : ""}
    </div>
  </div>`;
}

/**
 * Splits markdown into independent top-level block chunks separated by blank lines outside fenced code blocks.
 * `chunks.map(renderMarkdown).join("")` produces the same output as `renderMarkdown(md)` while letting streaming UI
 * cache already-completed leading blocks cleanly.
 */
export function splitMarkdownBlocks(md) {
  const text = String(md ?? "").replace(/\r\n?/g, "\n");
  if (!text) return [];
  const lines = text.split("\n");
  const blocks = [];
  let buf = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    if (!inFence && !line.trim() && buf.some((l) => l.trim())) {
      blocks.push(buf.join("\n"));
      buf = [];
      continue;
    }
    buf.push(line);
  }
  if (buf.length && buf.some((l) => l.trim())) {
    blocks.push(buf.join("\n"));
  }
  return blocks;
}

export function renderMarkdown(md) {
  const text = String(md ?? "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const out = [];
  let i = 0;

  const isBlockStart = (ln) =>
    /^\s*```/.test(ln) ||
    /^\s*#{1,3}\s+/.test(ln) ||
    /^\s*>\s?/.test(ln) ||
    /^\s*[-*]\s+/.test(ln) ||
    /^\s*\d+\.\s+/.test(ln);

  while (i < lines.length) {
    const line = lines[i];

    // fenced code
    if (/^\s*```/.test(line)) {
      const lang = line.trim().replace(/^```/, "").trim();
      const buf = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1;
      out.push(
        `<pre><code${lang ? ` data-lang="${esc(lang)}"` : ""}>${esc(buf.join("\n"))}</code></pre>`
      );
      continue;
    }

    // blank
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // heading
    const hm = /^\s*(#{1,3})\s+(.*)$/.exec(line);
    if (hm) {
      const lvl = hm[1].length;
      out.push(`<h${lvl}>${inlineMd(hm[2].trim())}</h${lvl}>`);
      i += 1;
      continue;
    }

    // blockquote / callout
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const marker = /^\[!(\w+)\]\s*(.*)$/i.exec((qLines[0] || "").trim());
      if (marker && CALLOUT_LABELS[marker[1].toUpperCase()]) {
        const meta = CALLOUT_LABELS[marker[1].toUpperCase()];
        const rest = [marker[2], ...qLines.slice(1)].filter((l) => l !== undefined);
        const innerLines = rest.join("\n").trim();
        const bodyHtml = innerLines
          .split(/\n{2,}/)
          .map((chunk) => `<p>${chunk.split("\n").map(inlineMd).join("<br>")}</p>`)
          .join("");
        out.push(calloutHtml({ tone: meta.tone, label: meta.label, iconName: meta.icon, bodyHtml }));
      } else {
        out.push(`<blockquote>${qLines.map(inlineMd).join("<br>")}</blockquote>`);
      }
      continue;
    }

    // unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${inlineMd(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${inlineMd(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // paragraph
    const pLines = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      pLines.push(lines[i]);
      i += 1;
    }
    if (pLines.length) out.push(`<p>${pLines.map(inlineMd).join("<br>")}</p>`);
  }
  return out.join("");
}

export function prettyJson(value, maxLen = 1600) {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text == null) return "";
  return text.length > maxLen ? `${text.slice(0, maxLen)}\n…` : text;
}

export function toolSummary(tool) {
  const state = String(tool?.state || "").toUpperCase();
  if (state === "ERROR" || tool?.error) return "error";
  if (state === "DONE" || state === "SUCCESS" || state === "COMPLETED" || !state) return "done";
  if (state === "ACTIVE" || state === "RUNNING" || state === "IN_PROGRESS" || state === "PENDING") return "active";
  return "done";
}

export function attachKind(att) {
  if (att && typeof att === "object" && att.kind) return att.kind;
  const name = String(typeof att === "string" ? att : att?.name || "").toLowerCase();
  if (/\.(mp4|mov|webm|mkv|avi|m4v)$/.test(name)) return "video";
  if (/\.(png|jpe?g|webp|gif|svg|bmp|tiff)$/.test(name)) return "image";
  if (/\.(mp3|wav|m4a|aac|flac|ogg)$/.test(name)) return "audio";
  if (/\.(glb|gltf|obj|fbx|stl)$/.test(name)) return "3d";
  return "text";
}

export function kindIcon(kind) {
  if (kind === "video") return "video";
  if (kind === "image") return "image";
  if (kind === "audio") return "music";
  if (kind === "3d") return "box";
  return "file-text";
}

export function qaBadge(h) {
  const summary = h?.summary || {};
  const warnings = Array.isArray(summary.warnings) ? summary.warnings : [];
  const failed = h?.passed === false || summary.passed === false;
  if (!failed && summary.ok !== false) return { cls: "pass", label: "PASS" };
  if (warnings.length > 0 || summary.ok === true) return { cls: "warn", label: "WARN" };
  return { cls: "fail", label: "FAIL" };
}
