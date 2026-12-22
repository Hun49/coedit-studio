import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packedCandidate = path.resolve(__dirname, "..", ".bundle", "services", "coedit-engine", "src", "bundleSync.mjs");
const devCandidate = path.resolve(__dirname, "..", "..", "..", "services", "coedit-engine", "src", "bundleSync.mjs");
const targetPath = existsSync(packedCandidate) ? packedCandidate : devCandidate;
const mod = await import(pathToFileURL(targetPath).href);

export const syncPackagedStudioBundle = mod.syncPackagedStudioBundle;
