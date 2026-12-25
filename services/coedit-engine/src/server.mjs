import crypto from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const ENGINE_BUNDLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
function readEngineVersion() {
  try {
    const pkg = JSON.parse(readFileSync(path.join(ENGINE_BUNDLE_ROOT, "services", "coedit-engine", "package.json"), "utf8"));
    return String(pkg?.version || "0.9.0-beta.1");
  } catch {
    return "0.9.0-beta.1";
  }
}
const ENGINE_VERSION = readEngineVersion();
import { AgentOrchestrator } from "./agentOrchestrator.mjs";
import {
  applyDirectPlanEdits,
  converseWithBrain,
  hydrateTemplateRecipe,
  isTrivialGreeting,
  mediateAgentOutcome,
  mediateUserTurn,
  normalizeBrainMode,
  planWithBrain,
  runBrainToolChain,
} from "./brain/brainService.mjs";
import { runFastLaneRecipe } from "./brain/fastLane.mjs";
import { buildIntakeQuestions, buildIntakeState, probeInputsMetadata, selectSkillsAndTools } from "./brain/intakeRouter.mjs";
import { LocalLlmManager } from "./brain/localLlmManager.mjs";
import { createMediaIngestManager } from "./brain/mediaPreprocess.mjs";
import { buildRevisionDeltaPacket, compileExecutionPacket } from "./brain/packetCompiler.mjs";
import { loadPresetCatalog, loadTemplateCatalog } from "./brain/templateRegistry.mjs";
import { checkAndSyncStudioPack } from "./studioSync.mjs";
import { checkForAppUpdate, downloadAndVerifyUpdate, isBetaVersion } from "./updateManager.mjs";
import { discoverCliModels } from "./cliCatalog.mjs";
import {
  invalidateDiscoveryCache,
  invalidateToolingCache,
  listConfiguredMcpServersAsync,
  listSkillsAndDomainsAsync,
  readCoeditStateFiles,
  runDeviceDiscovery,
} from "./appScanner.mjs";
import {
  getProviderKeyStatus,
  partitionSecretUpdates,
  resolveCoeditRoot,
  resolveInside,
  saveCoeditSecrets,
} from "./envPath.mjs";
import { createPythonBridge } from "./pythonBridge.mjs";
import {
  appendProjectMessage,
  createProject,
  deleteProject,
  getOrCreateMediaThumbnail,
  getProjectDetail,
  getProjectSummary,
  handleMultipartUpload,
  importFilePaths,
  invalidateProjectCache,
  listProjects,
  pipeFileResponse,
  streamProjectMedia,
  syncProjectMediaCounters,
  updateProjectJsonLocked,
  updateProjectTitle,
  writeJsonAtomic,
} from "./projectStore.mjs";
import { startStateWatcher } from "./stateWatcher.mjs";
import { readJsonSafe, releaseUiLockNative, updateJsonStateLocked, withNamedMutex } from "./stateStore.mjs";
import { runProjectShellCommand, stopAllProjectShells, stopProjectShell } from "./terminalBridge.mjs";
import {
  classifyTrustTier,
  getToolchainStatus,
  installApprovedCapability,
  installManagedRuntimes,
  loadCapabilityCatalog,
} from "./toolManager.mjs";

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

function timingSafeMatch(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      req.resume();
      throw new Error("payload_too_large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("invalid_json_body");
  }
}

export async function createCoeditEngine({
  coeditRoot: initialRoot = resolveCoeditRoot(),
  port = 0,
  token = crypto.randomBytes(24).toString("hex"),
  uiDir = "",
  spawnFn = spawn,
  llmSpawnFn = spawn,
  mockBrainUrl = "",
} = {}) {
  let activeRoot = path.resolve(initialRoot);
  const discoveryCache = { timestampMs: 0, data: null };
  const toolingCache = new Map();
  const cliModelsCache = new Map();
  const wsClients = new Set();
  const authorizedImportPaths = new Set();
  function authorizeImportPaths(paths = []) {
    const stateDirs = [path.join(path.resolve(activeRoot), ".coedit")];
    try {
      stateDirs.push(path.join(realpathSync(activeRoot), ".coedit"));
    } catch {}
    const added = [];
    for (const raw of paths || []) {
      const rawStr = typeof raw === "string" ? raw : "";
      if (!rawStr.trim()) continue;
      try {
        const realSrc = realpathSync(path.resolve(rawStr));
        if (stateDirs.some((sd) => resolveInside(sd, realSrc))) continue;
        const st = statSync(realSrc);
        if (!st.isFile()) continue;
        authorizedImportPaths.add(realSrc);
        added.push(realSrc);
      } catch {}
    }
    return added;
  }
  const uiApprovalSecret = crypto.randomBytes(32).toString("hex");
  const uiSessionFile = (rootDir) => path.join(rootDir, ".coedit", "ui_session.json");
  const externalUiSessionsDir = () => {
    const rawExtUiDir = String(process.env.COEDIT_UI_SESSIONS_DIR || "");
    return rawExtUiDir.trim()
      ? path.resolve(rawExtUiDir)
      : path.join(os.homedir(), ".coedit", "ui_sessions");
  };
  const externalUiSessionFile = (rootDir) => {
    let resolvedRoot = path.resolve(rootDir);
    try {
      resolvedRoot = realpathSync(resolvedRoot);
    } catch {}
    const digest = crypto.createHash("sha256").update(resolvedRoot).digest("hex");
    return path.join(externalUiSessionsDir(), `${digest}.json`);
  };
  async function writeUiSessionMarker(rootDir) {
    const payload = {
      pid: process.pid,
      secret_digest: crypto.createHash("sha256").update(uiApprovalSecret).digest("hex"),
      started_at_ms: Date.now(),
    };
    try {
      await mkdir(path.join(rootDir, ".coedit"), { recursive: true });
      await writeJsonAtomic(uiSessionFile(rootDir), payload);
    } catch {}
    try {
      const extDir = externalUiSessionsDir();
      await mkdir(extDir, { recursive: true, mode: 0o700 });
      const extPath = externalUiSessionFile(rootDir);
      await writeJsonAtomic(extPath, payload);
      const { chmod } = await import("node:fs/promises");
      await chmod(extPath, 0o600);
    } catch {}
  }
  async function removeUiSessionMarker(rootDir) {
    try {
      const { rm } = await import("node:fs/promises");
      await rm(uiSessionFile(rootDir), { force: true });
      await rm(externalUiSessionFile(rootDir), { force: true });
    } catch {}
  }
  await writeUiSessionMarker(activeRoot);

  function broadcast(event, data = {}) {
    const msg = JSON.stringify({ event, data, ts: Date.now() });
    for (const ws of wsClients) {
      if (ws.readyState === 1) {
        try {
          ws.send(msg);
        } catch {}
      }
    }
  }

  async function emitWatcherEvent(event, data = {}) {
    if (event === "project.updated" && data?.slug) {
      const rootSnap = activeRoot;
      invalidateProjectCache(rootSnap, data.slug);
      const summary = await getProjectSummary(rootSnap, data.slug).catch(() => null);
      if (rootSnap !== activeRoot) return;
      broadcast("project.updated", { ...data, ...(summary ? { summary } : { deleted: true }) });
      return;
    }
    if (event === "ui_lock.updated") {
      broadcast("ui_lock.updated", { uiLock: readCoeditStateFiles(activeRoot).uiLock });
      return;
    }
    if (event === "consent.updated") {
      broadcast("consent.updated", { consent: readCoeditStateFiles(activeRoot).consent });
      return;
    }
    if (event === "qa.updated") {
      broadcast("qa.updated", { qaState: readCoeditStateFiles(activeRoot).qaState });
      return;
    }
    broadcast(event, data);
  }

  const resolvedMockBrainUrlPre = String(mockBrainUrl || process.env.COEDIT_BRAIN_MOCK_URL || "").trim();
  const suppressAutoLlm = Boolean(
    process.env.NODE_TEST_CONTEXT &&
      !resolvedMockBrainUrlPre &&
      !process.env.COEDIT_TEST_ALLOW_REAL_LLAMA
  );
  const localLlm = new LocalLlmManager({
    coeditRoot: activeRoot,
    bundleRoot: ENGINE_BUNDLE_ROOT,
    spawnFn: llmSpawnFn,
    suppressAutoStart: suppressAutoLlm,
  });

  let orchestrator = new AgentOrchestrator({
    coeditRoot: activeRoot,
    bundleRoot: ENGINE_BUNDLE_ROOT,
    emitEvent: broadcast,
    spawnFn,
    getDiscoverySnapshot: () => discoveryCache.data,
    localLlm,
  });
  let pythonBridge = createPythonBridge({ coeditRoot: activeRoot, bundleRoot: ENGINE_BUNDLE_ROOT });
  let mediaIngest = createMediaIngestManager({
    getCoeditRoot: () => activeRoot,
    getPythonBridge: () => pythonBridge,
    onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
    emitEvent: broadcast,
  });

  let activeToolchainJob = null;

  let watcher = startStateWatcher(activeRoot, (ev, d) => {
    emitWatcherEvent(ev, d).catch(() => {});
  });

  async function switchWorkspace(nextRoot) {
    const resolved = path.resolve(nextRoot);
    if (!existsSync(resolved)) {
      return { ok: false, error: "workspace_not_found", path: resolved };
    }
    watcher.close();
    stopAllProjectShells();
    localLlm.setCoeditRoot(resolved);
    orchestrator.shutdown();
    mediaIngest.shutdown();
    pythonBridge.shutdown();
    await removeUiSessionMarker(activeRoot);
    authorizedImportPaths.clear();
    invalidateProjectCache(activeRoot);
    activeRoot = resolved;
    await mkdir(path.join(activeRoot, ".coedit"), { recursive: true });
    await mkdir(path.join(activeRoot, "projects"), { recursive: true });
    await writeUiSessionMarker(activeRoot);
    invalidateDiscoveryCache(discoveryCache);
    invalidateToolingCache(toolingCache);
    orchestrator = new AgentOrchestrator({
      coeditRoot: activeRoot,
      bundleRoot: ENGINE_BUNDLE_ROOT,
      emitEvent: broadcast,
      spawnFn,
      getDiscoverySnapshot: () => discoveryCache.data,
      localLlm,
    });
    pythonBridge = createPythonBridge({ coeditRoot: activeRoot, bundleRoot: ENGINE_BUNDLE_ROOT });
    mediaIngest = createMediaIngestManager({
      getCoeditRoot: () => activeRoot,
      getPythonBridge: () => pythonBridge,
      onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
      emitEvent: broadcast,
    });
    watcher = startStateWatcher(activeRoot, (ev, d) => {
      emitWatcherEvent(ev, d).catch(() => {});
    });
    broadcast("tooling.updated", { workspaceChanged: true });
    return { ok: true, coeditRoot: activeRoot };
  }

  function isAllowedLocalOrigin(originHeader) {
    if (!originHeader || originHeader === "null") return false;
    try {
      const parsed = new URL(originHeader);
      return (
        parsed.protocol === "http:" &&
        (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
      );
    } catch {
      return false;
    }
  }

  function isQueryTokenAllowedRoute(method, pathname) {
    if (method !== "GET") return false;
    return /^\/api\/projects\/[^/]+\/(?:media|thumb)\/[^/]+\/.+$/.test(pathname);
  }

  function isAuthorized(req, urlObj, { allowQueryToken = false } = {}) {
    const auth = req.headers.authorization || "";
    if (auth.startsWith("Bearer ") && timingSafeMatch(auth.slice(7).trim(), token)) {
      return true;
    }
    if (allowQueryToken) {
      const qp = urlObj.searchParams.get("token");
      if (qp && timingSafeMatch(qp, token)) {
        return true;
      }
    }
    return false;
  }

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin || "";
    if (isAllowedLocalOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    }

    if (req.method === "OPTIONS") {
      res.writeHead(isAllowedLocalOrigin(origin) ? 204 : 403);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    if (req.method === "GET" && pathname === "/sdk/coedit-client.mjs") {
      const candidates = [
        path.join(activeRoot, "packages", "coedit-client", "src", "index.mjs"),
        path.join(ENGINE_BUNDLE_ROOT, "packages", "coedit-client", "src", "index.mjs"),
      ];
      const sdkFile = candidates.find((p) => existsSync(p));
      if (sdkFile) {
        const sdkBuf = readFileSync(sdkFile);
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Content-Length": sdkBuf.length,
          "X-Content-Type-Options": "nosniff",
        });
        res.end(sdkBuf);
        return;
      }
    }

    // Serve static UI bundle if uiDir is set and request is non-API
    if (!pathname.startsWith("/api/") && pathname !== "/ws") {
      if (uiDir && existsSync(uiDir)) {
        const cleanPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const target = resolveInside(uiDir, cleanPath);
        if (target && existsSync(target) && statSync(target).isFile()) {
          const ext = path.extname(target).toLowerCase();
          const headers = {
            "Content-Type": STATIC_MIME[ext] || "application/octet-stream",
            "X-Content-Type-Options": "nosniff",
          };
          if (ext === ".html") {
            headers["X-Frame-Options"] = "DENY";
            headers["Content-Security-Policy"] =
              "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:* ws://localhost:* http://localhost:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none';";
          }
          res.writeHead(200, headers);
          pipeFileResponse(res, target);
          return;
        }
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }

    if (!isAuthorized(req, urlObj, { allowQueryToken: isQueryTokenAllowedRoute(req.method || "GET", pathname) })) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    try {
      // 1. Health
      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          version: ENGINE_VERSION,
          platform: process.platform,
          coeditRoot: activeRoot,
          workers: orchestrator.getActiveWorkers(),
        });
        return;
      }

      // 1b. Sanitized Beta Diagnostics (never includes raw secrets or user API keys)
      if (req.method === "GET" && pathname === "/api/diagnostics") {
        const [servers, { skills }, inv] = await Promise.all([
          listConfiguredMcpServersAsync(activeRoot, ENGINE_BUNDLE_ROOT, { cache: toolingCache }),
          listSkillsAndDomainsAsync(activeRoot, ENGINE_BUNDLE_ROOT, { cache: toolingCache }),
          runDeviceDiscovery(activeRoot, { force: false, cache: discoveryCache, pythonBridge }),
        ]);
        const state = readCoeditStateFiles(activeRoot);
        sendJson(res, 200, {
          ok: true,
          generatedAt: new Date().toISOString(),
          version: ENGINE_VERSION,
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.versions.node,
          status: inv.status,
          workspaceName: path.basename(activeRoot),
          selectedCli: state.profile?.cliAgent || "agy",
          speedProfile: state.profile?.speedProfile === "express" ? "express" : "guided",
          cliAgents: (inv.cliAgents || []).map((c) => ({ id: c.id, installed: Boolean(c.installed) })),
          runtimesReady: Object.fromEntries(
            Object.entries(inv.runtimes || {}).map(([k, v]) => [k, Boolean(v)])
          ),
          providers: getProviderKeyStatus(activeRoot),
          browser: inv.browser || {},
          appsInstalled: (inv.apps || []).filter((a) => a.installed).map((a) => a.id),
          serversSummary: {
            total: servers.length,
            enabled: servers.filter((s) => s.status !== "off").length,
            off: servers.filter((s) => s.status === "off").map((s) => s.name),
          },
          skillsCount: skills.length,
          uiLock: { locked: Boolean(state.uiLock?.locked) },
          qaSummary: {
            targetsCount: Object.keys(state.qaState?.targets || {}).length,
            historyCount: Array.isArray(state.qaState?.history) ? state.qaState.history.length : 0,
          },
          capabilitiesSummary: {
            pending: (state.capabilityRequests || []).filter((r) => r.status === "pending").length,
            installed: (state.installedCapabilities || []).length,
          },
          pythonWorker: pythonBridge.getStats(),
        });
        return;
      }

      // 2. Onboarding detect
      if (req.method === "GET" && pathname === "/api/onboarding/detect") {
        const refresh = urlObj.searchParams.get("refresh") === "1";
        const inv = await runDeviceDiscovery(activeRoot, { force: refresh, cache: discoveryCache, pythonBridge });
        const state = readCoeditStateFiles(activeRoot);
        sendJson(res, 200, { ...inv, ...state });
        return;
      }

      // 3. Onboarding setup
      if (req.method === "POST" && pathname === "/api/onboarding/setup") {
        const body = await readJsonBody(req);
        if (body.coeditRoot && path.resolve(body.coeditRoot) !== activeRoot) {
          const sw = await switchWorkspace(body.coeditRoot);
          if (!sw.ok) {
            sendJson(res, 400, sw);
            return;
          }
        }

        const profile = await updateJsonStateLocked(
          activeRoot,
          "workspace_profile.mutex",
          "workspace_profile.json",
          {},
          (curProfile) => ({
            ...(curProfile && typeof curProfile === "object" ? curProfile : {}),
            cliAgent: body.cliAgent || "agy",
            speedProfile:
              String(body.speedProfile || curProfile?.speedProfile || "").trim().toLowerCase() === "express"
                ? "express"
                : "guided",
            autoApproveCliPermissions: body.autoApproveCliPermissions === true,
            selectedApps: Array.isArray(body.selectedApps) ? body.selectedApps : [],
            customApps: Array.isArray(body.customApps) ? body.customApps : [],
            onboardingCompleted: true,
            tourCompleted: Boolean(body.tourCompleted),
            updatedAtMs: Date.now(),
          })
        );

        // Persist user consent grants if confirmed during Trust step (synchronized with Python consent.mutex)
        if (body.consents && typeof body.consents === "object") {
          const now = Date.now();
          await updateJsonStateLocked(
            activeRoot,
            "consent.mutex",
            "consent.json",
            { grants: {} },
            (curState) => {
              const grants = { ...(curState?.grants || {}) };
              for (const [appKey, granted] of Object.entries(body.consents)) {
                const cleanKey = String(appKey).trim().toLowerCase();
                if (!cleanKey) continue;
                grants[cleanKey] = {
                  granted: Boolean(granted),
                  scope: cleanKey === "mcp-factory" ? "mcp-factory" : "ui-and-bridge",
                  note: "Confirmed during desktop onboarding",
                  updated_at_ms: now,
                };
              }
              return { grants };
            }
          );
        }

        if (body.secrets && typeof body.secrets === "object") {
          const { rejected } = partitionSecretUpdates(body.secrets);
          if (rejected.length > 0) {
            sendJson(res, 400, { ok: false, error: "disallowed_secret_key", keys: rejected });
            return;
          }
          saveCoeditSecrets(activeRoot, body.secrets);
          invalidateDiscoveryCache(discoveryCache);
        }

        // Queue background MCP Factory provisioning for non-builtin extra/custom apps
        const builtinIds = new Set([
          "ffmpeg_media", "blender", "capcut", "davinci_resolve",
          "photoshop", "after_effects", "premiere_pro", "illustrator", "coedit_genai",
        ]);
        const toProvision = [...(body.selectedApps || []), ...(body.customApps || [])].filter(
          (item) => item && item.id && !builtinIds.has(item.id) && (body.consents?.["mcp-factory"] || body.consents?.[item.id])
        );
        if (toProvision.length > 0) {
          orchestrator.enqueueCustomAppProvisioning(toProvision);
        }
        orchestrator.ensurePythonEnvironment();

        broadcast("tooling.updated", { onboarding: true });
        sendJson(res, 200, {
          ok: true,
          coeditRoot: activeRoot,
          profile,
          queuedProvisioning: toProvision.map((a) => a.id),
        });
        return;
      }

      // 4. Tooling & Studio State
      if (req.method === "GET" && pathname === "/api/tooling") {
        const [servers, { skills, domains }, inv] = await Promise.all([
          listConfiguredMcpServersAsync(activeRoot, ENGINE_BUNDLE_ROOT, { cache: toolingCache }),
          listSkillsAndDomainsAsync(activeRoot, ENGINE_BUNDLE_ROOT, { cache: toolingCache }),
          runDeviceDiscovery(activeRoot, { force: false, cache: discoveryCache, pythonBridge }),
        ]);
        const state = readCoeditStateFiles(activeRoot);
        const normalizedProfile = state.profile
          ? { ...state.profile, brainMode: normalizeBrainMode(state.profile.brainMode || "auto") }
          : state.profile;
        sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          arch: process.arch,
          engineVersion: ENGINE_VERSION,
          coeditRoot: activeRoot,
          servers,
          disabledServers: Array.isArray(state.profile?.disabledServers) ? state.profile.disabledServers : [],
          skillsCount: skills.length,
          skills,
          domains,
          workers: orchestrator.getActiveWorkers(),
          apps: inv.apps,
          cliAgents: inv.cliAgents,
          runtimes: inv.runtimes,
          providers: getProviderKeyStatus(activeRoot),
          browser: inv.browser,
          osPermissions: inv.osPermissions || null,
          appSurfaces: inv.appSurfaces || [],
          brain2: localLlm.getStatus({ includeModels: true }),
          toolchain: getToolchainStatus(activeRoot),
          ...state,
          profile: normalizedProfile,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/brain/status") {
        await localLlm.probeOllama().catch(() => null);
        const state = readCoeditStateFiles(activeRoot);
        sendJson(res, 200, {
          ok: true,
          brainMode: normalizeBrainMode(state.profile?.brainMode || "auto"),
          localLlmModel: state.profile?.localLlmModel || "",
          brainUseOllama: Boolean(state.profile?.brainUseOllama),
          ...localLlm.getStatus({ includeModels: true }),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/brain/model") {
        const body = await readJsonBody(req);
        const act = String(body.action || "").trim().toLowerCase();
        if (act === "start") {
          const started = await localLlm.ensureStarted({ modelId: String(body.modelId || "") });
          broadcast("tooling.updated", { brain2Changed: true });
          sendJson(res, started.ok ? 200 : 400, { ...started, status: localLlm.getStatus({ includeModels: true }) });
          return;
        }
        if (act === "stop") {
          localLlm.stop();
          broadcast("tooling.updated", { brain2Changed: true });
          sendJson(res, 200, { ok: true, status: localLlm.getStatus({ includeModels: true }) });
          return;
        }
        sendJson(res, 400, { ok: false, error: "invalid_brain_model_action", expected: ["start", "stop"] });
        return;
      }

      if (req.method === "GET" && pathname === "/api/presets-and-templates") {
        const presets = loadPresetCatalog({ coeditRoot: activeRoot, bundleRoot: ENGINE_BUNDLE_ROOT });
        const catalog = loadTemplateCatalog({ coeditRoot: activeRoot, bundleRoot: ENGINE_BUNDLE_ROOT });
        sendJson(res, 200, { ok: true, presets, templates: catalog.templates });
        return;
      }

      if (req.method === "POST" && pathname === "/api/servers") {
        const body = await readJsonBody(req);
        const normalizeServer = (raw) => {
          const v = String(raw || "").trim().toLowerCase();
          if (!v) return "";
          return v.startsWith("coedit-") ? v.slice(7) : v.startsWith("coedit_") ? v.slice(7) : v;
        };
        if (!Array.isArray(body.disabledServers) && !normalizeServer(body.name || body.serverName)) {
          sendJson(res, 400, { ok: false, error: "server_name_required" });
          return;
        }
        const nextProfile = await updateJsonStateLocked(
          activeRoot,
          "workspace_profile.mutex",
          "workspace_profile.json",
          {},
          (curProfile) => {
            const disabledSet = new Set(
              (Array.isArray(curProfile?.disabledServers) ? curProfile.disabledServers : [])
                .map(normalizeServer)
                .filter(Boolean)
            );
            if (Array.isArray(body.disabledServers)) {
              disabledSet.clear();
              for (const entry of body.disabledServers) {
                const norm = normalizeServer(entry);
                if (norm) disabledSet.add(norm);
              }
            } else {
              const targetName = normalizeServer(body.name || body.serverName);
              if (body.enabled === false) disabledSet.add(targetName);
              else disabledSet.delete(targetName);
            }
            return {
              ...(curProfile && typeof curProfile === "object" ? curProfile : {}),
              disabledServers: [...disabledSet].sort(),
              updatedAtMs: Date.now(),
            };
          }
        );
        broadcast("tooling.updated", { serversUpdated: true, disabledServers: nextProfile.disabledServers });
        sendJson(res, 200, {
          ok: true,
          disabledServers: nextProfile.disabledServers,
          servers: await listConfiguredMcpServersAsync(activeRoot, ENGINE_BUNDLE_ROOT, { cache: toolingCache }),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/cli/models") {
        const driver = urlObj.searchParams.get("driver") || "";
        const refresh = urlObj.searchParams.get("refresh") === "1";
        const catalog = await discoverCliModels({
          coeditRoot: activeRoot,
          driver,
          force: refresh,
          cache: cliModelsCache,
          discoverySnapshot: discoveryCache.data,
        });
        sendJson(res, 200, catalog);
        return;
      }

      if (req.method === "POST" && pathname === "/api/profile") {
        const body = await readJsonBody(req);
        let nextSpeedProfile;
        if (body.speedProfile !== undefined) {
          const sp = String(body.speedProfile || "").trim().toLowerCase();
          if (sp !== "guided" && sp !== "express") {
            sendJson(res, 400, { ok: false, error: "invalid_speed_profile", expected: ["guided", "express"] });
            return;
          }
          nextSpeedProfile = sp;
        }
        let nextBrainMode;
        if (body.brainMode !== undefined) {
          const bm = String(body.brainMode || "").trim().toLowerCase();
          if (!["auto", "local_llm", "gemini", "cli_planner"].includes(bm)) {
            sendJson(res, 400, { ok: false, error: "invalid_brain_mode", expected: ["auto", "local_llm", "gemini", "cli_planner"] });
            return;
          }
          nextBrainMode = bm;
        }
        let cliSettingsPatch = null;
        if (body.cliSettings !== undefined) {
          if (!body.cliSettings || typeof body.cliSettings !== "object" || Array.isArray(body.cliSettings)) {
            sendJson(res, 400, { ok: false, error: "invalid_cli_settings" });
            return;
          }
          cliSettingsPatch = {};
          for (const [rawDriver, rawCfg] of Object.entries(body.cliSettings)) {
            const dKey = String(rawDriver || "").trim().toLowerCase();
            if (!dKey || !rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
            const cleanCfg = {};
            if ("provider" in rawCfg) cleanCfg.provider = String(rawCfg.provider || "").trim();
            if ("model" in rawCfg) cleanCfg.model = String(rawCfg.model || "").trim();
            if ("effort" in rawCfg) cleanCfg.effort = String(rawCfg.effort || "").trim().toLowerCase();
            cliSettingsPatch[dKey] = cleanCfg;
          }
        }
        const nextProfile = await updateJsonStateLocked(
          activeRoot,
          "workspace_profile.mutex",
          "workspace_profile.json",
          {},
          (curProfile) => {
            const prevCliSettings =
              curProfile?.cliSettings && typeof curProfile.cliSettings === "object" && !Array.isArray(curProfile.cliSettings)
                ? curProfile.cliSettings
                : {};
            let mergedCliSettings;
            if (cliSettingsPatch) {
              mergedCliSettings = { ...prevCliSettings };
              for (const [dKey, patchCfg] of Object.entries(cliSettingsPatch)) {
                mergedCliSettings[dKey] = {
                  ...(prevCliSettings[dKey] && typeof prevCliSettings[dKey] === "object" ? prevCliSettings[dKey] : {}),
                  ...patchCfg,
                };
              }
            }
            return {
              ...(curProfile && typeof curProfile === "object" ? curProfile : {}),
              ...(typeof body.cliAgent === "string" && body.cliAgent.trim() ? { cliAgent: body.cliAgent.trim() } : {}),
              ...(nextSpeedProfile ? { speedProfile: nextSpeedProfile } : {}),
              ...(nextBrainMode ? { brainMode: nextBrainMode } : {}),
              ...(typeof body.localLlmModel === "string" ? { localLlmModel: body.localLlmModel.trim() } : {}),
              ...(typeof body.brainUseOllama === "boolean" ? { brainUseOllama: body.brainUseOllama } : {}),
              ...(typeof body.includeBetaUpdates === "boolean"
                ? { includeBetaUpdates: body.includeBetaUpdates }
                : {}),
              ...(typeof body.autoSyncStudioPack === "boolean"
                ? { autoSyncStudioPack: body.autoSyncStudioPack }
                : {}),
              ...(mergedCliSettings ? { cliSettings: mergedCliSettings } : {}),
              ...(typeof body.autoApproveCliPermissions === "boolean"
                ? { autoApproveCliPermissions: body.autoApproveCliPermissions }
                : {}),
              ...(Array.isArray(body.disabledServers)
                ? {
                    disabledServers: [
                      ...new Set(
                        body.disabledServers
                          .map((s) => String(s || "").trim().toLowerCase().replace(/^coedit[-_]/, ""))
                          .filter(Boolean)
                      ),
                    ].sort(),
                  }
                : {}),
              updatedAtMs: Date.now(),
            };
          }
        );
        orchestrator.invalidateIdleSessions();
        broadcast("tooling.updated", { profileUpdated: true });
        sendJson(res, 200, { ok: true, profile: nextProfile });
        return;
      }

      // 4d. App Updates & Live Skills/MCP Auto-Sync
      if (req.method === "GET" && pathname === "/api/updates/status") {
        const st = readCoeditStateFiles(activeRoot);
        const profile = st.profile || {};
        const includeBetaUpdates =
          typeof profile.includeBetaUpdates === "boolean"
            ? profile.includeBetaUpdates
            : isBetaVersion(ENGINE_VERSION);
        const autoSyncStudioPack = profile.autoSyncStudioPack !== false;
        const updateState = readJsonSafe(path.join(activeRoot, ".coedit", "update_state.json"), {});
        const syncState = readJsonSafe(path.join(activeRoot, ".coedit", "studio_sync_state.json"), {});
        const packMarker = path.join(activeRoot, ".coedit", ".studio_pack_version");
        const installedPackVersion = existsSync(packMarker)
          ? readFileSync(packMarker, "utf8").trim()
          : ENGINE_VERSION;
        const skipStartupCheck =
          process.env.COEDIT_ELECTRON_RUNTIME_TEST === "1" ||
          process.env.COEDIT_ELECTRON_SMOKE === "1" ||
          process.env.COEDIT_SKIP_STARTUP_UPDATE === "1";
        sendJson(res, 200, {
          ok: true,
          currentVersion: ENGINE_VERSION,
          platform: process.platform,
          arch: process.arch,
          includeBetaUpdates,
          autoSyncStudioPack,
          installedPackVersion,
          skipStartupCheck,
          updateState,
          syncState,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/updates/check") {
        const body = await readJsonBody(req);
        const profile = readCoeditStateFiles(activeRoot).profile || {};
        const includeBeta =
          typeof body.includeBeta === "boolean"
            ? body.includeBeta
            : typeof profile.includeBetaUpdates === "boolean"
            ? profile.includeBetaUpdates
            : isBetaVersion(ENGINE_VERSION);
        try {
          const checkRes = await checkForAppUpdate({
            coeditRoot: activeRoot,
            currentVersion: ENGINE_VERSION,
            includeBeta,
          });
          broadcast("updates.updated", { kind: "app_check", available: checkRes.available });
          if (
            checkRes.available?.autoDownload &&
            body.autoDownloadIfImportant !== false &&
            !orchestrator.hasBusySessions()
          ) {
            const dlPromise = downloadAndVerifyUpdate({
              coeditRoot: activeRoot,
              release: checkRes.available,
            })
              .then((dlRes) => {
                broadcast("updates.updated", { kind: "app_downloaded", downloaded: dlRes.downloaded });
                return dlRes;
              })
              .catch((err) => {
                broadcast("updates.updated", { kind: "app_error", error: err?.message || "download_failed" });
                return null;
              });
            if (body.waitDownload === true) {
              const dlRes = await dlPromise;
              sendJson(res, 200, { ...checkRes, downloaded: dlRes?.downloaded || null });
              return;
            }
          }
          sendJson(res, 200, checkRes);
        } catch (err) {
          await updateJsonStateLocked(activeRoot, "updates.mutex", "update_state.json", {}, (cur) => ({
            ...(cur || {}),
            lastCheckedAtMs: Date.now(),
            lastError: err?.message || "update_check_failed",
          })).catch(() => {});
          sendJson(res, 502, { ok: false, error: err?.message || "update_check_failed" });
        }
        return;
      }

      if (req.method === "POST" && pathname === "/api/updates/download") {
        const body = await readJsonBody(req);
        const state = readJsonSafe(path.join(activeRoot, ".coedit", "update_state.json"), {});
        const release = body.release || state.available;
        if (!release) {
          sendJson(res, 400, { ok: false, error: "no_available_update" });
          return;
        }
        try {
          const dlRes = await downloadAndVerifyUpdate({ coeditRoot: activeRoot, release });
          broadcast("updates.updated", { kind: "app_downloaded", downloaded: dlRes.downloaded });
          sendJson(res, 200, dlRes);
        } catch (err) {
          await updateJsonStateLocked(activeRoot, "updates.mutex", "update_state.json", {}, (cur) => ({
            ...(cur || {}),
            lastError: err?.message || "download_failed",
          })).catch(() => {});
          sendJson(res, 502, { ok: false, error: err?.message || "download_failed" });
        }
        return;
      }

      if (req.method === "POST" && (pathname === "/api/studio-sync/check" || pathname === "/api/studio-sync/apply")) {
        const body = await readJsonBody(req);
        const profile = readCoeditStateFiles(activeRoot).profile || {};
        const isApplyRoute = pathname.endsWith("/apply");
        const autoApply = isApplyRoute ? true : body.autoApply !== false && profile.autoSyncStudioPack !== false;
        try {
          const syncRes = await checkAndSyncStudioPack({
            coeditRoot: activeRoot,
            appVersion: ENGINE_VERSION,
            releaseTag: String(body.releaseTag || "studio-pack-latest"),
            manifestUrl: String(body.manifestUrl || ""),
            autoApply,
            force: Boolean(body.force),
          });
          if (syncRes.applied) {
            invalidateDiscoveryCache(discoveryCache);
            invalidateToolingCache(toolingCache);
            if (syncRes.uvSyncNeeded) {
              orchestrator.ensurePythonEnvironment({ force: true }).catch(() => {});
            }
            broadcast("tooling.updated", { studioPackSynced: syncRes.currentPackVersion });
          }
          broadcast("updates.updated", { kind: "studio_sync", sync: syncRes });
          sendJson(res, 200, syncRes);
        } catch (err) {
          await updateJsonStateLocked(activeRoot, "studio_sync.mutex", "studio_sync_state.json", {}, (cur) => ({
            ...(cur || {}),
            lastCheckedAtMs: Date.now(),
            lastError: err?.message || "studio_sync_failed",
          })).catch(() => {});
          sendJson(res, 502, { ok: false, error: err?.message || "studio_sync_failed" });
        }
        return;
      }

      // 4c. Self-managed CoEdit Toolchain & Consented Capabilities
      if (pathname === "/api/toolchain") {
        if (req.method === "GET") {
          sendJson(res, 200, { ...getToolchainStatus(activeRoot), activeJob: activeToolchainJob });
          return;
        }
      }

      if (req.method === "POST" && (pathname === "/api/toolchain/install" || pathname === "/api/toolchain/update")) {
        const body = await readJsonBody(req);
        const curConsent = readCoeditStateFiles(activeRoot).consent || { grants: {} };
        const hasGrant = Boolean(curConsent.grants?.["coedit-toolchain"]?.granted);
        if (!hasGrant && body.grantToolchainConsent !== true) {
          sendJson(res, 403, { ok: false, error: "toolchain_consent_required" });
          return;
        }
        if (activeToolchainJob) {
          sendJson(res, 409, { ok: false, error: "toolchain_install_in_progress", activeJob: activeToolchainJob });
          return;
        }
        if (body.grantToolchainConsent === true) {
          await updateJsonStateLocked(
            activeRoot,
            "consent.mutex",
            "consent.json",
            { grants: {} },
            (prevConsent) => {
              const grants = { ...(prevConsent?.grants || {}) };
              grants["coedit-toolchain"] = {
                granted: true,
                scope: "toolchain",
                note: "Confirmed CoEdit self-managed runtime installation",
                updated_at_ms: Date.now(),
              };
              return { grants };
            }
          );
          broadcast("consent.updated", { appName: "coedit-toolchain", granted: true });
        }

        const tcStatus = getToolchainStatus(activeRoot);
        let targets = Array.isArray(body.targets) ? body.targets.filter(Boolean) : [];
        if (pathname === "/api/toolchain/update" && !targets.length) {
          targets = Object.entries(tcStatus.managed || {})
            .filter(([, v]) => v?.updateAvailable)
            .map(([k]) => k);
        }
        if (!targets.length && pathname === "/api/toolchain/install") {
          targets = ["node", "uv", "ffmpeg", "venv"];
        }
        if (!targets.length) {
          sendJson(res, 200, { ok: true, nothingToDo: true, toolchain: tcStatus });
          return;
        }

        activeToolchainJob = { targets, startedAtMs: Date.now() };
        const runInstall = async () => {
          try {
            const out = await installManagedRuntimes({
              coeditRoot: activeRoot,
              targets,
              verifyIfPresent: body.force !== true,
              onProgress: (ev) => broadcast("setup.progress", ev),
            });
            invalidateDiscoveryCache(discoveryCache);
            broadcast("tooling.updated", { toolchainUpdated: true });
            return out;
          } finally {
            activeToolchainJob = null;
          }
        };

        if (body.wait === true) {
          const out = await runInstall();
          sendJson(res, out.ok ? 200 : 500, out);
        } else {
          runInstall().catch((err) => {
            broadcast("setup.progress", { kind: "toolchain", status: "error", message: err?.message || "Toolchain install failed." });
          });
          sendJson(res, 202, { ok: true, started: true, targets });
        }
        return;
      }

      if (pathname === "/api/capabilities") {
        if (req.method === "GET") {
          const st = readCoeditStateFiles(activeRoot);
          sendJson(res, 200, {
            ok: true,
            requests: st.capabilityRequests || [],
            installed: st.installedCapabilities || [],
            catalog: loadCapabilityCatalog(activeRoot),
          });
          return;
        }
      }

      if (req.method === "POST" && pathname === "/api/capabilities/request") {
        const body = await readJsonBody(req);
        const kind = String(body.kind || "").trim().toLowerCase();
        const name = String(body.name || "").trim();
        const source = String(body.source || "").trim();
        const reason = String(body.reason || "").trim();
        if (!["skill", "npm_tool", "plugin", "cli", "runtime"].includes(kind) || !name || !source || !reason) {
          sendJson(res, 400, { ok: false, error: "invalid_capability_request" });
          return;
        }
        const trustTier = classifyTrustTier(activeRoot, { kind, source });
        const originSlug = String(body.originSlug || body.origin_slug || body.slug || "").trim() || null;
        const entry = {
          id: `cap-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
          kind,
          name,
          source,
          reason,
          destination: body.destination || (kind === "skill" ? `.agents/skills/${name.toLowerCase()}` : "~/.coedit/tools/"),
          license_note: body.license_note || (trustTier === "external_unverified" ? "Verify external license before commercial distribution." : "Official / catalog source"),
          trust_tier: trustTier,
          originSlug,
          status: "pending",
          created_at_ms: Date.now(),
          updated_at_ms: Date.now(),
        };
        await updateJsonStateLocked(
          activeRoot,
          "capabilities.mutex",
          "capability_requests.json",
          { requests: [] },
          (doc) => ({ requests: [...(doc?.requests || []), entry].slice(-100) })
        );
        broadcast("capabilities.updated", { id: entry.id, status: "pending" });
        sendJson(res, 201, { ok: true, request: entry });
        return;
      }

      if (req.method === "POST" && pathname === "/api/capabilities/decide") {
        const body = await readJsonBody(req);
        const id = String(body.id || "").trim();
        const decision = String(body.decision || "").trim().toLowerCase();
        if (!id || !["approve", "deny"].includes(decision)) {
          sendJson(res, 400, { ok: false, error: "invalid_decision_payload" });
          return;
        }
        const claim = await withNamedMutex(activeRoot, "capabilities.mutex", async () => {
          const doc = readJsonSafe(path.join(activeRoot, ".coedit", "capability_requests.json"), { requests: [] });
          const requests = [...(doc.requests || [])];
          const target = requests.find((r) => r.id === id);
          if (!target) return { kind: "not_found" };
          if (decision === "deny") {
            target.status = "denied";
            target.decided_by = "desktop_ui";
            target.updated_at_ms = Date.now();
            await writeJsonAtomic(path.join(activeRoot, ".coedit", "capability_requests.json"), { requests });
            return { kind: "denied", target };
          }
          if (target.status === "installing") return { kind: "busy", target };
          target.status = "installing";
          target.decided_by = "desktop_ui";
          target.approved_by = "desktop_ui";
          target.updated_at_ms = Date.now();
          await writeJsonAtomic(path.join(activeRoot, ".coedit", "capability_requests.json"), { requests });
          return { kind: "claimed", target: { ...target } };
        });

        if (claim.kind === "not_found") {
          sendJson(res, 404, { ok: false, error: "capability_request_not_found" });
          return;
        }
        if (claim.kind === "busy") {
          sendJson(res, 409, { ok: false, error: "capability_install_in_progress", request: claim.target });
          return;
        }
        if (claim.kind === "denied") {
          broadcast("capabilities.updated", { id, status: "denied" });
          sendJson(res, 200, { ok: true, request: claim.target });
          return;
        }

        const claimedTarget = claim.target;
        broadcast("capabilities.updated", { id, status: "installing" });

        try {
          const installResult = await installApprovedCapability(claimedTarget, {
            coeditRoot: activeRoot,
            onProgress: (ev) => broadcast("setup.progress", ev),
          });
          let finalized = null;
          await updateJsonStateLocked(
            activeRoot,
            "capabilities.mutex",
            "capability_requests.json",
            { requests: [] },
            (doc) => {
              const requests = [...(doc?.requests || [])];
              const idx = requests.findIndex((r) => r.id === id);
              if (idx >= 0) {
                requests[idx] = {
                  ...requests[idx],
                  status: "installed",
                  install_result: installResult,
                  updated_at_ms: Date.now(),
                };
                finalized = requests[idx];
              }
              return { requests };
            }
          );
          invalidateDiscoveryCache(discoveryCache);
          invalidateToolingCache(toolingCache);
          broadcast("capabilities.updated", { id, status: "installed" });
          broadcast("tooling.updated", { capabilityInstalled: claimedTarget.name });
          const requestedSlug = String(body.slug || "").trim();
          const originSlug = String(claimedTarget.originSlug || claimedTarget.origin_slug || "").trim();
          const notifyTargetSlug = requestedSlug && originSlug && requestedSlug !== originSlug ? "" : originSlug || requestedSlug;
          if (body.notifyAgent !== false && notifyTargetSlug) {
            orchestrator.sendChatMessage({
              slug: notifyTargetSlug,
              prompt: `User trusted and installed '${claimedTarget.name}' (${claimedTarget.kind}). Continue the task using it cleanly.`,
            });
          }
          sendJson(res, 200, { ok: true, request: finalized || { ...claimedTarget, status: "installed" }, installResult });
        } catch (err) {
          let failedReq = null;
          await updateJsonStateLocked(
            activeRoot,
            "capabilities.mutex",
            "capability_requests.json",
            { requests: [] },
            (doc) => {
              const requests = [...(doc?.requests || [])];
              const idx = requests.findIndex((r) => r.id === id);
              if (idx >= 0) {
                requests[idx] = {
                  ...requests[idx],
                  status: "failed",
                  error: err?.message || "install_failed",
                  updated_at_ms: Date.now(),
                };
                failedReq = requests[idx];
              }
              return { requests };
            }
          );
          broadcast("capabilities.updated", { id, status: "failed" });
          sendJson(res, 400, {
            ok: false,
            error: err?.message || "install_failed",
            request: failedReq || { ...claimedTarget, status: "failed", error: err?.message || "install_failed" },
          });
        }
        return;
      }

      // 4b. API Providers & Secrets Vault (returns booleans only, never raw keys)
      if (pathname === "/api/providers") {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, providers: getProviderKeyStatus(activeRoot) });
          return;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const secretUpdates =
            body.secrets && typeof body.secrets === "object" && !Array.isArray(body.secrets)
              ? body.secrets
              : body;
          const { rejected } = partitionSecretUpdates(secretUpdates);
          if (rejected.length > 0) {
            sendJson(res, 400, { ok: false, error: "disallowed_secret_key", keys: rejected });
            return;
          }
          const next = saveCoeditSecrets(activeRoot, secretUpdates);
          if (discoveryCache?.data) {
            discoveryCache.data.providers = next;
          } else if (discoveryCache?.inflight) {
            invalidateDiscoveryCache(discoveryCache);
          }
          broadcast("tooling.updated", { providersUpdated: true });
          sendJson(res, 200, { ok: true, providers: next });
          return;
        }
      }

      // 5. Workspace get/switch
      if (pathname === "/api/workspace") {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, coeditRoot: activeRoot });
          return;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const sw = await switchWorkspace(body.coeditRoot || "");
          sendJson(res, sw.ok ? 200 : 400, sw);
          return;
        }
      }

      // 6. Consent ledger get/set & Lock release
      if (pathname === "/api/consent") {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, ...readCoeditStateFiles(activeRoot).consent });
          return;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const appName = String(body.appName || body.app_name || "").trim().toLowerCase();
          if (!appName) {
            sendJson(res, 400, { ok: false, error: "app_name_required" });
            return;
          }
          const nextConsent = await updateJsonStateLocked(
            activeRoot,
            "consent.mutex",
            "consent.json",
            { grants: {} },
            (cur) => {
              const grants = { ...(cur?.grants || {}) };
              grants[appName] = {
                granted: Boolean(body.granted),
                scope: body.scope || (appName === "mcp-factory" ? "mcp-factory" : "ui-and-bridge"),
                note: body.note || "Updated from CoEdit Studio",
                updated_at_ms: Date.now(),
              };
              return { grants };
            }
          );
          broadcast("consent.updated", { appName, granted: Boolean(body.granted), consent: nextConsent });
          sendJson(res, 200, { ok: true, ...nextConsent });
          return;
        }
      }

      if (req.method === "POST" && pathname === "/api/ui-lock/release") {
        const body = await readJsonBody(req);
        const relRes = await releaseUiLockNative(activeRoot, {
          workflowId: String(body.workflowId || body.workflow_id || ""),
          force: Boolean(body.force),
        });
        if (relRes.released) {
          broadcast("ui_lock.updated", { uiLock: readCoeditStateFiles(activeRoot).uiLock });
        }
        sendJson(res, relRes.ok ? 200 : 400, relRes);
        return;
      }

      // 7. Projects list / create
      if (pathname === "/api/projects") {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, projects: await listProjects(activeRoot) });
          return;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const created = await createProject(activeRoot, {
            name: body.name || "",
            prompt: body.prompt || "",
            uniqueSuffix: body.uniqueSuffix !== false,
          });
          const summary = await getProjectSummary(activeRoot, created.slug).catch(() => null);
          broadcast("project.updated", { slug: created.slug, created: true, ...(summary ? { summary } : {}) });
          sendJson(res, 201, { ok: true, project: created });
          return;
        }
      }

      // 8. Project-specific routes /api/projects/:slug/...
      const mProj = /^\/api\/projects\/([^/]+)(?:\/(.+))?$/.exec(pathname);
      if (mProj) {
        const slug = decodeURIComponent(mProj[1]);
        const subRoute = mProj[2] || "";

        if (!subRoute) {
          if (req.method === "GET") {
            const detail = await getProjectDetail(activeRoot, slug);
            if (!detail) {
              sendJson(res, 404, { ok: false, error: "project_not_found" });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              project: detail,
              session: orchestrator.getSessionStatus(slug),
            });
            return;
          }
          if (req.method === "PATCH") {
            const body = await readJsonBody(req);
            const updated = await updateProjectTitle(activeRoot, slug, body.title);
            if (!updated) {
              sendJson(res, 404, { ok: false, error: "project_not_found" });
              return;
            }
            const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
            broadcast("project.updated", { slug, ...(summary ? { summary } : {}) });
            sendJson(res, 200, { ok: true, project: updated });
            return;
          }
          if (req.method === "DELETE") {
            orchestrator.closeProjectSession(slug);
            const removed = await deleteProject(activeRoot, slug);
            if (!removed) {
              sendJson(res, 404, { ok: false, error: "project_not_found" });
              return;
            }
            broadcast("project.updated", { slug, deleted: true });
            sendJson(res, 200, { ok: true, deleted: slug });
            return;
          }
        }

        if (req.method === "POST" && subRoute === "upload") {
          const result = await handleMultipartUpload(req, activeRoot, slug);
          if (result.ok) {
            const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
            broadcast("project.updated", { slug, area: "inputs", ...(summary ? { summary } : {}) });
            void mediaIngest.schedule(slug);
          }
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }

        if (req.method === "POST" && subRoute === "import-paths") {
          const body = await readJsonBody(req);
          const result = await importFilePaths(activeRoot, slug, body.filePaths || [], {
            authorizedPaths: authorizedImportPaths,
          });
          if (result.ok) {
            const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
            broadcast("project.updated", { slug, area: "inputs", ...(summary ? { summary } : {}) });
            void mediaIngest.schedule(slug);
          }
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }

        if (req.method === "GET" && subRoute === "media-manifest") {
          const existsProj = await getProjectSummary(activeRoot, slug);
          if (!existsProj) {
            sendJson(res, 404, { ok: false, error: "project_not_found" });
            return;
          }
          sendJson(res, 200, mediaIngest.getStatus(slug));
          return;
        }

        const mMedia = /^media\/([^/]+)\/(.+)$/.exec(subRoute);
        if (req.method === "GET" && mMedia) {
          streamProjectMedia(req, res, activeRoot, slug, decodeURIComponent(mMedia[1]), decodeURIComponent(mMedia[2]));
          return;
        }

        const mThumb = /^thumb\/([^/]+)\/(.+)$/.exec(subRoute);
        if (req.method === "GET" && mThumb) {
          const thumb = await getOrCreateMediaThumbnail(
            activeRoot,
            slug,
            decodeURIComponent(mThumb[1]),
            decodeURIComponent(mThumb[2])
          );
          if (!thumb.ok) {
            sendJson(res, thumb.status || 400, thumb);
            return;
          }
          const st = statSync(thumb.filePath);
          res.writeHead(200, {
            "Content-Type": thumb.contentType,
            "Content-Length": st.size,
            "Cache-Control": "public, max-age=3600",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none';",
          });
          pipeFileResponse(res, thumb.filePath);
          return;
        }

        if (req.method === "POST" && subRoute === "chat") {
          const body = await readJsonBody(req);
          const resChat = await orchestrator.sendChatMessage({
            slug,
            prompt: body.prompt || "",
            driver: body.driver || "",
            model: body.model || "",
            effort: body.effort || "",
            attachments: body.attachments || [],
            mode: body.mode === "steer" ? "steer" : "queue",
          });
          sendJson(res, resChat.ok ? 200 : 400, resChat);
          return;
        }

        if (req.method === "POST" && subRoute === "prewarm") {
          const body = await readJsonBody(req);
          const resWarm = await orchestrator.prewarmSession(slug, { driver: body.driver || "" });
          sendJson(res, resWarm.ok ? 200 : 400, resWarm);
          return;
        }

        if (req.method === "POST" && subRoute === "abort") {
          const ab = orchestrator.abortTurn(slug);
          sendJson(res, ab.ok ? 200 : 404, ab);
          return;
        }

        if (req.method === "POST" && subRoute === "checkpoint") {
          const body = await readJsonBody(req);
          const approved = body.approved !== false;
          const detailBeforeCp =
            approved && body.checkpoint === "midway_preview" && body.notifyAgent !== false
              ? await getProjectDetail(activeRoot, slug).catch(() => null)
              : null;
          const out = await pythonBridge.call(
            "update_checkpoint",
            {
              slug,
              checkpoint: body.checkpoint,
              approved,
              artifact_paths: body.artifact_paths || body.artifactPaths || null,
              notes: body.notes || "",
            },
            { extraEnv: { COEDIT_UI_APPROVAL_SECRET: uiApprovalSecret } }
          );
          const pyRes = out.result || { ok: false, error: out.error || "checkpoint_failed" };
          invalidateProjectCache(activeRoot, slug);
          const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
          broadcast("project.updated", { slug, ...(summary ? { summary } : {}) });
          if (body.notifyAgent !== false && pyRes.ok !== false && !pyRes.error) {
            const isDirectBadge =
              detailBeforeCp?.state?.execution_badge?.mode === "direct" ||
              detailBeforeCp?.state?.execution_badge?.mode === "guided_direct" ||
              (detailBeforeCp?.executionPacket &&
                ["direct", "guided_direct"].includes(detailBeforeCp.executionPacket.route) &&
                detailBeforeCp?.state?.execution_badge?.mode !== "cli_agent");
            if (approved && body.checkpoint === "midway_preview" && isDirectBadge && detailBeforeCp?.executionPacket?.recipe) {
              const finalRes = await runFastLaneRecipe({
                coeditRoot: activeRoot,
                slug,
                packet: detailBeforeCp.executionPacket,
                pythonBridge,
                quality: "final",
                onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
              });
              if (finalRes.ok) {
                await syncProjectMediaCounters(activeRoot, slug).catch(() => null);
                await updateProjectJsonLocked(activeRoot, slug, (st) => ({
                  ...(st || {}),
                  midway_preview_approved: true,
                  qa_verified: Boolean(finalRes.qa?.passed),
                  outputs: [finalRes.outputRel],
                  phase: finalRes.qa?.passed ? "delivered" : "qa_pending",
                  approval_sources: {
                    ...((st && st.approval_sources) || {}),
                    midway_preview: "desktop_ui",
                  },
                  updated_at_ms: Date.now(),
                })).catch(() => {});
                const updatedDetail = await getProjectDetail(activeRoot, slug).catch(() => detailBeforeCp);
                const profile = readCoeditStateFiles(activeRoot).profile || {};
                const mediated = await mediateAgentOutcome({
                  coeditRoot: activeRoot,
                  bundleRoot: ENGINE_BUNDLE_ROOT,
                  userGoal: detailBeforeCp.state?.user_prompt || detailBeforeCp.title || slug,
                  status: "SUCCESS",
                  detail: updatedDetail,
                  brainConfig: {
                    brainMode: normalizeBrainMode(profile.brainMode || "auto"),
                    localLlmModel: profile.localLlmModel || "",
                    useOllama: Boolean(profile.brainUseOllama),
                  },
                  localLlm,
                });
                const assistantMsg = await appendProjectMessage(activeRoot, slug, {
                  role: "assistant",
                  content: mediated.summary,
                  nextChoices: mediated.nextChoices,
                  nextCard: mediated.nextCard || null,
                  brainReplyTemplate: mediated.replyTemplate,
                  agentJson: mediated.agentJson,
                  status: "done",
                });
                invalidateProjectCache(activeRoot, slug);
                const deliveredSummary = await getProjectSummary(activeRoot, slug).catch(() => null);
                broadcast("project.updated", { slug, area: "outputs", ...(deliveredSummary ? { summary: deliveredSummary } : {}) });
                sendJson(res, 200, { ...pyRes, direct: true, result: finalRes, message: assistantMsg });
                return;
              }
            }
            const notePrompt = approved
              ? `User approved '${body.checkpoint}'. Proceed to the next step cleanly.`
              : `User requested revisions on '${body.checkpoint}': ${body.notes || "Ask what feels off and adjust before regenerating."}`;
            orchestrator.sendChatMessage({ slug, prompt: notePrompt, mode: approved ? "queue" : "steer" });
          }
          sendJson(res, pyRes.error ? 400 : 200, pyRes);
          return;
        }

        if (req.method === "POST" && subRoute === "revise") {
          const body = await readJsonBody(req);
          const out = await pythonBridge.call(
            "reset_project_for_revision",
            {
              slug,
              scope: body.scope || "edit_only",
              reason: body.reason || "",
              archivePrevious: body.archivePrevious !== false,
            },
            { extraEnv: { COEDIT_UI_APPROVAL_SECRET: uiApprovalSecret } }
          );
          const pyRes = out.result || { ok: false, error: out.error || "revision_reset_failed" };
          await syncProjectMediaCounters(activeRoot, slug).catch(() => null);
          const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
          broadcast("project.updated", { slug, ...(summary ? { summary } : {}) });
          broadcast("qa.updated", { slug, qaState: readCoeditStateFiles(activeRoot).qaState });
          if (body.notifyAgent !== false && pyRes.ok !== false && !pyRes.error) {
            const archiveNote = pyRes.archived_to ? `Previous pass archived under ${pyRes.archived_to}. ` : "";
            const remakePrompt =
              body.scope === "full_rescript"
                ? `User wants to delete/archive that draft and re-script/remake from scratch. ${archiveNote}Feedback: ${body.reason || "Discuss with the user what missed, write a stronger script/brief, and re-run subagents."}`
                : `User wants to archive/redo the edit keeping the core brief. ${archiveNote}Feedback: ${body.reason || "Ask quick feedback or adjust pacing/scripting/visuals and render a fresh preview."}`;
            orchestrator.sendChatMessage({ slug, prompt: remakePrompt, mode: "steer" });
          }
          sendJson(res, pyRes.error ? 400 : 200, pyRes);
          return;
        }

        if (req.method === "POST" && subRoute === "intake") {
          const detail = await getProjectDetail(activeRoot, slug);
          if (!detail) {
            sendJson(res, 404, { ok: false, error: "project_not_found" });
            return;
          }
          const projDir = resolveInside(path.join(activeRoot, "projects"), slug);
          const body = await readJsonBody(req);
          const profile = readCoeditStateFiles(activeRoot).profile || {};
          const inv = await runDeviceDiscovery(activeRoot, { force: false, cache: discoveryCache, pythonBridge }).catch(() => ({ apps: [] }));
          const intake = buildIntakeState({
            coeditRoot: activeRoot,
            slug,
            prompt: body.prompt || detail.state?.user_prompt || "",
            detail,
            answersOverride: body.answers && typeof body.answers === "object" ? body.answers : null,
            notes: body.notes || "",
            speedProfile: profile.speedProfile === "express" ? "express" : "guided",
            availableApps: inv.apps || [],
          });
          await writeJsonAtomic(path.join(projDir, "intake.json"), intake);
          invalidateProjectCache(activeRoot, slug);
          broadcast("project.updated", { slug, area: "intake" });
          sendJson(res, 200, { ok: true, intake, questions: buildIntakeQuestions(intake) });
          return;
        }

        if (subRoute === "plan" && (req.method === "POST" || req.method === "PATCH")) {
          const detail = await getProjectDetail(activeRoot, slug);
          if (!detail) {
            sendJson(res, 404, { ok: false, error: "project_not_found" });
            return;
          }
          const projDir = resolveInside(path.join(activeRoot, "projects"), slug);
          const body = await readJsonBody(req);
          if (req.method === "PATCH") {
            const existing = detail.plan || readJsonSafe(path.join(projDir, "plan.json"), null);
            if (!existing) {
              sendJson(res, 404, { ok: false, error: "plan_not_found" });
              return;
            }
            const edited = applyDirectPlanEdits(existing, body);
            await writeJsonAtomic(path.join(projDir, "plan.json"), edited);
            invalidateProjectCache(activeRoot, slug);
            broadcast("project.updated", { slug, area: "plan" });
            sendJson(res, 200, { ok: true, plan: edited });
            return;
          }
          if (detail.files?.inputs?.length) {
            const freshManifest = await mediaIngest.ensureIngested(slug, { timeoutMs: 3500 }).catch(() => null);
            if (freshManifest) detail.mediaManifest = freshManifest;
          }
          const profile = readCoeditStateFiles(activeRoot).profile || {};
          const intake =
            detail.intake ||
            buildIntakeState({
              coeditRoot: activeRoot,
              slug,
              prompt: detail.state?.user_prompt || "",
              detail,
              speedProfile: profile.speedProfile === "express" ? "express" : "guided",
            });
          const plan = await planWithBrain({
            coeditRoot: activeRoot,
            bundleRoot: ENGINE_BUNDLE_ROOT,
            intake,
            instruction: String(body.instruction || "").trim(),
            currentPlan: detail.plan || null,
            brainMode: normalizeBrainMode(body.brainMode || profile.brainMode || "auto"),
            localLlmModel: String(profile.localLlmModel || ""),
            useOllama: Boolean(profile.brainUseOllama),
            localLlm,
          });
          if (!plan.ok || plan.unavailable) {
            sendJson(res, 503, { ok: false, error: plan.error || "no_llm_configured", brainUnavailable: true, intake, plan });
            return;
          }
          await writeJsonAtomic(path.join(projDir, "intake.json"), intake);
          await writeJsonAtomic(path.join(projDir, "plan.json"), plan);
          invalidateProjectCache(activeRoot, slug);
          broadcast("project.updated", { slug, area: "plan" });
          sendJson(res, 200, { ok: true, intake, plan });
          return;
        }

        if (req.method === "POST" && subRoute === "packet") {
          const detail = await getProjectDetail(activeRoot, slug);
          if (!detail) {
            sendJson(res, 404, { ok: false, error: "project_not_found" });
            return;
          }
          if (detail.files?.inputs?.length) {
            const freshManifest = await mediaIngest.ensureIngested(slug, { timeoutMs: 3500 }).catch(() => null);
            if (freshManifest) detail.mediaManifest = freshManifest;
          }
          const projDir = resolveInside(path.join(activeRoot, "projects"), slug);
          const body = await readJsonBody(req);
          const prevPacket = detail.executionPacket || readJsonSafe(path.join(projDir, "execution_packet.json"), null);
          const packet = body.deltaNote && prevPacket
            ? buildRevisionDeltaPacket(prevPacket, { reason: body.deltaNote, edits: body.edits || null })
            : compileExecutionPacket({
                coeditRoot: activeRoot,
                bundleRoot: ENGINE_BUNDLE_ROOT,
                slug,
                intake: detail.intake,
                plan: detail.plan,
                revision: Number(detail.state?.revision || 1),
                previousPacket: prevPacket,
                deltaNote: String(body.deltaNote || ""),
              });
          await writeJsonAtomic(path.join(projDir, "execution_packet.json"), packet);
          invalidateProjectCache(activeRoot, slug);
          broadcast("project.updated", { slug, area: "packet" });
          sendJson(res, 200, { ok: true, packet });
          return;
        }

        if (req.method === "POST" && subRoute === "execute") {
          const detail = await getProjectDetail(activeRoot, slug);
          if (!detail) {
            sendJson(res, 404, { ok: false, error: "project_not_found" });
            return;
          }
          if (detail.files?.inputs?.length) {
            const freshManifest = await mediaIngest.ensureIngested(slug, { timeoutMs: 3500 }).catch(() => null);
            if (freshManifest) detail.mediaManifest = freshManifest;
          }
          const projDir = resolveInside(path.join(activeRoot, "projects"), slug);
          const body = await readJsonBody(req);
          const profile = readCoeditStateFiles(activeRoot).profile || {};
          const intake =
            detail.intake ||
            buildIntakeState({
              coeditRoot: activeRoot,
              slug,
              prompt: detail.state?.user_prompt || "",
              detail,
              speedProfile: profile.speedProfile === "express" ? "express" : "guided",
            });
          const plan =
            detail.plan ||
            (await planWithBrain({
              coeditRoot: activeRoot,
              bundleRoot: ENGINE_BUNDLE_ROOT,
              intake,
              brainMode: normalizeBrainMode(body.brainMode || profile.brainMode || "auto"),
              localLlmModel: String(profile.localLlmModel || ""),
              useOllama: Boolean(profile.brainUseOllama),
              localLlm,
            }));
          if (!plan.ok || plan.unavailable) {
            sendJson(res, 503, { ok: false, error: plan.error || "no_llm_configured", brainUnavailable: true, plan });
            return;
          }
          const prevPacket = detail.executionPacket || readJsonSafe(path.join(projDir, "execution_packet.json"), null);
          const packet = body.deltaNote && prevPacket
            ? buildRevisionDeltaPacket(prevPacket, { reason: body.deltaNote })
            : compileExecutionPacket({
                coeditRoot: activeRoot,
                bundleRoot: ENGINE_BUNDLE_ROOT,
                slug,
                intake,
                plan,
                revision: Number(detail.state?.revision || 1),
                previousPacket: prevPacket,
                deltaNote: String(body.deltaNote || ""),
              });
          await writeJsonAtomic(path.join(projDir, "execution_packet.json"), packet);
          const nowMs = Date.now();
          const plainBrief = {
            title: packet.brief?.title || detail.title || slug,
            mood: packet.brief?.mood || "clean",
            platform: packet.brief?.platform || "tiktok",
            aspect: packet.brief?.aspect || "9:16",
            length: packet.brief?.lengthSec ? `${packet.brief.lengthSec}s` : "Still image",
            hook: packet.brief?.hook || "",
            summary: packet.brief?.summary || "",
            script: Array.isArray(packet.script) ? packet.script : [],
          };
          await writeJsonAtomic(path.join(projDir, "brief.json"), {
            plain_english_brief: plainBrief,
            technical_spec: {
              workflow_id: packet.workflowId,
              route: packet.route,
              skills: (packet.skills || []).map((s) => s.id),
              tools: packet.tools || [],
              targets: packet.targets || {},
            },
            required_capabilities: (packet.tools || []).slice(0, 8),
            updated_at_ms: nowMs,
          });
          const skillCount = (packet.skills || []).length;
          const driverUsed = String(body.driver || profile.cliAgent || "agy").trim();
          const isDirectRoute =
            packet.route === "direct" ||
            packet.route === "guided_direct" ||
            Boolean(packet.recipe && ["html_motion", "html_banner", "reframe", "reframe_caption"].includes(packet.recipe.kind)) ||
            (Array.isArray(plan.toolCalls) && plan.toolCalls.length > 0);
          const targetBadge = isDirectRoute
            ? {
                mode: packet.route === "direct" ? "direct" : "guided_direct",
                label: `${packet.route === "direct" ? "Direct" : "Guided"} · ${skillCount} skill${skillCount === 1 ? "" : "s"}`,
                driver: "coedit",
                skillCount,
              }
            : {
                mode: "cli_agent",
                label: `via ${driverUsed} · packet · ${skillCount} skill${skillCount === 1 ? "" : "s"}`,
                driver: driverUsed,
                skillCount,
              };

          await updateProjectJsonLocked(activeRoot, slug, (st) => ({
            ...(st || {}),
            brief_approved: true,
            phase: "production",
            required_capabilities: (packet.tools || []).slice(0, 8),
            approval_sources: {
              ...((st && st.approval_sources) || {}),
              brief_approved: "desktop_ui",
            },
            execution_badge: targetBadge,
            history: [
              ...((st && Array.isArray(st.history)) ? st.history : []),
              {
                event: "brief_approved",
                approved: true,
                approval_source: "desktop_ui",
                notes: "Approved via CoEdit Brain plan",
                ts: nowMs,
              },
            ],
            updated_at_ms: nowMs,
          })).catch(() => {});

          if (isDirectRoute) {
            const reqQuality = body.quality === "preview" ? "preview" : "final";
            const emitBrainStep = ({ tool, statusHint }) => {
              broadcast("brain.thinking", {
                slug,
                pulse: statusHint || `Running ${tool}…`,
                thinkingTitle: `Executing ${tool}`,
                steps: [`Running ${tool} cleanly inside projects/${slug}/`],
                why: "Executing CoEdit Brain's verified tool step before Vision QA.",
                source: plan.brainSource || "local_llm",
              });
            };
            const brainCfgExec = {
              brainMode: normalizeBrainMode(profile.brainMode || "auto"),
              localLlmModel: profile.localLlmModel || "",
              useOllama: Boolean(profile.brainUseOllama),
            };
            let fastRes = { ok: false };
            const preferRecipeFirst = Boolean(
              packet.recipe && ["html_motion", "html_banner", "reframe", "reframe_caption"].includes(packet.recipe.kind)
            );
            if (preferRecipeFirst) {
              fastRes = await runFastLaneRecipe({
                coeditRoot: activeRoot,
                slug,
                packet,
                pythonBridge,
                quality: reqQuality,
                onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
              });
            }
            if (!fastRes.ok && Array.isArray(plan.toolCalls) && plan.toolCalls.length > 0) {
              fastRes = await runBrainToolChain({
                coeditRoot: activeRoot,
                bundleRoot: ENGINE_BUNDLE_ROOT,
                slug,
                userGoal: packet.brief?.summary || detail.title || slug,
                plannedCalls: plan.toolCalls,
                detail,
                brainConfig: brainCfgExec,
                localLlm,
                pythonBridge,
                onStep: emitBrainStep,
                onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
              });
            }
            if (!fastRes.ok && !preferRecipeFirst && packet.recipe) {
              fastRes = await runFastLaneRecipe({
                coeditRoot: activeRoot,
                slug,
                packet,
                pythonBridge,
                quality: reqQuality,
                onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
              });
            }
            if (!fastRes.ok && !(Array.isArray(plan.toolCalls) && plan.toolCalls.length > 0)) {
              fastRes = await runBrainToolChain({
                coeditRoot: activeRoot,
                bundleRoot: ENGINE_BUNDLE_ROOT,
                slug,
                userGoal: packet.brief?.summary || detail.title || slug,
                plannedCalls: [],
                detail,
                brainConfig: brainCfgExec,
                localLlm,
                pythonBridge,
                onStep: emitBrainStep,
                onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
              });
            }
            if (fastRes.ok) {
              await syncProjectMediaCounters(activeRoot, slug).catch(() => null);
              const outRelStr = String(fastRes.outputRel || "");
              const isPreviewOnly = reqQuality === "preview" || outRelStr.startsWith("preview/") || outRelStr.includes("/preview/");
              const deliveryPhase = isPreviewOnly ? "preview_pending" : fastRes.qa?.passed ? "delivered" : "qa_pending";
              await updateProjectJsonLocked(activeRoot, slug, (st) => ({
                ...(st || {}),
                brief_approved: true,
                midway_preview_approved: !isPreviewOnly,
                qa_verified: !isPreviewOnly && Boolean(fastRes.qa?.passed),
                previews: isPreviewOnly ? [fastRes.outputRel] : (st?.previews || []),
                outputs: isPreviewOnly ? (st?.outputs || []) : [fastRes.outputRel],
                phase: deliveryPhase,
                approval_sources: {
                  ...((st && st.approval_sources) || {}),
                  brief_approved: "desktop_ui",
                  ...(!isPreviewOnly ? { midway_preview: "desktop_ui" } : {}),
                },
                execution_badge: targetBadge,
                updated_at_ms: Date.now(),
              })).catch(() => {});
              invalidateProjectCache(activeRoot, slug);
              const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
              broadcast("project.updated", { slug, area: isPreviewOnly ? "preview" : "outputs", ...(summary ? { summary } : {}) });
              sendJson(res, 200, { ok: true, mode: "direct", packet, result: fastRes });
              return;
            }
          }

          // Complex task or fast-lane fallback -> single compact handoff to user's CLI agent
          const cliBadge = {
            mode: "cli_agent",
            label: `via ${driverUsed} · packet · ${skillCount} skill${skillCount === 1 ? "" : "s"}`,
            driver: driverUsed,
            skillCount,
          };
          await updateProjectJsonLocked(activeRoot, slug, (st) => ({
            ...(st || {}),
            brief_approved: true,
            phase: "production",
            approval_sources: {
              ...((st && st.approval_sources) || {}),
              brief_approved: "desktop_ui",
            },
            execution_badge: cliBadge,
            updated_at_ms: Date.now(),
          })).catch(() => {});
          const chatRes = await orchestrator.sendChatMessage({
            slug,
            prompt: String(body.deltaNote || "Execute the locked execution_packet.json cleanly."),
            driver: body.driver || "",
            model: body.model || "",
            effort: body.effort || "",
            mode: body.deltaNote ? "steer" : "queue",
          });
          invalidateProjectCache(activeRoot, slug);
          broadcast("project.updated", { slug, executionBadge: cliBadge });
          sendJson(res, chatRes.ok ? 200 : 400, { ok: chatRes.ok, mode: "cli_agent", badge: cliBadge, packet, chat: chatRes });
          return;
        }

        if (req.method === "POST" && subRoute === "brain-turn") {
          const detail = await getProjectDetail(activeRoot, slug);
          if (!detail) {
            sendJson(res, 404, { ok: false, error: "project_not_found" });
            return;
          }
          const projDir = resolveInside(path.join(activeRoot, "projects"), slug);
          const body = await readJsonBody(req);
          const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
          const cardSummary =
            body.cardSelections && typeof body.cardSelections === "object"
              ? Object.entries(body.cardSelections)
                  .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`)
                  .filter(Boolean)
                  .join("; ")
              : "";
          const userPrompt = String(body.prompt || cardSummary || "").trim();
          if (!userPrompt && !rawAttachments.length) {
            sendJson(res, 400, { ok: false, error: "prompt_required" });
            return;
          }
          if ((!isTrivialGreeting(userPrompt) || rawAttachments.length > 0) && detail.files?.inputs?.length) {
            const freshManifest = await mediaIngest.ensureIngested(slug, { timeoutMs: 4500 }).catch(() => null);
            if (freshManifest) detail.mediaManifest = freshManifest;
          }
          const profile = readCoeditStateFiles(activeRoot).profile || {};
          const brainCfg = {
            brainMode: normalizeBrainMode(profile.brainMode || "auto"),
            localLlmModel: profile.localLlmModel || "",
            useOllama: Boolean(profile.brainUseOllama),
          };
          const conv = await converseWithBrain({
            coeditRoot: activeRoot,
            bundleRoot: ENGINE_BUNDLE_ROOT,
            slug,
            userMsg: userPrompt,
            detail,
            attachments: rawAttachments,
            cardSelections: body.cardSelections || null,
            allowCards: Boolean(body.allowCards),
            brainConfig: brainCfg,
            localLlm,
          });
          const userChatDisplay = userPrompt || `Attached ${rawAttachments.map((a) => a.name).filter(Boolean).join(", ") || "media"}`;

          const maybePromoteGreetingTitle = async (candidateText) => {
            const curTitle = String(detail.title || detail.state?.title || "").trim();
            if ((isTrivialGreeting(curTitle) || curTitle === slug) && !isTrivialGreeting(candidateText)) {
              const cleanTitle = String(candidateText || "").replace(/\s+/g, " ").trim().slice(0, 48);
              if (cleanTitle.length >= 3) {
                await updateProjectTitle(activeRoot, slug, cleanTitle).catch(() => null);
              }
            }
          };

          if (conv.kind === "chat") {
            await appendProjectMessage(activeRoot, slug, {
              role: "user",
              content: userChatDisplay,
              attachments: rawAttachments,
            });
            const chatReplyMsg = await appendProjectMessage(activeRoot, slug, {
              role: "assistant",
              content: conv.reply,
              brainAction: "chat",
              status: "done",
            });
            await maybePromoteGreetingTitle(userPrompt);
            invalidateProjectCache(activeRoot, slug);
            const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
            broadcast("project.updated", { slug, area: "brain", ...(summary ? { summary } : {}) });
            sendJson(res, 200, {
              ok: true,
              mode: "chat",
              source: conv.source,
              ...(conv.preferences ? { preferences: conv.preferences } : {}),
              message: chatReplyMsg,
            });
            return;
          }

          if (conv.kind === "consult_agent") {
            await maybePromoteGreetingTitle(userPrompt);
            const chatRes = await orchestrator.sendChatMessage({
              slug,
              prompt: userPrompt,
              agentPrompt: conv.consultPrompt || userPrompt,
              turnKind: "consult",
              driver: body.driver || "",
              model: body.model || "",
              effort: body.effort || "",
              attachments: body.attachments || [],
              mode: body.mode === "steer" ? "steer" : "queue",
            });
            invalidateProjectCache(activeRoot, slug);
            const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
            broadcast("project.updated", { slug, area: "brain", ...(summary ? { summary } : {}) });
            sendJson(res, chatRes.ok ? 200 : 400, {
              ok: chatRes.ok,
              mode: "consult_agent",
              consult: true,
              source: conv.source,
              chat: chatRes,
            });
            return;
          }

          const { source, decision, brainUnavailable, error: brainErr } = conv;

          if (decision.action === "ask_user") {
            await appendProjectMessage(activeRoot, slug, {
              role: "user",
              content: userPrompt,
              attachments: body.attachments || [],
            });
            const askMsg = await appendProjectMessage(activeRoot, slug, {
              role: "assistant",
              content: decision.clarify_question,
              clarifyQuestion: decision.clarify_question,
              clarifyChoices: body.allowCards ? decision.choices : [],
              brainCard: body.allowCards ? decision.card || null : null,
              brainAction: "ask_user",
              brainWorkflow: decision.workflow,
              status: "done",
            });
            await maybePromoteGreetingTitle(conv.combinedGoal || userPrompt);
            invalidateProjectCache(activeRoot, slug);
            const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
            broadcast("project.updated", { slug, area: "brain", ...(summary ? { summary } : {}) });
            sendJson(res, 200, { ok: true, mode: "clarify", source, decision, message: askMsg });
            return;
          }

          if (body.autoDispatch === false) {
            sendJson(res, 200, { ok: true, mode: decision.action, source, decision, ...(brainUnavailable ? { brainUnavailable, error: brainErr } : {}) });
            return;
          }

          if (brainUnavailable) {
            await maybePromoteGreetingTitle(userChatDisplay);
            const chatRes = await orchestrator.sendChatMessage({
              slug,
              prompt: userChatDisplay,
              driver: body.driver || "",
              model: body.model || "",
              effort: body.effort || "",
              attachments: rawAttachments,
              mode: body.mode === "steer" ? "steer" : "queue",
            });
            invalidateProjectCache(activeRoot, slug);
            broadcast("project.updated", { slug, area: "brain" });
            sendJson(res, chatRes.ok ? 200 : 400, {
              ok: chatRes.ok,
              mode: "handoff_raw",
              brainUnavailable: true,
              error: brainErr || "no_llm_configured",
              source,
              decision,
              chat: chatRes,
            });
            return;
          }

          const isExpress = profile.speedProfile === "express";
          const buildModelIntake = (goalText) => {
            const probedMedia = probeInputsMetadata(detail?.files?.inputs || [], { coeditRoot: activeRoot });
            const selAnswers = body.cardSelections && typeof body.cardSelections === "object" ? body.cardSelections : {};
            const lockedPrefs = detail?.brainState?.locked_preferences && typeof detail.brainState.locked_preferences === "object"
              ? detail.brainState.locked_preferences
              : {};
            const chosenTemplateId = decision.templateId || lockedPrefs.templateId || null;
            const aspect =
              selAnswers.aspect ||
              lockedPrefs.aspect ||
              (chosenTemplateId && /banner|16x9|thumbnail/.test(chosenTemplateId)
                ? "16:9"
                : chosenTemplateId && /promo_card/.test(chosenTemplateId)
                ? "4:5"
                : decision.workflow === "image_thumbnail"
                ? "16:9"
                : "9:16");
            const explicitMotionVideoGoal =
              !/\b(thumbnail|banner|poster|flyer|cover|social card)\b/i.test(goalText) &&
              /\b(9:16|short|shorts|reel|reels|tiktok|stickman|roblox|video|clip|animation|trailer)\b/i.test(goalText);
            const isStillGoal =
              chosenTemplateId && /banner|promo_card/.test(chosenTemplateId)
                ? true
                : /\b(thumbnail|banner|poster|flyer|social card)\b/i.test(goalText) ||
                  (!explicitMotionVideoGoal && decision.workflow === "image_thumbnail");
            const firstVid = probedMedia.find((m) => m.hasVideo && m.durationSec > 0);
            const durMatch = /\b(\d{1,3})[\s-]*(?:s|sec|secs|seconds?)\b/i.exec(goalText);
            const resolvedLengthSec =
              selAnswers.lengthSec ??
              lockedPrefs.lengthSec ??
              detail?.intake?.answers?.lengthSec ??
              (isStillGoal ? 0 : durMatch ? Math.max(1, Math.min(300, Number(durMatch[1]))) : firstVid ? Math.max(1, Math.round(firstVid.durationSec)) : 8);
            const resolvedAudioMode =
              lockedPrefs.audioMode ||
              detail?.intake?.answers?.audioMode ||
              (isStillGoal ? "none" : firstVid ? "keep" : "captions_only");
            const builtAnswers = {
              platform: selAnswers.platform || lockedPrefs.platform || detail?.intake?.answers?.platform || (aspect === "16:9" ? "youtube" : "tiktok"),
              aspect,
              mood: selAnswers.mood || lockedPrefs.presetId || lockedPrefs.mood || detail?.intake?.answers?.mood || "clean",
              audioMode: resolvedAudioMode,
              lengthSec: resolvedLengthSec,
              ...(typeof lockedPrefs.stripAudio === "boolean" ? { stripAudio: lockedPrefs.stripAudio } : {}),
              ...(typeof lockedPrefs.captionsKeep === "boolean" ? { captionsKeep: lockedPrefs.captionsKeep } : {}),
              ...selAnswers,
            };
            const mediaRouting =
              probedMedia.length > 0 && !chosenTemplateId
                ? selectSkillsAndTools({ prompt: goalText, answers: builtAnswers, media: probedMedia })
                : null;
            let attachedRecipe = mediaRouting?.recipe ? { ...mediaRouting.recipe } : null;
            if (attachedRecipe && (attachedRecipe.kind === "reframe" || attachedRecipe.kind === "reframe_caption")) {
              if (builtAnswers.captionsKeep === false && !/\b(?:add captions?|auto[- ]?caption|subtitle)\b/i.test(goalText)) {
                attachedRecipe.kind = "reframe";
                delete attachedRecipe.captions;
              }
              if (typeof builtAnswers.stripAudio === "boolean" && !/\bkeep audio|original audio|keep sound\b/i.test(goalText)) {
                attachedRecipe.stripAudio = builtAnswers.stripAudio;
              }
            }
            const mergedSkills = Array.from(new Set([...(decision.skills || []), ...(mediaRouting?.skills || [])]));
            const mergedTools = Array.from(new Set([...(decision.tools || []), ...(mediaRouting?.tools || [])]));
            return {
              version: 2,
              slug,
              prompt: goalText,
              media: probedMedia,
              answers: builtAnswers,
              workflowId: mediaRouting?.recipe ? mediaRouting.workflowId : decision.workflow,
              ...(attachedRecipe ? { recipe: attachedRecipe, routeHint: mediaRouting.routeHint } : {}),
              skills: mergedSkills,
              tools: mergedTools,
              confirmed: true,
              updatedAtMs: Date.now(),
            };
          };
          const emitBrainStep = ({ tool, statusHint }) => {
            broadcast("brain.thinking", {
              slug,
              pulse: statusHint || `Running ${tool}…`,
              thinkingTitle: `Step: ${tool}`,
              steps: [`Running ${tool} via CoEdit Brain 2.1`],
              why: "Direct MCP tool execution chosen by CoEdit Brain.",
              source,
            });
          };

          if (decision.action === "run_preset_recipe" && (decision.templateId || ["stickman", "roblox"].includes(decision.workflow))) {
            const presetIntake = buildModelIntake(userPrompt);
            const hydrated = hydrateTemplateRecipe({
              prompt: userPrompt,
              workflowId: decision.workflow,
              templateId: decision.templateId || "",
              presetId: decision.presetId || "",
              answers: presetIntake.answers,
              media: presetIntake.media,
              coeditRoot: activeRoot,
              bundleRoot: ENGINE_BUNDLE_ROOT,
            });
            presetIntake.recipe = hydrated.recipe;
            if (hydrated.recipe) {
              const planRes = await planWithBrain({
                coeditRoot: activeRoot,
                bundleRoot: ENGINE_BUNDLE_ROOT,
                intake: presetIntake,
                instruction: decision.agent_brief || "",
                templateId: hydrated.templateMeta?.templateId || decision.templateId || "",
                presetId: hydrated.templateMeta?.presetId || decision.presetId || "",
                ...brainCfg,
                localLlm,
              });
              const presetPlan = planRes.ok
                ? {
                    ...planRes,
                    route: planRes.route === "cli_agent" ? "guided_direct" : planRes.route,
                    recipe: planRes.recipe?.templateId ? planRes.recipe : hydrated.recipe,
                    templateMeta: planRes.templateMeta || hydrated.templateMeta,
                  }
                : null;
              if (presetPlan) {
                const packet = compileExecutionPacket({
                  coeditRoot: activeRoot,
                  bundleRoot: ENGINE_BUNDLE_ROOT,
                  slug,
                  intake: presetIntake,
                  plan: presetPlan,
                  revision: Number(detail.state?.revision || 1),
                });
                await writeJsonAtomic(path.join(projDir, "intake.json"), presetIntake);
                await writeJsonAtomic(path.join(projDir, "plan.json"), presetPlan);
                await writeJsonAtomic(path.join(projDir, "execution_packet.json"), packet);
                let fastRes = { ok: false };
                if (packet.recipe && ["html_motion", "html_banner", "reframe", "reframe_caption"].includes(packet.recipe.kind)) {
                  fastRes = await runFastLaneRecipe({
                    coeditRoot: activeRoot,
                    slug,
                    packet,
                    pythonBridge,
                    quality: "preview",
                    onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
                  });
                }
                if (!fastRes.ok && Array.isArray(presetPlan.toolCalls) && presetPlan.toolCalls.length > 0) {
                  fastRes = await runBrainToolChain({
                    coeditRoot: activeRoot,
                    bundleRoot: ENGINE_BUNDLE_ROOT,
                    slug,
                    userGoal: userPrompt,
                    plannedCalls: presetPlan.toolCalls,
                    detail,
                    brainConfig: brainCfg,
                    localLlm,
                    pythonBridge,
                    onStep: emitBrainStep,
                    onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
                  });
                }
                if (!fastRes.ok && packet.recipe) {
                  fastRes = await runFastLaneRecipe({
                    coeditRoot: activeRoot,
                    slug,
                    packet,
                    pythonBridge,
                    quality: "preview",
                    onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
                  });
                }
                if (fastRes.ok) {
                  await appendProjectMessage(activeRoot, slug, {
                    role: "user",
                    content: userPrompt,
                    attachments: body.attachments || [],
                  });
                  await syncProjectMediaCounters(activeRoot, slug).catch(() => null);
                  await updateProjectJsonLocked(activeRoot, slug, (st) => ({
                    ...(st || {}),
                    brief_approved: true,
                    previews: [fastRes.outputRel],
                    phase: "preview_pending",
                    execution_badge: {
                      mode: "guided_direct",
                      label: `Guided · ${(packet.skills || []).length} skill${(packet.skills || []).length === 1 ? "" : "s"}`,
                      driver: "coedit",
                      skillCount: (packet.skills || []).length,
                    },
                    updated_at_ms: Date.now(),
                  })).catch(() => {});
                  const updatedDetail = await getProjectDetail(activeRoot, slug).catch(() => detail);
                  const mediated = await mediateAgentOutcome({
                    coeditRoot: activeRoot,
                    bundleRoot: ENGINE_BUNDLE_ROOT,
                    userGoal: userPrompt,
                    status: "SUCCESS",
                    detail: updatedDetail,
                    brainConfig: brainCfg,
                    localLlm,
                  });
                  const assistantMsg = await appendProjectMessage(activeRoot, slug, {
                    role: "assistant",
                    content: mediated.summary,
                    nextChoices: mediated.nextChoices,
                    nextCard: mediated.nextCard || null,
                    brainReplyTemplate: mediated.replyTemplate,
                    agentJson: mediated.agentJson,
                    status: "done",
                  });
                  invalidateProjectCache(activeRoot, slug);
                  const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
                  broadcast("project.updated", { slug, area: "preview", ...(summary ? { summary } : {}) });
                  sendJson(res, 200, { ok: true, mode: "fast_preset", source, decision, result: fastRes, message: assistantMsg });
                  return;
                }
              }
            }
          }

          // Model-first planning & direct safe tool execution on fresh turns, card confirmations, concrete creative requests, or run_preset_recipe
          const needsInitialPlan = !detail?.plan && !(detail?.files?.preview?.length || detail?.files?.outputs?.length);
          const combinedGoal = conv.combinedGoal ||
            (detail?.state?.user_prompt && body.cardSelections
              ? `${detail.state.user_prompt} (${userPrompt})`
              : userPrompt);
          if (
            body.fromFreshTurn ||
            body.cardSelections ||
            decision.action === "run_preset_recipe" ||
            (needsInitialPlan && decision.action === "dispatch_agent")
          ) {
            const intake = buildModelIntake(combinedGoal);
            const plan = await planWithBrain({
              coeditRoot: activeRoot,
              bundleRoot: ENGINE_BUNDLE_ROOT,
              intake,
              instruction: decision.agent_brief || "",
              templateId: decision.templateId || detail?.brainState?.locked_preferences?.templateId || "",
              presetId: decision.presetId || detail?.brainState?.locked_preferences?.presetId || "",
              ...brainCfg,
              localLlm,
            });
            if (plan.ok) {
              await writeJsonAtomic(path.join(projDir, "intake.json"), intake);
              await writeJsonAtomic(path.join(projDir, "plan.json"), plan);

              const shouldTryDirectNow =
                isExpress || decision.action === "run_preset_recipe" || plan.route === "direct";
              if (shouldTryDirectNow && (isExpress || decision.action === "run_preset_recipe")) {
                const directRes = await runBrainToolChain({
                  coeditRoot: activeRoot,
                  bundleRoot: ENGINE_BUNDLE_ROOT,
                  slug,
                  userGoal: combinedGoal,
                  plannedCalls: plan.toolCalls || [],
                  detail,
                  brainConfig: brainCfg,
                  localLlm,
                  pythonBridge,
                  onStep: emitBrainStep,
                  onBeforeHeavyRender: () => localLlm.pauseForHeavyRender(),
                });
                if (directRes.ok) {
                  await appendProjectMessage(activeRoot, slug, {
                    role: "user",
                    content: userPrompt,
                    attachments: body.attachments || [],
                  });
                  await syncProjectMediaCounters(activeRoot, slug).catch(() => null);
                  const isPreviewOnly = String(directRes.outputRel || "").includes("/preview/");
                  await updateProjectJsonLocked(activeRoot, slug, (st) => ({
                    ...(st || {}),
                    brief_approved: true,
                    previews: isPreviewOnly ? [directRes.outputRel] : st?.previews || [],
                    outputs: isPreviewOnly ? st?.outputs || [] : [directRes.outputRel],
                    phase: isPreviewOnly ? "preview_pending" : directRes.qa?.passed ? "delivered" : "qa_pending",
                    qa_verified: !isPreviewOnly && Boolean(directRes.qa?.passed),
                    updated_at_ms: Date.now(),
                  })).catch(() => {});
                  const updatedDetail = await getProjectDetail(activeRoot, slug).catch(() => detail);
                  const mediated = await mediateAgentOutcome({
                    coeditRoot: activeRoot,
                    bundleRoot: ENGINE_BUNDLE_ROOT,
                    userGoal: combinedGoal,
                    status: "SUCCESS",
                    detail: updatedDetail,
                    brainConfig: brainCfg,
                    localLlm,
                  });
                  const assistantMsg = await appendProjectMessage(activeRoot, slug, {
                    role: "assistant",
                    content: mediated.summary,
                    nextChoices: mediated.nextChoices,
                    nextCard: mediated.nextCard || null,
                    brainReplyTemplate: mediated.replyTemplate,
                    agentJson: mediated.agentJson,
                    tools: (directRes.trace || []).map((t) => ({ name: t.tool, state: t.ok ? "done" : "error" })),
                    status: "done",
                  });
                  invalidateProjectCache(activeRoot, slug);
                  const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
                  broadcast("project.updated", { slug, area: isPreviewOnly ? "preview" : "outputs", ...(summary ? { summary } : {}) });
                  sendJson(res, 200, { ok: true, mode: "tool_direct", source, decision, plan, result: directRes, message: assistantMsg });
                  return;
                }
              }

              if ((body.fromFreshTurn || needsInitialPlan) && !isExpress && !body.skipPlan && decision.action !== "steer_agent") {
                await appendProjectMessage(activeRoot, slug, {
                  role: "user",
                  content: userPrompt,
                  attachments: body.attachments || [],
                });
                await maybePromoteGreetingTitle(combinedGoal);
                invalidateProjectCache(activeRoot, slug);
                const summary = await getProjectSummary(activeRoot, slug).catch(() => null);
                broadcast("project.updated", { slug, area: "plan", ...(summary ? { summary } : {}) });
                sendJson(res, 200, { ok: true, mode: "plan", source, decision, intake, plan });
                return;
              }
            }
          }

          // Dispatch cleanly to CLI agent using Brain's concise technical brief + inferred skills while keeping user chat bubble clean
          await maybePromoteGreetingTitle(combinedGoal);
          const lockedSummary =
            detail?.brainState?.locked_preferences && Object.keys(detail.brainState.locked_preferences).length
              ? `User preferences: ${JSON.stringify(detail.brainState.locked_preferences)}`
              : "";
          const ingestHint =
            Array.isArray(detail?.mediaManifest?.items) && detail.mediaManifest.items.length
              ? `Pre-processed assets ready in working/ingest/ (check working/ingest/media_manifest.json)`
              : "";
          const enrichedPrompt = [
            combinedGoal,
            "",
            `[CoEdit Brain 2.1 (${source}) · Workflow: ${decision.workflow}]`,
            `Brief: ${decision.agent_brief}`,
            lockedSummary,
            ingestHint,
            decision.skills?.length ? `Recommended skills: ${decision.skills.join(", ")}` : "",
            decision.tools?.length ? `Preferred tools: ${decision.tools.join(", ")}` : "",
          ]
            .filter(Boolean)
            .join("\n");

          const chatRes = await orchestrator.sendChatMessage({
            slug,
            prompt: userChatDisplay,
            agentPrompt: enrichedPrompt,
            turnKind: "build",
            driver: body.driver || "",
            model: body.model || "",
            effort: body.effort || "",
            attachments: rawAttachments,
            mode: body.mode === "steer" ? "steer" : "queue",
          });
          invalidateProjectCache(activeRoot, slug);
          broadcast("project.updated", { slug, area: "brain" });
          sendJson(res, chatRes.ok ? 200 : 400, { ok: chatRes.ok, mode: decision.action, source, decision, chat: chatRes });
          return;
        }

        if (req.method === "POST" && subRoute === "shell") {
          const body = await readJsonBody(req);
          const started = runProjectShellCommand({
            coeditRoot: activeRoot,
            slug,
            commandLine: body.command || "",
            onData: (ev) => broadcast("console.data", { slug, ...ev }),
          });
          sendJson(res, started.ok ? 200 : 400, { ok: started.ok, runId: started.runId, error: started.error });
          return;
        }

        if (req.method === "POST" && subRoute === "shell/stop") {
          const body = await readJsonBody(req);
          sendJson(res, 200, { ok: stopProjectShell(body.runId) });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: "route_not_found" });
    } catch (err) {
      const errCode = String(err?.code || "");
      const errMessage = String(err?.message || "internal_server_error");
      const status =
        errCode === "STATE_MUTEX_TIMEOUT"
          ? 503
          : errMessage === "payload_too_large"
          ? 413
          : errMessage === "invalid_json_body"
          ? 400
          : 500;
      if (res.headersSent) {
        try {
          res.end();
        } catch {}
        return;
      }
      if (status === 413) {
        res.setHeader("Connection", "close");
      }
      if (status >= 500) {
        try {
          console.error(`[coedit-engine] request failed ${req.method} ${req.url}:`, errMessage);
        } catch {}
      }
      sendJson(res, status, {
        ok: false,
        error: status >= 500 && errMessage !== "STATE_MUTEX_TIMEOUT" ? "internal_server_error" : errMessage,
      });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if (origin !== undefined && !isAllowedLocalOrigin(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    if (urlObj.pathname !== "/ws" || !isAuthorized(req, urlObj, { allowQueryToken: true })) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsClients.add(ws);
      ws.send(JSON.stringify({ event: "engine.connected", data: { coeditRoot: activeRoot }, ts: Date.now() }));
      ws.on("close", () => wsClients.delete(ws));
    });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  const resolvedMockBrainUrl = String(mockBrainUrl || process.env.COEDIT_BRAIN_MOCK_URL || "").trim();
  if (resolvedMockBrainUrl) {
    await localLlm.ensureStarted({ mockBaseUrl: resolvedMockBrainUrl }).catch(() => {});
  } else if (!process.env.COEDIT_ELECTRON_SMOKE && !process.env.COEDIT_DISABLE_AUTO_BRAIN_WARMUP && !process.env.NODE_TEST_CONTEXT) {
    const prof = readCoeditStateFiles(activeRoot).profile || {};
    const bm = normalizeBrainMode(prof.brainMode || "auto");
    const st = localLlm.getStatus({ includeModels: true });
    if (bm !== "gemini" && bm !== "cli_planner" && st.llamaServerAvailable && (st.models || []).length > 0) {
      localLlm.ensureStarted({ modelId: prof.localLlmModel || "" }).catch(() => {});
    }
  }

  return {
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}`,
    wsUrl: `ws://127.0.0.1:${actualPort}/ws?token=${encodeURIComponent(token)}`,
    getCoeditRoot: () => activeRoot,
    authorizeImportPaths,
    getPythonWorkerStats: () => pythonBridge.getStats(),
    async close() {
      watcher.close();
      stopAllProjectShells();
      localLlm.shutdown();
      orchestrator.shutdown();
      mediaIngest.shutdown();
      pythonBridge.shutdown();
      authorizedImportPaths.clear();
      await removeUiSessionMarker(activeRoot);
      for (const ws of wsClients) {
        try {
          ws.terminate();
        } catch {}
      }
      wsClients.clear();
      server.closeAllConnections?.();
      await Promise.race([
        new Promise((resolve) => server.close(resolve)),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    },
  };
}

// Standalone CLI launch (`node src/server.mjs --port 4310 --root ... --ui-dir ...`)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback = "") => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const port = Number(getArg("--port", "0")) || 0;
  const coeditRoot = getArg("--root", resolveCoeditRoot());
  const uiDir = getArg("--ui-dir", "");
  const token = process.env.COEDIT_ENGINE_TOKEN || crypto.randomBytes(24).toString("hex");
  const engine = await createCoeditEngine({ coeditRoot, port, token, uiDir });
  console.log(JSON.stringify({ ok: true, url: engine.url, wsUrl: engine.wsUrl, port: engine.port, token: engine.token }));
  const shutdown = async () => {
    await engine.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
