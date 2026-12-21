import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const IN_PROCESS_MUTEX_QUEUES = new Map();

export const DEFAULT_OFFICIAL_NPM_TOOLS = [
  "opencode-ai",
  "@google/gemini-cli",
  "rea-agents",
  "remotion",
  "@remotion/cli",
  "playwright",
  "@playwright/cli",
  "skills",
  "tsx",
];

export const DEFAULT_OFFICIAL_RUNTIMES = [
  "node",
  "uv",
  "ffmpeg",
  "venv",
  "playwright",
  "faster_whisper",
  "rea",
  "opencode",
  "gemini_cli",
];

export function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export async function writeJsonAtomic(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  await rename(tmp, filePath);
}

export function writeJsonAtomicSync(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

/**
 * Cross-runtime (Node + Python) named file mutex under `.coedit/<mutexName>`.
 * Uses atomic `O_EXCL` (`wx`) file creation matching `common/consent_store.py:_with_named_mutex`.
 */
export async function withNamedMutex(
  coeditRoot,
  mutexName,
  fn,
  { timeoutMs = 5000, staleMs = 15_000, pollMs = 15 } = {}
) {
  const queueKey = `${coeditRoot}:${mutexName}`;
  const prev = IN_PROCESS_MUTEX_QUEUES.get(queueKey) || Promise.resolve();

  const run = async () => {
    const stateDir = path.join(coeditRoot, ".coedit");
    await mkdir(stateDir, { recursive: true });
    const mutexPath = path.join(stateDir, mutexName);
    const deadline = Date.now() + timeoutMs;
    let handle = null;

    while (Date.now() < deadline) {
      try {
        handle = await open(mutexPath, "wx");
        await handle.writeFile(`${process.pid}:node`, "utf8");
        break;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        try {
          const st = await stat(mutexPath);
          if (Date.now() - st.mtimeMs > staleMs) {
            await unlink(mutexPath).catch(() => {});
          }
        } catch {}
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }

    if (!handle) {
      const err = new Error(`Timed out acquiring state coordination mutex '${mutexName}'.`);
      err.code = "STATE_MUTEX_TIMEOUT";
      throw err;
    }

    try {
      return await fn();
    } finally {
      try {
        await handle.close();
      } catch {}
      try {
        await unlink(mutexPath);
      } catch {}
    }
  };

  const next = prev.then(run, run);
  const cleanup = next.then(
    () => {
      if (IN_PROCESS_MUTEX_QUEUES.get(queueKey) === cleanup) IN_PROCESS_MUTEX_QUEUES.delete(queueKey);
    },
    () => {
      if (IN_PROCESS_MUTEX_QUEUES.get(queueKey) === cleanup) IN_PROCESS_MUTEX_QUEUES.delete(queueKey);
    }
  );
  IN_PROCESS_MUTEX_QUEUES.set(queueKey, cleanup);
  return next;
}

export async function updateJsonStateLocked(coeditRoot, mutexName, relFile, defaultData, updaterFn) {
  return withNamedMutex(coeditRoot, mutexName, async () => {
    const fullPath = path.join(coeditRoot, ".coedit", relFile);
    const current = readJsonSafe(fullPath, defaultData);
    const next = await updaterFn(current);
    const resolved = next === undefined ? current : next;
    await writeJsonAtomic(fullPath, resolved);
    return resolved;
  });
}

export function loadTrustPolicy(coeditRoot) {
  const catPath = path.join(coeditRoot, "skills", "external-catalog.json");
  const raw = readJsonSafe(catPath, {});
  const packages = Array.isArray(raw.recommended_external)
    ? raw.recommended_external
    : Array.isArray(raw.packages)
    ? raw.packages
    : [];
  const officialNpm = new Set(
    Array.isArray(raw.official_npm_packages) && raw.official_npm_packages.length
      ? raw.official_npm_packages.map((x) => String(x || "").trim()).filter(Boolean)
      : DEFAULT_OFFICIAL_NPM_TOOLS
  );
  const officialRuntimes = new Set(
    Array.isArray(raw.official_runtimes) && raw.official_runtimes.length
      ? raw.official_runtimes.map((x) => String(x || "").trim()).filter(Boolean)
      : DEFAULT_OFFICIAL_RUNTIMES
  );
  return {
    description: raw.description || "",
    packages,
    officialNpm,
    officialRuntimes,
  };
}

/**
 * Remove QA target entries belonging to a deleted project directory under `.coedit/qa_state.mutex`.
 */
export async function clearProjectQaState(coeditRoot, projDir, altProjDirs = []) {
  const candidates = new Set([path.resolve(projDir), ...altProjDirs.filter(Boolean).map((p) => path.resolve(p))]);
  return withNamedMutex(coeditRoot, "qa_state.mutex", async () => {
    const qaPath = path.join(coeditRoot, ".coedit", "qa_state.json");
    if (!existsSync(qaPath)) return 0;
    const state = readJsonSafe(qaPath, null);
    if (!state || typeof state !== "object") return 0;
    const targets = state.targets && typeof state.targets === "object" ? { ...state.targets } : {};
    let removed = 0;
    for (const key of Object.keys(targets)) {
      try {
        const keyResolved = path.resolve(key);
        const matches = [...candidates].some(
          (base) => keyResolved === base || keyResolved.startsWith(base + path.sep)
        );
        if (matches) {
          delete targets[key];
          removed += 1;
        }
      } catch {}
    }
    if (removed > 0) {
      await writeJsonAtomic(qaPath, { ...state, targets });
    }
    return removed;
  });
}

/**
 * Native Node implementation matching `common/consent_store.py:release_ui_lock` under `.coedit/ui_lock.mutex`.
 */
export async function releaseUiLockNative(coeditRoot, { workflowId = "", force = false } = {}) {
  const effectiveWf = String(workflowId || process.env.COEDIT_WORKFLOW_ID || "").trim();
  return withNamedMutex(coeditRoot, "ui_lock.mutex", async () => {
    const lockPath = path.join(coeditRoot, ".coedit", "ui_lock.json");
    if (!existsSync(lockPath)) {
      return { ok: true, released: false, reason: "not_locked" };
    }
    let cur = null;
    try {
      const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        cur = parsed;
      }
    } catch {
      cur = null;
    }
    if (!cur) {
      if (force) {
        await unlink(lockPath).catch(() => {});
        return { ok: true, released: true, reason: "forced_corrupt_cleanup" };
      }
      return {
        ok: false,
        error: "corrupted_ui_lock_file",
        message: "ui_lock.json is damaged; pass force=True to clear it.",
      };
    }
    if (Date.now() >= Number(cur.expires_at_ms || 0)) {
      await unlink(lockPath).catch(() => {});
      return { ok: true, released: true, reason: "expired", previous_holder: cur };
    }
    const curWf = String(cur.workflow_id || "");
    if (!force && (!effectiveWf || !curWf || curWf !== effectiveWf)) {
      return {
        ok: false,
        error: "ui_lock_not_owner",
        holder: cur,
        message: "A matching workflow_id (or force=True) is required to release an active GUI lock.",
      };
    }
    await unlink(lockPath).catch(() => {});
    return { ok: true, released: true, previous_holder: cur };
  });
}
