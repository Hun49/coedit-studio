#!/usr/bin/env node
/**
 * Shared utilities for CoEdit CLI lifecycle & governance hooks.
 * Normalizes Antigravity (`toolCall`, `hookEventName`, `workspacePaths`) and
 * Claude Code / cross-CLI (`tool_name`, `tool_input`, `hook_event_name`) payloads.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export function getWorkspaceRoot(payload = {}, useRealpath = false) {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const candidates = [
    ...(Array.isArray(safePayload.workspacePaths) ? safePayload.workspacePaths : []),
    safePayload.cwd,
    process.env.CLAUDE_PROJECT_DIR,
    process.env.COEDIT_ROOT,
    process.cwd(),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(path.join(dir, "AGENTS.md"))) {
      if (!useRealpath) return dir;
      try {
        return realpathSync(dir);
      } catch {
        return path.resolve(dir);
      }
    }
  }

  const fallback = candidates[0] || process.cwd();
  if (!useRealpath) return fallback;
  try {
    return realpathSync(fallback);
  } catch {
    return path.resolve(fallback);
  }
}

export function getCliDialect(payload = null, argv = process.argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--cli=claude") return "claude";
    if (argv[i] === "--cli" && argv[i + 1] === "claude") return "claude";
  }
  if (
    payload &&
    typeof payload === "object" &&
    !payload.toolCall &&
    !payload.hookEventName &&
    (typeof payload.tool_name === "string" || typeof payload.hook_event_name === "string")
  ) {
    return "claude";
  }
  return "antigravity";
}

export function normalizeHookInput(payload = {}, argv = process.argv) {
  const p = payload && typeof payload === "object" ? payload : {};
  const dialect = getCliDialect(p, argv);
  const toolCall = p.toolCall && typeof p.toolCall === "object" ? p.toolCall : null;
  const toolName = String(toolCall?.name || p.tool_name || p.toolName || "");
  const rawArgs = toolCall?.args ?? p.tool_input ?? p.args ?? {};
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};

  return {
    dialect,
    hookEventName: String(p.hookEventName || p.hook_event_name || ""),
    toolName,
    args,
    conversationId: String(p.conversationId || p.session_id || "default"),
    artifactDirectoryPath: p.artifactDirectoryPath ? String(p.artifactDirectoryPath) : "",
    invocationNum: p.invocationNum,
    continuationActive: Boolean(p.continuationActive ?? p.stop_hook_active),
    terminationReason: String(p.terminationReason || ""),
  };
}

export function formatPreToolResult(dialect, decision, reason = "") {
  if (dialect === "claude") {
    const out = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision,
      },
    };
    if (reason) out.hookSpecificOutput.permissionDecisionReason = reason;
    return out;
  }
  return reason ? { decision, reason } : { decision };
}

export function formatStopResult(dialect, shouldBlock, reason = "") {
  if (!shouldBlock) return {};
  if (dialect === "claude") {
    return { decision: "block", reason };
  }
  return { decision: "continue", reason };
}

export function formatSessionStartResult(dialect, msg = "") {
  if (!msg) return {};
  if (dialect === "claude") {
    return {
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: msg,
      },
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: msg,
        },
      },
    ],
  };
}
