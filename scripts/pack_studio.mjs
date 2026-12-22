import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildStudioPackArtifacts } from "../services/coedit-engine/src/studioSync.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.resolve(process.argv[2] || path.join(repoRoot, "dist", "studio-pack"));
const packVersion = String(process.env.STUDIO_PACK_VERSION || "").trim();
const minAppVersion = String(process.env.STUDIO_PACK_MIN_APP || "").trim();

const { manifest } = buildStudioPackArtifacts({ repoRoot, outDir, packVersion, minAppVersion });
console.log(JSON.stringify({ ok: true, outDir, manifest }, null, 2));
