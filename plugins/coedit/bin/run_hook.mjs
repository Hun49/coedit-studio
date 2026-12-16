#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

let stdinText = "";
try {
  stdinText = readFileSync(0, "utf8");
} catch {
  stdinText = "";
}

const res = spawnSync(process.execPath, [target], {
  cwd: repoRoot,
  env: { ...process.env, COEDIT_ROOT: repoRoot },
  input: stdinText,
  encoding: "utf8",
  windowsHide: true,
});

if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 0);
