import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mediateAgentOutcome, narrateLiveProgress, normalizeBrainMode } from "./brain/brainService.mjs";
import { formatPreprocessedAssetsSummary } from "./brain/mediaPreprocess.mjs";
import { buildCompactExecutionPrompt } from "./brain/packetCompiler.mjs";
import { parseAgyStreamLine, parseDriverStreamLine, resolveDriverCommand } from "./cliDrivers.mjs";
import { buildAugmentedEnv, findBinary } from "./envPath.mjs";
import { appendProjectMessage, getProjectDetail, getProjectTurnContext, syncProjectMediaCounters, updateProjectJsonLocked } from "./projectStore.mjs";

const ORCHESTRATOR_BUNDLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export { parseAgyStreamLine };

export function detectCalloutsFromTool(tool) {
  if (!tool || !tool.output) return null;
  let parsed = null;
  if (typeof tool.output === "string" && tool.output.trim().startsWith("{")) {
    try {
      parsed = JSON.parse(tool.output);
    } catch {
      parsed = null;
    }
  } else if (typeof tool.output === "object") {
    parsed = tool.output;
  }
  if (!parsed) return null;
  if (parsed.error === "consent_required") {
    return {
      tone: "warning",
      kind: "consent_required",
      appName: parsed.app_name || "external-app",
      message: parsed.message || "Permission needed to control app.",
    };
  }
  return null;
}

export class AgentOrchestrator {
  constructor({ coeditRoot, bundleRoot = ORCHESTRATOR_BUNDLE_ROOT, emitEvent, spawnFn = spawn, getDiscoverySnapshot = null, localLlm = null }) {
    this.coeditRoot = coeditRoot;
    this.bundleRoot = bundleRoot;
    this.emitEvent = emitEvent;
    this.spawnFn = spawnFn;
    this.getDiscoverySnapshot = getDiscoverySnapshot;
    this.localLlm = localLlm;
    this.sessions = new Map();
    this.activeWorkers = new Map();
    this.provisionQueue = [];
    this.provisioning = false;
    this.bgProcs = new Set();
    this._venvSyncPromise = null;
  }

  getActiveWorkers() {
    const now = Date.now();
    for (const [k, w] of this.activeWorkers.entries()) {
      const st = String(w?.state || "").toUpperCase();
      const finished = st === "DONE" || st === "COMPLETED" || st === "ERROR" || st === "KILLED";
      if (finished && now - Number(w?.updatedAtMs || 0) > 30_000) {
        this.activeWorkers.delete(k);
      }
    }
    return [...this.activeWorkers.values()];
  }

  getSessionStatus(slug) {
    const sess = this.sessions.get(slug);
    return {
      slug,
      running: Boolean(sess?.busy),
      warmProcess: Boolean(sess?.proc && !sess.proc.killed),
      driver: sess?.driver || "agy",
      conversationId: sess?.conversationId || null,
      queuedTurns: sess ? sess.queue.length : 0,
    };
  }

  hasBusySessions() {
    for (const sess of this.sessions.values()) {
      if (sess?.busy) return true;
    }
    return false;
  }

  _getProfile() {
    const profilePath = path.join(this.coeditRoot, ".coedit", "workspace_profile.json");
    if (!existsSync(profilePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(profilePath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  _getDisabledServers() {
    const profile = this._getProfile();
    return Array.isArray(profile?.disabledServers) ? profile.disabledServers : [];
  }

  _getSpeedProfile() {
    return this._getProfile()?.speedProfile === "express" ? "express" : "guided";
  }

  _getPrunedServers() {
    const profile = this._getProfile();
    if (profile.autoPruneUnusedMcps === false) return [];
    const disabled = new Set(this._getDisabledServers().map((s) => String(s || "").trim().toLowerCase()));
    const snap = typeof this.getDiscoverySnapshot === "function" ? this.getDiscoverySnapshot() : null;
    if (!snap || !Array.isArray(snap.apps) || snap.apps.length === 0) return [];
    const installedById = new Map(snap.apps.map((a) => [String(a.id || "").toLowerCase(), Boolean(a.installed)]));
    const selectedSet = new Set((Array.isArray(profile.selectedApps) ? profile.selectedApps : []).map((s) => String(s).toLowerCase()));
    const pruned = [];
    for (const id of ["blender", "capcut"]) {
      if (!disabled.has(id) && !selectedSet.has(id) && installedById.get(id) === false) {
        pruned.push(id);
      }
    }
    if (!disabled.has("resolve") && !selectedSet.has("davinci_resolve") && !selectedSet.has("resolve") && installedById.get("davinci_resolve") === false) {
      pruned.push("resolve");
    }
    const adobeIds = ["photoshop", "after_effects", "premiere_pro", "illustrator"];
    if (
      !disabled.has("adobe") &&
      !adobeIds.some((id) => selectedSet.has(id) || installedById.get(id) === true) &&
      adobeIds.some((id) => installedById.has(id))
    ) {
      pruned.push("adobe");
    }
    return pruned;
  }

  _resolveDriverCmd(driver, { slug, conversationId, autoApprove = false, model = "", effort = "" }) {
    return resolveDriverCommand(driver, {
      coeditRoot: this.coeditRoot,
      slug,
      conversationId,
      autoApprove,
      model,
      effort,
      disabledServers: this._getDisabledServers(),
      prunedServers: this._getPrunedServers(),
    });
  }

  _resolveDriverSettings(profile, driverId) {
    const d = String(driverId || "agy").trim().toLowerCase();
    const map = profile?.cliSettings;
    const cfg = map && typeof map === "object" ? map[d] || {} : {};
    return {
      provider: typeof cfg?.provider === "string" ? cfg.provider.trim() : "",
      model: typeof cfg?.model === "string" ? cfg.model.trim() : "",
      effort: typeof cfg?.effort === "string" ? cfg.effort.trim().toLowerCase() : "",
    };
  }

  invalidateIdleSessions() {
    const profile = this._getProfile();
    for (const sess of this.sessions.values()) {
      if (sess.busy || !sess.proc) continue;
      const cfg = this._resolveDriverSettings(profile, sess.driver);
      const autoApprove = profile.autoApproveCliPermissions === true;
      if (
        cfg.model !== (sess.model || "") ||
        cfg.effort !== (sess.effort || "") ||
        autoApprove !== sess.autoApprove
      ) {
        this._killSessionProc(sess);
        sess.model = cfg.model;
        sess.effort = cfg.effort;
        sess.autoApprove = autoApprove;
      }
    }
  }

  async _buildTurnPrompt(slug, agentPrompt, isFirstTurnInSession, { isSteer = false, turnKind = "build" } = {}) {
    const detail = await getProjectTurnContext(this.coeditRoot, slug);
    const rev = detail?.state?.revision || 1;
    const phase = detail?.state?.phase || "intake";
    const disabledServers = this._getDisabledServers();
    const speedProfile = this._getSpeedProfile();
    const speedNote =
      speedProfile === "express"
        ? `- [Speed Mode: EXPRESS] Skip redundant Q&A when files or goal are clear: save the brief immediately, fire Turn-1 parallel subagents (batch_generate_assets / concurrent workers), render fast draft previews with quality="preview" (540x960 @ 24fps or stage_and_render_preview), and run single-pass inspect_video_qc before asking for final approval.`
        : "";
    const disabledNote = disabledServers.length
      ? `- Disabled MCP servers by user in Settings (do NOT call tools from): ${disabledServers.map((s) => `coedit-${s}`).join(", ")}`
      : "";
    if (turnKind === "consult") {
      const inputsList = detail?.inputs?.map((f) => f.relPath) || [];
      const ingestSummary = formatPreprocessedAssetsSummary(detail?.mediaManifest, { includePromptHints: true });
      const prefs = detail?.brainState?.locked_preferences;
      const prefsText =
        prefs && typeof prefs === "object" && Object.keys(prefs).length
          ? Object.entries(prefs)
              .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
              .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("|") : v}`)
              .join(", ")
          : "";
      return [
        `[CoEdit AI Technical Consultation · project=${slug}]`,
        `- The user asked a creative design or technical question that CoEdit AI escalated to you as middleman.`,
        `- Project directory: projects/${slug}/ · Input files (${inputsList.length}): ${inputsList.join(", ") || "(none)"}`,
        ...(prefsText ? [`- Living user preferences so far: ${prefsText}`] : []),
        ...(ingestSummary ? ["- Pre-processed media already ready under working/ingest/:", ingestSummary] : []),
        ...(disabledNote ? [disabledNote] : []),
        `- Answer clearly, concisely, and accurately (inspecting repo/workspace files or referencing working/ingest/ artifacts if helpful). Do NOT start final rendering or overwrite deliverables unless the user explicitly asks to build/edit files now.`,
        "",
        agentPrompt,
      ].join("\n");
    }
    if (!isFirstTurnInSession && !isSteer) return agentPrompt;
    if (isSteer) {
      return [
        `[Mid-Task Course Adjustment from User · project=${slug} · phase=${phase} · revision=v${rev}]`,
        `- Acknowledge the user's update directly in 1-2 plain everyday sentences before continuing.`,
        `- Stop stale edits or outdated subagents, adjust your script/brief/plan to match the new instruction, and reuse useful inputs without wasting work.`,
        ...(speedNote ? [speedNote] : []),
        ...(disabledNote ? [disabledNote] : []),
        `- When presenting a brief, preview, or final cut for review, summarize what you built and ask targeted feedback questions. If the user rejects it or asks to redo/re-script, call reset_project_for_revision(slug="${slug}", ...) to archive old drafts cleanly (never deleting inputs/), rewrite deeper, and re-run subagents + Vision QA.`,
        "",
        "User adjustment:",
        agentPrompt,
      ].join("\n");
    }
    // If CoEdit Brain already compiled & locked an execution packet, send the compact execution handoff
    // to dramatically reduce redundant Q&A and full-repo skill discovery tokens.
    const packetPath = path.join(this.coeditRoot, "projects", slug, "execution_packet.json");
    if (isFirstTurnInSession && existsSync(packetPath)) {
      try {
        const packet = JSON.parse(readFileSync(packetPath, "utf8"));
        if (packet && packet.version === 1 && packet.slug === slug) {
          const compact = buildCompactExecutionPrompt(packet, { slug });
          return [
            compact,
            ...(disabledNote ? [disabledNote] : []),
            ...(agentPrompt ? ["", "Additional user note:", agentPrompt] : []),
          ].join("\n");
        }
      } catch {}
    }
    const inputsList = detail?.inputs?.map((f) => f.relPath) || [];
    const rawIngestSummary = formatPreprocessedAssetsSummary(detail?.mediaManifest, { includePromptHints: true });
    const header = [
      `[CoEdit Session Context]`,
      `- Active project slug: ${slug} (revision v${rev})`,
      `- Project directory: projects/${slug}/`,
      `- Current input files (${inputsList.length}): ${inputsList.join(", ") || "(none uploaded yet)"}`,
      ...(rawIngestSummary ? [`- Pre-processed assets ready in working/ingest/ (reuse directly):`, rawIngestSummary] : []),
      ...(speedNote ? [speedNote] : []),
      ...(disabledNote ? [disabledNote] : []),
      `- Follow CoEdit workflow: run coedit_preflight_check, clarify creative vision in plain non-technical terms if vague, use parallel coedit_media_editor/coedit_designer/coedit_3d_artist/coedit_app_controller/coedit_qa_reviewer subagents cleanly (coedit-subagent-directing), request missing skills/CLIs/plugins via request_capability_install (never run unconsented installs), require real fast quality="preview" previews under projects/${slug}/preview/ before final outputs, ask user feedback at reviews, and call reset_project_for_revision if the user rejects a pass and asks for a remake.`,
      "",
      "User request:",
    ].join("\n");
    return `${header}\n${agentPrompt}`;
  }

  async _persistConversationId(slug, conversationId, driver = "") {
    if (!conversationId) return;
    const cleanDriver = String(driver || "").trim().toLowerCase();
    await updateProjectJsonLocked(this.coeditRoot, slug, (state) => {
      const nextMap = {
        ...(state.conversation_ids && typeof state.conversation_ids === "object" ? state.conversation_ids : {}),
        ...(cleanDriver ? { [cleanDriver]: conversationId } : {}),
      };
      if (
        state.conversation_id === conversationId &&
        (!cleanDriver || state.conversation_driver === cleanDriver) &&
        state.conversation_ids?.[cleanDriver] === conversationId
      ) {
        return state;
      }
      state.conversation_id = conversationId;
      if (cleanDriver) {
        state.conversation_driver = cleanDriver;
        state.conversation_ids = nextMap;
      }
      state.updated_at_ms = Date.now();
      return state;
    });
  }

  _resolveDriverConversationId(projectState, targetDriver) {
    const d = String(targetDriver || "agy").trim().toLowerCase();
    const map = projectState?.conversation_ids;
    if (map && typeof map === "object" && typeof map[d] === "string" && map[d]) {
      return map[d];
    }
    const legacy = projectState?.conversation_id || null;
    if (!legacy) return null;
    if (projectState?.conversation_driver && projectState.conversation_driver !== d) {
      return null;
    }
    if (d !== "opencode" && String(legacy).startsWith("ses_")) {
      return null;
    }
    return legacy;
  }

  async sendChatMessage({
    slug,
    prompt,
    agentPrompt = "",
    turnKind = "build",
    driver = "",
    model = "",
    effort = "",
    attachments = [],
    mode = "queue",
  }) {
    const cleanPrompt = String(prompt || "").trim();
    const cleanAgentPrompt = String(agentPrompt || cleanPrompt).trim();
    const cleanKind = turnKind === "consult" ? "consult" : "build";
    if (!cleanPrompt) {
      return { ok: false, error: "empty_prompt" };
    }
    const detail = await getProjectDetail(this.coeditRoot, slug);
    if (!detail) {
      return { ok: false, error: "project_not_found" };
    }

    const userMsg = await appendProjectMessage(this.coeditRoot, slug, {
      role: "user",
      content: cleanPrompt,
      attachments,
      status: "done",
    });

    this.emitEvent("project.updated", { slug });

    const profile = this._getProfile();
    const chosenDriver = driver || profile.cliAgent || "agy";
    const autoApprove = profile.autoApproveCliPermissions === true;
    const savedCfg = this._resolveDriverSettings(profile, chosenDriver);
    const chosenModel = typeof model === "string" && model.trim() ? model.trim() : savedCfg.model;
    const chosenEffort = typeof effort === "string" && effort.trim() ? effort.trim().toLowerCase() : savedCfg.effort;
    const expectedConvId = this._resolveDriverConversationId(detail.state, chosenDriver);

    let sess = this.sessions.get(slug);
    if (!sess) {
      sess = {
        slug,
        driver: chosenDriver,
        autoApprove,
        model: chosenModel,
        effort: chosenEffort,
        conversationId: expectedConvId,
        proc: null,
        busy: false,
        queue: [],
        turnsSent: 0,
        lineBuffer: "",
        activeTurn: null,
      };
      this.sessions.set(slug, sess);
    } else if (
      chosenDriver !== sess.driver ||
      autoApprove !== sess.autoApprove ||
      chosenModel !== (sess.model || "") ||
      chosenEffort !== (sess.effort || "")
    ) {
      this._killSessionProc(sess);
      if (chosenDriver !== sess.driver) {
        sess.driver = chosenDriver;
        sess.conversationId = expectedConvId;
        sess.turnsSent = 0;
      }
      sess.autoApprove = autoApprove;
      sess.model = chosenModel;
      sess.effort = chosenEffort;
    }

    const steerMode = mode === "steer" && sess.busy;
    if (steerMode) {
      // Save partial progress cleanly before switching onto user's adjusted course
      const prevTurn = sess.activeTurn;
      if (prevTurn && (String(prevTurn.text || "").trim() || (prevTurn.tools || []).length > 0)) {
        const partial = String(prevTurn.text || "").trim();
        await appendProjectMessage(this.coeditRoot, slug, {
          role: "assistant",
          content: partial ? `${partial}\n\n*(Paused to adjust to your latest direction.)*` : "*(Paused mid-step to adjust to your latest direction.)*",
          tools: prevTurn.tools || [],
          subagents: prevTurn.subagents || [],
          status: "interrupted",
        });
      }
      for (const stale of sess.queue) {
        try {
          stale.resolve({ ok: true, superseded: true });
        } catch {}
      }
      sess.queue = [];
      this._killSessionProc(sess);
      if (prevTurn) {
        sess.activeTurn = null;
        sess.busy = false;
        prevTurn.finish({ ok: true, interruptedForSteer: true });
      }
      this.emitEvent("agent.steer", {
        slug,
        messageId: userMsg.id,
        message: "Adjusting active work to your latest prompt…",
      });
    }

    return new Promise((resolve) => {
      sess.queue.push({ userPrompt: cleanPrompt, agentPrompt: cleanAgentPrompt, turnKind: cleanKind, isSteer: steerMode, resolve });
      if (!sess.busy) {
        this._drainQueue(sess);
      } else {
        resolve({
          ok: true,
          queued: true,
          position: sess.queue.length,
          messageId: userMsg.id,
        });
      }
    });
  }

  async prewarmSession(slug, { driver = "" } = {}) {
    const profile = this._getProfile();
    const chosenDriver = driver || profile.cliAgent || "agy";
    if (chosenDriver !== "agy") {
      return { ok: true, skipped: "non_warm_driver", driver: chosenDriver };
    }
    const detail = await getProjectDetail(this.coeditRoot, slug);
    if (!detail) {
      return { ok: false, error: "project_not_found" };
    }
    const autoApprove = profile.autoApproveCliPermissions === true;
    const savedCfg = this._resolveDriverSettings(profile, "agy");
    let sess = this.sessions.get(slug);
    if (!sess) {
      sess = {
        slug,
        driver: "agy",
        autoApprove,
        model: savedCfg.model,
        effort: savedCfg.effort,
        conversationId: this._resolveDriverConversationId(detail.state, "agy"),
        proc: null,
        busy: false,
        queue: [],
        turnsSent: 0,
        lineBuffer: "",
        activeTurn: null,
      };
      this.sessions.set(slug, sess);
    } else if (
      !sess.busy &&
      (savedCfg.model !== (sess.model || "") || savedCfg.effort !== (sess.effort || "") || autoApprove !== sess.autoApprove)
    ) {
      this._killSessionProc(sess);
      sess.model = savedCfg.model;
      sess.effort = savedCfg.effort;
      sess.autoApprove = autoApprove;
    }
    if (sess.proc && !sess.proc.killed) {
      return { ok: true, alreadyWarm: true, slug };
    }
    if (this.spawnFn === spawn) {
      const env = buildAugmentedEnv({ COEDIT_ROOT: this.coeditRoot }, this.coeditRoot);
      const isWin = process.platform === "win32";
      const agyBin = findBinary(isWin ? ["agy.exe", "agy.cmd", "agy"] : ["agy"], env);
      if (!agyBin) {
        return { ok: true, skipped: "agy_not_installed", slug };
      }
    }
    this._ensureWarmAgyProcess(sess);
    return { ok: true, prewarmed: true, slug };
  }

  _stopThinkingTimer(sess) {
    if (sess?.thinkingTimer) {
      clearInterval(sess.thinkingTimer);
      sess.thinkingTimer = null;
    }
  }

  async _emitThinkingTick(sess, turn, { force = false } = {}) {
    if (!sess || sess.activeTurn !== turn || !sess.busy) return;
    const now = Date.now();
    if (!force && now - (turn.lastThinkAtMs || 0) < 1200) return;
    if (turn.thinkInFlight) return;
    turn.thinkInFlight = true;
    turn.lastThinkAtMs = now;
    try {
      const profile = this._getProfile();
      const elapsedSec = Math.max(0, Math.round((now - (turn.startedAtMs || now)) / 1000));
      const idx = turn.thinkIndex || 0;
      turn.thinkIndex = idx + 1;
      const thought = await Promise.race([
        narrateLiveProgress({
          coeditRoot: this.coeditRoot,
          bundleRoot: this.bundleRoot,
          userGoal: turn.userPrompt || "",
          workflowId: turn.workflowId || "other",
          skills: turn.skills || [],
          activeTools: turn.tools || [],
          elapsedSec,
          tickIndex: idx,
          brainConfig: { brainMode: normalizeBrainMode(profile.brainMode || "auto"), localLlmModel: profile.localLlmModel || "", useOllama: Boolean(profile.brainUseOllama) },
          localLlm: this.localLlm,
        }),
        new Promise((r) => setTimeout(() => r(null), 3400)),
      ]);
      if (thought && sess.activeTurn === turn && sess.busy) {
        this.emitEvent("brain.thinking", {
          slug: sess.slug,
          pulse: thought.pulse,
          thinkingTitle: thought.thinkingTitle,
          steps: thought.steps,
          why: thought.why,
          elapsedSec,
          source: thought.source,
        });
      }
    } catch {
      // Never allow narrator errors to affect agent turn execution
    } finally {
      turn.thinkInFlight = false;
    }
  }

  _startThinkingLoop(sess, turn) {
    this._stopThinkingTimer(sess);
    void this._emitThinkingTick(sess, turn, { force: true });
    const timer = setInterval(() => {
      if (!sess.busy || sess.activeTurn !== turn) {
        this._stopThinkingTimer(sess);
        return;
      }
      void this._emitThinkingTick(sess, turn);
    }, 3500);
    timer.unref?.();
    sess.thinkingTimer = timer;
  }

  async _buildMediatedMessage(sess, turn, { rawText, status, errDetail = "" }) {
    const detail = await getProjectDetail(this.coeditRoot, sess.slug).catch(() => null);
    const profile = this._getProfile();
    const mediated = await Promise.race([
      mediateAgentOutcome({
        coeditRoot: this.coeditRoot,
        bundleRoot: this.bundleRoot,
        userGoal: turn?.userPrompt || detail?.state?.user_prompt || "",
        rawText: rawText || "",
        status,
        errDetail,
        tools: turn?.tools || [],
        detail,
        turnKind: turn?.turnKind || "build",
        brainConfig: {
          brainMode: normalizeBrainMode(profile.brainMode || "auto"),
          localLlmModel: profile.localLlmModel || "",
          useOllama: Boolean(profile.brainUseOllama),
        },
        localLlm: this.localLlm,
      }),
      new Promise((r) => setTimeout(() => r(null), 7500)),
    ]).catch(() => null);

    const cleanRaw = String(rawText || "");
    const fallbackText = cleanRaw || (status === "ERROR" ? errDetail || "Agent returned an error." : "(completed)");
    const isErr = String(status).toUpperCase() === "ERROR";
    const summaryText = mediated?.summary || "";
    const content = isErr ? fallbackText : summaryText || fallbackText;
    const rawContent =
      isErr
        ? fallbackText
        : mediated?.rawContent && mediated.rawContent !== content
        ? mediated.rawContent
        : "";
    return appendProjectMessage(this.coeditRoot, sess.slug, {
      role: "assistant",
      content,
      brainSummary: summaryText,
      rawContent,
      nextChoices: mediated?.nextChoices || [],
      nextCard: mediated?.nextCard || null,
      brainReplyTemplate: mediated?.replyTemplate || "",
      agentJson: mediated?.agentJson || null,
      tools: turn?.tools || [],
      subagents: turn?.subagents || [],
      status: status === "SUCCESS" ? "done" : "error",
    });
  }

  _killSessionProc(sess) {
    this._stopThinkingTimer(sess);
    const proc = sess.proc;
    if (proc && !proc.killed) {
      try {
        proc.stdin?.end();
        proc.kill("SIGTERM");
        const kt = setTimeout(() => {
          try {
            if (!proc.killed) proc.kill("SIGKILL");
          } catch {}
        }, 1500);
        kt.unref?.();
      } catch {}
    }
    sess.proc = null;
    sess.lineBuffer = "";
  }

  closeProjectSession(slug) {
    const sess = this.sessions.get(slug);
    if (!sess) return;
    sess.queue = [];
    this._killSessionProc(sess);
    if (sess.activeTurn) {
      const done = sess.activeTurn.finish;
      sess.activeTurn = null;
      done({ ok: false, deleted: true });
    }
    sess.busy = false;
    this.sessions.delete(slug);
  }

  abortTurn(slug) {
    const sess = this.sessions.get(slug);
    if (!sess) return { ok: false, error: "session_not_found" };
    sess.queue = [];
    this._killSessionProc(sess);
    if (sess.activeTurn) {
      const done = sess.activeTurn.finish;
      sess.activeTurn = null;
      sess.busy = false;
      done({ ok: false, aborted: true });
    }
    this.emitEvent("agent.error", { slug, error: "aborted_by_user", message: "Stopped active turn." });
    return { ok: true, slug, aborted: true };
  }

  _ensureWarmAgyProcess(sess) {
    if (sess.proc && !sess.proc.killed) return sess.proc;
    const spec = this._resolveDriverCmd("agy", {
      slug: sess.slug,
      conversationId: sess.conversationId,
      autoApprove: sess.autoApprove,
      model: sess.model || "",
      effort: sess.effort || "",
    });
    const proc = this.spawnFn(spec.exe, spec.args, {
      cwd: this.coeditRoot,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(spec.shell ? { shell: true } : {}),
    });
    sess.proc = proc;
    sess.lineBuffer = "";

    proc.stdin?.on("error", () => {});

    proc.stdout?.on("data", (chunk) => {
      if (sess.proc !== proc) return;
      sess.lineBuffer += chunk.toString("utf8");
      const lines = sess.lineBuffer.split(/\r?\n/);
      sess.lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        Promise.resolve(this._handleAgyLine(sess, line)).catch(() => {});
      }
    });

    proc.stderr?.on("data", (chunk) => {
      if (sess.proc !== proc) return;
      const text = chunk.toString("utf8");
      if (sess.activeTurn) {
        sess.activeTurn.stderr = `${sess.activeTurn.stderr || ""}${text}`.slice(-2000);
      }
      this.emitEvent("console.data", { slug: sess.slug, stream: "agent_stderr", chunk: text });
    });

    proc.on("error", (err) => {
      if (sess.proc !== proc) return;
      sess.proc = null;
      if (sess.activeTurn) {
        const turn = sess.activeTurn;
        sess.activeTurn = null;
        sess.busy = false;
        this.emitEvent("agent.error", { slug: sess.slug, error: "spawn_failed", message: err.message });
        turn.finish({ ok: false, error: err.message });
        this._drainQueue(sess);
      }
    });

    proc.on("close", (code) => {
      if (sess.proc !== proc) return;
      if (sess.lineBuffer.trim()) {
        this._handleAgyLine(sess, sess.lineBuffer);
      }
      sess.proc = null;
      sess.lineBuffer = "";
      if (sess.activeTurn) {
        const turn = sess.activeTurn;
        sess.activeTurn = null;
        sess.busy = false;
        const errDetail = (turn.error || turn.stderr || "").trim();
        const msg =
          turn.text ||
          (code === 0
            ? ""
            : errDetail
            ? `agy failed (exit code ${code}): ${errDetail}`
            : `Agent (agy) exited with code ${code}`);
        if (code !== 0) {
          if (/not found/i.test(errDetail)) sess.conversationId = null;
          this.emitEvent("agent.error", { slug: sess.slug, error: "process_exited", driver: "agy", code, message: msg });
        }
        turn.finish({ ok: code === 0, response: msg, exitCode: code });
        this._drainQueue(sess);
      }
    });

    return proc;
  }

  async _applyStreamEvent(sess, ev, { persistResult = true } = {}) {
    if (!ev) return;

    if (ev.conversationId) {
      sess.conversationId = ev.conversationId;
      this._persistConversationId(sess.slug, ev.conversationId, sess.driver);
    }

    const turn = sess.activeTurn;
    if (ev.kind === "init") {
      this.emitEvent("agent.init", {
        slug: sess.slug,
        conversationId: ev.conversationId,
        toolsCount: (ev.tools || []).length,
        permissionMode: ev.permissionMode || null,
      });
      return;
    }

    if (ev.kind === "step_update") {
      if (ev.textDelta) {
        if (turn) turn.text += ev.textDelta;
        this.emitEvent("agent.delta", {
          slug: sess.slug,
          textDelta: ev.textDelta,
          state: ev.state,
          stepIndex: ev.stepIndex ?? null,
        });
      }
      if (ev.tool) {
        if (turn) {
          const existingIdx = turn.tools.findIndex((t) => (t.stepIndex ?? t.name) === (ev.tool.stepIndex ?? ev.tool.name));
          if (existingIdx >= 0) turn.tools[existingIdx] = ev.tool;
          else turn.tools.push(ev.tool);
        }
        this.emitEvent("agent.tool", { slug: sess.slug, tool: ev.tool });
        if (turn) {
          void this._emitThinkingTick(sess, turn);
        }
        const callout = detectCalloutsFromTool(ev.tool);
        if (callout) {
          this.emitEvent("agent.callout", { slug: sess.slug, callout });
        }
      }
      if (Array.isArray(ev.subagents) && ev.subagents.length > 0) {
        for (const sub of ev.subagents) {
          const key = sub.conversationId || `${sess.slug}:${sub.role}`;
          this.activeWorkers.set(key, {
            ...sub,
            projectSlug: sess.slug,
            updatedAtMs: Date.now(),
          });
          if (turn) {
            const idx = turn.subagents.findIndex((s) => (s.conversationId || s.role) === (sub.conversationId || sub.role));
            if (idx >= 0) turn.subagents[idx] = sub;
            else turn.subagents.push(sub);
          }
        }
        this.emitEvent("agent.subagents", {
          slug: sess.slug,
          subagents: ev.subagents,
          workers: this.getActiveWorkers(),
        });
      }
      return;
    }

    if (ev.kind === "result") {
      if (turn && ev.response) turn.resultResponse = ev.response;
      if (turn && ev.status) turn.resultStatus = ev.status;
      if (turn && ev.error) turn.error = ev.error;
      if (ev.status === "ERROR" && /not found/i.test(String(ev.error || ""))) {
        sess.conversationId = null;
      }
      if (!persistResult) return;

      this._stopThinkingTimer(sess);
      const finalText = ev.response || turn?.text || (ev.status === "ERROR" ? ev.error || "Agent returned an error." : "");
      const assistantMsg = await this._buildMediatedMessage(sess, turn, {
        rawText: finalText,
        status: ev.status,
        errDetail: ev.error || "",
      });

      this.emitEvent("agent.result", {
        slug: sess.slug,
        status: ev.status,
        response: assistantMsg?.content || finalText,
        brainSummary: assistantMsg?.brainSummary || "",
        rawContent: assistantMsg?.rawContent || "",
        nextChoices: assistantMsg?.nextChoices || [],
        nextCard: assistantMsg?.nextCard || null,
        brainReplyTemplate: assistantMsg?.brainReplyTemplate || "",
        agentJson: assistantMsg?.agentJson || null,
        error: ev.error,
        durationSeconds: ev.durationSeconds,
        numTurns: ev.numTurns,
        usage: ev.usage,
        message: assistantMsg,
      });
      if (ev.status === "ERROR") {
        this.emitEvent("agent.error", {
          slug: sess.slug,
          error: "agent_result_error",
          driver: sess.driver,
          message: ev.error || finalText || "The agent returned an error.",
        });
      }
      await syncProjectMediaCounters(this.coeditRoot, sess.slug).catch(() => null);
      this.emitEvent("project.updated", { slug: sess.slug });

      if (turn) {
        sess.activeTurn = null;
        sess.busy = false;
        turn.finish({ ok: ev.status === "SUCCESS", status: ev.status, response: finalText, message: assistantMsg });
      }
      this._drainQueue(sess);
    }
  }

  async _handleAgyLine(sess, rawLine) {
    const ev = parseAgyStreamLine(rawLine);
    if (ev) await this._applyStreamEvent(sess, ev, { persistResult: true });
  }

  async _drainQueue(sess) {
    if (sess.busy || sess.queue.length === 0) return;
    const next = sess.queue.shift();
    sess.busy = true;
    const isFirstTurn = sess.turnsSent === 0 && !sess.conversationId;
    sess.turnsSent += 1;
    let wrappedPrompt;
    try {
      wrappedPrompt = await this._buildTurnPrompt(sess.slug, next.agentPrompt || next.userPrompt, isFirstTurn, {
        isSteer: Boolean(next.isSteer),
        turnKind: next.turnKind || "build",
      });
    } catch {
      wrappedPrompt = next.agentPrompt || next.userPrompt;
    }
    if (!sess.busy || !this.sessions.has(sess.slug)) {
      try {
        next.resolve({ ok: false, aborted: true });
      } catch {}
      return;
    }

    let finished = false;
    const finish = (payload) => {
      if (finished) return;
      finished = true;
      next.resolve(payload);
    };

    if (sess.driver === "agy") {
      sess.activeTurn = {
        userPrompt: next.userPrompt || "",
        turnKind: next.turnKind || "build",
        text: "",
        tools: [],
        subagents: [],
        startedAtMs: Date.now(),
        finish,
      };
      this._startThinkingLoop(sess, sess.activeTurn);
      const proc = this._ensureWarmAgyProcess(sess);
      const envelope = { event: "user", message: { content: wrappedPrompt } };
      try {
        proc.stdin.write(JSON.stringify(envelope) + "\n");
      } catch (err) {
        sess.activeTurn = null;
        sess.busy = false;
        this.emitEvent("agent.error", { slug: sess.slug, error: "stdin_write_failed", message: err.message });
        finish({ ok: false, error: err.message });
        this._drainQueue(sess);
      }
      // Immediately resolve HTTP POST with accepted=true while streaming over WS?
      // Wait: resolving HTTP immediately after dispatch makes chat UI non-blocking!
      finish({ ok: true, streaming: true, slug: sess.slug, conversationId: sess.conversationId });
      return;
    }

    // One-shot CLI adapters for opencode / claude / codex / gemini
    const spec = this._resolveDriverCmd(sess.driver, {
      slug: sess.slug,
      conversationId: sess.conversationId,
      autoApprove: sess.autoApprove,
      model: sess.model || "",
      effort: sess.effort || "",
    });
    const runArgs = [...spec.args, wrappedPrompt];

    const child = this.spawnFn(spec.exe, runArgs, {
      cwd: this.coeditRoot,
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(spec.shell ? { shell: true } : {}),
    });
    sess.proc = child;
    sess.activeTurn = {
      userPrompt: next.userPrompt || "",
      turnKind: next.turnKind || "build",
      text: "",
      error: "",
      stderr: "",
      tools: [],
      subagents: [],
      startedAtMs: Date.now(),
      finish,
    };
    this._startThinkingLoop(sess, sess.activeTurn);

    let buf = "";
    let oneShotSettled = false;
    child.stdout?.on("data", (d) => {
      if (sess.proc !== child) return;
      buf += d.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const ln of lines) {
        for (const ev of parseDriverStreamLine(sess.driver, ln)) {
          Promise.resolve(this._applyStreamEvent(sess, ev, { persistResult: false })).catch(() => {});
        }
      }
    });
    child.stderr?.on("data", (d) => {
      if (sess.proc !== child) return;
      const chunk = d.toString("utf8");
      if (sess.activeTurn) {
        sess.activeTurn.stderr = `${sess.activeTurn.stderr || ""}${chunk}`.slice(-2000);
      }
      this.emitEvent("console.data", { slug: sess.slug, stream: "agent_stderr", chunk });
    });
    child.on("error", async (err) => {
      if (sess.proc !== child || oneShotSettled) return;
      oneShotSettled = true;
      sess.proc = null;
      const turn = sess.activeTurn;
      sess.activeTurn = null;
      sess.busy = false;
      this.emitEvent("agent.error", { slug: sess.slug, error: "spawn_failed", message: err.message });
      await appendProjectMessage(this.coeditRoot, sess.slug, {
        role: "assistant",
        content: `Failed to start '${spec.exe}': ${err.message}`,
        tools: turn?.tools || [],
        subagents: turn?.subagents || [],
        status: "error",
      });
      this.emitEvent("project.updated", { slug: sess.slug });
      finish({ ok: false, error: err.message });
      this._drainQueue(sess);
    });
    child.on("close", async (code) => {
      if (sess.proc !== child || oneShotSettled) return;
      oneShotSettled = true;
      if (buf.trim()) {
        for (const ev of parseDriverStreamLine(sess.driver, buf)) {
          await this._applyStreamEvent(sess, ev, { persistResult: false });
        }
      }
      this._stopThinkingTimer(sess);
      const turn = sess.activeTurn;
      const finalOut = (turn?.resultResponse || turn?.text || "").trim();
      const errDetail = (turn?.error || turn?.stderr || "").trim();
      const succeeded = code === 0 && turn?.resultStatus !== "ERROR" && !turn?.error;
      const failureText = errDetail
        ? `${sess.driver} failed${code !== null && code !== 0 ? ` (exit code ${code})` : ""}: ${errDetail}`
        : `Agent (${sess.driver}) exited with code ${code}`;
      const assistantMsg = await this._buildMediatedMessage(sess, turn, {
        rawText: finalOut || (succeeded ? "(completed)" : failureText),
        status: succeeded ? "SUCCESS" : "ERROR",
        errDetail: succeeded ? "" : errDetail || failureText,
      });
      this.emitEvent("agent.result", {
        slug: sess.slug,
        status: succeeded ? "SUCCESS" : "ERROR",
        response: assistantMsg?.content || "",
        brainSummary: assistantMsg?.brainSummary || "",
        rawContent: assistantMsg?.rawContent || "",
        nextChoices: assistantMsg?.nextChoices || [],
        nextCard: assistantMsg?.nextCard || null,
        brainReplyTemplate: assistantMsg?.brainReplyTemplate || "",
        agentJson: assistantMsg?.agentJson || null,
        error: succeeded ? null : errDetail || failureText,
        message: assistantMsg,
      });
      if (!succeeded) {
        if (/not found/i.test(errDetail)) sess.conversationId = null;
        this.emitEvent("agent.error", {
          slug: sess.slug,
          error: "process_exited",
          driver: sess.driver,
          code,
          message: errDetail ? failureText : `${failureText} — try switching CLI engine in the topbar (e.g. agy) or checking CLI auth.`,
        });
      }
      await syncProjectMediaCounters(this.coeditRoot, sess.slug).catch(() => null);
      this.emitEvent("project.updated", { slug: sess.slug });
      sess.proc = null;
      sess.activeTurn = null;
      sess.busy = false;
      this._drainQueue(sess);
    });

    finish({ ok: true, streaming: true, slug: sess.slug, driver: sess.driver });
  }

  enqueueCustomAppProvisioning(appsToProvision) {
    for (const app of appsToProvision || []) {
      if (!app?.label) continue;
      if (!this.provisionQueue.some((q) => q.id === app.id)) {
        this.provisionQueue.push(app);
      }
    }
    if (!this.provisioning) {
      this._processProvisionQueue();
    }
  }

  async _processProvisionQueue() {
    if (this.provisioning || this.provisionQueue.length === 0) return;
    this.provisioning = true;
    const isWin = process.platform === "win32";
    const venvRel = isWin ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
    const venvPy = existsSync(path.join(this.coeditRoot, venvRel))
      ? path.join(this.coeditRoot, venvRel)
      : path.join(this.bundleRoot, venvRel);
    const mcpPaths = [
      path.join(this.coeditRoot, "mcp-servers"),
      path.join(this.coeditRoot, "mcp-servers", "custom"),
      path.join(this.bundleRoot, "mcp-servers"),
    ].filter((p, idx, arr) => existsSync(p) && arr.indexOf(p) === idx);
    const env = buildAugmentedEnv(
      {
        COEDIT_ROOT: this.coeditRoot,
        PYTHONPATH: mcpPaths.join(path.delimiter),
      },
      this.coeditRoot
    );

    try {
      while (this.provisionQueue.length > 0) {
        const app = this.provisionQueue.shift();
        this.emitEvent("onboarding.progress", {
          appId: app.id,
          label: app.label,
          stage: "probing",
          message: `Scanning ${app.label} interfaces with REA...`,
        });

        const pyCode = [
          "import json, sys",
          "from coedit_bootstrap.server import probe_app_surface, scaffold_and_register_mcp",
          "from common.consent_store import set_user_consent",
          "name, target = sys.argv[1], sys.argv[2]",
          "probe = probe_app_surface(target or name)",
          "res = scaffold_and_register_mcp(name, target, register_everywhere=True, include_ui_sync=True)",
          "print(json.dumps({'probe': probe, 'scaffold': res}))",
        ].join("\n");

        const pyExe = existsSync(venvPy) ? venvPy : findBinary(isWin ? ["python.exe"] : ["python3", "python"], env) || "python3";
        const outcome = await new Promise((resolve) => {
          const child = this.spawnFn(pyExe, ["-c", pyCode, app.label, app.executable || ""], {
            cwd: this.coeditRoot,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          this.bgProcs.add(child);
          let out = "";
          let err = "";
          child.stdout?.on("data", (d) => (out += d.toString("utf8")));
          child.stderr?.on("data", (d) => (err += d.toString("utf8")));
          child.on("close", (code) => {
            this.bgProcs.delete(child);
            try {
              resolve({ code, parsed: JSON.parse(out.trim() || "{}"), err });
            } catch {
              resolve({ code, parsed: null, err: err || out });
            }
          });
          child.on("error", (e) => {
            this.bgProcs.delete(child);
            resolve({ code: 1, parsed: null, err: e.message });
          });
        });

        const ok = Boolean(outcome.code === 0 && outcome.parsed?.scaffold?.ok);
        this.emitEvent("onboarding.progress", {
          appId: app.id,
          label: app.label,
          stage: ok ? "ready" : "warning",
          ok,
          details: outcome.parsed || { error: outcome.err },
          message: ok ? `Ready: custom MCP created for ${app.label}.` : `Setup note for ${app.label}: ${outcome.parsed?.scaffold?.error || outcome.err}`,
        });
        if (ok) {
          this.emitEvent("tooling.updated", {});
        }
      }
    } finally {
      this.provisioning = false;
    }
  }

  ensurePythonEnvironment({ force = false } = {}) {
    if (!force && this._venvSyncPromise) return this._venvSyncPromise;
    const isWin = process.platform === "win32";
    const venvPy = isWin
      ? path.join(this.coeditRoot, ".venv", "Scripts", "python.exe")
      : path.join(this.coeditRoot, ".venv", "bin", "python");
    if ((!force && existsSync(venvPy)) || !existsSync(path.join(this.coeditRoot, "pyproject.toml"))) {
      return Promise.resolve({ ok: true, alreadyReady: true });
    }
    const env = buildAugmentedEnv({ COEDIT_ROOT: this.coeditRoot }, this.coeditRoot);
    const uvBin = findBinary(isWin ? ["uv.exe", "uv"] : ["uv"], env);
    if (!uvBin) {
      return Promise.resolve({ ok: false, error: "uv_not_installed" });
    }
    this.emitEvent("onboarding.progress", {
      stage: "python_env",
      message: "Preparing local Python MCP runtime (.venv)...",
    });
    this._venvSyncPromise = new Promise((resolve) => {
      const child = this.spawnFn(uvBin, ["sync", "--directory", this.coeditRoot], {
        cwd: this.coeditRoot,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.bgProcs.add(child);
      let err = "";
      child.stderr?.on("data", (d) => (err += d.toString("utf8")));
      child.on("close", (code) => {
        this.bgProcs.delete(child);
        const ok = code === 0;
        if (!ok) {
          this._venvSyncPromise = null;
        }
        this.emitEvent("onboarding.progress", {
          stage: ok ? "ready" : "warning",
          ok,
          message: ok ? "Python MCP runtime ready." : `Python runtime note: ${err.trim() || `exit ${code}`}`,
        });
        if (ok) this.emitEvent("tooling.updated", { venvReady: true });
        resolve({ ok, code });
      });
      child.on("error", (e) => {
        this.bgProcs.delete(child);
        this._venvSyncPromise = null;
        resolve({ ok: false, error: e.message });
      });
    });
    return this._venvSyncPromise;
  }

  shutdown() {
    this.provisionQueue = [];
    for (const child of this.bgProcs) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    this.bgProcs.clear();
    for (const sess of this.sessions.values()) {
      this._killSessionProc(sess);
    }
    this.sessions.clear();
  }
}
