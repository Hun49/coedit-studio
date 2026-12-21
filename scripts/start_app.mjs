#!/usr/bin/env node
/**
 * Cross-platform launcher for the CoEdit Desktop App (Electron + Pure Node Engine).
 * Installs isolated engine & desktop app Node dependencies if missing, then launches Electron.
 */
import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const engineDir = path.join(repoRoot, "services", "coedit-engine");
const desktopDir = path.join(repoRoot, "apps", "coedit-desktop");
const isWin = process.platform === "win32";
const npmBin = isWin ? "npm.cmd" : "npm";

function ensureDeps(dir, label, requiredPackages = []) {
  const hasAll =
    existsSync(path.join(dir, "node_modules")) &&
    requiredPackages.every((pkg) => existsSync(path.join(dir, "node_modules", pkg, "package.json")));
  if (hasAll) return;
  console.log(`[coedit-app] Installing dependencies in ${label}...`);
  const res = spawnSync(npmBin, ["install"], {
    cwd: dir,
    stdio: "inherit",
    windowsHide: true,
    shell: isWin,
  });
  if (res.status !== 0) {
    console.error(`[coedit-app] Failed to install dependencies in ${dir}`);
    process.exit(res.status ?? 1);
  }
}

ensureDeps(engineDir, "services/coedit-engine", ["busboy", "ws"]);
ensureDeps(desktopDir, "apps/coedit-desktop", ["busboy", "ws", "electron"]);

const electronBin = path.join(
  desktopDir,
  "node_modules",
  ".bin",
  isWin ? "electron.cmd" : "electron"
);
if (!existsSync(electronBin)) {
  console.error(`[coedit-app] Electron executable not found at ${electronBin}. Try running "npm install" inside apps/coedit-desktop.`);
  process.exit(1);
}

const childEnv = {
  ...process.env,
  COEDIT_ROOT: process.env.COEDIT_ROOT || repoRoot,
};
// When launched from VS Code / Electron IDE terminals, ELECTRON_RUN_AS_NODE forces Electron to run as plain Node and crash.
delete childEnv.ELECTRON_RUN_AS_NODE;

console.log(`[coedit-app] Launching CoEdit Desktop (${childEnv.COEDIT_ROOT})...`);
const extraArgs = process.argv.slice(2);
const child = spawn(electronBin, [".", ...extraArgs], {
  cwd: desktopDir,
  env: childEnv,
  stdio: "inherit",
  windowsHide: false,
  shell: isWin,
});

child.on("error", (err) => {
  console.error(`[coedit-app] Failed to start Electron: ${err?.message || err}`);
  process.exit(1);
});

const forwardSignal = (sig) => {
  try {
    if (child.pid && !child.killed) child.kill(sig);
  } catch {}
};
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));
if (!isWin) process.on("SIGHUP", () => forwardSignal("SIGHUP"));

child.on("exit", (code, signal) => {
  if (signal) {
    process.exit(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
  }
  process.exit(code ?? 0);
});
