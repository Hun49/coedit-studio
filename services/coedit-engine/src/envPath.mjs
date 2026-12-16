import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";

export const ALLOWED_SECRET_KEYS = new Set(["GEMINI_API_KEY", "HEYGEN_API_KEY", "ELEVENLABS_API_KEY"]);

export function partitionSecretUpdates(updates = {}) {
  const allowed = {};
  const rejected = [];
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
    return { allowed, rejected };
  }
  for (const [rawK, rawV] of Object.entries(updates)) {
    const trimmedRaw = String(rawK || "").trim();
    if (!trimmedRaw) continue;
    const key = trimmedRaw.replace(/[^A-Za-z0-9_]+/g, "");
    if (!key || !ALLOWED_SECRET_KEYS.has(key)) {
      rejected.push(key || trimmedRaw);
      continue;
    }
    allowed[key] = String(rawV || "").replace(/[\r\n]/g, "").trim();
  }
  return { allowed, rejected };
}

export function loadCoeditSecrets(coeditRoot) {
  if (!coeditRoot) return {};
  const secFile = path.join(coeditRoot, ".coedit", "secrets.env");
  if (!existsSync(secFile)) return {};
  const out = {};
  try {
    for (const rawLine of readFileSync(secFile, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const idx = line.indexOf("=");
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, "");
      if (key && ALLOWED_SECRET_KEYS.has(key)) out[key] = val;
    }
  } catch {}
  return out;
}

export function getProviderKeyStatus(coeditRoot, env = process.env) {
  const sec = { ...loadCoeditSecrets(coeditRoot), ...env };
  return {
    GEMINI_API_KEY: Boolean(String(sec.GEMINI_API_KEY || "").trim()),
    HEYGEN_API_KEY: Boolean(String(sec.HEYGEN_API_KEY || "").trim()),
    ELEVENLABS_API_KEY: Boolean(String(sec.ELEVENLABS_API_KEY || "").trim()),
  };
}

export function saveCoeditSecrets(coeditRoot, updates = {}) {
  const { allowed, rejected } = partitionSecretUpdates(updates);
  if (rejected.length > 0) {
    const err = new Error(`disallowed_secret_key: ${rejected.join(", ")}`);
    err.code = "disallowed_secret_key";
    err.keys = rejected;
    throw err;
  }
  const coeditDir = path.join(coeditRoot, ".coedit");
  mkdirSync(coeditDir, { recursive: true });
  const secFile = path.join(coeditDir, "secrets.env");
  const cur = loadCoeditSecrets(coeditRoot);
  for (const [key, val] of Object.entries(allowed)) {
    if (val) cur[key] = val;
    else delete cur[key];
  }
  const lines = Object.entries(cur)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  writeFileSync(secFile, lines.join("\n") + (lines.length ? "\n" : ""), { mode: 0o600 });
  try {
    chmodSync(secFile, 0o600);
  } catch {}
  return getProviderKeyStatus(coeditRoot);
}

export function resolveManagedToolsDirs() {
  const rawToolsDir = String(process.env.COEDIT_TOOLS_DIR || "");
  const toolsRoot = rawToolsDir.trim()
    ? path.resolve(rawToolsDir)
    : path.join(os.homedir(), ".coedit", "tools");
  return {
    toolsRoot,
    binDir: path.join(toolsRoot, "bin"),
    npmGlobalBinDir: isWin ? path.join(toolsRoot, "npm-global") : path.join(toolsRoot, "npm-global", "bin"),
  };
}

export function buildAugmentedEnv(extraEnv = {}, coeditRoot = extraEnv.COEDIT_ROOT || process.env.COEDIT_ROOT || "") {
  const home = os.homedir();
  const basePath = process.env.PATH || "";
  const managed = resolveManagedToolsDirs();
  const venvBinDir = coeditRoot
    ? path.join(path.resolve(coeditRoot), ".venv", isWin ? "Scripts" : "bin")
    : "";
  const extraDirs = isWin
    ? [
        managed.binDir,
        managed.npmGlobalBinDir,
        venvBinDir,
        path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links"),
        path.join(process.env.APPDATA || "", "npm"),
        path.join(home, ".local", "bin"),
        path.join(home, ".cargo", "bin"),
        path.join(home, ".volta", "bin"),
        "C:\\ffmpeg\\bin",
      ]
    : [
        managed.binDir,
        managed.npmGlobalBinDir,
        venvBinDir,
        path.join(home, ".local", "bin"),
        path.join(home, ".cargo", "bin"),
        path.join(home, ".volta", "bin"),
        path.join(home, ".npm-global", "bin"),
        path.join(home, ".opencode", "bin"),
        ...(isMac ? ["/opt/homebrew/bin", "/usr/local/bin"] : ["/usr/local/bin", "/usr/bin"]),
      ];

  const seen = new Set();
  const parts = [...extraDirs, ...basePath.split(path.delimiter)]
    .map((p) => String(p || ""))
    .filter((p) => {
      if (!p.trim() || seen.has(p)) return false;
      seen.add(p);
      return true;
    });

  const fileSecrets = loadCoeditSecrets(coeditRoot);
  return {
    ...process.env,
    ...fileSecrets,
    ...extraEnv,
    PATH: parts.join(path.delimiter),
  };
}

export function findBinary(names, env = buildAugmentedEnv()) {
  const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  const checker = isWin ? "where" : "which";
  for (const name of names) {
    const res = spawnSync(checker, [name], { env, encoding: "utf8", windowsHide: true });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim().split(/\r?\n/)[0];
    }
  }
  return null;
}

export async function findBinaryAsync(names, env = buildAugmentedEnv()) {
  const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  const checker = isWin ? "where" : "which";
  const results = await Promise.all(
    names.map(async (name) => {
      try {
        const { stdout } = await execFileAsync(checker, [name], {
          env,
          encoding: "utf8",
          windowsHide: true,
          timeout: 2500,
        });
        const hit = String(stdout || "").trim().split(/\r?\n/)[0];
        return hit || null;
      } catch {
        return null;
      }
    })
  );
  return results.find(Boolean) || null;
}

export function resolveCoeditRoot(explicitRoot) {
  const candidate =
    String(explicitRoot || "").trim()
      ? String(explicitRoot)
      : String(process.env.COEDIT_ROOT || "").trim()
      ? String(process.env.COEDIT_ROOT)
      : process.cwd();
  return path.resolve(candidate);
}

export function resolveInside(baseDir, untrustedRelOrAbs) {
  const baseResolved = path.resolve(baseDir);
  const candidate = path.isAbsolute(untrustedRelOrAbs)
    ? path.resolve(untrustedRelOrAbs)
    : path.resolve(baseResolved, untrustedRelOrAbs);
  if (candidate !== baseResolved && !candidate.startsWith(baseResolved + path.sep)) {
    return null;
  }
  return candidate;
}

export function normalizeSlug(raw) {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "untitled";
}
