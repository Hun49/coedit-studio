import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function createIsolatedWorkspace() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit_ui_rt_"));
  mkdirSync(path.join(tmp, ".coedit"), { recursive: true });
  mkdirSync(path.join(tmp, "projects"), { recursive: true });
  cpSync(path.join(repoRoot, "AGENTS.md"), path.join(tmp, "AGENTS.md"));
  cpSync(path.join(repoRoot, "plugins"), path.join(tmp, "plugins"), { recursive: true });
  cpSync(path.join(repoRoot, "packages"), path.join(tmp, "packages"), { recursive: true });
  cpSync(path.join(repoRoot, ".agents"), path.join(tmp, ".agents"), { recursive: true });
  mkdirSync(path.join(tmp, "mcp-servers"), { recursive: true });
  cpSync(path.join(repoRoot, "mcp-servers", "common"), path.join(tmp, "mcp-servers", "common"), {
    recursive: true,
  });
  writeFileSync(
    path.join(tmp, ".coedit", "qa_state.json"),
    JSON.stringify({
      history: [
        {
          kind: "video_qc",
          target_path: path.join(tmp, "projects", "demo", "outputs", "final.mp4"),
          passed: true,
          timestamp_ms: Date.now() - 1000,
        },
      ],
      targets: {},
    })
  );
  // Seed a project at brief_pending gate so Electron UI runtime test exercises palette search & UI checkpoint approval
  const seededDir = path.join(tmp, "projects", "brief-gate-demo");
  mkdirSync(path.join(seededDir, "inputs"), { recursive: true });
  mkdirSync(path.join(seededDir, "working"), { recursive: true });
  mkdirSync(path.join(seededDir, "preview"), { recursive: true });
  mkdirSync(path.join(seededDir, "outputs"), { recursive: true });
  writeFileSync(
    path.join(seededDir, "project.json"),
    JSON.stringify({
      slug: "brief-gate-demo",
      title: "Cyber Sneaker",
      phase: "brief_pending",
      user_prompt: "Create a cyber sneaker launch cut",
      brief_approved: false,
      midway_preview_approved: false,
      qa_verified: false,
      approval_sources: {},
      created_at_ms: Date.now() - 5000,
      updated_at_ms: Date.now() - 5000,
      history: [],
    })
  );
  writeFileSync(
    path.join(seededDir, "brief.json"),
    JSON.stringify({
      plain_english_brief: {
        title: "Cyber Sneaker",
        mood: "Neon kinetic energy",
        format: "9:16 vertical short",
      },
      updated_at_ms: Date.now() - 4000,
    })
  );
  return tmp;
}

test("CoEdit Desktop Electron UI executes all Settings actions end-to-end with zero console errors", (t) => {
  const isWin = process.platform === "win32";
  const electronBin = path.join(
    repoRoot,
    "apps",
    "coedit-desktop",
    "node_modules",
    ".bin",
    isWin ? "electron.cmd" : "electron"
  );
  if (!existsSync(electronBin)) {
    t.skip("Electron binary not installed in apps/coedit-desktop/node_modules");
    return;
  }
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    t.skip("Linux headless display unavailable");
    return;
  }

  const tmpRoot = createIsolatedWorkspace();
  const tmpUserData = mkdtempSync(path.join(os.tmpdir(), "coedit_ui_ud_"));
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "coedit_ui_home_"));
  const env = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.HEYGEN_API_KEY;
  delete env.ELEVENLABS_API_KEY;
  delete env.ELECTRON_RUN_AS_NODE;
  env.HOME = tmpHome;
  env.COEDIT_ROOT = tmpRoot;
  env.COEDIT_USER_DATA = tmpUserData;
  env.COEDIT_ELECTRON_RUNTIME_TEST = "1";

  try {
    const res = spawnSync(electronBin, [path.join(repoRoot, "apps", "coedit-desktop")], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
    });
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    assert.equal(res.status, 0, `Electron runtime probe failed (${res.status}):\n${combined}`);

    const jsonLine = String(res.stdout || "")
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.trim().startsWith("{"));
    assert.ok(jsonLine, `Missing JSON runtime output:\n${combined}`);
    const parsed = JSON.parse(jsonLine);
    assert.equal(parsed.runtimeOk, true, JSON.stringify(parsed, null, 2));
    assert.deepEqual(parsed.consoleErrors, []);

    const profile = JSON.parse(readFileSync(path.join(tmpRoot, ".coedit", "workspace_profile.json"), "utf8"));
    assert.equal(profile.cliAgent, "opencode");
    assert.equal(profile.speedProfile, "express");
    assert.equal(profile.cliSettings?.agy?.model, "gemini-4-hydrogen-medium");
    assert.equal(profile.cliSettings?.agy?.effort, "medium");
    assert.equal(profile.cliSettings?.opencode?.provider, "opencode-go");
    assert.equal(profile.cliSettings?.opencode?.model, "opencode-go/kimi-k3.1-pro");
    assert.equal(profile.cliSettings?.opencode?.effort, "high");
    assert.equal(profile.includeBetaUpdates, false);
    assert.equal(profile.autoSyncStudioPack, true);
    assert.deepEqual(profile.disabledServers, []);

    const consent = JSON.parse(readFileSync(path.join(tmpRoot, ".coedit", "consent.json"), "utf8"));
    assert.equal(consent.grants["all-desktop-apps"].granted, true);

    const seededState = JSON.parse(readFileSync(path.join(tmpRoot, "projects", "brief-gate-demo", "project.json"), "utf8"));
    assert.equal(seededState.brief_approved, true);
    assert.equal(seededState.approval_sources?.brief_approved, "desktop_ui");
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(tmpUserData, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Renderer UI helpers sanitize HTML/links cleanly and engine serves UI bundle with CSP protections", async () => {
  // Arrange
  const uiMod = await import("../apps/coedit-desktop/renderer/ui.js");
  const { createCoeditEngine } = await import("../services/coedit-engine/src/server.mjs");

  // Act / Assert — UI escaping & Markdown sanitization
  assert.equal(uiMod.esc('<img onerror="alert(1)" & \'>'), "&lt;img onerror=&quot;alert(1)&quot; &amp; &#39;&gt;");
  const xssRendered = uiMod.renderMarkdown(
    'Hello <script>alert(1)</script> and [click](javascript:alert(1)) and [safe](https://example.com/a"b)!'
  );
  assert.doesNotMatch(xssRendered, /<script>/i);
  assert.doesNotMatch(xssRendered, /href="javascript:/i);
  assert.match(xssRendered, /&lt;script&gt;/);
  assert.match(xssRendered, /<a href="https:\/\/example\.com\/a&quot;b" target="_blank" rel="noreferrer noopener">safe<\/a>/);
  assert.equal(uiMod.fmtBytes(1536), "1.5 KB");
  assert.equal(uiMod.phaseInfo("preview_pending").label, "Preview pending");

  // Static UI + SDK serving integration
  const tmpRoot = createIsolatedWorkspace();
  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    uiDir: path.join(repoRoot, "apps", "coedit-desktop", "renderer"),
  });
  try {
    const htmlResp = await fetch(`${engine.url}/`);
    assert.equal(htmlResp.status, 200);
    assert.equal(htmlResp.headers.get("x-frame-options"), "DENY");
    assert.match(htmlResp.headers.get("content-security-policy") || "", /default-src 'self'/);
    assert.match(await htmlResp.text(), /<title>CoEdit Studio<\/title>/);

    const sdkResp = await fetch(`${engine.url}/sdk/coedit-client.mjs`);
    assert.equal(sdkResp.status, 200);
    assert.equal(sdkResp.headers.get("x-content-type-options"), "nosniff");

    const travResp = await fetch(`${engine.url}/..%2fpackage.json`);
    assert.equal(travResp.status, 404);

    // Incremental block splitting matches full renderMarkdown identically across prose, code fences, blockquotes, and lists
    const complexMd = [
      "## Heading One",
      "First paragraph with **bold** and [safe](https://example.com).",
      "",
      "```js",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "> [!NOTE] Heads up",
      "> Line two",
      "",
      "- Item 1",
      "- Item 2",
    ].join("\n");
    const blocks = uiMod.splitMarkdownBlocks(complexMd);
    assert.equal(blocks.length, 4);
    assert.equal(blocks.map((b) => uiMod.renderMarkdown(b)).join(""), uiMod.renderMarkdown(complexMd));
  } finally {
    await engine.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Audit #3 Desktop reliability: single-instance lock wiring & syncPackagedStudioBundle preserves custom state across upgrades", async () => {
  const { syncPackagedStudioBundle } = await import("../apps/coedit-desktop/electron/bundleSync.mjs");

  const mainSrc = readFileSync(path.join(repoRoot, "apps", "coedit-desktop", "electron", "main.mjs"), "utf8");
  assert.match(mainSrc, /requestSingleInstanceLock/);
  assert.match(mainSrc, /second-instance/);
  assert.match(mainSrc, /coedit:commit-workspace/);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit_bundle_sync_"));
  try {
    const bundleV1 = path.join(tmp, "bundle-v1");
    const bundleV2 = path.join(tmp, "bundle-v2");
    const ws = path.join(tmp, "user-workspace");

    for (const [dir, ver, markerText] of [
      [bundleV1, "0.1.0", "# AGENTS v1\n"],
      [bundleV2, "0.2.0", "# AGENTS v2 upgraded\n"],
    ]) {
      mkdirSync(path.join(dir, ".agents", "skills", "coedit-preflight"), { recursive: true });
      mkdirSync(path.join(dir, "mcp-servers", "common"), { recursive: true });
      mkdirSync(path.join(dir, "plugins", "coedit"), { recursive: true });
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "coedit", version: ver }));
      writeFileSync(path.join(dir, "AGENTS.md"), markerText);
      writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { "coedit-bootstrap": { command: "node", v: ver } } }));
      writeFileSync(path.join(dir, ".agents", "skills", "coedit-preflight", "SKILL.md"), `---\nname: coedit-preflight\ndescription: v${ver}\n---\n`);
      writeFileSync(path.join(dir, "mcp-servers", "common", "helper.py"), `VERSION = "${ver}"\n`);
      writeFileSync(path.join(dir, "plugins", "coedit", "mcp_config.json"), JSON.stringify({ mcpServers: { bootstrap: { v: ver } } }));
    }

    // 1. Initial sync initializes v1 workspace
    const initRes = syncPackagedStudioBundle(bundleV1, ws);
    assert.equal(initRes.initialized, true);
    assert.equal(readFileSync(path.join(ws, "AGENTS.md"), "utf8"), "# AGENTS v1\n");

    // Simulate user data: projects, consent, custom MCP server, third-party skill
    mkdirSync(path.join(ws, "projects", "my-video"), { recursive: true });
    writeFileSync(path.join(ws, "projects", "my-video", "project.json"), '{"slug":"my-video"}');
    writeFileSync(path.join(ws, ".coedit", "consent.json"), '{"grants":{"capcut":{"granted":true}}}');
    mkdirSync(path.join(ws, "mcp-servers", "custom", "audacity_mcp"), { recursive: true });
    writeFileSync(path.join(ws, "mcp-servers", "custom", "audacity_mcp", "server.py"), "# custom\n");
    const curMcp = JSON.parse(readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    curMcp.mcpServers["coedit-audacity"] = { command: "node", args: ["scripts/run_mcp.mjs", "custom/audacity_mcp"] };
    writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify(curMcp, null, 2));

    // 2. Upgrade to v2 refreshes first-party files + merges .mcp.json while keeping custom/user data
    const upgRes = syncPackagedStudioBundle(bundleV2, ws);
    assert.equal(upgRes.upgraded, true);
    assert.equal(upgRes.version, "0.2.0");
    assert.equal(readFileSync(path.join(ws, "AGENTS.md"), "utf8"), "# AGENTS v2 upgraded\n");
    assert.match(readFileSync(path.join(ws, "mcp-servers", "common", "helper.py"), "utf8"), /0\.2\.0/);
    assert.equal(existsSync(path.join(ws, "projects", "my-video", "project.json")), true);
    assert.equal(existsSync(path.join(ws, "mcp-servers", "custom", "audacity_mcp", "server.py")), true);
    assert.match(readFileSync(path.join(ws, ".coedit", "consent.json"), "utf8"), /capcut/);
    const mergedMcp = JSON.parse(readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.ok(mergedMcp.mcpServers["coedit-audacity"]);

    // 3. Repeated launch at same version short-circuits cleanly
    const noopRes = syncPackagedStudioBundle(bundleV2, ws);
    assert.equal(noopRes.upgraded, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("npm run app (scripts/start_app.mjs) strips ELECTRON_RUN_AS_NODE, isolates dev userData, and recovers closed macOS windows", (t) => {
  const isWin = process.platform === "win32";
  const electronBin = path.join(repoRoot, "apps", "coedit-desktop", "node_modules", ".bin", isWin ? "electron.cmd" : "electron");
  if (!existsSync(electronBin)) {
    t.skip("Electron binary not installed in apps/coedit-desktop/node_modules");
    return;
  }
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    t.skip("Linux headless display unavailable");
    return;
  }

  const mainSrc = readFileSync(path.join(repoRoot, "apps", "coedit-desktop", "electron", "main.mjs"), "utf8");
  assert.match(mainSrc, /coedit-desktop-dev/);
  assert.match(mainSrc, /!mainWindow && engineInstance && app\.isReady\(\)/);
  assert.match(mainSrc, /render-process-gone/);

  const tmpRoot = createIsolatedWorkspace();
  const tmpUserData = mkdtempSync(path.join(os.tmpdir(), "coedit_start_app_ud_"));
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "coedit_start_app_home_"));
  const env = { ...process.env };
  delete env.GEMINI_API_KEY;
  env.HOME = tmpHome;
  env.COEDIT_ROOT = tmpRoot;
  env.COEDIT_USER_DATA = tmpUserData;
  env.COEDIT_ELECTRON_SMOKE = "1";
  // Simulate being invoked from inside VS Code / Electron IDE terminal
  env.ELECTRON_RUN_AS_NODE = "1";

  try {
    const res = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "start_app.mjs")], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
    });
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    assert.equal(res.status, 0, `start_app.mjs smoke launch failed (${res.status}):\n${combined}`);
    assert.match(combined, /Launching CoEdit Desktop/);
    const jsonLine = String(res.stdout || "")
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.trim().startsWith("{"));
    assert.ok(jsonLine, `Missing JSON smoke output:\n${combined}`);
    const parsed = JSON.parse(jsonLine);
    assert.equal(parsed.smokeOk, true, JSON.stringify(parsed, null, 2));
    assert.deepEqual(parsed.consoleErrors, []);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(tmpUserData, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
