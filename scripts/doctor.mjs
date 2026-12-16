#!/usr/bin/env node
/**
 * CoEdit Doctor: prints OS runtimes, creative apps inventory, plugin health, and MCP readiness.
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const isWin = process.platform === "win32";

function findUv() {
  const home = os.homedir();
  const candidates = isWin
    ? [path.join(home, ".local", "bin", "uv.exe"), path.join(home, ".cargo", "bin", "uv.exe")]
    : [path.join(home, ".local", "bin", "uv"), "/opt/homebrew/bin/uv", "/usr/local/bin/uv"];
  return candidates.find((c) => existsSync(c)) || (isWin ? "uv.exe" : "uv");
}

function main() {
  console.log("=== CoEdit Doctor ===");
  const venvPy = isWin
    ? path.join(repoRoot, ".venv", "Scripts", "python.exe")
    : path.join(repoRoot, ".venv", "bin", "python");

  const pyCmd = existsSync(venvPy) ? venvPy : findUv();
  const pyScript = [
    "import json",
    "from common.platform_paths import discover_all_creative_apps",
    "from common.agent_registry import detect_browser_capabilities",
    "from common.consent_store import resolve_coedit_secret",
    "data = discover_all_creative_apps()",
    "data['browser'] = detect_browser_capabilities()",
    "data['genai'] = {'gemini_api_key_configured': bool(resolve_coedit_secret('GEMINI_API_KEY'))}",
    "print(json.dumps(data, indent=2))",
  ].join("; ");
  const pyArgs = existsSync(venvPy)
    ? ["-c", pyScript]
    : ["run", "--directory", repoRoot, "--quiet", "python", "-c", pyScript];

  const res = spawnSync(pyCmd, pyArgs, {
    cwd: repoRoot,
    env: {
      ...process.env,
      COEDIT_ROOT: repoRoot,
      PYTHONPATH: path.join(repoRoot, "mcp-servers"),
    },
    encoding: "utf8",
    windowsHide: true,
  });

  if (res.status !== 0) {
    console.error("Python environment not ready. Run `node scripts/setup.mjs` first.");
    if (res.stderr) console.error(res.stderr.trim());
    process.exit(1);
  }

  const inv = JSON.parse(res.stdout);
  console.log("\nRuntimes:");
  for (const [k, v] of Object.entries(inv.runtimes || {})) {
    console.log(`  - ${k.padEnd(16)}: ${v ? `OK (${v})` : "MISSING"}`);
  }
  console.log("\nCreative Apps:");
  for (const [k, v] of Object.entries(inv.apps || {})) {
    const status = v.installed ? `READY (${v.executable || "detected"})` : "not installed";
    console.log(`  - ${k.padEnd(16)}: ${status} [${v.tier}]`);
  }
  console.log("\nBrowser & GenAI Readiness:");
  const b = inv.browser || {};
  for (const k of ["opencode_browse", "antigravity_chrome_devtools", "playwright"]) {
    const v = b[k] || {};
    console.log(`  - ${k.padEnd(28)}: ${v.ready ? `READY (${v.binary || v.recommended_tool || "configured"})` : "not configured"}`);
  }
  console.log(`  - ${"chromium_installed".padEnd(28)}: ${b.chromium_installed ? "READY" : "not found"}`);
  if (b.recommended_by_runtime) {
    console.log(`  - ${"browser_routing".padEnd(28)}: ${JSON.stringify(b.recommended_by_runtime)}`);
  }
  console.log(
    `  - ${"gemini_api_key".padEnd(28)}: ${inv.genai?.gemini_api_key_configured ? "CONFIGURED (.coedit/secrets.env or env)" : "not set (optional; local HTML/FFmpeg fallbacks work)"}`
  );

  const val = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "validate_repo.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  console.log("\nRepo Validation:");
  process.stdout.write(val.stdout || "");
  if (val.stderr) process.stderr.write(val.stderr);
  process.exit(val.status ?? 0);
}

main();
