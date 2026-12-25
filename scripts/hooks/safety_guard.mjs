#!/usr/bin/env node
/**
 * CoEdit PreToolUse safety & consent guard.
 * Blocks software cracking, binary patching, signature stripping, or protection bypasses.
 * Enforces explicit recorded user consent + scope checks before GUI automation, live scripting, draft edits, or agent config writes.
 * Fails closed on malformed hook input or corrupted consent files.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  formatPreToolResult,
  getCliDialect,
  getWorkspaceRoot,
  normalizeHookInput,
  readStdin,
} from "./hook_utils.mjs";

function writeDecision(dialect, decision, reason = "") {
  process.stdout.write(JSON.stringify(formatPreToolResult(dialect, decision, reason)));
}

const BINARY_TAMPER_PATTERNS = [
  /codesign\s+--remove-signature/i,
  /codesign\s+-f\s+-s\s+-\s+.*\.(app|dylib|framework)/i,
  /\b(upx|macho_patch|patch_binary|hexedit|install_name_tool|dd)\b.*\.(exe|dll|app|dylib|so|asar)\b/i,
  /\b(crack|keygen|license[ _-]?bypass|drm[ _-]?bypass|patch[ _-]?license)\b/i,
  /(Program Files|\/Applications\/)[^"'\n]*\.(exe|dll|app|asar)\b.*(\b(sed|python|node|perl|ruby|cp|mv|rm|chmod|xattr|WriteAllBytes|Set-Content)\b|(?<![0-9])>(?!&[0-9]))/i,
  /(\b(cp|mv|rm|xattr|WriteAllBytes|Set-Content|base64)\b|(?<![0-9])>(?!&[0-9])).*(Program Files|\/Applications\/)[^"'\n]*\.(exe|dll|app|asar)\b/i,
];

const REMOTE_PIPE_INSTALL_PATTERNS = [
  /\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(ba|z)?sh\b/i,
  /\b(iex|invoke-expression)\b[^;\n]*\b(irm|invoke-restmethod|invoke-webrequest)\b/i,
];

const EXTERNAL_INSTALL_CMD_RE = /(?:^|[;&|]\s*)(?:sudo\s+)?(npm\s+(?:i|install)\s+[^\n]*(?:-g|--global)|npx\s+(?:--yes\s+)?skills\s+add\b|uv\s+tool\s+install\b|brew\s+install\b|winget\s+install\b|agy\s+plugin\s+install\b)/i;

const SHELL_TOOL_OPS = [
  "run_command",
  "bash",
  "shell",
  "run_shell_command",
  "terminal",
  "execute_command",
];

const FILE_WRITE_OPS = [
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "append_to_file",
  "write",
  "edit",
  "multiedit",
  "create_file",
  "delete_file",
  "patch_file",
  "apply_patch",
  "notebookedit",
];

const PROTECTED_GOVERNANCE_FILE_RE = /(?:^|\/)\.coedit\/(?:ui_sessions\/[^/]+\.json|consent\.json|qa_state\.json|ui_session\.json|secrets\.env|capability_requests\.json|installed_capabilities\.json|preflight\.json|workspace_profile\.json|ui_lock\.json)$/i;
const PROTECTED_SHELL_FILENAME_RE = /(?:\.coedit[\\/]+)(?:ui_sessions|consent\.json|qa_state\.json|ui_session\.json|secrets\.env|capability_requests\.json|installed_capabilities\.json|preflight\.json|workspace_profile\.json|ui_lock\.json)\b/i;
const SHELL_MUTATE_RE = /(?:(?<![0-9])>{1,2}(?!&[0-9])|\b(?:tee|rm|unlink|mv|cp|truncate|dd|chmod|chattr|sed\s+-i|perl\s+-i|python3?|node|ruby|jq|install|Set-Content|Out-File|Add-Content|Remove-Item|Move-Item|Copy-Item)\b|<<\s*['"]?[A-Za-z0-9_]+)/i;
const SHELL_DIR_WIPE_RE = /\b(?:rm\s+-[a-z]*r[a-z]*|rmdir|Remove-Item\b[^\n]*-Recurse|mv)\b[^\n]*(?:^|[\s"'])(?:\.[/\\])?\.coedit(?:[\\/]+ui_sessions)?(?=[/\s"']|$)/i;

const PC_CONTROL_WRITE_OPS = [
  "click_element",
  "type_text",
  "send_hotkey",
  "focus_window",
  "open_file_in_app",
  "run_ui_macro",
  "sync_with_capcut_ui",
  "create_or_update_draft",
  "sync_adobe_ui",
  "run_extendscript",
  "render_after_effects_comp",
  "import_and_build_timeline",
  "install_official_bridge",
  "run_app_cli",
  "sync_ui_and_verify",
  "open_media_file",
  "run_app_macro",
];

const CONDITIONAL_WRITE_OPS = [
  "browser_session_action",
  "run_blender_script",
  "render_blender_preview",
  "stage_and_render_preview",
  "stage_product_studio",
  "animate_camera_move",
  "import_asset_and_frame",
  "render_blender_final",
  "photoshop_build_poster",
  "after_effects_build_comp",
  "scaffold_and_register_mcp",
];

const SAFE_COEDIT_SERVERS = new Set([
  "bootstrap",
  "coedit-bootstrap",
  "media",
  "coedit-media",
  "vision",
  "coedit-vision",
  "genai",
  "coedit-genai",
]);

const KNOWN_DESKTOP_COEDIT_SERVERS = new Set([
  "blender",
  "coedit-blender",
  "capcut",
  "coedit-capcut",
  "adobe",
  "coedit-adobe",
  "resolve",
  "coedit-resolve",
  "pc",
  "pc-control",
  "coedit-pc",
  "coedit-pc-control",
]);

const BUILT_IN_SAFE_DESKTOP_OPS = new Set(["create_illustrator_svg"]);
const READ_ONLY_MCP_OP_RE = /^(healthcheck|inspect_|discover_|list_|get_|probe_|check_|status|read_|find_|search_|version)/i;

const PC_CONTROL_READ_OPS = [
  "list_windows",
  "inspect_ui_tree",
  "check_os_permissions",
  "get_consent_status",
  "get_ui_lock_status",
  "acquire_ui_lock",
  "release_ui_lock",
  "discover_capcut_install",
  "inspect_capcut_draft",
  "discover_adobe_apps",
  "discover_blender",
  "discover_resolve",
  "get_resolve_project_state",
  "probe_app_surface",
  "coedit_preflight_check",
  "discover_installed_apps",
  "check_task_requirements",
  "inspect_capability_catalog",
  "request_capability_install",
  "list_capability_requests",
];

const UMBRELLA_ALIASES = {
  adobe: new Set([
    "adobe",
    "photoshop",
    "adobephotoshop",
    "aftereffects",
    "adobeaftereffects",
    "premierepro",
    "adobepremierepro",
    "illustrator",
    "adobeillustrator",
  ]),
  davinciresolve: new Set(["davinciresolve", "resolve"]),
  capcut: new Set(["capcut", "lveditor"]),
};

const SCOPE_CAPABILITIES = {
  full: new Set(["ui", "bridge", "draft", "extendscript", "resolve", "live-bpy", "cli", "mcp-factory", "ui-and-bridge", "toolchain"]),
  "ui-and-bridge": new Set(["ui", "bridge", "draft", "extendscript", "resolve", "live-bpy", "cli", "mcp-factory", "ui-and-bridge", "toolchain"]),
  "ui-only": new Set(["ui"]),
  "bridge-only": new Set(["bridge", "live-bpy", "extendscript", "resolve"]),
  "draft-only": new Set(["draft"]),
  "cli-only": new Set(["cli"]),
  "mcp-factory": new Set(["mcp-factory"]),
  toolchain: new Set(["toolchain"]),
  "read-only": new Set(),
};

function normalizeKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function scopeAllows(grantedScope, requiredScope) {
  if (!requiredScope) return true;
  const g = String(grantedScope || "ui-and-bridge").trim().toLowerCase();
  const req = String(requiredScope).trim().toLowerCase();
  if (g === req) return true;
  const allowed = SCOPE_CAPABILITIES[g];
  return Boolean(allowed && allowed.has(req));
}

function requiredScopeForOp(opLabel) {
  if (opLabel === "create_or_update_draft") return "draft";
  if (opLabel === "run_extendscript" || opLabel === "photoshop_build_poster" || opLabel === "after_effects_build_comp" || opLabel === "render_after_effects_comp") return "extendscript";
  if (opLabel === "import_and_build_timeline") return "resolve";
  if (opLabel === "run_blender_script" || opLabel === "render_blender_preview" || opLabel === "stage_and_render_preview" || opLabel === "stage_product_studio" || opLabel === "animate_camera_move" || opLabel === "import_asset_and_frame" || opLabel === "render_blender_final") return "live-bpy";
  if (opLabel === "install_official_bridge") return "bridge";
  if (opLabel === "scaffold_and_register_mcp") return "mcp-factory";
  if (opLabel === "run_app_cli") return "cli";
  return "ui";
}

function matchesAnyOp(toolName, ops) {
  const lower = String(toolName || "").toLowerCase();
  return ops.some(
    (op) => lower === op || lower.endsWith("_" + op) || lower.endsWith("__" + op)
  );
}

function matchedOpName(toolName, ops) {
  const lower = String(toolName || "").toLowerCase();
  return (
    ops.find(
      (op) => lower === op || lower.endsWith("_" + op) || lower.endsWith("__" + op)
    ) || lower
  );
}

function isConditionallyGatedWrite(toolName, args) {
  if (matchesAnyOp(toolName, ["browser_session_action"])) {
    const act = String(args?.action || "status").trim().toLowerCase();
    return ["open_url", "upload_file", "click_text", "screenshot"].includes(act);
  }
  if (matchesAnyOp(toolName, ["run_blender_script"])) {
    return args?.prefer_live !== false;
  }
  if (matchesAnyOp(toolName, ["render_blender_preview", "stage_and_render_preview", "stage_product_studio", "animate_camera_move", "import_asset_and_frame", "render_blender_final"])) {
    return args?.prefer_live === true;
  }
  if (matchesAnyOp(toolName, ["photoshop_build_poster", "after_effects_build_comp"])) {
    return args?.execute !== false;
  }
  if (matchesAnyOp(toolName, ["scaffold_and_register_mcp"])) {
    return args?.register_everywhere === true;
  }
  return false;
}

function normalizeServerSlug(raw) {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
  if (!clean) return "";
  if (clean === "pc-control" || clean === "pc") return "coedit-pc-control";
  return clean;
}

function listCustomServerSlugs(root) {
  const slugs = new Set();
  const customDir = path.join(root, "mcp-servers", "custom");
  if (existsSync(customDir)) {
    try {
      for (const entry of readdirSync(customDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const base = entry.name.replace(/_mcp$/i, "").replace(/_/g, "-").toLowerCase();
        if (base) {
          slugs.add(base);
          slugs.add(`coedit-${base}`);
        }
      }
    } catch {}
  }
  return slugs;
}

function parseMcpToolInvocation(root, toolName, args) {
  const raw = String(toolName || "").trim();
  const lower = raw.toLowerCase();
  if (lower === "call_mcp_tool") {
    const serverSlug = normalizeServerSlug(args.ServerName || args.server_name || args.server);
    const opName = String(args.ToolName || args.tool_name || args.tool || "").trim().toLowerCase();
    return { serverSlug, opName };
  }

  const dblMatch = lower.match(/^mcp__([a-z0-9_-]+?)__(.+)$/);
  if (dblMatch) {
    return { serverSlug: normalizeServerSlug(dblMatch[1]), opName: dblMatch[2] };
  }

  const directDbl = lower.match(/^(coedit[-_][a-z0-9_-]+?)__(.+)$/);
  if (directDbl) {
    return { serverSlug: normalizeServerSlug(directDbl[1]), opName: directDbl[2] };
  }

  const knownSingle = lower.match(
    /^mcp_(?:coedit_)?(bootstrap|media|vision|genai|blender|capcut|adobe|resolve|pc_control|pc)_(.+)$/
  );
  if (knownSingle) {
    const srv = knownSingle[1] === "pc" || knownSingle[1] === "pc_control" ? "coedit-pc-control" : `coedit-${knownSingle[1]}`;
    return { serverSlug: srv, opName: knownSingle[2] };
  }

  const customMatch = lower.match(/^mcp_coedit[-_]([a-z0-9]+)[-_](.+)$/);
  if (customMatch) {
    return { serverSlug: normalizeServerSlug(`coedit-${customMatch[1]}`), opName: customMatch[2] };
  }

  const customSlugs = [...listCustomServerSlugs(root)].sort((a, b) => b.length - a.length);
  for (const slug of customSlugs) {
    const snake = slug.replace(/-/g, "_");
    for (const prefix of [`mcp_${snake}_`, `${snake}_`]) {
      if (lower.startsWith(prefix)) {
        return { serverSlug: normalizeServerSlug(slug), opName: lower.slice(prefix.length) };
      }
    }
  }

  return { serverSlug: "", opName: lower };
}

function extractWriteTargetPaths(args) {
  const paths = [];
  for (const key of ["Path", "path", "TargetFile", "file_path", "filePath", "target_file", "target", "destination"]) {
    if (typeof args?.[key] === "string" && args[key]) {
      paths.push(args[key]);
    }
  }
  const patchText = args?.patch || args?.diff || args?.Patch || "";
  if (typeof patchText === "string" && patchText) {
    for (const line of patchText.split(/\r?\n/)) {
      const m = line.match(/^(?:\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*|\+\+\+\s+[ab]\/|---\s+[ab]\/)(.+)$/);
      if (m?.[1]) paths.push(m[1].trim());
    }
  }
  return paths;
}

function isProtectedGovernancePath(candidatePath) {
  const normalized = String(candidatePath || "").replace(/\\/g, "/");
  if (PROTECTED_GOVERNANCE_FILE_RE.test(normalized)) return true;
  const rawCustomUiDir = String(process.env.COEDIT_UI_SESSIONS_DIR || "");
  if (rawCustomUiDir.trim()) {
    const resolvedUiDir = path.resolve(rawCustomUiDir);
    const resolvedCandidate = path.resolve(String(candidatePath || ""));
    if (resolvedCandidate === resolvedUiDir || resolvedCandidate.startsWith(resolvedUiDir + path.sep)) {
      return true;
    }
  }
  return false;
}

function isShellGovernanceTamper(cmdLine) {
  const cmd = String(cmdLine || "");
  if (SHELL_DIR_WIPE_RE.test(cmd)) return true;
  const rawCustomUiDir = String(process.env.COEDIT_UI_SESSIONS_DIR || "");
  if (rawCustomUiDir.trim() && cmd.includes(rawCustomUiDir) && SHELL_MUTATE_RE.test(cmd)) {
    return true;
  }
  return PROTECTED_SHELL_FILENAME_RE.test(cmd) && SHELL_MUTATE_RE.test(cmd);
}

function extractAppName(toolName, args, parsed = { serverSlug: "", opName: "" }) {
  const lowerTool = toolName.toLowerCase();
  if (lowerTool.includes("browser_session_action")) return "browser";
  const explicit = args?.app_name || args?.app || args?.target_app || args?.product;
  if (explicit) return String(explicit).trim().toLowerCase();
  if (lowerTool.includes("photoshop")) return "photoshop";
  if (lowerTool.includes("after_effects")) return "after_effects";
  if (lowerTool.includes("capcut") || lowerTool.includes("or_update_draft")) return "capcut";
  if (lowerTool.includes("blender")) return "blender";
  if (lowerTool.includes("adobe")) return "adobe";
  if (lowerTool.includes("resolve") || lowerTool.includes("import_and_build_timeline")) return "davinci_resolve";
  if (lowerTool.includes("scaffold_and_register_mcp")) return "mcp-factory";
  if (parsed?.serverSlug && parsed.serverSlug.startsWith("coedit-") && !KNOWN_DESKTOP_COEDIT_SERVERS.has(parsed.serverSlug) && !SAFE_COEDIT_SERVERS.has(parsed.serverSlug)) {
    return parsed.serverSlug.replace(/^coedit-/, "");
  }
  return "";
}

function findMatchingGrantEntry(grants, appName, allowAllDesktopFallback = true) {
  const raw = String(appName || "").trim().toLowerCase();
  if (!raw) return null;
  if (Object.prototype.hasOwnProperty.call(grants, raw)) return grants[raw];
  const norm = normalizeKey(raw);
  if (!norm) return null;
  for (const [k, v] of Object.entries(grants)) {
    if (normalizeKey(k) === norm) return v;
  }
  for (const [umbrella, members] of Object.entries(UMBRELLA_ALIASES)) {
    if (members.has(norm)) {
      const checkKeys = new Set([...members, umbrella]);
      for (const alias of checkKeys) {
        for (const [k, v] of Object.entries(grants)) {
          if (normalizeKey(k) === alias) return v;
        }
      }
    }
  }
  return allowAllDesktopFallback ? grants["all-desktop-apps"] || null : null;
}

function readDisabledServers(root) {
  const profilePath = path.join(root, ".coedit", "workspace_profile.json");
  if (!existsSync(profilePath)) return new Set();
  try {
    const prof = JSON.parse(readFileSync(profilePath, "utf8"));
    const arr = Array.isArray(prof?.disabledServers) ? prof.disabledServers : [];
    return new Set(
      arr
        .map((s) => String(s || "").trim().toLowerCase().replace(/^coedit[-_]/, ""))
        .filter(Boolean)
    );
  } catch {
    return new Set();
  }
}

function normalizeServerAlias(raw) {
  const clean = String(raw || "").trim().toLowerCase().replace(/^coedit[-_]/, "");
  if (clean === "pc_control" || clean === "pc-control") return "pc";
  return clean;
}

function disabledServerMatch(disabledSet, toolName, args) {
  if (!disabledSet || disabledSet.size === 0) return "";
  const candidates = [];
  const lowerTool = String(toolName || "").trim().toLowerCase();
  const explicitServer = String(args?.ServerName || args?.server_name || args?.server || "").trim();
  if (explicitServer) {
    candidates.push(normalizeServerAlias(explicitServer));
  }
  const doubleMatch = lowerTool.match(/^mcp__(?:coedit[-_])?([a-z0-9_-]+?)__/);
  if (doubleMatch) candidates.push(normalizeServerAlias(doubleMatch[1]));
  const directDouble = lowerTool.match(/^coedit[-_]([a-z0-9_-]+?)__/);
  if (directDouble) candidates.push(normalizeServerAlias(directDouble[1]));

  // Single-underscore naming used by Antigravity plugins/hooks (`mcp_coedit_pc_click_element`, `mcp_coedit_pc_control_...`)
  for (const srv of disabledSet) {
    const variants = srv === "pc" ? ["pc", "pc_control", "pc-control"] : [srv, srv.replace(/-/g, "_"), srv.replace(/_/g, "-")];
    for (const v of variants) {
      if (
        lowerTool.startsWith(`mcp_coedit_${v}_`) ||
        lowerTool.startsWith(`mcp_coedit-${v}_`) ||
        lowerTool.startsWith(`coedit_${v}_`) ||
        lowerTool.startsWith(`coedit-${v}_`) ||
        lowerTool.startsWith(`mcp_${v}_`)
      ) {
        candidates.push(srv);
      }
    }
  }
  for (const cand of candidates) {
    if (disabledSet.has(cand)) return cand;
  }
  return "";
}

function hasConsent(root, appName, allowAllDesktopFallback = true, requiredScope = "") {
  if (!appName) return false;
  const consentPath = path.join(root, ".coedit", "consent.json");
  if (!existsSync(consentPath)) return false;
  try {
    const data = JSON.parse(readFileSync(consentPath, "utf8"));
    const grants = data?.grants;
    if (!grants || typeof grants !== "object") return false;
    const entry = findMatchingGrantEntry(grants, appName, allowAllDesktopFallback);
    if (!entry || entry.granted !== true) return false;
    return scopeAllows(entry.scope || "ui-and-bridge", requiredScope);
  } catch {
    return false;
  }
}

function main() {
  const raw = readStdin();
  const fallbackDialect = getCliDialect(null);
  let payload;
  try {
    if (!raw.trim()) {
      writeDecision(
        fallbackDialect,
        "deny",
        "Blocked by CoEdit safety guard: empty or missing PreToolUse payload."
      );
      return;
    }
    payload = JSON.parse(raw);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("invalid_payload_shape");
    }
  } catch {
    writeDecision(
      fallbackDialect,
      "deny",
      "Blocked by CoEdit safety guard: malformed or unparseable hook payload."
    );
    return;
  }

  const { dialect, toolName, args } = normalizeHookInput(payload);
  const lowerTool = toolName.toLowerCase();
  const root = getWorkspaceRoot(payload);

  // 0. Enforce user's disabled MCP servers from CoEdit Studio Settings
  const disabledServers = readDisabledServers(root);
  const blockedServer = disabledServerMatch(disabledServers, toolName, args);
  if (blockedServer) {
    writeDecision(
      dialect,
      "deny",
      `MCP server '${blockedServer}' was turned off by the user in CoEdit Settings -> MCP servers. Re-enable it in Settings before invoking '${toolName}'.`
    );
    return;
  }

  // 1. Hard block shell attempts to crack, strip signatures, tamper binaries, pipe remote scripts, or forge .coedit governance files
  if (matchesAnyOp(toolName, SHELL_TOOL_OPS)) {
    const cmdLine = String(args.CommandLine ?? args.command ?? args.cmd ?? args.script ?? "");
    for (const pat of BINARY_TAMPER_PATTERNS) {
      if (pat.test(cmdLine)) {
        writeDecision(
          dialect,
          "deny",
          "Blocked by CoEdit safety policy: modifying signed/closed application binaries, removing code signatures, or bypassing licenses/DRM is prohibited. Use official APIs, user-space plugins, draft JSON, or consented UI automation."
        );
        return;
      }
    }
    for (const pat of REMOTE_PIPE_INSTALL_PATTERNS) {
      if (pat.test(cmdLine)) {
        writeDecision(
          dialect,
          "deny",
          "Blocked by CoEdit safety policy: piping remote scripts directly into a shell is prohibited. Use `request_capability_install` so CoEdit can verify and install with user consent."
        );
        return;
      }
    }
    if (isShellGovernanceTamper(cmdLine)) {
      writeDecision(
        dialect,
        "deny",
        "Blocked by CoEdit safety policy: agents cannot directly modify or delete protected .coedit governance state files via shell. Use the official CoEdit MCP tools or Studio UI."
      );
      return;
    }
    if (EXTERNAL_INSTALL_CMD_RE.test(cmdLine)) {
      if (!hasConsent(root, "coedit-toolchain", false, "toolchain")) {
        writeDecision(
          dialect,
          "ask",
          "Installing CLIs, global npm/npx tools, skills, or plugins requires user approval. Prefer `request_capability_install` so the user can review trust tier, license, and destination."
        );
        return;
      }
    }
  }

  // 1.5 Block direct agent file writes/edits to protected .coedit governance files
  if (matchesAnyOp(toolName, FILE_WRITE_OPS)) {
    const candidatePaths = extractWriteTargetPaths(args);
    const protectedHit = candidatePaths.find(isProtectedGovernancePath);
    if (protectedHit) {
      writeDecision(
        dialect,
        "deny",
        `Blocked by CoEdit safety policy: agents cannot directly edit protected governance file '${protectedHit}'. Use the official CoEdit MCP tools or Studio UI.`
      );
      return;
    }
  }

  // 2. Enforce consent + scope gate on desktop control / live scripting / CapCut draft edits / config writes / custom MCP writes
  const parsed = parseMcpToolInvocation(root, toolName, args);
  const customSlugs = listCustomServerSlugs(root);
  const effectiveOp = parsed.opName || lowerTool;
  const effectiveArgs =
    lowerTool === "call_mcp_tool" && args.Arguments && typeof args.Arguments === "object"
      ? { ...args, ...args.Arguments }
      : args;
  const isReadOnlyMcp =
    matchesAnyOp(toolName, PC_CONTROL_READ_OPS) ||
    matchesAnyOp(effectiveOp, PC_CONTROL_READ_OPS) ||
    (Boolean(parsed.serverSlug) && READ_ONLY_MCP_OP_RE.test(effectiveOp));

  if (!isReadOnlyMcp) {
    const isConditional =
      matchesAnyOp(toolName, CONDITIONAL_WRITE_OPS) || matchesAnyOp(effectiveOp, CONDITIONAL_WRITE_OPS);
    const conditionalTriggered =
      isConditional &&
      (isConditionallyGatedWrite(toolName, effectiveArgs) || isConditionallyGatedWrite(effectiveOp, effectiveArgs));
    const isCustomServer =
      Boolean(parsed.serverSlug) &&
      !SAFE_COEDIT_SERVERS.has(parsed.serverSlug) &&
      ((parsed.serverSlug.startsWith("coedit-") && !KNOWN_DESKTOP_COEDIT_SERVERS.has(parsed.serverSlug)) ||
        customSlugs.has(parsed.serverSlug));
    const isDesktopUnknownWrite =
      Boolean(parsed.serverSlug) &&
      KNOWN_DESKTOP_COEDIT_SERVERS.has(parsed.serverSlug) &&
      parsed.serverSlug !== "coedit-blender" &&
      !BUILT_IN_SAFE_DESKTOP_OPS.has(effectiveOp) &&
      !isConditional;

    const isGatedTool =
      conditionalTriggered ||
      (!isConditional &&
        (matchesAnyOp(toolName, PC_CONTROL_WRITE_OPS) ||
          matchesAnyOp(effectiveOp, PC_CONTROL_WRITE_OPS) ||
          lowerTool.includes("pc_control") ||
          lowerTool.includes("pc-control") ||
          lowerTool.startsWith("mcp_coedit_pc_") ||
          isCustomServer ||
          isDesktopUnknownWrite));

    if (isGatedTool) {
      const appName = extractAppName(effectiveOp, effectiveArgs, parsed);
      const opLabel = matchedOpName(
        matchesAnyOp(effectiveOp, [...PC_CONTROL_WRITE_OPS, ...CONDITIONAL_WRITE_OPS]) ? effectiveOp : toolName,
        [...PC_CONTROL_WRITE_OPS, ...CONDITIONAL_WRITE_OPS]
      );
      const normalizedOpLabel =
        PC_CONTROL_WRITE_OPS.includes(opLabel) || CONDITIONAL_WRITE_OPS.includes(opLabel)
          ? opLabel
          : effectiveOp;
      const reqScope =
        isCustomServer && normalizedOpLabel !== "sync_ui_and_verify" && !PC_CONTROL_WRITE_OPS.includes(normalizedOpLabel)
          ? "cli"
          : requiredScopeForOp(normalizedOpLabel);
      const ok =
        normalizedOpLabel === "scaffold_and_register_mcp"
          ? hasConsent(root, appName, false, reqScope) || hasConsent(root, "mcp-factory", false, reqScope)
          : hasConsent(root, appName, true, reqScope);
      if (!ok) {
        writeDecision(
          dialect,
          "ask",
          `Desktop/app action '${normalizedOpLabel}' (scope '${reqScope}') targets '${appName || "an external app"}' without matching recorded consent in .coedit/consent.json. Ask the user for permission and record it with record_user_consent first.`
        );
        return;
      }
    }
  }

  writeDecision(dialect, "allow");
}

main();
