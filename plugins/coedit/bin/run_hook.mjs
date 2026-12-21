#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = process.env.PLUGIN_ROOT || path.resolve(__dirname, "..");
const repoRoot = process.env.COEDIT_ROOT || path.resolve(pluginRoot, "..", "..");
const hookScript = process.argv[2];
if (!hookScript) {
  process.stdout.write("{}");
  process.exit(0);
}

const target = path.join(repoRoot, "scripts", "hooks", hookScript);
if (!existsSync(target)) {
  process.stdout.write("{}");
  process.exit(0);
}

process.env.COEDIT_ROOT = repoRoot;
try {
  process.chdir(repoRoot);
} catch {}
process.argv = [process.argv[0], target, ...process.argv.slice(3)];
await import(pathToFileURL(target).href);
