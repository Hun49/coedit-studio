#!/usr/bin/env node
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = process.env.PLUGIN_ROOT || path.resolve(__dirname, "..");
const repoRoot = process.env.COEDIT_ROOT || path.resolve(pluginRoot, "..", "..");
const target = path.join(repoRoot, "scripts", "run_mcp.mjs");

if (!existsSync(target)) {
  console.error(`[coedit-studio] Could not locate ${target}`);
  process.exit(1);
}

const res = spawnSync(process.execPath, [target, ...process.argv.slice(2)], {
  cwd: repoRoot,
  env: { ...process.env, COEDIT_ROOT: repoRoot },
  stdio: "inherit",
  windowsHide: true,
});
process.exit(res.status ?? 1);
