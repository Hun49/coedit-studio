#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = process.env.PLUGIN_ROOT || path.resolve(__dirname, "..");
const repoRoot = process.env.COEDIT_ROOT || path.resolve(pluginRoot, "..", "..");
const target = path.join(repoRoot, "scripts", "run_mcp.mjs");

if (!existsSync(target)) {
  console.error(`[coedit-studio] Could not locate ${target}`);
  process.exit(1);
}

process.env.COEDIT_ROOT = repoRoot;
try {
  process.chdir(repoRoot);
} catch {}
process.argv = [process.argv[0], target, ...process.argv.slice(2)];
await import(pathToFileURL(target).href);
