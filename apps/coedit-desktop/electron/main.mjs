import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from "electron";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { syncPackagedStudioBundle } from "./bundleSync.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoDevRoot = path.resolve(appRoot, "..", "..");

function hasRedirectedHome() {
  return Boolean(
    process.env.HOME &&
      process.platform !== "win32" &&
      path.resolve(process.env.HOME) !== path.resolve(app.getPath("home"))
  );
}

if (process.env.COEDIT_USER_DATA) {
  app.setPath("userData", path.resolve(process.env.COEDIT_USER_DATA));
} else if (hasRedirectedHome()) {
  app.setPath("userData", path.join(process.env.HOME, ".coedit-desktop-data"));
} else if (!app.isPackaged) {
  // Isolate unpackaged dev launches (npm run app) from an already-running packaged CoEdit.app
  app.setPath("userData", path.join(app.getPath("appData"), "coedit-desktop-dev"));
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  console.error("[coedit-desktop] Another CoEdit instance is already running for this userData profile; focusing existing window.");
  app.quit();
}

function resolveEngineRoot() {
  if (app.isPackaged) {
    return path.join(app.getAppPath(), ".bundle");
  }
  return repoDevRoot;
}

function resolveResourcesRoot() {
  if (app.isPackaged) {
    return process.resourcesPath;
  }
  return repoDevRoot;
}

function ensurePackagedStudioWorkspace(workspaceDir) {
  const bundleDir = path.join(resolveResourcesRoot(), "studio-bundle");
  try {
    syncPackagedStudioBundle(bundleDir, workspaceDir);
  } catch (err) {
    console.error("[coedit-desktop] Failed to sync packaged workspace bundle:", err?.message || err);
  }
}

function resolveDefaultWorkspace() {
  if (process.env.COEDIT_ELECTRON_RUNTIME_TEST === "1" && !process.env.COEDIT_ROOT) {
    throw new Error("COEDIT_ELECTRON_RUNTIME_TEST=1 requires an isolated COEDIT_ROOT workspace.");
  }
  if (process.env.COEDIT_ROOT) {
    const resolved = path.resolve(process.env.COEDIT_ROOT);
    mkdirSync(resolved, { recursive: true });
    if (app.isPackaged) ensurePackagedStudioWorkspace(resolved);
    return resolved;
  }
  const settingsFile = path.join(app.getPath("userData"), "coedit-shell.json");
  if (existsSync(settingsFile)) {
    try {
      const cfg = JSON.parse(readFileSync(settingsFile, "utf8"));
      if (cfg.workspaceRoot && existsSync(cfg.workspaceRoot)) {
        ensurePackagedStudioWorkspace(cfg.workspaceRoot);
        return cfg.workspaceRoot;
      }
    } catch {}
  }
  if (!app.isPackaged && existsSync(path.join(repoDevRoot, "AGENTS.md"))) {
    return repoDevRoot;
  }
  const fallbackBase = hasRedirectedHome()
    ? path.join(process.env.HOME, "Documents")
    : app.getPath("documents");
  const fallback = path.join(fallbackBase, "CoEdit-Studio");
  mkdirSync(fallback, { recursive: true });
  ensurePackagedStudioWorkspace(fallback);
  return fallback;
}

function saveWorkspacePreference(workspaceRoot) {
  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
    writeFileSync(
      path.join(app.getPath("userData"), "coedit-shell.json"),
      JSON.stringify({ workspaceRoot }, null, 2)
    );
  } catch {}
}

let mainWindow = null;
let engineInstance = null;
let runtimeTestMockSrv = null;

async function startRuntimeTestBrainServer() {
  if (runtimeTestMockSrv) return runtimeTestMockSrv;
  const srv = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      let bodyStr = "";
      for await (const ch of req) bodyStr += ch;
      const body = JSON.parse(bodyStr || "{}");
      const usr = String(body.messages?.[body.messages.length - 1]?.content || "");
      let parsed = {};
      try {
        const idx = usr.indexOf("{");
        if (idx >= 0) parsed = JSON.parse(usr.slice(idx));
      } catch {}
      const slug = String(parsed?.input?.slug || "project");
      let payload = {};
      if (usr.startsWith("<task:plan>")) {
        payload = {
          workflow: "image_thumbnail",
          reasoning: "Render crisp 16:9 thumbnail with Pillow and verify Vision QA metrics.",
          title: "Clean YouTube Thumbnail",
          hook: "Bold focal thumbnail contrast",
          summary: "Render crisp 16:9 thumbnail and run automated image QA.",
          script: ["Generate crisp dark thumbnail", "Run visual QC check"],
          steps: ["Generate thumbnail visual", "Run visual QC check"],
          route: "direct",
          tool_calls: [
            {
              name: "create_thumbnail_or_poster",
              args: {
                output_path: `projects/${slug}/outputs/${slug}-final.png`,
                width: 1280,
                height: 720,
                bg_color: "#111827",
                title_text: "COEDIT STUDIO",
                subtitle_text: "Clean studio design",
                accent_color: "#38BDF8",
              },
            },
            {
              name: "inspect_image_metrics",
              args: { image_path: `projects/${slug}/outputs/${slug}-final.png` },
            },
          ],
        };
      } else if (usr.startsWith("<task:reply>")) {
        const aj = parsed?.input?.agent_json || {};
        const outFile = aj.output_files?.[0] || aj.preview_files?.[0] || "";
        payload = {
          reply_template: aj.status === "delivered" ? "success_final" : "success_preview",
          summary: outFile ? `Your thumbnail is ready at ${outFile} and passed visual checks.` : "Completed your visual cleanly.",
          next_choices: ["Open", "Make Another"],
          next_card: null,
        };
      } else if (usr.startsWith("<task:think>")) {
        payload = {
          pulse: "Rendering crisp thumbnail and verifying metrics…",
          thinking_title: "Generating thumbnail",
          steps: ["Creating 1280x720 composition", "Running Vision QA check"],
          why: "Building directly with Brain 2.1 model tool calls before Vision QA.",
        };
      } else {
        payload = {
          workflow: "image_thumbnail",
          skills: ["coedit-image-design"],
          tools: ["create_thumbnail_or_poster", "inspect_image_metrics"],
          fast_lane: false,
          action: "dispatch_agent",
          clarify_question: null,
          choices: [],
          card: null,
          template_id: null,
          preset_id: null,
          agent_brief: "Create a clean 16:9 YouTube thumbnail and verify with Vision QA.",
          reason: "Thumbnail task maps directly to image design tool chain.",
        };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  runtimeTestMockSrv = srv;
  return srv;
}

async function closeEngineAndMocks() {
  if (engineInstance) {
    await engineInstance.close();
    engineInstance = null;
  }
  if (runtimeTestMockSrv) {
    try {
      runtimeTestMockSrv.closeAllConnections?.();
    } catch {}
    await new Promise((r) => runtimeTestMockSrv.close(r));
    runtimeTestMockSrv = null;
  }
}

async function startBackendEngine() {
  const engineRoot = resolveEngineRoot();
  const engineEntry = path.join(engineRoot, "services", "coedit-engine", "src", "server.mjs");
  const uiDir = path.join(appRoot, "renderer");
  const coeditRoot = resolveDefaultWorkspace();
  let mockBrainUrl = "";
  if (process.env.COEDIT_ELECTRON_RUNTIME_TEST === "1" && !process.env.COEDIT_BRAIN_MOCK_URL) {
    const srv = await startRuntimeTestBrainServer();
    mockBrainUrl = `http://127.0.0.1:${srv.address().port}`;
  }
  const { createCoeditEngine } = await import(pathToFileURL(engineEntry).href);
  engineInstance = await createCoeditEngine({
    coeditRoot,
    port: 0,
    uiDir,
    ...(mockBrainUrl ? { mockBrainUrl } : {}),
  });
  return engineInstance;
}

function createWindow(engine) {
  const isMac = process.platform === "darwin";
  const headlessTest =
    process.env.COEDIT_ELECTRON_SMOKE === "1" ||
    process.env.COEDIT_ELECTRON_RUNTIME_TEST === "1";
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    show: !headlessTest,
    backgroundColor: "#101011",
    titleBarStyle: isMac ? "hiddenInset" : "hidden",
    ...(isMac ? { trafficLightPosition: { x: 16, y: 12 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Restrict external navigation inside the desktop shell
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (ev, targetUrl) => {
    const allowedPrefix = process.env.COEDIT_UI_URL || engine.url;
    try {
      if (new URL(targetUrl).origin !== new URL(allowedPrefix).origin) {
        ev.preventDefault();
      }
    } catch {
      ev.preventDefault();
    }
  });

  const consoleErrors = [];
  mainWindow.webContents.on("console-message", (_ev, level, message) => {
    if (level >= 2) consoleErrors.push(message);
  });
  mainWindow.webContents.on("preload-error", (_ev, preloadPath, err) => {
    consoleErrors.push(`preload-error(${preloadPath}): ${err?.message || err}`);
    console.error(`[coedit-desktop] Preload error (${preloadPath}):`, err);
  });
  mainWindow.webContents.on("render-process-gone", (_ev, details) => {
    console.error("[coedit-desktop] Renderer process exited unexpectedly:", details);
  });
  if (process.env.COEDIT_ELECTRON_RUNTIME_TEST !== "1" && process.env.COEDIT_ELECTRON_SMOKE !== "1") {
    mainWindow.webContents.on("did-fail-load", (_ev, code, desc, url) => {
      console.error(`[coedit-desktop] Failed to load UI (${code}: ${desc}) at ${url}`);
    });
  }

  const resolveSafeUiUrl = () => {
    const raw = String(process.env.COEDIT_UI_URL || "").trim();
    if (!raw) return `${engine.url}/`;
    try {
      const parsed = new URL(raw);
      const isLoopback =
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
      if (app.isPackaged && !isLoopback) {
        console.warn(`[coedit-desktop] Ignoring non-loopback COEDIT_UI_URL in packaged build: ${raw}`);
        return `${engine.url}/`;
      }
      return parsed.href;
    } catch {
      return `${engine.url}/`;
    }
  };
  const targetUrl = resolveSafeUiUrl();
  mainWindow.loadURL(targetUrl);

  if (process.env.COEDIT_ELECTRON_RUNTIME_TEST === "1") {
    mainWindow.webContents.once("did-finish-load", async () => {
      try {
        const runtime = await mainWindow.webContents.executeJavaScript(
          `(async () => {
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const waitUntil = async (fn, timeout = 8000) => {
              const deadline = Date.now() + timeout;
              while (Date.now() < deadline) {
                const v = await fn();
                if (v) return v;
                await sleep(80);
              }
              return null;
            };
            await waitUntil(() => {
              const cnt = document.getElementById("serversList")?.children?.length || 0;
              const rText = document.getElementById("readinessLabel")?.textContent || "";
              return cnt >= 9 && rText && rText !== "Checking machine…";
            }, 10000);

            if (document.getElementById("onboardingDialog")?.open) {
              document.querySelector('[data-ob="skip-first"]')?.click();
              await sleep(120);
            }

            // Topbar CLI selector + Provider/Model/Effort popover persistence
            const cliSel = document.getElementById("cliDriverSelect");
            cliSel.value = "agy";
            cliSel.dispatchEvent(new Event("change", { bubbles: true }));
            await sleep(160);
            document.getElementById("engineConfigBtn")?.click();
            await waitUntil(() => !document.getElementById("engineConfigPop")?.classList.contains("hidden"), 2000);
            const agyCustomInp = document.getElementById("cliCustomModelInput");
            agyCustomInp.value = "gemini-4-hydrogen-medium";
            document.getElementById("applyCustomModelBtn")?.click();
            await sleep(180);
            const agyEff = document.getElementById("cliEffortSelect");
            if (agyEff && !agyEff.disabled) {
              agyEff.value = "medium";
              agyEff.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(180);
            }
            const agySummary = document.getElementById("engineConfigSummary")?.textContent || "";

            cliSel.value = "opencode";
            cliSel.dispatchEvent(new Event("change", { bubbles: true }));
            await sleep(220);
            const ocCustomInp = document.getElementById("cliCustomModelInput");
            ocCustomInp.value = "opencode-go/kimi-k3.1-pro";
            document.getElementById("applyCustomModelBtn")?.click();
            await sleep(180);
            const ocEff = document.getElementById("cliEffortSelect");
            if (ocEff && !ocEff.disabled) {
              ocEff.value = "high";
              ocEff.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(180);
            }
            const ocSummary = document.getElementById("engineConfigSummary")?.textContent || "";
            document.getElementById("engineConfigBtn")?.click();

            // Topbar speed profile selector persistence
            const speedSel = document.getElementById("speedProfileSelect");
            if (speedSel) {
              speedSel.value = "express";
              speedSel.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(250);
            }

            // Open Settings
            document.getElementById("openSettingsBtn")?.click();
            const settingsOpened = Boolean(document.getElementById("settingsDialog")?.open);

            // 1. Appearance tab
            document.querySelector('[data-theme-choice="dark"]')?.click();
            const darkThemeApplied = document.documentElement.dataset.theme === "dark";
            const glassToggle = document.getElementById("glassToggle");
            glassToggle.click();
            const glassTurnedOff = document.documentElement.dataset.glass === "off";

            // 2. MCP servers tab
            document.querySelector('[data-settings-tab="servers"]')?.click();
            const mediaDetails = document.querySelector('.server-item[data-server="media"] details.server-details');
            if (mediaDetails) mediaDetails.open = true;
            const pcToggle = document.querySelector('[data-server-toggle="pc"]');
            pcToggle.click();
            const serverCountAfterOff = await waitUntil(() => {
              const txt = document.getElementById("settingsServersCount")?.textContent || "";
              return txt.includes("/") ? txt : null;
            }, 4000);
            const mediaKeptOpen = Boolean(document.querySelector('.server-item[data-server="media"] details.server-details')?.open);
            document.querySelector('[data-server-toggle="pc"]')?.click();
            const serverCountAfterOn = await waitUntil(() => {
              const txt = document.getElementById("settingsServersCount")?.textContent || "";
              return txt && !txt.includes("/") ? txt : null;
            }, 4000);
            document.getElementById("refreshToolingBtn")?.click();
            await sleep(200);

            // 3. Apps & permissions tab
            document.querySelector('[data-settings-tab="apps"]')?.click();
            const desktopConsent = document.querySelector('[data-consent-key="all-desktop-apps"]');
            const initialConsent = Boolean(desktopConsent?.checked);
            desktopConsent.click();
            const consentChanged = await waitUntil(() => {
              const el = document.querySelector('[data-consent-key="all-desktop-apps"]');
              return el && Boolean(el.checked) !== initialConsent;
            }, 4000);
            const appHintBtn = document.querySelector('[data-app-hint]');
            let appHintOpened = true;
            let copyTriggered = true;
            if (appHintBtn) {
              appHintBtn.click();
              await sleep(120);
              appHintOpened = Boolean(document.querySelector('.app-hint code'));
              const copyBtn = document.querySelector('[data-copy-text]');
              if (copyBtn) {
                copyBtn.click();
                await sleep(80);
                copyTriggered = copyBtn.textContent?.includes("Copied") ?? true;
              }
            }

            // 4. Skills search tab
            document.querySelector('[data-settings-tab="skills"]')?.click();
            const skillInput = document.getElementById("skillSearchInput");
            skillInput.value = "stickman";
            skillInput.dispatchEvent(new Event("input", { bubbles: true }));
            await sleep(80);
            const filteredSkillText = document.getElementById("domainsList")?.textContent || "";
            skillInput.value = "";
            skillInput.dispatchEvent(new Event("input", { bubbles: true }));

            // 5. QA log tab
            document.querySelector('[data-settings-tab="qa"]')?.click();
            const qaRendered = Boolean(document.getElementById("qaLogList") && document.getElementById("qaCountMeta"));
            const qaCountText = document.getElementById("qaCountMeta")?.textContent || "0";

            // 6. AI & runtimes tab (Brain selector + Gemini key save + clear; rules mode removed)
            document.querySelector('[data-settings-tab="ai"]')?.click();
            const brainSel = document.getElementById("brainModeSelect");
            let brainModeOk = false;
            if (brainSel) {
              const noRulesOpt = !Array.from(brainSel.options).some((o) => o.value === "rules");
              brainSel.value = "local_llm";
              brainSel.dispatchEvent(new Event("change", { bubbles: true }));
              const localApplied = Boolean(await waitUntil(() => document.getElementById("brainModeBadge")?.textContent === "LOCAL", 4000));
              brainSel.value = "auto";
              brainSel.dispatchEvent(new Event("change", { bubbles: true }));
              const autoApplied = Boolean(await waitUntil(() => document.getElementById("brainModeBadge")?.textContent === "AUTO", 4000));
              brainModeOk = Boolean(noRulesOpt && localApplied && autoApplied);
            }
            const geminiInp = document.getElementById("geminiKeyInput");
            geminiInp.value = "AIzaRuntimeVerifyKey9999";
            document.getElementById("saveGeminiKeyBtn")?.click();
            const geminiSetOk = Boolean(await waitUntil(() => document.getElementById("geminiKeyBadge")?.textContent === "SET", 5000));
            const clearVisible = !document.getElementById("clearGeminiKeyBtn")?.classList.contains("hidden");
            document.getElementById("clearGeminiKeyBtn")?.click();
            const geminiClearedOk = Boolean(await waitUntil(() => document.getElementById("geminiKeyBadge")?.textContent === "NOT SET", 5000));
            const toolchainLabel = document.getElementById("toolchainStatusBadge")?.textContent || "";

            // 7. Workspace tab
            document.querySelector('[data-settings-tab="workspace"]')?.click();
            const workspacePathText = document.getElementById("workspacePath")?.textContent || "";

            // 7b. Updates & Sync tab
            document.querySelector('[data-settings-tab="updates"]')?.click();
            const updatesReady = Boolean(
              await waitUntil(
                () =>
                  document.getElementById("includeBetaToggle") &&
                  (document.getElementById("appUpdateStatusText")?.textContent || "").includes("Running v"),
                5000
              )
            );
            const betaTog = document.getElementById("includeBetaToggle");
            const syncTog = document.getElementById("autoSyncStudioToggle");
            const betaWasOn = Boolean(betaTog?.checked);
            if (betaTog) {
              betaTog.checked = false;
              betaTog.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(160);
            }
            const syncWasOn = Boolean(syncTog?.checked);
            if (syncTog) {
              syncTog.checked = false;
              syncTog.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(120);
              syncTog.checked = true;
              syncTog.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(160);
            }
            const updatesTabOk = Boolean(updatesReady && betaWasOn && syncWasOn);

            // 8. Tour & guide tab (version, docs, tour & sanitized diagnostics copy)
            document.querySelector('[data-settings-tab="about"]')?.click();
            const versionText = document.getElementById("appVersionMeta")?.textContent || "";
            document.getElementById("copyDiagnosticsBtn")?.click();
            const diagCopiedOk = Boolean(
              await waitUntil(
                () => document.querySelector("#copyDiagnosticsBtn span")?.textContent === "Copied",
                4000
              )
            );
            document.getElementById("settingsDocsBtn")?.click();
            const guideOpened = Boolean(document.getElementById("guideDialog")?.open);
            document.getElementById("closeGuideBtn")?.click();
            document.getElementById("openSettingsBtn")?.click();
            document.querySelector('[data-settings-tab="about"]')?.click();
            document.getElementById("settingsTourBtn")?.click();
            const tourReopened = Boolean(document.getElementById("onboardingDialog")?.open);
            let onboardingStepsOk = false;
            if (tourReopened) {
              document.querySelector('[data-ob="to-scan"]')?.click();
              const scanReady = await waitUntil(() => {
                const txt = document.getElementById("onboardingBody")?.textContent || "";
                return txt.includes("FFmpeg") && document.querySelector('[data-ob="to-fix"]');
              }, 6000);
              document.querySelector('[data-ob="to-fix"]')?.click();
              await sleep(60);
              const fixReady = Boolean(document.querySelector('[data-ob="to-trust"]'));
              document.querySelector('[data-ob="to-trust"]')?.click();
              await sleep(60);
              const trustReady = Boolean(document.querySelector('[data-ob="to-tour"]'));
              onboardingStepsOk = Boolean(scanReady && fixReady && trustReady);
              document.querySelector('[data-ob="to-tour"]')?.click();
              await sleep(80);
              const tourVisible = !document.getElementById("tourOverlay")?.classList.contains("hidden");
              document.getElementById("tourNextBtn")?.click();
              await sleep(40);
              document.getElementById("tourSkipBtn")?.click();
              await sleep(120);
              onboardingStepsOk = Boolean(onboardingStepsOk && tourVisible && !document.getElementById("onboardingDialog")?.open);
            }
            // Re-apply desired CLI + speed profile cleanly after tour completion
            const cliSelAfter = document.getElementById("cliDriverSelect");
            if (cliSelAfter) {
              cliSelAfter.value = "opencode";
              cliSelAfter.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(180);
            }

            // Chrome toggles: Thinking + Left/Right panels + Command Palette project search & selection
            const appEl = document.getElementById("app");
            document.getElementById("toggleLeftBtn")?.click();
            const leftToggled = Boolean(appEl?.classList.contains("left-collapsed"));
            document.getElementById("toggleLeftBtn")?.click();
            document.getElementById("toggleRightBtn")?.click();
            const rightToggled = Boolean(appEl?.classList.contains("right-collapsed"));
            document.getElementById("toggleRightBtn")?.click();
            document.getElementById("thinkingToggleBtn")?.click();
            const thinkingPressed = document.getElementById("thinkingToggleBtn")?.getAttribute("aria-pressed") === "true";
            document.getElementById("searchRowBtn")?.click();
            await sleep(80);
            const paletteOpened = !document.getElementById("commandPalette")?.classList.contains("hidden");
            const paletteInp = document.getElementById("paletteInput");
            let paletteSearchMatched = false;
            let briefApprovedViaUi = false;
            if (paletteInp) {
              paletteInp.value = "Cyber Sneaker";
              paletteInp.dispatchEvent(new Event("input", { bubbles: true }));
              await sleep(60);
              const firstItem = document.querySelector("#paletteList [data-palette-idx]");
              paletteSearchMatched = Boolean(firstItem && firstItem.textContent.includes("Cyber Sneaker"));
              if (firstItem) {
                firstItem.click();
                const gateBtn = await waitUntil(() => document.querySelector('[data-gate-approve="brief_approved"]'), 4000);
                if (gateBtn) {
                  gateBtn.click();
                  briefApprovedViaUi = Boolean(
                    await waitUntil(() => document.querySelector(".gate-card.approved"), 5000)
                  );
                }
              }
            } else {
              window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            }

            // Composer file attach tile + remove + quick-chip prompt enable
            const dt = new DataTransfer();
            dt.items.add(new File(["sample brief notes"], "clip_brief.txt", { type: "text/plain" }));
            const fileInp = document.getElementById("hiddenFileInput");
            let attachmentTileRendered = false;
            let attachmentRemovedOk = false;
            if (fileInp) {
              fileInp.files = dt.files;
              fileInp.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(60);
              const tileTxt = document.getElementById("attachmentTiles")?.textContent || "";
              attachmentTileRendered = tileTxt.includes("clip_brief.txt") && !document.getElementById("attachmentTiles")?.classList.contains("hidden");
              document.querySelector("[data-att-remove]")?.click();
              await sleep(40);
              attachmentRemovedOk = Boolean(document.getElementById("attachmentTiles")?.classList.contains("hidden"));
            }

            const betaChipPresent = Array.from(document.querySelectorAll(".chip-btn")).some((b) =>
              b.textContent.includes("5-sec beta check")
            );
            document.querySelector(".chip-btn")?.click();
            const composerReady = Boolean(document.getElementById("promptInput")?.value?.length && !document.getElementById("sendBtn")?.disabled);

            // Clicking New project must NOT turn COEDIT wordmark solid white (opacity stays debossed < 0.15)
            const initialWmOpacity = parseFloat(getComputedStyle(document.getElementById("coeditWordmark")).opacity || "0");
            document.getElementById("newProjectBtn")?.click();
            await sleep(420);
            const newChatWmOpacity = parseFloat(getComputedStyle(document.getElementById("coeditWordmark")).opacity || "0");
            const externalOpenBlocked = !(await window.coeditDesktop?.openPath?.("/etc/passwd"));
            const externalRevealBlocked = !(await window.coeditDesktop?.revealInFolder?.("/etc/passwd"));
            const terminalBtnRemoved = !document.getElementById("openTerminalBtn");
            const shellDrawerRemoved = !document.getElementById("consoleDrawer");

            // Verify CoEdit Brain 2.1 model-first Plan Gate -> Approve & Build -> Direct tool_calls + Vision QA + live WebSocket updates
            if (speedSel) {
              speedSel.value = "guided";
              speedSel.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(160);
            }
            const prevCount = document.querySelectorAll("#projectList [data-slug]").length;
            const pInp = document.getElementById("promptInput");
            const sBtn = document.getElementById("sendBtn");
            let brainDirectDelivered = false;
            let wsProjectAdded = false;
            if (pInp && sBtn) {
              pInp.value = "Design a clean YouTube thumbnail";
              pInp.dispatchEvent(new Event("input", { bubbles: true }));
              await sleep(40);
              sBtn.click();
              const execBtn = await waitUntil(() => document.querySelector('[data-plan-execute="1"]'), 6000);
              wsProjectAdded = Boolean(
                await waitUntil(() => document.querySelectorAll("#projectList [data-slug]").length > prevCount, 5000)
              );
              if (execBtn) {
                execBtn.click();
                brainDirectDelivered = Boolean(
                  await waitUntil(() => {
                    const card = document.querySelector('[data-stage-key="delivery"]');
                    return Boolean(card && card.textContent.includes("PASS") && card.textContent.includes("DELIVERED"));
                  }, 12000)
                );
              }
            }
            if (speedSel) {
              speedSel.value = "express";
              speedSel.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(180);
            }

            return {
              settingsOpened,
              cliValue: cliSel.value,
              agySummary,
              ocSummary,
              speedProfileValue: speedSel?.value || "",
              darkThemeApplied,
              glassTurnedOff,
              serverCountAfterOff,
              mediaKeptOpen,
              serverCountAfterOn,
              consentChanged,
              appHintOpened,
              copyTriggered,
              filteredHasStickman: filteredSkillText.includes("coedit-stickman-studio"),
              qaRendered,
              qaCountText,
              brainModeOk,
              geminiSetOk,
              clearVisible,
              geminiClearedOk,
              toolchainLabel,
              workspacePathText,
              updatesTabOk,
              versionText,
              diagCopiedOk,
              guideOpened,
              tourReopened,
              onboardingStepsOk,
              leftToggled,
              rightToggled,
              thinkingPressed,
              paletteOpened,
              paletteSearchMatched,
              briefApprovedViaUi,
              attachmentTileRendered,
              attachmentRemovedOk,
              betaChipPresent,
              composerReady,
              initialWmOpacity,
              newChatWmOpacity,
              externalOpenBlocked,
              externalRevealBlocked,
              terminalBtnRemoved,
              shellDrawerRemoved,
              wsProjectAdded,
              brainDirectDelivered,
            };
          })()`
        );
        const runtimeOk = Boolean(
          runtime.settingsOpened &&
            runtime.cliValue === "opencode" &&
            runtime.agySummary.includes("gemini-4-hydrogen-medium") &&
            runtime.ocSummary.includes("kimi-k3.1-pro") &&
            runtime.ocSummary.includes("high") &&
            runtime.speedProfileValue === "express" &&
            runtime.darkThemeApplied &&
            runtime.glassTurnedOff &&
            runtime.serverCountAfterOff &&
            runtime.mediaKeptOpen &&
            runtime.serverCountAfterOn &&
            runtime.consentChanged &&
            runtime.appHintOpened &&
            runtime.copyTriggered &&
            runtime.filteredHasStickman &&
            runtime.qaRendered &&
            Number(runtime.qaCountText) >= 1 &&
            runtime.brainModeOk &&
            runtime.geminiSetOk &&
            runtime.clearVisible &&
            runtime.geminiClearedOk &&
            runtime.workspacePathText &&
            runtime.updatesTabOk &&
            runtime.versionText.includes(app.getVersion()) &&
            runtime.diagCopiedOk &&
            runtime.guideOpened &&
            runtime.tourReopened &&
            runtime.onboardingStepsOk &&
            runtime.leftToggled &&
            runtime.rightToggled &&
            runtime.thinkingPressed &&
            runtime.paletteOpened &&
            runtime.paletteSearchMatched &&
            runtime.briefApprovedViaUi &&
            runtime.attachmentTileRendered &&
            runtime.attachmentRemovedOk &&
            runtime.betaChipPresent &&
            runtime.composerReady &&
            runtime.initialWmOpacity > 0.02 &&
            runtime.initialWmOpacity < 0.15 &&
            runtime.newChatWmOpacity > 0.02 &&
            runtime.newChatWmOpacity < 0.15 &&
            runtime.externalOpenBlocked &&
            runtime.externalRevealBlocked &&
            runtime.terminalBtnRemoved &&
            runtime.shellDrawerRemoved &&
            runtime.wsProjectAdded &&
            runtime.brainDirectDelivered &&
            consoleErrors.length === 0
        );
        console.log(JSON.stringify({ runtimeOk, runtime, consoleErrors }));
        await closeEngineAndMocks();
        app.exit(runtimeOk ? 0 : 1);
      } catch (err) {
        console.error(JSON.stringify({ runtimeOk: false, error: err.message, consoleErrors }));
        await closeEngineAndMocks();
        app.exit(1);
      }
    });
    mainWindow.webContents.once("did-fail-load", async (_e, code, desc) => {
      console.error(JSON.stringify({ runtimeOk: false, code, desc }));
      if (engineInstance) await engineInstance.close();
      app.exit(1);
    });
  } else if (process.env.COEDIT_ELECTRON_SMOKE === "1") {
    mainWindow.webContents.once("did-finish-load", async () => {
      try {
        // Poll briefly until boot() finishes WS connect + /api/tooling + /api/projects
        const probe = await mainWindow.webContents.executeJavaScript(
          `(async () => {
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline) {
              const cnt = document.getElementById("serversList")?.children?.length || 0;
              const rText = document.getElementById("readinessLabel")?.textContent || "";
              if (cnt >= 9 && rText && rText !== "Checking machine…") break;
              await new Promise((r) => setTimeout(r, 100));
            }
            const hasBridge = Boolean(window.coeditDesktop);
            const conn = hasBridge ? await window.coeditDesktop.getEngineConnection() : null;
            const titleText = document.title;
            const wordmarkVisible = Boolean(document.getElementById("coeditWordmark"));
            const readinessText = document.getElementById("readinessLabel")?.textContent || "";
            const onboardingOpen = Boolean(document.getElementById("onboardingDialog")?.open);
            const serversCount = document.getElementById("serversList")?.children?.length || 0;
            return {
              hasBridge,
              hasToken: Boolean(conn?.token),
              titleText,
              wordmarkVisible,
              readinessText,
              onboardingOpen,
              serversCount,
            };
          })()`
        );
        const smokeOk = Boolean(
          probe.hasBridge &&
            probe.hasToken &&
            probe.wordmarkVisible &&
            probe.serversCount >= 9 &&
            consoleErrors.length === 0
        );
        console.log(JSON.stringify({ smokeOk, probe, consoleErrors }));
        if (engineInstance) await engineInstance.close();
        app.exit(smokeOk ? 0 : 1);
      } catch (err) {
        console.error(JSON.stringify({ smokeOk: false, error: err.message, consoleErrors }));
        if (engineInstance) await engineInstance.close();
        app.exit(1);
      }
    });
    mainWindow.webContents.once("did-fail-load", async (_e, code, desc) => {
      console.error(JSON.stringify({ smokeOk: false, code, desc }));
      if (engineInstance) await engineInstance.close();
      app.exit(1);
    });
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

const BLOCKED_OPEN_EXTS = new Set([
  ".app", ".exe", ".bat", ".cmd", ".com", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf",
  ".sh", ".zsh", ".bash", ".command", ".csh", ".msi", ".msp", ".dmg", ".pkg", ".jar", ".scr",
]);

function resolveAllowedProjectPath(absPath) {
  if (!engineInstance || typeof absPath !== "string" || !absPath.trim()) return null;
  const projectsRoot = path.join(engineInstance.getCoeditRoot(), "projects");
  if (!existsSync(projectsRoot)) return null;
  try {
    const realProjects = realpathSync(projectsRoot);
    const resolved = path.resolve(absPath);
    if (!existsSync(resolved)) return null;
    const realTarget = realpathSync(resolved);
    if (realTarget !== realProjects && !realTarget.startsWith(realProjects + path.sep)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function registerIpcHandlers() {
  ipcMain.handle("coedit:get-engine", () => {
    if (!engineInstance) return null;
    return {
      baseUrl: engineInstance.url,
      wsUrl: engineInstance.wsUrl,
      token: engineInstance.token,
      coeditRoot: engineInstance.getCoeditRoot(),
    };
  });

  ipcMain.handle("coedit:pick-media", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Add media, images, audio, or 3D assets",
      properties: ["openFile", "multiSelections"],
      filters: [
        {
          name: "Creative Media",
          extensions: [
            "mp4", "mov", "webm", "mkv", "avi", "m4v",
            "png", "jpg", "jpeg", "webp", "gif", "svg",
            "mp3", "wav", "m4a", "aac", "flac",
            "glb", "gltf", "obj", "fbx", "stl",
            "txt", "md", "srt", "ass", "vtt", "json", "fcpxml", "otio",
          ],
        },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    const paths = res.canceled ? [] : res.filePaths;
    if (paths.length > 0) {
      engineInstance?.authorizeImportPaths?.(paths);
    }
    return paths;
  });

  ipcMain.on("coedit:authorize-drop-paths", (ev, paths) => {
    if (ev.sender !== mainWindow?.webContents) {
      ev.returnValue = false;
      return;
    }
    if (Array.isArray(paths) && paths.length > 0) {
      engineInstance?.authorizeImportPaths?.(paths);
    }
    ev.returnValue = true;
  });

  ipcMain.handle("coedit:pick-app", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Select Creative Application Executable",
      properties: ["openFile"],
      ...(process.platform === "darwin" ? { defaultPath: "/Applications" } : {}),
    });
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  });

  ipcMain.handle("coedit:pick-workspace", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Select CoEdit Studio Workspace Folder",
      properties: ["openDirectory", "createDirectory"],
    });
    if (res.canceled || !res.filePaths.length) return null;
    if (app.isPackaged) ensurePackagedStudioWorkspace(res.filePaths[0]);
    return res.filePaths[0];
  });

  ipcMain.handle("coedit:commit-workspace", (_ev, rootPath) => {
    if (typeof rootPath !== "string" || !rootPath.trim()) return false;
    const resolved = path.resolve(rootPath);
    if (!existsSync(resolved)) return false;
    saveWorkspacePreference(resolved);
    return true;
  });

  ipcMain.handle("coedit:reveal-path", (_ev, absPath) => {
    const safePath = resolveAllowedProjectPath(absPath);
    if (safePath) {
      shell.showItemInFolder(safePath);
      return true;
    }
    return false;
  });

  ipcMain.handle("coedit:open-path", async (_ev, absPath) => {
    const safePath = resolveAllowedProjectPath(absPath);
    if (!safePath) return false;
    const ext = path.extname(safePath).toLowerCase();
    if (BLOCKED_OPEN_EXTS.has(ext)) return false;
    const errMsg = await shell.openPath(safePath);
    return !errMsg;
  });

  ipcMain.handle("coedit:open-system-privacy", async (_ev, requestedUrl) => {
    const allowed = new Set([
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    ]);
    const raw = String(requestedUrl || "").trim();
    if (!allowed.has(raw)) return false;
    await shell.openExternal(raw);
    return true;
  });

  ipcMain.handle("coedit:install-update", async (_ev, requestedPath) => {
    if (!engineInstance) return { ok: false, error: "engine_unavailable" };
    const root = engineInstance.getCoeditRoot();
    const updatesDir = path.join(root, ".coedit", "updates");
    const stateFile = path.join(root, ".coedit", "update_state.json");
    if (!existsSync(updatesDir) || !existsSync(stateFile)) {
      return { ok: false, error: "no_verified_update" };
    }
    let dl;
    try {
      dl = JSON.parse(readFileSync(stateFile, "utf8"))?.downloaded;
    } catch {
      dl = null;
    }
    const candidate = String(requestedPath || dl?.filePath || "").trim();
    if (!candidate || !dl?.filePath || !dl?.sha256) {
      return { ok: false, error: "no_verified_update" };
    }
    try {
      const realUpdates = realpathSync(updatesDir);
      const realTarget = realpathSync(path.resolve(candidate));
      const realRecorded = realpathSync(path.resolve(dl.filePath));
      if (realTarget !== realRecorded || !realTarget.startsWith(realUpdates + path.sep)) {
        return { ok: false, error: "update_path_not_allowed" };
      }
      const actualSha = crypto.createHash("sha256").update(readFileSync(realTarget)).digest("hex");
      if (actualSha !== String(dl.sha256).toLowerCase()) {
        return { ok: false, error: "update_sha256_mismatch" };
      }
      if (process.platform === "darwin") {
        const errMsg = await shell.openPath(realTarget);
        if (errMsg) return { ok: false, error: errMsg };
        return { ok: true, mode: "dmg_opened", message: "Installer opened — drag CoEdit to Applications to finish updating." };
      }
      if (process.platform === "win32") {
        if (!realTarget.toLowerCase().endsWith(".exe")) {
          const errMsg = await shell.openPath(realTarget);
          return errMsg ? { ok: false, error: errMsg } : { ok: true, mode: "opened" };
        }
        const child = spawn(realTarget, [], { detached: true, stdio: "ignore", windowsHide: false });
        child.unref();
        setTimeout(() => app.quit(), 400);
        return { ok: true, mode: "installer_launched", message: "Installer launched — CoEdit will close to complete the update." };
      }
      if (realTarget.toLowerCase().endsWith(".appimage")) {
        try {
          chmodSync(realTarget, 0o755);
        } catch {}
      }
      const errMsg = await shell.openPath(realTarget);
      if (errMsg) return { ok: false, error: errMsg };
      return { ok: true, mode: "opened", message: "Update package opened." };
    } catch (err) {
      return { ok: false, error: err?.message || "install_update_failed" };
    }
  });

  ipcMain.handle("coedit:copy-text", (_ev, text) => {
    clipboard.writeText(String(text || ""));
    return true;
  });

  ipcMain.handle("coedit:win-minimize", () => mainWindow?.minimize());
  ipcMain.handle("coedit:win-toggle-max", () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle("coedit:win-close", () => mainWindow?.close());
}

if (gotSingleInstanceLock) {
  app.on("second-instance", () => {
    if (!mainWindow && engineInstance && app.isReady()) {
      createWindow(engineInstance);
      return;
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady()
    .then(async () => {
      try {
        app.accessibilitySupportEnabled = true;
      } catch {}
      registerIpcHandlers();
      const engine = await startBackendEngine();
      createWindow(engine);

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0 && engineInstance) {
          createWindow(engineInstance);
        }
      });
    })
    .catch(async (err) => {
      console.error("[coedit-desktop] Fatal startup error:", err);
      await closeEngineAndMocks();
      app.exit(1);
    });
}

let shuttingDown = false;
app.on("window-all-closed", async () => {
  if (process.platform !== "darwin") {
    if (!shuttingDown && (engineInstance || runtimeTestMockSrv)) {
      shuttingDown = true;
      await closeEngineAndMocks();
    }
    app.quit();
  }
});

app.on("before-quit", async (ev) => {
  if (!shuttingDown && (engineInstance || runtimeTestMockSrv)) {
    ev.preventDefault();
    shuttingDown = true;
    try {
      await closeEngineAndMocks();
    } finally {
      app.quit();
    }
  }
});
