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

const ALLOWED_SECRET_KEYS = new Set(["GEMINI_API_KEY", "HEYGEN_API_KEY", "ELEVENLABS_API_KEY"]);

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
      if (key && ALLOWED_SECRET_KEYS.has(key)) out[key] = val;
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

function normalizeServerToken(raw) {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.py$|\.mjs$|\.js$/i, "")
    .replace(/[\\/]server$/i, "");
  const base = clean.includes("/") || clean.includes("\\") ? path.basename(clean) : clean;
  if (base === "coedit_pc_control" || base === "coedit-pc-control" || base === "pc_control" || base === "pc-control" || base === "pc") {
    return "pc";
  }
  return base.replace(/^coedit[_-]/, "").replace(/_/g, "-");
}

function getDisabledOrPrunedServers(rootDir, modArg) {
  const disabled = new Set();
  for (const envKey of ["COEDIT_DISABLED_SERVERS", "COEDIT_PRUNED_SERVERS"]) {
    const raw = process.env[envKey];
    if (raw) {
      for (const item of String(raw).split(",")) {
        const norm = normalizeServerToken(item);
        if (norm) disabled.add(norm);
      }
    }
  }
  const profPath = path.join(rootDir, ".coedit", "workspace_profile.json");
  if (existsSync(profPath)) {
    try {
      const prof = JSON.parse(readFileSync(profPath, "utf8"));
      for (const item of prof?.disabledServers || []) {
        const norm = normalizeServerToken(item);
        if (norm) disabled.add(norm);
      }
    } catch {}
  }
  const targetNorm = normalizeServerToken(modArg);
  return { disabled: Boolean(targetNorm && disabled.has(targetNorm)), shortName: targetNorm || modArg };
}

function runDisabledMcpStub(shortName) {
  let buf = "";
  const writeMsg = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  const handleJsonRpc = (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.id === undefined || msg.id === null) return;
    const method = String(msg.method || "");
    if (method === "initialize") {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: `coedit-${shortName}-disabled`, version: "0.9.0-beta.1" },
        },
      });
    } else if (method === "tools/list") {
      writeMsg({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
    } else if (method === "resources/list") {
      writeMsg({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
    } else if (method === "prompts/list") {
      writeMsg({ jsonrpc: "2.0", id: msg.id, result: { prompts: [] } });
    } else if (method === "ping") {
      writeMsg({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (method === "tools/call") {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: "server_disabled_or_pruned",
                server: shortName,
                message: `CoEdit MCP server '${shortName}' is currently disabled or pruned on this workspace.`,
              }),
            },
          ],
          isError: true,
        },
      });
    } else {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const ln of lines) {
      const trimmed = ln.trim();
      if (!trimmed || /^content-length:/i.test(trimmed)) continue;
      try {
        handleJsonRpc(JSON.parse(trimmed));
      } catch {}
    }
  });
  process.stdin.on("end", () => {
    if (buf.trim()) {
      try {
        handleJsonRpc(JSON.parse(buf.trim()));
      } catch {}
    }
    process.exit(0);
  });
  process.stdin.resume();
}

const serverState = getDisabledOrPrunedServers(workspaceRoot, serverModule);
if (serverState.disabled) {
  runDisabledMcpStub(serverState.shortName);
} else {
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
    path.join(workspaceRoot, "mcp-servers", "custom"),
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
}
