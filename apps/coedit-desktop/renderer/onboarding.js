/* CoEdit first-run flow: Hello → Scan → Fix → Trust → 4-stop Spotlight Tour.
   Real preflight data only. Skippable, re-runnable from the sidebar. */

import {
  esc,
  icon,
  friendlyAppName,
  installHint,
  CONSENT_DEFS,
} from "./ui.js";

const RUNTIME_ROWS = [
  { key: "python", label: "Python runtime", core: true },
  { key: "node", label: "Node.js + npm/npx", core: true },
  { key: "uv", label: "uv package manager", core: true },
  { key: "ffmpeg", label: "FFmpeg", core: true },
  { key: "ffprobe", label: "FFprobe", core: true },
  { key: "rea", label: "REA app inspector", core: false },
  { key: "faster_whisper", label: "Offline captions (faster-whisper)", core: false },
  { key: "playwright", label: "HTML motion renderer (Playwright)", core: false },
];

const TOUR_STOPS = [
  {
    target: "#leftSidebar",
    title: "Your projects live here.",
    body: "Every chat becomes a project you can come back to — with its own files, previews, and final exports.",
    side: "right",
  },
  {
    target: "#composerBox",
    title: "Describe it like you'd tell a friend.",
    body: "No settings, no jargon. Say what you're making and drop any files you already have.",
    side: "above",
  },
  {
    target: "#homeState",
    title: "Drop anything, anywhere.",
    body: "Drop footage, images, or audio anywhere in the window. Hover a project in the sidebar to put files straight into it.",
    side: "below",
  },
  {
    target: "#rightPanel",
    title: "The Studio panel.",
    body: "Live progress, active project files, and running workers stay visible here — and Apps & permissions live in Settings (⌘,).",
    side: "left",
  },
];

export function createOnboarding({ client, callbacks }) {
  const dialog = document.getElementById("onboardingDialog");
  const body = document.getElementById("onboardingBody");
  const bar = document.getElementById("onboardingStepsBar");
  const countEl = document.getElementById("onboardingStepCount");
  const overlay = document.getElementById("tourOverlay");
  const spotlight = document.getElementById("tourSpotlight");
  const tip = document.getElementById("tourTip");
  const tipCount = document.getElementById("tourStepCount");
  const tipTitle = document.getElementById("tourTitle");
  const tipBody = document.getElementById("tourBody");
  const tipNext = document.getElementById("tourNextBtn");
  const tipSkip = document.getElementById("tourSkipBtn");

  const st = {
    step: 1,
    detection: null,
    loading: true,
    error: null,
    selectedCli: "agy",
    selectedApps: new Set(),
    customApps: [],
    consents: {},
    install: { running: false, percent: 0, message: "", error: "" },
    freeCliChoice: "opencode",
    tour: { active: false, index: 0 },
  };

  function currentPlatform() {
    return callbacks.getPlatform?.() || "unknown";
  }

  async function copyText(text) {
    try {
      if (window.coeditDesktop?.copyText) {
        await window.coeditDesktop.copyText(text);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      return true;
    } catch {
      return false;
    }
  }

  /* ---------- open / close ---------- */

  function open() {
    st.step = 1;
    st.detection = null;
    st.loading = true;
    st.error = null;
    st.tour = { active: false, index: 0 };
    hideTour();
    render();
    if (!dialog.open) dialog.showModal();
    // Fetch real machine state in parallel with the Hello screen
    client
      .detectEnvironment({ refresh: true })
      .then((det) => {
        st.detection = det;
        st.loading = false;
        const installedCli = (det.cliAgents || []).find((c) => c.installed);
        st.selectedCli = det.workspaceProfile?.cliAgent || det.profile?.cliAgent || installedCli?.id || "agy";
        st.selectedApps = new Set((det.apps || []).filter((a) => a.installed).map((a) => a.id));
        st.customApps = [];
        const grants = det.consent?.grants || {};
        st.consents = {};
        for (const def of CONSENT_DEFS) st.consents[def.key] = Boolean(grants[def.key]?.granted);
        if (st.step === 2) render();
      })
      .catch((err) => {
        st.error = err?.message || "Could not scan this machine.";
        st.loading = false;
        if (st.step === 2) render();
      });
  }

  function close() {
    hideTour();
    if (dialog.open) dialog.close();
  }

  function markCompleted(completedTour) {
    const payload = {
      cliAgent: st.selectedCli,
      selectedApps: (st.detection?.apps || [])
        .filter((a) => st.selectedApps.has(a.id))
        .concat(st.customApps),
      customApps: st.customApps,
      consents: st.consents,
      tourCompleted: Boolean(completedTour),
    };
    callbacks.onComplete?.(payload);
  }

  /* ---------- render shell ---------- */

  function renderProgress() {
    if (bar) {
      bar.innerHTML = [1, 2, 3, 4, 5]
        .map((n) => `<div class="step-seg${n < st.step ? " done" : n === st.step ? " current" : ""}"></div>`)
        .join("");
    }
    if (countEl) countEl.textContent = `${st.step} / 5`;
  }

  function render() {
    renderProgress();
    if (!body) return;
    if (st.step === 1) renderHello();
    else if (st.step === 2) renderScan();
    else if (st.step === 3) renderFix();
    else if (st.step === 4) renderTrust();
    body.scrollTop = 0;
  }

  /* ---------- Step 1: Hello ---------- */

  function renderHello() {
    const letters = "COEDIT".split("")
      .map((ch, i) => `<span class="ow-letter" style="animation-delay:${i * 24}ms">${ch}</span>`)
      .join("");
    body.innerHTML = `
      <div class="onboarding-wordmark" aria-hidden="true">${letters}</div>
      <h2 class="onboarding-title">Your studio is already on this machine.</h2>
      <p class="onboarding-sub">CoEdit drives the creative apps you already own — offline, with your permission. Tell it what you imagine; it checks what's ready, shows you a preview, and makes the final cut.</p>
      <div class="onboarding-actions">
        <button type="button" class="btn btn-ghost" data-ob="skip-first">Skip for now</button>
        <div class="right">
          <button type="button" class="btn btn-primary" data-ob="to-scan">Begin setup ${icon("arrow-right", 15)}</button>
        </div>
      </div>`;
  }

  /* ---------- Step 2: Scan ---------- */

  function renderScan() {
    if (st.error) {
      body.innerHTML = `
        <h2 class="onboarding-title">Couldn't finish the scan.</h2>
        <p class="onboarding-sub">${esc(st.error)}</p>
        <div class="onboarding-actions">
          <button type="button" class="btn btn-ghost" data-ob="back-hello">Back</button>
          <div class="right"><button type="button" class="btn btn-primary" data-ob="retry-scan">Retry scan</button></div>
        </div>`;
      return;
    }

    if (st.loading || !st.detection) {
      const skeleton = ["Python runtime", "FFmpeg", "Node.js", "Creative apps"].map((label, i) => `
        <div class="scan-row" style="--i:${i}">
          <span class="scan-row-icon"><span class="spinner"></span></span>
          <span class="scan-row-name">${esc(label)}</span>
          <span class="scan-state" style="color:var(--text-tertiary)">CHECKING…</span>
        </div>`).join("");
      body.innerHTML = `
        <h2 class="onboarding-title">Checking what's ready.</h2>
        <p class="onboarding-sub">Reading your runtimes and creative apps on this machine.</p>
        <div class="scan-list">${skeleton}</div>
        <div class="onboarding-actions">
          <span></span>
          <div class="right"><button type="button" class="btn btn-primary" disabled>Scanning…</button></div>
        </div>`;
      return;
    }

    const det = st.detection;
    const runtimes = det.runtimes || {};
    const apps = det.apps || [];
    const platformName = currentPlatform();

    const rows = [];
    let idx = 0;
    const runtimesHtml = RUNTIME_ROWS.map((r) => {
      const ok = Boolean(runtimes[r.key]);
      const state = ok ? "ready" : r.core ? "required" : "optional";
      const label = ok ? "READY" : r.core ? "REQUIRED" : "OPTIONAL";
      return scanRowHtml({
        name: r.label,
        state,
        label,
        i: idx++,
      });
    }).join("");

    const appList = apps.filter((a) => a.id !== "ffmpeg_media" && (a.builtin || a.installed)).slice(0, 10);
    const installedCreativeCount = appList.filter((a) => a.installed).length;
    const appsHtml = appList.length
      ? appList
          .map((a) => {
            const state = a.installed ? "ready" : "optional";
            return scanRowHtml({
              name: friendlyAppName(a),
              state,
              label: a.installed ? "READY" : "OPTIONAL",
              i: idx++,
            });
          })
          .join("")
      : `<div class="scan-row"><span class="scan-row-name" style="color:var(--text-tertiary)">No creative apps found yet — you can add them later.</span></div>`;

    const cliAgents = det.cliAgents || [];
    const anyCliInstalled = cliAgents.some((c) => c.installed);
    const driversHtml = cliAgents
      .map((c) => {
        const selected = st.selectedCli === c.id;
        return `<button type="button" class="driver-option${selected ? " selected" : ""}" data-cli="${esc(c.id)}" ${c.installed ? "" : "disabled"} title="${c.installed ? esc(c.executable || c.label) : "Not installed yet — install OpenCode or Gemini CLI in the next step"}">
          <span class="status-dot ${c.installed ? "green" : "grey"}"></span>
          <span>${esc(c.label)}</span>
          ${selected ? icon("check", 14) : ""}
        </button>`;
      })
      .join("");
    const noCliHint = !anyCliInstalled
      ? `<p class="micro-note" style="margin-top:6px">No CLI agent installed yet — CoEdit can install <strong>OpenCode</strong> or <strong>Gemini CLI</strong> for you in the next step.</p>`
      : "";

    body.innerHTML = `
      <h2 class="onboarding-title">Checking what's ready.</h2>
      <p class="onboarding-sub">${installedCreativeCount} creative app${installedCreativeCount === 1 ? "" : "s"} found · scanned just now.</p>
      <div class="scan-list">
        <div class="scan-sweep" aria-hidden="true"></div>
        <div class="scan-group-label">RUNTIMES</div>
        ${runtimesHtml}
        <div class="scan-group-label">CREATIVE APPS</div>
        ${appsHtml}
      </div>
      <div class="driver-block">
        <span class="driver-label">AI agent engine that drives CoEdit</span>
        <div class="driver-list" role="group" aria-label="Choose CLI agent">${driversHtml || `<span class="faq">No agent CLIs detected — you can pick one later.</span>`}</div>
        ${noCliHint}
      </div>
      <div class="onboarding-actions">
        <button type="button" class="btn btn-ghost" data-ob="back-hello">Back</button>
        <div class="right">
          <button type="button" class="btn btn-primary" data-ob="to-fix">Continue</button>
        </div>
      </div>`;
  }

  function scanRowHtml({ name, state, label, i }) {
    const iconHtml =
      state === "ready"
        ? `<span class="scan-row-icon check ready">${icon("check", 16)}</span>`
        : state === "required"
        ? `<span class="scan-row-icon required">${icon("alert-circle", 16)}</span>`
        : `<span class="scan-row-icon optional"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M6 12h12"/></svg></span>`;
    return `<div class="scan-row" style="--i:${i}">
      ${iconHtml}
      <span class="scan-row-name">${esc(name)}</span>
      <span class="scan-state ${state}">${esc(label)}</span>
    </div>`;
  }

  /* ---------- Step 3: Fix what's missing ---------- */

  function buildFixList() {
    const det = st.detection || {};
    const runtimes = det.runtimes || {};
    const apps = det.apps || [];
    const plat = currentPlatform();
    const fixes = [];

    if (!runtimes.ffmpeg || !runtimes.ffprobe) {
      fixes.push({
        id: "ffmpeg",
        managedTarget: "ffmpeg",
        name: "FFmpeg + FFprobe",
        why: "Required for video, captions, thumbnails and audio.",
        hint: installHint("ffmpeg_media", plat) || "brew install ffmpeg",
        core: true,
      });
    }
    if (!runtimes.node) {
      fixes.push({
        id: "node",
        managedTarget: "node",
        name: "Node.js + npm/npx",
        why: "Required for CoEdit connectors, Remotion motion, and installing tools.",
        hint: installHint("node", plat),
        core: true,
      });
    }
    if (!runtimes.uv) {
      fixes.push({
        id: "uv",
        managedTarget: "uv",
        name: "uv + Python environment",
        why: "Prepares CoEdit's isolated Python MCP servers (.venv).",
        hint: installHint("uv", plat),
        core: true,
      });
    } else if (!runtimes.venvReady) {
      fixes.push({
        id: "venv",
        managedTarget: "venv",
        name: "CoEdit Python runtime (.venv)",
        why: "Syncs Python dependencies for media, Vision QA, and GenAI servers.",
        hint: "uv sync --group dev",
        core: true,
      });
    }
    if (!(det.cliAgents || []).some((c) => c.installed)) {
      const cliPkg = st.freeCliChoice === "gemini_cli" ? "@google/gemini-cli" : "opencode-ai";
      const cliName = st.freeCliChoice === "gemini_cli" ? "Gemini CLI (free tier)" : "OpenCode CLI (open source)";
      fixes.push({
        id: st.freeCliChoice,
        managedTarget: st.freeCliChoice,
        name: cliName,
        why: "No AI CLI agent was found yet — CoEdit can install one into ~/.coedit/tools.",
        hint: `npm install -g ${cliPkg}`,
        core: true,
      });
    }
    if (!runtimes.rea) {
      fixes.push({
        id: "rea",
        managedTarget: "rea",
        name: "REA app inspector",
        why: "Lets CoEdit inspect apps it doesn't have a connector for yet.",
        hint: installHint("rea", plat),
        core: false,
      });
    }
    if (!runtimes.playwright && !det.browser?.playwright) {
      fixes.push({
        id: "playwright",
        name: "HTML motion renderer (Playwright)",
        why: "Renders interactive HTML product launch reels & UI designs cleanly offline.",
        hint: installHint("playwright", plat),
        core: false,
      });
    }
    const installedSet = new Set(apps.filter((a) => a.installed).map((a) => a.id));
    for (const id of ["capcut", "blender", "davinci_resolve"]) {
      if (!installedSet.has(id)) {
        const app = apps.find((a) => a.id === id);
        fixes.push({
          id,
          name: friendlyAppName(id),
          why: appTierWhy(id),
          hint: installHint(id, plat),
          core: false,
        });
      }
    }
    const adobeIds = ["photoshop", "after_effects", "premiere_pro", "illustrator"];
    if (adobeIds.every((id) => !installedSet.has(id))) {
      fixes.push({
        id: "adobe",
        name: "Adobe apps (PS · AE · PR · AI)",
        why: "For Photoshop posters, After Effects comps, Premiere timelines, Illustrator vectors.",
        hint: "Install via Adobe Creative Cloud",
        core: false,
      });
    }
    return fixes;
  }

  function appTierWhy(id) {
    if (id === "capcut") return "Finish edits and export inside CapCut Desktop.";
    if (id === "blender") return "3D product shots, staging and camera moves.";
    if (id === "davinci_resolve") return "Timeline grading and delivery through Resolve.";
    return "";
  }

  function renderFix() {
    const fixes = st.detection ? buildFixList() : [];
    const coreMissing = fixes.some((f) => f.core);

    if (!st.detection) {
      body.innerHTML = `
        <h2 class="onboarding-title">A couple of things you could add.</h2>
        <p class="onboarding-sub">Still scanning this machine — go back a step to retry.</p>
        <div class="onboarding-actions">
          <button type="button" class="btn btn-ghost" data-ob="back-scan">Back</button>
          <div class="right"><button type="button" class="btn btn-primary" data-ob="to-trust">Continue</button></div>
        </div>`;
      return;
    }

    if (fixes.length === 0) {
      body.innerHTML = `
        <h2 class="onboarding-title">Everything's ready.</h2>
        <p class="onboarding-sub">CoEdit found every runtime and creative app it knows how to drive.</p>
        <div class="ready-note">
          <span style="color:var(--green-fg);display:inline-flex">${icon("check-circle", 18)}</span>
          <span>Nothing to add. You can always rescan later from Settings → Apps &amp; permissions.</span>
        </div>
        <div class="onboarding-actions">
          <button type="button" class="btn btn-ghost" data-ob="back-scan">Back</button>
          <div class="right"><button type="button" class="btn btn-primary" data-ob="to-trust">Continue</button></div>
        </div>`;
      return;
    }

    const cards = fixes
      .map(
        (f) => `
      <div class="fix-card${f.core ? " core" : ""}">
        <span class="status-dot ${f.core ? "red" : "yellow"}"></span>
        <div class="fix-info">
          <span class="fix-name">${esc(f.name)}</span>
          <span class="fix-why">${esc(f.why)}</span>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-copy-hint="${esc(f.hint)}" data-copy-id="${esc(f.id)}">
          ${icon("copy", 13)}<span>Copy command</span>
        </button>
      </div>`
      )
      .join("");

    const installableTargets = fixes.map((f) => f.managedTarget).filter(Boolean);
    if (installableTargets.includes("uv") && !installableTargets.includes("venv")) {
      installableTargets.push("venv");
    }
    const installBanner = installableTargets.length
      ? `<div class="ready-note" style="flex-direction:column;align-items:stretch;gap:8px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <div>
              <strong>One-click CoEdit setup</strong>
              <div class="micro-note" style="margin:2px 0 0">Downloads and SHA-256 verifies missing tools into <code>~/.coedit/tools/</code> so CoEdit manages updates itself.</div>
            </div>
            <button type="button" class="btn btn-primary btn-sm" data-ob="install-toolchain" ${st.install.running ? "disabled" : ""}>
              ${st.install.running ? `<span class="spinner"></span> Installing (${st.install.percent}%)…` : "Allow & install missing tools"}
            </button>
          </div>
          ${st.install.message ? `<div class="micro-note" style="color:${st.install.error ? "var(--red-fg)" : "var(--text-secondary)"}">${esc(st.install.message)}</div>` : ""}
        </div>`
      : "";

    body.innerHTML = `
      <h2 class="onboarding-title">${coreMissing ? "Let CoEdit finish setting up your studio." : "A couple of things you could add."}</h2>
      <p class="onboarding-sub">${coreMissing ? "Approve once below to install missing runtimes cleanly inside ~/.coedit/tools/, or copy individual commands." : "Optional — everything below works without them."}</p>
      ${installBanner}
      <div class="fix-list">${cards}</div>
      <div class="onboarding-actions">
        <button type="button" class="btn btn-ghost" data-ob="back-scan">Back</button>
        <div class="right">
          <button type="button" class="btn btn-ghost" data-ob="to-trust">I'll do this later</button>
          <button type="button" class="btn btn-primary" data-ob="to-trust" ${st.install.running ? "disabled" : ""}>Continue</button>
        </div>
      </div>`;
  }

  /* ---------- Step 4: Trust ---------- */

  function consentAvailable(def) {
    if (def.always) return true;
    const apps = st.detection?.apps || [];
    if (def.needsApp) return apps.some((a) => a.id === def.needsApp && a.installed);
    if (def.needsAppAny) return apps.some((a) => def.needsAppAny.includes(a.id) && a.installed);
    return false;
  }

  function renderTrust() {
    const defsHtml = CONSENT_DEFS.map((def) => {
      const available = consentAvailable(def);
      const on = Boolean(st.consents[def.key]);
      let desc = def.desc;
      if (!available) {
        const needed = def.needsApp ? friendlyAppName(def.needsApp) : "the app";
        desc = `Install ${needed} first — you can allow it later in Settings → Apps & permissions.`;
      }
      return `
      <div class="perm-card${available ? "" : " disabled"}">
        <span class="status-dot ${available ? (on ? "green" : "yellow") : "grey"}"></span>
        <div class="perm-info">
          <span class="perm-name">${esc(def.label)}</span>
          <span class="perm-desc">${esc(desc)}</span>
        </div>
        <label class="switch" title="${available ? "Toggle permission" : "Not available yet"}">
          <input type="checkbox" data-consent-key="${esc(def.key)}" ${on ? "checked" : ""} ${available ? "" : "disabled"} aria-label="Allow ${esc(def.label)}" />
          <span class="switch-track"></span>
        </label>
      </div>`;
    }).join("");

    body.innerHTML = `
      <h2 class="onboarding-title">Nothing happens without your say-so.</h2>
      <p class="onboarding-sub">CoEdit can drive apps on this computer. You choose which, and you can change this at any time in Settings → Apps &amp; permissions.</p>
      <div class="perm-list">
        <div class="perm-card">
          <span class="status-dot green"></span>
          <div class="perm-info">
            <span class="perm-name">FFmpeg</span>
            <span class="perm-desc">Built in — runs locally on your files. No permission needed.</span>
          </div>
          <span class="app-state ready">READY</span>
        </div>
        ${defsHtml}
      </div>
      <p class="micro-note">Revocable any time in Settings → Apps &amp; permissions.</p>
      <div class="onboarding-actions">
        <button type="button" class="btn btn-ghost" data-ob="back-fix">Back</button>
        <div class="right">
          <button type="button" class="btn btn-ghost" data-ob="to-tour-later">Decide later</button>
          <button type="button" class="btn btn-primary" data-ob="to-tour">Continue</button>
        </div>
      </div>`;
  }

  /* ---------- Step 5: Spotlight tour ---------- */

  function startTour() {
    st.step = 5;
    if (dialog.open) dialog.close();
    st.tour = { active: true, index: 0 };
    overlay.classList.remove("hidden");
    overlay.setAttribute("aria-hidden", "false");
    // Make sure both side panels are visible for the tour
    callbacks.prepareForTour?.();
    showTourStop(0);
    tipNext?.focus();
  }

  function hideTour() {
    if (overlay) {
      overlay.classList.add("hidden");
      overlay.setAttribute("aria-hidden", "true");
    }
    st.tour.active = false;
  }

  function showTourStop(index) {
    const stop = TOUR_STOPS[index];
    if (!stop) return finishTour();
    st.tour.index = index;
    const target = document.querySelector(stop.target);
    if (!target) {
      showTourStop(index + 1);
      return;
    }
    const rect = target.getBoundingClientRect();
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(4, rect.left - pad);
    const top = Math.max(4, rect.top - pad);
    const width = Math.min(vw - 8, rect.width + pad * 2);
    const height = Math.min(vh - 8, rect.height + pad * 2);
    spotlight.style.left = `${left}px`;
    spotlight.style.top = `${top}px`;
    spotlight.style.width = `${width}px`;
    spotlight.style.height = `${height}px`;

    tipCount.textContent = `${index + 1} / ${TOUR_STOPS.length}`;
    tipTitle.textContent = stop.title;
    tipBody.textContent = stop.body;
    tipNext.textContent = index === TOUR_STOPS.length - 1 ? "Start creating" : "Next";

    // Position the tooltip near the cutout, clamped to the viewport.
    const tipW = 300;
    const tipH = tip.offsetHeight || 170;
    const margin = 12;
    let tx;
    let ty;
    if (stop.side === "right") {
      tx = left + width + 14;
      ty = top + Math.min(120, Math.max(0, height / 2 - tipH / 2));
    } else if (stop.side === "left") {
      tx = left - tipW - 14;
      ty = top + 90;
    } else if (stop.side === "above") {
      tx = left + width / 2 - tipW / 2;
      ty = top - tipH - 14;
    } else {
      tx = left + width / 2 - tipW / 2;
      ty = top + height + 14;
    }
    tx = Math.min(vw - tipW - margin, Math.max(margin, tx));
    ty = Math.min(vh - tipH - margin, Math.max(margin, ty));
    tip.style.left = `${tx}px`;
    tip.style.top = `${ty}px`;
  }

  function nextTourStop() {
    if (!st.tour.active) return;
    if (st.tour.index >= TOUR_STOPS.length - 1) {
      finishTour();
    } else {
      showTourStop(st.tour.index + 1);
    }
  }

  function skipTour() {
    if (!st.tour.active) return;
    hideTour();
    markCompleted(false);
    document.getElementById("promptInput")?.focus();
  }

  function finishTour() {
    hideTour();
    markCompleted(true);
    document.getElementById("promptInput")?.focus();
  }

  /* ---------- event wiring ---------- */

  body?.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-ob], [data-cli], [data-copy-hint]");
    if (!btn) return;

    if (btn.dataset.cli) {
      if (btn.disabled) return;
      st.selectedCli = btn.dataset.cli;
      body.querySelectorAll("[data-cli]").forEach((b) => {
        const on = b.dataset.cli === st.selectedCli;
        b.classList.toggle("selected", on);
        const existingCheck = b.querySelector("svg.ico-check");
        if (on && !existingCheck) b.insertAdjacentHTML("beforeend", icon("check", 14));
        if (!on && existingCheck) existingCheck.remove();
      });
      return;
    }

    if (btn.dataset.copyHint) {
      const ok = await copyText(btn.dataset.copyHint);
      if (ok) {
        const labelSpan = btn.querySelector("span");
        if (labelSpan) labelSpan.textContent = "Copied";
        btn.classList.add("copied");
        if (labelSpan) labelSpan.style.color = "var(--green-fg)";
        setTimeout(() => {
          if (labelSpan) labelSpan.textContent = "Copy command";
          if (labelSpan) labelSpan.style.color = "";
        }, 2000);
      } else {
        callbacks.showToast?.("warning", "Couldn't copy — select the text manually.");
      }
      return;
    }

    const action = btn.dataset.ob;
    if (action === "skip-first") {
      close();
    } else if (action === "to-scan") {
      st.step = 2;
      render();
    } else if (action === "back-hello") {
      st.step = 1;
      render();
    } else if (action === "retry-scan") {
      st.error = null;
      st.loading = true;
      render();
      client
        .detectEnvironment({ refresh: true })
        .then((det) => {
          st.detection = det;
          st.loading = false;
          const installedCli = (det.cliAgents || []).find((c) => c.installed);
          st.selectedCli = det.workspaceProfile?.cliAgent || det.profile?.cliAgent || installedCli?.id || "agy";
          st.selectedApps = new Set((det.apps || []).filter((a) => a.installed).map((a) => a.id));
          const grants = det.consent?.grants || {};
          st.consents = {};
          for (const def of CONSENT_DEFS) st.consents[def.key] = Boolean(grants[def.key]?.granted);
          render();
        })
        .catch((err) => {
          st.error = err?.message || "Could not scan this machine.";
          st.loading = false;
          render();
        });
    } else if (action === "install-toolchain") {
      const fixes = st.detection ? buildFixList() : [];
      const targets = fixes.map((f) => f.managedTarget).filter(Boolean);
      if (targets.includes("uv") && !targets.includes("venv")) targets.push("venv");
      if (!targets.length) return;
      st.consents["coedit-toolchain"] = true;
      st.install = { running: true, percent: 5, message: "Starting verified toolchain installation…", error: "" };
      renderFix();
      const unsub = client.on("setup.progress", (ev) => {
        if (ev?.kind !== "toolchain") return;
        st.install = {
          running: true,
          percent: Number(ev.percent ?? st.install.percent),
          message: ev.message || "Installing…",
          error: ev.status === "error" ? ev.message : "",
        };
        if (st.step === 3) renderFix();
      });
      try {
        const res = await client.installToolchain({ targets, grantToolchainConsent: true, wait: true });
        unsub();
        const det = await client.detectEnvironment({ refresh: true });
        st.detection = det;
        const installedCli = (det.cliAgents || []).find((c) => c.installed);
        if (installedCli) st.selectedCli = installedCli.id;
        st.install = {
          running: false,
          percent: 100,
          message: res?.ok ? "All selected runtimes are installed and verified." : "Finished with some warnings — review items below.",
          error: res?.ok ? "" : "partial",
        };
        callbacks.showToast?.(res?.ok ? "good" : "warning", st.install.message);
        if (st.step === 3) renderFix();
      } catch (err) {
        unsub();
        st.install = { running: false, percent: 0, message: err?.message || "Toolchain installation failed.", error: err?.message || "failed" };
        callbacks.showToast?.("danger", st.install.message);
        if (st.step === 3) renderFix();
      }
    } else if (action === "to-fix") {
      st.step = 3;
      render();
    } else if (action === "back-scan") {
      st.step = 2;
      render();
    } else if (action === "to-trust") {
      st.step = 4;
      render();
    } else if (action === "back-fix") {
      st.step = 3;
      render();
    } else if (action === "to-tour" || action === "to-tour-later") {
      startTour();
    }
  });

  body?.addEventListener("change", async (ev) => {
    const input = ev.target.closest("[data-consent-key]");
    if (!input) return;
    const key = input.dataset.consentKey;
    const next = Boolean(input.checked);
    const prev = st.consents[key];
    st.consents[key] = next;
    try {
      await client.setConsent(key, next, "Confirmed during desktop onboarding");
      callbacks.showToast?.(next ? "good" : "info", next ? `${labelForConsent(key)} allowed.` : `${labelForConsent(key)} turned off.`);
    } catch (err) {
      st.consents[key] = prev;
      input.checked = Boolean(prev);
      callbacks.showToast?.("danger", err?.message || "Could not save permission.");
    }
  });

  dialog?.addEventListener("cancel", (ev) => {
    // Esc closes the setup dialog without saving; safe to re-open from sidebar.
    ev.preventDefault();
    close();
  });

  tipNext?.addEventListener("click", nextTourStop);
  tipSkip?.addEventListener("click", skipTour);
  window.addEventListener("keydown", (ev) => {
    if (!st.tour.active) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      skipTour();
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      nextTourStop();
    } else if (ev.key === "ArrowLeft" && st.tour.index > 0) {
      ev.preventDefault();
      showTourStop(st.tour.index - 1);
    } else if (ev.key === "Tab" && tip) {
      const focusable = Array.from(tip.querySelectorAll("button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])"));
      if (focusable.length) {
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      }
    }
  });
  window.addEventListener("resize", () => {
    if (st.tour.active) showTourStop(st.tour.index);
  });

  function labelForConsent(key) {
    return CONSENT_DEFS.find((d) => d.key === key)?.label || key;
  }

  return {
    open,
    close,
    isTourActive: () => st.tour.active,
    isOpen: () => dialog?.open || st.tour.active,
  };
}
