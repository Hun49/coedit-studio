import { CoEditClient } from "/sdk/coedit-client.mjs";
import {
  esc,
  icon,
  renderMarkdown,
  prettyJson,
  fmtBytes,
  relTime,
  fmtDuration,
  phaseInfo,
  phaseDotClass,
  friendlyAppName,
  appTierLabel,
  installHint,
  CONSENT_DEFS,
  toolSummary,
  attachKind,
  kindIcon,
  qaBadge,
} from "./ui.js";
import { createOnboarding } from "./onboarding.js";

const $ = (id) => document.getElementById(id);

function detectPlatform() {
  if (window.coeditDesktop?.platform) return window.coeditDesktop.platform;
  const probe = `${navigator.userAgentData?.platform || ""} ${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
  if (probe.includes("mac")) return "darwin";
  if (probe.includes("win")) return "win32";
  return "linux";
}

const KEY_PREFIX = () => (state.platform === "darwin" ? "⌘" : "Ctrl+");
const keyLabel = (key) => `${KEY_PREFIX()}${key}`;

const state = {
  client: null,
  platform: detectPlatform(),
  projects: [],
  activeSlug: null,
  activeProject: null,
  tooling: null,
  onboarding: null,
  pendingAttachments: [], // {name, bucket, kind, sizeBytes} | {rejected:true, name?, reason}
  busy: false,
  busyStartedAt: 0,
  busyStatus: "Working…",
  busyTimer: null,
  midWorkMode: "steer", // "steer" | "queue"
  streamingText: "",
  streamingTools: [],
  streamingCallouts: [],
  streamingThinking: null,
  pendingTweakGate: null,
  pendingStageFocus: false,
  calloutState: {}, // id -> 'allowed' | 'dismissed'
  liveRenderRaf: 0,
  liveRenderTimer: 0,
  liveMdCache: { blockTexts: [], tailText: "" },
  liveRenderCache: { calloutsKey: "", activityKey: "", eyebrowText: "", toolsStates: new Map() },
  refreshCtrl: {
    projectsPromise: null,
    projectsQueued: false,
    projectsTimer: 0,
    toolingPromise: null,
    toolingQueued: false,
    toolingTimer: 0,
    toolingEpoch: 0,
    detailPromise: null,
    detailQueued: false,
    detailTimer: 0,
    detailPreserveStreaming: true,
  },
  toolStartTimes: new Map(),
  errorNotice: "",
  intakeDraftAnswers: {},
  brainCardDraft: {},
  planEditOpen: false,
  dragDepth: 0,
  themeChoice: localStorage.getItem("coedit_theme") || "system",
  glassOn: localStorage.getItem("coedit_glass") !== "off",
  showThinking: localStorage.getItem("coedit_show_thinking") === "1",
  leftCollapsed: false,
  rightCollapsed: false,
  userToggledRight: false,
  skillQuery: "",
  openAppHint: null,
  disabledServers: (() => {
    try {
      return new Set(JSON.parse(localStorage.getItem("coedit_disabled_servers") || "[]"));
    } catch {
      return new Set();
    }
  })(),
  scrollFollow: true,
  palette: { open: false, active: 0 },
  consoleLines: [],
  onboardingCompleted: false,
  cliCatalog: null,
  cliCatalogLoading: false,
  enginePopOpen: false,
  sendInFlight: false,
  updateStatus: null,
  updateCheckBusy: false,
  updateDownloadBusy: false,
  studioSyncBusy: false,
  updateBannerDismissedKey: localStorage.getItem("coedit_dismissed_update_key") || "",
  themeMedia: window.matchMedia("(prefers-color-scheme: dark)"),
  narrowMedia: window.matchMedia("(max-width: 1279px)"),
};

/* ==========================================================================
   Icons on static chrome
   ========================================================================== */

function injectChromeIcons() {
  const setIcon = (id, name, size = 16) => {
    const node = $(id);
    if (node) node.innerHTML = icon(name, size);
  };
  setIcon("railNewBtn", "plus", 18);
  setIcon("railSearchBtn", "search", 18);
  setIcon("settingsIco", "settings", 15);
  setIcon("attachBtn", "plus", 16);
  setIcon("sendBtn", "arrow-up", 16);
  setIcon("consoleIco", "terminal", 13);
  setIcon("thinkingIco", "cpu", 14);
  setIcon("engineConfigChev", "chevron-down", 12);
  setIcon("refreshCliModelsBtn", "refresh", 14);
  const searchIcon = $("searchRowBtn")?.querySelector(".search-icon");
  if (searchIcon) searchIcon.innerHTML = icon("search", 15);
  const paletteIcon = $("paletteInput")?.parentElement?.querySelector(".search-icon");
  if (paletteIcon) paletteIcon.innerHTML = icon("search", 15);
  document.querySelectorAll("[data-ico]").forEach((node) => {
    node.innerHTML = icon(node.dataset.ico, 16);
  });
}

function applyPlatformShortcuts() {
  const prefix = KEY_PREFIX();
  document.querySelectorAll("kbd[data-kbd]").forEach((k) => {
    const raw = k.dataset.kbd || "";
    k.textContent = `${prefix}${raw.toUpperCase()}`;
  });
  document.querySelectorAll("[title]").forEach((node) => {
    if (node.title?.includes("⌘")) node.title = node.title.replaceAll("⌘", prefix);
  });
  applyThinkingButton();
}

function applyThinkingButton() {
  const btn = $("thinkingToggleBtn");
  if (!btn) return;
  btn.setAttribute("aria-pressed", String(state.showThinking));
  btn.title = `${state.showThinking ? "Hide" : "Show"} thinking (${keyLabel("O")})`;
}

function toggleThinking(force) {
  state.showThinking = typeof force === "boolean" ? force : !state.showThinking;
  localStorage.setItem("coedit_show_thinking", state.showThinking ? "1" : "0");
  applyThinkingButton();
  renderActiveStage();
}

/* ==========================================================================
   Theme (System default → Light / Dark override) & glass toggle
   ========================================================================== */

function resolveTheme(choice = state.themeChoice) {
  if (choice === "light" || choice === "dark") return choice;
  return state.themeMedia.matches ? "dark" : "light";
}

function applyTheme() {
  const resolved = resolveTheme();
  document.documentElement.dataset.theme = resolved;
  const seg = $("themeSegmented");
  if (seg) {
    seg.querySelectorAll("[data-theme-choice]").forEach((b) => {
      const active = b.dataset.themeChoice === state.themeChoice;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", String(active));
    });
  }
  const hint = $("themeHint");
  if (hint) {
    if (state.themeChoice === "system") {
      hint.textContent = `Following your operating system (currently ${resolved}).`;
    } else {
      hint.textContent = `Always ${state.themeChoice}.`;
    }
  }
}

function setThemeChoice(choice) {
  state.themeChoice = choice;
  localStorage.setItem("coedit_theme", choice);
  applyTheme();
}

function applyGlass() {
  document.documentElement.dataset.glass = state.glassOn ? "on" : "off";
  const cb = $("glassToggle");
  if (cb) cb.checked = state.glassOn;
}

/* ==========================================================================
   Panels (collapse / auto-dock / resizer)
   ========================================================================== */

function applyLayoutClasses() {
  $("app").classList.toggle("left-collapsed", state.leftCollapsed);
  $("app").classList.toggle("right-collapsed", state.rightCollapsed);
  const leftBtn = $("toggleLeftBtn");
  if (leftBtn) {
    leftBtn.innerHTML = icon(state.leftCollapsed ? "panel-left-open" : "panel-left", 16);
    const label = state.leftCollapsed ? "Expand sidebar" : "Collapse sidebar";
    leftBtn.setAttribute("aria-label", label);
    leftBtn.title = `${label} (${keyLabel("B")})`;
  }
  const rightBtn = $("toggleRightBtn");
  if (rightBtn) {
    rightBtn.innerHTML = icon(state.rightCollapsed ? "panel-right-open" : "panel-right", 16);
    const label = state.rightCollapsed ? "Show Studio panel" : "Hide Studio panel";
    rightBtn.setAttribute("aria-label", label);
    rightBtn.title = `${label} (${keyLabel("\\")})`;
    rightBtn.setAttribute("aria-pressed", String(!state.rightCollapsed));
  }
}

function toggleLeft(force) {
  state.leftCollapsed = typeof force === "boolean" ? force : !state.leftCollapsed;
  applyLayoutClasses();
}

function toggleRight(force) {
  state.rightCollapsed = typeof force === "boolean" ? force : !state.rightCollapsed;
  state.userToggledRight = true;
  applyLayoutClasses();
}

function applyStudioWidth(width) {
  const w = Math.max(300, Math.min(380, Math.round(width)));
  document.documentElement.style.setProperty("--studio-w", `${w}px`);
  return w;
}

function wireResizer() {
  const resizer = $("studioResizer");
  let startX = 0;
  let startW = 320;
  let dragging = false;
  resizer.addEventListener("pointerdown", (ev) => {
    if (state.rightCollapsed) return;
    dragging = true;
    startX = ev.clientX;
    startW = $("rightPanel").getBoundingClientRect().width || 320;
    resizer.setPointerCapture?.(ev.pointerId);
    document.body.style.userSelect = "none";
  });
  resizer.addEventListener("pointermove", (ev) => {
    if (!dragging) return;
    applyStudioWidth(startW + (startX - ev.clientX));
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.userSelect = "";
    const w = applyStudioWidth(parseFloat(getComputedStyle($("rightPanel")).width) || 320);
    localStorage.setItem("coedit_studio_w", String(w));
  };
  resizer.addEventListener("pointerup", end);
  resizer.addEventListener("pointercancel", end);
  const saved = Number(localStorage.getItem("coedit_studio_w"));
  if (saved >= 300 && saved <= 380) applyStudioWidth(saved);
}

/* ==========================================================================
   Sidebar projects + rail
   ========================================================================== */

function shortPhase(phase) {
  return String(phase || "intake").replaceAll("_pending", "").replaceAll("_", " ");
}

function renderSidebarProjects() {
  const listEl = $("projectList");
  if (!state.projects.length) {
    listEl.innerHTML = `<div class="empty-projects">
      <p class="muted-line" style="margin:0">No projects yet. Start one or drop media anywhere.</p>
      <button type="button" class="btn btn-ghost btn-sm" id="emptyStartBtn">New project</button>
    </div>`;
    $("emptyStartBtn")?.addEventListener("click", () => {
      startNewProject();
      $("promptInput").focus();
    });
    renderRailProjects();
    return;
  }
  const active = state.projects.filter((p) => p.phase !== "delivered");
  const delivered = state.projects.filter((p) => p.phase === "delivered");
  const group = (label, items) => {
    if (!items.length) return "";
    return (
      `<div class="list-group-label">${label}</div>` +
      items
        .map((p) => {
          const title = p.title || p.slug;
          return `<button type="button" class="project-row${p.slug === state.activeSlug ? " selected" : ""}" data-slug="${esc(p.slug)}" title="${esc(title)}">
            <span class="project-row-name">${esc(title)}</span>
            <span class="project-row-phase">${esc(shortPhase(p.phase))}</span>
          </button>`;
        })
        .join("")
    );
  };
  listEl.innerHTML = group("ACTIVE", active) + group("DELIVERED", delivered);
}

function renderRailProjects() {
  const host = $("railProjects");
  if (!host) return;
  const items = state.projects.slice(0, 12);
  host.innerHTML = items
    .map((p) => {
      const title = p.title || p.slug;
      return `<button type="button" class="rail-proj${p.slug === state.activeSlug ? " selected" : ""}" data-rail-slug="${esc(p.slug)}" title="${esc(title)}">
        ${icon("message", 17)}
      </button>`;
    })
    .join("");
}

/* ==========================================================================
   Refresh data (single-flight + coalesced scheduling)
   ========================================================================== */

async function refreshProjects() {
  if (!state.client) return;
  const rc = state.refreshCtrl;
  if (rc.projectsPromise) {
    rc.projectsQueued = true;
    return rc.projectsPromise;
  }
  rc.projectsPromise = (async () => {
    try {
      const res = await state.client.listProjects();
      state.projects = res.projects || [];
    } catch (err) {
      console.error("listProjects failed", err);
    }
    renderSidebarProjects();
    renderRailProjects();
  })().finally(() => {
    rc.projectsPromise = null;
    if (rc.projectsQueued) {
      rc.projectsQueued = false;
      scheduleProjectsRefresh(20);
    }
  });
  return rc.projectsPromise;
}

function scheduleProjectsRefresh(delayMs = 90) {
  const rc = state.refreshCtrl;
  if (rc.projectsTimer) return;
  rc.projectsTimer = setTimeout(() => {
    rc.projectsTimer = 0;
    refreshProjects();
  }, delayMs);
}

async function refreshTooling() {
  if (!state.client) return false;
  const rc = state.refreshCtrl;
  if (rc.toolingPromise) {
    rc.toolingQueued = true;
    return rc.toolingPromise;
  }
  const reqEpoch = ++rc.toolingEpoch;
  rc.toolingPromise = (async () => {
    let ok = true;
    try {
      const nextTooling = await state.client.getTooling();
      if (reqEpoch !== rc.toolingEpoch) {
        rc.toolingQueued = true;
        return false;
      }
      state.tooling = nextTooling;
      if (Array.isArray(state.tooling?.disabledServers)) {
        state.disabledServers = new Set(state.tooling.disabledServers);
        try {
          localStorage.setItem("coedit_disabled_servers", JSON.stringify([...state.disabledServers]));
        } catch {}
      }
      if (state.tooling?.profile?.cliAgent) {
        const sel = $("cliDriverSelect");
        if (sel && Array.from(sel.options).some((o) => o.value === state.tooling.profile.cliAgent)) {
          sel.value = state.tooling.profile.cliAgent;
        }
      }
      const speedSel = $("speedProfileSelect");
      if (speedSel) {
        speedSel.value = state.tooling?.profile?.speedProfile === "express" ? "express" : "guided";
      }
      const brainSel = $("brainModeSelect");
      const brainBadge = $("brainModeBadge");
      const rawBm = String(state.tooling?.profile?.brainMode || "auto").toLowerCase();
      const bm = ["auto", "local_llm", "gemini", "cli_planner"].includes(rawBm) ? rawBm : "auto";
      if (brainSel) brainSel.value = bm;
      const b2 = state.tooling?.brain2 || null;
      const hasGemini = Boolean(state.tooling?.providers?.GEMINI_API_KEY);
      const hasAnyBrainModel = Boolean(b2?.running || b2?.models?.length || (state.tooling?.profile?.brainUseOllama && b2?.ollamaDetected) || hasGemini);
      if (brainBadge) {
        brainBadge.textContent =
          bm === "local_llm"
            ? "LOCAL"
            : bm === "gemini"
            ? "GEMINI"
            : bm === "cli_planner"
            ? "CLI"
            : "AUTO";
        brainBadge.className = `consent-status ${
          bm === "gemini"
            ? hasGemini
              ? "on"
              : "off"
            : bm === "local_llm"
            ? b2?.running || b2?.models?.length || b2?.ollamaDetected
              ? "on"
              : "off"
            : bm === "cli_planner"
            ? "on"
            : hasAnyBrainModel
            ? "on"
            : "off"
        }`;
      }
      const brainLocalMeta = $("brainLocalMeta");
      const brainToggleBtn = $("brainLocalToggleBtn");
      if (brainLocalMeta && b2) {
        const models = b2.models || [];
        if (b2.running) {
          const activeModel = models.find((m) => m.id === b2.activeModelId);
          brainLocalMeta.textContent = `Running ${b2.activeModelId || "Brain 2.1"}${activeModel?.sizeMb ? ` (${activeModel.sizeMb} MB)` : ""} on 127.0.0.1`;
        } else if (models.length) {
          brainLocalMeta.textContent = `Ready locally: ${models[0].name} (${models[0].sizeMb} MB) · auto-starts when needed`;
        } else if (b2.ollamaDetected) {
          brainLocalMeta.textContent = `Local Ollama detected (${(b2.ollamaModels || []).slice(0, 2).join(", ") || "ready"})`;
        } else {
          brainLocalMeta.textContent = b2.llamaServerAvailable
            ? "llama-server ready — place Brain 2.1 GGUF in ~/.coedit/tools/models/ to run Brain on-device."
            : hasGemini
            ? "No local Brain 2.1 GGUF found — using Gemini Flash for Brain reasoning."
            : "No local Brain 2.1 GGUF loaded — prompts pass directly to your CLI agent unless Gemini key or GGUF is added.";
        }
        if (brainToggleBtn) {
          if (b2.running || models.length > 0) {
            brainToggleBtn.hidden = false;
            brainToggleBtn.textContent = b2.running ? "Stop Brain" : "Start Brain";
            brainToggleBtn.dataset.brainAction = b2.running ? "stop" : "start";
            brainToggleBtn.dataset.modelId = models[0]?.id || b2.activeModelId || "";
          } else {
            brainToggleBtn.hidden = true;
          }
        }
      }
      renderEngineConfig();
      const wp = state.tooling?.coeditRoot || state.tooling?.profile?.coeditRoot;
      if (wp) $("workspacePath").textContent = wp;
    } catch (err) {
      ok = false;
      console.error("tooling failed", err);
    }
    renderToolingPanel();
    renderReadinessRail();
    return ok;
  })().finally(() => {
    rc.toolingPromise = null;
    if (rc.toolingQueued) {
      rc.toolingQueued = false;
      scheduleToolingRefresh(20);
    }
  });
  return rc.toolingPromise;
}

function scheduleToolingRefresh(delayMs = 90) {
  const rc = state.refreshCtrl;
  if (rc.toolingTimer) return;
  rc.toolingTimer = setTimeout(() => {
    rc.toolingTimer = 0;
    refreshTooling();
  }, delayMs);
}

function activeCliDriver() {
  return $("cliDriverSelect")?.value || state.tooling?.profile?.cliAgent || "agy";
}

function getDriverCliSettings(driverId = activeCliDriver()) {
  const map = state.tooling?.profile?.cliSettings;
  const cfg = map && typeof map === "object" ? map[String(driverId || "").toLowerCase()] : null;
  return cfg && typeof cfg === "object" ? cfg : {};
}

function setEnginePopOpen(open) {
  state.enginePopOpen = Boolean(open);
  const pop = $("engineConfigPop");
  const btn = $("engineConfigBtn");
  if (pop) pop.classList.toggle("hidden", !state.enginePopOpen);
  if (btn) btn.setAttribute("aria-expanded", String(state.enginePopOpen));
  if (state.enginePopOpen) {
    renderEngineConfig();
    if (!state.cliCatalog?.drivers?.[activeCliDriver()] && !state.cliCatalogLoading) {
      refreshCliModels({ driver: activeCliDriver() }).catch(() => {});
    }
  }
}

async function refreshCliModels({ driver = "", force = false } = {}) {
  if (!state.client) return;
  state.cliCatalogLoading = true;
  renderEngineConfig();
  try {
    const res = await state.client.getCliModels({ driver, refresh: force });
    state.cliCatalog = {
      ...(state.cliCatalog || {}),
      drivers: {
        ...(state.cliCatalog?.drivers || {}),
        ...(res?.drivers || {}),
      },
      scannedAtMs: res?.scannedAtMs || Date.now(),
    };
  } catch (err) {
    if (force) showToast("warning", err?.message || "Could not refresh CLI models.");
  } finally {
    state.cliCatalogLoading = false;
    renderEngineConfig();
  }
}

async function updateActiveDriverSettings(patch) {
  if (!state.client) return;
  const driverId = activeCliDriver();
  if (!state.tooling) state.tooling = { profile: {} };
  if (!state.tooling.profile) state.tooling.profile = {};
  const prevMap = state.tooling.profile.cliSettings || {};
  const prevCfg = prevMap[driverId] || {};
  const optimistic = { ...prevCfg, ...patch };
  state.tooling.profile.cliSettings = { ...prevMap, [driverId]: optimistic };
  renderEngineConfig();
  try {
    const res = await state.client.updateProfile({ cliSettings: { [driverId]: patch } });
    if (res?.profile) state.tooling.profile = res.profile;
    renderEngineConfig();
  } catch (err) {
    state.tooling.profile.cliSettings = { ...prevMap, [driverId]: prevCfg };
    renderEngineConfig();
    showToast("danger", err?.message || "Could not save model/effort setting.");
  }
}

function formatEffortLabel(val) {
  const v = String(val || "").toLowerCase();
  if (!v || v === "default") return "Default";
  if (v === "auto") return "Auto";
  if (v === "xhigh") return "XHigh";
  return v.charAt(0).toUpperCase() + v.slice(1);
}

function renderEngineConfig() {
  const driverId = activeCliDriver();
  const info = state.cliCatalog?.drivers?.[driverId] || null;
  const cfg = getDriverCliSettings(driverId);

  const summaryEl = $("engineConfigSummary");
  const btnEl = $("engineConfigBtn");
  const modelId = String(cfg.model || "").trim();
  const effortVal = String(cfg.effort || "").trim().toLowerCase();
  const shortModel = modelId ? modelId.split("/").pop() : driverId === "agy" ? "Model · auto" : "Default model";
  const hasEffort = Boolean(effortVal && effortVal !== "default" && effortVal !== "auto");
  const summaryText = hasEffort ? (modelId ? `${shortModel} · ${effortVal}` : `Effort · ${effortVal}`) : shortModel;
  if (summaryEl) summaryEl.textContent = summaryText;
  if (btnEl) {
    btnEl.title = `${driverId}${modelId ? ` · ${modelId}` : ""}${hasEffort ? ` (effort: ${effortVal})` : ""} — click to pick provider, model & effort`;
  }

  // Update option availability hint subtly without altering value
  const driverSel = $("cliDriverSelect");
  if (driverSel && state.tooling?.cliAgents) {
    const agentById = new Map(state.tooling.cliAgents.map((a) => [a.id, a]));
    for (const opt of Array.from(driverSel.options)) {
      const a = agentById.get(opt.value);
      opt.textContent = a && !a.installed ? `${opt.value} (missing)` : opt.value;
    }
  }

  const titleEl = $("enginePopTitle");
  const metaEl = $("enginePopMeta");
  const provField = $("cliProviderField");
  const provSel = $("cliProviderSelect");
  const modelSel = $("cliModelSelect");
  const customInput = $("cliCustomModelInput");
  const effortField = $("cliEffortField");
  const effortSel = $("cliEffortSelect");
  const effortHint = $("cliEffortHint");
  const refreshBtn = $("refreshCliModelsBtn");

  if (refreshBtn) refreshBtn.disabled = Boolean(state.cliCatalogLoading);
  if (titleEl) titleEl.textContent = `${driverId.toUpperCase()} MODEL & EFFORT`;

  const providers = Array.isArray(info?.providers) ? info.providers : [];
  const allModels = Array.isArray(info?.models) ? info.models : [];
  const showProvider = Boolean(info?.supportsProvider || providers.length > 1 || driverId === "opencode");
  const inferredProvider = showProvider && modelId.includes("/") ? modelId.split("/")[0] : "";
  const activeProvider = showProvider ? cfg.provider || inferredProvider || "" : "";

  if (metaEl) {
    if (state.cliCatalogLoading && !info) {
      metaEl.textContent = "Scanning installed CLI models…";
    } else if (info && !info.installed) {
      metaEl.textContent = `${driverId} binary was not found on this device — you can still enter a model ID below.`;
    } else if (info?.error && allModels.length === 0) {
      metaEl.textContent = info.error;
    } else if (allModels.length > 0) {
      metaEl.textContent = `${allModels.length} model${allModels.length === 1 ? "" : "s"}${
        providers.length > 1 ? ` across ${providers.length} providers` : ""
      }`;
    } else {
      metaEl.textContent = "Uses CLI default unless a model is set below.";
    }
  }

  if (provField && provSel) {
    provField.classList.toggle("hidden", !showProvider);
    if (showProvider) {
      const provOpts = [
        `<option value="">All providers (${allModels.length})</option>`,
        ...providers.map((p) => `<option value="${esc(p.id)}">${esc(p.label)} (${p.count})</option>`),
      ];
      if (activeProvider && !providers.some((p) => p.id === activeProvider)) {
        provOpts.push(`<option value="${esc(activeProvider)}">${esc(activeProvider)}</option>`);
      }
      provSel.innerHTML = provOpts.join("");
      provSel.value = activeProvider;
    }
  }

  if (modelSel) {
    const filtered = activeProvider ? allModels.filter((m) => m.provider === activeProvider) : allModels;
    let modelHtml = `<option value="">Default (CLI config)</option>`;
    if (!activeProvider && showProvider && providers.length > 1) {
      const grouped = new Map();
      for (const m of filtered) {
        if (!grouped.has(m.provider)) grouped.set(m.provider, []);
        grouped.get(m.provider).push(m);
      }
      for (const p of providers) {
        const list = grouped.get(p.id) || [];
        if (!list.length) continue;
        modelHtml += `<optgroup label="${esc(p.label)}">${list
          .map((m) => `<option value="${esc(m.id)}">${esc(m.label || m.modelId || m.id)}</option>`)
          .join("")}</optgroup>`;
      }
    } else {
      modelHtml += filtered
        .map((m) => `<option value="${esc(m.id)}">${esc(m.label && m.label !== m.id ? `${m.label} (${m.modelId || m.id})` : m.id)}</option>`)
        .join("");
    }
    if (modelId && !filtered.some((m) => m.id === modelId)) {
      modelHtml += `<option value="${esc(modelId)}">${esc(modelId)} (custom)</option>`;
    }
    modelSel.innerHTML = modelHtml;
    modelSel.value = modelId;
  }

  if (customInput && document.activeElement !== customInput) {
    customInput.value = modelId;
    customInput.placeholder =
      driverId === "opencode"
        ? "e.g. opencode-go/kimi-k3.1-pro"
        : driverId === "agy"
        ? "e.g. gemini-4-hydrogen-high"
        : "Custom model ID";
  }

  if (effortField && effortSel) {
    const modelMeta = allModels.find((m) => m.id === modelId);
    const supportsEffort = info ? info.supportsEffort !== false : driverId !== "gemini";
    const effortMode = info?.effortMode || (driverId === "opencode" ? "variant" : "");
    const variantNeedsModel = effortMode === "variant" && !modelId;

    if (!supportsEffort) {
      effortSel.disabled = true;
      effortSel.innerHTML = `<option value="">Not supported by CLI</option>`;
      if (effortHint) effortHint.textContent = `${driverId} does not expose a separate reasoning effort flag.`;
    } else if (variantNeedsModel) {
      effortSel.disabled = true;
      effortSel.innerHTML = `<option value="">Pick a model first</option>`;
      if (effortHint) effortHint.textContent = "OpenCode passes effort via provider/model#variant when a model is selected.";
    } else {
      effortSel.disabled = false;
      const list =
        modelMeta?.efforts?.length
          ? modelMeta.efforts
          : info?.efforts?.length
          ? info.efforts
          : driverId === "agy"
          ? ["auto", "none", "low", "medium", "high", "xhigh", "max"]
          : ["default", "low", "medium", "high", "xhigh", "max"];
      const normalizedCur = effortVal || (list[0] || "");
      const opts = list.includes(normalizedCur) ? list : [normalizedCur, ...list];
      effortSel.innerHTML = opts.map((e) => `<option value="${esc(e)}">${esc(formatEffortLabel(e))}</option>`).join("");
      effortSel.value = opts.includes(normalizedCur) ? normalizedCur : list[0] || "";
      if (effortHint) {
        effortHint.textContent =
          info?.effortMode === "variant" && modelId
            ? `Passed as -m ${modelId}${hasEffort ? `#${effortVal}` : ""}`
            : driverId === "agy"
            ? "Passed as --effort when non-auto."
            : "";
      }
    }
  }
}

async function refreshActiveDetail({ preserveStreaming = true } = {}) {
  const slug = state.activeSlug;
  if (!slug || !state.client) return;
  const rc = state.refreshCtrl;
  if (rc.detailPromise) {
    rc.detailQueued = true;
    if (!preserveStreaming) rc.detailPreserveStreaming = false;
    return rc.detailPromise;
  }
  rc.detailPromise = (async () => {
    try {
      const detail = await state.client.getProject(slug);
      if (state.activeSlug !== slug) return;
      state.activeProject = detail.project;
      if (!state.busy) state.busy = Boolean(detail.session?.running);
      updateBusyUI();
      if (!preserveStreaming) {
        state.streamingText = "";
        state.streamingTools = [];
      }
      renderActiveStage();
    } catch (err) {
      console.error("getProject failed", err);
    }
  })().finally(() => {
    rc.detailPromise = null;
    if (rc.detailQueued) {
      const keep = rc.detailPreserveStreaming;
      rc.detailQueued = false;
      rc.detailPreserveStreaming = true;
      scheduleActiveDetailRefresh({ preserveStreaming: keep, delayMs: 20 });
    }
  });
  return rc.detailPromise;
}

function scheduleActiveDetailRefresh({ preserveStreaming = true, delayMs = 90 } = {}) {
  const rc = state.refreshCtrl;
  if (!preserveStreaming) rc.detailPreserveStreaming = false;
  if (rc.detailTimer) return;
  rc.detailTimer = setTimeout(() => {
    rc.detailTimer = 0;
    const keep = rc.detailPreserveStreaming;
    rc.detailPreserveStreaming = true;
    refreshActiveDetail({ preserveStreaming: keep });
  }, delayMs);
}

/* ==========================================================================
   Project selection / new project
   ========================================================================== */

async function selectProject(slug) {
  if (!slug) return;
  const prevSlug = state.activeSlug;
  const prevProject = state.activeProject;
  const prevBusy = state.busy;
  state.activeSlug = slug;
  state.activeProject = null;
  for (const entry of state.pendingAttachments) revokeAttachment(entry);
  state.pendingAttachments = [];
  state.errorNotice = "";
  state.streamingText = "";
  state.streamingTools = [];
  state.streamingCallouts = [];
  state.pendingTweakGate = null;
  state.calloutState = {};
  state.toolStartTimes.clear();
  resetLiveStreamCaches();
  state.scrollFollow = true;
  state.busy = false;
  updateBusyUI();
  renderPendingAttachments();
  renderSidebarProjects();
  renderRailProjects();
  if ($("messageList")) $("messageList").innerHTML = "";
  if ($("fileRibbon")) $("fileRibbon").innerHTML = "";
  renderActiveStage(true);
  const activeDriver = $("cliDriverSelect")?.value || "";
  if (activeDriver === "agy") {
    state.client.prewarmProject(slug, "agy").catch(() => {});
  }
  try {
    const detail = await state.client.getProject(slug);
    if (state.activeSlug !== slug) return;
    state.activeProject = detail.project;
    state.busy = Boolean(detail.session?.running);
    if (state.busy && !state.busyStartedAt) state.busyStartedAt = Date.now();
    updateBusyUI();
    renderActiveStage(true);
    if (!document.querySelector("dialog[open]") && (!document.activeElement || document.activeElement === document.body)) {
      $("promptInput")?.focus();
    }
  } catch (err) {
    if (state.activeSlug === slug) {
      state.activeSlug = prevSlug;
      state.activeProject = prevProject;
      state.busy = prevBusy;
      updateBusyUI();
      renderSidebarProjects();
      renderRailProjects();
      renderActiveStage(true);
    }
    showToast("danger", err?.message || "Could not open that project.");
  }
}

function startNewProject() {
  const wasInProject = Boolean(state.activeSlug);
  state.activeSlug = null;
  state.activeProject = null;
  for (const entry of state.pendingAttachments) revokeAttachment(entry);
  state.pendingAttachments = [];
  if (wasInProject) {
    const inp = $("promptInput");
    if (inp) {
      inp.value = "";
      autoGrowInput();
    }
  }
  state.streamingText = "";
  state.streamingTools = [];
  state.streamingCallouts = [];
  state.pendingTweakGate = null;
  state.errorNotice = "";
  resetLiveStreamCaches();
  state.busy = false;
  state.busyStartedAt = 0;
  state.scrollFollow = true;
  stopBusyTicker();
  updateBusyUI();
  renderPendingAttachments();
  renderSidebarProjects();
  renderRailProjects();
  if ($("messageList")) $("messageList").innerHTML = "";
  if ($("fileRibbon")) $("fileRibbon").innerHTML = "";
  renderActiveStage();
  const wm = $("coeditWordmark");
  wm.classList.remove("wordmark-rise");
  void wm.offsetWidth;
  wm.classList.add("wordmark-rise");
  $("promptInput").focus();
}

/* ==========================================================================
   Rendering the active stage
   ========================================================================== */

function briefFieldValueHtml(value) {
  if (Array.isArray(value)) {
    return `<ul>${value.map((v) => `<li>${esc(typeof v === "string" ? v : JSON.stringify(v))}</li>`).join("")}</ul>`;
  }
  if (value && typeof value === "object") {
    return `<pre style="margin:0;font-family:var(--font-mono);font-size:11px;line-height:17px;white-space:pre-wrap">${esc(JSON.stringify(value, null, 2))}</pre>`;
  }
  const str = String(value ?? "");
  return str
    .split(/\n{2,}/)
    .map((para) => `<p>${esc(para).replaceAll("\n", "<br>")}</p>`)
    .join("");
}

const BRIEF_FIELD_ORDER = ["platform", "mood_and_look", "story_flow", "sound_and_text", "finishing"];

function prettyFieldLabel(key) {
  return String(key).replaceAll("_", " ");
}

function briefGateHtml(proj) {
  const brief = proj.brief || {};
  const plain = brief.plain_english_brief || {};
  const title = plain.title || proj.title || "Creative brief";
  const keys = [
    ...BRIEF_FIELD_ORDER.filter((k) => plain[k] !== undefined && k !== "title"),
    ...Object.keys(plain).filter((k) => k !== "title" && !BRIEF_FIELD_ORDER.includes(k)),
  ];
  const rows = keys
    .map(
      (k) => `<dt>${esc(prettyFieldLabel(k))}</dt><dd>${briefFieldValueHtml(plain[k])}</dd>`
    )
    .join("");
  const tech = brief.technical_spec ? JSON.stringify(brief.technical_spec, null, 2) : "";
  const caps = Array.isArray(brief.required_capabilities) ? brief.required_capabilities : [];

  return `<section class="gate-card" data-gate="brief" role="region" aria-label="Creative brief approval">
    <div class="gate-head">
      <span class="gate-eyebrow">${icon("info", 14)} YOUR CALL · CREATIVE BRIEF</span>
      <span class="gate-ts">${esc(relTime(brief.updated_at_ms))}</span>
    </div>
    <h3 class="gate-title">${esc(title)}</h3>
    <p class="gate-sub">Nothing renders until you say yes. Check the feeling and the flow — change anything that's off.</p>
    <dl class="brief-grid">${rows || `<dt>Brief</dt><dd>No details recorded yet.</dd>`}</dl>
    ${
      tech || caps.length
        ? `<details class="brief-extra">
      <summary>${icon("chevron-right", 12)} Technical details (handled for you)</summary>
      <div class="brief-extra-grid">
        ${caps.length ? `<div class="tool-body-group"><div class="tool-section-label">Required capabilities</div>${esc(caps.join(", "))}</div>` : ""}
        ${tech ? `<div class="tool-body-group"><div class="tool-section-label">Technical spec</div><pre style="margin:0;white-space:pre-wrap">${esc(tech)}</pre></div>` : ""}
      </div>
    </details>`
        : ""
    }
    <div class="gate-foot">
      <span class="gate-ts">CoEdit waits here</span>
      <div class="gate-foot-right">
        <button type="button" class="btn btn-ghost btn-sm" data-gate-changes="brief_approved">Talk &amp; change…</button>
        <button type="button" class="btn btn-primary btn-sm" data-gate-approve="brief_approved">Yes, start!</button>
      </div>
    </div>
  </section>`;
}

function lockedBriefCardHtml(proj) {
  const brief = proj.brief || {};
  const plain = brief.plain_english_brief || {};
  if (!plain || Object.keys(plain).length === 0) return "";
  const title = plain.title || proj.title || "Creative brief";
  const keys = Object.keys(plain).filter((k) => k !== "title");
  const rows = keys
    .map((k) => `<dt>${esc(prettyFieldLabel(k))}</dt><dd>${briefFieldValueHtml(plain[k])}</dd>`)
    .join("");
  return `<section class="gate-card approved" role="region" aria-label="Approved creative brief">
    <div class="gate-head">
      <span class="gate-eyebrow">${icon("check", 14)} APPROVED · CREATIVE BRIEF</span>
      <span class="gate-ts">${esc(relTime(brief.updated_at_ms))}</span>
    </div>
    <h3 class="gate-title">${esc(title)}</h3>
    <details class="brief-extra">
      <summary>${icon("chevron-right", 12)} View approved brief</summary>
      <dl class="brief-grid" style="margin-top:10px">${rows}</dl>
    </details>
  </section>`;
}

function mediaCardHtml(proj, file, { actions = false } = {}) {
  const url = state.client.mediaUrl(proj.slug, file.bucket, file.name);
  const kind = file.kind || attachKind(file);
  let media = "";
  let portrait = false;
  if (kind === "video") {
    media = `<div class="media-card-media"><video src="${esc(url)}" controls preload="metadata" playsinline></video></div>`;
  } else if (kind === "image") {
    media = `<div class="media-card-media"><img src="${esc(url)}" alt="${esc(file.name)}" loading="lazy" /></div>`;
  } else if (kind === "audio") {
    media = `<div class="media-card-media audio"><audio src="${esc(url)}" controls preload="metadata"></audio></div>`;
  } else {
    media = `<div class="media-card-media" style="min-height:88px;color:var(--text-tertiary)">${icon(kindIcon(kind), 22)}</div>`;
  }
  return `<div class="media-card${portrait ? " portrait" : ""}">
    ${media}
    <div class="media-card-foot">
      <span class="media-card-name" title="${esc(file.name)}">${esc(file.name)}</span>
      ${actions && window.coeditDesktop?.revealInFolder ? `<button type="button" class="link-btn" data-reveal-path="${esc(file.path || "")}">Show in folder</button>` : ""}
    </div>
  </div>`;
}

function previewGateHtml(proj) {
  const previews = proj.files?.preview || [];
  if (!previews.length) return "";
  const approved = Boolean(proj.state?.midway_preview_approved);
  const relPaths = previews.map((p) => p.relPath || `${p.bucket}/${p.name}`);
  if (approved && !(proj.files?.outputs || []).length) {
    return `<section class="gate-card approved" role="region" aria-label="Approved preview">
      <div class="gate-head">
        <span class="gate-eyebrow">${icon("check", 14)} PREVIEW APPROVED</span>
        <span class="gate-ts">rendering next</span>
      </div>
      <h3 class="gate-title">Preview approved.</h3>
      <div class="preview-grid">${previews.slice(0, 4).map((f) => mediaCardHtml(proj, f)).join("")}</div>
      <div class="gate-locked">${icon("check", 14)} Final render can proceed.</div>
    </section>`;
  }
  if (approved) return "";
  return `<section class="gate-card" data-gate="preview" role="region" aria-label="Mid-way preview approval">
    <div class="gate-head">
      <span class="gate-eyebrow">${icon("info", 14)} YOUR CALL · MID-WAY PREVIEW</span>
      <span class="gate-ts">first pass</span>
    </div>
    <h3 class="gate-title">Here's the first pass.</h3>
    <p class="gate-sub">Look it over before CoEdit spends time on the heavy final render.</p>
    <div class="preview-grid">${previews.slice(0, 4).map((f) => mediaCardHtml(proj, f)).join("")}</div>
    <div class="gate-foot">
      <span class="gate-ts">Approve to render the final version</span>
      <div class="gate-foot-right">
        <button type="button" class="btn btn-ghost btn-sm" data-project-revise="full_rescript" title="Archive draft & write a new script">Re-script</button>
        <button type="button" class="btn btn-ghost btn-sm" data-project-revise="edit_only" title="Archive draft & redo cut keeping brief">Delete &amp; redo</button>
        <button type="button" class="btn btn-ghost btn-sm" data-gate-changes="midway_preview">Talk &amp; tweak…</button>
        <button type="button" class="btn btn-primary btn-sm" data-gate-approve="midway_preview" data-artifacts="${esc(JSON.stringify(relPaths))}">Looks good — render final</button>
      </div>
    </div>
  </section>`;
}

function deliveryCardHtml(proj) {
  if (proj.state?.phase === "final_render") return "";
  const outputs = proj.files?.outputs || [];
  if (!outputs.length) return "";
  const slug = proj.slug;
  const rows = outputs
    .map((f) => {
      const kind = f.kind || attachKind(f);
      const isVisual = kind === "image" || kind === "video";
      const thumbSrc = isVisual ? state.client.thumbUrl(slug, f.bucket, f.name) : "";
      const metaParts = [kind, fmtBytes(f.sizeBytes), relTime(f.mtimeMs)].filter(Boolean);
      return `<div class="deliver-row">
        ${
          isVisual
            ? `<img class="deliver-thumb" src="${esc(thumbSrc)}" alt="" loading="lazy" />`
            : `<span class="deliver-thumb">${icon(kindIcon(kind), 20)}</span>`
        }
        <div class="deliver-info">
          <span class="deliver-name" title="${esc(f.name)}">${esc(f.name)}</span>
          <span class="deliver-meta">${esc(metaParts.join(" · "))}</span>
        </div>
        ${window.coeditDesktop ? `<button type="button" class="btn btn-secondary btn-sm" data-open-path="${esc(f.path || "")}">Open</button>` : ""}
        ${window.coeditDesktop ? `<button type="button" class="btn btn-ghost btn-sm" data-reveal-path="${esc(f.path || "")}" title="Show in folder">${icon("folder", 14)}</button>` : ""}
      </div>`;
    })
    .join("");
  const qaVerified = Boolean(proj.state?.qa_verified);
  const isDelivered = qaVerified && proj.state?.phase === "delivered";
  const qaLine = qaVerified
    ? `<span class="badge pass">PASS</span><span>QA verified — frames, audio and aspect checked</span>`
    : `<span class="badge warn">PENDING</span><span>Awaiting automated Vision &amp; audio QA</span>`;
  const cardCls = isDelivered ? "good" : "warning";
  const eyebrow = isDelivered
    ? `${icon("check-circle", 14)} DELIVERED${Number(proj.state?.revision || 1) > 1 ? ` · v${proj.state.revision}` : ""}`
    : `${icon("alert-triangle", 14)} AWAITING QA${Number(proj.state?.revision || 1) > 1 ? ` · v${proj.state.revision}` : ""}`;
  const heading = isDelivered ? "Your files are ready." : "Files rendered — QA check pending.";

  return `<section class="gate-card ${cardCls}" role="region" aria-label="${isDelivered ? "Delivered files" : "Files awaiting QA"}">
    <div class="gate-head">
      <span class="gate-eyebrow">${eyebrow}</span>
      <span class="gate-ts">${esc(relTime(proj.state?.updated_at_ms))}</span>
    </div>
    <h3 class="gate-title">${heading}</h3>
    <div style="display:flex;flex-direction:column;gap:6px">${rows}</div>
    <div class="qa-badge-line">${qaLine}</div>
    <div class="gate-foot" style="margin-top:10px">
      <span class="gate-ts">Not thrilled? CoEdit archives old passes safely in archive/.</span>
      <div class="gate-foot-right">
        <button type="button" class="btn btn-ghost btn-sm" data-gate-changes="midway_preview">Talk &amp; tweak…</button>
        <button type="button" class="btn btn-ghost btn-sm" data-project-revise="edit_only">Delete &amp; redo cut</button>
        <button type="button" class="btn btn-secondary btn-sm" data-project-revise="full_rescript">Re-script &amp; remake</button>
      </div>
    </div>
  </section>`;
}

function toolCardHtml(tool, { live = false } = {}) {
  const status = toolSummary(tool);
  const statusIcon =
    status === "active"
      ? `<span class="tool-status active"><span class="spinner"></span></span>`
      : status === "error"
      ? `<span class="tool-status error">${icon("alert-circle", 14)}</span>`
      : `<span class="tool-status done">${icon("check", 14)}</span>`;
  let durLabel = "";
  if (Number.isFinite(Number(tool.durationSeconds)) && tool.durationSeconds != null) {
    durLabel = fmtDuration(Number(tool.durationSeconds));
  } else if (live && status === "active") {
    const started = state.toolStartTimes.get(tool.stepIndex ?? tool.name);
    if (started) durLabel = `${Math.max(0, (Date.now() - started) / 1000).toFixed(0)}s`;
  }
  const params = tool.parameters && Object.keys(tool.parameters || {}).length ? prettyJson(tool.parameters, 900) : "";
  const output = tool.output != null && tool.output !== "" ? prettyJson(tool.output, 1600) : "";
  const errorText = tool.error ? prettyJson(tool.error, 900) : "";
  const bodyParts = [];
  if (params) {
    bodyParts.push(`<div class="tool-body-group"><div class="tool-section-label">Parameters</div>${esc(params)}</div>`);
  }
  if (errorText) {
    bodyParts.push(`<div class="tool-body-group"><div class="tool-section-label" style="color:var(--red-fg)">Error</div>${esc(errorText)}</div>`);
  }
  if (output) {
    bodyParts.push(`<div class="tool-body-group"><div class="tool-section-label">Result</div>${esc(output)}</div>`);
  }
  if (!bodyParts.length) {
    bodyParts.push(`<div class="tool-body-group"><div class="tool-section-label">Status</div>${esc(String(tool.state || "working"))}</div>`);
  }
  const name = tool.name || "tool";
  return `<details class="tool-card${live ? " live" : ""}">
    <summary class="tool-summary">
      ${statusIcon}
      <span class="tool-name">${esc(name)}</span>
      <span class="tool-meta">${esc(durLabel)}</span>
      <span class="tool-chev">${icon("chevron-right", 12)}</span>
    </summary>
    <div class="tool-body">${bodyParts.join("")}</div>
  </details>`;
}

function consentCalloutHtml(c) {
  const calloutId = c.id;
  const resolved = state.calloutState[calloutId];
  if (resolved === "dismissed") return "";
  if (resolved === "allowed") {
    return `<div class="callout good" role="status">
      <span class="callout-icon">${icon("check-circle", 16)}</span>
      <div class="callout-content">
        <span class="callout-label">ALLOWED</span>
        <div class="callout-text">Permission granted for ${esc(friendlyAppName(c.appName))}.</div>
      </div>
    </div>`;
  }
  const appLabel = friendlyAppName(c.appName);
  return `<div class="callout warning" role="status">
    <span class="callout-icon">${icon("alert-triangle", 16)}</span>
    <div class="callout-content">
      <span class="callout-label">WARNING · PERMISSION NEEDED</span>
      <div class="callout-text">CoEdit needs your permission before it can use <strong>${esc(appLabel)}</strong>. ${esc(c.message || "")}</div>
      <div class="callout-actions">
        <button type="button" class="btn btn-primary btn-sm" data-consent-allow="${esc(c.appName)}" data-callout-id="${esc(calloutId)}">Allow ${esc(appLabel)}</button>
        <button type="button" class="btn btn-ghost btn-sm" data-consent-dismiss="${esc(calloutId)}">Not now</button>
      </div>
    </div>
  </div>`;
}

function renderBrainInteractiveCard(rawKey, card, cardRole = "clarify") {
  if (!card || !Array.isArray(card.fields) || !card.fields.length) return "";
  const cardKey = String(rawKey || "card");
  const draft = (state.brainCardDraft && state.brainCardDraft[cardKey]) || {};
  const fieldsHtml = card.fields
    .map((f) => {
      const fId = String(f.id || "choice");
      const kind = f.kind === "multi" || f.kind === "text" ? f.kind : "chips";
      if (kind === "text") {
        const val = typeof draft[fId] === "string" ? draft[fId] : "";
        return `<div>
          <div class="intake-field-label">${esc(f.label || "Details")}</div>
          <div class="plan-tweak-row" style="margin-top:0">
            <input type="text" data-brain-card-text="${esc(cardKey)}" data-field="${esc(fId)}" value="${esc(val)}" placeholder="Type a short answer…" />
          </div>
        </div>`;
      }
      const selected = draft[fId];
      const optsHtml = (f.options || [])
        .map((o) => {
          const val = String(o.value || o.label || "");
          const isActive =
            kind === "multi"
              ? Array.isArray(selected) && selected.includes(val)
              : selected === val;
          const attr = kind === "multi" ? "data-brain-card-multi" : "data-brain-card-chip";
          return `<button type="button" class="intake-chip${isActive ? " active" : ""}" ${attr}="${esc(cardKey)}" data-field="${esc(fId)}" data-val="${esc(val)}" data-label="${esc(o.label || val)}">${esc(o.label || val)}</button>`;
        })
        .join("");
      return `<div>
        <div class="intake-field-label">${esc(f.label || "Choose option")}</div>
        <div class="intake-chip-row">${optsHtml}</div>
      </div>`;
    })
    .join("");
  const eyebrow = cardRole === "next" ? "SUGGESTED NEXT STEP" : "QUICK CHOICES";
  return `<section class="gate-card" data-brain-card="${esc(cardKey)}" style="margin-top:10px" role="region" aria-label="${esc(card.title || "Quick choices")}">
    <div class="gate-head">
      <span class="gate-eyebrow">${icon("sparkle", 14)} ${eyebrow}</span>
    </div>
    <h4 class="gate-title">${esc(card.title || "Quick choices")}</h4>
    <div class="intake-fields">${fieldsHtml}</div>
    <div class="gate-actions">
      <button type="button" class="btn btn-primary btn-sm" data-brain-card-submit="${esc(cardKey)}">Continue</button>
    </div>
  </section>`;
}

function messageBlockHtml(m, { showInteractive = true } = {}) {
  const role = m.role === "user" ? "user" : "assistant";
  const label = role === "user" ? "You" : "CoEdit AI";
  const attachments = Array.isArray(m.attachments) ? m.attachments : [];
  const attHtml = attachments.length
    ? `<div class="msg-attachments">${attachments
        .map(
          (a) =>
            `<span class="msg-att-chip">${icon(kindIcon(a.kind || attachKind(a)), 12)}<span>${esc(a.name || "file")}</span></span>`
        )
        .join("")}</div>`
    : "";
  const tools = Array.isArray(m.tools) ? m.tools : [];
  let toolsHtml = "";
  if (tools.length) {
    if (state.showThinking) {
      toolsHtml = `<div style="display:flex;flex-direction:column;gap:6px">${tools.map((t) => toolCardHtml(t)).join("")}</div>`;
    } else {
      const names = [...new Set(tools.map((t) => t.name).filter(Boolean))];
      const shownNames = names.slice(0, 4).join(" · ") + (names.length > 4 ? ` +${names.length - 4}` : "");
      toolsHtml = `<div class="thinking-summary" title="Actions taken by CoEdit">
        ${icon("cpu", 13)}
        <span class="ts-label">${tools.length} action${tools.length === 1 ? "" : "s"}</span>
        <span class="ts-tools">${esc(shownNames)}</span>
      </div>`;
    }
  }
  const displayContent = role === "assistant" && m.brainSummary ? m.brainSummary : m.content || "";
  const body =
    role === "user"
      ? `<div class="msg-body">${esc(m.content || "").replaceAll("\n", "<br>")}</div>`
      : `<div class="msg-body">${renderMarkdown(displayContent)}</div>`;
  const clarifyHtml =
    role === "assistant" && Array.isArray(m.clarifyChoices) && m.clarifyChoices.length
      ? `<div class="brain-choice-row">${m.clarifyChoices
          .map((c) => `<button type="button" class="intake-chip" data-brain-choice="${esc(c)}">${esc(c)}</button>`)
          .join("")}</div>`
      : "";
  const cardHtml =
    role === "assistant" && showInteractive && m.brainCard
      ? renderBrainInteractiveCard(m.id || m.ts || "card", m.brainCard, "clarify")
      : showInteractive
      ? clarifyHtml
      : "";
  const nextHtml =
    role === "assistant" && showInteractive && Array.isArray(m.nextChoices) && m.nextChoices.length
      ? `<div class="brain-choice-row">${m.nextChoices
          .map((c) => `<button type="button" class="btn btn-ghost btn-sm" data-brain-next="${esc(c)}">${esc(c)}</button>`)
          .join("")}</div>`
      : "";
  const followCardHtml =
    role === "assistant" && showInteractive && m.nextCard
      ? renderBrainInteractiveCard(`${m.id || m.ts || "next"}-next`, m.nextCard, "next")
      : nextHtml;
  const rawHtml =
    role === "assistant" && m.rawContent && m.rawContent !== displayContent
      ? `<details class="agent-raw-disclosure"><summary>Show agent details</summary><pre class="agent-raw-pre">${esc(m.rawContent)}</pre></details>`
      : "";
  const statusHtml =
    m.status === "error" && !m.content
      ? `<div class="callout danger"><span class="callout-icon">${icon("alert-circle", 16)}</span><div class="callout-content"><span class="callout-label">DANGER</span><div class="callout-text">This turn ended with an error.</div></div></div>`
      : "";
  const statusLabel =
    role === "assistant" && m.status === "error"
      ? " · error"
      : role === "assistant" && m.status === "interrupted"
      ? " · adjusted"
      : "";
  return `<article class="msg-block msg-${role}">
    <div class="msg-eyebrow">${label}${statusLabel}</div>
    ${attHtml}
    ${toolsHtml}
    ${body}
    ${cardHtml}
    ${followCardHtml}
    ${rawHtml}
    ${statusHtml}
  </article>`;
}

function renderSessionSidebar(proj) {
  const phase = proj.state?.phase || "intake";
  const info = phaseInfo(phase);
  const badge = $("sessionPhaseBadge");
  badge.textContent = info.label;
  badge.style.color = `var(--${info.tone}-fg)`;

  const delivered = phase === "delivered";
  const inLate = ["final_render", "qa_pending", "delivered"].includes(phase);
  const briefApproved = Boolean(proj.state?.brief_approved) || Boolean(proj.executionPacket) || delivered;
  const previewApproved = Boolean(proj.state?.midway_preview_approved);

  const steps = [
    { label: "Brief", done: briefApproved, current: phase === "intake" || phase === "brief_pending", gate: phase === "brief_pending" },
    { label: "Production", done: previewApproved || inLate, current: phase === "production", gate: false },
    { label: "Preview", done: previewApproved || inLate, current: phase === "preview_pending", gate: phase === "preview_pending" },
    { label: "Render", done: delivered, current: phase === "final_render" || phase === "qa_pending", gate: false },
    { label: "Delivery", done: delivered, current: false, gate: false },
  ];
  $("sessionStepper").innerHTML = steps
    .map(
      (s) =>
        `<div class="step${s.done ? " done" : ""}${s.current ? " current" : ""}${s.gate ? " gate" : ""}">
          <span class="step-dot"></span><span class="step-label">${esc(s.label)}</span>
        </div>`
    )
    .join("");

  const gateButtons = [];
  if (phase === "brief_pending") {
    gateButtons.push(`<button type="button" class="gate-call-btn" data-jump-gate="brief">${icon("info", 13)}<span>Your call — approve the creative brief</span></button>`);
  }
  if (phase === "preview_pending") {
    gateButtons.push(`<button type="button" class="gate-call-btn" data-jump-gate="preview">${icon("info", 13)}<span>Your call — approve the mid-way preview</span></button>`);
  }
  const counts = `<div class="session-counts">
    <span><b>${(proj.files?.inputs || []).length}</b> inputs</span>
    <span><b>${(proj.files?.preview || []).length}</b> preview</span>
    <span><b>${(proj.files?.outputs || []).length}</b> outputs</span>
  </div>`;
  $("sessionAssets").innerHTML = (gateButtons.length ? `<div class="gate-calls">${gateButtons.join("")}</div>` : "") + counts;
}

function trustTierMeta(tier) {
  if (tier === "verified_catalog") return { cls: "pass", label: "VERIFIED CATALOG" };
  if (tier === "official_registry") return { cls: "info", label: "OFFICIAL REGISTRY" };
  return { cls: "warn", label: "EXTERNAL · CONFIRM TRUST" };
}

function capabilityGateCardHtml(r) {
  const trust = trustTierMeta(r.trust_tier);
  const busy = r.status === "installing";
  const errHtml = r.status === "failed" && r.error ? `<div class="callout-text" style="color:var(--red-fg);margin-top:4px">${esc(r.error)}</div>` : "";
  return `<section class="gate-card" role="region" aria-label="Install approval needed">
    <div class="gate-head">
      <span class="gate-eyebrow">${icon("wrench", 14)} INSTALL REQUEST · ${esc(String(r.kind || "tool").toUpperCase())}</span>
      <span class="badge ${esc(trust.cls)}">${esc(trust.label)}</span>
    </div>
    <h3 class="gate-title">Trust and install ${esc(r.name)}?</h3>
    <div class="callout-text">${esc(r.reason || "")}</div>
    <div class="micro-note" style="margin-top:6px">
      <strong>Source:</strong> <code>${esc(r.source)}</code> · <strong>Target:</strong> <code>${esc(r.destination || "~/.coedit/tools/")}</code>
      ${r.license_note ? `<br><strong>License note:</strong> ${esc(r.license_note)}` : ""}
    </div>
    ${errHtml}
    <div class="gate-actions">
      <button type="button" class="btn btn-primary btn-sm" data-cap-approve="${esc(r.id)}" ${busy ? "disabled" : ""}>${busy ? "Installing…" : "Trust & install"}</button>
      <button type="button" class="btn btn-ghost btn-sm" data-cap-deny="${esc(r.id)}" ${busy ? "disabled" : ""}>Deny</button>
    </div>
  </section>`;
}

function visibleCapabilityRequests() {
  const reqs = Array.isArray(state.tooling?.capabilityRequests) ? state.tooling.capabilityRequests : [];
  return reqs.filter((r) => ["pending", "installing", "failed"].includes(r.status));
}

function parseSingleElement(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

function resetLiveStreamCaches() {
  if (state.liveRenderRaf) {
    cancelAnimationFrame(state.liveRenderRaf);
    state.liveRenderRaf = 0;
  }
  if (state.liveRenderTimer) {
    clearTimeout(state.liveRenderTimer);
    state.liveRenderTimer = 0;
  }
  state.liveMdCache = { committedPrefix: "", blockTexts: [], tailText: "" };
  state.liveRenderCache = { calloutsKey: "", activityKey: "", eyebrowText: "", toolsStates: new Map() };
  state.streamingThinking = null;
}

function splitTailWithCommittedBoundaries(tail) {
  const blocks = [];
  const commitEnds = [];
  const len = tail.length;
  let pos = 0;
  let buf = [];
  let inFence = false;
  let hasContent = false;
  while (pos < len) {
    const nlIdx = tail.indexOf("\n", pos);
    const crIdx = tail.indexOf("\r", pos);
    let lineEnd;
    let nextPos;
    if (nlIdx === -1 && crIdx === -1) {
      lineEnd = len;
      nextPos = len;
    } else if (crIdx !== -1 && (nlIdx === -1 || crIdx < nlIdx)) {
      lineEnd = crIdx;
      nextPos = tail[crIdx + 1] === "\n" ? crIdx + 2 : crIdx + 1;
    } else {
      lineEnd = nlIdx;
      nextPos = nlIdx + 1;
    }
    const line = tail.slice(pos, lineEnd);
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    if (!inFence && !line.trim() && hasContent) {
      blocks.push(buf.join("\n"));
      commitEnds.push(nextPos);
      buf = [];
      hasContent = false;
    } else {
      buf.push(line);
      if (line.trim()) hasContent = true;
    }
    pos = nextPos;
  }
  if (buf.length && hasContent) {
    blocks.push(buf.join("\n"));
    commitEnds.push(-1);
  }
  return { blocks, commitEnds };
}

function renderStreamingMarkdownIncremental(host, fullText) {
  if (!fullText) {
    if (host.childElementCount > 0) host.innerHTML = "";
    state.liveMdCache = { committedPrefix: "", blockTexts: [], tailText: "" };
    return;
  }
  const cache = state.liveMdCache || { committedPrefix: "", blockTexts: [], tailText: "" };
  const canAppend = Boolean(cache.committedPrefix) && fullText.startsWith(cache.committedPrefix);
  const baseCount = canAppend ? cache.blockTexts.length : 0;
  const tailInput = canAppend ? fullText.slice(cache.committedPrefix.length) : fullText;
  const { blocks: tailBlocks, commitEnds } = splitTailWithCommittedBoundaries(tailInput);

  if (!baseCount && !tailBlocks.length) {
    if (host.childElementCount > 0) host.innerHTML = "";
    state.liveMdCache = { committedPrefix: "", blockTexts: [], tailText: "" };
    return;
  }

  const totalCount = baseCount + tailBlocks.length;
  while (host.children.length > totalCount) {
    host.lastElementChild?.remove();
  }

  if (!canAppend) {
    // Full rebuild path when content rewound or changed inside previously committed prefix.
    const nextCommitted = [];
    for (let i = 0; i < tailBlocks.length; i += 1) {
      const chunk = tailBlocks[i];
      let node = host.children[i];
      if (!node) {
        node = document.createElement("div");
        node.dataset.mdBlock = String(i);
        node.innerHTML = renderMarkdown(chunk);
        host.appendChild(node);
      } else if (node.dataset.mdBlock !== String(i) || cache.blockTexts[i] !== chunk) {
        node.dataset.mdBlock = String(i);
        node.innerHTML = renderMarkdown(chunk);
      }
      if (commitEnds[i] !== -1) nextCommitted.push(chunk);
    }
    let lastCommitIdx = -1;
    for (let i = commitEnds.length - 1; i >= 0; i -= 1) {
      if (commitEnds[i] !== -1) {
        lastCommitIdx = i;
        break;
      }
    }
    const committedPrefix = lastCommitIdx >= 0 ? fullText.slice(0, commitEnds[lastCommitIdx]) : "";
    const committedLen = lastCommitIdx >= 0 ? lastCommitIdx + 1 : 0;
    state.liveMdCache = {
      committedPrefix,
      blockTexts: tailBlocks.slice(0, committedLen),
      tailText: committedLen < tailBlocks.length ? tailBlocks[tailBlocks.length - 1] : "",
    };
    return;
  }

  // Incremental tail-only path: leave committed leading DOM nodes completely untouched.
  for (let i = 0; i < tailBlocks.length; i += 1) {
    const absIdx = baseCount + i;
    const chunk = tailBlocks[i];
    const isPrevTail = i === 0 && tailBlocks.length === 1;
    let node = host.children[absIdx];
    if (!node) {
      node = document.createElement("div");
      node.dataset.mdBlock = String(absIdx);
      node.innerHTML = renderMarkdown(chunk);
      host.appendChild(node);
    } else if (!isPrevTail || cache.tailText !== chunk) {
      node.dataset.mdBlock = String(absIdx);
      node.innerHTML = renderMarkdown(chunk);
    }
  }
  const newlyCommitted = [];
  let newPrefixEnd = 0;
  for (let i = 0; i < tailBlocks.length; i += 1) {
    if (commitEnds[i] !== -1) {
      newlyCommitted.push(tailBlocks[i]);
      newPrefixEnd = commitEnds[i];
    } else {
      break;
    }
  }
  const nextPrefix = newPrefixEnd > 0 ? cache.committedPrefix + tailInput.slice(0, newPrefixEnd) : cache.committedPrefix;
  const hasTrailingUncommitted = newlyCommitted.length < tailBlocks.length;
  state.liveMdCache = {
    committedPrefix: nextPrefix,
    blockTexts: newlyCommitted.length ? cache.blockTexts.concat(newlyCommitted) : cache.blockTexts,
    tailText: hasTrailingUncommitted ? tailBlocks[tailBlocks.length - 1] : "",
  };
}

function scheduleLiveRender() {
  if (state.liveRenderRaf || state.liveRenderTimer) return;
  if (typeof requestAnimationFrame === "function") {
    state.liveRenderRaf = requestAnimationFrame(() => {
      state.liveRenderRaf = 0;
      renderLiveBlock();
    });
  } else {
    state.liveRenderTimer = setTimeout(() => {
      state.liveRenderTimer = 0;
      renderLiveBlock();
    }, 16);
  }
}

function renderExecutionBadge(proj) {
  const badgeEl = $("executionBadge");
  if (!badgeEl) return;
  if (!proj) {
    badgeEl.classList.add("hidden");
    badgeEl.textContent = "";
    return;
  }
  const stored = proj.state?.execution_badge;
  const pkt = proj.executionPacket;
  let label = "";
  let isDirect = false;
  if (stored?.label) {
    label = stored.label;
    isDirect = stored.mode === "direct" || stored.mode === "guided_direct";
  } else if (pkt) {
    const cnt = Array.isArray(pkt.skills) ? pkt.skills.length : 0;
    const suffix = `${cnt} skill${cnt === 1 ? "" : "s"}`;
    if (pkt.route === "direct" || pkt.route === "guided_direct") {
      label = `${pkt.route === "direct" ? "Direct" : "Guided"} · ${suffix}`;
      isDirect = true;
    } else {
      const driver = $("cliDriverSelect")?.value || "agy";
      label = `via ${driver} · packet · ${suffix}`;
    }
  }
  if (!label) {
    badgeEl.classList.add("hidden");
    badgeEl.textContent = "";
    return;
  }
  badgeEl.textContent = label;
  badgeEl.className = `exec-badge${isDirect ? " is-direct" : ""}`;
}

function intakeCardHtml(proj) {
  const intake = proj.intake;
  if (!intake || intake.confirmed) return "";
  const answers = { ...(intake.answers || {}), ...(state.intakeDraftAnswers || {}) };
  const opts = intake.chipOptions || {};
  const fields = Array.isArray(intake.missingFields) && intake.missingFields.length
    ? intake.missingFields
    : ["platform", "mood", "lengthSec", "audioMode"];
  const labels = {
    platform: "Where is this going?",
    mood: "What vibe?",
    lengthSec: "How long?",
    audioMode: "Audio style?",
    speedProfile: "Speed?",
  };
  const rows = fields
    .filter((f) => Array.isArray(opts[f]))
    .map((f) => {
      const cur = answers[f];
      const chips = opts[f]
        .map((o) => {
          const active = String(cur) === String(o.value);
          return `<button type="button" class="intake-chip${active ? " active" : ""}" data-intake-chip="${esc(f)}" data-intake-val="${esc(String(o.value))}">${esc(o.label)}</button>`;
        })
        .join("");
      return `<div><div class="intake-field-label">${esc(labels[f] || f)}</div><div class="intake-chip-row">${chips}</div></div>`;
    })
    .join("");
  const routeNote =
    intake.routeHint === "direct"
      ? "Direct fast-lane ready — 0 CLI agent tokens."
      : intake.routeHint === "guided_direct"
      ? "CoEdit can handle this directly once confirmed."
      : `Will compile a tight packet (${(intake.skills || []).length} skill${(intake.skills || []).length === 1 ? "" : "s"}).`;
  return `<section class="gate-card" role="region" aria-label="Quick project setup">
    <div class="gate-head">
      <span class="gate-eyebrow">${icon("sparkle", 14)} QUICK INTAKE</span>
      <span class="gate-ts">0 CLI tokens</span>
    </div>
    <h3 class="gate-title">Lock a few quick choices.</h3>
    <p class="gate-sub">Pre-filled from your request — tap anything to adjust, or skip with defaults.</p>
    <div class="intake-fields">${rows}</div>
    <div class="plan-tweak-row">
      <input type="text" id="intakeNotesInput" placeholder="Optional extra note (mood, text, pacing)…" value="${esc(intake.notes || "")}" />
    </div>
    <div class="brain-note">${esc(routeNote)}</div>
    <div class="gate-foot">
      <span class="gate-ts">CoEdit prepares the plan next</span>
      <div class="gate-foot-right">
        <button type="button" class="btn btn-ghost btn-sm" data-intake-skip="1">Skip — use defaults</button>
        <button type="button" class="btn btn-primary btn-sm" data-intake-confirm="1">Build plan</button>
      </div>
    </div>
  </section>`;
}

function planCardHtml(proj) {
  const plan = proj.plan;
  if (!plan) return "";
  const routeLabel =
    plan.route === "direct"
      ? "Direct fast-lane (0 CLI tokens)"
      : plan.route === "guided_direct"
      ? "Guided direct render"
      : `CLI execution packet (${$("cliDriverSelect")?.value || "agy"})`;
  const scriptLines = Array.isArray(plan.script) ? plan.script : [];
  const bodyHtml = state.planEditOpen
    ? `<div class="intake-fields">
        <div>
          <div class="intake-field-label">Hook</div>
          <input type="text" id="planEditHook" value="${esc(plan.hook || "")}" />
        </div>
        <div>
          <div class="intake-field-label">Summary</div>
          <textarea id="planEditSummary" class="plan-edit-area" style="min-height:64px">${esc(plan.summary || "")}</textarea>
        </div>
        <div>
          <div class="intake-field-label">Script / beats (one line per beat)</div>
          <textarea id="planEditScript" class="plan-edit-area">${esc(scriptLines.join("\n"))}</textarea>
        </div>
        <div class="gate-foot-right" style="justify-content:flex-end">
          <button type="button" class="btn btn-ghost btn-sm" data-plan-edit-toggle="1">Cancel</button>
          <button type="button" class="btn btn-secondary btn-sm" data-plan-save-edit="1">Save edits</button>
        </div>
      </div>`
    : `${plan.hook ? `<p class="gate-sub" style="margin-bottom:4px"><strong>Hook:</strong> ${esc(plan.hook)}</p>` : ""}
      <p class="gate-sub">${esc(plan.summary || "")}</p>
      ${
        scriptLines.length
          ? `<ol class="plan-script-list">${scriptLines.map((l) => `<li>${esc(l)}</li>`).join("")}</ol>`
          : ""
      }
      <div class="plan-tweak-row">
        <input type="text" id="planTweakInput" placeholder="Tweak this plan (e.g. punchier hook, shorter, darker)…" />
        <button type="button" class="btn btn-secondary btn-sm" data-plan-tweak="1">Tweak</button>
      </div>`;
  const presetBar =
    plan.templateMeta?.templateId
      ? `<div class="plan-preset-row">
          <span class="intake-field-label" style="margin:0">Template: ${esc(plan.templateMeta.templateLabel || plan.templateMeta.templateId)}</span>
          <div class="intake-chip-row">
            ${[
              ["kinetic-dark", "Kinetic Dark"],
              ["clean-editorial", "Clean Editorial"],
              ["warm-gold", "Warm Gold"],
              ["neon-launch", "Punchy Coral"],
            ]
              .map(
                ([pid, plabel]) =>
                  `<button type="button" class="intake-chip${plan.templateMeta?.presetId === pid ? " active" : ""}" data-plan-preset="${pid}">${plabel}</button>`
              )
              .join("")}
          </div>
        </div>`
      : "";
  return `<section class="gate-card" role="region" aria-label="Project plan and script">
    <div class="gate-head">
      <span class="gate-eyebrow">${icon("layers", 14)} PLAN &amp; SCRIPT</span>
      <span class="gate-ts">${esc(routeLabel)}</span>
    </div>
    <h3 class="gate-title">${esc(plan.title || proj.title || "Execution plan")}</h3>
    ${presetBar}
    ${bodyHtml}
    ${plan.brainNote ? `<div class="brain-note">${esc(plan.brainNote)}</div>` : ""}
    <div class="gate-foot">
      <button type="button" class="btn btn-ghost btn-sm" data-plan-edit-toggle="1">${state.planEditOpen ? "Done editing" : "Edit directly"}</button>
      <div class="gate-foot-right">
        <button type="button" class="btn btn-primary btn-sm" data-plan-execute="1">Approve &amp; Build</button>
      </div>
    </div>
  </section>`;
}

function formatFileIngestMeta(f, proj, manifestByRel) {
  if (!f || f.bucket !== "inputs") return { badge: "", ready: false, title: f?.path || f?.name || "" };
  const rel = f.relPath || `inputs/${f.name}`;
  const m = manifestByRel.get(rel);
  const globalProc = proj?.mediaManifest?.status === "processing";
  const isAv = f.kind === "video" || f.kind === "audio";
  if ((m && m.status === "processing") || (!m && globalProc && isAv)) {
    return {
      badge: "Preparing audio & cuts…",
      ready: false,
      title: `${f.path || f.name} — extracting audio, beats, and scene cuts`,
    };
  }
  if (!m || m.status !== "ready" || !isAv) {
    return { badge: "", ready: false, title: f.path || f.name || "" };
  }
  const tags = [];
  if (m.audioPath) tags.push("Audio");
  if (Number(m.bpm) > 0) tags.push(`${Math.round(Number(m.bpm))} BPM`);
  else if (m.cutsPng) tags.push("Cuts");
  if (m.captionsStatus === "ready") tags.push("Captions");
  if (m.proxyPath) tags.push("540p");
  const details = [f.path || f.name];
  if (m.width && m.height) details.push(`${m.width}x${m.height}`);
  if (Number(m.durationSec) > 0) details.push(`${Number(m.durationSec).toFixed(1)}s`);
  if (m.transcriptExcerpt) details.push(`Captions: "${m.transcriptExcerpt.slice(0, 120)}"`);
  return {
    badge: tags.slice(0, 3).join(" · "),
    ready: tags.length > 0,
    title: details.join(" · "),
  };
}

function renderFileRibbon(proj) {
  const ribbon = $("fileRibbon");
  if (!ribbon) return;
  const allFiles = [...(proj?.files?.inputs || []), ...(proj?.files?.preview || []), ...(proj?.files?.outputs || [])];
  if (!allFiles.length) {
    ribbon.classList.add("hidden");
    ribbon.innerHTML = "";
    return;
  }
  const manifestByRel = new Map(
    (Array.isArray(proj?.mediaManifest?.items) ? proj.mediaManifest.items : [])
      .filter((it) => it && it.relPath)
      .map((it) => [it.relPath, it])
  );
  ribbon.classList.remove("hidden");
  ribbon.innerHTML = allFiles
    .slice(0, 16)
    .map((f) => {
      const meta = formatFileIngestMeta(f, proj, manifestByRel);
      const badgeHtml = meta.badge
        ? `<span class="fp-ingest${meta.ready ? " is-ready" : ""}">${esc(meta.badge)}</span>`
        : "";
      return `<span class="file-pill" title="${esc(meta.title)}"><span class="fp-bucket">${esc(f.bucket)}</span><span class="fp-name">${esc(f.name)}</span>${badgeHtml}</span>`;
    })
    .join("");
}

function renderActiveStage(forceScroll = false) {
  const proj = state.activeProject;
  const watermark = $("canvasWatermark");

  if (!state.activeSlug || !proj) {
    $("homeState").classList.remove("hidden");
    $("conversationStage").classList.add("hidden");
    $("sessionSection").classList.add("hidden");
    watermark?.classList.add("hidden");
    $("activeProjectTitle").textContent = "";
    $("activePhaseChip").classList.add("hidden");
    renderExecutionBadge(null);
    $("jumpLatestBtn").classList.add("hidden");
    renderStudioOverview();
    return;
  }

  $("homeState").classList.add("hidden");
  $("conversationStage").classList.remove("hidden");
  $("sessionSection").classList.remove("hidden");
  watermark?.classList.remove("hidden");

  $("activeProjectTitle").textContent = proj.title || proj.slug;
  const phase = proj.state?.phase || "intake";
  const info = phaseInfo(phase);
  const chip = $("activePhaseChip");
  chip.className = `phase-chip tone-${info.tone}`;
  chip.textContent = info.label;
  chip.classList.remove("hidden");
  renderExecutionBadge(proj);
  renderFileRibbon(proj);

  const msgList = $("messageList");
  const prevFocusedEl = document.activeElement;
  const focusWasInsideStage = Boolean(prevFocusedEl && msgList.contains(prevFocusedEl));
  let liveSlot = $("liveSlot");
  if (!liveSlot || liveSlot.parentElement !== msgList) {
    liveSlot = document.createElement("div");
    liveSlot.id = "liveSlot";
  }

  const showMode = state.showThinking ? "1" : "0";
  const items = [];
  if (phase !== "brief_pending" && proj.state?.brief_approved) {
    const html = lockedBriefCardHtml(proj);
    if (html) {
      items.push({
        key: "brief-locked",
        renderKey: `${proj.slug}:${proj.brief?.updated_at_ms || 0}:${proj.title || ""}`,
        html,
      });
    }
  }
  const messages = proj.messages || [];
  for (let idx = 0; idx < messages.length; idx += 1) {
    const m = messages[idx];
    const mKey = m.id || `idx-${idx}`;
    const toolsCount = Array.isArray(m.tools) ? m.tools.length : 0;
    const attCount = Array.isArray(m.attachments) ? m.attachments.length : 0;
    const showInteractive = idx === messages.length - 1 && proj.state?.phase !== "delivered";
    const choiceSig = `${showInteractive ? 1 : 0}:${(m.clarifyChoices || []).length}:${(m.nextChoices || []).length}:${m.brainCard ? m.brainCard.fields?.length || 1 : 0}:${m.nextCard ? m.nextCard.fields?.length || 1 : 0}:${m.rawContent ? 1 : 0}`;
    items.push({
      key: `msg:${mKey}`,
      renderKey: `${mKey}:${m.status || ""}:${String(m.content || "").length}:${toolsCount}:${attCount}:${showMode}:${choiceSig}`,
      render: () => messageBlockHtml(m, { showInteractive }),
    });
  }
  if (proj.intake && !proj.intake.confirmed && !(proj.files?.outputs || []).length) {
    items.push({
      key: "brain-intake",
      renderKey: `${proj.slug}:${proj.intake.updatedAtMs || 0}:${JSON.stringify(state.intakeDraftAnswers || {})}`,
      html: intakeCardHtml(proj),
    });
  }
  if (proj.plan && !(proj.files?.outputs || []).length && !proj.executionPacket) {
    items.push({
      key: "brain-plan",
      renderKey: `${proj.slug}:${proj.plan.updatedAtMs || 0}:${state.planEditOpen ? "edit" : "view"}`,
      html: planCardHtml(proj),
    });
  }
  if (phase === "brief_pending" && proj.brief?.plain_english_brief) {
    items.push({
      key: "gate-brief",
      renderKey: `${proj.slug}:${proj.brief?.updated_at_ms || 0}`,
      html: briefGateHtml(proj),
    });
  }
  const previews = proj.files?.preview || [];
  if (previews.length) {
    const previewSig = previews.slice(0, 4).map((p) => `${p.name}:${p.sizeBytes}:${p.mtimeMs}`).join("|");
    const hasOut = (proj.files?.outputs || []).length > 0 ? "1" : "0";
    const pHtml = previewGateHtml(proj);
    if (pHtml) {
      items.push({
        key: "gate-preview",
        renderKey: `${proj.slug}:${proj.state?.midway_preview_approved ? "1" : "0"}:${hasOut}:${previewSig}`,
        html: pHtml,
      });
    }
  }
  for (const r of visibleCapabilityRequests()) {
    items.push({
      key: `cap:${r.id}`,
      renderKey: `${r.id}:${r.status}:${r.error || ""}`,
      html: capabilityGateCardHtml(r),
    });
  }
  const outputs = proj.files?.outputs || [];
  if (outputs.length) {
    const outSig = outputs.map((o) => `${o.name}:${o.sizeBytes}:${o.mtimeMs}`).join("|");
    items.push({
      key: "delivery",
      renderKey: `${proj.slug}:${proj.state?.phase || ""}:${proj.state?.qa_verified ? "1" : "0"}:${proj.state?.revision || 1}:${outSig}`,
      html: deliveryCardHtml(proj),
    });
  }
  if (state.errorNotice) {
    items.push({
      key: "error-notice",
      renderKey: state.errorNotice,
      html: `<div class="callout danger" role="alert"><span class="callout-icon">${icon("alert-circle", 16)}</span><div class="callout-content"><span class="callout-label">DANGER</span><div class="callout-text">${esc(state.errorNotice)}</div></div></div>`,
    });
  }

  const existingByKey = new Map();
  for (const child of Array.from(msgList.children)) {
    if (child === liveSlot) continue;
    const sk = child.dataset?.stageKey;
    if (sk) existingByKey.set(sk, child);
    else child.remove();
  }

  const desiredKeys = new Set(items.map((it) => it.key));
  for (const [oldKey, oldEl] of existingByKey.entries()) {
    if (!desiredKeys.has(oldKey)) {
      oldEl.remove();
      existingByKey.delete(oldKey);
    }
  }

  let cursor = msgList.firstElementChild;
  for (const it of items) {
    let el = existingByKey.get(it.key);
    if (!el || el.dataset.renderKey !== it.renderKey) {
      const htmlStr = typeof it.render === "function" ? it.render() : it.html;
      const nextEl = parseSingleElement(htmlStr);
      if (!nextEl) continue;
      nextEl.dataset.stageKey = it.key;
      nextEl.dataset.renderKey = it.renderKey;
      if (el) {
        msgList.replaceChild(nextEl, el);
      } else {
        msgList.insertBefore(nextEl, cursor === liveSlot ? liveSlot : cursor);
      }
      el = nextEl;
    } else if (el !== cursor) {
      msgList.insertBefore(el, cursor === liveSlot ? liveSlot : cursor);
    }
    cursor = el.nextElementSibling;
  }
  if (liveSlot.parentElement !== msgList || msgList.lastElementChild !== liveSlot) {
    msgList.appendChild(liveSlot);
  }

  if (focusWasInsideStage && prevFocusedEl && !prevFocusedEl.isConnected) {
    state.pendingStageFocus = true;
  }
  if (state.pendingStageFocus && !document.querySelector("dialog[open]")) {
    state.pendingStageFocus = false;
    const curActive = document.activeElement;
    if (!curActive || curActive === document.body || !msgList.contains(curActive)) {
      const nextFocus =
        msgList.querySelector("[data-plan-execute]:not(:disabled)") ||
        msgList.querySelector("[data-gate-approve]:not(:disabled)") ||
        msgList.querySelector("[data-intake-confirm]:not(:disabled)") ||
        $("promptInput");
      nextFocus?.focus();
    }
  }

  renderSessionSidebar(proj);
  renderLiveBlock();
  renderStudioOverview();

  if (forceScroll || state.scrollFollow) scrollToBottom();
  updateJumpLatest();
}

function latestReasonLine() {
  const text = String(state.streamingText || "").trim();
  if (!text) return "";
  const lines = text
    .split(/\n+/)
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .filter(Boolean);
  const line = lines[lines.length - 1] || text;
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

function renderLiveBlock() {
  const slot = $("liveSlot");
  renderStudioOverview();
  if (!slot) return;
  const showLive = state.busy || state.streamingText || state.streamingTools.length > 0 || state.streamingCallouts.length > 0;
  if (!showLive) {
    if (slot.childElementCount > 0) slot.innerHTML = "";
    resetLiveStreamCaches();
    return;
  }

  let root = slot.querySelector("[data-live-root]");
  if (!root) {
    slot.innerHTML = `<article class="msg-block msg-assistant" data-live-root="1">
      <div class="msg-eyebrow" data-live-eyebrow></div>
      <div data-live-callouts></div>
      <div data-live-activity></div>
      <div data-live-tools style="display:flex;flex-direction:column;gap:6px"></div>
      <div class="msg-body" data-live-text></div>
    </article>`;
    root = slot.querySelector("[data-live-root]");
    state.liveRenderCache = { calloutsKey: "", activityKey: "", eyebrowText: "", toolsStates: new Map() };
    state.liveMdCache = { blockTexts: [], tailText: "" };
  }

  const eyebrowEl = root.querySelector("[data-live-eyebrow]");
  const eyebrowText = `CoEdit${state.busy ? " · live" : ""}`;
  if (eyebrowEl && state.liveRenderCache.eyebrowText !== eyebrowText) {
    eyebrowEl.textContent = eyebrowText;
    state.liveRenderCache.eyebrowText = eyebrowText;
  }

  const calloutsHost = root.querySelector("[data-live-callouts]");
  const calloutsKey = state.streamingCallouts
    .map((c) => `${c.id}:${state.calloutState[c.id] || ""}`)
    .join("|");
  if (calloutsHost && state.liveRenderCache.calloutsKey !== calloutsKey) {
    calloutsHost.innerHTML = state.streamingCallouts
      .map((c) => (c.kind === "consent_required" ? consentCalloutHtml(c) : ""))
      .join("");
    state.liveRenderCache.calloutsKey = calloutsKey;
  }

  const toolsHost = root.querySelector("[data-live-tools]");
  if (toolsHost) {
    if (!state.showThinking || !state.streamingTools.length) {
      if (toolsHost.childElementCount > 0) toolsHost.innerHTML = "";
      state.liveRenderCache.toolsStates.clear();
    } else {
      const existingToolEls = new Map(
        Array.from(toolsHost.children).map((c) => [c.dataset.toolKey, c])
      );
      const activeKeys = new Set();
      for (const t of state.streamingTools) {
        const key = String(t.stepIndex ?? t.name ?? "tool");
        activeKeys.add(key);
        const toolSig = `${t.state || ""}:${t.error ? 1 : 0}:${t.output != null ? String(t.output).length : 0}:${t.durationSeconds ?? ""}`;
        const prevSig = state.liveRenderCache.toolsStates.get(key);
        let node = existingToolEls.get(key);
        if (!node || prevSig !== toolSig) {
          const nextNode = parseSingleElement(toolCardHtml(t, { live: true }));
          if (nextNode) {
            if (node?.open) nextNode.open = true;
            nextNode.dataset.toolKey = key;
            if (node) toolsHost.replaceChild(nextNode, node);
            else toolsHost.appendChild(nextNode);
            state.liveRenderCache.toolsStates.set(key, toolSig);
          }
        }
      }
      for (const [k, oldNode] of existingToolEls.entries()) {
        if (!activeKeys.has(k)) {
          oldNode.remove();
          state.liveRenderCache.toolsStates.delete(k);
        }
      }
    }
  }

  const actHost = root.querySelector("[data-live-activity]");
  if (actHost) {
    const bt = state.streamingThinking;
    const elapsed = state.busyStartedAt ? Math.max(0, Math.floor((Date.now() - state.busyStartedAt) / 1000)) : 0;
    if (state.showThinking && (bt || state.busy || state.streamingTools.length > 0)) {
      const thinkTitle = bt?.thinkingTitle || (state.busy ? "Thinking through your edit" : "Finished step review");
      const thinkSteps = Array.isArray(bt?.steps) && bt.steps.length ? bt.steps : ["Reviewing request and project files", "Selecting CoEdit skills and tools"];
      const thinkWhy = bt?.why || latestReasonLine() || "Picking the cleanest tools and layout rules before exporting.";
      const actKey = `detail:${state.busy ? 1 : 0}:${thinkTitle}:${thinkSteps.join("|")}:${thinkWhy}:${elapsed}`;
      if (state.liveRenderCache.activityKey !== actKey) {
        actHost.innerHTML = `<div class="thinking-activity thinking-expanded" role="status">
          <span class="ta-icon">${state.busy ? `<span class="spinner"></span>` : icon("cpu", 14)}</span>
          <div class="ta-body">
            <div class="ta-title">
              <span>${esc(thinkTitle)}</span>
              ${state.busy ? `<span class="ta-meta">${elapsed}s</span>` : ""}
            </div>
            <ul class="ta-steps">${thinkSteps.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>
            <div class="ta-why">${esc(thinkWhy)}</div>
          </div>
        </div>`;
        state.liveRenderCache.activityKey = actKey;
      }
    } else if (!state.showThinking && (state.busy || state.streamingTools.length > 0 || state.streamingText)) {
      const activeTool = [...state.streamingTools].reverse().find((t) => toolSummary(t) === "active");
      const lastTool = [...state.streamingTools].reverse()[0];
      const title = state.busy ? (state.streamingText ? "Thinking" : "Working") : "Worked through the steps";
      const task = bt?.pulse
        ? bt.pulse
        : activeTool
        ? `Working through ${prettyToolLabel(activeTool.name)}`
        : state.busy
        ? state.busyStatus && state.busyStatus !== "Working…"
          ? state.busyStatus
          : "Working through the next step"
        : "All steps finished";
      const reason = bt?.why || latestReasonLine();
      const stepsLabel = state.streamingTools.length ? `${state.streamingTools.length} step${state.streamingTools.length === 1 ? "" : "s"}` : "";
      const meta = [stepsLabel, state.busy ? `${elapsed}s` : ""].filter(Boolean).join(" · ");
      const actKey = `${state.busy ? 1 : 0}:${title}:${task}:${reason}:${meta}:${lastTool?.name || ""}`;
      if (state.liveRenderCache.activityKey !== actKey) {
        actHost.innerHTML = `<div class="thinking-activity" role="status">
          <span class="ta-icon">${state.busy ? `<span class="spinner"></span>` : icon("check", 14)}</span>
          <div class="ta-body">
            <div class="ta-title">
              <span>${esc(title)}</span>
              ${meta ? `<span class="ta-meta">${esc(meta)}</span>` : ""}
            </div>
            <div class="ta-task">${esc(task)}</div>
            ${reason ? `<div class="ta-reason">${esc(reason)}</div>` : ""}
            ${lastTool ? `<div class="ta-foot"><span class="ta-meta">${state.busy ? "step" : "last"}: ${esc(lastTool.name || "step")}</span></div>` : ""}
          </div>
        </div>`;
        state.liveRenderCache.activityKey = actKey;
      }
    } else if (state.liveRenderCache.activityKey) {
      actHost.innerHTML = "";
      state.liveRenderCache.activityKey = "";
    }
  }

  const textHost = root.querySelector("[data-live-text]");
  if (textHost) {
    renderStreamingMarkdownIncremental(textHost, state.showThinking && state.streamingText ? state.streamingText : "");
  }

  if (state.scrollFollow) scrollToBottom();
}

function scrollToBottom() {
  const scroller = $("stageScroll");
  scroller.scrollTop = scroller.scrollHeight;
}

function updateJumpLatest() {
  const scroller = $("stageScroll");
  const show = Boolean(state.activeProject) && !state.scrollFollow && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 120;
  $("jumpLatestBtn").classList.toggle("hidden", !show);
}

/* ==========================================================================
   Studio panel
   ========================================================================== */

function serverLabel(name) {
  const map = {
    bootstrap: "Bootstrap",
    media: "Media",
    vision: "Vision",
    genai: "Gemini AI",
    blender: "Blender",
    capcut: "CapCut",
    adobe: "Adobe",
    resolve: "Resolve",
    pc: "PC Control",
    "explainer-video-studio": "Explainer Studio",
    "roblox-studio-builtin": "Roblox Studio MCP",
    "robloxstudio-mcp": "Roblox MCP",
    "stick-man": "Stick Man MCP",
  };
  return map[name] || (name ? name.charAt(0).toUpperCase() + name.slice(1) : "Server");
}

function relevantApps(t) {
  const apps = t.apps || [];
  const relevant = apps.filter((a) => a.builtin || a.installed);
  const order = (a) => {
    if (a.id === "ffmpeg_media") return 0;
    if (a.installed) return 1;
    return 2;
  };
  return relevant.sort((a, b) => order(a) - order(b));
}

function prettyToolLabel(name) {
  const raw = String(name || "tool");
  const map = {
    read_file: "Read file",
    write_file: "Write file",
    edit_file: "Edit file",
    run_command: "Run command",
    shell: "Shell command",
    call_mcp_tool: "MCP tool",
    list_dir: "List folder",
    grep: "Search files",
    glob: "Find files",
    invoke_subagent: "Subagent",
  };
  if (map[raw]) return map[raw];
  return raw.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function describeActiveTool(tool) {
  const name = String(tool?.name || "tool");
  const params = tool?.parameters && typeof tool.parameters === "object" ? tool.parameters : {};
  const pathStr = String(params.Path || params.path || params.file_path || params.filePath || "");
  const skillMatch = pathStr.match(/(?:^|[\\/])skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i);
  if (skillMatch) return { kind: "skill", label: skillMatch[1], meta: "skill" };
  if (name === "call_mcp_tool") {
    const sub = params.ToolName || params.tool_name || params.tool || params.name || "";
    const server = params.ServerName || params.server_name || params.server || "";
    if (sub) {
      return {
        kind: "tool",
        label: String(sub),
        meta: server ? serverLabel(String(server).replace(/^coedit_/, "")) : "tool",
      };
    }
  }
  if (name === "read_file") {
    const base = pathStr.split(/[\\/]/).filter(Boolean).pop() || "";
    return { kind: "tool", label: "read_file", meta: base };
  }
  return { kind: "tool", label: prettyToolLabel(name), meta: "" };
}

function activeOverviewItems() {
  if (!state.busy || !Array.isArray(state.streamingTools) || !state.streamingTools.length) return [];
  const seen = new Set();
  const out = [];
  for (let i = state.streamingTools.length - 1; i >= 0; i -= 1) {
    const tool = state.streamingTools[i];
    if (!tool) continue;
    const info = describeActiveTool(tool);
    const key = `${info.kind}:${String(info.label).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...info, status: toolSummary(tool), order: out.length });
  }
  out.sort((a, b) => (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) || a.order - b.order);
  return out.slice(0, 3);
}

function renderStudioOverview() {
  const section = $("overviewSection");
  const host = $("studioSummary");
  if (!section || !host) return;
  const items = activeOverviewItems();
  const meta = $("overviewMeta");
  if (!items.length) {
    section.classList.add("hidden");
    host.innerHTML = "";
    if (meta) meta.textContent = "";
    return;
  }
  section.classList.remove("hidden");
  if (meta) meta.textContent = items.some((i) => i.status === "active") ? "live" : `${items.length} main`;
  host.innerHTML = items
    .map((it) => {
      const dot = it.status === "active" ? "blue" : it.status === "error" ? "red" : "green";
      const stateLabel = it.status === "active" ? "running" : it.status === "error" ? "failed" : "done";
      const ico = it.kind === "skill" ? icon("sparkle", 12) : "";
      const metaText = it.kind === "skill" ? `skill · ${stateLabel}` : stateLabel;
      const title = [it.label, it.meta, stateLabel].filter(Boolean).join(" · ");
      return `<div class="summary-row active-tool-row" title="${esc(title)}">
        <span class="status-dot ${dot}"></span>
        <span class="row-name">${ico}${esc(it.label)}</span>
        <span class="row-meta">${esc(metaText)}</span>
      </div>`;
    })
    .join("");
}

function renderDomains() {
  const host = $("domainsList");
  if (!host) return;
  const t = state.tooling;
  if (!t) {
    host.innerHTML = `<p class="muted-line">Loading…</p>`;
    return;
  }
  const skillCount = t.skillsCount ?? (Array.isArray(t.skills) ? t.skills.length : 0);
  const skillsCountMeta = $("skillsCountMeta");
  if (skillsCountMeta) skillsCountMeta.textContent = `${skillCount} skill${skillCount === 1 ? "" : "s"}`;
  const q = state.skillQuery.trim().toLowerCase();
  const domains = (t.domains || []).map((d) => ({
    id: d.id,
    label: d.label,
    description: d.description || "",
    skills: (d.skills || []).filter((s) => !q || s.toLowerCase().includes(q) || d.label.toLowerCase().includes(q)),
  }));
  const assigned = new Set();
  for (const d of t.domains || []) for (const s of d.skills || []) assigned.add(s);
  const otherSkills = (t.skills || []).map((s) => s.id || s.name).filter((id) => !assigned.has(id) && (!q || id.toLowerCase().includes(q)));
  const visibleDomains = domains.filter((d) => d.skills.length > 0);
  if (otherSkills.length) {
    visibleDomains.push({ id: "other", label: "Other skills", description: "Helpers outside the studio domains.", skills: otherSkills });
  }
  if (!visibleDomains.length) {
    host.innerHTML = `<p class="muted-line">No skills match “${esc(state.skillQuery)}”.</p>`;
    return;
  }
  host.innerHTML = visibleDomains
    .map(
      (d) => `<details class="domain-item">
        <summary class="row">
          <span class="row-chev">${icon("chevron-right", 12)}</span>
          <span class="row-name" title="${esc(d.description)}">${esc(d.label)}</span>
          <span class="row-meta">${d.skills.length}</span>
        </summary>
        ${d.description ? `<div class="domain-desc">${esc(d.description)}</div>` : ""}
        <div class="skill-tags">${d.skills.map((s) => `<span class="skill-tag">${esc(s)}</span>`).join("")}</div>
      </details>`
    )
    .join("");
}

function renderGeminiKeyStatus() {
  const badge = $("geminiKeyBadge");
  const clearBtn = $("clearGeminiKeyBtn");
  if (!badge) return;
  const set = Boolean(state.tooling?.providers?.GEMINI_API_KEY);
  badge.textContent = set ? "SET" : "NOT SET";
  badge.className = `consent-status ${set ? "on" : "off"}`;
  if (clearBtn) clearBtn.classList.toggle("hidden", !set);
}

function renderToolchainStatus() {
  const badge = $("toolchainStatusBadge");
  const btn = $("manageToolchainBtn");
  const hint = $("toolchainHintText");
  if (!badge || !btn) return;
  const managed = state.tooling?.toolchain?.managed || {};
  const runtimes = state.tooling?.runtimes || {};
  const updates = Object.values(managed).filter((m) => m?.updateAvailable).length;
  const missingCore = ["node", "uv", "ffmpeg"].filter((k) => !runtimes[k]);
  if (!runtimes.venvReady) missingCore.push("venv");
  if (updates > 0) {
    badge.textContent = `${updates} UPDATE${updates > 1 ? "S" : ""}`;
    badge.className = "consent-status off";
    btn.textContent = "Update CoEdit runtimes…";
    if (hint) hint.textContent = "Newer managed Node, uv, or FFmpeg versions are ready to apply in ~/.coedit/tools.";
  } else if (missingCore.length > 0) {
    badge.textContent = "INCOMPLETE";
    badge.className = "consent-status off";
    btn.textContent = `Install ${missingCore.join(", ")}…`;
    if (hint) hint.textContent = "Self-contained downloads under ~/.coedit/tools (SHA-256 verified).";
  } else {
    badge.textContent = "READY";
    badge.className = "consent-status on";
    btn.textContent = "Re-verify or update runtimes";
    if (hint) hint.textContent = "Managed Node, uv, FFmpeg & Python MCP env are ready.";
  }
}

function getUpdateViewModel(st = state.updateStatus) {
  const cur = String(st?.currentVersion || "");
  const avail = st?.updateState?.available || null;
  const dl = st?.updateState?.downloaded || null;
  const sync = st?.syncState || null;
  const hasAvailable = Boolean(avail?.version && avail.version !== cur);
  const hasDownloadedReady = Boolean(
    dl?.filePath && dl?.version && dl.version !== cur && (!avail?.version || dl.version === avail.version)
  );
  const importance = String(dl?.importance || avail?.importance || "optional").toLowerCase();
  const isImportant = importance === "major" || importance === "important";
  return { cur, avail, dl, sync, hasAvailable, hasDownloadedReady, importance, isImportant };
}

function renderUpdateUI() {
  const st = state.updateStatus;
  const { avail, dl, sync, hasAvailable, hasDownloadedReady, importance, isImportant } = getUpdateViewModel(st);

  const betaToggle = $("includeBetaToggle");
  if (betaToggle && st) betaToggle.checked = Boolean(st.includeBetaUpdates);
  const syncToggle = $("autoSyncStudioToggle");
  if (syncToggle && st) syncToggle.checked = st.autoSyncStudioPack !== false;

  const checkBtn = $("checkUpdatesBtn");
  if (checkBtn) {
    checkBtn.disabled = state.updateCheckBusy || state.updateDownloadBusy;
    checkBtn.textContent = state.updateCheckBusy ? "Checking…" : "Check for updates";
  }
  const syncBtn = $("syncStudioPackBtn");
  if (syncBtn) {
    syncBtn.disabled = state.studioSyncBusy;
    syncBtn.textContent = state.studioSyncBusy ? "Syncing…" : "Sync skills & MCPs";
  }

  const appBadge = $("appUpdateBadge");
  const appText = $("appUpdateStatusText");
  const applyBtn = $("applyAppUpdateBtn");
  if (appBadge && appText && applyBtn) {
    if (state.updateDownloadBusy) {
      appBadge.textContent = "DOWNLOADING";
      appBadge.className = "consent-status off";
      appText.textContent = `Downloading ${avail?.tag || "update"} and verifying SHA-256 checksum…`;
      applyBtn.classList.remove("hidden");
      applyBtn.disabled = true;
      applyBtn.textContent = "Downloading…";
    } else if (hasDownloadedReady) {
      appBadge.textContent = "READY TO INSTALL";
      appBadge.className = "consent-status on";
      appText.textContent = `CoEdit v${dl.version} downloaded and SHA-256 verified (${dl.assetName || "installer"}). Click Restart / Install to open the unsigned installer.`;
      applyBtn.classList.remove("hidden");
      applyBtn.disabled = false;
      applyBtn.textContent = "Restart / Install";
    } else if (hasAvailable) {
      appBadge.textContent =
        importance === "major" ? "MAJOR UPDATE" : importance === "important" ? "IMPORTANT" : "UPDATE AVAILABLE";
      appBadge.className = "consent-status on";
      appText.textContent = `${avail.name || avail.tag || `v${avail.version}`} (${importance}) is available for ${st?.platform || "this OS"} (${avail.asset?.name || "installer"}).`;
      applyBtn.classList.remove("hidden");
      applyBtn.disabled = false;
      applyBtn.textContent = "Download update";
    } else {
      applyBtn.classList.add("hidden");
      if (st?.updateState?.lastError) {
        appBadge.textContent = "CHECK ISSUE";
        appBadge.className = "consent-status off";
        appText.textContent = `Could not reach release check (${st.updateState.lastError}). Current version: v${st?.currentVersion || "—"}.`;
      } else {
        appBadge.textContent = "UP TO DATE";
        appBadge.className = "consent-status off";
        const checkedNote = st?.updateState?.lastCheckedAtMs
          ? ` Last checked ${relTime(st.updateState.lastCheckedAtMs)}.`
          : "";
        appText.textContent = st
          ? `Running v${st.currentVersion} (${st.includeBetaUpdates ? "beta + main" : "stable"} channel).${checkedNote}`
          : "Checking update status…";
      }
    }
  }

  const syncBadge = $("studioSyncBadge");
  const syncText = $("studioSyncStatusText");
  if (syncBadge && syncText) {
    const activePack = sync?.installedPackVersion || st?.installedPackVersion || "";
    if (state.studioSyncBusy) {
      syncBadge.textContent = "SYNCING";
      syncBadge.className = "consent-status off";
      syncText.textContent = "Downloading and verifying studio skills & MCP pack…";
    } else if (sync?.requiresAppUpdate && sync?.minAppVersion) {
      syncBadge.textContent = "APP UPDATE NEEDED";
      syncBadge.className = "consent-status off";
      syncText.textContent = `Skill pack ${sync.availablePackVersion || "latest"} requires CoEdit v${sync.minAppVersion} or newer.`;
    } else if (sync?.lastError) {
      syncBadge.textContent = "SYNC ISSUE";
      syncBadge.className = "consent-status off";
      syncText.textContent = `Last skill sync notice: ${sync.lastError}. Local bundled skills remain active.`;
    } else if (activePack) {
      syncBadge.textContent = `PACK ${activePack}`;
      syncBadge.className = "consent-status on";
      syncText.textContent = `First-party skills & MCPs synced (${sync?.lastSyncedAtMs ? relTime(sync.lastSyncedAtMs) : "active"}). Custom servers untouched.`;
    } else {
      syncBadge.textContent = "BUNDLED";
      syncBadge.className = "consent-status off";
      syncText.textContent = "Using bundled skills & MCP definitions. Sync checks pull updates without reinstalling the app.";
    }
  }

  const dot = $("settingsUpdatesDot");
  if (dot) dot.classList.toggle("hidden", !(hasDownloadedReady || hasAvailable || Boolean(sync?.requiresAppUpdate)));

  const banner = $("updateBanner");
  if (!banner) return;
  const bannerKey = hasDownloadedReady
    ? `dl:${dl.version}`
    : hasAvailable
      ? `avail:${avail.version}`
      : sync?.requiresAppUpdate
        ? `sync:${sync.minAppVersion}`
        : "";
  if (!bannerKey || state.updateBannerDismissedKey === bannerKey) {
    banner.classList.add("hidden");
    banner.dataset.bannerKey = "";
    return;
  }
  banner.dataset.bannerKey = bannerKey;
  banner.classList.remove("hidden", "ready", "important");
  const badgeEl = $("updateBannerBadge");
  const titleEl = $("updateBannerTitle");
  const subEl = $("updateBannerSub");
  const primaryBtn = $("bannerPrimaryUpdateBtn");
  if (hasDownloadedReady) {
    banner.classList.add("ready");
    if (isImportant) banner.classList.add("important");
    if (badgeEl) badgeEl.textContent = isImportant ? "IMPORTANT READY" : "UPDATE READY";
    if (titleEl) titleEl.textContent = `Install CoEdit v${dl.version}`;
    if (subEl) subEl.textContent = "SHA-256 verified. Restart to open installer.";
    if (primaryBtn) {
      primaryBtn.textContent = "Restart / Install";
      primaryBtn.disabled = false;
    }
  } else if (hasAvailable) {
    if (isImportant) banner.classList.add("important");
    if (badgeEl) {
      badgeEl.textContent =
        importance === "major" ? "MAJOR UPDATE" : importance === "important" ? "IMPORTANT UPDATE" : "UPDATE AVAILABLE";
    }
    if (titleEl) titleEl.textContent = `CoEdit v${avail.version}`;
    if (subEl) {
      subEl.textContent = state.updateDownloadBusy
        ? "Downloading & verifying SHA-256…"
        : isImportant
          ? "Important update — downloading quietly."
          : "Optional release available on GitHub.";
    }
    if (primaryBtn) {
      primaryBtn.textContent = state.updateDownloadBusy ? "Downloading…" : "Download";
      primaryBtn.disabled = state.updateDownloadBusy;
    }
  } else if (sync?.requiresAppUpdate) {
    banner.classList.add("important");
    if (badgeEl) badgeEl.textContent = "SKILLS SYNC";
    if (titleEl) titleEl.textContent = `Update to v${sync.minAppVersion}+`;
    if (subEl) subEl.textContent = "Required for newer skills & MCP updates.";
    if (primaryBtn) {
      primaryBtn.textContent = "Check update";
      primaryBtn.disabled = state.updateCheckBusy;
    }
  }
}

async function refreshUpdateStatus() {
  if (!state.client) return null;
  try {
    const res = await state.client.getUpdateStatus();
    if (res?.ok) state.updateStatus = res;
  } catch {}
  renderUpdateUI();
  return state.updateStatus;
}

async function checkUpdatesAction({ silent = false, autoDownloadIfImportant = true } = {}) {
  if (!state.client || state.updateCheckBusy) return null;
  state.updateCheckBusy = true;
  renderUpdateUI();
  try {
    const res = await state.client.checkUpdates({ autoDownloadIfImportant, waitDownload: false });
    await refreshUpdateStatus();
    if (!silent) {
      if (res?.available?.version) {
        const msg = res.available.autoDownload
          ? `Important update v${res.available.version} found — downloading in background.`
          : `Update v${res.available.version} is available to download.`;
        showToast("info", msg);
      } else {
        showToast("good", `CoEdit Studio is up to date (v${res?.currentVersion || state.updateStatus?.currentVersion || ""}).`);
      }
    }
    return res;
  } catch (err) {
    await refreshUpdateStatus();
    if (!silent) showToast("danger", err?.message || "Could not check for updates.");
    return null;
  } finally {
    state.updateCheckBusy = false;
    renderUpdateUI();
  }
}

async function triggerPrimaryUpdateAction() {
  if (!state.client) return;
  const { avail, dl, sync, hasAvailable, hasDownloadedReady } = getUpdateViewModel();
  if (hasDownloadedReady) {
    if (!window.coeditDesktop?.installUpdate) {
      showToast("info", `Installer verified at ${dl.filePath}. Run from the desktop app to launch.`);
      return;
    }
    try {
      const res = await window.coeditDesktop.installUpdate(dl.filePath);
      if (res?.ok) {
        showToast("good", res.message || "Launching verified installer…");
      } else {
        showToast("danger", res?.error || "Could not open the downloaded installer.");
      }
    } catch (err) {
      showToast("danger", err?.message || "Installer launch failed.");
    }
    return;
  }
  if (hasAvailable) {
    if (state.updateDownloadBusy) return;
    state.updateDownloadBusy = true;
    renderUpdateUI();
    try {
      const dlRes = await state.client.downloadUpdate(avail);
      await refreshUpdateStatus();
      if (dlRes?.ok) {
        showToast("good", `v${avail.version} downloaded & SHA-256 verified — click Restart / Install.`);
      } else {
        showToast("danger", dlRes?.error || "Download failed verification.");
      }
    } catch (err) {
      await refreshUpdateStatus();
      showToast("danger", err?.message || "Could not download update.");
    } finally {
      state.updateDownloadBusy = false;
      renderUpdateUI();
    }
    return;
  }
  if (sync?.requiresAppUpdate) {
    await checkUpdatesAction({ silent: false, autoDownloadIfImportant: true });
  }
}

async function syncStudioPackAction({ silent = false, applyAlways = false } = {}) {
  if (!state.client || state.studioSyncBusy) return null;
  state.studioSyncBusy = true;
  renderUpdateUI();
  try {
    const res = applyAlways
      ? await state.client.applyStudioSync({ force: false })
      : await state.client.checkStudioSync({ autoApply: true, force: false });
    await refreshUpdateStatus();
    if (res?.applied) await refreshTooling();
    if (!silent) {
      if (res?.requiresAppUpdate) {
        showToast("warning", `Skill pack needs CoEdit v${res.minAppVersion} or newer.`);
      } else if (res?.applied) {
        showToast("good", `Synced studio pack (${res.filesCount || 0} updated).`);
      } else if (res?.upToDate) {
        showToast("good", "Skills & built-in MCP tools are already up to date.");
      }
    }
    return res;
  } catch (err) {
    await refreshUpdateStatus();
    if (!silent) showToast("danger", err?.message || "Could not sync skills & MCPs.");
    return null;
  } finally {
    state.studioSyncBusy = false;
    renderUpdateUI();
  }
}

async function runBackgroundUpdateAndSync() {
  const st = await refreshUpdateStatus();
  if (!st || st.skipStartupCheck) return;
  if (st.autoSyncStudioPack !== false) {
    await syncStudioPackAction({ silent: true, applyAlways: false }).catch(() => {});
  }
  await checkUpdatesAction({ silent: true, autoDownloadIfImportant: true }).catch(() => {});
}

function renderWorkersAndLock() {
  const t = state.tooling;
  if (!t) return;
  const wList = $("workersList");
  const wGroup = $("workersGroup");
  if (!wList || !wGroup) return;
  const workers = t.workers || [];
  const lockActive = Boolean(t.uiLock?.locked);
  const hasWorkers = workers.length > 0 || lockActive;
  wGroup.classList.toggle("hidden", !hasWorkers);
  if (hasWorkers) {
    let html = "";
    if (lockActive) {
      html += `<div class="worker-row">
        <span class="status-dot yellow"></span>
        <span class="row-name">GUI lock · ${esc(t.uiLock.lock?.app_name || "active")}</span>
        <button type="button" class="link-btn" data-release-lock>Release</button>
      </div>`;
    }
    for (const w of workers) {
      const done = String(w.state || "").toUpperCase() === "DONE" || String(w.state || "").toUpperCase() === "COMPLETED";
      html += `<div class="worker-row">
        <span class="status-dot ${done ? "green" : "blue"}"></span>
        <span class="row-name">${esc(w.role || w.typeName || "Worker")}</span>
        <span class="row-meta">${esc(done ? "DONE" : w.state || "ACTIVE")}</span>
      </div>`;
    }
    wList.innerHTML = html;
  } else {
    wList.innerHTML = "";
  }
}

function renderConsentList() {
  const t = state.tooling;
  const host = $("consentList");
  if (!t || !host) return;
  const grants = t.consent?.grants || {};
  const renderedKeys = new Set();
  const consentHtml = CONSENT_DEFS.map((def) => {
    renderedKeys.add(def.key);
    const on = Boolean(grants[def.key]?.granted);
    return `<label class="consent-row">
      <div class="consent-text">
        <div class="consent-title-row">
          <span class="consent-title">${esc(def.label)}</span>
          <span class="consent-status ${on ? "on" : "off"}">${on ? "ALLOWED" : "OFF"}</span>
        </div>
        <span class="consent-desc">${esc(def.desc)}</span>
      </div>
      <span class="switch">
        <input type="checkbox" data-consent-key="${esc(def.key)}" ${on ? "checked" : ""} aria-label="Allow ${esc(def.label)}" />
        <span class="switch-track"></span>
      </span>
    </label>`;
  }).join("");
  const extraGrants = Object.keys(grants)
    .filter((k) => !renderedKeys.has(k) && grants[k]?.granted)
    .map(
      (k) => `<label class="consent-row">
        <div class="consent-text">
          <div class="consent-title-row">
            <span class="consent-title">${esc(k)}</span>
            <span class="consent-status on">ALLOWED</span>
          </div>
          <span class="consent-desc">Granted earlier in this workspace.</span>
        </div>
        <span class="switch">
          <input type="checkbox" data-consent-key="${esc(k)}" checked aria-label="Allow ${esc(k)}" />
          <span class="switch-track"></span>
        </span>
      </label>`
    )
    .join("");
  host.innerHTML = consentHtml + extraGrants;
}

function renderQaLog() {
  const t = state.tooling;
  const listEl = $("qaLogList");
  const metaEl = $("qaCountMeta");
  if (!t || !listEl || !metaEl) return;
  const allHist = t.qaState?.history || [];
  const hist = allHist.slice(-15).reverse();
  metaEl.textContent = String(allHist.length);
  if (!hist.length) {
    listEl.innerHTML = `<p class="muted-line">Nothing checked yet.</p>`;
  } else {
    listEl.innerHTML = hist
      .map((h) => {
        const b = qaBadge(h);
        const kind = String(h.kind || "check").replaceAll("_", " ");
        const name = String(h.target_path || "").split(/[\\/]/).pop() || "file";
        return `<div class="qa-row">
          <div class="qa-info">
            <span class="qa-kind">${esc(kind)} · ${esc(relTime(h.timestamp_ms))}</span>
            <span class="qa-name" title="${esc(h.target_path || "")}">${esc(name)}</span>
          </div>
          <span class="badge ${b.cls}">${b.label}</span>
        </div>`;
      })
      .join("");
  }
}

function renderToolingPanel() {
  const t = state.tooling;
  if (!t) return;
  renderGeminiKeyStatus();
  renderToolchainStatus();

  const servers = t.servers || [];
  const enabledCount = servers.filter((s) => !state.disabledServers.has(s.name || "")).length;
  const skillCount = t.skillsCount ?? (Array.isArray(t.skills) ? t.skills.length : 0);
  const serverMetaStr = enabledCount < servers.length ? `${enabledCount}/${servers.length} servers` : `${servers.length} servers`;
  $("toolingCountsMeta").textContent = `${serverMetaStr} · ${skillCount} skills`;
  const serversCount = $("settingsServersCount");
  if (serversCount) serversCount.textContent = enabledCount < servers.length ? `${enabledCount}/${servers.length}` : String(servers.length);
  const skillsCount = $("settingsSkillsCount");
  if (skillsCount) skillsCount.textContent = String(skillCount);

  renderWorkersAndLock();

  // MCP servers with local on/off controllers (preserve expanded details across toggles)
  const expandedServers = new Set(
    Array.from($("serversList").querySelectorAll("details.server-details[open]"))
      .map((d) => d.closest("[data-server]")?.dataset?.server)
      .filter(Boolean)
  );
  $("serversList").innerHTML = servers
    .map((s) => {
      const name = s.name || "";
      const off = state.disabledServers.has(name);
      const isOpen = expandedServers.has(name);
      const statusClass = off ? "grey" : s.status === "error" ? "red" : s.status === "off" ? "grey" : "green";
      const tools = Array.isArray(s.tools) ? s.tools : [];
      const meta = off ? "OFF" : `${s.toolsCount ?? tools.length} tools`;
      return `<div class="server-item${off ? " off" : ""}" data-server="${esc(name)}">
        <div class="server-main">
          <details class="server-details"${isOpen ? " open" : ""}>
            <summary class="row">
              <span class="status-dot ${statusClass}"></span>
              <span class="row-name">${esc(serverLabel(name))}</span>
              <span class="row-meta">${esc(String(meta))}</span>
              <span class="row-chev">${icon("chevron-right", 12)}</span>
            </summary>
            <div class="server-tools">${
              tools.length
                ? tools.map((n) => `<span class="tool-chip">${esc(n)}</span>`).join("")
                : `<span class="muted-line" style="margin:0">No tools listed.</span>`
            }</div>
          </details>
          <label class="switch" title="${off ? "Turn this server on" : "Turn this server off"}">
            <input type="checkbox" data-server-toggle="${esc(name)}" ${off ? "" : "checked"} aria-label="Enable ${esc(serverLabel(name))} server" />
            <span class="switch-track"></span>
          </label>
        </div>
      </div>`;
    })
    .join("");

  // Skills domains
  renderDomains();

  const osHost = $("osPermissionsList");
  if (osHost) {
    const perms = t.osPermissions || t.preflight?.os_permissions || null;
    const rows = [];
    if (state.platform === "darwin") {
      const axOk = Boolean(perms?.accessibility);
      const srOk = Boolean(perms?.screen_recording);
      const nativeOk = Boolean(perms?.native_ax_helper);
      rows.push({
        label: "macOS Accessibility",
        ok: axOk,
        detail: axOk ? (nativeOk ? "Granted (Native AX Ready)" : "Granted") : "Enable in System Settings",
        openUrl: !axOk ? perms?.settings_urls?.accessibility || "" : "",
      });
      rows.push({
        label: "Screen Recording",
        ok: srOk,
        detail: srOk ? "Granted" : "Enable in System Settings",
        openUrl: !srOk ? perms?.settings_urls?.screen_recording || "" : "",
      });
    } else if (state.platform === "win32") {
      const uiaOk = Boolean(perms?.ready ?? perms?.uiautomation_ready);
      rows.push({
        label: "Windows UI Automation",
        ok: uiaOk,
        detail: uiaOk ? "Ready" : "Run setup to install uiautomation",
        openUrl: "",
      });
    }
    const cdpOk = Boolean(t.browser?.chromeCdpReady || t.browser?.chromeDevtools || t.browser?.opencodeBrowse);
    rows.push({
      label: "Web App / Chrome CDP Control",
      ok: cdpOk,
      detail: cdpOk ? "Persistent profile & fast upload ready" : "Install Chrome or Chromium",
      openUrl: "",
    });
    osHost.innerHTML = rows
      .map(
        (r) => `<div class="app-item">
          <div class="app-row">
            <span class="status-dot ${r.ok ? "green" : "yellow"}"></span>
            <span class="row-name">${esc(r.label)}</span>
            <span class="app-state ${r.ok ? "ready" : "missing"}">${esc(r.detail)}</span>
            ${r.openUrl ? `<button type="button" class="btn btn-secondary btn-sm" data-open-url="${esc(r.openUrl)}">Open Settings</button>` : ""}
          </div>
        </div>`
      )
      .join("");
  }

  // Apps / This machine
  const apps = relevantApps(t);
  const readyCount = apps.filter((a) => a.installed).length;
  const runtimes = t.runtimes || {};
  const coreMissing = !runtimes.ffmpeg || !runtimes.ffprobe || !runtimes.python;
  $("machineSummaryMeta").textContent = `${readyCount}/${apps.length} ready`;
  $("readinessLabel").textContent = `${readyCount} of ${apps.length} ready`;
  $("readinessDot").className = `status-dot ${coreMissing ? "red" : readyCount < apps.length ? "yellow" : "green"}`;

  const plat = state.platform;
  $("appsList").innerHTML = apps
    .map((app) => {
      const name = friendlyAppName(app);
      if (app.installed) {
        const isCoreBuiltin = app.id === "ffmpeg_media";
        const surfaceNote =
          app.id === "roblox_studio"
            ? "Enable Studio MCP in Assistant settings"
            : appTierLabel(app);
        return `<div class="app-item">
          <div class="app-row" title="${esc([app.executable, surfaceNote].filter(Boolean).join(" · "))}">
            <span class="status-dot green"></span>
            <span class="row-name">${esc(name)}${app.id === "roblox_studio" ? `<span class="app-sub-note">${esc(surfaceNote)}</span>` : ""}</span>
            <span class="app-state ${isCoreBuiltin ? "core" : "ready"}">${isCoreBuiltin ? "BUILT-IN" : "READY"}</span>
          </div>
        </div>`;
      }
      const isCore = app.id === "ffmpeg_media";
      const hint = installHint(app.id, plat);
      const open = state.openAppHint === app.id;
      const stateLabel = isCore ? "REQUIRED" : "NOT INSTALLED";
      const stateCls = isCore ? "required" : "missing";
      if (!hint) {
        return `<div class="app-item">
          <div class="app-row" title="${esc(appTierLabel(app))}">
            <span class="status-dot ${isCore ? "red" : "yellow"}"></span>
            <span class="row-name">${esc(name)}</span>
            <span class="app-state ${stateCls}">${stateLabel}</span>
          </div>
        </div>`;
      }
      return `<div class="app-item">
        <button type="button" class="app-row" data-app-hint="${esc(app.id)}" aria-expanded="${open}">
          <span class="status-dot ${isCore ? "red" : "yellow"}"></span>
          <span class="row-name">${esc(name)}</span>
          <span class="app-state ${stateCls}">${stateLabel}</span>
        </button>
        ${
          open
            ? `<div class="app-hint">
                <code>${esc(hint)}</code>
                <button type="button" class="btn btn-secondary btn-sm" data-copy-text="${esc(hint)}">${icon("copy", 12)}<span>Copy</span></button>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  renderConsentList();
  renderQaLog();
}

function renderReadinessRail() {
  const host = $("railStatus");
  if (!host) return;
  const t = state.tooling;
  if (!t) {
    host.innerHTML = "";
    return;
  }
  const apps = relevantApps(t);
  const ready = apps.filter((a) => a.installed).length;
  const runtimes = t.runtimes || {};
  const coreMissing = !runtimes.ffmpeg || !runtimes.ffprobe || !runtimes.python;
  const dotCls = coreMissing ? "red" : ready < apps.length ? "yellow" : "green";
  const serverErr = (t.servers || []).some((s) => s.status === "error");
  const lock = Boolean(t.uiLock?.locked);
  host.innerHTML = `
    <span class="status-dot ${dotCls}" title="${esc(`${ready} of ${apps.length} creative apps ready`)}"></span>
    <span class="status-dot ${serverErr ? "red" : "green"}" title="${esc(`${(t.servers || []).length} MCP servers`)}"></span>
    ${lock ? `<span class="status-dot yellow" title="GUI lock active"></span>` : ""}`;
}

/* ==========================================================================
   Composer, attachments, send / stop, console
   ========================================================================== */

function autoGrowInput() {
  const input = $("promptInput");
  input.style.height = "auto";
  input.style.height = `${Math.min(184, input.scrollHeight)}px`;
}

function hasAttachableFiles() {
  return state.pendingAttachments.some((a) => !a.rejected);
}

function updateSendEnabled() {
  const input = $("promptInput");
  $("sendBtn").disabled = !input.value.trim() && !hasAttachableFiles();
  $("sendBtn").title = state.busy
    ? state.midWorkMode === "queue"
      ? "Queue message after current step"
      : "Adjust active work right now (Enter)"
    : "Send (Enter)";
}

function updateBusyUI() {
  const busy = state.busy;
  $("busyBarWrap").classList.toggle("hidden", !busy);
  $("abortBtn").classList.toggle("hidden", !busy);
  const modeBtn = $("midModeToggle");
  if (modeBtn) {
    modeBtn.classList.toggle("hidden", !busy);
    modeBtn.textContent = state.midWorkMode === "queue" ? "Queue next" : "Steer now";
  }
  const input = $("promptInput");
  if (input && !input.value) {
    const tweakActive = Boolean(state.pendingTweakGate && state.pendingTweakGate.slug === state.activeSlug);
    input.placeholder = busy
      ? state.midWorkMode === "queue"
        ? "Add a follow-up step to run after this finishes…"
        : "Adjust CoEdit mid-work (it adapts right away)…"
      : tweakActive
      ? "Describe what to change — press Enter to apply tweak…"
      : "Describe what you want…";
  }
  if (busy) {
    startBusyTicker();
  } else {
    stopBusyTicker();
  }
  updateSendEnabled();
  if (busy) updateBusyLabel();
}

function updateBusyLabel() {
  const elapsed = state.busyStartedAt ? Math.max(0, Math.floor((Date.now() - state.busyStartedAt) / 1000)) : 0;
  const status = state.busyStatus || "Working…";
  $("busyStatusLabel").textContent = `${status} · ${elapsed}s`;
}

function startBusyTicker() {
  if (state.busyTimer) return;
  state.busyTimer = setInterval(() => {
    if (!state.busy) return stopBusyTicker();
    updateBusyLabel();
    if (document.getElementById("liveSlot")) renderLiveBlock();
  }, 1000);
}

function stopBusyTicker() {
  if (state.busyTimer) {
    clearInterval(state.busyTimer);
    state.busyTimer = null;
  }
}

function renderPendingAttachments() {
  const wrap = $("attachmentTiles");
  if (!state.pendingAttachments.length) {
    wrap.classList.add("hidden");
    wrap.innerHTML = "";
    $("composerBox").classList.remove("attaching");
    updateSendEnabled();
    return;
  }
  wrap.classList.remove("hidden");
  $("composerBox").classList.add("attaching");
  wrap.innerHTML =
    state.pendingAttachments
      .map((att, idx) => {
        if (att.rejected) {
          return `<div class="att-tile rejected" title="${esc(att.reason || "Unsupported file")}">
            <span>${icon("alert-triangle", 13)}</span>
            <span>${esc(att.reason || `Unsupported: ${att.name || "file"}`)}</span>
            <button type="button" class="att-remove" data-att-remove="${idx}" aria-label="Dismiss">${icon("x", 12)}</button>
          </div>`;
        }
        const kind = att.kind || attachKind(att);
        const thumb = att.thumbUrl
          ? `<img src="${esc(att.thumbUrl)}" alt="" />`
          : icon(kindIcon(kind), 18);
        const badge = att.thumbUrl ? `<span class="att-kind-badge">${icon(kindIcon(kind), 9)}</span>` : "";
        const sub = [kind, fmtBytes(att.sizeBytes)].filter(Boolean).join(" · ");
        return `<div class="att-tile" title="${esc(att.name)}">
          <span class="att-thumb">${thumb}${badge}</span>
          <span class="att-meta">
            <span class="att-name">${esc(att.name || "file")}</span>
            <span class="att-sub">${esc(sub)}</span>
          </span>
          <button type="button" class="att-remove" data-att-remove="${idx}" aria-label="Remove ${esc(att.name || "file")}">${icon("x", 12)}</button>
        </div>`;
      })
      .join("") +
    `<button type="button" class="att-add" data-add-files title="Add more files" aria-label="Add more files">${icon("plus", 16)}</button>`;
  updateSendEnabled();
}

function appendConsoleLine(line) {
  const log = $("consoleLog");
  if (!log) return;
  state.consoleLines.push(line);
  if (state.consoleLines.length > 400) state.consoleLines = state.consoleLines.slice(-300);
  log.textContent = state.consoleLines.join("\n");
  log.scrollTop = log.scrollHeight;
}

const SUPPORTED_ATTACH_EXTS = new Set([
  "mp4", "mov", "webm", "mkv", "avi", "m4v",
  "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "tiff",
  "mp3", "wav", "m4a", "aac", "flac", "ogg",
  "glb", "gltf", "obj", "fbx", "stl",
  "txt", "md", "srt", "ass", "vtt", "json", "fcpxml", "otio",
]);

let attachmentSeq = 0;

function attachExt(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name || ""));
  return match ? match[1].toLowerCase() : "";
}

function makeVideoFrame(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    let settled = false;
    const timer = setTimeout(() => finish(null), 3000);
    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        video.removeAttribute("src");
        video.load();
      } catch {}
      URL.revokeObjectURL(url);
      resolve(value);
    }
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = url;
    video.addEventListener("loadeddata", () => {
      try {
        video.currentTime = Math.min(0.15, Math.max(0.01, (video.duration || 1) * 0.1));
      } catch {
        finish(null);
      }
    });
    video.addEventListener("seeked", () => {
      try {
        const width = 160;
        const ratio = (video.videoHeight || 9) / (video.videoWidth || 16);
        const height = Math.max(1, Math.round(width * ratio));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(video, 0, 0, width, height);
        finish(canvas.toDataURL("image/jpeg", 0.72));
      } catch {
        finish(null);
      }
    });
    video.addEventListener("error", () => finish(null));
  });
}

function revokeAttachment(entry) {
  if (entry?.objectUrl) {
    try {
      URL.revokeObjectURL(entry.objectUrl);
    } catch {}
  }
}

function addPendingFiles(files, explicitPaths = []) {
  const fileList = files ? Array.from(files) : [];
  let pathList = Array.isArray(explicitPaths) ? [...explicitPaths] : [];
  if (!pathList.length && fileList.length && window.coeditDesktop?.getPathsForFiles) {
    try {
      pathList = window.coeditDesktop.getPathsForFiles(fileList) || [];
    } catch {
      pathList = [];
    }
  }
  if (!fileList.length && !pathList.length) return;

  const added = [];
  if (fileList.length) {
    fileList.forEach((file, index) => {
      const name = file.name || `file-${index + 1}`;
      const ext = attachExt(name);
      if (!SUPPORTED_ATTACH_EXTS.has(ext)) {
        added.push({
          id: `att-${++attachmentSeq}`,
          rejected: true,
          name,
          reason: `Unsupported: ${ext ? `.${ext}` : "that file"} — CoEdit takes video, image, audio, 3D, and text.`,
        });
        return;
      }
      added.push({
        id: `att-${++attachmentSeq}`,
        file,
        path: pathList[index] || "",
        name,
        sizeBytes: file.size,
        kind: attachKind(name),
        thumbUrl: null,
        objectUrl: null,
      });
    });
  } else {
    pathList.forEach((filePath) => {
      const name = String(filePath || "").split(/[\\/]/).pop() || "file";
      const ext = attachExt(name);
      if (!SUPPORTED_ATTACH_EXTS.has(ext)) {
        added.push({
          id: `att-${++attachmentSeq}`,
          rejected: true,
          name,
          reason: `Unsupported: ${ext ? `.${ext}` : "that file"}`,
        });
        return;
      }
      added.push({
        id: `att-${++attachmentSeq}`,
        path: filePath,
        name,
        kind: attachKind(name),
        thumbUrl: null,
        objectUrl: null,
      });
    });
  }

  state.pendingAttachments.push(...added);
  renderPendingAttachments();

  const queue = added.filter((e) => e.file && (e.kind === "image" || e.kind === "video"));
  const maxConcurrentThumbs = 3;
  let qIdx = 0;
  const runThumbWorker = async () => {
    while (qIdx < queue.length) {
      const entry = queue[qIdx++];
      if (!state.pendingAttachments.includes(entry)) continue;
      let thumb = null;
      if (entry.kind === "image") {
        try {
          entry.objectUrl = URL.createObjectURL(entry.file);
          thumb = entry.objectUrl;
        } catch {
          thumb = null;
        }
      } else {
        thumb = await makeVideoFrame(entry.file);
      }
      if (!state.pendingAttachments.includes(entry)) {
        revokeAttachment(entry);
        continue;
      }
      entry.thumbUrl = thumb;
      renderPendingAttachments();
    }
  };
  const workerCount = Math.min(maxConcurrentThumbs, queue.length);
  for (let i = 0; i < workerCount; i += 1) {
    void runThumbWorker();
  }

  $("promptInput").focus();
}

async function materializeAttachments(slug, entries) {
  const merged = { accepted: [], rejected: [] };
  const byPath = entries.filter((e) => e.path);
  const byFile = entries.filter((e) => !e.path && e.file);
  if (byPath.length) {
    const result = await state.client.importPaths(slug, byPath.map((e) => e.path));
    merged.accepted.push(...(result.accepted || []));
    merged.rejected.push(...(result.rejected || []));
  }
  if (byFile.length) {
    const result = await state.client.uploadFiles(slug, byFile.map((e) => e.file));
    merged.accepted.push(...(result.accepted || []));
    merged.rejected.push(...(result.rejected || []));
  }
  return merged;
}

async function sendCurrentPrompt() {
  if (!state.client || state.sendInFlight) return;
  const input = $("promptInput");
  const rawText = input.value.trim();
  const entries = state.pendingAttachments.filter((a) => !a.rejected);
  if (!rawText && !entries.length) return;

  state.sendInFlight = true;
  const wasBusy = Boolean(state.busy);
  const midMode = wasBusy ? state.midWorkMode : "queue";
  const isSteering = wasBusy && midMode === "steer";

  state.busy = true;
  if (!wasBusy || isSteering) state.busyStartedAt = Date.now();
  state.busyStatus = entries.length
    ? "Adding your files…"
    : isSteering
    ? "Adjusting direction…"
    : wasBusy
    ? "Queued follow-up…"
    : "Starting the engine…";
  updateBusyUI();

  let draftCleared = false;
  try {
    let slug = state.activeSlug;
    let newlyCreatedProject = null;
    if (!slug) {
      const created = await state.client.createProject({
        prompt: rawText || entries[0]?.name || "new-project",
      });
      slug = created.project.slug;
      newlyCreatedProject = created.project;
      refreshProjects().catch(() => {});
    }

    let attachmentMeta = [];
    if (entries.length) {
      const result = await materializeAttachments(slug, entries);
      attachmentMeta = (result.accepted || []).map((item) => ({
        name: item.name,
        bucket: item.bucket || "inputs",
        kind: item.kind || attachKind(item),
        sizeBytes: item.sizeBytes,
      }));
      if (result.rejected?.length) {
        showToast("warning", result.rejected[0].reason || "Some files were skipped.");
      }
      if (!attachmentMeta.length && !rawText) {
        if (!wasBusy) state.busy = false;
        updateBusyUI();
        showToast("warning", "Those files couldn't be added — try another format.");
        return;
      }
    }

    const savedPromptText = input.value;
    const pendingTweak =
      state.pendingTweakGate && state.pendingTweakGate.slug === slug ? { ...state.pendingTweakGate } : null;
    if (pendingTweak && rawText && !entries.length && !wasBusy) {
      state.pendingTweakGate = null;
      input.placeholder = "Ask CoEdit AI anything, or describe what you want to make…";
      for (const entry of state.pendingAttachments) revokeAttachment(entry);
      state.pendingAttachments = [];
      renderPendingAttachments();
      input.value = "";
      autoGrowInput();
      const ok = pendingTweak.isDelivery
        ? await reviseCurrentProject("edit_only", rawText)
        : await approveCheckpoint(pendingTweak.gate, false, null, rawText);
      if (!ok && !input.value.trim()) {
        input.value = savedPromptText;
        autoGrowInput();
        updateSendEnabled();
      }
      return;
    }

    for (const entry of state.pendingAttachments) revokeAttachment(entry);
    state.pendingAttachments = [];
    renderPendingAttachments();
    input.value = "";
    autoGrowInput();
    draftCleared = true;

    if (state.activeSlug !== slug) {
      state.activeSlug = slug;
      if (newlyCreatedProject) {
        state.activeProject = newlyCreatedProject;
        if (!state.projects.some((p) => p.slug === newlyCreatedProject.slug)) {
          state.projects = [newlyCreatedProject, ...state.projects];
        }
      }
      state.errorNotice = "";
      renderSidebarProjects();
      renderRailProjects();
    }
    state.busy = true;
    if (!wasBusy || isSteering) {
      state.busyStartedAt = Date.now();
      state.streamingText = "";
      state.streamingTools = [];
      state.toolStartTimes.clear();
    }
    state.busyStatus = isSteering ? "Adjusting direction…" : wasBusy ? "Queued follow-up…" : "Starting the engine…";
    state.errorNotice = "";
    state.scrollFollow = true;
    updateBusyUI();
    renderActiveStage();

    const driver = $("cliDriverSelect").value;
    const driverCfg = getDriverCliSettings(driver);
    const isFreshBrainStart = Boolean(newlyCreatedProject) && !wasBusy && !isSteering && (Boolean(rawText) || attachmentMeta.length > 0);
    const shouldMediateThroughBrain =
      !wasBusy &&
      !isSteering &&
      (Boolean(rawText) || attachmentMeta.length > 0);
    if (shouldMediateThroughBrain) {
      if (isFreshBrainStart) {
        state.intakeDraftAnswers = {};
        state.planEditOpen = false;
      }
      state.busyStatus = "CoEdit AI is thinking…";
      updateBusyUI();
      try {
        const turnRes = await state.client.sendBrainTurn(slug, {
          prompt: rawText,
          attachments: attachmentMeta,
          driver,
          model: driverCfg.model || "",
          effort: driverCfg.effort || "",
          fromFreshTurn: isFreshBrainStart,
        });
        if (turnRes?.ok) {
          if (turnRes.brainUnavailable) {
            showToast("info", "Brain 2.1 model offline — sent directly to your CLI agent.");
          }
          const resolvedSyncModes = ["chat", "clarify", "fast_preset", "plan", "tool_direct"];
          const isSyncDone = resolvedSyncModes.includes(turnRes.mode);
          if (turnRes.mode === "consult_agent") {
            state.busyStatus = "CoEdit AI is checking with your agent…";
            updateBusyUI();
          } else if (isSyncDone) {
            state.busy = false;
            updateBusyUI();
          }
          refreshProjects().catch(() => {});
          await refreshActiveDetail({
            preserveStreaming: !isSyncDone,
          });
          return;
        }
      } catch (err) {
        state.busyStatus = "Connecting straight to CLI agent…";
        updateBusyUI();
      }
    }
    const chatPromise = state.client
      .sendChat(slug, {
        prompt: rawText || "Use the attached files.",
        driver,
        model: driverCfg.model || "",
        effort: driverCfg.effort || "",
        attachments: attachmentMeta,
        mode: midMode,
      })
      .then((res) => {
        if (res && res.ok === false && state.activeSlug === slug) {
          throw new Error(res.error || "The engine refused that message.");
        }
        if (res?.queued) {
          showToast("info", "Added to queue right after the current step.");
        }
      })
      .catch((err) => {
        if (state.activeSlug !== slug) return;
        state.busy = false;
        state.errorNotice = err?.message || "The agent failed to respond.";
        if (draftCleared && !input.value.trim() && savedPromptText.trim()) {
          input.value = savedPromptText;
          autoGrowInput();
          updateSendEnabled();
        }
        updateBusyUI();
        renderActiveStage();
        showToast("danger", state.errorNotice);
      });
    refreshActiveDetail({ preserveStreaming: true }).catch(() => {});
    void chatPromise;
  } catch (err) {
    state.busy = false;
    updateBusyUI();
    renderActiveStage();
    showToast("danger", err?.message || "Could not prepare those files.");
  } finally {
    state.sendInFlight = false;
  }
}

/* ==========================================================================
   Drop curtain + file ingestion
   ========================================================================== */

function positionDropFrame() {
  const center = $("centerPane").getBoundingClientRect();
  const frame = document.querySelector(".drop-center-frame");
  if (!frame) return;
  const inset = 8;
  frame.style.left = `${center.left + inset}px`;
  frame.style.top = `${center.top + inset}px`;
  frame.style.width = `${Math.max(120, center.width - inset * 2)}px`;
  frame.style.height = `${Math.max(120, center.height - inset * 2)}px`;
}

function setDropMessage(pill, hint) {
  const p = $("dropPill");
  const h = $("dropHint");
  if (p && p.textContent !== pill) p.textContent = pill;
  if (h && h.textContent !== hint) h.textContent = hint;
}

function isInChatCanvas(ev) {
  const rect = $("centerPane").getBoundingClientRect();
  return ev.clientX >= rect.left && ev.clientX <= rect.right && ev.clientY >= rect.top && ev.clientY <= rect.bottom;
}

function showDropCurtain() {
  const curtain = $("dropCurtain");
  if (curtain.classList.contains("hidden")) {
    curtain.classList.remove("hidden");
    document.body.classList.add("dragging");
    positionDropFrame();
  }
  setDropMessage("Drop to attach", "Files stay in the composer until you send");
}

function hideDropCurtain() {
  $("dropCurtain").classList.add("hidden");
  document.body.classList.remove("dragging");
  state.dragDepth = 0;
}

function hasFiles(ev) {
  const dt = ev.dataTransfer;
  if (!dt) return false;
  if (dt.types && Array.from(dt.types).includes("Files")) return true;
  return Boolean(dt.files && dt.files.length);
}

function fileCount(ev) {
  const dt = ev.dataTransfer;
  if (!dt) return 0;
  if (dt.items && dt.items.length) return dt.items.length;
  if (dt.files && dt.files.length) return dt.files.length;
  return 0;
}

/* ==========================================================================
   Settings popover, palette, toasts, guide
   ========================================================================== */

function setSettingsBanner(tone, message) {
  const banner = $("settingsStatusBanner");
  if (!banner) return;
  clearTimeout(setSettingsBanner._timer);
  if (!message) {
    banner.className = "settings-status-banner hidden";
    banner.innerHTML = "";
    return;
  }
  const iconName =
    tone === "good" ? "check-circle" : tone === "warning" ? "alert-triangle" : tone === "danger" ? "alert-circle" : "info";
  banner.className = `settings-status-banner ${esc(tone)}`;
  banner.setAttribute("role", tone === "danger" ? "alert" : "status");
  banner.innerHTML = `<span class="toast-icon">${icon(iconName, 15)}</span>
    <span class="settings-status-msg">${esc(message)}</span>
    <button type="button" class="settings-status-dismiss" aria-label="Dismiss message">×</button>`;
  banner.querySelector(".settings-status-dismiss")?.addEventListener("click", () => setSettingsBanner("", ""));
  if (tone !== "danger") {
    setSettingsBanner._timer = setTimeout(() => setSettingsBanner("", ""), 4500);
  }
}

function showToast(tone, message) {
  if ($("settingsDialog")?.open) {
    setSettingsBanner(tone, message);
    return;
  }
  const host = $("toastHost");
  if (!host) return;
  clearTimeout(showToast._fadeTimer);
  clearTimeout(showToast._timer);
  const iconName =
    tone === "good" ? "check-circle" : tone === "warning" ? "alert-triangle" : tone === "danger" ? "alert-circle" : "info";
  host.innerHTML = `<div class="toast ${esc(tone)}" role="${tone === "danger" ? "alert" : "status"}">
    <span class="toast-icon">${icon(iconName, 15)}</span>
    <span class="toast-msg">${esc(message)}</span>
  </div>`;
  showToast._fadeTimer = setTimeout(() => {
    host.querySelector(".toast")?.classList.add("is-leaving");
  }, 3980);
  showToast._timer = setTimeout(() => {
    host.innerHTML = "";
  }, 4200);
}

function selectSettingsTab(tab) {
  const nav = $("settingsNav");
  const content = $("settingsContent");
  if (!nav || !content) return;
  const buttons = Array.from(nav.querySelectorAll("[data-settings-tab]"));
  const target = buttons.some((b) => b.dataset.settingsTab === tab) ? tab : "appearance";
  buttons.forEach((b) => {
    const active = b.dataset.settingsTab === target;
    b.classList.toggle("active", active);
    b.setAttribute("aria-current", active ? "page" : "false");
  });
  content.querySelectorAll("[data-settings-pane]").forEach((pane) => {
    pane.classList.toggle("hidden", pane.dataset.settingsPane !== target);
  });
  content.scrollTop = 0;
}

function openSettings(tab) {
  const dlg = $("settingsDialog");
  if (!dlg) return;
  if (tab) selectSettingsTab(tab);
  renderToolingPanel();
  renderGeminiKeyStatus();
  renderToolchainStatus();
  renderUpdateUI();
  if (!state.updateStatus) refreshUpdateStatus().catch(() => {});
  if (!dlg.open) dlg.showModal();
}

function closeSettings() {
  setSettingsBanner("", "");
  const dlg = $("settingsDialog");
  if (dlg?.open) dlg.close();
}

function toggleSettings(force, tab) {
  const dlg = $("settingsDialog");
  if (!dlg) return;
  const show = typeof force === "boolean" ? force : !dlg.open;
  if (show) openSettings(tab);
  else closeSettings();
}

function togglePalette(force) {
  const open = typeof force === "boolean" ? force : !state.palette.open;
  state.palette.open = open;
  $("commandPalette").classList.toggle("hidden", !open);
  if (open) {
    setTimeout(() => {
      const input = $("paletteInput");
      if (input) {
        input.value = "";
        input.focus();
      }
      renderPalette();
    }, 0);
  }
}

function paletteCommands() {
  return [
    { group: "Actions", label: "New project", meta: keyLabel("N"), ico: "plus", run: () => startNewProject() },
    { group: "Actions", label: "Toggle sidebar", meta: keyLabel("B"), ico: "panel-left", run: () => toggleLeft() },
    { group: "Actions", label: "Toggle Studio panel", meta: keyLabel("\\"), ico: "panel-right", run: () => toggleRight() },
    {
      group: "Actions",
      label: state.showThinking ? "Hide thinking detail" : "Show thinking detail",
      meta: keyLabel("O"),
      ico: "cpu",
      run: () => toggleThinking(),
    },
    { group: "Actions", label: "Run setup tour", meta: "", ico: "sparkle", run: () => state.onboarding?.open() },
    { group: "Actions", label: "Open settings", meta: keyLabel(","), ico: "settings", run: () => toggleSettings(true) },
    { group: "Actions", label: "Use light theme", meta: "appearance", ico: "globe", run: () => setThemeChoice("light") },
    { group: "Actions", label: "Use dark theme", meta: "appearance", ico: "globe", run: () => setThemeChoice("dark") },
    { group: "Actions", label: "Follow system appearance", meta: "appearance", ico: "globe", run: () => setThemeChoice("system") },
    { group: "Actions", label: "How CoEdit works", meta: "", ico: "info", run: () => $("guideDialog").showModal() },
  ];
}

function buildPaletteModel(query) {
  const q = String(query || "").trim().toLowerCase();
  const cmds = paletteCommands()
    .filter((c) => !q || c.label.toLowerCase().includes(q))
    .map((c) => ({ ...c, kind: "command" }));
  const projs = state.projects
    .filter((p) => !q || (p.title || "").toLowerCase().includes(q) || p.slug.toLowerCase().includes(q))
    .map((p) => ({
      group: "Projects",
      kind: "project",
      label: p.title || p.slug,
      meta: shortPhase(p.phase),
      ico: "message",
      dot: phaseDotClass(p.phase),
      run: () => selectProject(p.slug),
    }));
  return [...cmds, ...projs];
}

function renderPalette() {
  const list = $("paletteList");
  const input = $("paletteInput");
  const model = buildPaletteModel(input?.value || "");
  if (state.palette.active >= model.length) state.palette.active = Math.max(0, model.length - 1);
  if (!model.length) {
    list._model = [];
    state.palette.active = 0;
    list.innerHTML = `<div class="palette-empty">No projects or commands match.</div>`;
    return;
  }
  let html = "";
  let lastGroup = "";
  model.forEach((item, i) => {
    if (item.group !== lastGroup) {
      lastGroup = item.group;
      html += `<div class="palette-group">${esc(item.group)}</div>`;
    }
    html += `<button type="button" class="palette-item${i === state.palette.active ? " active" : ""}" data-palette-idx="${i}">
      <span class="pi-ico">${item.kind === "project" ? "" : icon(item.ico, 14)}${item.kind === "project" ? `<span class="status-dot ${item.dot}"></span>` : ""}</span>
      <span class="pi-label">${esc(item.label)}</span>
      <span class="pi-meta">${esc(item.meta || "")}</span>
    </button>`;
  });
  list.innerHTML = html;
  list._model = model;
}

function runPaletteIndex(idx) {
  const list = $("paletteList");
  const model = list._model || [];
  const item = model[idx];
  if (!item) return;
  togglePalette(false);
  item.run?.();
}

/* ==========================================================================
   Console actions
   ========================================================================== */

async function approveCheckpoint(checkpoint, approved, artifactPaths = null, notes = "") {
  if (!state.client || !state.activeSlug) return false;
  try {
    if (approved && checkpoint === "midway_preview") {
      state.busy = true;
      state.busyStartedAt = Date.now();
      state.busyStatus = "Rendering final cut & running Vision QA…";
      updateBusyUI();
    }
    const res = await state.client.updateCheckpoint(state.activeSlug, {
      checkpoint,
      approved,
      artifactPaths,
      notes,
      notifyAgent: true,
    });
    if (res?.direct) {
      state.busy = false;
      updateBusyUI();
    }
    await refreshActiveDetail();
    await refreshProjects();
    if (approved) {
      const msg = res?.direct
        ? "Final cut rendered & verified cleanly!"
        : checkpoint === "brief_approved"
        ? "Brief approved — production starts now."
        : checkpoint === "midway_preview"
        ? "Preview approved — rendering the final cut."
        : "Checkpoint approved.";
      showToast("good", msg);
    } else {
      state.busy = true;
      state.busyStartedAt = Date.now();
      state.busyStatus = "Discussing your changes…";
      updateBusyUI();
      showToast("info", "Feedback sent — CoEdit will discuss adjustments.");
    }
    return true;
  } catch (err) {
    state.busy = false;
    updateBusyUI();
    const reason = err?.payload?.error || err?.message || "Checkpoint failed.";
    showToast("danger", `Could not save that decision: ${reason}`);
    return false;
  }
}

async function reviseCurrentProject(scope = "edit_only", reason = "") {
  if (!state.client || !state.activeSlug) return false;
  try {
    state.busy = true;
    state.busyStartedAt = Date.now();
    state.busyStatus = scope === "full_rescript" ? "Archiving & starting re-script…" : "Archiving & preparing redo…";
    state.streamingText = "";
    state.streamingTools = [];
    updateBusyUI();
    const res = await state.client.reviseProject(state.activeSlug, {
      scope,
      reason,
      archivePrevious: true,
      notifyAgent: true,
    });
    await refreshActiveDetail({ preserveStreaming: false });
    await refreshProjects();
    const archMsg = res?.archived_to ? `Archived previous pass to ${res.archived_to}. ` : "";
    showToast("good", `${archMsg}Ready for ${scope === "full_rescript" ? "a fresh script & remake" : "a fresh cut"}.`);
    return true;
  } catch (err) {
    state.busy = false;
    updateBusyUI();
    showToast("danger", err?.payload?.error || err?.message || "Could not reset for remake.");
    return false;
  }
}

async function copyTextWithFeedback(btn, text) {
  try {
    if (window.coeditDesktop?.copyText) await window.coeditDesktop.copyText(text);
    else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else return false;
    const label = btn.querySelector("span");
    if (label) {
      const old = label.textContent;
      label.textContent = "Copied";
      label.style.color = "var(--green-fg)";
      setTimeout(() => {
        label.textContent = old;
        label.style.color = "";
      }, 2000);
    }
    return true;
  } catch {
    return false;
  }
}

/* ==========================================================================
   Event wiring
   ========================================================================== */

function wireEvents() {
  // sidebar / panels — one toggle each for sidebar and Studio panel
  $("toggleLeftBtn").addEventListener("click", () => toggleLeft());
  $("railNewBtn").addEventListener("click", () => {
    startNewProject();
    $("promptInput").focus();
  });
  $("newProjectBtn").addEventListener("click", () => {
    startNewProject();
    $("promptInput").focus();
  });
  $("searchRowBtn").addEventListener("click", () => togglePalette(true));
  $("railSearchBtn")?.addEventListener("click", () => togglePalette(true));
  $("readinessPillBtn").addEventListener("click", () => openSettings("apps"));
  $("toggleRightBtn").addEventListener("click", () => toggleRight());
  $("refreshToolingBtn").addEventListener("click", async () => {
    const ok = await refreshTooling();
    showToast(ok ? "info" : "danger", ok ? "Rescanned this machine." : "Could not rescan this machine — check the engine.");
  });
  $("openSettingsBtn")?.addEventListener("click", () => openSettings());
  $("closeSettingsBtn")?.addEventListener("click", () => closeSettings());
  $("settingsDialog")?.addEventListener("click", (ev) => {
    if (ev.target === $("settingsDialog")) closeSettings();
  });
  $("settingsNav")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-settings-tab]");
    if (btn) selectSettingsTab(btn.dataset.settingsTab);
  });

  // sidebar project rows + rail
  $("projectList").addEventListener("click", (ev) => {
    const row = ev.target.closest("[data-slug]");
    if (row) selectProject(row.dataset.slug);
  });
  $("railProjects").addEventListener("click", (ev) => {
    const row = ev.target.closest("[data-rail-slug]");
    if (row) selectProject(row.dataset.railSlug);
  });

  // topbar
  $("cliDriverSelect")?.addEventListener("change", async (ev) => {
    if (!state.client) return;
    const cliAgent = ev.target.value;
    renderEngineConfig();
    try {
      await state.client.updateProfile({ cliAgent });
      if (state.tooling?.profile) state.tooling.profile.cliAgent = cliAgent;
      if (!state.cliCatalog?.drivers?.[cliAgent]) {
        refreshCliModels({ driver: cliAgent }).catch(() => {});
      }
      showToast("info", `Default CLI engine switched to ${cliAgent}.`);
    } catch (err) {
      showToast("danger", err?.message || "Could not save CLI selection.");
    }
  });
  $("engineConfigBtn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setEnginePopOpen(!state.enginePopOpen);
  });
  $("refreshCliModelsBtn")?.addEventListener("click", () => {
    refreshCliModels({ driver: activeCliDriver(), force: true });
  });
  $("cliProviderSelect")?.addEventListener("change", async (ev) => {
    const driverId = activeCliDriver();
    const provider = ev.target.value;
    const info = state.cliCatalog?.drivers?.[driverId];
    const curCfg = getDriverCliSettings(driverId);
    const allModels = Array.isArray(info?.models) ? info.models : [];
    let nextModel = curCfg.model || "";
    let nextEffort = curCfg.effort || "";
    if (provider) {
      const providerModels = allModels.filter((m) => m.provider === provider);
      if (!nextModel.startsWith(`${provider}/`) && providerModels.length > 0) {
        const preferred = providerModels.find((m) => !m.id.endsWith("-free")) || providerModels[0];
        nextModel = preferred.id;
        if (nextEffort && Array.isArray(preferred.efforts) && !preferred.efforts.includes(nextEffort)) {
          nextEffort = "";
        }
      }
    }
    await updateActiveDriverSettings({ provider, model: nextModel, effort: nextEffort });
  });
  $("cliModelSelect")?.addEventListener("change", async (ev) => {
    const driverId = activeCliDriver();
    const info = state.cliCatalog?.drivers?.[driverId];
    const usesProviderPrefix = Boolean(info?.supportsProvider || driverId === "opencode");
    const model = ev.target.value;
    if (!model) {
      const resetPatch = usesProviderPrefix
        ? { provider: "", model: "", effort: "" }
        : { model: "" };
      await updateActiveDriverSettings(resetPatch);
      return;
    }
    const provider = usesProviderPrefix && model.includes("/") ? model.split("/")[0] : getDriverCliSettings(driverId).provider || "";
    const modelMeta = (info?.models || []).find((m) => m.id === model);
    const curEffort = getDriverCliSettings(driverId).effort || "";
    const validEffort =
      !curEffort || !Array.isArray(modelMeta?.efforts) || modelMeta.efforts.includes(curEffort) ? curEffort : "";
    await updateActiveDriverSettings({ provider, model, effort: validEffort });
  });
  const applyCustomModel = async () => {
    const driverId = activeCliDriver();
    const info = state.cliCatalog?.drivers?.[driverId];
    const usesProviderPrefix = Boolean(info?.supportsProvider || driverId === "opencode");
    const raw = String($("cliCustomModelInput")?.value || "").trim();
    if (!raw) {
      await updateActiveDriverSettings(usesProviderPrefix ? { provider: "", model: "", effort: "" } : { model: "" });
      return;
    }
    const provider = usesProviderPrefix && raw.includes("/") ? raw.split("/")[0] : getDriverCliSettings(driverId).provider || "";
    await updateActiveDriverSettings({ provider, model: raw });
  };
  $("applyCustomModelBtn")?.addEventListener("click", applyCustomModel);
  $("cliCustomModelInput")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      applyCustomModel();
    }
  });
  $("cliEffortSelect")?.addEventListener("change", async (ev) => {
    const raw = String(ev.target.value || "").trim().toLowerCase();
    const effort = raw === "default" || raw === "auto" ? "" : raw;
    await updateActiveDriverSettings({ effort });
  });
  document.addEventListener("pointerdown", (ev) => {
    if (!state.enginePopOpen) return;
    if (!$("engineConfigWrap")?.contains(ev.target)) {
      setEnginePopOpen(false);
    }
  });
  $("speedProfileSelect")?.addEventListener("change", async (ev) => {
    if (!state.client) return;
    const speedProfile = ev.target.value === "express" ? "express" : "guided";
    try {
      await state.client.updateProfile({ speedProfile });
      if (state.tooling?.profile) state.tooling.profile.speedProfile = speedProfile;
      showToast(
        "info",
        speedProfile === "express"
          ? "Express mode enabled — fast 540p draft previews and parallel Turn-1 workers."
          : "Guided mode enabled — step-by-step questions and brief confirmation first."
      );
    } catch (err) {
      showToast("danger", err?.message || "Could not save speed mode.");
    }
  });
  $("brainModeSelect")?.addEventListener("change", async (ev) => {
    if (!state.client) return;
    const brainMode = String(ev.target.value || "auto").toLowerCase();
    try {
      await state.client.updateProfile({ brainMode });
      if (state.tooling?.profile) state.tooling.profile.brainMode = brainMode;
      const badge = $("brainModeBadge");
      if (badge) {
        badge.textContent =
          brainMode === "local_llm"
            ? "LOCAL"
            : brainMode === "gemini"
            ? "GEMINI"
            : brainMode === "cli_planner"
            ? "CLI"
            : "AUTO";
        badge.className = "consent-status on";
      }
      await refreshTooling();
      showToast("good", `CoEdit Brain set to ${brainMode.replace("_", " ")}.`);
    } catch (err) {
      showToast("danger", err?.message || "Could not save Brain mode.");
    }
  });
  $("brainLocalToggleBtn")?.addEventListener("click", async () => {
    const btn = $("brainLocalToggleBtn");
    if (!state.client || !btn) return;
    const action = btn.dataset.brainAction || "start";
    const modelId = btn.dataset.modelId || "";
    btn.disabled = true;
    try {
      const res = await state.client.controlBrainModel(action, { modelId });
      if (!res?.ok) throw new Error(res?.error || "Could not update Local Brain.");
      await refreshTooling();
      showToast("good", action === "stop" ? "Local Brain stopped." : "Local Brain 2.1 ready.");
    } catch (err) {
      showToast("danger", err?.message || "Local Brain update failed.");
    } finally {
      btn.disabled = false;
    }
  });

  // settings popover
  $("themeSegmented").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-theme-choice]");
    if (btn) setThemeChoice(btn.dataset.themeChoice);
  });
  $("glassToggle").addEventListener("change", (ev) => {
    state.glassOn = ev.target.checked;
    localStorage.setItem("coedit_glass", state.glassOn ? "on" : "off");
    applyGlass();
  });
  $("checkUpdatesBtn")?.addEventListener("click", () => {
    checkUpdatesAction({ silent: false, autoDownloadIfImportant: true });
  });
  $("applyAppUpdateBtn")?.addEventListener("click", () => {
    triggerPrimaryUpdateAction();
  });
  $("bannerPrimaryUpdateBtn")?.addEventListener("click", () => {
    triggerPrimaryUpdateAction();
  });
  $("bannerDetailsUpdateBtn")?.addEventListener("click", () => {
    openSettings("updates");
  });
  $("dismissUpdateBannerBtn")?.addEventListener("click", () => {
    const key = $("updateBanner")?.dataset.bannerKey || "";
    if (key) {
      state.updateBannerDismissedKey = key;
      try {
        localStorage.setItem("coedit_dismissed_update_key", key);
      } catch {}
    }
    $("updateBanner")?.classList.add("hidden");
  });
  $("syncStudioPackBtn")?.addEventListener("click", () => {
    syncStudioPackAction({ silent: false, applyAlways: true });
  });
  $("includeBetaToggle")?.addEventListener("change", async (ev) => {
    if (!state.client) return;
    const includeBetaUpdates = Boolean(ev.target.checked);
    try {
      await state.client.updateProfile({ includeBetaUpdates });
      if (state.updateStatus) state.updateStatus.includeBetaUpdates = includeBetaUpdates;
      renderUpdateUI();
      showToast("info", includeBetaUpdates ? "Beta releases enabled." : "Switched to stable releases only.");
    } catch (err) {
      ev.target.checked = !includeBetaUpdates;
      showToast("danger", err?.message || "Could not save release channel preference.");
    }
  });
  $("autoSyncStudioToggle")?.addEventListener("change", async (ev) => {
    if (!state.client) return;
    const autoSyncStudioPack = Boolean(ev.target.checked);
    try {
      await state.client.updateProfile({ autoSyncStudioPack });
      if (state.updateStatus) state.updateStatus.autoSyncStudioPack = autoSyncStudioPack;
      renderUpdateUI();
      showToast("info", autoSyncStudioPack ? "Skills & MCP auto-sync enabled." : "Skills & MCP auto-sync paused.");
    } catch (err) {
      ev.target.checked = !autoSyncStudioPack;
      showToast("danger", err?.message || "Could not save sync preference.");
    }
  });
  $("settingsTourBtn").addEventListener("click", () => {
    toggleSettings(false);
    state.onboarding?.open();
  });
  $("settingsDocsBtn").addEventListener("click", () => {
    toggleSettings(false);
    $("guideDialog").showModal();
  });
  $("copyDiagnosticsBtn")?.addEventListener("click", async () => {
    if (!state.client) return;
    const btn = $("copyDiagnosticsBtn");
    btn.disabled = true;
    try {
      const diag = await state.client.diagnostics();
      const text = JSON.stringify(diag, null, 2);
      const ok = await copyTextWithFeedback(btn, text);
      if (ok) {
        showToast("good", "Sanitized diagnostics copied (no secrets included).");
      } else {
        showToast("warning", "Clipboard unavailable — could not copy diagnostics.");
      }
    } catch (err) {
      showToast("danger", err?.message || "Could not collect diagnostics.");
    } finally {
      btn.disabled = false;
    }
  });
  $("closeGuideBtn").addEventListener("click", () => $("guideDialog").close());
  $("guideDialog").addEventListener("click", (ev) => {
    if (ev.target === $("guideDialog")) $("guideDialog").close();
  });
  $("changeWorkspaceBtn").addEventListener("click", async () => {
    if (!window.coeditDesktop?.pickWorkspaceFolder) {
      showToast("warning", "Workspace switching is available in the desktop app.");
      return;
    }
    const folder = await window.coeditDesktop.pickWorkspaceFolder();
    if (!folder) return;
    if (state.busy && !window.confirm("A task is currently running. Switching workspaces will stop active work. Continue?")) {
      return;
    }
    try {
      const res = await state.client.switchWorkspace(folder);
      if (res?.ok === false) throw new Error(res.error || "Could not switch workspace.");
      const committedRoot = res.coeditRoot || folder;
      await window.coeditDesktop.commitWorkspaceFolder?.(committedRoot);
      $("workspacePath").textContent = committedRoot;
      for (const entry of state.pendingAttachments) revokeAttachment(entry);
      state.pendingAttachments = [];
      state.activeSlug = null;
      state.activeProject = null;
      state.busy = false;
      state.busyStartedAt = 0;
      state.streamingText = "";
      state.streamingTools = [];
      state.streamingCallouts = [];
      state.errorNotice = "";
      state.consoleLines = [];
      resetLiveStreamCaches();
      stopBusyTicker();
      updateBusyUI();
      renderPendingAttachments();
      await Promise.all([refreshProjects(), refreshTooling()]);
      renderActiveStage();
      showToast("good", "Workspace switched.");
    } catch (err) {
      showToast("danger", err?.message || "Could not switch workspace.");
    }
  });
  const saveGeminiKey = async () => {
    const input = $("geminiKeyInput");
    const btn = $("saveGeminiKeyBtn");
    const key = String(input?.value || "").trim();
    if (!key) {
      showToast("warning", "Paste a Gemini API key first.");
      input?.focus();
      return;
    }
    btn.disabled = true;
    try {
      const res = await state.client.setProviders({ GEMINI_API_KEY: key });
      input.value = "";
      state.refreshCtrl.toolingEpoch += 1;
      state.tooling = { ...(state.tooling || {}), providers: res.providers || {} };
      renderGeminiKeyStatus();
      await refreshTooling();
      showToast("good", "Gemini API key saved locally.");
    } catch (err) {
      showToast("danger", err?.message || "Could not save Gemini API key.");
    } finally {
      btn.disabled = false;
    }
  };
  $("saveGeminiKeyBtn")?.addEventListener("click", saveGeminiKey);
  $("geminiKeyInput")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      saveGeminiKey();
    }
  });
  $("clearGeminiKeyBtn")?.addEventListener("click", async () => {
    const btn = $("clearGeminiKeyBtn");
    btn.disabled = true;
    try {
      const res = await state.client.setProviders({ GEMINI_API_KEY: "" });
      if ($("geminiKeyInput")) $("geminiKeyInput").value = "";
      state.refreshCtrl.toolingEpoch += 1;
      state.tooling = { ...(state.tooling || {}), providers: res.providers || {} };
      renderGeminiKeyStatus();
      await refreshTooling();
      showToast("info", "Gemini API key cleared.");
    } catch (err) {
      showToast("danger", err?.message || "Could not clear Gemini API key.");
    } finally {
      btn.disabled = false;
    }
  });
  $("manageToolchainBtn")?.addEventListener("click", async () => {
    const btn = $("manageToolchainBtn");
    const runtimes = state.tooling?.runtimes || {};
    const managed = state.tooling?.toolchain?.managed || {};
    const missing = ["node", "uv", "ffmpeg"].filter((k) => !runtimes[k]);
    if (missing.includes("uv") || !runtimes.venvReady) {
      if (!missing.includes("venv")) missing.push("venv");
    }
    const outdated = Object.entries(managed)
      .filter(([, v]) => v?.updateAvailable)
      .map(([k]) => k);
    const targets = [...new Set([...missing, ...outdated])];
    btn.disabled = true;
    btn.textContent = "Installing…";
    try {
      const res = await state.client.installToolchain({
        targets: targets.length ? targets : ["node", "uv", "ffmpeg", "venv"],
        grantToolchainConsent: true,
        wait: true,
        force: false,
      });
      await refreshTooling();
      const allSkipped = Array.isArray(res?.results) && res.results.length > 0 && res.results.every((r) => r.skippedDownload);
      showToast(
        res?.ok ? "good" : "warning",
        !res?.ok
          ? "Runtime update finished with warnings."
          : allSkipped
          ? "All runtimes verified — everything is up to date."
          : "CoEdit runtimes updated cleanly."
      );
    } catch (err) {
      showToast("danger", err?.message || "Could not update runtimes.");
    } finally {
      btn.disabled = false;
      renderToolchainStatus();
    }
  });

  // palette
  $("commandPalette").addEventListener("pointerdown", (ev) => {
    if (ev.target === $("commandPalette")) togglePalette(false);
  });
  $("paletteInput").addEventListener("input", () => {
    state.palette.active = 0;
    renderPalette();
  });
  $("paletteInput").addEventListener("keydown", (ev) => {
    const list = $("paletteList");
    const model = list._model || [];
    if (ev.key === "Escape") {
      ev.preventDefault();
      togglePalette(false);
    } else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      state.palette.active = model.length ? (state.palette.active + 1) % model.length : 0;
      renderPalette();
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      state.palette.active = model.length ? (state.palette.active - 1 + model.length) % model.length : 0;
      renderPalette();
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      runPaletteIndex(state.palette.active);
    }
  });
  $("paletteList").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-palette-idx]");
    if (btn) runPaletteIndex(Number(btn.dataset.paletteIdx));
  });

  // studio panel events (delegated)
  $("studioScroll").addEventListener("click", async (ev) => {
    const lockBtn = ev.target.closest("[data-release-lock]");
    if (lockBtn) {
      try {
        await state.client.releaseUiLock({ force: true });
        await refreshTooling();
        showToast("good", "GUI lock released.");
      } catch (err) {
        showToast("danger", err?.message || "Could not release the lock.");
      }
      return;
    }
    const appBtn = ev.target.closest("[data-app-hint]");
    if (appBtn) {
      const id = appBtn.dataset.appHint;
      state.openAppHint = state.openAppHint === id ? null : id;
      renderToolingPanel();
      return;
    }
    const copyBtn = ev.target.closest("[data-copy-text]");
    if (copyBtn) {
      const ok = await copyTextWithFeedback(copyBtn, copyBtn.dataset.copyText);
      if (!ok) showToast("warning", "Couldn't copy — select the command manually.");
      return;
    }
    const jumpBtn = ev.target.closest("[data-jump-gate]");
    if (jumpBtn) {
      const card = document.querySelector(`.gate-card[data-gate="${jumpBtn.dataset.jumpGate}"]`);
      if (card) {
        state.scrollFollow = false;
        card.scrollIntoView({ behavior: "smooth", block: "center" });
      } else {
        state.scrollFollow = true;
        scrollToBottom();
      }
    }
  });
  $("studioScroll").addEventListener("change", async (ev) => {
    const input = ev.target.closest("[data-consent-key]");
    if (!input) return;
    const key = input.dataset.consentKey;
    const granted = Boolean(input.checked);
    try {
      await state.client.setConsent(key, granted, "Toggled in Studio panel");
      await refreshTooling();
      showToast(granted ? "good" : "info", granted ? `${labelForConsent(key)} allowed.` : `${labelForConsent(key)} turned off.`);
    } catch (err) {
      input.checked = !granted;
      showToast("danger", err?.message || "Could not update permission.");
    }
  });
  const settingsContent = $("settingsContent");
  settingsContent?.addEventListener("click", async (ev) => {
    const appBtn = ev.target.closest("[data-app-hint]");
    if (appBtn) {
      const id = appBtn.dataset.appHint;
      state.openAppHint = state.openAppHint === id ? null : id;
      renderToolingPanel();
      return;
    }
    const copyBtn = ev.target.closest("[data-copy-text]");
    if (copyBtn) {
      const ok = await copyTextWithFeedback(copyBtn, copyBtn.dataset.copyText);
      if (!ok) showToast("warning", "Couldn't copy — select the command manually.");
      return;
    }
    const openUrlBtn = ev.target.closest("[data-open-url]");
    if (openUrlBtn) {
      const u = openUrlBtn.dataset.openUrl;
      if (window.coeditDesktop?.openSystemPrivacy) {
        await window.coeditDesktop.openSystemPrivacy(u);
      } else {
        await copyTextWithFeedback(openUrlBtn, u);
        showToast("info", "Copied System Settings URL.");
      }
    }
  });
  settingsContent?.addEventListener("change", async (ev) => {
    const serverToggle = ev.target.closest("[data-server-toggle]");
    if (serverToggle) {
      const name = serverToggle.dataset.serverToggle;
      const enabled = Boolean(serverToggle.checked);
      if (enabled) state.disabledServers.delete(name);
      else state.disabledServers.add(name);
      renderToolingPanel();
      try {
        await state.client.setServerEnabled(name, enabled);
        await refreshTooling();
        showToast(enabled ? "good" : "info", `${serverLabel(name)} server ${enabled ? "turned on" : "turned off"}.`);
      } catch (err) {
        if (enabled) state.disabledServers.add(name);
        else state.disabledServers.delete(name);
        renderToolingPanel();
        showToast("danger", err?.message || "Could not update MCP server setting.");
      }
      return;
    }
    const input = ev.target.closest("[data-consent-key]");
    if (!input) return;
    const key = input.dataset.consentKey;
    const granted = Boolean(input.checked);
    try {
      await state.client.setConsent(key, granted, "Toggled in Settings");
      await refreshTooling();
      showToast(granted ? "good" : "info", granted ? `${labelForConsent(key)} allowed.` : `${labelForConsent(key)} turned off.`);
    } catch (err) {
      input.checked = !granted;
      showToast("danger", err?.message || "Could not update permission.");
    }
  });
  $("skillSearchInput").addEventListener("input", (ev) => {
    state.skillQuery = ev.target.value || "";
    renderDomains();
  });

  // window chrome
  $("thinkingToggleBtn").addEventListener("click", () => toggleThinking());
  $("windowChrome").addEventListener("dblclick", (ev) => {
    if (ev.target.closest("button")) return;
    window.coeditDesktop?.windowControls.maximizeOrRestore();
  });

  // composer
  const promptInput = $("promptInput");
  promptInput.addEventListener("input", () => {
    autoGrowInput();
    updateSendEnabled();
  });
  promptInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (!$("sendBtn").disabled) sendCurrentPrompt();
    }
  });
  $("sendBtn").addEventListener("click", sendCurrentPrompt);
  $("midModeToggle")?.addEventListener("click", () => {
    state.midWorkMode = state.midWorkMode === "steer" ? "queue" : "steer";
    updateBusyUI();
    showToast(
      "info",
      state.midWorkMode === "steer"
        ? "Sending now adjusts active work immediately."
        : "Sending now queues after the current step finishes."
    );
  });
  $("abortBtn").addEventListener("click", async () => {
    if (!state.activeSlug) return;
    try {
      await state.client.abortChat(state.activeSlug);
      state.busy = false;
      updateBusyUI();
      showToast("info", "Stopped the active turn.");
    } catch (err) {
      showToast("danger", err?.message || "Could not stop the turn.");
    }
  });
  document.querySelectorAll(".chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const inp = $("promptInput");
      inp.value = btn.dataset.prompt || "";
      autoGrowInput();
      updateSendEnabled();
      inp.focus();
    });
  });
  $("attachmentTiles").addEventListener("click", (ev) => {
    if (ev.target.closest("[data-add-files]")) {
      $("hiddenFileInput").click();
      return;
    }
    const btn = ev.target.closest("[data-att-remove]");
    if (!btn) return;
    const idx = Number(btn.dataset.attRemove);
    const [removed] = state.pendingAttachments.splice(idx, 1);
    revokeAttachment(removed);
    renderPendingAttachments();
  });

  // attach button + hidden input (File objects keep thumbnails until send)
  $("attachBtn").addEventListener("click", () => {
    $("hiddenFileInput").click();
  });
  $("hiddenFileInput").addEventListener("change", (ev) => {
    if (ev.target.files?.length) {
      addPendingFiles(ev.target.files);
      ev.target.value = "";
    }
  });

  // console drawer
  $("consoleRunBtn")?.addEventListener("click", async () => {
    const input = $("consoleCmdInput");
    const cmd = input.value.trim();
    if (!cmd) return;
    if (!state.client) return;
    if (!state.activeSlug) {
      showToast("warning", "Open a project first — shell commands run inside its folder.");
      return;
    }
    input.value = "";
    appendConsoleLine(`$ ${cmd}`);
    try {
      const res = await state.client.runShell(state.activeSlug, cmd);
      if (res && res.ok === false) throw new Error(res.error || "Command failed to start.");
    } catch (err) {
      appendConsoleLine(`[error] ${err?.message || "Command failed"}`);
    }
  });
  $("consoleCmdInput")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      $("consoleRunBtn").click();
    }
  });

  // message / stage delegated actions
  $("messageList").addEventListener("click", async (ev) => {
    const approveBtn = ev.target.closest("[data-gate-approve]");
    if (approveBtn) {
      const checkpoint = approveBtn.dataset.gateApprove;
      let artifacts = null;
      if (approveBtn.dataset.artifacts) {
        try {
          artifacts = JSON.parse(approveBtn.dataset.artifacts);
        } catch {}
      }
      state.pendingStageFocus = true;
      approveBtn.disabled = true;
      const ok = await approveCheckpoint(checkpoint, true, artifacts);
      if (!ok && approveBtn.isConnected) approveBtn.disabled = false;
      return;
    }
    const changesBtn = ev.target.closest("[data-gate-changes]");
    if (changesBtn) {
      const cp = changesBtn.dataset.gateChanges;
      const isDelivery = (state.activeProject?.files?.outputs || []).length > 0 && cp === "midway_preview";
      const inputEl = $("promptInput");
      const rawDraft = inputEl.value;
      const typed = rawDraft.trim();
      if (typed && cp) {
        state.pendingTweakGate = null;
        changesBtn.disabled = true;
        const ok = isDelivery
          ? await reviseCurrentProject("edit_only", typed)
          : await approveCheckpoint(cp, false, null, typed);
        if (ok) {
          if (inputEl.value === rawDraft) {
            inputEl.value = "";
            inputEl.placeholder = "Describe what you want…";
            autoGrowInput();
          }
        } else if (changesBtn.isConnected) {
          changesBtn.disabled = false;
        }
      } else {
        state.pendingTweakGate = { gate: cp, isDelivery, slug: state.activeSlug };
        state.scrollFollow = true;
        inputEl.focus();
        inputEl.placeholder = "Describe what to change — press Enter to apply tweak…";
        showToast("info", "Describe what to change and press Enter to apply.");
      }
      return;
    }
    const chipBtn = ev.target.closest("[data-intake-chip]");
    if (chipBtn) {
      const f = chipBtn.dataset.intakeChip;
      const rawVal = chipBtn.dataset.intakeVal;
      state.intakeDraftAnswers = {
        ...(state.intakeDraftAnswers || {}),
        [f]: f === "lengthSec" ? Number(rawVal) : rawVal,
      };
      renderActiveStage();
      return;
    }
    const intakeSkipBtn = ev.target.closest("[data-intake-skip]");
    if (intakeSkipBtn && state.activeSlug) {
      state.pendingStageFocus = true;
      intakeSkipBtn.disabled = true;
      try {
        await state.client.runIntake(state.activeSlug, {
          answers: state.activeProject?.intake?.answers || {},
          notes: $("intakeNotesInput")?.value || "",
        });
        await state.client.generatePlan(state.activeSlug);
        state.intakeDraftAnswers = {};
        await refreshActiveDetail({ preserveStreaming: false });
      } catch (err) {
        if (intakeSkipBtn.isConnected) intakeSkipBtn.disabled = false;
        showToast("danger", err?.message || "Could not build plan.");
      }
      return;
    }
    const intakeConfirmBtn = ev.target.closest("[data-intake-confirm]");
    if (intakeConfirmBtn && state.activeSlug) {
      state.pendingStageFocus = true;
      intakeConfirmBtn.disabled = true;
      try {
        const merged = { ...(state.activeProject?.intake?.answers || {}), ...(state.intakeDraftAnswers || {}) };
        await state.client.runIntake(state.activeSlug, {
          answers: merged,
          notes: $("intakeNotesInput")?.value || "",
        });
        await state.client.generatePlan(state.activeSlug);
        state.intakeDraftAnswers = {};
        await refreshActiveDetail({ preserveStreaming: false });
      } catch (err) {
        if (intakeConfirmBtn.isConnected) intakeConfirmBtn.disabled = false;
        showToast("danger", err?.message || "Could not build plan.");
      }
      return;
    }
    const planEditToggle = ev.target.closest("[data-plan-edit-toggle]");
    if (planEditToggle) {
      state.planEditOpen = !state.planEditOpen;
      renderActiveStage();
      return;
    }
    const planSaveBtn = ev.target.closest("[data-plan-save-edit]");
    if (planSaveBtn && state.activeSlug) {
      planSaveBtn.disabled = true;
      try {
        const hook = $("planEditHook")?.value || "";
        const summary = $("planEditSummary")?.value || "";
        const script = String($("planEditScript")?.value || "")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        await state.client.editPlan(state.activeSlug, { hook, summary, script });
        state.planEditOpen = false;
        await refreshActiveDetail({ preserveStreaming: false });
        showToast("good", "Plan edits saved.");
      } catch (err) {
        if (planSaveBtn.isConnected) planSaveBtn.disabled = false;
        showToast("danger", err?.message || "Could not save edits.");
      }
      return;
    }
    const planPresetBtn = ev.target.closest("[data-plan-preset]");
    if (planPresetBtn && state.activeSlug) {
      const presetId = planPresetBtn.dataset.planPreset || "";
      if (!presetId) return;
      planPresetBtn.disabled = true;
      try {
        await state.client.editPlan(state.activeSlug, { presetId });
        await refreshActiveDetail({ preserveStreaming: false });
        showToast("good", `Theme preset updated to ${presetId}.`);
      } catch (err) {
        showToast("danger", err?.message || "Could not update preset.");
      }
      return;
    }
    const cardChipBtn = ev.target.closest("[data-brain-card-chip]");
    if (cardChipBtn) {
      const cardKey = cardChipBtn.dataset.brainCardChip;
      const fieldId = cardChipBtn.dataset.field;
      const val = cardChipBtn.dataset.val;
      if (cardKey && fieldId) {
        const cardEl = cardChipBtn.closest("[data-brain-card]");
        if (cardEl) {
          for (const sibling of cardEl.querySelectorAll(`[data-brain-card-chip][data-field="${CSS.escape(fieldId)}"]`)) {
            sibling.classList.toggle("active", sibling === cardChipBtn);
          }
        }
        state.brainCardDraft[cardKey] = { ...(state.brainCardDraft[cardKey] || {}), [fieldId]: val };
      }
      return;
    }
    const cardMultiBtn = ev.target.closest("[data-brain-card-multi]");
    if (cardMultiBtn) {
      const cardKey = cardMultiBtn.dataset.brainCardMulti;
      const fieldId = cardMultiBtn.dataset.field;
      const val = cardMultiBtn.dataset.val;
      if (cardKey && fieldId) {
        const prevDraft = state.brainCardDraft[cardKey] || {};
        const prevArr = Array.isArray(prevDraft[fieldId]) ? [...prevDraft[fieldId]] : [];
        const idx = prevArr.indexOf(val);
        if (idx >= 0) prevArr.splice(idx, 1);
        else prevArr.push(val);
        cardMultiBtn.classList.toggle("active", idx < 0);
        state.brainCardDraft[cardKey] = { ...prevDraft, [fieldId]: prevArr };
      }
      return;
    }
    const cardSubmitBtn = ev.target.closest("[data-brain-card-submit]");
    if (cardSubmitBtn && state.activeSlug) {
      const cardKey = cardSubmitBtn.dataset.brainCardSubmit || "card";
      const cardEl = cardSubmitBtn.closest("[data-brain-card]");
      const draft = { ...(state.brainCardDraft[cardKey] || {}) };
      if (cardEl) {
        for (const inp of cardEl.querySelectorAll("[data-brain-card-text]")) {
          const fId = inp.dataset.field;
          const v = String(inp.value || "").trim();
          if (fId && v) draft[fId] = v;
        }
      }
      const entries = Object.entries(draft).filter(([, v]) =>
        Array.isArray(v) ? v.length > 0 : String(v || "").trim().length > 0
      );
      if (!entries.length) {
        showToast("info", "Pick an option or enter a short answer first.");
        return;
      }
      cardSubmitBtn.disabled = true;
      const summaryParts = entries.map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
      const driver = $("cliDriverSelect")?.value || "agy";
      const cfg = getDriverCliSettings(driver);
      state.busy = true;
      state.busyStartedAt = Date.now();
      state.busyStatus = "CoEdit Brain applying your choices…";
      updateBusyUI();
      try {
        const res = await state.client.sendBrainTurn(state.activeSlug, {
          prompt: summaryParts.join("; "),
          cardSelections: draft,
          driver,
          model: cfg.model || "",
          effort: cfg.effort || "",
          fromFreshTurn: true,
        });
        delete state.brainCardDraft[cardKey];
        const cardSyncDone = ["chat", "clarify", "fast_preset", "plan", "tool_direct"].includes(res?.mode);
        if (res?.mode === "consult_agent") {
          state.busyStatus = "CoEdit AI is checking with your agent…";
          updateBusyUI();
        } else if (cardSyncDone) {
          state.busy = false;
          updateBusyUI();
        }
        await refreshActiveDetail({
          preserveStreaming: !cardSyncDone,
        });
      } catch (err) {
        if (cardSubmitBtn.isConnected) cardSubmitBtn.disabled = false;
        state.busy = false;
        updateBusyUI();
        showToast("danger", err?.message || "Could not send card choices.");
      }
      return;
    }
    const brainChoiceBtn = ev.target.closest("[data-brain-choice]");
    if (brainChoiceBtn && state.activeSlug) {
      const choiceText = brainChoiceBtn.dataset.brainChoice || "";
      if (!choiceText) return;
      brainChoiceBtn.disabled = true;
      const driver = $("cliDriverSelect")?.value || "agy";
      const cfg = getDriverCliSettings(driver);
      state.busy = true;
      state.busyStartedAt = Date.now();
      state.busyStatus = "Understanding your choice…";
      updateBusyUI();
      try {
        const res = await state.client.sendBrainTurn(state.activeSlug, {
          prompt: choiceText,
          driver,
          model: cfg.model || "",
          effort: cfg.effort || "",
          fromFreshTurn: !state.activeProject?.plan,
        });
        const choiceSyncDone = ["chat", "clarify", "fast_preset", "plan", "tool_direct"].includes(res?.mode);
        if (res?.mode === "consult_agent") {
          state.busyStatus = "CoEdit AI is checking with your agent…";
          updateBusyUI();
        } else if (choiceSyncDone) {
          state.busy = false;
          updateBusyUI();
        }
        await refreshActiveDetail({
          preserveStreaming: !choiceSyncDone,
        });
      } catch (err) {
        state.busy = false;
        updateBusyUI();
        showToast("danger", err?.message || "Could not send choice.");
      }
      return;
    }
    const brainNextBtn = ev.target.closest("[data-brain-next]");
    if (brainNextBtn && state.activeSlug) {
      const label = brainNextBtn.dataset.brainNext || "";
      if (/^approve/i.test(label) && state.activeProject?.state?.phase === "preview_pending") {
        await approveCheckpoint("midway_preview", true);
        return;
      }
      const input = $("promptInput");
      if (input) {
        input.value = label;
        autoGrowInput();
        updateSendEnabled();
        input.focus();
      }
      return;
    }
    const planTweakBtn = ev.target.closest("[data-plan-tweak]");
    if (planTweakBtn && state.activeSlug) {
      const instruction = String($("planTweakInput")?.value || "").trim();
      if (!instruction) {
        showToast("info", "Type what you want changed first.");
        return;
      }
      planTweakBtn.disabled = true;
      try {
        await state.client.generatePlan(state.activeSlug, { instruction });
        await refreshActiveDetail({ preserveStreaming: false });
        showToast("good", "Plan updated.");
      } catch (err) {
        if (planTweakBtn.isConnected) planTweakBtn.disabled = false;
        showToast("danger", err?.message || "Could not tweak plan.");
      }
      return;
    }
    const planExecBtn = ev.target.closest("[data-plan-execute]");
    if (planExecBtn && state.activeSlug) {
      const planRoute = state.activeProject?.plan?.route || "";
      const isDirectRoute = planRoute === "direct" || planRoute === "guided_direct";
      const planKind = state.activeProject?.plan?.recipe?.kind || "";
      const isVideoRecipe = ["html_motion", "reframe", "reframe_caption", "beat_cut"].includes(planKind);
      const isExpressMode = ($("speedProfileSelect")?.value || state.tooling?.profile?.speedProfile) === "express";
      const reqQuality = isDirectRoute && isVideoRecipe && !isExpressMode ? "preview" : "final";
      const prevLabel = planExecBtn.innerHTML;
      state.pendingStageFocus = true;
      planExecBtn.disabled = true;
      planExecBtn.innerHTML = `<span class="spinner"></span> ${isDirectRoute ? (reqQuality === "preview" ? "Rendering preview…" : "Rendering…") : "Starting…"}`;
      const driver = $("cliDriverSelect")?.value || "agy";
      const driverCfg = getDriverCliSettings(driver);
      state.busy = true;
      state.busyStartedAt = Date.now();
      state.busyStatus = isDirectRoute
        ? reqQuality === "preview"
          ? "CoEdit is rendering a fast preview…"
          : "CoEdit is rendering & running QA…"
        : "Compiling execution packet…";
      updateBusyUI();
      try {
        const res = await state.client.executePacket(state.activeSlug, {
          driver,
          model: driverCfg.model || "",
          effort: driverCfg.effort || "",
          quality: reqQuality,
        });
        await refreshActiveDetail({ preserveStreaming: false });
        await refreshProjects();
        if (res?.mode === "direct") {
          state.busy = false;
          updateBusyUI();
          showToast(
            "good",
            reqQuality === "preview"
              ? "Fast preview ready — review it and approve final render!"
              : "Built directly by CoEdit (0 CLI agent tokens)!"
          );
        } else {
          showToast("info", `Packet sent to ${driver}.`);
        }
      } catch (err) {
        state.busy = false;
        updateBusyUI();
        if (planExecBtn.isConnected) {
          planExecBtn.disabled = false;
          planExecBtn.innerHTML = prevLabel;
        }
        showToast("danger", err?.message || "Could not start build.");
      }
      return;
    }
    const reviseBtn = ev.target.closest("[data-project-revise]");
    if (reviseBtn) {
      const scope = reviseBtn.dataset.projectRevise || "edit_only";
      const inputEl = $("promptInput");
      const rawDraft = inputEl.value;
      const typed = rawDraft.trim();
      reviseBtn.disabled = true;
      const ok = await reviseCurrentProject(scope, typed);
      if (ok) {
        if (typed && inputEl.value === rawDraft) {
          inputEl.value = "";
          autoGrowInput();
        }
      } else if (reviseBtn.isConnected) {
        reviseBtn.disabled = false;
      }
      return;
    }
    const allowBtn = ev.target.closest("[data-consent-allow]");
    if (allowBtn) {
      const appName = allowBtn.dataset.consentAllow;
      const cid = allowBtn.dataset.calloutId;
      try {
        await state.client.setConsent(appName, true, "Approved from chat");
        state.calloutState[cid] = "allowed";
        renderLiveBlock();
        await refreshTooling();
        showToast("good", `${friendlyAppName(appName)} allowed.`);
      } catch (err) {
        showToast("danger", err?.message || "Could not save permission.");
      }
      return;
    }
    const dismissBtn = ev.target.closest("[data-consent-dismiss]");
    if (dismissBtn) {
      state.calloutState[dismissBtn.dataset.consentDismiss] = "dismissed";
      renderLiveBlock();
      showToast("info", "Skipped for now — CoEdit will ask again if it needs to.");
      return;
    }
    const capApproveBtn = ev.target.closest("[data-cap-approve]");
    if (capApproveBtn) {
      const id = capApproveBtn.dataset.capApprove;
      capApproveBtn.disabled = true;
      capApproveBtn.textContent = "Installing…";
      try {
        const res = await state.client.decideCapability(id, "approve", { slug: state.activeSlug || "" });
        if (!res?.ok) throw new Error(res?.error || "Install failed.");
        await refreshTooling();
        renderActiveStage();
        showToast("good", `Installed ${res.request?.name || "capability"}.`);
      } catch (err) {
        showToast("danger", err?.message || "Could not install requested capability.");
        await refreshTooling();
        renderActiveStage();
      }
      return;
    }
    const capDenyBtn = ev.target.closest("[data-cap-deny]");
    if (capDenyBtn) {
      const id = capDenyBtn.dataset.capDeny;
      capDenyBtn.disabled = true;
      try {
        await state.client.decideCapability(id, "deny", { slug: state.activeSlug || "" });
        await refreshTooling();
        renderActiveStage();
        showToast("info", "Install request denied.");
      } catch (err) {
        showToast("danger", err?.message || "Could not update request.");
      }
      return;
    }
    const revealBtn = ev.target.closest("[data-reveal-path]");
    if (revealBtn && window.coeditDesktop?.revealInFolder) {
      window.coeditDesktop.revealInFolder(revealBtn.dataset.revealPath);
      return;
    }
    const openBtn = ev.target.closest("[data-open-path]");
    if (openBtn && window.coeditDesktop?.openPath) {
      window.coeditDesktop.openPath(openBtn.dataset.openPath);
    }
  });
  $("messageList").addEventListener("input", (ev) => {
    const inp = ev.target.closest("[data-brain-card-text]");
    if (!inp) return;
    const cardKey = inp.dataset.brainCardText;
    const fieldId = inp.dataset.field;
    if (cardKey && fieldId) {
      state.brainCardDraft[cardKey] = { ...(state.brainCardDraft[cardKey] || {}), [fieldId]: inp.value };
    }
  });
  $("messageList").addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    const inp = ev.target.closest("[data-brain-card-text]");
    if (!inp) return;
    ev.preventDefault();
    const cardEl = inp.closest("[data-brain-card]");
    const submitBtn = cardEl?.querySelector("[data-brain-card-submit]");
    submitBtn?.click();
  });

  // stage scroll follow
  $("stageScroll").addEventListener("scroll", () => {
    const s = $("stageScroll");
    state.scrollFollow = s.scrollHeight - s.scrollTop - s.clientHeight < 80;
    updateJumpLatest();
  });
  $("jumpLatestBtn").addEventListener("click", () => {
    state.scrollFollow = true;
    scrollToBottom();
    updateJumpLatest();
  });

  // drag & drop: the center chat canvas is the only drop target
  window.addEventListener("dragenter", (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    state.dragDepth += 1;
  });
  window.addEventListener("dragover", (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    const inCanvas = isInChatCanvas(ev);
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = inCanvas ? "copy" : "none";
    if (inCanvas) {
      showDropCurtain();
      const n = Math.max(1, fileCount(ev));
      setDropMessage(`Drop to attach · ${n} file${n === 1 ? "" : "s"}`, "Files stay in the composer until you send");
    } else {
      hideDropCurtain();
    }
  });
  window.addEventListener("dragleave", (ev) => {
    if (!hasFiles(ev) && state.dragDepth === 0) return;
    state.dragDepth = Math.max(0, state.dragDepth - 1);
    if (state.dragDepth === 0) hideDropCurtain();
  });
  window.addEventListener("drop", (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    const inCanvas = isInChatCanvas(ev);
    const dt = ev.dataTransfer;
    const files = dt?.files ? Array.from(dt.files) : [];
    let paths = [];
    if (window.coeditDesktop?.getPathsForFiles && files.length) {
      try {
        paths = window.coeditDesktop.getPathsForFiles(files) || [];
      } catch {}
    }
    hideDropCurtain();
    if (!files.length && !paths.length) return;
    if (!inCanvas) {
      showToast("warning", "Drop files in the chat area to attach them.");
      return;
    }
    addPendingFiles(files, paths);
  });
  window.addEventListener("paste", (ev) => {
    const files = Array.from(ev.clipboardData?.files || []);
    if (!files.length) return;
    ev.preventDefault();
    addPendingFiles(files);
  });

  // keyboard shortcuts
  window.addEventListener("keydown", (ev) => {
    const mod = ev.metaKey || ev.ctrlKey;
    if (mod) {
      const k = ev.key.toLowerCase();
      if (k === "k") {
        ev.preventDefault();
        togglePalette(true);
      } else if (k === "n" && !ev.shiftKey) {
        ev.preventDefault();
        startNewProject();
      } else if (k === "b") {
        ev.preventDefault();
        toggleLeft();
      } else if (ev.key === "\\") {
        ev.preventDefault();
        toggleRight();
      } else if (ev.key === ",") {
        ev.preventDefault();
        toggleSettings();
      } else if (k === "o") {
        ev.preventDefault();
        toggleThinking();
      }
      return;
    }
    if (ev.key === "Escape") {
      if (state.enginePopOpen) return setEnginePopOpen(false);
      if (state.palette.open) return togglePalette(false);
      if ($("settingsDialog")?.open) return closeSettings();
      if ($("guideDialog").open) return $("guideDialog").close();
    }
  });

  // window controls (Windows/Linux)
  if (window.coeditDesktop && window.coeditDesktop.platform !== "darwin") {
    $("winControls").classList.remove("hidden");
    $("winMinBtn").addEventListener("click", () => window.coeditDesktop.windowControls.minimize());
    $("winMaxBtn").addEventListener("click", () => window.coeditDesktop.windowControls.maximizeOrRestore());
    $("winCloseBtn").addEventListener("click", () => window.coeditDesktop.windowControls.close());
  }

  // system theme live update
  state.themeMedia.addEventListener?.("change", () => {
    if (state.themeChoice === "system") applyTheme();
  });
  // auto-dock Studio below 1280px
  state.narrowMedia.addEventListener?.("change", (ev) => {
    if (ev.matches) {
      state.rightCollapsed = true;
      state.userToggledRight = false;
    } else if (!state.userToggledRight) {
      state.rightCollapsed = false;
    }
    applyLayoutClasses();
  });
  window.addEventListener("resize", () => {
    if (!$("dropCurtain").classList.contains("hidden")) positionDropFrame();
  });
}

function labelForConsent(key) {
  return CONSENT_DEFS.find((d) => d.key === key)?.label || key;
}

/* ==========================================================================
   Realtime events
   ========================================================================== */

function applyProjectSummaryDelta(summary, { deleted = false, slug = "" } = {}) {
  if (deleted && slug) {
    state.projects = state.projects.filter((p) => p.slug !== slug);
    renderSidebarProjects();
    renderRailProjects();
    return true;
  }
  if (!summary || !summary.slug) return false;
  const idx = state.projects.findIndex((p) => p.slug === summary.slug);
  if (idx >= 0) {
    state.projects[idx] = { ...state.projects[idx], ...summary };
  } else {
    state.projects.push(summary);
  }
  state.projects.sort((a, b) => (b.updated_at_ms || 0) - (a.updated_at_ms || 0));
  renderSidebarProjects();
  renderRailProjects();
  return true;
}

function registerRealtimeHandlers() {
  const client = state.client;
  client.on("agent.delta", (d) => {
    if (d.slug !== state.activeSlug) return;
    state.streamingText += d.textDelta || "";
    if (state.busy) state.busyStatus = state.streamingThinking?.pulse || "Writing…";
    scheduleLiveRender();
  });
  client.on("brain.thinking", (d) => {
    if (d.slug !== state.activeSlug) return;
    state.streamingThinking = d;
    if (state.busy && d.pulse) {
      state.busyStatus = d.pulse;
      updateBusyLabel();
    }
    scheduleLiveRender();
  });
  client.on("agent.tool", (d) => {
    if (d.slug !== state.activeSlug) return;
    const tool = d.tool;
    if (!tool) return;
    const key = tool.stepIndex ?? tool.name;
    if (!state.toolStartTimes.has(key)) state.toolStartTimes.set(key, Date.now());
    const idx = state.streamingTools.findIndex((t) => (t.stepIndex ?? t.name) === key);
    if (idx >= 0) state.streamingTools[idx] = tool;
    else state.streamingTools.push(tool);
    if (toolSummary(tool) === "active") state.busyStatus = `Running ${tool.name || "tool"}…`;
    else if (state.busy) state.busyStatus = state.streamingText ? "Writing…" : "Working through it…";
    updateBusyLabel();
    scheduleLiveRender();
  });
  client.on("agent.callout", (d) => {
    if (d.slug !== state.activeSlug) return;
    const c = d.callout;
    if (!c) return;
    const id = `${c.kind || "callout"}:${c.appName || ""}:${state.streamingCallouts.length}`;
    state.streamingCallouts.push({ ...c, id });
    scheduleLiveRender();
  });
  client.on("agent.steer", async (d) => {
    if (d.slug !== state.activeSlug) return;
    state.busy = true;
    state.busyStartedAt = Date.now();
    state.busyStatus = "Adjusting direction…";
    state.streamingText = "";
    state.streamingTools = [];
    state.toolStartTimes.clear();
    state.errorNotice = "";
    resetLiveStreamCaches();
    updateBusyUI();
    await refreshActiveDetail({ preserveStreaming: false });
    renderLiveBlock();
  });
  client.on("agent.result", async (d) => {
    if (d.slug === state.activeSlug) {
      state.busy = false;
      state.busyStartedAt = 0;
      state.streamingText = "";
      state.streamingTools = [];
      resetLiveStreamCaches();
      if (d.status === "ERROR") {
        state.errorNotice = d.error || d.response || "The agent returned an error.";
      }
      updateBusyUI();
      await refreshActiveDetail({ preserveStreaming: false });
      renderLiveBlock();
    }
    scheduleProjectsRefresh();
  });
  client.on("agent.error", async (d) => {
    appendConsoleLine(`Agent notice: ${d.message || d.error || "error"}`);
    if (d.slug === state.activeSlug) {
      const wasAborted = d.error === "aborted_by_user";
      state.busy = false;
      state.busyStartedAt = 0;
      state.streamingText = "";
      state.streamingTools = [];
      resetLiveStreamCaches();
      if (!wasAborted) {
        state.errorNotice = d.message || d.error || "The agent hit an error.";
        showToast("danger", state.errorNotice);
      }
      updateBusyUI();
      await refreshActiveDetail({ preserveStreaming: false });
    }
  });
  client.on("project.updated", (d) => {
    const applied = applyProjectSummaryDelta(d?.summary, { deleted: d?.deleted, slug: d?.slug });
    if (!applied) scheduleProjectsRefresh();
    if (d?.slug && d.slug === state.activeSlug && !d.deleted) {
      const finishedPhase = d?.summary?.phase === "delivered" || d?.summary?.phase === "qa_pending";
      if (finishedPhase && state.busy && !state.streamingText) {
        state.busy = false;
        state.busyStartedAt = 0;
        updateBusyUI();
      }
      scheduleActiveDetailRefresh({ preserveStreaming: !finishedPhase });
    }
  });
  client.on("media.ingested", (d) => {
    if (d?.slug && d.slug === state.activeSlug) {
      if (state.activeProject) {
        if (d.manifest && typeof d.manifest === "object") {
          state.activeProject.mediaManifest = d.manifest;
        } else if (d.status) {
          state.activeProject.mediaManifest = {
            ...(state.activeProject.mediaManifest || {}),
            status: d.status,
          };
        }
        renderFileRibbon(state.activeProject);
      }
      if (d.status !== "processing") {
        scheduleActiveDetailRefresh({ preserveStreaming: true });
      }
    }
  });
  client.on("tooling.updated", () => scheduleToolingRefresh());
  client.on("updates.updated", (d) => {
    if (d?.kind === "app_downloaded" && d?.downloaded?.version) {
      state.updateDownloadBusy = false;
      showToast("good", `CoEdit v${d.downloaded.version} downloaded & verified — click Restart / Install.`);
    } else if (d?.kind === "app_error") {
      state.updateDownloadBusy = false;
    } else if (d?.kind === "studio_sync" && d?.sync?.applied) {
      scheduleToolingRefresh(40);
    }
    refreshUpdateStatus().catch(() => {});
  });
  client.on("consent.updated", (d) => {
    if (d?.consent && state.tooling) {
      state.tooling.consent = d.consent;
      renderConsentList();
    } else {
      scheduleToolingRefresh();
    }
  });
  client.on("capabilities.updated", async () => {
    await refreshTooling();
    if (state.activeSlug) renderActiveStage(false);
  });
  client.on("setup.progress", (ev) => {
    if (ev?.message) appendConsoleLine(`[install] ${ev.message}`);
  });
  client.on("ui_lock.updated", (d) => {
    if (d?.uiLock && state.tooling) {
      state.tooling.uiLock = d.uiLock;
      renderWorkersAndLock();
      renderReadinessRail();
    } else {
      scheduleToolingRefresh();
    }
  });
  client.on("qa.updated", (d) => {
    if (d?.qaState && state.tooling) {
      state.tooling.qaState = d.qaState;
      renderQaLog();
    } else {
      scheduleToolingRefresh();
    }
  });
  client.on("agent.subagents", (d) => {
    if (Array.isArray(d?.workers) && state.tooling) {
      state.tooling.workers = d.workers;
      renderWorkersAndLock();
      renderStudioOverview();
    } else {
      scheduleToolingRefresh();
    }
  });
  client.on("onboarding.progress", (ev) => {
    appendConsoleLine(`[setup] ${ev.message || ev.stage || "working"}`);
  });
  client.on("console.data", (ev) => {
    if (ev.slug && state.activeSlug && ev.slug !== state.activeSlug) return;
    const chunk = String(ev.chunk || "").trimEnd();
    if (chunk) appendConsoleLine(ev.stream === "stderr" ? `[stderr] ${chunk}` : chunk);
  });
  client.on("ws.close", () => {
    // Lightweight reconnect hint; client auto-reconnects.
  });
}

/* ==========================================================================
   Boot
   ========================================================================== */

async function refreshHealthVersion() {
  if (!state.client) return;
  try {
    const h = await state.client.health();
    const el = $("appVersionMeta");
    if (el && h?.version) el.textContent = `CoEdit Studio v${h.version}`;
  } catch {}
}

async function boot() {
  state.platform = detectPlatform();
  document.body.classList.add(`platform-${state.platform === "darwin" ? "darwin" : "other"}`);
  if (state.platform === "darwin") document.body.classList.add("platform-darwin");
  injectChromeIcons();
  applyTheme();
  // (layout icons are applied by applyLayoutClasses once state is ready)
  applyGlass();
  applyPlatformShortcuts();
  wireResizer();
  wireEvents();

  let conn = null;
  try {
    if (window.coeditDesktop) {
      conn = await window.coeditDesktop.getEngineConnection();
    } else {
      const qp = new URLSearchParams(window.location.search);
      conn = { baseUrl: window.location.origin, wsUrl: "", token: qp.get("token") || "" };
    }
  } catch (err) {
    console.error("No engine connection", err);
  }
  if (!conn?.baseUrl || !conn?.token) {
    showToast("danger", "Could not reach the CoEdit engine. Restart the app.");
    return;
  }

  state.client = new CoEditClient({ baseUrl: conn.baseUrl, wsUrl: conn.wsUrl || "", token: conn.token });
  registerRealtimeHandlers();
  state.client.connectEvents();

  // initial layout: Studio auto-docks below 1280px
  state.rightCollapsed = state.narrowMedia.matches;
  applyLayoutClasses();
  $("workspacePath").textContent = conn.coeditRoot || "—";
  if (!conn.coeditRoot) {
    state.client
      .getWorkspace()
      .then((res) => {
        if (res?.coeditRoot) $("workspacePath").textContent = res.coeditRoot;
      })
      .catch(() => {});
  }

  state.onboarding = createOnboarding({
    client: state.client,
    callbacks: {
      getPlatform: () => state.platform,
      prepareForTour: () => {
        if (state.leftCollapsed) toggleLeft(false);
        if (state.rightCollapsed) {
          state.rightCollapsed = false;
          state.userToggledRight = false;
          applyLayoutClasses();
        }
        renderActiveStage();
      },
      onComplete: async (payload) => {
        try {
          await state.client.completeSetup(payload);
          await refreshTooling();
          if (payload.cliAgent) $("cliDriverSelect").value = payload.cliAgent;
          renderEngineConfig();
          if (payload.tourCompleted) showToast("good", "Studio ready — you're all set.");
        } catch (err) {
          showToast("danger", err?.message || "Could not save setup.");
        }
      },
      showToast,
    },
  });

  await Promise.all([refreshProjects(), refreshTooling(), refreshHealthVersion()]);
  renderEngineConfig();
  renderActiveStage();
  // Lazy-load CLI models when the user opens the model popover (saves ~5s on startup).

  if (!state.tooling?.profile?.onboardingCompleted) {
    state.onboarding.open();
  }
  setTimeout(() => {
    runBackgroundUpdateAndSync().catch(() => {});
  }, 1500);
}

boot().catch((err) => {
  console.error(err);
  showToast("danger", "CoEdit failed to start the interface.");
});
