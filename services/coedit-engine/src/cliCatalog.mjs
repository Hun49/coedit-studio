import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildAugmentedEnv, findBinaryAsync } from "./envPath.mjs";

const execFileAsync = promisify(execFile);
const CLI_CATALOG_TTL_MS = 5 * 60 * 1000;

const PROVIDER_LABELS = {
  "opencode-go": "OpenCode Go",
  opencode: "OpenCode",
  google: "Google",
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  antigravity: "Antigravity",
};

const PRIORITY_PROVIDERS = ["opencode-go", "opencode", "google", "anthropic", "openai"];

const AGY_EFFORTS = ["auto", "none", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_EFFORTS = ["default", "low", "medium", "high", "xhigh", "max"];

const CURATED_CLAUDE_MODELS = [
  { id: "sonnet", label: "Claude Sonnet (latest)", provider: "anthropic", efforts: ["default", "low", "medium", "high", "max"] },
  { id: "opus", label: "Claude Opus (latest)", provider: "anthropic", efforts: ["default", "low", "medium", "high", "max"] },
  { id: "haiku", label: "Claude Haiku (latest)", provider: "anthropic", efforts: ["default", "low", "medium", "high"] },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", provider: "anthropic", efforts: ["default", "low", "medium", "high", "max"] },
  { id: "claude-opus-4-6", label: "Claude Opus 4.6", provider: "anthropic", efforts: ["default", "low", "medium", "high", "max"] },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", provider: "anthropic", efforts: ["default", "low", "medium", "high"] },
];

const CURATED_GEMINI_MODELS = [
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", provider: "google", efforts: [] },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", provider: "google", efforts: [] },
  { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview", provider: "google", efforts: [] },
  { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview", provider: "google", efforts: [] },
];

function stripAnsi(raw) {
  return String(raw || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

function formatProviderLabel(id) {
  const clean = String(id || "").trim();
  const low = clean.toLowerCase();
  if (PROVIDER_LABELS[low]) return PROVIDER_LABELS[low];
  return clean
    .split(/[-_]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

function formatModelShortLabel(rawId) {
  return String(rawId || "")
    .split("/")
    .pop()
    .trim();
}

export function parseAgyModelsOutput(rawOutput) {
  const clean = stripAnsi(rawOutput);
  const models = [];
  const seen = new Set();
  for (const seg of clean.split(/[\r\n]+/)) {
    const line = seg.replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+/, "").trim();
    if (!line || /fetching available models/i.test(line)) continue;
    if (/^(usage|error|available|warning)[:\s]/i.test(line)) continue;
    const match = /^([a-z0-9][a-z0-9._:/-]+)(?:\t+|\s{2,})(.+)$/i.exec(line);
    const id = match ? match[1].trim() : /^[a-z0-9][a-z0-9._:/-]+$/i.test(line) ? line : "";
    const label = match ? match[2].trim() : id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: label || id,
      provider: "antigravity",
      efforts: [...AGY_EFFORTS],
    });
  }
  return {
    providers: models.length ? [{ id: "antigravity", label: "Antigravity", count: models.length }] : [],
    models,
  };
}

function extractOpenCodeModelMeta(metaCache, provider, modelId) {
  const entry = metaCache?.[provider]?.models?.[modelId];
  if (!entry || typeof entry !== "object") {
    return { label: modelId, efforts: [...DEFAULT_EFFORTS] };
  }
  const label = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : modelId;
  let effortVals = [];
  if (Array.isArray(entry.reasoning_options)) {
    for (const opt of entry.reasoning_options) {
      if (opt?.type === "effort" && Array.isArray(opt.values)) {
        for (const v of opt.values) {
          const sv = String(v || "").trim().toLowerCase();
          if (sv && !effortVals.includes(sv)) effortVals.push(sv);
        }
      }
    }
  }
  let efforts;
  if (effortVals.length > 0) {
    efforts = ["default", ...effortVals];
  } else if (entry.reasoning === false) {
    efforts = ["default"];
  } else {
    efforts = [...DEFAULT_EFFORTS];
  }
  return { label, efforts };
}

export function parseOpenCodeModelsOutput(rawOutput, metaCache = null) {
  const clean = stripAnsi(rawOutput);
  const models = [];
  const providerCounts = new Map();
  const seen = new Set();

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("INFO") || line.startsWith("WARN") || line.startsWith("ERROR")) continue;
    const token = line.split(/\s+/)[0];
    if (!token.includes("/") || token.includes("://")) continue;
    const slashIdx = token.indexOf("/");
    const provider = token.slice(0, slashIdx).trim();
    const modelId = token.slice(slashIdx + 1).trim();
    if (!provider || !modelId || seen.has(token)) continue;
    seen.add(token);

    const meta = extractOpenCodeModelMeta(metaCache, provider, modelId);
    models.push({
      id: token,
      modelId,
      label: meta.label,
      provider,
      efforts: meta.efforts,
    });
    providerCounts.set(provider, (providerCounts.get(provider) || 0) + 1);
  }

  const orderedProviders = [...providerCounts.keys()].sort((a, b) => {
    const ia = PRIORITY_PROVIDERS.indexOf(a);
    const ib = PRIORITY_PROVIDERS.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  const providers = orderedProviders.map((id) => ({
    id,
    label: formatProviderLabel(id),
    count: providerCounts.get(id) || 0,
  }));

  return { providers, models };
}

export function parseCodexModelsCache(rawDoc) {
  const list = Array.isArray(rawDoc?.models) ? rawDoc.models : [];
  if (!list.length) return { providers: [], models: [] };
  const listed = list.filter((m) => m && m.slug && m.visibility !== "hide");
  const picked = listed.length > 0 ? listed : list.filter((m) => m && m.slug);
  const models = [];
  const seen = new Set();
  for (const m of picked) {
    const id = String(m.slug || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawEfforts = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels.map((r) => String(r?.effort || "").trim().toLowerCase()).filter(Boolean)
      : [];
    const efforts = rawEfforts.length ? ["default", ...rawEfforts] : [...DEFAULT_EFFORTS];
    models.push({
      id,
      label: typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : id,
      provider: "openai",
      efforts,
    });
  }
  return {
    providers: models.length ? [{ id: "openai", label: "OpenAI", count: models.length }] : [],
    models,
  };
}

function getDefaultCachePaths() {
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const xdgCache = process.env.XDG_CACHE_HOME ? path.resolve(process.env.XDG_CACHE_HOME) : path.join(home, ".cache");
  const localAppData = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA) : "";
  return {
    opencodeModelsJson: [
      path.join(xdgCache, "opencode", "models.json"),
      ...(isWin && localAppData ? [path.join(localAppData, "opencode", "cache", "models.json")] : []),
      path.join(home, ".cache", "opencode", "models.json"),
    ],
    codexModelsJson: [
      ...(process.env.CODEX_HOME ? [path.join(path.resolve(process.env.CODEX_HOME), "models_cache.json")] : []),
      path.join(home, ".codex", "models_cache.json"),
    ],
    claudeSettingsJson: [path.join(home, ".claude", "settings.json")],
    geminiSettingsJson: [path.join(home, ".gemini", "settings.json")],
  };
}

async function readFirstJson(candidates = []) {
  for (const p of candidates) {
    if (!p || !existsSync(p)) continue;
    try {
      return JSON.parse(await readFile(p, "utf8"));
    } catch {}
  }
  return null;
}

async function defaultExec(bin, args, opts = {}) {
  const isWin = process.platform === "win32";
  const useShell = isWin && /\.(cmd|bat)$/i.test(String(bin || ""));
  return execFileAsync(bin, args, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    shell: useShell,
    ...opts,
  });
}

const DRIVER_SPECS = [
  { id: "agy", label: "Antigravity CLI (agy)", bins: process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"] },
  { id: "opencode", label: "OpenCode CLI", bins: process.platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"] },
  { id: "claude", label: "Claude Code CLI", bins: process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"] },
  { id: "codex", label: "Codex CLI", bins: process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"] },
  { id: "gemini", label: "Gemini CLI", bins: process.platform === "win32" ? ["gemini.exe", "gemini.cmd", "gemini"] : ["gemini"] },
];

export async function probeCliModelsForDriver(
  driverId,
  { coeditRoot, env, exe = "", execImpl = null, cachePaths = null } = {}
) {
  const d = String(driverId || "").toLowerCase();
  const runCmd = execImpl || defaultExec;
  const paths = cachePaths || getDefaultCachePaths();
  const spec = DRIVER_SPECS.find((s) => s.id === d);
  const bin = exe || (spec ? await findBinaryAsync(spec.bins, env) : null);
  const installed = Boolean(bin);

  if (d === "agy") {
    let parsed = { providers: [], models: [] };
    let error = "";
    if (bin) {
      try {
        const res = await runCmd(bin, ["models"], { cwd: coeditRoot, env, timeout: 10_000 });
        parsed = parseAgyModelsOutput(`${res.stdout || ""}\n${res.stderr || ""}`);
      } catch (err) {
        error = err?.message || "Failed to query agy models";
      }
    }
    return {
      id: "agy",
      label: spec?.label || "agy",
      installed,
      executable: bin || null,
      supportsProvider: false,
      supportsEffort: true,
      allowCustomModel: true,
      defaultEffort: "auto",
      efforts: [...AGY_EFFORTS],
      providers: parsed.providers,
      models: parsed.models,
      ...(error ? { error } : {}),
    };
  }

  if (d === "opencode") {
    let parsed = { providers: [], models: [] };
    let error = "";
    if (bin) {
      try {
        const [modelsRes, metaCache] = await Promise.all([
          runCmd(bin, ["models"], { cwd: coeditRoot, env, timeout: 10_000 }),
          readFirstJson(paths.opencodeModelsJson),
        ]);
        parsed = parseOpenCodeModelsOutput(`${modelsRes.stdout || ""}`, metaCache);
      } catch (err) {
        error = err?.message || "Failed to query opencode models";
      }
    }
    return {
      id: "opencode",
      label: spec?.label || "OpenCode",
      installed,
      executable: bin || null,
      supportsProvider: true,
      supportsEffort: true,
      effortMode: "variant",
      allowCustomModel: true,
      defaultEffort: "default",
      efforts: [...DEFAULT_EFFORTS],
      providers: parsed.providers,
      models: parsed.models,
      ...(error ? { error } : {}),
    };
  }

  if (d === "codex") {
    const cacheDoc = await readFirstJson(paths.codexModelsJson);
    const parsed = parseCodexModelsCache(cacheDoc);
    return {
      id: "codex",
      label: spec?.label || "Codex CLI",
      installed,
      executable: bin || null,
      supportsProvider: false,
      supportsEffort: true,
      allowCustomModel: true,
      defaultEffort: "default",
      efforts: [...DEFAULT_EFFORTS],
      providers: parsed.providers,
      models: parsed.models,
    };
  }

  if (d === "claude") {
    const cfg = await readFirstJson(paths.claudeSettingsJson);
    let models = [...CURATED_CLAUDE_MODELS];
    const configuredModel = typeof cfg?.model === "string" ? cfg.model.trim() : "";
    if (configuredModel && !models.some((m) => m.id === configuredModel)) {
      models = [{ id: configuredModel, label: `${configuredModel} (configured)`, provider: "anthropic", efforts: ["default", "low", "medium", "high", "max"] }, ...models];
    }
    let supportsEffort = true;
    if (bin) {
      try {
        const helpRes = await runCmd(bin, ["--help"], { cwd: coeditRoot, env, timeout: 4000 });
        supportsEffort = /--effort\b/i.test(`${helpRes.stdout || ""}\n${helpRes.stderr || ""}`);
      } catch {}
    }
    return {
      id: "claude",
      label: spec?.label || "Claude Code CLI",
      installed,
      executable: bin || null,
      supportsProvider: false,
      supportsEffort,
      allowCustomModel: true,
      defaultEffort: "default",
      efforts: supportsEffort ? ["default", "low", "medium", "high", "max"] : [],
      providers: [{ id: "anthropic", label: "Anthropic", count: models.length }],
      models: installed ? models : [],
    };
  }

  if (d === "gemini") {
    const cfg = await readFirstJson(paths.geminiSettingsJson);
    let models = [...CURATED_GEMINI_MODELS];
    const configuredModel = typeof cfg?.model?.name === "string" ? cfg.model.name.trim() : typeof cfg?.model === "string" ? cfg.model.trim() : "";
    if (configuredModel && !models.some((m) => m.id === configuredModel)) {
      models = [{ id: configuredModel, label: `${configuredModel} (configured)`, provider: "google", efforts: [] }, ...models];
    }
    let supportsEffort = false;
    if (bin) {
      try {
        const helpRes = await runCmd(bin, ["--help"], { cwd: coeditRoot, env, timeout: 4000 });
        supportsEffort = /--effort\b/i.test(`${helpRes.stdout || ""}\n${helpRes.stderr || ""}`);
      } catch {}
    }
    return {
      id: "gemini",
      label: spec?.label || "Gemini CLI",
      installed,
      executable: bin || null,
      supportsProvider: false,
      supportsEffort,
      allowCustomModel: true,
      defaultEffort: "default",
      efforts: supportsEffort ? ["default", "low", "medium", "high"] : [],
      providers: [{ id: "google", label: "Google", count: models.length }],
      models: installed ? models : [],
    };
  }

  return {
    id: d,
    label: d,
    installed,
    executable: bin || null,
    supportsProvider: false,
    supportsEffort: false,
    allowCustomModel: true,
    defaultEffort: "default",
    efforts: [],
    providers: [],
    models: [],
  };
}

export async function discoverCliModels({
  coeditRoot,
  driver = "",
  force = false,
  cache = null,
  discoverySnapshot = null,
  execImpl = null,
  cachePaths = null,
} = {}) {
  const targetDriver = String(driver || "").trim().toLowerCase();
  const targetIds = targetDriver ? [targetDriver] : DRIVER_SPECS.map((s) => s.id);
  const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);

  const exeMap = new Map();
  for (const c of discoverySnapshot?.cliAgents || []) {
    if (c?.id && c?.executable) exeMap.set(String(c.id).toLowerCase(), c.executable);
  }

  if (cache && !(cache instanceof Map)) {
    throw new TypeError("discoverCliModels cache must be a Map when provided.");
  }

  const results = {};
  await Promise.all(
    targetIds.map(async (id) => {
      const cacheKey = `${coeditRoot}|${id}`;
      const hit = !force && cache ? cache.get(cacheKey) : null;
      if (hit?.data && Date.now() - hit.ts < CLI_CATALOG_TTL_MS) {
        results[id] = hit.data;
        return;
      }
      if (!force && hit?.inflight) {
        results[id] = await hit.inflight;
        return;
      }
      const inflight = probeCliModelsForDriver(id, {
        coeditRoot,
        env,
        exe: exeMap.get(id) || "",
        execImpl,
        cachePaths,
      });
      if (cache) cache.set(cacheKey, { ts: 0, data: hit?.data || null, inflight });
      try {
        const entry = await inflight;
        if (cache) cache.set(cacheKey, { ts: Date.now(), data: entry, inflight: null });
        results[id] = entry;
      } catch (err) {
        if (cache) cache.delete(cacheKey);
        results[id] = {
          id,
          label: id,
          installed: Boolean(exeMap.get(id)),
          supportsProvider: id === "opencode",
          supportsEffort: true,
          allowCustomModel: true,
          defaultEffort: "default",
          efforts: [...DEFAULT_EFFORTS],
          providers: [],
          models: [],
          error: err?.message || "probe_failed",
        };
      }
    })
  );

  return {
    ok: true,
    drivers: results,
    scannedAtMs: Date.now(),
  };
}

export function formatCliSelectionBadge(driverId, driverCfg = {}) {
  const model = String(driverCfg?.model || "").trim();
  const effort = String(driverCfg?.effort || "").trim();
  const d = String(driverId || "agy").toLowerCase();
  const shortModel = model ? formatModelShortLabel(model) : "Default model";
  const showEffort = effort && effort !== "default" && effort !== "auto";
  if (!model && !showEffort) {
    return d === "agy" ? "Model · auto" : "Default model";
  }
  if (showEffort) {
    return model ? `${shortModel} · ${effort}` : `Effort · ${effort}`;
  }
  return shortModel;
}
