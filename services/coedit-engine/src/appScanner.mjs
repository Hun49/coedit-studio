import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAugmentedEnv, findBinaryAsync, getProviderKeyStatus } from "./envPath.mjs";

const SCANNER_BUNDLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const EXTRA_CREATIVE_APPS = [
  { id: "obs", label: "OBS Studio", category: "Capture", controllable: true, bins: ["obs", "obs64", "obs64.exe"], macApps: ["OBS.app"], winDirs: ["obs-studio"] },
  { id: "gimp", label: "GIMP", category: "Image & Design", controllable: true, bins: ["gimp", "gimp-2.10", "gimp-2.99"], macApps: ["GIMP.app", "GIMP-2.10.app"], winDirs: ["GIMP 2"] },
  { id: "inkscape", label: "Inkscape", category: "Image & Design", controllable: true, bins: ["inkscape", "inkscape.exe"], macApps: ["Inkscape.app"], winDirs: ["Inkscape"] },
  { id: "krita", label: "Krita", category: "Image & Design", controllable: true, bins: ["krita", "krita.exe"], macApps: ["krita.app"], winDirs: ["Krita (x64)"] },
  { id: "audacity", label: "Audacity", category: "Audio", controllable: true, bins: ["audacity", "audacity.exe"], macApps: ["Audacity.app"], winDirs: ["Audacity"] },
  { id: "reaper", label: "REAPER", category: "Audio", controllable: true, bins: ["reaper", "reaper.exe"], macApps: ["REAPER.app"], winDirs: ["REAPER (x64)"] },
  { id: "kdenlive", label: "Kdenlive", category: "Video", controllable: true, bins: ["kdenlive", "kdenlive.exe"], macApps: ["kdenlive.app"], winDirs: ["kdenlive"] },
  { id: "shotcut", label: "Shotcut", category: "Video", controllable: true, bins: ["shotcut", "shotcut.exe"], macApps: ["Shotcut.app"], winDirs: ["Shotcut"] },
  { id: "handbrake", label: "HandBrake", category: "Video", controllable: false, bins: ["HandBrakeCLI", "handbrake"], macApps: ["HandBrake.app"], winDirs: ["HandBrake"] },
  { id: "vlc", label: "VLC", category: "Media Player", controllable: false, bins: ["vlc", "vlc.exe"], macApps: ["VLC.app"], winDirs: ["VideoLAN/VLC"] },
  { id: "figma", label: "Figma", category: "Design", controllable: true, bins: ["figma"], macApps: ["Figma.app"], winDirs: ["Figma"] },
  { id: "roblox_studio", label: "Roblox Studio", category: "3D & Game Studio", controllable: true, bins: ["RobloxStudio", "RobloxStudioBeta.exe"], macApps: ["RobloxStudio.app", "Roblox Studio.app"], winDirs: ["Roblox"] },
  { id: "roblox_player", label: "Roblox Player", category: "3D & Game Capture", controllable: true, bins: ["RobloxPlayer", "RobloxPlayerBeta.exe"], macApps: ["Roblox.app"], winDirs: ["Roblox"] },
  { id: "stick_man", label: "Stick Man 3D", category: "3D Stickman & Animation", controllable: true, bins: ["stick-man", "stick-man.exe"], macApps: ["Stick Man.app"], winDirs: [] },
  { id: "canva", label: "Canva", category: "Design & Social", controllable: true, bins: ["Canva"], macApps: ["Canva.app"], winDirs: ["Canva"] },
  { id: "cinema4d", label: "Cinema 4D", category: "3D & Motion", controllable: true, bins: ["c4d"], macApps: ["Cinema 4D.app", "Maxon Cinema 4D 2024/Cinema 4D.app"], winDirs: ["Maxon Cinema 4D"] },
  { id: "darktable", label: "darktable", category: "Photography", controllable: true, bins: ["darktable"], macApps: ["darktable.app"], winDirs: ["darktable"] },
  { id: "logic_pro", label: "Logic Pro", category: "Audio", controllable: true, bins: [], macApps: ["Logic Pro.app"], winDirs: [] },
  { id: "final_cut", label: "Final Cut Pro", category: "Video", controllable: true, bins: [], macApps: ["Final Cut Pro.app"], winDirs: [] },
];

const SKILL_DOMAINS = [
  { id: "directing", label: "Creative Directing", description: "Story hooks, 8-beat scripts, voiceover, subagent direction & reviews", match: ["coedit-vision-director", "coedit-directing-craft", "coedit-subagent-directing", "short-form-video-script", "hook-writer", "voice-builder", "video-directing", "video-scriptwriting", "voiceover", "narrative-design"] },
  { id: "motion", label: "Motion Graphics, Stickman & Launch", description: "HTML springs, 2D/3D stickman rigs, viral YouTube Three.js & Remotion", match: ["coedit-motion-graphics", "coedit-stickman-studio", "directing-stickman-videos", "explainer-video", "threejs-3d-graphics", "product-launch-motion", "coedit-remotion-motion"] },
  { id: "ui_graphic", label: "UI & Graphic Design", description: "Design systems, web UI, posters, banners, slides & SVGs", match: ["coedit-ui-graphic-design", "frontend-design", "brand-guidelines", "brand-profile", "design", "design-system", "banner-design", "brand", "slides", "design-and-templates", "thumbnail-design", "carousel-writer", "coedit-image-design", "coedit-adobe-suite"] },
  { id: "genai", label: "AI Video, Image, Multi-Source & Voice", description: "NanoBanana anchors, Veo/Omni, multi-source blending & TTS", match: ["coedit-genai-media", "coedit-multisource-production", "nanobanana-prompting", "omni-prompting", "gemini-omni-flash-api", "gemini-api-dev", "gemini-api-cli", "ai-video", "veo-3", "nano-banana", "ai-voiceover", "ai-music-and-sound"] },
  { id: "shortform", label: "Short-Form 9:16, Roblox & Editing", description: "Beat-synced cuts, Roblox Studio/Shorts/machinima, captions & NLEs", match: ["coedit-media-ffmpeg", "coedit-roblox-content", "roblox-brain", "roblox-studio-mcp", "roblox-development", "coedit-capcut-bridge", "capcut", "captions-and-clipping", "davinci-resolve"] },
  { id: "three_d", label: "3D & Product Renders", description: "Blender modeling, rigging, animation, lighting, cameras & previews", match: ["coedit-blender-studio", "blender-modeling", "blender-animation", "rigging-animation", "blender-motion-state-inspection"] },
  { id: "browser", label: "Browser & Web Apps", description: "OpenCode browse MCP, Antigravity chrome-devtools & Playwright", match: ["coedit-browser-control", "chrome-devtools", "playwright-cli"] },
  { id: "vision_qa", label: "Vision & Audio QA", description: "Type-matched video/image/audio QC, frames & waveforms", match: ["coedit-visual-qa", "computer-vision-opencv"] },
  { id: "rea_mcp", label: "App Discovery (REA & MCP)", description: "Legal app probing and local Python/Node MCP builders", match: ["coedit-mcp-factory", "reverse-engineer-anything", "mcp-builder", "find-skills"] },
  { id: "pc_control", label: "Desktop Control & Preflight", description: "Startup checks, consented UI Automation & accessibility", match: ["coedit-preflight", "coedit-pc-control", "windows-ui-automation", "winapp-ui-automation", "macos-accessibility", "linux-atspi2", "linux-at-spi2"] },
];

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve({ status: 124, stdout, stderr: `${stderr}\nTimed out` });
    }, opts.timeout || 12000);
    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.stderr?.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

async function pathExistsAsync(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function findLocalAppByGlobsAsync(appSpec, env) {
  const binHit = appSpec.bins.length > 0 ? await findBinaryAsync(appSpec.bins, env) : null;
  if (binHit) return binHit;
  if (process.platform === "darwin") {
    for (const appName of appSpec.macApps || []) {
      const p1 = path.join("/Applications", appName);
      if (await pathExistsAsync(p1)) return p1;
      const p2 = path.join(os.homedir(), "Applications", appName);
      if (await pathExistsAsync(p2)) return p2;
      const p3 = path.join(os.homedir(), ".coedit", "tools", "apps", appName);
      if (await pathExistsAsync(p3)) return p3;
    }
  } else if (process.platform === "win32") {
    const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
    for (const r of roots) {
      for (const rel of appSpec.winDirs || []) {
        const p = path.join(r, rel);
        if (await pathExistsAsync(p)) return p;
      }
    }
  } else {
    const desktopDirs = ["/usr/share/applications", path.join(os.homedir(), ".local", "share", "applications")];
    for (const d of desktopDirs) {
      try {
        for (const f of await readdir(d)) {
          if (f.toLowerCase().includes(appSpec.id.replace("_", "")) && f.endsWith(".desktop")) {
            return path.join(d, f);
          }
        }
      } catch {}
    }
  }
  return null;
}

const DEFAULT_TOOLING_CACHE = new Map();
const TOOLING_CACHE_TTL_MS = 30_000;

export function invalidateToolingCache(cache = DEFAULT_TOOLING_CACHE) {
  if (cache instanceof Map) {
    cache.clear();
  }
}

function statMtimeSync(p) {
  try {
    return Math.round(statSync(p).mtimeMs);
  } catch {
    return 0;
  }
}

async function statMtimeAsync(p) {
  try {
    const st = await stat(p);
    return Math.round(st.mtimeMs);
  } catch {
    return 0;
  }
}

function getSkillsWatchPaths(coeditRoot, fallbackRoot = "") {
  const paths = [
    path.join(coeditRoot, ".agents", "skills"),
    path.join(coeditRoot, "plugins", "coedit", "skills", "coedit-studio-guide", "SKILL.md"),
  ];
  if (fallbackRoot) {
    paths.push(
      path.join(fallbackRoot, ".agents", "skills"),
      path.join(fallbackRoot, "plugins", "coedit", "skills", "coedit-studio-guide", "SKILL.md")
    );
  }
  return paths;
}

function getMcpWatchPaths(coeditRoot, fallbackRoot = "") {
  const rels = [
    path.join("plugins", "coedit", "mcp_config.json"),
    ".mcp.json",
    path.join(".cursor", "mcp.json"),
    "opencode.json",
    path.join("mcp-servers", "custom"),
  ];
  const paths = rels.map((r) => path.join(coeditRoot, r));
  if (fallbackRoot) {
    for (const r of rels) paths.push(path.join(fallbackRoot, r));
  }
  return paths;
}

function buildSkillsFromMap(rawSkills) {
  const skills = [...rawSkills].sort((a, b) => a.id.localeCompare(b.id));
  const skillIds = new Set(skills.map((s) => s.id));
  const domains = SKILL_DOMAINS.map((d) => ({
    id: d.id,
    label: d.label,
    description: d.description,
    skills: d.match.filter((id) => skillIds.has(id)),
  })).filter((d) => d.skills.length > 0);
  return { skills, domains };
}

function parsePythonOrNodeMcpTools(src, isNode) {
  if (isNode) {
    const regMatches = [...src.matchAll(/server\.(?:registerTool|tool)\(\s*"([^"]+)"/g)].map((m) => m[1]);
    if (regMatches.length) return regMatches;
    return [...new Set([...src.matchAll(/\{\s*name:\s*"([a-z][a-z0-9_]+)"/g)].map((m) => m[1]))];
  }
  return [
    ...src.matchAll(
      /@mcp\.tool(?:\([^()]*?(?:\([^()]*\)[^()]*?)*\))?\s*(?:\r?\n\s*@[A-Za-z_][^\n]*\s*)*\r?\n\s*(?:async\s+)?def\s+([a-zA-Z0-9_]+)\s*\(/g
    ),
  ].map((m) => m[1]);
}

function buildDynamicMcpList(rawServers, coeditRoot) {
  const disabledSet = readDisabledServersSet(coeditRoot);
  return rawServers.map((srv) => ({
    ...srv,
    status: disabledSet.has(srv.name.toLowerCase()) ? "off" : "ready",
  }));
}

function readDisabledServersSet(coeditRoot) {
  const profilePath = path.join(coeditRoot, ".coedit", "workspace_profile.json");
  if (!existsSync(profilePath)) return new Set();
  try {
    const prof = JSON.parse(readFileSync(profilePath, "utf8"));
    const arr = Array.isArray(prof?.disabledServers) ? prof.disabledServers : [];
    return new Set(
      arr.map((s) => {
        const v = String(s || "").trim().toLowerCase();
        return v.startsWith("coedit-") ? v.slice(7) : v.startsWith("coedit_") ? v.slice(7) : v;
      }).filter(Boolean)
    );
  } catch {
    return new Set();
  }
}

export function listSkillsAndDomains(coeditRoot, fallbackRoot = "", { cache = DEFAULT_TOOLING_CACHE, force = false } = {}) {
  const cacheKey = `skills|${coeditRoot}|${fallbackRoot}`;
  const stamp = getSkillsWatchPaths(coeditRoot, fallbackRoot).map(statMtimeSync).join(",");
  const hit = !force && cache instanceof Map ? cache.get(cacheKey) : null;
  if (hit && hit.stamp === stamp && Date.now() - hit.ts < TOOLING_CACHE_TTL_MS) {
    return hit.value;
  }

  const primarySkills = path.join(coeditRoot, ".agents", "skills");
  const skillsDir = existsSync(primarySkills)
    ? primarySkills
    : fallbackRoot && existsSync(path.join(fallbackRoot, ".agents", "skills"))
    ? path.join(fallbackRoot, ".agents", "skills")
    : primarySkills;
  const effectiveRoot = skillsDir === primarySkills ? coeditRoot : fallbackRoot;
  const rawSkills = [];
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      const text = readFileSync(skillFile, "utf8");
      const m = text.match(/^name:\s*(.+)$/m);
      rawSkills.push({
        id: entry.name,
        name: m ? m[1].trim() : entry.name,
        group: entry.name.startsWith("coedit-") ? "CoEdit" : "Community",
        path: path.relative(effectiveRoot, skillFile),
      });
    }
  }
  const localGuide = path.join(coeditRoot, "plugins", "coedit", "skills", "coedit-studio-guide", "SKILL.md");
  const guidePath = existsSync(localGuide)
    ? localGuide
    : fallbackRoot
    ? path.join(fallbackRoot, "plugins", "coedit", "skills", "coedit-studio-guide", "SKILL.md")
    : localGuide;
  const guideRoot = guidePath === localGuide ? coeditRoot : fallbackRoot;
  if (existsSync(guidePath)) {
    rawSkills.push({
      id: "coedit-studio-guide",
      name: "coedit-studio-guide",
      group: "CoEdit",
      path: path.relative(guideRoot, guidePath),
    });
  }
  const result = buildSkillsFromMap(rawSkills);
  if (cache instanceof Map) {
    cache.set(cacheKey, { stamp, ts: Date.now(), value: result });
  }
  return result;
}

export async function listSkillsAndDomainsAsync(coeditRoot, fallbackRoot = "", { cache = DEFAULT_TOOLING_CACHE, force = false } = {}) {
  const cacheKey = `skills|${coeditRoot}|${fallbackRoot}`;
  const stamps = await Promise.all(getSkillsWatchPaths(coeditRoot, fallbackRoot).map(statMtimeAsync));
  const stamp = stamps.join(",");
  const hit = !force && cache instanceof Map ? cache.get(cacheKey) : null;
  if (hit && hit.stamp === stamp && Date.now() - hit.ts < TOOLING_CACHE_TTL_MS) {
    return hit.value;
  }

  const primarySkills = path.join(coeditRoot, ".agents", "skills");
  const hasPrimary = await pathExistsAsync(primarySkills);
  const fallbackSkills = fallbackRoot ? path.join(fallbackRoot, ".agents", "skills") : "";
  const skillsDir = hasPrimary
    ? primarySkills
    : fallbackSkills && (await pathExistsAsync(fallbackSkills))
    ? fallbackSkills
    : primarySkills;
  const effectiveRoot = skillsDir === primarySkills ? coeditRoot : fallbackRoot;
  let rawSkills = [];
  if (await pathExistsAsync(skillsDir)) {
    const entries = await readdir(skillsDir, { withFileTypes: true });
    rawSkills = (
      await Promise.all(
        entries
          .filter((entry) => entry.isDirectory())
          .map(async (entry) => {
            const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
            try {
              const text = await readFile(skillFile, "utf8");
              const m = text.match(/^name:\s*(.+)$/m);
              return {
                id: entry.name,
                name: m ? m[1].trim() : entry.name,
                group: entry.name.startsWith("coedit-") ? "CoEdit" : "Community",
                path: path.relative(effectiveRoot, skillFile),
              };
            } catch {
              return null;
            }
          })
      )
    ).filter(Boolean);
  }
  const localGuide = path.join(coeditRoot, "plugins", "coedit", "skills", "coedit-studio-guide", "SKILL.md");
  const guidePath = (await pathExistsAsync(localGuide))
    ? localGuide
    : fallbackRoot
    ? path.join(fallbackRoot, "plugins", "coedit", "skills", "coedit-studio-guide", "SKILL.md")
    : localGuide;
  const guideRoot = guidePath === localGuide ? coeditRoot : fallbackRoot;
  if (await pathExistsAsync(guidePath)) {
    rawSkills.push({
      id: "coedit-studio-guide",
      name: "coedit-studio-guide",
      group: "CoEdit",
      path: path.relative(guideRoot, guidePath),
    });
  }
  const result = buildSkillsFromMap(rawSkills);
  if (cache instanceof Map) {
    cache.set(cacheKey, { stamp, ts: Date.now(), value: result });
  }
  return result;
}

function resolveMcpEntryPath(roots, modArg) {
  const rootList = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
  const rel = String(modArg);
  const isNode = rel.endsWith(".mjs") || rel.endsWith(".js");
  const isDirectPy = rel.endsWith(".py");
  if (path.isAbsolute(rel) && existsSync(rel)) {
    return { isNode, entryPath: rel };
  }
  for (const root of rootList) {
    const directCandidate = path.join(root, rel);
    if ((isNode || isDirectPy) && existsSync(directCandidate)) {
      return { isNode, entryPath: directCandidate };
    }
    const mcpCandidate =
      isNode || isDirectPy
        ? path.join(root, "mcp-servers", rel)
        : path.join(root, "mcp-servers", rel, "server.py");
    if (existsSync(mcpCandidate)) {
      return { isNode, entryPath: mcpCandidate };
    }
  }
  const fallbackBase = rootList[0] || "";
  return {
    isNode,
    entryPath:
      isNode || isDirectPy
        ? path.join(fallbackBase, "mcp-servers", rel)
        : path.join(fallbackBase, "mcp-servers", rel, "server.py"),
  };
}

function extractMcpToolNames(roots, modArg) {
  if (!modArg) return [];
  const { isNode, entryPath } = resolveMcpEntryPath(roots, modArg);
  if (!existsSync(entryPath)) return [];
  try {
    return parsePythonOrNodeMcpTools(readFileSync(entryPath, "utf8"), isNode);
  } catch {
    return [];
  }
}

async function extractMcpToolNamesAsync(roots, modArg) {
  if (!modArg) return [];
  const { isNode, entryPath } = resolveMcpEntryPath(roots, modArg);
  try {
    return parsePythonOrNodeMcpTools(await readFile(entryPath, "utf8"), isNode);
  } catch {
    return [];
  }
}

const MCP_SOURCES = [
  { rel: path.join("plugins", "coedit", "mcp_config.json"), rootKey: "mcpServers" },
  { rel: ".mcp.json", rootKey: "mcpServers" },
  { rel: path.join(".cursor", "mcp.json"), rootKey: "mcpServers" },
  { rel: "opencode.json", rootKey: "mcp" },
];

export function listConfiguredMcpServers(coeditRoot, fallbackRoot = "", { cache = DEFAULT_TOOLING_CACHE, force = false } = {}) {
  const cacheKey = `mcp|${coeditRoot}|${fallbackRoot}`;
  const stamp = getMcpWatchPaths(coeditRoot, fallbackRoot).map(statMtimeSync).join(",");
  const hit = !force && cache instanceof Map ? cache.get(cacheKey) : null;
  if (hit && hit.stamp === stamp && Date.now() - hit.ts < TOOLING_CACHE_TTL_MS) {
    return buildDynamicMcpList(hit.value, coeditRoot);
  }

  const byName = new Map();
  for (const srcCfg of MCP_SOURCES) {
    const localCfg = path.join(coeditRoot, srcCfg.rel);
    const cfgPath = existsSync(localCfg)
      ? localCfg
      : fallbackRoot && existsSync(path.join(fallbackRoot, srcCfg.rel))
      ? path.join(fallbackRoot, srcCfg.rel)
      : "";
    if (!cfgPath) continue;
    const cfgRoot = cfgPath === localCfg ? coeditRoot : fallbackRoot;
    try {
      const data = JSON.parse(readFileSync(cfgPath, "utf8"));
      const mapObj = data?.[srcCfg.rootKey] || {};
      for (const [key, spec] of Object.entries(mapObj)) {
        const rawShort = key.startsWith("coedit-") ? key.slice(7) : key;
        const shortName = rawShort === "pc-control" || rawShort === "pc_control" ? "pc" : rawShort;
        const cmdArr = Array.isArray(spec.args) ? spec.args : Array.isArray(spec.command) ? spec.command : [];
        const modArg = cmdArr.length ? String(cmdArr[cmdArr.length - 1] || "") : "";
        if (byName.has(shortName)) continue;
        const toolNames = extractMcpToolNames([cfgRoot, coeditRoot, fallbackRoot], modArg);
        byName.set(shortName, {
          id: key,
          name: shortName,
          entrypoint: modArg,
          custom: String(modArg).startsWith("custom/") || String(modArg).endsWith("_mcp"),
          status: "ready",
          toolsCount: toolNames.length,
          tools: toolNames,
        });
      }
    } catch {}
  }
  const rawServers = [...byName.values()];
  if (cache instanceof Map) {
    cache.set(cacheKey, { stamp, ts: Date.now(), value: rawServers });
  }
  return buildDynamicMcpList(rawServers, coeditRoot);
}

export async function listConfiguredMcpServersAsync(coeditRoot, fallbackRoot = "", { cache = DEFAULT_TOOLING_CACHE, force = false } = {}) {
  const cacheKey = `mcp|${coeditRoot}|${fallbackRoot}`;
  const stamps = await Promise.all(getMcpWatchPaths(coeditRoot, fallbackRoot).map(statMtimeAsync));
  const stamp = stamps.join(",");
  const hit = !force && cache instanceof Map ? cache.get(cacheKey) : null;
  if (hit && hit.stamp === stamp && Date.now() - hit.ts < TOOLING_CACHE_TTL_MS) {
    return buildDynamicMcpList(hit.value, coeditRoot);
  }

  const byName = new Map();
  const pendingSpecs = [];
  for (const srcCfg of MCP_SOURCES) {
    const localCfg = path.join(coeditRoot, srcCfg.rel);
    const hasLocal = await pathExistsAsync(localCfg);
    const fallbackCfg = fallbackRoot ? path.join(fallbackRoot, srcCfg.rel) : "";
    const cfgPath = hasLocal
      ? localCfg
      : fallbackCfg && (await pathExistsAsync(fallbackCfg))
      ? fallbackCfg
      : "";
    if (!cfgPath) continue;
    const cfgRoot = cfgPath === localCfg ? coeditRoot : fallbackRoot;
    try {
      const data = JSON.parse(await readFile(cfgPath, "utf8"));
      const mapObj = data?.[srcCfg.rootKey] || {};
      for (const [key, spec] of Object.entries(mapObj)) {
        const rawShort = key.startsWith("coedit-") ? key.slice(7) : key;
        const shortName = rawShort === "pc-control" || rawShort === "pc_control" ? "pc" : rawShort;
        if (byName.has(shortName)) continue;
        const cmdArr = Array.isArray(spec.args) ? spec.args : Array.isArray(spec.command) ? spec.command : [];
        const modArg = cmdArr.length ? String(cmdArr[cmdArr.length - 1] || "") : "";
        byName.set(shortName, null);
        pendingSpecs.push({ key, shortName, modArg, cfgRoot });
      }
    } catch {}
  }

  const resolved = await Promise.all(
    pendingSpecs.map(async (item) => {
      const toolNames = await extractMcpToolNamesAsync([item.cfgRoot, coeditRoot, fallbackRoot], item.modArg);
      return {
        id: item.key,
        name: item.shortName,
        entrypoint: item.modArg,
        custom: String(item.modArg).startsWith("custom/") || String(item.modArg).endsWith("_mcp"),
        status: "ready",
        toolsCount: toolNames.length,
        tools: toolNames,
      };
    })
  );

  if (cache instanceof Map) {
    cache.set(cacheKey, { stamp, ts: Date.now(), value: resolved });
  }
  return buildDynamicMcpList(resolved, coeditRoot);
}

export function invalidateDiscoveryCache(cache) {
  if (!cache || typeof cache !== "object") return;
  cache.generation = (cache.generation || 0) + 1;
  cache.timestampMs = 0;
  cache.data = null;
  cache.inflight = null;
}

export async function runDeviceDiscovery(coeditRoot, { force = false, cache = null, pythonBridge = null } = {}) {
  if (!force && cache?.data && Date.now() - cache.timestampMs < 30_000) {
    return cache.data;
  }
  if (!force && cache?.inflight) {
    return cache.inflight;
  }

  const scanGen = cache ? cache.generation || 0 : 0;
  const runScan = async () => {
    const mcpPaths = [
      path.join(coeditRoot, "mcp-servers"),
      path.join(SCANNER_BUNDLE_ROOT, "mcp-servers"),
    ].filter((p, idx, arr) => existsSync(p) && arr.indexOf(p) === idx);
    const env = buildAugmentedEnv(
      {
        COEDIT_ROOT: coeditRoot,
        PYTHONPATH: mcpPaths.join(path.delimiter),
      },
      coeditRoot
    );

    // 1. CLI agents + core binaries concurrently without blocking the event loop
    const isWin = process.platform === "win32";
    const venvRel = isWin ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
    const localVenvPy = path.join(coeditRoot, venvRel);
    const venvReady = await pathExistsAsync(localVenvPy);
    const bundleVenvPy = path.join(SCANNER_BUNDLE_ROOT, venvRel);
    const venvPy = venvReady ? localVenvPy : (await pathExistsAsync(bundleVenvPy)) ? bundleVenvPy : "";

    const cliSpecs = [
      { id: "agy", label: "Antigravity CLI (agy)", bins: isWin ? ["agy.exe", "agy.cmd", "agy"] : ["agy"], freeInstall: false },
      { id: "opencode", label: "OpenCode CLI", bins: isWin ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"], freeInstall: true, npmPackage: "opencode-ai" },
      { id: "gemini", label: "Gemini CLI", bins: isWin ? ["gemini.exe", "gemini.cmd", "gemini"] : ["gemini"], freeInstall: true, npmPackage: "@google/gemini-cli" },
      { id: "claude", label: "Claude Code CLI", bins: isWin ? ["claude.exe", "claude.cmd", "claude"] : ["claude"], freeInstall: false },
      { id: "codex", label: "Codex CLI", bins: isWin ? ["codex.exe", "codex.cmd", "codex"] : ["codex"], freeInstall: false },
    ];

    const [
      cliAgents,
      uvBin,
      sysPy,
      nodeBin,
      reaBin,
      ffmpegBin,
      ffprobeBin,
      playwrightBin,
      browseBin,
    ] = await Promise.all([
      Promise.all(
        cliSpecs.map(async (spec) => {
          const exe = await findBinaryAsync(spec.bins, env);
          return {
            id: spec.id,
            label: spec.label,
            installed: Boolean(exe),
            executable: exe,
            freeInstall: Boolean(spec.freeInstall),
            npmPackage: spec.npmPackage || null,
          };
        })
      ),
      findBinaryAsync(isWin ? ["uv.exe", "uv"] : ["uv"], env),
      findBinaryAsync(isWin ? ["python.exe", "py.exe"] : ["python3", "python"], env),
      findBinaryAsync(isWin ? ["node.exe", "node.cmd", "node"] : ["node"], env),
      findBinaryAsync(isWin ? ["rea.cmd", "rea"] : ["rea"], env),
      findBinaryAsync(isWin ? ["ffmpeg.exe", "ffmpeg"] : ["ffmpeg"], env),
      findBinaryAsync(isWin ? ["ffprobe.exe", "ffprobe"] : ["ffprobe"], env),
      findBinaryAsync(isWin ? ["playwright.cmd", "playwright"] : ["playwright", "playwright-cli"], env),
      findBinaryAsync(isWin ? ["browse.exe", "browse.cmd"] : ["browse"], env),
    ]);
    const pyCmd = venvPy || sysPy;

    let pyInventory = null;
    if (pythonBridge) {
      const bridgeRes = await pythonBridge.call("discover_all_creative_apps", {}, { timeoutMs: 3500 }).catch(() => null);
      if (bridgeRes?.ok && bridgeRes.result && typeof bridgeRes.result === "object") {
        pyInventory = bridgeRes.result;
      }
    }
    if (!pyInventory && pyCmd) {
      const pyRes = await execAsync(
        pyCmd,
        ["-c", "import json; from common.platform_paths import discover_all_creative_apps; print(json.dumps(discover_all_creative_apps()))"],
        { cwd: coeditRoot, env, timeout: 3500 }
      );
      if (pyRes.status === 0 && pyRes.stdout.trim()) {
        try {
          pyInventory = JSON.parse(pyRes.stdout.trim());
        } catch {}
      }
    }

    const runtimes = {
      ...(pyInventory?.runtimes || {}),
      python: venvReady ? venvPy : sysPy || pyInventory?.runtimes?.python || null,
      node: nodeBin || pyInventory?.runtimes?.node || null,
      uv: uvBin || pyInventory?.runtimes?.uv || null,
      agy: cliAgents.find((c) => c.id === "agy")?.executable || pyInventory?.runtimes?.agy || null,
      rea: reaBin || pyInventory?.runtimes?.rea || null,
      ffmpeg: ffmpegBin || pyInventory?.runtimes?.ffmpeg || null,
      ffprobe: ffprobeBin || pyInventory?.runtimes?.ffprobe || null,
      faster_whisper: Boolean(pyInventory?.runtimes?.faster_whisper),
      venvReady,
    };

    const builtinApps = Object.entries(pyInventory?.apps || {}).map(([id, spec]) => ({
      id,
      label: id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      category: id === "blender" ? "3D & Motion" : id === "ffmpeg_media" ? "Short-Form 9:16" : "Creative App",
      installed: Boolean(spec?.installed),
      executable: spec?.executable || null,
      tier: spec?.tier || "Built-in",
      builtin: true,
      controllable: id !== "ffmpeg_media",
    }));

    const existingIds = new Set(builtinApps.map((a) => a.id));
    const extraApps = await Promise.all(
      EXTRA_CREATIVE_APPS.filter((a) => !existingIds.has(a.id)).map(async (spec) => {
        const hit = await findLocalAppByGlobsAsync(spec, env);
        return {
          id: spec.id,
          label: spec.label,
          category: spec.category,
          installed: Boolean(hit),
          executable: hit,
          tier: "Extra (REA / MCP Factory)",
          builtin: false,
          controllable: spec.controllable,
        };
      })
    );

    // Merge user-saved custom apps from .coedit/workspace_profile.json
    const profilePath = path.join(coeditRoot, ".coedit", "workspace_profile.json");
    let workspaceProfile = {};
    if (await pathExistsAsync(profilePath)) {
      try {
        workspaceProfile = JSON.parse(await readFile(profilePath, "utf8"));
      } catch {}
    }

    const customApps = await Promise.all(
      (workspaceProfile.customApps || [])
        .filter((item) => item && item.id)
        .map(async (item) => {
          const existsOnDisk = item.executable ? await pathExistsAsync(item.executable) : false;
          return {
            id: item.id,
            label: item.label || item.id,
            category: "Custom App",
            installed: existsOnDisk,
            executable: item.executable || null,
            tier: "Custom (MCP Factory)",
            builtin: false,
            controllable: true,
          };
        })
    );

    const allApps = [...builtinApps, ...extraApps, ...customApps];
    const providers = getProviderKeyStatus(coeditRoot, env);
    const homeDir = os.homedir();
    const osPermissions = pyInventory?.os_permissions || null;
    const appSurfacesDir = path.join(coeditRoot, ".coedit", "app_surfaces");
    const appSurfaces = [];
    if (existsSync(appSurfacesDir)) {
      try {
        for (const f of readdirSync(appSurfacesDir)) {
          if (!f.endsWith(".json") || f.startsWith(".")) continue;
          const doc = JSON.parse(readFileSync(path.join(appSurfacesDir, f), "utf8"));
          if (doc && doc.slug) {
            appSurfaces.push({
              slug: doc.slug,
              app: doc.app,
              recommendedTier: doc.recommended_tier,
              fastLoadStrategy: doc.fast_load_strategy,
              officialMcpHint: doc.official_mcp_hint || null,
            });
          }
        }
      } catch {}
    }
    const browser = {
      opencodeBrowse: Boolean(browseBin || (await pathExistsAsync(path.join(homeDir, ".config", "opencode", "opencode.jsonc")))),
      chromeDevtools: Boolean(
        (await pathExistsAsync(path.join(homeDir, ".gemini", "config", "mcp_config.json"))) ||
          (await pathExistsAsync(path.join(homeDir, ".gemini", "config", "plugins", "chrome-devtools-plugin")))
      ),
      chromeCdpReady: Boolean(
        await pathExistsAsync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome") ||
          await pathExistsAsync("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser") ||
          existsSync(path.join(homeDir, ".coedit", "browser_cdp.json"))
      ),
      playwright: Boolean(playwrightBin || runtimes.playwright),
    };
    const coreBlocked = !runtimes.python || !runtimes.ffmpeg || !runtimes.ffprobe;
    const result = {
      ok: !coreBlocked,
      status: coreBlocked ? "blocked" : runtimes.rea ? "ready" : "ready_with_warnings",
      platform: process.platform,
      arch: os.arch(),
      coeditRoot,
      cliAgents,
      runtimes,
      providers,
      browser,
      osPermissions,
      appSurfaces,
      apps: allApps,
      workspaceProfile,
      scannedAtMs: Date.now(),
    };
    if (cache && (cache.generation || 0) === scanGen) {
      cache.timestampMs = Date.now();
      cache.data = result;
    }
    return result;
  };

  if (cache) {
    const inflightPromise = runScan().finally(() => {
      if (cache.inflight === inflightPromise) {
        cache.inflight = null;
      }
    });
    cache.inflight = inflightPromise;
    return inflightPromise;
  }
  return runScan();
}

export function readCoeditStateFiles(coeditRoot) {
  const readSafe = (rel, fallback) => {
    const p = path.join(coeditRoot, ".coedit", rel);
    if (!existsSync(p)) return fallback;
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      return fallback;
    }
  };
  const uiLockRaw = readSafe("ui_lock.json", null);
  const now = Date.now();
  const uiLock =
    uiLockRaw && now < Number(uiLockRaw.expires_at_ms || 0)
      ? { locked: true, lock: uiLockRaw }
      : { locked: false, lock: null };

  const qaState = readSafe("qa_state.json", { history: [], targets: {} });
  const consent = readSafe("consent.json", { grants: {} });
  const profile = readSafe("workspace_profile.json", {});
  const preflight = readSafe("preflight.json", null);
  const capabilityRequests = readSafe("capability_requests.json", { requests: [] }).requests || [];
  const installedCapabilities = readSafe("installed_capabilities.json", { items: [] }).items || [];
  return { uiLock, qaState, consent, profile, preflight, capabilityRequests, installedCapabilities };
}

export function readProjectTimestampStat(filePath) {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}
