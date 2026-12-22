import crypto from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const MANAGED_FILES = [
  "AGENTS.md",
  "GEMINI.md",
  "THIRD_PARTY_NOTICES.md",
  "package.json",
  "pyproject.toml",
  "uv.lock",
  ".cursor/rules",
];

const MANAGED_DIRS = ["presets", "scripts", "templates", "skills", ".claude"];
const MERGE_JSON_CONFIGS = [
  { rel: ".mcp.json", rootKey: "mcpServers" },
  { rel: ".cursor/mcp.json", rootKey: "mcpServers" },
  { rel: "plugins/coedit/mcp_config.json", rootKey: "mcpServers" },
  { rel: "opencode.json", rootKey: "mcp" },
];

function mergeJsonMcpConfig(srcFile, dstFile, rootKey) {
  if (!existsSync(srcFile)) return;
  mkdirSync(path.dirname(dstFile), { recursive: true });
  if (!existsSync(dstFile)) {
    cpSync(srcFile, dstFile, { force: true });
    return;
  }
  try {
    const srcJson = JSON.parse(readFileSync(srcFile, "utf8"));
    const dstJson = JSON.parse(readFileSync(dstFile, "utf8"));
    // First-party bundle server definitions win over stale definitions on upgrade,
    // while user-added custom server keys in dstJson are preserved untouched.
    const merged = {
      ...srcJson,
      ...dstJson,
      [rootKey]: {
        ...(dstJson?.[rootKey] || {}),
        ...(srcJson?.[rootKey] || {}),
      },
    };
    writeFileSync(dstFile, JSON.stringify(merged, null, 2) + "\n", "utf8");
  } catch {
    cpSync(srcFile, dstFile, { force: true });
  }
}

function sha256File(filePath) {
  if (!existsSync(filePath)) return "";
  try {
    return crypto.createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return "";
  }
}

/**
 * Initializes or safely upgrades first-party CoEdit studio bundle files in a user workspace
 * while preserving user `projects/`, `.coedit/`, custom MCP servers, and third-party skills.
 */
export function syncPackagedStudioBundle(bundleDir, workspaceDir, { force = false, packVersion = "" } = {}) {
  if (!bundleDir || !existsSync(bundleDir)) {
    return { ok: false, skipped: "no_bundle" };
  }

  let bundleVersion = String(packVersion || "").trim() || "0.0.0";
  const bundlePkgPath = path.join(bundleDir, "package.json");
  if (!packVersion && existsSync(bundlePkgPath)) {
    try {
      bundleVersion = String(JSON.parse(readFileSync(bundlePkgPath, "utf8"))?.version || "0.0.0");
    } catch {}
  }

  const coeditDir = path.join(workspaceDir, ".coedit");
  const versionMarker = path.join(coeditDir, packVersion ? ".studio_pack_version" : ".studio_bundle_version");
  const uvMarker = path.join(coeditDir, ".studio_uv_lock_sha256");
  const prevUvHash = existsSync(uvMarker)
    ? readFileSync(uvMarker, "utf8").trim()
    : sha256File(path.join(workspaceDir, "uv.lock"));
  const agentsExists = existsSync(path.join(workspaceDir, "AGENTS.md"));

  if (!force && agentsExists && existsSync(versionMarker)) {
    try {
      if (readFileSync(versionMarker, "utf8").trim() === bundleVersion) {
        return { ok: true, upgraded: false, uvSyncNeeded: false, version: bundleVersion };
      }
    } catch {}
  }

  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(path.join(workspaceDir, "projects"), { recursive: true });
  mkdirSync(coeditDir, { recursive: true });
  mkdirSync(path.join(workspaceDir, "mcp-servers", "custom"), { recursive: true });

  if (!agentsExists && !packVersion) {
    cpSync(bundleDir, workspaceDir, { recursive: true, force: false });
    const nextUv = sha256File(path.join(workspaceDir, "uv.lock"));
    if (nextUv) writeFileSync(uvMarker, nextUv + "\n", "utf8");
    writeFileSync(versionMarker, bundleVersion + "\n", "utf8");
    return { ok: true, initialized: true, upgraded: true, uvSyncNeeded: Boolean(nextUv), version: bundleVersion };
  }

  for (const rel of MANAGED_FILES) {
    const src = path.join(bundleDir, rel);
    if (!existsSync(src)) continue;
    const dst = path.join(workspaceDir, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true, force: true });
  }

  for (const rel of MANAGED_DIRS) {
    const src = path.join(bundleDir, rel);
    if (!existsSync(src)) continue;
    cpSync(src, path.join(workspaceDir, rel), { recursive: true, force: true });
  }

  // Upgrade plugins/coedit preserving custom entries in mcp_config.json
  const srcPluginDir = path.join(bundleDir, "plugins", "coedit");
  if (existsSync(srcPluginDir)) {
    for (const ent of readdirSync(srcPluginDir, { withFileTypes: true })) {
      if (ent.name === "mcp_config.json") continue;
      cpSync(
        path.join(srcPluginDir, ent.name),
        path.join(workspaceDir, "plugins", "coedit", ent.name),
        { recursive: true, force: true }
      );
    }
  }

  // Upgrade built-in .agents config & first-party skills while preserving user-installed external skills
  const srcAgentsDir = path.join(bundleDir, ".agents");
  if (existsSync(srcAgentsDir)) {
    for (const f of ["plugins.json", "coedit-skills-lock.json"]) {
      const sf = path.join(srcAgentsDir, f);
      if (existsSync(sf)) {
        mkdirSync(path.join(workspaceDir, ".agents"), { recursive: true });
        cpSync(sf, path.join(workspaceDir, ".agents", f), { force: true });
      }
    }
    const srcSkillsDir = path.join(srcAgentsDir, "skills");
    if (existsSync(srcSkillsDir)) {
      const dstSkillsDir = path.join(workspaceDir, ".agents", "skills");
      mkdirSync(dstSkillsDir, { recursive: true });
      for (const ent of readdirSync(srcSkillsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        cpSync(path.join(srcSkillsDir, ent.name), path.join(dstSkillsDir, ent.name), {
          recursive: true,
          force: true,
        });
      }
    }
  }

  // Upgrade built-in MCP server modules while preserving custom/*
  const srcMcpDir = path.join(bundleDir, "mcp-servers");
  if (existsSync(srcMcpDir)) {
    const dstMcpDir = path.join(workspaceDir, "mcp-servers");
    mkdirSync(dstMcpDir, { recursive: true });
    for (const ent of readdirSync(srcMcpDir, { withFileTypes: true })) {
      if (ent.name === "custom") continue;
      cpSync(path.join(srcMcpDir, ent.name), path.join(dstMcpDir, ent.name), {
        recursive: true,
        force: true,
      });
    }
  }

  for (const cfg of MERGE_JSON_CONFIGS) {
    mergeJsonMcpConfig(path.join(bundleDir, cfg.rel), path.join(workspaceDir, cfg.rel), cfg.rootKey);
  }

  const nextUvHash = sha256File(path.join(workspaceDir, "uv.lock"));
  const uvSyncNeeded = Boolean(nextUvHash && nextUvHash !== prevUvHash);
  if (nextUvHash) {
    writeFileSync(uvMarker, nextUvHash + "\n", "utf8");
  }
  writeFileSync(versionMarker, bundleVersion + "\n", "utf8");
  return { ok: true, initialized: false, upgraded: true, uvSyncNeeded, version: bundleVersion };
}
