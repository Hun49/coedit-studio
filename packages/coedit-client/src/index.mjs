/**
 * Zero-dependency browser & Node client SDK for the CoEdit Engine loopback HTTP/WS API.
 */
export class CoEditClient {
  constructor({ baseUrl, wsUrl = "", token }) {
    if (!baseUrl || !token) {
      throw new Error("CoEditClient requires { baseUrl, token }");
    }
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.token = String(token);
    this.wsUrl =
      wsUrl ||
      `${this.baseUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(this.token)}`;
    this._ws = null;
    this._closed = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._listeners = new Map();
    this._anyListeners = new Set();
  }

  async _request(method, route, body = undefined, isForm = false) {
    const headers = { Authorization: `Bearer ${this.token}` };
    let payload = body;
    if (body !== undefined && !isForm) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const resp = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      body: payload,
    });
    const text = await resp.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { ok: false, error: "invalid_json", raw: text };
    }
    if (!resp.ok) {
      const err = new Error(parsed.message || parsed.error || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.payload = parsed;
      throw err;
    }
    return parsed;
  }

  health() {
    return this._request("GET", "/api/health");
  }

  diagnostics() {
    return this._request("GET", "/api/diagnostics");
  }

  detectEnvironment({ refresh = false } = {}) {
    return this._request("GET", `/api/onboarding/detect${refresh ? "?refresh=1" : ""}`);
  }

  completeSetup(payload) {
    return this._request("POST", "/api/onboarding/setup", payload);
  }

  getTooling() {
    return this._request("GET", "/api/tooling");
  }

  getCliModels({ driver = "", refresh = false } = {}) {
    const qs = new URLSearchParams();
    if (driver) qs.set("driver", driver);
    if (refresh) qs.set("refresh", "1");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this._request("GET", `/api/cli/models${suffix}`);
  }

  setServerEnabled(serverName, enabled) {
    return this._request("POST", "/api/servers", { serverName, enabled: Boolean(enabled) });
  }

  updateProfile(patch) {
    return this._request("POST", "/api/profile", patch);
  }

  getProviders() {
    return this._request("GET", "/api/providers");
  }

  setProviders(secrets) {
    return this._request("POST", "/api/providers", { secrets });
  }

  getWorkspace() {
    return this._request("GET", "/api/workspace");
  }

  switchWorkspace(coeditRoot) {
    return this._request("POST", "/api/workspace", { coeditRoot });
  }

  getConsent() {
    return this._request("GET", "/api/consent");
  }

  setConsent(appName, granted, note = "") {
    return this._request("POST", "/api/consent", { appName, granted, note });
  }

  getToolchain() {
    return this._request("GET", "/api/toolchain");
  }

  installToolchain({ targets, grantToolchainConsent = true, wait = false, force = false } = {}) {
    return this._request("POST", "/api/toolchain/install", { targets, grantToolchainConsent, wait, force });
  }

  updateToolchain({ targets, wait = false } = {}) {
    return this._request("POST", "/api/toolchain/update", { targets, grantToolchainConsent: true, wait });
  }

  getCapabilities() {
    return this._request("GET", "/api/capabilities");
  }

  requestCapability(payload) {
    return this._request("POST", "/api/capabilities/request", payload);
  }

  decideCapability(id, decision, { slug = "", notifyAgent = true, trustConfirmed = true } = {}) {
    return this._request("POST", "/api/capabilities/decide", {
      id,
      decision,
      slug,
      notifyAgent,
      trustConfirmed,
    });
  }

  releaseUiLock({ force = false } = {}) {
    return this._request("POST", "/api/ui-lock/release", { force });
  }

  listProjects() {
    return this._request("GET", "/api/projects");
  }

  createProject({ name = "", prompt = "", uniqueSuffix = true } = {}) {
    return this._request("POST", "/api/projects", { name, prompt, uniqueSuffix });
  }

  getProject(slug) {
    return this._request("GET", `/api/projects/${encodeURIComponent(slug)}`);
  }

  getMediaManifest(slug) {
    return this._request("GET", `/api/projects/${encodeURIComponent(slug)}/media-manifest`);
  }

  renameProject(slug, title) {
    return this._request("PATCH", `/api/projects/${encodeURIComponent(slug)}`, { title });
  }

  deleteProject(slug) {
    return this._request("DELETE", `/api/projects/${encodeURIComponent(slug)}`);
  }

  importPaths(slug, filePaths) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/import-paths`, {
      filePaths,
    });
  }

  uploadFiles(slug, files) {
    const form = new FormData();
    for (const file of files || []) {
      form.append("file", file, file.name);
    }
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/upload`, form, true);
  }

  mediaUrl(slug, bucket, name) {
    return `${this.baseUrl}/api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(
      bucket
    )}/${encodeURIComponent(name)}?token=${encodeURIComponent(this.token)}`;
  }

  thumbUrl(slug, bucket, name) {
    return `${this.baseUrl}/api/projects/${encodeURIComponent(slug)}/thumb/${encodeURIComponent(
      bucket
    )}/${encodeURIComponent(name)}?token=${encodeURIComponent(this.token)}`;
  }

  sendChat(slug, { prompt, driver = "", model = "", effort = "", attachments = [], mode = "queue" }) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/chat`, {
      prompt,
      driver,
      model,
      effort,
      attachments,
      mode,
    });
  }

  prewarmProject(slug, driver = "") {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/prewarm`, { driver });
  }

  abortChat(slug) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/abort`, {});
  }

  updateCheckpoint(slug, { checkpoint, approved = true, artifactPaths = null, notes = "", notifyAgent = true }) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/checkpoint`, {
      checkpoint,
      approved,
      artifactPaths,
      notes,
      notifyAgent,
    });
  }

  reviseProject(slug, { scope = "edit_only", reason = "", archivePrevious = true, notifyAgent = true } = {}) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/revise`, {
      scope,
      reason,
      archivePrevious,
      notifyAgent,
    });
  }

  runIntake(slug, { prompt = "", answers = null, notes = "" } = {}) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/intake`, {
      prompt,
      answers,
      notes,
    });
  }

  generatePlan(slug, { instruction = "", brainMode = "" } = {}) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/plan`, {
      instruction,
      brainMode,
    });
  }

  editPlan(slug, edits) {
    return this._request("PATCH", `/api/projects/${encodeURIComponent(slug)}/plan`, edits);
  }

  executePacket(slug, { quality = "final", driver = "", model = "", effort = "", deltaNote = "" } = {}) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/execute`, {
      quality,
      driver,
      model,
      effort,
      deltaNote,
    });
  }

  getBrainStatus() {
    return this._request("GET", "/api/brain/status");
  }

  controlBrainModel(action, { modelId = "" } = {}) {
    return this._request("POST", "/api/brain/model", { action, modelId });
  }

  sendBrainTurn(slug, { prompt = "", driver = "", model = "", effort = "", attachments = [], autoDispatch = true, fromFreshTurn = false, cardSelections = null, allowCards = false, skipPlan = false } = {}) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/brain-turn`, {
      prompt,
      driver,
      model,
      effort,
      attachments,
      autoDispatch,
      fromFreshTurn,
      ...(typeof allowCards === "boolean" ? { allowCards } : {}),
      ...(typeof skipPlan === "boolean" && skipPlan ? { skipPlan } : {}),
      ...(cardSelections && typeof cardSelections === "object" ? { cardSelections } : {}),
    });
  }

  getPresetsAndTemplates() {
    return this._request("GET", "/api/presets-and-templates");
  }

  getUpdateStatus() {
    return this._request("GET", "/api/updates/status");
  }

  checkUpdates({ includeBeta, autoDownloadIfImportant = true, waitDownload = false } = {}) {
    return this._request("POST", "/api/updates/check", {
      ...(typeof includeBeta === "boolean" ? { includeBeta } : {}),
      autoDownloadIfImportant,
      waitDownload,
    });
  }

  downloadUpdate(release = null) {
    return this._request("POST", "/api/updates/download", release ? { release } : {});
  }

  checkStudioSync({ autoApply = true, force = false } = {}) {
    return this._request("POST", "/api/studio-sync/check", { autoApply, force });
  }

  applyStudioSync({ force = false } = {}) {
    return this._request("POST", "/api/studio-sync/apply", { force });
  }

  runShell(slug, command) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/shell`, { command });
  }

  stopShell(slug, runId) {
    return this._request("POST", `/api/projects/${encodeURIComponent(slug)}/shell/stop`, { runId });
  }

  on(eventName, handler) {
    let set = this._listeners.get(eventName);
    if (!set) {
      set = new Set();
      this._listeners.set(eventName, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  onAny(handler) {
    this._anyListeners.add(handler);
    return () => this._anyListeners.delete(handler);
  }

  connectEvents(WebSocketImpl = globalThis.WebSocket) {
    this._closed = false;
    if (!WebSocketImpl) {
      throw new Error("No WebSocket implementation available");
    }
    if (this._ws && (this._ws.readyState === 0 || this._ws.readyState === 1)) {
      return;
    }
    const ws = new WebSocketImpl(this.wsUrl);
    this._ws = ws;
    const bindWs = (evName, handler) => {
      if (typeof ws.addEventListener === "function") {
        ws.addEventListener(evName, handler);
      } else if (typeof ws.on === "function") {
        ws.on(evName, handler);
      }
    };

    bindWs("open", () => {
      this._reconnectAttempt = 0;
      this._emitLocal("ws.open", {});
    });

    bindWs("message", (ev) => {
      try {
        const payload = ev && typeof ev === "object" && "data" in ev ? ev.data : ev;
        const text =
          typeof payload === "string"
            ? payload
            : typeof globalThis.Buffer !== "undefined" && globalThis.Buffer.isBuffer(payload)
            ? payload.toString("utf8")
            : payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)
            ? new TextDecoder().decode(payload)
            : String(payload || "{}");
        const msg = JSON.parse(text || "{}");
        this._emitLocal(msg.event, msg.data, msg.ts);
      } catch (err) {
        this._emitLocal("ws.error", { message: err?.message || "Invalid WebSocket message" });
      }
    });

    bindWs("error", (ev) => {
      this._emitLocal("ws.error", { message: ev?.message || ev?.error?.message || "WebSocket error" });
    });

    bindWs("close", () => {
      if (this._ws === ws) this._ws = null;
      this._emitLocal("ws.close", {});
      if (!this._closed) {
        if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
        const delay = Math.min(8000, 400 * 2 ** this._reconnectAttempt);
        this._reconnectAttempt += 1;
        this._reconnectTimer = setTimeout(() => {
          this._reconnectTimer = null;
          if (!this._closed) this.connectEvents(WebSocketImpl);
        }, delay);
        this._reconnectTimer.unref?.();
      }
    });
  }

  _emitLocal(event, data, ts = Date.now()) {
    const handlers = this._listeners.get(event);
    if (handlers) {
      for (const fn of handlers) fn(data, { event, ts });
    }
    for (const fn of this._anyListeners) fn({ event, data, ts });
  }

  disconnectEvents() {
    this._closed = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._ws) {
      try {
        this._ws.close();
      } catch {}
      this._ws = null;
    }
  }
}
