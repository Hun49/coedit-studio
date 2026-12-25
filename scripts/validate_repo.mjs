#!/usr/bin/env node
/**
 * CoEdit Repo Validator:
 * - AGENTS.md size <= 24 KB
 * - Zero symlinks in .agents/skills or plugins/ (Windows safety)
 * - Valid SKILL.md YAML frontmatter (name + description)
 * - Valid JSON configs
 * - Strict Antigravity plugin validation if `agy` is installed
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const errors = [];

function checkNoSymlinks(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) {
      errors.push(`Symlink disallowed for Windows compatibility: ${full}`);
    } else if (lst.isDirectory()) {
      checkNoSymlinks(full);
    }
  }
}

function checkJsonFiles(relPaths) {
  for (const rel of relPaths) {
    const full = path.join(repoRoot, rel);
    if (!existsSync(full)) {
      errors.push(`Missing JSON file: ${rel}`);
      continue;
    }
    try {
      JSON.parse(readFileSync(full, "utf8"));
    } catch (err) {
      errors.push(`Invalid JSON in ${rel}: ${err.message}`);
    }
  }
}

function checkSkills() {
  const skillsRoot = path.join(repoRoot, ".agents", "skills");
  if (!existsSync(skillsRoot)) {
    errors.push("Missing .agents/skills directory");
    return 0;
  }
  let count = 0;
  for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(skillsRoot, entry.name, "SKILL.md");
    if (!existsSync(skillMd)) {
      errors.push(`Missing SKILL.md in .agents/skills/${entry.name}`);
      continue;
    }
    const text = readFileSync(skillMd, "utf8");
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) {
      errors.push(`Missing YAML frontmatter in .agents/skills/${entry.name}/SKILL.md`);
      continue;
    }
    const fm = m[1];
    if (!/^name:\s*.+/m.test(fm) || !/^description:\s*.+/m.test(fm)) {
      errors.push(`Frontmatter must contain 'name' and 'description' in .agents/skills/${entry.name}/SKILL.md`);
      continue;
    }
    count += 1;
  }
  return count;
}

function main() {
  // 1. AGENTS.md size check (24,000 byte limit in Antigravity)
  const agentsPath = path.join(repoRoot, "AGENTS.md");
  if (!existsSync(agentsPath)) {
    errors.push("Missing root AGENTS.md");
  } else {
    const size = statSync(agentsPath).size;
    if (size > 24000) {
      errors.push(`AGENTS.md is ${size} bytes (exceeds 24,000 byte Antigravity cap).`);
    }
  }

  // 2. Zero symlinks
  checkNoSymlinks(path.join(repoRoot, ".agents"));
  checkNoSymlinks(path.join(repoRoot, "plugins"));

  // 3. JSON files
  checkJsonFiles([
    "package.json",
    ".agents/plugins.json",
    ".agents/coedit-skills-lock.json",
    ".mcp.json",
    "opencode.json",
    ".cursor/mcp.json",
    ".claude/settings.json",
    "presets/defaults.json",
    "presets/chat_bank.json",
    "skills/external-catalog.json",
    "plugins/coedit/plugin.json",
    "plugins/coedit/mcp_config.json",
    "plugins/coedit/hooks.json",
    "services/coedit-engine/package.json",
    "packages/coedit-client/package.json",
    "apps/coedit-desktop/package.json",
  ]);

  // 4. Version consistency across manifests
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const expectedVer = String(rootPkg.version || "").trim();
  const versionManifests = [
    "package-lock.json",
    "plugins/coedit/plugin.json",
    "services/coedit-engine/package.json",
    "services/coedit-engine/package-lock.json",
    "packages/coedit-client/package.json",
    "apps/coedit-desktop/package.json",
    "apps/coedit-desktop/package-lock.json",
    "templates/remotion-studio/package.json",
    "templates/remotion-studio/package-lock.json",
  ];
  for (const rel of versionManifests) {
    const full = path.join(repoRoot, rel);
    if (!existsSync(full)) continue;
    try {
      const doc = JSON.parse(readFileSync(full, "utf8"));
      if (expectedVer && doc.version !== expectedVer) {
        errors.push(`Version mismatch in ${rel}: expected '${expectedVer}', got '${doc.version}'`);
      }
    } catch {}
  }

  // 5. Skills check
  const skillCount = checkSkills();
  if (skillCount < 15) {
    errors.push(`Expected >= 15 bundled skills, found ${skillCount}`);
  }

  // 5. Optional strict agy plugin validate
  const agyCmd = process.platform === "win32" ? "agy.exe" : "agy";
  const whichRes = spawnSync(process.platform === "win32" ? "where" : "which", [agyCmd], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (whichRes.status === 0) {
    const vRes = spawnSync(agyCmd, ["plugin", "validate", "./plugins/coedit", "--strict", "--json"], {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    });
    if (vRes.status !== 0) {
      errors.push(`agy plugin validate failed: ${vRes.stdout}\n${vRes.stderr}`);
    }
  }

  if (errors.length > 0) {
    console.error("CoEdit validation FAILED:");
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`CoEdit validation PASSED (${skillCount} skills verified, zero symlinks, valid configs).`);
}

main();
