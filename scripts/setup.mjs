#!/usr/bin/env node
/**
 * Cross-platform CoEdit onboarding script (Windows, macOS, Linux).
 * Checks Node, uv, FFmpeg, REA, optional faster-whisper, syncs dependencies, and validates plugins.
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const args = new Set(process.argv.slice(2));
const autoYes = args.has("--yes") || args.has("-y");
const withAll = args.has("--with-all");
const withCaptions = withAll || args.has("--with-captions");
const withMotion = withAll || args.has("--with-motion");
const withVision = withAll || args.has("--with-vision");
const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";

function which(cmd) {
  const tool = isWin ? "where" : "which";
  const res = spawnSync(tool, [cmd], { encoding: "utf8", windowsHide: true });
  return res.status === 0 ? res.stdout.trim().split(/\r?\n/)[0] : null;
}

function findUv() {
  const hit = which(isWin ? "uv.exe" : "uv");
  if (hit) return hit;
  const home = os.homedir();
  const candidates = isWin
    ? [path.join(home, ".local", "bin", "uv.exe"), path.join(home, ".cargo", "bin", "uv.exe")]
    : [path.join(home, ".local", "bin", "uv"), "/opt/homebrew/bin/uv", "/usr/local/bin/uv"];
  return candidates.find((c) => existsSync(c)) || null;
}

async function askConfirm(rl, promptText) {
  if (autoYes) return true;
  if (!process.stdin.isTTY) return false;
  const ans = (await rl.question(`${promptText} [y/N]: `)).trim().toLowerCase();
  return ans === "y" || ans === "yes";
}

function runCmd(cmd, cmdArgs, cwd = repoRoot) {
  console.log(`\n> ${cmd} ${cmdArgs.join(" ")}`);
  const res = spawnSync(cmd, cmdArgs, { cwd, stdio: "inherit", windowsHide: true });
  return res.status === 0;
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const failures = [];
  const checkCmd = (label, cmd, cmdArgs, cwd = repoRoot) => {
    const ok = runCmd(cmd, cmdArgs, cwd);
    if (!ok) failures.push(label);
    return ok;
  };
  try {
    console.log("=== CoEdit Cross-Platform Setup ===");
    console.log(`Platform: ${process.platform} (${os.arch()})`);
    console.log(`Repo:     ${repoRoot}`);

    const nodeMajor = Number(process.versions.node.split(".")[0]);
    if (nodeMajor < 20) {
      console.error(`Node.js >= 20 required (found ${process.versions.node}).`);
      process.exit(1);
    }
    console.log(`[OK] Node.js ${process.versions.node}`);

    // 1. Check uv
    let uvBin = findUv();
    if (uvBin) {
      console.log(`[OK] uv: ${uvBin}`);
    } else {
      console.log("[MISSING] uv (Python environment manager)");
      const installCmd = isWin
        ? ["winget", ["install", "--id", "astral-sh.uv", "-e"]]
        : isMac
        ? ["brew", ["install", "uv"]]
        : null;
      if (installCmd && (await askConfirm(rl, `Install uv via ${installCmd[0]}?`))) {
        runCmd(installCmd[0], installCmd[1]);
        uvBin = findUv();
      } else {
        console.log(
          isWin
            ? "Install uv on Windows: winget install astral-sh.uv"
            : "Install uv: brew install uv (or curl -LsSf https://astral.sh/uv/install.sh | sh)"
        );
      }
    }

    // 2. Check FFmpeg
    const ffmpegBin = which(isWin ? "ffmpeg.exe" : "ffmpeg");
    if (ffmpegBin) {
      console.log(`[OK] ffmpeg: ${ffmpegBin}`);
    } else {
      console.log("[MISSING] ffmpeg (needed for video/audio editing & Vision QC)");
      const ffCmd = isWin
        ? ["winget", ["install", "--id", "Gyan.FFmpeg", "-e"]]
        : isMac
        ? ["brew", ["install", "ffmpeg"]]
        : null;
      if (ffCmd && (await askConfirm(rl, `Install FFmpeg via ${ffCmd[0]}?`))) {
        runCmd(ffCmd[0], ffCmd[1]);
      } else {
        console.log(
          isWin
            ? "Install FFmpeg on Windows: winget install Gyan.FFmpeg"
            : "Install FFmpeg: brew install ffmpeg"
        );
      }
    }

    // 3. Check REA
    let reaBin = which(isWin ? "rea.cmd" : "rea") || which("rea");
    if (reaBin) {
      console.log(`[OK] rea: ${reaBin}`);
    } else {
      console.log("[MISSING] rea (rea-agents for app inspection & MCP Factory)");
      if (await askConfirm(rl, "Install rea-agents globally via npm (`npm install -g rea-agents`)?")) {
        runCmd(isWin ? "npm.cmd" : "npm", ["install", "-g", "rea-agents"]);
        reaBin = which(isWin ? "rea.cmd" : "rea") || which("rea");
      }
    }

    // 4. Sync Node & Python deps
    if (!existsSync(path.join(repoRoot, "node_modules"))) {
      checkCmd("root npm install", isWin ? "npm.cmd" : "npm", ["install"]);
    } else {
      console.log("[OK] node_modules present");
    }

    const engineNm = path.join(repoRoot, "services", "coedit-engine", "node_modules");
    if (!existsSync(engineNm)) {
      checkCmd("coedit-engine npm install", isWin ? "npm.cmd" : "npm", ["--prefix", "services/coedit-engine", "install"]);
    } else {
      console.log("[OK] services/coedit-engine/node_modules present");
    }

    if (uvBin) {
      const syncArgs = ["sync", "--group", "dev"];
      if (withCaptions) syncArgs.push("--extra", "captions");
      if (withMotion) syncArgs.push("--extra", "motion");
      if (withVision) syncArgs.push("--extra", "vision");
      if (checkCmd("uv sync", uvBin, syncArgs) && withMotion) {
        const venvPy = isWin
          ? path.join(repoRoot, ".venv", "Scripts", "playwright.exe")
          : path.join(repoRoot, ".venv", "bin", "playwright");
        if (existsSync(venvPy)) checkCmd("playwright install chromium", venvPy, ["install", "chromium"]);
        else failures.push("playwright executable missing after uv sync --extra motion");
      } else if (!withMotion) {
        console.log("[INFO] Optional extras: --with-captions (faster-whisper), --with-motion (Playwright), --with-vision (numpy), or --with-all.");
      }
    } else {
      failures.push("uv is missing (required for Python MCP servers)");
    }

    // 5. Optional REA client setup for Antigravity
    const agyBin = which(isWin ? "agy.exe" : "agy") || which("agy");
    if (agyBin) {
      console.log(`[OK] agy CLI: ${agyBin}`);
      checkCmd("agy plugin validate", agyBin, ["plugin", "validate", "./plugins/coedit", "--strict"]);
      if (reaBin && (await askConfirm(rl, "Configure REA MCP integration for Antigravity (`rea setup --client antigravity`)?"))) {
        checkCmd("rea setup", reaBin, ["setup", "--client", "antigravity", "--yes"]);
      }
    } else {
      console.log("[INFO] agy CLI not found on PATH (if using OpenCode/Claude/Cursor, configs are ready).");
    }

    if (failures.length > 0) {
      console.error(`\nSetup failed (${failures.length} issue(s)): ${failures.join(", ")}`);
      process.exitCode = 1;
      return;
    }
    console.log("\nSetup complete. Run `node scripts/doctor.mjs` to inspect discovered creative apps.");
  } finally {
    rl.close();
  }
}

main();
