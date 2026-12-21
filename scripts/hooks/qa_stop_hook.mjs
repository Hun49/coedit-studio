#!/usr/bin/env node
/**
 * CoEdit Stop hook.
 * Verifies that every output under projects/<slug>/outputs/ has a current, passing,
 * type-matched Vision/Audio QA record (rejecting diagnostic-only records such as
 * standalone contact sheets, waveforms, or storyboards) and fails closed on malformed input.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  formatStopResult,
  getCliDialect,
  getWorkspaceRoot,
  normalizeHookInput,
  readStdin,
} from "./hook_utils.mjs";

const VIDEO_EXTS = new Set([".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"]);

function requiredCheckForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return "video_qc";
  if (IMAGE_EXTS.has(ext)) return "image_metrics";
  if (AUDIO_EXTS.has(ext)) return "audio_qc";
  return null;
}

function resolveScopedProjectSlug(root, payload) {
  if (payload?.verifyAllProjects === true) return "";
  const explicit = String(
    payload?.projectSlug ||
      payload?.project_slug ||
      payload?.activeProjectSlug ||
      payload?.active_project_slug ||
      payload?.slug ||
      process.env.COEDIT_PROJECT_SLUG ||
      ""
  ).trim();
  if (explicit && !explicit.startsWith(".") && !explicit.includes("/") && !explicit.includes("\\")) {
    return explicit;
  }
  const rawCwd = String(payload?.cwd || "").trim();
  if (rawCwd) {
    try {
      const projectsRoot = path.resolve(root, "projects");
      const cwdResolved = realpathSync(rawCwd);
      const rel = path.relative(projectsRoot, cwdResolved);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        const first = rel.split(path.sep)[0];
        if (first && !first.startsWith(".")) return first;
      }
    } catch {}
  }
  return "";
}

function listAllOutputs(root, scopedSlug = "") {
  const projectsDir = path.join(root, "projects");
  const out = [];
  if (!existsSync(projectsDir)) return out;
  try {
    const dirs = scopedSlug
      ? [scopedSlug]
      : readdirSync(projectsDir, { withFileTypes: true })
          .filter((proj) => proj.isDirectory() && !proj.name.startsWith("."))
          .map((proj) => proj.name);
    for (const projName of dirs) {
      const outDir = path.join(projectsDir, projName, "outputs");
      if (!existsSync(outDir)) continue;
      for (const f of readdirSync(outDir, { withFileTypes: true })) {
        if (f.name.startsWith(".") || (!f.isFile() && !f.isSymbolicLink())) continue;
        const fullPath = path.join(outDir, f.name);
        let st;
        try {
          st = statSync(fullPath);
        } catch {
          // Broken symlink in outputs/ cannot be verified; fail closed cleanly by failing output scan.
          return null;
        }
        if (st.isFile() && st.size > 0) {
          let canonical = path.resolve(fullPath);
          try {
            canonical = realpathSync(fullPath);
          } catch {}
          out.push({
            project: projName,
            filePath: canonical,
            lexicalPath: path.resolve(fullPath),
            relPath: path.relative(root, fullPath),
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        }
      }
    }
  } catch {
    return null;
  }
  return out;
}

function main() {
  const raw = readStdin();
  const fallbackDialect = getCliDialect(null);
  let payload;
  try {
    if (!raw.trim()) {
      process.stdout.write(
        JSON.stringify(
          formatStopResult(
            fallbackDialect,
            true,
            "Output QA verification could not parse empty Stop hook payload. Re-run coedit-vision before stopping."
          )
        )
      );
      return;
    }
    payload = JSON.parse(raw);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("invalid_payload_shape");
    }
  } catch {
    process.stdout.write(
      JSON.stringify(
        formatStopResult(
          fallbackDialect,
          true,
          "Output QA verification failed closed on malformed Stop hook JSON payload. Re-run coedit-vision before finishing."
        )
      )
    );
    return;
  }

  const { dialect, continuationActive, terminationReason } = normalizeHookInput(payload);

  if (continuationActive) {
    process.stdout.write("{}");
    return;
  }
  if (terminationReason && terminationReason !== "NO_TOOL_CALL") {
    process.stdout.write("{}");
    return;
  }

  const root = getWorkspaceRoot(payload, true);
  const scopedSlug = resolveScopedProjectSlug(root, payload);
  const outputs = listAllOutputs(root, scopedSlug);
  if (outputs === null) {
    process.stdout.write(
      JSON.stringify(
        formatStopResult(
          dialect,
          true,
          "Failed to scan projects/*/outputs/ during QA verification. Inspect project outputs before stopping."
        )
      )
    );
    return;
  }
  if (outputs.length === 0) {
    process.stdout.write("{}");
    return;
  }

  const qaFile = path.join(root, ".coedit", "qa_state.json");
  if (!existsSync(qaFile)) {
    process.stdout.write(
      JSON.stringify(
        formatStopResult(
          dialect,
          true,
          `Output QA check missing (.coedit/qa_state.json not found for ${outputs.map((o) => o.relPath).join(", ")}). Run coedit-vision checks first.`
        )
      )
    );
    return;
  }

  let qa = null;
  try {
    qa = JSON.parse(readFileSync(qaFile, "utf8"));
    if (!qa || typeof qa !== "object") qa = null;
  } catch {
    qa = null;
  }
  if (!qa) {
    process.stdout.write(
      JSON.stringify(
        formatStopResult(
          dialect,
          true,
          "Corrupted .coedit/qa_state.json detected. Re-run coedit-vision checks before finishing."
        )
      )
    );
    return;
  }

  const targets = qa.targets && typeof qa.targets === "object" ? qa.targets : {};
  const targetMap = new Map();
  for (const [rawKey, val] of Object.entries(targets)) {
    targetMap.set(path.resolve(rawKey), val);
    try {
      targetMap.set(realpathSync(rawKey), val);
    } catch {}
  }
  const failed = [];
  const unverified = [];
  const missingTypedCheck = [];

  for (const item of outputs) {
    const reqKind = requiredCheckForPath(item.filePath);
    const entry = targetMap.get(item.filePath) ?? targetMap.get(item.lexicalPath) ?? null;
    if (!entry) {
      unverified.push(item.relPath);
      continue;
    }
    const checks = entry.checks && typeof entry.checks === "object" ? entry.checks : {};
    const nonDiag = Object.entries(checks).filter(([, v]) => v && typeof v === "object" && !v.diagnostic_only);

    if (nonDiag.some(([, v]) => v.passed !== true)) {
      failed.push(item.relPath);
      continue;
    }

    if (reqKind) {
      const reqRec = checks[reqKind];
      if (!reqRec || reqRec.diagnostic_only || reqRec.passed !== true) {
        missingTypedCheck.push(`${item.relPath} (needs ${reqKind})`);
        continue;
      }
      const sameSize = reqRec.target_size == null || Number(reqRec.target_size) === item.size;
      const recordedMtime = Number(reqRec.target_mtime_ms || entry.last_passed_ms || 0);
      if (!sameSize || item.mtimeMs > recordedMtime + 50) {
        unverified.push(item.relPath);
        continue;
      }
    } else {
      if (nonDiag.length === 0) {
        missingTypedCheck.push(item.relPath);
        continue;
      }
      const stale = nonDiag.some(([, rec]) => {
        const sameSize = rec.target_size == null || Number(rec.target_size) === item.size;
        const recordedMtime = Number(rec.target_mtime_ms || entry.last_passed_ms || 0);
        return !sameSize || item.mtimeMs > recordedMtime + 50;
      });
      if (stale) {
        unverified.push(item.relPath);
        continue;
      }
    }

    if (entry.passed !== true) {
      failed.push(item.relPath);
    }
  }

  if (failed.length > 0 || missingTypedCheck.length > 0 || unverified.length > 0) {
    const details = [];
    if (failed.length > 0) details.push(`failed Vision QA: ${failed.join(", ")}`);
    if (missingTypedCheck.length > 0) details.push(`missing required check: ${missingTypedCheck.join(", ")}`);
    if (unverified.length > 0) details.push(`missing/stale passing Vision QA: ${unverified.join(", ")}`);
    process.stdout.write(
      JSON.stringify(
        formatStopResult(
          dialect,
          true,
          `Output QA check incomplete (${details.join("; ")}). Fix any issues and run type-matched coedit-vision verification (inspect_video_qc, inspect_image_metrics, or inspect_audio_qc) before finishing.`
        )
      )
    );
    return;
  }

  process.stdout.write("{}");
}

main();
