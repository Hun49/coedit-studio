#!/usr/bin/env node
/**
 * CoEdit SessionStart / PreInvocation lifecycle hook.
 * Cross-platform (Windows cmd /c & Unix sh -c) via Node.js.
 * Supports Antigravity camelCase JSON and Claude Code SessionStart JSON.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  formatSessionStartResult,
  getWorkspaceRoot,
  normalizeHookInput,
  readStdin,
} from "./hook_utils.mjs";

function shouldDebounce(hookEventName, invocationNum) {
  if (hookEventName === "SessionStart") return false;
  if (typeof invocationNum === "number" && invocationNum > 0) {
    return true;
  }
  return false;
}

function main() {
  const raw = readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write("{}");
    return;
  }

  const {
    dialect,
    hookEventName,
    conversationId,
    artifactDirectoryPath,
    invocationNum,
  } = normalizeHookInput(payload);

  if (shouldDebounce(hookEventName, invocationNum)) {
    process.stdout.write("{}");
    return;
  }

  const root = getWorkspaceRoot(payload);
  const preflightFile = path.join(root, ".coedit", "preflight.json");
  const isFreshPreflight = (() => {
    if (!existsSync(preflightFile)) return false;
    try {
      const data = JSON.parse(readFileSync(preflightFile, "utf8"));
      const ageMs = Date.now() - Number(data.timestamp_ms || 0);
      return Boolean(data.ok) && ageMs < 1000 * 60 * 60 * 12;
    } catch {
      return false;
    }
  })();

  if (isFreshPreflight) {
    process.stdout.write("{}");
    return;
  }

  const scratchDir = artifactDirectoryPath
    ? path.join(artifactDirectoryPath, "scratch")
    : path.join(root, ".coedit");
  try {
    mkdirSync(scratchDir, { recursive: true });
    const markerFile = path.join(scratchDir, ".coedit_hook_state.json");
    let state = {};
    if (existsSync(markerFile)) {
      try {
        state = JSON.parse(readFileSync(markerFile, "utf8"));
      } catch {
        state = {};
      }
    }
    if (state[conversationId]?.preflightReminded && hookEventName === "PreInvocation") {
      process.stdout.write("{}");
      return;
    }
    state[conversationId] = { preflightReminded: true, updatedAt: Date.now() };
    writeFileSync(markerFile, JSON.stringify(state, null, 2));
  } catch {
    // Non-fatal state write
  }

  const msg = [
    "[CoEdit Preflight Required]",
    "Before any creative edits or app automation:",
    "1) Run `coedit_preflight_check` (from `coedit-bootstrap`) and load `.agents/skills/coedit-preflight/SKILL.md`.",
    "2) If the user's prompt is imaginative or high-level, activate `coedit-vision-director` to ask simple non-technical follow-ups until the Creative Brief & Required-Apps check are approved.",
    "3) Respect the consent gate (`.coedit/consent.json`) and strict no-binary-patching policy.",
  ].join(" ");

  process.stdout.write(JSON.stringify(formatSessionStartResult(dialect, msg)));
}

main();
