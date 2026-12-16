#!/usr/bin/env node
/**
 * Cross-platform stdio launcher for CoEdit Python MCP servers.
 * Ensures stdout stays pure JSON-RPC even on cold clone before `setup.mjs` is run.
 */
import { existsSync, readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");
const mcpRoot = path.join(repoRoot, "mcp-servers");

function loadSecretsEnv(rootDir) {
  const secPath = path.join(rootDir, ".coedit", "secrets.env");
  const out = {};
  if (!existsSync(secPath)) return out;
  try {
    for (const rawLine of readFileSync(secPath, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const idx = line.indexOf("=");
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, "");
      if (key) out[key] = val;
    }
  } catch {}
  return out;
}

const serverModule = process.argv[2];
const extraArgs = process.argv.slice(3);

if (!serverModule) {
  console.error("Usage: node scripts/run_mcp.mjs <python_module_name> [args...]");
  process.exit(2);
}

const isWin = process.platform === "win32";
const workspaceRoot = process.env.COEDIT_ROOT ? path.resolve(process.env.COEDIT_ROOT) : repoRoot;
const toolsRoot = process.env.COEDIT_TOOLS_DIR
  ? path.resolve(process.env.COEDIT_TOOLS_DIR)
  : path.join(os.homedir(), ".coedit", "tools");
const managedBinDirs = [
  path.join(toolsRoot, "bin"),
  isWin ? path.join(toolsRoot, "npm-global") : path.join(toolsRoot, "npm-global", "bin"),
];

function findUv() {
  const home = os.homedir();
  const candidates = isWin
    ? [
        path.join(toolsRoot, "bin", "uv.exe"),
        path.join(home, ".local", "bin", "uv.exe"),
        path.join(home, ".cargo", "bin", "uv.exe"),
        path.join(process.env.LOCALAPPDATA || "", "uv", "uv.exe"),
      ]
    : [
        path.join(toolsRoot, "bin", "uv"),
        path.join(home, ".local", "bin", "uv"),
        path.join(home, ".cargo", "bin", "uv"),
        "/opt/homebrew/bin/uv",
        "/usr/local/bin/uv",
      ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return null;
}

function findVenvPython() {
  const wsVenvPy = isWin
    ? path.join(workspaceRoot, ".venv", "Scripts", "python.exe")
    : path.join(workspaceRoot, ".venv", "bin", "python");
  if (existsSync(wsVenvPy)) return wsVenvPy;
  const venvPy = isWin
    ? path.join(repoRoot, ".venv", "Scripts", "python.exe")
    : path.join(repoRoot, ".venv", "bin", "python");
  return existsSync(venvPy) ? venvPy : null;
}

const env = {
  ...process.env,
  ...loadSecretsEnv(workspaceRoot),
  PATH: [...managedBinDirs, process.env.PATH || ""].filter(Boolean).join(path.delimiter),
  COEDIT_ROOT: workspaceRoot,
  PYTHONPATH: [
    path.join(workspaceRoot, "mcp-servers"),
    mcpRoot,
    path.join(mcpRoot, "custom"),
    process.env.PYTHONPATH || "",
  ]
    .filter((p, idx, arr) => p && arr.indexOf(p) === idx)
    .join(path.delimiter),
  PYTHONUTF8: "1",
};

const isNodeTarget = serverModule.endsWith(".mjs") || serverModule.endsWith(".js");

let cmd;
let args;

if (isNodeTarget) {
  const resolvedScript = path.resolve(mcpRoot, serverModule);
  if (
    resolvedScript !== mcpRoot &&
    !resolvedScript.startsWith(mcpRoot + path.sep)
  ) {
    console.error(`[coedit-mcp] Refused Node MCP path outside mcp-servers: ${serverModule}`);
    process.exit(2);
  }
  cmd = process.execPath;
  args = [resolvedScript, ...extraArgs];
} else {
  let venvPy = findVenvPython();
  const uvBin = findUv() || (isWin ? "uv.exe" : "uv");

  // Cold-clone self-heal: sync .venv with all output redirected to stderr so stdout stays pure JSON-RPC
  if (!venvPy) {
    spawnSync(uvBin, ["sync", "--directory", repoRoot, "--quiet", "--no-progress"], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", process.stderr, "inherit"],
      windowsHide: true,
    });
    venvPy = findVenvPython();
  }

  cmd = venvPy || uvBin;
  args = venvPy
    ? ["-m", serverModule, ...extraArgs]
    : ["run", "--directory", repoRoot, "--quiet", "--no-progress", "python", "-m", serverModule, ...extraArgs];
}

const child = spawn(cmd, args, {
  cwd: repoRoot,
  env,
  stdio: "inherit",
  windowsHide: true,
});

child.on("error", (err) => {
  console.error(`[coedit-mcp] Failed to launch ${serverModule} via ${cmd}: ${err.message}`);
  console.error("Run `node scripts/setup.mjs` to install Python/uv dependencies.");
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
