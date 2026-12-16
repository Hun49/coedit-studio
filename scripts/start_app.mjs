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

function ensureDeps(dir, label) {
  if (existsSync(path.join(dir, "node_modules"))) return;
  console.log(`[coedit-app] Installing dependencies in ${label}...`);
  const res = spawnSync(npmBin, ["install"], {
    cwd: dir,
    stdio: "inherit",
    windowsHide: true,
  });
  if (res.status !== 0) {
    console.error(`[coedit-app] Failed to install dependencies in ${dir}`);
    process.exit(res.status ?? 1);
  }
}

ensureDeps(engineDir, "services/coedit-engine");
ensureDeps(desktopDir, "apps/coedit-desktop");

const electronBin = path.join(
  desktopDir,
  "node_modules",
  ".bin",
  isWin ? "electron.cmd" : "electron"
);

const child = spawn(electronBin, ["."], {
  cwd: desktopDir,
  env: {
    ...process.env,
    COEDIT_ROOT: process.env.COEDIT_ROOT || repoRoot,
  },
  stdio: "inherit",
  windowsHide: false,
});

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
