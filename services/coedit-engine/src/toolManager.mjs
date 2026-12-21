import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { buildAugmentedEnv, findBinary, resolveInside } from "./envPath.mjs";
import { loadTrustPolicy, readJsonSafe, updateJsonStateLocked, writeJsonAtomicSync } from "./stateStore.mjs";

export const TARGET_TOOL_VERSIONS = {
  node: "v22.14.0",
  uv: "0.6.14",
  ffmpeg: "7.1",
  opencode: "opencode-ai",
  gemini_cli: "@google/gemini-cli",
  rea: "rea-agents",
};

const NPM_SPEC_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[a-zA-Z0-9._^~-]+)?$/;

export function resolveToolsRoot() {
  const override = String(process.env.COEDIT_TOOLS_DIR || "").trim();
  const root = override ? path.resolve(override) : path.join(os.homedir(), ".coedit", "tools");
  return {
    root,
    binDir: path.join(root, "bin"),
    cacheDir: path.join(root, "cache"),
    remotionCacheDir: path.join(root, "remotion-studio"),
    npmGlobalDir: path.join(root, "npm-global"),
    npmGlobalBinDir: process.platform === "win32" ? path.join(root, "npm-global") : path.join(root, "npm-global", "bin"),
    versionsFile: path.join(root, "versions.json"),
  };
}

export function getRemotionCacheStatus(coeditRoot) {
  const { remotionCacheDir } = resolveToolsRoot();
  const templateNm = coeditRoot
    ? path.join(coeditRoot, "templates", "remotion-studio", "node_modules")
    : "";
  const sharedNm = path.join(remotionCacheDir, "node_modules");
  const hasCli = (nm) => Boolean(nm && existsSync(path.join(nm, "@remotion", "cli", "package.json")));
  if (hasCli(templateNm)) {
    return { ready: true, cacheDir: path.dirname(templateNm), nodeModulesDir: templateNm, source: "template" };
  }
  if (hasCli(sharedNm)) {
    return { ready: true, cacheDir: remotionCacheDir, nodeModulesDir: sharedNm, source: "tools_cache" };
  }
  return { ready: false, cacheDir: remotionCacheDir, nodeModulesDir: sharedNm, source: "not_installed" };
}

export async function ensureRemotionStudioCache({
  coeditRoot,
  spawnImpl = spawn,
  onLog,
  verifyIfPresent = true,
} = {}) {
  const status = getRemotionCacheStatus(coeditRoot);
  if (verifyIfPresent && status.ready) {
    return { ok: true, id: "remotion", ...status, skippedInstall: true };
  }
  const tplPkg = coeditRoot ? path.join(coeditRoot, "templates", "remotion-studio", "package.json") : "";
  if (!tplPkg || !existsSync(tplPkg)) {
    return { ok: false, id: "remotion", error: "remotion_template_missing" };
  }
  const { remotionCacheDir } = resolveToolsRoot();
  mkdirSync(remotionCacheDir, { recursive: true });
  copyFileSync(tplPkg, path.join(remotionCacheDir, "package.json"));
  const tplLock = path.join(path.dirname(tplPkg), "package-lock.json");
  if (existsSync(tplLock)) {
    copyFileSync(tplLock, path.join(remotionCacheDir, "package-lock.json"));
  }
  const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);
  const npmBin = findBinary(process.platform === "win32" ? ["npm.cmd", "npm"] : ["npm"], env);
  if (!npmBin) {
    return { ok: false, id: "remotion", error: "npm_not_found" };
  }
  onLog?.("Installing shared Remotion Studio dependencies once into CoEdit cache...");
  const installArgs = existsSync(path.join(remotionCacheDir, "package-lock.json"))
    ? ["ci", "--no-audit", "--no-fund"]
    : ["install", "--no-audit", "--no-fund"];
  const r = await runProcess(npmBin, installArgs, { cwd: remotionCacheDir, env, spawnImpl, onLog });
  if (!r.ok) {
    return { ok: false, id: "remotion", error: r.stderr.trim() || `npm install exited ${r.code}` };
  }
  return { ok: true, id: "remotion", ...getRemotionCacheStatus(coeditRoot), skippedInstall: false };
}

export function readVersionsManifest() {
  const { versionsFile } = resolveToolsRoot();
  return readJsonSafe(versionsFile, { schema: 1, tools: {} });
}

function updateVersionsManifest(toolId, record) {
  const { versionsFile } = resolveToolsRoot();
  const cur = readVersionsManifest();
  cur.schema = 1;
  cur.tools = cur.tools || {};
  cur.tools[toolId] = {
    ...record,
    updatedAtMs: Date.now(),
  };
  writeJsonAtomicSync(versionsFile, cur);
  return cur;
}

export function runProcess(cmd, args, { cwd, env, timeoutMs = 600_000, spawnImpl = spawn, onLog } = {}) {
  return new Promise((resolve) => {
    const child = spawnImpl(cmd, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stdout += s;
      onLog?.(s);
    });
    child.stderr?.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stderr += s;
      onLog?.(s);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: 1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        ok: !timedOut && code === 0,
        code: timedOut ? 124 : code ?? 1,
        stdout,
        stderr: timedOut ? `${stderr}\nTimed out after ${timeoutMs}ms` : stderr,
      });
    });
  });
}

export function exposeToolBinary(targetPath, binName) {
  const { binDir } = resolveToolsRoot();
  mkdirSync(binDir, { recursive: true });
  const isWin = process.platform === "win32";
  if (isWin) {
    const ext = path.extname(targetPath).toLowerCase();
    const shimPath = path.join(binDir, `${binName}.cmd`);
    if (ext === ".cmd" || ext === ".bat") {
      writeFileSync(shimPath, `@echo off\r\n"${targetPath}" %*\r\n`, "utf8");
    } else if (ext === ".exe") {
      const destExe = path.join(binDir, `${binName}.exe`);
      cpSync(targetPath, destExe, { force: true });
      return destExe;
    } else {
      writeFileSync(shimPath, `@echo off\r\n"${targetPath}" %*\r\n`, "utf8");
    }
    return shimPath;
  }

  chmodSync(targetPath, 0o755);
  const linkPath = path.join(binDir, binName);
  rmSync(linkPath, { force: true });
  symlinkSync(targetPath, linkPath);
  return linkPath;
}

export function linkManagedBinariesToUserPath() {
  const { binDir, npmGlobalBinDir } = resolveToolsRoot();
  if (process.platform === "win32") {
    return { ok: true, linked: [], note: "CoEdit Engine prepends ~/.coedit/tools/bin on Windows automatically." };
  }
  const userBin = path.join(os.homedir(), ".local", "bin");
  mkdirSync(userBin, { recursive: true });
  const linked = [];
  for (const dir of [binDir, npmGlobalBinDir]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const src = path.join(dir, entry);
      const dst = path.join(userBin, entry);
      if (existsSync(dst)) {
        try {
          if (!lstatSync(dst).isSymbolicLink()) continue;
        } catch {
          continue;
        }
      }
      try {
        rmSync(dst, { force: true });
        symlinkSync(src, dst);
        linked.push(entry);
      } catch {}
    }
  }
  return { ok: true, userBin, linked };
}

async function fetchWithTimeout(url, { fetchImpl = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  const controller = new AbortController();
  let timer = null;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          controller.abort(new Error(`Fetch timed out after ${timeoutMs}ms`));
        } catch {}
        reject(new Error(`Fetch timed out after ${timeoutMs}ms for ${url}`));
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([fetchImpl(url, { signal: controller.signal }), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function downloadAndVerify(
  url,
  destFile,
  { expectedSha256 = "", fetchImpl = globalThis.fetch, timeoutMs = 300_000 } = {}
) {
  if (!String(url || "").startsWith("https://")) {
    throw new Error(`Refused non-HTTPS download URL: ${url}`);
  }
  mkdirSync(path.dirname(destFile), { recursive: true });
  const tmpPart = `${destFile}.${process.pid}.${randomUUID().slice(0, 8)}.part`;
  const controller = new AbortController();
  let timer = null;

  try {
    const res = await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        try {
          controller.abort(new Error(`Download timed out after ${timeoutMs}ms`));
        } catch {}
        reject(new Error(`Download timed out after ${timeoutMs}ms for ${url}`));
      }, timeoutMs);
      timer.unref?.();

      Promise.resolve(fetchImpl(url, { signal: controller.signal })).then(resolve, reject);
    });

    if (!res?.ok || !res.body) {
      throw new Error(`HTTP ${res?.status ?? "error"} fetching ${url}`);
    }
    const hash = createHash("sha256");
    const readable = res.body.getReader ? Readable.fromWeb(res.body) : res.body;
    readable.on("data", (chunk) => hash.update(chunk));
    const downloadPromise = pipeline(readable, createWriteStream(tmpPart));
    const deadlinePromise = new Promise((_, reject) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          controller.abort(new Error(`Download body timed out after ${timeoutMs}ms`));
          readable.destroy?.(new Error("Download body timed out"));
        } catch {}
        reject(new Error(`Download timed out after ${timeoutMs}ms for ${url}`));
      }, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([downloadPromise, deadlinePromise]);

    const actualSha256 = hash.digest("hex").toLowerCase();
    if (expectedSha256) {
      const cleanExpected = expectedSha256.trim().split(/\s+/)[0].toLowerCase();
      if (actualSha256 !== cleanExpected) {
        throw new Error(`SHA-256 checksum mismatch for ${path.basename(destFile)}: expected ${cleanExpected}, got ${actualSha256}`);
      }
    }
    rmSync(destFile, { force: true });
    renameSync(tmpPart, destFile);
    return { path: destFile, sha256: actualSha256 };
  } finally {
    if (timer) clearTimeout(timer);
    rmSync(tmpPart, { force: true });
  }
}

async function fetchText(url, fetchImpl = globalThis.fetch, timeoutMs = 30_000) {
  if (!String(url || "").startsWith("https://")) {
    throw new Error(`Refused non-HTTPS metadata URL: ${url}`);
  }
  const res = await fetchWithTimeout(url, { fetchImpl, timeoutMs });
  if (!res?.ok) throw new Error(`HTTP ${res?.status ?? "error"} fetching ${url}`);
  return res.text();
}

export async function extractArchive(archivePath, destDir, { spawnImpl = spawn } = {}) {
  mkdirSync(destDir, { recursive: true });
  const lower = archivePath.toLowerCase();
  if (process.platform === "darwin" || process.platform === "win32" || lower.endsWith(".tar.gz") || lower.endsWith(".tar.xz") || lower.endsWith(".tgz")) {
    const tarBin = process.platform === "win32" ? "tar.exe" : "tar";
    const r = await runProcess(tarBin, ["-xf", archivePath, "-C", destDir], { spawnImpl });
    if (r.ok) return r;
    if (process.platform === "win32" && lower.endsWith(".zip")) {
      return runProcess(
        "powershell.exe",
        ["-NoProfile", "-Command", "Expand-Archive", "-LiteralPath", archivePath, "-DestinationPath", destDir, "-Force"],
        { spawnImpl }
      );
    }
    throw new Error(`Archive extract failed (${tarBin}): ${r.stderr || r.stdout}`);
  }
  if (lower.endsWith(".zip")) {
    const r = await runProcess("unzip", ["-oq", archivePath, "-d", destDir], { spawnImpl });
    if (!r.ok) throw new Error(`unzip failed: ${r.stderr || r.stdout}`);
    return r;
  }
  throw new Error(`Unsupported archive format: ${archivePath}`);
}

function findFileRecursive(rootDir, fileNames) {
  const wanted = new Set(fileNames);
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop();
    if (!existsSync(cur)) continue;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (wanted.has(ent.name)) {
        return full;
      }
    }
  }
  return null;
}

export async function installPortableNode({ fetchImpl = globalThis.fetch, spawnImpl = spawn, onLog } = {}) {
  const version = TARGET_TOOL_VERSIONS.node;
  const plat = process.platform === "win32" ? "win" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const ext = plat === "win" ? "zip" : plat === "darwin" ? "tar.gz" : "tar.xz";
  const fileName = `node-${version}-${plat}-${arch}.${ext}`;
  const baseUrl = `https://nodejs.org/dist/${version}`;

  onLog?.(`Fetching Node ${version} checksums...`);
  const shasums = await fetchText(`${baseUrl}/SHASUMS256.txt`, fetchImpl);
  const line = shasums.split(/\r?\n/).find((l) => l.trim().endsWith(` ${fileName}`));
  if (!line) throw new Error(`No SHA-256 entry found for ${fileName}`);
  const expectedSha256 = line.trim().split(/\s+/)[0];

  const { root, cacheDir } = resolveToolsRoot();
  const archivePath = path.join(cacheDir, fileName);
  const installDir = path.join(root, "node", version);
  rmSync(installDir, { recursive: true, force: true });

  onLog?.(`Downloading Node ${version} (${plat}-${arch})...`);
  let sha256;
  try {
    ({ sha256 } = await downloadAndVerify(`${baseUrl}/${fileName}`, archivePath, { expectedSha256, fetchImpl }));
    onLog?.("Extracting Node runtime...");
    await extractArchive(archivePath, installDir, { spawnImpl });
  } finally {
    rmSync(archivePath, { force: true });
  }

  const innerDir = path.join(installDir, `node-${version}-${plat}-${arch}`);
  const binFolder = plat === "win" ? innerDir : path.join(innerDir, "bin");
  const nodeExe = path.join(binFolder, plat === "win" ? "node.exe" : "node");
  const npmExe = path.join(binFolder, plat === "win" ? "npm.cmd" : "npm");
  const npxExe = path.join(binFolder, plat === "win" ? "npx.cmd" : "npx");
  if (!existsSync(nodeExe)) throw new Error(`Extracted Node binary missing at ${nodeExe}`);

  exposeToolBinary(nodeExe, "node");
  if (existsSync(npmExe)) exposeToolBinary(npmExe, "npm");
  if (existsSync(npxExe)) exposeToolBinary(npxExe, "npx");
  updateVersionsManifest("node", { version, sha256, sourceUrl: `${baseUrl}/${fileName}`, executable: nodeExe });
  return { ok: true, id: "node", version, executable: nodeExe, sha256 };
}

export async function installPortableUv({ fetchImpl = globalThis.fetch, spawnImpl = spawn, onLog } = {}) {
  const version = TARGET_TOOL_VERSIONS.uv;
  const targetMap = {
    "darwin:arm64": "uv-aarch64-apple-darwin.tar.gz",
    "darwin:x64": "uv-x86_64-apple-darwin.tar.gz",
    "linux:x64": "uv-x86_64-unknown-linux-gnu.tar.gz",
    "linux:arm64": "uv-aarch64-unknown-linux-gnu.tar.gz",
    "win32:x64": "uv-x86_64-pc-windows-msvc.zip",
    "win32:arm64": "uv-aarch64-pc-windows-msvc.zip",
  };
  const asset = targetMap[`${process.platform}:${process.arch}`];
  if (!asset) throw new Error(`Unsupported platform for uv: ${process.platform}:${process.arch}`);
  const baseUrl = `https://github.com/astral-sh/uv/releases/download/${version}`;

  onLog?.(`Fetching uv ${version} checksum...`);
  const shaText = await fetchText(`${baseUrl}/${asset}.sha256`, fetchImpl);
  const expectedSha256 = shaText.trim().split(/\s+/)[0];

  const { root, cacheDir } = resolveToolsRoot();
  const archivePath = path.join(cacheDir, asset);
  const installDir = path.join(root, "uv", version);
  rmSync(installDir, { recursive: true, force: true });

  onLog?.(`Downloading uv ${version}...`);
  let sha256;
  try {
    ({ sha256 } = await downloadAndVerify(`${baseUrl}/${asset}`, archivePath, { expectedSha256, fetchImpl }));
    await extractArchive(archivePath, installDir, { spawnImpl });
  } finally {
    rmSync(archivePath, { force: true });
  }

  const isWin = process.platform === "win32";
  const uvExe = findFileRecursive(installDir, [isWin ? "uv.exe" : "uv"]);
  const uvxExe = findFileRecursive(installDir, [isWin ? "uvx.exe" : "uvx"]);
  if (!uvExe) throw new Error("Extracted uv binary not found");

  exposeToolBinary(uvExe, "uv");
  if (uvxExe) exposeToolBinary(uvxExe, "uvx");
  updateVersionsManifest("uv", { version, sha256, sourceUrl: `${baseUrl}/${asset}`, executable: uvExe });
  return { ok: true, id: "uv", version, executable: uvExe, sha256 };
}

export function selectBtbnFfmpegEntry(sumLines, { version, tag, ext }) {
  const majorMinor = String(version || "").split(".").slice(0, 2).join(".");
  const findLicenseVariant = (lic) =>
    sumLines.find((l) => l.endsWith(` ffmpeg-n${version}-latest-${tag}-${lic}-${version}.${ext}`)) ||
    sumLines.find((l) => new RegExp(`^([a-f0-9]{64})\\s+ffmpeg-n${majorMinor}[^/\\s]*-${tag}-${lic}[^/\\s]*\\.${ext}$`, "i").test(l)) ||
    sumLines.find((l) => new RegExp(`^([a-f0-9]{64})\\s+ffmpeg-n\\d+[^/\\s]*-${tag}-${lic}[^/\\s]*\\.${ext}$`, "i").test(l));
  return findLicenseVariant("lgpl") || findLicenseVariant("gpl") || null;
}

export async function installPortableFfmpeg({ fetchImpl = globalThis.fetch, spawnImpl = spawn, onLog } = {}) {
  const { root, cacheDir } = resolveToolsRoot();
  const version = TARGET_TOOL_VERSIONS.ffmpeg;
  const installDir = path.join(root, "ffmpeg", version);
  rmSync(installDir, { recursive: true, force: true });
  mkdirSync(installDir, { recursive: true });

  if (process.platform === "darwin") {
    onLog?.("Fetching verified macOS FFmpeg & FFprobe builds...");
    const results = {};
    for (const toolName of ["ffmpeg", "ffprobe"]) {
      const infoRaw = await fetchText(`https://evermeet.cx/ffmpeg/info/${toolName}/release`, fetchImpl);
      const info = JSON.parse(infoRaw);
      const zipUrl = info?.download?.zip?.url;
      const zipSha = info?.download?.zip?.sha256;
      if (!zipUrl || !zipSha) throw new Error(`Missing download metadata for ${toolName}`);
      const arc = path.join(cacheDir, `${toolName}-macos.zip`);
      let sha256;
      try {
        ({ sha256 } = await downloadAndVerify(zipUrl, arc, { expectedSha256: zipSha, fetchImpl }));
        await extractArchive(arc, installDir, { spawnImpl });
      } finally {
        rmSync(arc, { force: true });
      }
      const bin = findFileRecursive(installDir, [toolName]);
      if (!bin) throw new Error(`Extracted ${toolName} binary not found`);
      exposeToolBinary(bin, toolName);
      results[toolName] = { bin, sha256, url: zipUrl, version: info.version || version };
    }
    updateVersionsManifest("ffmpeg", {
      version: results.ffmpeg.version,
      targetVersion: version,
      sha256: results.ffmpeg.sha256,
      sourceUrl: results.ffmpeg.url,
      executable: results.ffmpeg.bin,
    });
    return { ok: true, id: "ffmpeg", version: results.ffmpeg.version, executable: results.ffmpeg.bin };
  }

  const btbnTargetMap = {
    "win32:x64": { tag: "win64", ext: "zip" },
    "linux:x64": { tag: "linux64", ext: "tar.xz" },
    "linux:arm64": { tag: "linuxarm64", ext: "tar.xz" },
  };
  const targetSpec = btbnTargetMap[`${process.platform}:${process.arch}`];
  if (!targetSpec) throw new Error(`Unsupported platform for portable FFmpeg: ${process.platform}:${process.arch}`);
  const lgplExact = `ffmpeg-n${version}-latest-${targetSpec.tag}-lgpl-${version}.${targetSpec.ext}`;
  const gplExact = `ffmpeg-n${version}-latest-${targetSpec.tag}-gpl-${version}.${targetSpec.ext}`;
  const baseUrl = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest";

  onLog?.("Fetching FFmpeg checksums...");
  const sums = await fetchText(`${baseUrl}/checksums.sha256`, fetchImpl);
  const sumLines = sums
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const pickLine = selectBtbnFfmpegEntry(sumLines, { version, tag: targetSpec.tag, ext: targetSpec.ext });
  if (!pickLine) throw new Error(`Missing SHA-256 entry for ${lgplExact} or ${gplExact}`);
  const [expectedSha256, asset] = pickLine.split(/\s+/);

  const arc = path.join(cacheDir, asset);
  onLog?.(`Downloading FFmpeg ${version}...`);
  let sha256;
  try {
    ({ sha256 } = await downloadAndVerify(`${baseUrl}/${asset}`, arc, { expectedSha256, fetchImpl }));
    await extractArchive(arc, installDir, { spawnImpl });
  } finally {
    rmSync(arc, { force: true });
  }

  const isWin = process.platform === "win32";
  const ffmpegExe = findFileRecursive(installDir, [isWin ? "ffmpeg.exe" : "ffmpeg"]);
  const ffprobeExe = findFileRecursive(installDir, [isWin ? "ffprobe.exe" : "ffprobe"]);
  if (!ffmpegExe || !ffprobeExe) throw new Error("Extracted ffmpeg/ffprobe binaries not found");
  exposeToolBinary(ffmpegExe, "ffmpeg");
  exposeToolBinary(ffprobeExe, "ffprobe");
  updateVersionsManifest("ffmpeg", { version, sha256, sourceUrl: `${baseUrl}/${asset}`, executable: ffmpegExe });
  return { ok: true, id: "ffmpeg", version, executable: ffmpegExe, sha256 };
}

export async function installNpmTool(packageSpec, { coeditRoot, spawnImpl = spawn, onLog, binAliases = [], allowScripts = false } = {}) {
  const spec = String(packageSpec || "").trim();
  if (!NPM_SPEC_RE.test(spec)) {
    throw new Error(`Invalid npm package specifier: ${spec}`);
  }
  const { npmGlobalDir, npmGlobalBinDir } = resolveToolsRoot();
  mkdirSync(npmGlobalDir, { recursive: true });
  const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);
  const npmBin = findBinary(process.platform === "win32" ? ["npm.cmd", "npm"] : ["npm"], env);
  if (!npmBin) throw new Error("npm not available yet — install Node runtime first.");

  const npmArgs = ["install", "-g", "--no-audit", "--no-fund"];
  if (!allowScripts) {
    npmArgs.push("--ignore-scripts");
  }
  npmArgs.push("--prefix", npmGlobalDir, spec);
  onLog?.(`Installing ${spec} into CoEdit managed toolchain...`);
  const res = await runProcess(
    npmBin,
    npmArgs,
    { cwd: npmGlobalDir, env, spawnImpl, onLog }
  );
  if (!res.ok) throw new Error(res.stderr.trim() || `npm install failed (exit ${res.code})`);

  const candidateBinDirs = [npmGlobalBinDir, path.join(npmGlobalDir, "node_modules", ".bin")];
  for (const alias of binAliases) {
    for (const dir of candidateBinDirs) {
      const candidate = path.join(dir, process.platform === "win32" ? `${alias}.cmd` : alias);
      if (existsSync(candidate)) {
        exposeToolBinary(candidate, alias);
        break;
      }
      const rawCandidate = path.join(dir, alias);
      if (existsSync(rawCandidate)) {
        exposeToolBinary(rawCandidate, alias);
        break;
      }
    }
  }
  updateVersionsManifest(spec, {
    version: spec,
    sourceUrl: `https://registry.npmjs.org/${encodeURIComponent(spec)}`,
    executable: npmGlobalDir,
  });
  return { ok: true, packageSpec: spec, prefix: npmGlobalDir };
}

export async function installManagedRuntimes({
  coeditRoot,
  targets = ["node", "uv", "ffmpeg", "venv"],
  verifyIfPresent = false,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  onProgress,
} = {}) {
  const results = [];
  const total = Math.max(1, targets.length);
  const log = (msg, stepIdx, id, status = "running") => {
    onProgress?.({
      kind: "toolchain",
      target: id,
      status,
      percent: Math.round(((stepIdx + (status === "done" ? 1 : 0.25)) / total) * 100),
      message: msg,
    });
  };
  const preStatus = verifyIfPresent ? getToolchainStatus(coeditRoot) : null;
  const venvPy = path.join(
    coeditRoot || ".",
    ".venv",
    process.platform === "win32" ? "Scripts" : "bin",
    process.platform === "win32" ? "python.exe" : "python"
  );

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    if (verifyIfPresent && preStatus) {
      if (["node", "uv", "ffmpeg"].includes(target)) {
        const st = preStatus.managed?.[target];
        if (st?.activeExecutable && !st?.updateAvailable) {
          log(`Verified ${target} (${st.installedVersion || st.activeExecutable}).`, i, target, "done");
          results.push({ ok: true, id: target, verified: true, skippedDownload: true, executable: st.activeExecutable });
          continue;
        }
      } else if (target === "venv" && existsSync(venvPy)) {
        log("Verified Python MCP environment (.venv).", i, target, "done");
        results.push({ ok: true, id: "venv", verified: true, skippedDownload: true, executable: venvPy });
        continue;
      }
    }
    log(`Preparing ${target}...`, i, target, "running");
    try {
      let out;
      if (target === "node") {
        out = await installPortableNode({ fetchImpl, spawnImpl, onLog: (m) => log(m, i, target) });
      } else if (target === "uv") {
        out = await installPortableUv({ fetchImpl, spawnImpl, onLog: (m) => log(m, i, target) });
      } else if (target === "ffmpeg") {
        out = await installPortableFfmpeg({ fetchImpl, spawnImpl, onLog: (m) => log(m, i, target) });
      } else if (target === "venv") {
        const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);
        const uvBin = findBinary(process.platform === "win32" ? ["uv.exe", "uv"] : ["uv"], env);
        if (!uvBin) throw new Error("uv missing — install uv first.");
        const r = await runProcess(uvBin, ["sync", "--directory", coeditRoot, "--group", "dev"], {
          cwd: coeditRoot,
          env,
          spawnImpl,
          onLog: (m) => log(m.trim(), i, target),
        });
        if (!r.ok) throw new Error(r.stderr || `uv sync exited ${r.code}`);
        out = { ok: true, id: "venv" };
      } else if (target === "playwright") {
        const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);
        const uvBin = findBinary(process.platform === "win32" ? ["uv.exe", "uv"] : ["uv"], env);
        if (!uvBin) throw new Error("uv missing — install uv first.");
        const r1 = await runProcess(uvBin, ["sync", "--directory", coeditRoot, "--extra", "motion"], { cwd: coeditRoot, env, spawnImpl });
        if (!r1.ok) throw new Error(r1.stderr || `uv sync --extra motion failed`);
        const pwBin = path.join(coeditRoot, ".venv", process.platform === "win32" ? "Scripts/playwright.exe" : "bin/playwright");
        if (existsSync(pwBin)) {
          const r2 = await runProcess(pwBin, ["install", "chromium"], { cwd: coeditRoot, env, spawnImpl });
          if (!r2.ok) throw new Error(r2.stderr || "playwright install chromium failed");
        }
        out = { ok: true, id: "playwright" };
      } else if (target === "remotion") {
        const remRes = await ensureRemotionStudioCache({
          coeditRoot,
          spawnImpl,
          verifyIfPresent,
          onLog: (m) => log(m, i, target),
        });
        if (!remRes.ok) throw new Error(remRes.error || "remotion cache setup failed");
        out = remRes;
      } else if (target === "faster_whisper") {
        const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);
        const uvBin = findBinary(process.platform === "win32" ? ["uv.exe", "uv"] : ["uv"], env);
        if (!uvBin) throw new Error("uv missing — install uv first.");
        const r = await runProcess(uvBin, ["sync", "--directory", coeditRoot, "--extra", "captions"], { cwd: coeditRoot, env, spawnImpl });
        if (!r.ok) throw new Error(r.stderr || "uv sync --extra captions failed");
        out = { ok: true, id: "faster_whisper" };
      } else if (target === "rea") {
        out = await installNpmTool("rea-agents", { coeditRoot, spawnImpl, binAliases: ["rea"], onLog: (m) => log(m, i, target) });
      } else if (target === "opencode") {
        out = await installNpmTool("opencode-ai", { coeditRoot, spawnImpl, binAliases: ["opencode"], onLog: (m) => log(m, i, target) });
      } else if (target === "gemini_cli") {
        out = await installNpmTool("@google/gemini-cli", { coeditRoot, spawnImpl, binAliases: ["gemini"], onLog: (m) => log(m, i, target) });
      } else {
        throw new Error(`Unknown toolchain target: ${target}`);
      }
      results.push({ target, ok: true, ...out });
      log(`${target} ready.`, i, target, "done");
    } catch (err) {
      results.push({ target, ok: false, error: err.message });
      log(`${target} failed: ${err.message}`, i, target, "error");
    }
  }

  linkManagedBinariesToUserPath();
  return {
    ok: results.every((r) => r.ok),
    results,
    toolchain: getToolchainStatus(coeditRoot),
  };
}

export function loadCapabilityCatalog(coeditRoot) {
  const { description, packages } = loadTrustPolicy(coeditRoot);
  return { description, packages };
}

export function classifyTrustTier(coeditRoot, { kind, source }) {
  const cleanSource = String(source || "").trim();
  const { packages, officialNpm, officialRuntimes } = loadTrustPolicy(coeditRoot);
  const inCatalog = packages.some((p) => {
    const pkg = String(p.package || "");
    const pkgShort = pkg.includes("@") ? pkg.split("@")[1] : pkg;
    return (
      p.id === cleanSource ||
      pkg === cleanSource ||
      pkgShort === cleanSource ||
      p.url === cleanSource ||
      (p.repo && cleanSource.startsWith(String(p.repo)))
    );
  });
  if (inCatalog) return "verified_catalog";
  if ((kind === "npm_tool" || kind === "cli") && NPM_SPEC_RE.test(cleanSource)) {
    const basePkg = cleanSource.replace(/(?!^)@.*$/, "");
    if (officialNpm.has(basePkg)) return "official_registry";
  }
  if (kind === "runtime" && officialRuntimes.has(cleanSource)) {
    return "official_registry";
  }
  return "external_unverified";
}

function resolveSkillDirRecursive(srcDir, dstDir, stageRoot, seenRealDirs = new Set()) {
  const realStageRoot = realpathSync(stageRoot);
  const realCurSrc = realpathSync(srcDir);
  if (!resolveInside(realStageRoot, realCurSrc)) {
    throw new Error(`Skill directory symlink points outside repository: ${srcDir}`);
  }
  if (seenRealDirs.has(realCurSrc)) return;
  seenRealDirs.add(realCurSrc);

  mkdirSync(dstDir, { recursive: true });
  for (const ent of readdirSync(srcDir)) {
    if (ent === ".git") continue;
    const sPath = path.join(srcDir, ent);
    const dPath = path.join(dstDir, ent);
    const lst = lstatSync(sPath);
    let realTarget = sPath;
    if (lst.isSymbolicLink()) {
      realTarget = realpathSync(sPath);
      if (!resolveInside(realStageRoot, realTarget)) {
        throw new Error(`Refused symlink pointing outside cloned repository: ${ent}`);
      }
    }
    const st = statSync(realTarget);
    if (st.isDirectory()) {
      resolveSkillDirRecursive(realTarget, dPath, realStageRoot, seenRealDirs);
    } else if (st.isFile()) {
      copyFileSync(realTarget, dPath);
    }
  }
}

export async function installApprovedCapability(
  reqItem,
  { coeditRoot, spawnImpl = spawn, onProgress } = {}
) {
  const kind = String(reqItem.kind || "").trim().toLowerCase();
  const source = String(reqItem.source || "").trim();
  const rawName = String(reqItem.name || "").trim();
  const skillSlug = rawName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);

  onProgress?.({ kind: "capability", id: reqItem.id, status: "running", message: `Installing ${reqItem.name}...` });

  let installResult;
  if (kind === "skill") {
    if (!skillSlug || skillSlug.startsWith("coedit-")) {
      throw new Error(`Invalid or protected skill name '${skillSlug}'.`);
    }
    const catalog = loadCapabilityCatalog(coeditRoot);
    const catEntry = (catalog.packages || []).find((p) => {
      const pkg = String(p.package || "");
      const pkgShort = pkg.includes("@") ? pkg.split("@")[1] : pkg;
      return p.id === source || pkg === source || pkgShort === skillSlug || p.url === source || p.repo === source;
    });
    let rawSpec = String(catEntry?.package || catEntry?.repo || source).trim();
    let subSkill = reqItem.subdir || "";
    if (!rawSpec.startsWith("https://") && rawSpec.includes("@")) {
      const [repoPart, skillPart] = rawSpec.split("@");
      rawSpec = repoPart;
      if (!subSkill && skillPart) subSkill = skillPart;
    }
    let repoUrl = catEntry?.url?.startsWith("https://github.com/") ? catEntry.url : rawSpec;
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoUrl)) {
      repoUrl = `https://github.com/${repoUrl}.git`;
    }
    if (!repoUrl.startsWith("https://")) {
      throw new Error(`Skill installs require a catalog package or HTTPS Git repo URL (got '${source}').`);
    }
    const gitBin = findBinary(process.platform === "win32" ? ["git.exe", "git"] : ["git"], env);
    if (!gitBin) throw new Error("git is required to clone external skill repositories.");

    const stageDir = path.join(os.tmpdir(), `coedit-skill-${Date.now()}-${randomUUID().slice(0, 6)}`);
    rmSync(stageDir, { recursive: true, force: true });
    try {
      const cloneArgs = ["clone", "--depth", "1", repoUrl, stageDir];
      const cr = await runProcess(gitBin, cloneArgs, { cwd: coeditRoot, env, spawnImpl });
      if (!cr.ok) throw new Error(cr.stderr.trim() || "git clone failed");

      const candidateDirs = [
        subSkill ? resolveInside(stageDir, subSkill) : null,
        subSkill ? resolveInside(stageDir, `skills/${subSkill}`) : null,
        subSkill ? resolveInside(stageDir, `.agents/skills/${subSkill}`) : null,
        resolveInside(stageDir, `skills/${skillSlug}`),
        resolveInside(stageDir, `.agents/skills/${skillSlug}`),
        stageDir,
      ].filter(Boolean);
      const picked = candidateDirs.find((d) => existsSync(path.join(d, "SKILL.md")));
      if (!picked) {
        throw new Error(`No SKILL.md found in cloned source for '${skillSlug}'.`);
      }
      const skillText = readFileSync(path.join(picked, "SKILL.md"), "utf8");
      if (!skillText.startsWith("---")) {
        throw new Error("Invalid SKILL.md: missing YAML frontmatter.");
      }

      const targetSkillDir = resolveInside(path.join(coeditRoot, ".agents", "skills"), skillSlug);
      if (!targetSkillDir) throw new Error("Invalid target skill path.");
      rmSync(targetSkillDir, { recursive: true, force: true });
      resolveSkillDirRecursive(picked, targetSkillDir, stageDir);
      installResult = {
        ok: true,
        kind: "skill",
        name: skillSlug,
        destination: path.relative(coeditRoot, targetSkillDir),
        license: catEntry?.license || reqItem.license_note || "Third-party (review LICENSE)",
      };
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  } else if (kind === "npm_tool" || kind === "cli") {
    const cleanSpec = source.startsWith("npx:") ? source.slice(4).trim() : source;
    const aliases = reqItem.binAliases || (skillSlug ? [skillSlug] : []);
    installResult = await installNpmTool(cleanSpec, { coeditRoot, spawnImpl, binAliases: aliases });
  } else if (kind === "plugin") {
    const agyBin = findBinary(process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"], env);
    if (!agyBin) throw new Error("Antigravity CLI (`agy`) not found on PATH.");
    const pr = await runProcess(agyBin, ["plugin", "install", source], { cwd: coeditRoot, env, spawnImpl });
    if (!pr.ok) throw new Error(pr.stderr.trim() || `agy plugin install failed (exit ${pr.code})`);
    installResult = { ok: true, kind: "plugin", source, output: pr.stdout.trim() };
  } else if (kind === "runtime") {
    const runtimeOut = await installManagedRuntimes({ coeditRoot, targets: [source], spawnImpl });
    if (!runtimeOut.ok) {
      throw new Error(runtimeOut.results?.[0]?.error || `Runtime install failed for ${source}`);
    }
    installResult = { ok: true, kind: "runtime", target: source };
  } else {
    throw new Error(`Unsupported capability kind: ${kind}`);
  }

  await updateJsonStateLocked(coeditRoot, "capabilities.mutex", "installed_capabilities.json", { items: [] }, (cur) => {
    const nextItems = (cur?.items || []).filter((it) => !(it.kind === kind && it.name === reqItem.name));
    nextItems.push({
      id: reqItem.id,
      kind,
      name: reqItem.name,
      source,
      trust_tier: reqItem.trust_tier || classifyTrustTier(coeditRoot, { kind, source }),
      license_note: reqItem.license_note || installResult.license || "",
      approved_by: reqItem.approved_by || "desktop_ui",
      installedAtMs: Date.now(),
      result: installResult,
    });
    return { items: nextItems };
  });
  onProgress?.({ kind: "capability", id: reqItem.id, status: "done", message: `${reqItem.name} installed cleanly.` });
  return installResult;
}

export function getToolchainStatus(coeditRoot) {
  const { root, binDir, npmGlobalBinDir } = resolveToolsRoot();
  const manifest = readVersionsManifest();
  const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot }, coeditRoot);
  const managed = {};
  for (const id of ["node", "uv", "ffmpeg"]) {
    const rec = manifest.tools?.[id] || null;
    const binHit = findBinary(process.platform === "win32" ? [`${id}.exe`, id] : [id], env);
    const recordedTarget = rec?.targetVersion || rec?.version || null;
    managed[id] = {
      targetVersion: TARGET_TOOL_VERSIONS[id],
      installedVersion: rec?.version || null,
      managedExecutable: rec?.executable && existsSync(rec.executable) ? rec.executable : null,
      activeExecutable: binHit,
      updateAvailable: Boolean(recordedTarget && recordedTarget !== TARGET_TOOL_VERSIONS[id]),
    };
  }
  const installedFile = path.join(coeditRoot, ".coedit", "installed_capabilities.json");
  const reqFile = path.join(coeditRoot, ".coedit", "capability_requests.json");
  return {
    ok: true,
    toolsRoot: root,
    binDir,
    npmGlobalBinDir,
    targetVersions: TARGET_TOOL_VERSIONS,
    managed,
    remotionStudioCache: getRemotionCacheStatus(coeditRoot),
    installedCapabilities: readJsonSafe(installedFile, { items: [] }).items || [],
    capabilityRequests: readJsonSafe(reqFile, { requests: [] }).requests || [],
  };
}
