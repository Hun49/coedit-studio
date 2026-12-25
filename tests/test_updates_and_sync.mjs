import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkForAppUpdate,
  classifyReleaseImportance,
  compareSemver,
  downloadAndVerifyUpdate,
  isBetaVersion,
  isTrustedGithubUrl,
  parseSemver,
  pickTargetRelease,
  safeGithubFetch,
} from "../services/coedit-engine/src/updateManager.mjs";
import {
  buildStudioPackArtifacts,
  checkAndSyncStudioPack,
  createStudioTarGz,
  extractSafeTarGz,
} from "../services/coedit-engine/src/studioSync.mjs";
import { syncPackagedStudioBundle } from "../services/coedit-engine/src/bundleSync.mjs";
import { createCoeditEngine } from "../services/coedit-engine/src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function buildRawTarWithEntry({ name, typeFlag = "0", data = Buffer.alloc(0), pax = null }) {
  const blocks = [];
  if (pax !== null) {
    const line = `${pax.length + 3} ${pax}\n`;
    const paxData = Buffer.from(line, "utf8");
    const hdr = Buffer.alloc(512, 0);
    hdr.write("PaxHeader/entry", 0, "utf8");
    hdr.write("0000644\0", 100, "ascii");
    hdr.write("0000000\0", 108, "ascii");
    hdr.write("0000000\0", 116, "ascii");
    hdr.write(paxData.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = "x".charCodeAt(0);
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    blocks.push(hdr, paxData);
    const rem = paxData.length % 512;
    if (rem) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
  hdr.write("0000644\0", 100, "ascii");
  hdr.write("0000000\0", 108, "ascii");
  hdr.write("0000000\0", 116, "ascii");
  hdr.write(data.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  hdr.fill(0x20, 148, 156);
  hdr[156] = typeFlag.charCodeAt(0);
  hdr.write("ustar\0", 257, 6, "ascii");
  hdr.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  blocks.push(hdr, data);
  const rem = data.length % 512;
  if (rem) blocks.push(Buffer.alloc(512 - rem, 0));
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

test("Semver, beta filtering, platform selection, and importance classification", () => {
  assert.equal(isBetaVersion("0.8.0-beta.1"), true);
  assert.equal(isBetaVersion("0.8.0"), false);
  assert.equal(parseSemver("v1.2.3-rc.4").patch, 3);
  assert.equal(compareSemver("0.8.0", "0.8.0-beta.5") > 0, true);
  assert.equal(compareSemver("0.8.0-beta.2", "0.8.0-beta.1") > 0, true);
  assert.equal(compareSemver("0.8.0-beta.3", "0.8.0-beta.2") > 0, true);
  assert.equal(compareSemver("0.9.0-beta.1", "0.8.0-beta.3") > 0, true);
  assert.equal(compareSemver("1.0.0", "0.99.0") > 0, true);

  assert.equal(classifyReleaseImportance({ currentVersion: "0.8.0-beta.1", targetVersion: "1.0.0" }), "major");
  assert.equal(
    classifyReleaseImportance({
      currentVersion: "0.8.0",
      targetVersion: "0.8.1",
      body: "Small fixes <!-- coedit-importance: important -->",
    }),
    "important"
  );
  assert.equal(
    classifyReleaseImportance({
      currentVersion: "0.8.0",
      targetVersion: "0.8.1",
      manifest: { importance: "major" },
    }),
    "major"
  );
  assert.equal(classifyReleaseImportance({ currentVersion: "0.8.0", targetVersion: "0.8.1", body: "Minor polish" }), "optional");

  const releases = [
    {
      tag_name: "studio-pack-latest",
      prerelease: false,
      draft: false,
      assets: [{ name: "studio-pack.tar.gz", browser_download_url: "https://github.com/Hun49/coedit-studio/releases/download/studio-pack-latest/studio-pack.tar.gz" }],
    },
    {
      tag_name: "v0.9.0-beta.1",
      prerelease: true,
      draft: false,
      body: "Beta preview",
      assets: [
        { name: "CoEdit-Studio-0.9.0-beta.1-mac-arm64.dmg", browser_download_url: "https://github.com/Hun49/coedit-studio/releases/download/v0.9.0-beta.1/CoEdit-Studio-0.9.0-beta.1-mac-arm64.dmg" },
        { name: "SHA256SUMS.txt", browser_download_url: "https://github.com/Hun49/coedit-studio/releases/download/v0.9.0-beta.1/SHA256SUMS.txt" },
      ],
    },
    {
      tag_name: "v0.8.5",
      prerelease: false,
      draft: false,
      body: "Stable patch",
      assets: [
        { name: "CoEdit-Studio-0.8.5-win-x64-setup.exe", browser_download_url: "https://github.com/Hun49/coedit-studio/releases/download/v0.8.5/CoEdit-Studio-0.8.5-win-x64-setup.exe" },
        { name: "SHA256SUMS.txt", browser_download_url: "https://github.com/Hun49/coedit-studio/releases/download/v0.8.5/SHA256SUMS.txt" },
      ],
    },
  ];

  const stableOnly = pickTargetRelease(releases, { currentVersion: "0.8.0-beta.1", includeBeta: false, platform: "win32", arch: "x64" });
  assert.equal(stableOnly.version, "0.8.5");
  assert.equal(stableOnly.asset.name, "CoEdit-Studio-0.8.5-win-x64-setup.exe");

  const withBeta = pickTargetRelease(releases, { currentVersion: "0.8.0-beta.1", includeBeta: true, platform: "darwin", arch: "arm64" });
  assert.equal(withBeta.version, "0.9.0-beta.1");
  assert.equal(withBeta.asset.name, "CoEdit-Studio-0.9.0-beta.1-mac-arm64.dmg");
});

test("Trusted GitHub host enforcement blocks spoofed URLs and unsafe redirects", async () => {
  assert.equal(isTrustedGithubUrl("https://github.com/Hun49/coedit-studio/releases/download/v0.8.0/a.dmg"), true);
  assert.equal(isTrustedGithubUrl("https://objects.githubusercontent.com/github-production-release-asset/123"), true);
  assert.equal(isTrustedGithubUrl("https://github.com/other/repo/releases/download/v1/a.dmg"), false);
  assert.equal(isTrustedGithubUrl("http://github.com/Hun49/coedit-studio/releases"), false);
  assert.equal(isTrustedGithubUrl("https://evil.example.com/coedit.dmg"), false);

  await assert.rejects(
    safeGithubFetch("https://github.com/Hun49/coedit-studio/releases/download/v0.8.0/a.dmg", {
      fetchFn: async () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/malware.dmg" } }),
    }),
    /untrusted_update_url/
  );
});

test("checkForAppUpdate & downloadAndVerifyUpdate validate SHA-256 and reject tampered installers", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit_upd_"));
  try {
    mkdirSync(path.join(tmp, ".coedit"), { recursive: true });
    const installerBytes = Buffer.from("fake-dmg-installer-payload-v0.9.0");
    const installerSha = crypto.createHash("sha256").update(installerBytes).digest("hex");
    let serveTampered = false;

    const fakeFetch = async (url) => {
      if (url.includes("/releases?")) {
        return new Response(
          JSON.stringify([
            {
              tag_name: "v0.9.0",
              prerelease: false,
              draft: false,
              body: "Release notes",
              assets: [
                {
                  name: "CoEdit-Studio-0.9.0-mac-arm64.dmg",
                  size: installerBytes.length,
                  browser_download_url: "https://github.com/Hun49/coedit-studio/releases/download/v0.9.0/CoEdit-Studio-0.9.0-mac-arm64.dmg",
                },
                {
                  name: "SHA256SUMS.txt",
                  browser_download_url: "https://github.com/Hun49/coedit-studio/releases/download/v0.9.0/SHA256SUMS.txt",
                },
                {
                  name: "update-manifest.json",
                  browser_download_url: "https://github.com/Hun49/coedit-studio/releases/download/v0.9.0/update-manifest.json",
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("update-manifest.json")) {
        return new Response(JSON.stringify({ schema: 1, version: "0.9.0", importance: "important" }), { status: 200 });
      }
      if (url.endsWith("SHA256SUMS.txt")) {
        return new Response(`${installerSha}  CoEdit-Studio-0.9.0-mac-arm64.dmg\n`, { status: 200 });
      }
      if (url.endsWith(".dmg")) {
        return new Response(serveTampered ? Buffer.from("tampered-bytes") : installerBytes, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const chk = await checkForAppUpdate({
      coeditRoot: tmp,
      currentVersion: "0.8.0-beta.1",
      includeBeta: false,
      platform: "darwin",
      arch: "arm64",
      fetchFn: fakeFetch,
    });
    assert.equal(chk.available.version, "0.9.0");
    assert.equal(chk.available.importance, "important");
    assert.equal(chk.available.autoDownload, true);

    serveTampered = true;
    await assert.rejects(
      downloadAndVerifyUpdate({ coeditRoot: tmp, release: chk.available, fetchFn: fakeFetch }),
      /sha256_mismatch/
    );
    assert.equal(existsSync(path.join(tmp, ".coedit", "updates", "CoEdit-Studio-0.9.0-mac-arm64.dmg")), false);

    serveTampered = false;
    const dl = await downloadAndVerifyUpdate({ coeditRoot: tmp, release: chk.available, fetchFn: fakeFetch });
    assert.equal(dl.ok, true);
    assert.equal(dl.cached, false);
    assert.equal(dl.downloaded.sha256, installerSha);

    const cachedDl = await downloadAndVerifyUpdate({ coeditRoot: tmp, release: chk.available, fetchFn: fakeFetch });
    assert.equal(cachedDl.cached, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("studioSync tar extractor rejects symlinks, PAX linkpath, and traversal while live sync preserves user servers and projects", async () => {
  const zlib = await import("node:zlib");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit_sync_"));
  try {
    // Archive security gates
    for (const [desc, rawTar] of [
      ["symlink", buildRawTarWithEntry({ name: "evil-link", typeFlag: "2" })],
      ["hardlink", buildRawTarWithEntry({ name: "evil-hard", typeFlag: "1" })],
      ["traversal", buildRawTarWithEntry({ name: "../../etc/passwd", typeFlag: "0", data: Buffer.from("x") })],
      ["pax_linkpath", buildRawTarWithEntry({ name: "normal.txt", typeFlag: "0", data: Buffer.from("x"), pax: "linkpath=/etc/passwd" })],
    ]) {
      const gz = zlib.gzipSync(rawTar);
      const outDir = path.join(tmp, `unsafe-${desc}`);
      mkdirSync(outDir, { recursive: true });
      assert.throws(() => extractSafeTarGz(gz, outDir), /forbidden|traversal|unsafe/, `Expected rejection for ${desc}`);
    }

    // Build mock workspace + studio pack source
    const packSrc = path.join(tmp, "pack-src");
    const ws = path.join(tmp, "workspace");
    mkdirSync(path.join(packSrc, ".agents", "skills", "coedit-preflight"), { recursive: true });
    mkdirSync(path.join(packSrc, "mcp-servers", "common"), { recursive: true });
    mkdirSync(path.join(packSrc, "plugins", "coedit"), { recursive: true });
    writeFileSync(path.join(packSrc, "package.json"), JSON.stringify({ name: "coedit-studio", version: "0.8.0-beta.2" }));
    writeFileSync(path.join(packSrc, "AGENTS.md"), "# AGENTS updated\n");
    writeFileSync(path.join(packSrc, "uv.lock"), "version = 2\n");
    writeFileSync(
      path.join(packSrc, ".mcp.json"),
      JSON.stringify({ mcpServers: { "coedit-media": { command: "node", v: 2 } } })
    );
    writeFileSync(
      path.join(packSrc, ".agents", "skills", "coedit-preflight", "SKILL.md"),
      "---\nname: coedit-preflight\ndescription: synced v2\n---\n"
    );
    writeFileSync(path.join(packSrc, "mcp-servers", "common", "helper.py"), "SYNC_VER = 2\n");

    const { manifest, tarBuffer } = buildStudioPackArtifacts({
      repoRoot: packSrc,
      packVersion: "0.8.0-beta.2+pack.1",
      minAppVersion: "0.8.0-beta.1",
    });

    // Seed existing user workspace
    mkdirSync(path.join(ws, ".coedit"), { recursive: true });
    mkdirSync(path.join(ws, "projects", "film-1"), { recursive: true });
    mkdirSync(path.join(ws, "mcp-servers", "custom", "user_tool"), { recursive: true });
    mkdirSync(path.join(ws, ".agents", "skills", "custom-user-skill"), { recursive: true });
    writeFileSync(path.join(ws, "AGENTS.md"), "# AGENTS v1\n");
    writeFileSync(path.join(ws, "uv.lock"), "version = 1\n");
    writeFileSync(path.join(ws, "projects", "film-1", "project.json"), '{"slug":"film-1"}');
    writeFileSync(path.join(ws, "mcp-servers", "custom", "user_tool", "server.py"), "# keep me\n");
    writeFileSync(path.join(ws, ".agents", "skills", "custom-user-skill", "SKILL.md"), "# third party\n");
    writeFileSync(
      path.join(ws, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "coedit-media": { command: "node", v: 1 },
          "custom-user-mcp": { command: "python", args: ["custom.py"] },
        },
      })
    );

    const fakeFetch = async (url) => {
      if (url.endsWith("studio-pack.json")) return new Response(JSON.stringify(manifest), { status: 200 });
      if (url.endsWith("studio-pack.tar.gz")) return new Response(tarBuffer, { status: 200 });
      return new Response("missing", { status: 404 });
    };

    // Older app binary gets clean requiresAppUpdate gate
    const gated = await checkAndSyncStudioPack({
      coeditRoot: ws,
      appVersion: "0.7.0-beta.1",
      fetchFn: fakeFetch,
    });
    assert.equal(gated.requiresAppUpdate, true);
    assert.equal(gated.applied, false);
    assert.equal(readFileSync(path.join(ws, "AGENTS.md"), "utf8"), "# AGENTS v1\n");

    // Newer app binary never downgrades to an older studio pack
    const newerApp = await checkAndSyncStudioPack({
      coeditRoot: ws,
      appVersion: "1.0.0",
      fetchFn: fakeFetch,
    });
    assert.equal(newerApp.upToDate, true);
    assert.equal(newerApp.applied, false);
    assert.equal(readFileSync(path.join(ws, "AGENTS.md"), "utf8"), "# AGENTS v1\n");

    // Compatible app binary applies live pack, updates first-party MCPs, flags uvSyncNeeded, preserves custom state
    const synced = await checkAndSyncStudioPack({
      coeditRoot: ws,
      appVersion: "0.8.0-beta.1",
      fetchFn: fakeFetch,
    });
    assert.equal(synced.applied, true);
    assert.equal(synced.uvSyncNeeded, true);
    assert.equal(readFileSync(path.join(ws, "AGENTS.md"), "utf8"), "# AGENTS updated\n");
    assert.match(readFileSync(path.join(ws, "mcp-servers", "common", "helper.py"), "utf8"), /SYNC_VER = 2/);
    assert.equal(existsSync(path.join(ws, "projects", "film-1", "project.json")), true);
    assert.equal(existsSync(path.join(ws, "mcp-servers", "custom", "user_tool", "server.py")), true);
    assert.equal(existsSync(path.join(ws, ".agents", "skills", "custom-user-skill", "SKILL.md")), true);
    const mergedMcp = JSON.parse(readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.equal(mergedMcp.mcpServers["coedit-media"].v, 2);
    assert.equal(mergedMcp.mcpServers["custom-user-mcp"].command, "python");

    // Same version without +pack.N suffix never overwrites an existing workspace on first check
    const freshWs = path.join(tmp, "fresh-same-ver");
    mkdirSync(path.join(freshWs, ".coedit"), { recursive: true });
    writeFileSync(path.join(freshWs, "AGENTS.md"), "# Local 0.9.0-beta.1\n");
    const sameBase = buildStudioPackArtifacts({
      repoRoot: packSrc,
      packVersion: "0.9.0-beta.1",
      minAppVersion: "0.9.0-beta.1",
    });
    const sameBaseRes = await checkAndSyncStudioPack({
      coeditRoot: freshWs,
      appVersion: "0.9.0-beta.1",
      fetchFn: async (url) =>
        url.endsWith("studio-pack.json")
          ? new Response(JSON.stringify(sameBase.manifest), { status: 200 })
          : new Response(sameBase.tarBuffer, { status: 200 }),
    });
    assert.equal(sameBaseRes.upToDate, true);
    assert.equal(sameBaseRes.applied, false);
    assert.equal(readFileSync(path.join(freshWs, "AGENTS.md"), "utf8"), "# Local 0.9.0-beta.1\n");

    // Second run with same pack version short-circuits
    const noop = await checkAndSyncStudioPack({
      coeditRoot: ws,
      appVersion: "0.8.0-beta.1",
      fetchFn: fakeFetch,
    });
    assert.equal(noop.upToDate, true);
    assert.equal(noop.applied, false);

    // bundleSync merge directly preserves custom servers while updating built-ins
    const directRes = syncPackagedStudioBundle(packSrc, ws, { force: true });
    assert.equal(directRes.upgraded, true);
    const postBundleMcp = JSON.parse(readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.equal(postBundleMcp.mcpServers["custom-user-mcp"].command, "python");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Engine /api/updates/status & profile persistence plus scripts/pack_studio.mjs real repo pack", async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "coedit_srv_upd_"));
  const packOut = path.join(tmpRoot, "pack-dist");
  const packExtract = path.join(tmpRoot, "pack-extracted");
  mkdirSync(path.join(tmpRoot, ".coedit"), { recursive: true });
  mkdirSync(path.join(tmpRoot, "projects"), { recursive: true });

  const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
  try {
    const headers = { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" };

    const stRes = await fetch(`${engine.url}/api/updates/status`, { headers });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.ok, true);
    assert.equal(stJson.includeBetaUpdates, true);
    assert.equal(stJson.autoSyncStudioPack, true);

    const profRes = await fetch(`${engine.url}/api/profile`, {
      method: "POST",
      headers,
      body: JSON.stringify({ includeBetaUpdates: false, autoSyncStudioPack: false }),
    });
    assert.equal(profRes.status, 200);

    const stRes2 = await fetch(`${engine.url}/api/updates/status`, { headers });
    const stJson2 = await stRes2.json();
    assert.equal(stJson2.includeBetaUpdates, false);
    assert.equal(stJson2.autoSyncStudioPack, false);

    const dlNoAvail = await fetch(`${engine.url}/api/updates/download`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(dlNoAvail.status, 400);

    const packProc = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "pack_studio.mjs"), packOut], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(packProc.status, 0, packProc.stderr || packProc.stdout);
    const packManifest = JSON.parse(readFileSync(path.join(packOut, "studio-pack.json"), "utf8"));
    assert.ok(packManifest.fileCount > 50);
    assert.ok(packManifest.skillsCount >= 10);
    assert.ok(packManifest.mcpServersCount >= 8);

    const gz = readFileSync(path.join(packOut, "studio-pack.tar.gz"));
    const actualSha = crypto.createHash("sha256").update(gz).digest("hex");
    assert.equal(actualSha, packManifest.sha256);

    mkdirSync(packExtract, { recursive: true });
    const extracted = extractSafeTarGz(gz, packExtract);
    assert.equal(extracted.length, packManifest.fileCount);
    assert.equal(existsSync(path.join(packExtract, "AGENTS.md")), true);
  } finally {
    await engine.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
