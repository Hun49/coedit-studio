import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAgyStreamLine, parseDriverStreamLine, resolveDriverCommand } from "./cliDrivers.mjs";
import { buildAugmentedEnv, findBinary } from "./envPath.mjs";
import { appendProjectMessage, getProjectDetail, getProjectTurnContext, updateProjectJsonLocked } from "./projectStore.mjs";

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
  constructor({ coeditRoot, bundleRoot = ORCHESTRATOR_BUNDLE_ROOT, emitEvent, spawnFn = spawn }) {
    this.coeditRoot = coeditRoot;
    this.bundleRoot = bundleRoot;
    this.emitEvent = emitEvent;
    this.spawnFn = spawnFn;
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

  _getDisabledServers() {
    const profilePath = path.join(this.coeditRoot, ".coedit", "workspace_profile.json");
    if (!existsSync(profilePath)) return [];
    try {
      const profile = JSON.parse(readFileSync(profilePath, "utf8"));
      return Array.isArray(profile?.disabledServers) ? profile.disabledServers : [];
    } catch {
      return [];
    }
  }

  _resolveDriverCmd(driver, { slug, conversationId, autoApprove = true }) {
    return resolveDriverCommand(driver, {
      coeditRoot: this.coeditRoot,
      slug,
      conversationId,
      autoApprove,
      disabledServers: this._getDisabledServers(),
    });
  }

  async _buildTurnPrompt(slug, userPrompt, isFirstTurnInSession, { isSteer = false } = {}) {
    const detail = await getProjectTurnContext(this.coeditRoot, slug);
    const rev = detail?.state?.revision || 1;
    const phase = detail?.state?.phase || "intake";
    const disabledServers = this._getDisabledServers();
    const disabledNote = disabledServers.length
      ? `- Disabled MCP servers by user in Settings (do NOT call tools from): ${disabledServers.map((s) => `coedit-${s}`).join(", ")}`
      : "";
    if (!isFirstTurnInSession && !isSteer) return userPrompt;
    if (isSteer) {
      return [
        `[Mid-Task Course Adjustment from User · project=${slug} · phase=${phase} · revision=v${rev}]`,
        `- Acknowledge the user's update directly in 1-2 plain everyday sentences before continuing.`,
        `- Stop stale edits or outdated subagents, adjust your script/brief/plan to match the new instruction, and reuse useful inputs without wasting work.`,
        ...(disabledNote ? [disabledNote] : []),
        `- When presenting a brief, preview, or final cut for review, summarize what you built and ask targeted feedback questions. If the user rejects it or asks to redo/re-script, call reset_project_for_revision(slug="${slug}", ...) to archive old drafts cleanly (never deleting inputs/), rewrite deeper, and re-run subagents + Vision QA.`,
        "",
        "User adjustment:",
        userPrompt,
      ].join("\n");
    }
    const inputsList = detail?.inputs?.map((f) => f.relPath) || [];
    const header = [
      `[CoEdit Session Context]`,
      `- Active project slug: ${slug} (revision v${rev})`,
      `- Project directory: projects/${slug}/`,
      `- Current input files (${inputsList.length}): ${inputsList.join(", ") || "(none uploaded yet)"}`,
      ...(disabledNote ? [disabledNote] : []),
      `- Follow CoEdit workflow: run coedit_preflight_check, clarify creative vision in plain non-technical terms if vague, use parallel coedit_media_editor/coedit_designer/coedit_3d_artist/coedit_app_controller/coedit_qa_reviewer subagents cleanly (coedit-subagent-directing), request missing skills/CLIs/plugins via request_capability_install (never run unconsented installs), require real previews under projects/${slug}/preview/ before final outputs, ask user feedback at reviews, and call reset_project_for_revision if the user rejects a pass and asks for a remake.`,
      "",
      "User request:",
    ].join("\n");
    return `${header}\n${userPrompt}`;
  }

  async _persistConversationId(slug, conversationId) {
    if (!conversationId) return;
    await updateProjectJsonLocked(this.coeditRoot, slug, (state) => {
      if (state.conversation_id === conversationId) return state;
      state.conversation_id = conversationId;
      state.updated_at_ms = Date.now();
      return state;
    });
  }

  async sendChatMessage({ slug, prompt, driver = "", attachments = [], mode = "queue" }) {
    const cleanPrompt = String(prompt || "").trim();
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

    const profilePath = path.join(this.coeditRoot, ".coedit", "workspace_profile.json");
    let profile = {};
    if (existsSync(profilePath)) {
      try {
        profile = JSON.parse(readFileSync(profilePath, "utf8"));
      } catch {}
    }

    const chosenDriver = driver || profile.cliAgent || "agy";
    const autoApprove = profile.autoApproveCliPermissions !== false;

    let sess = this.sessions.get(slug);
    if (!sess) {
      sess = {
        slug,
        driver: chosenDriver,
        autoApprove,
        conversationId: detail.state?.conversation_id || null,
        proc: null,
        busy: false,
        queue: [],
        turnsSent: 0,
        lineBuffer: "",
        activeTurn: null,
      };
      this.sessions.set(slug, sess);
    } else if ((driver && driver !== sess.driver) || autoApprove !== sess.autoApprove) {
      this._killSessionProc(sess);
      if (driver) sess.driver = driver;
      sess.autoApprove = autoApprove;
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
      sess.queue.push({ userPrompt: cleanPrompt, isSteer: steerMode, resolve });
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

  _killSessionProc(sess) {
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
    });
    const proc = this.spawnFn(spec.exe, spec.args, {
      cwd: this.coeditRoot,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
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
        const msg = turn.text || (code === 0 ? "" : `Agent process exited with code ${code}`);
        if (code !== 0) {
          this.emitEvent("agent.error", { slug: sess.slug, error: "process_exited", code, message: msg });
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
      this._persistConversationId(sess.slug, ev.conversationId);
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
      if (!persistResult) return;

      const finalText = ev.response || turn?.text || "";
      const assistantMsg = await appendProjectMessage(this.coeditRoot, sess.slug, {
        role: "assistant",
        content: finalText,
        tools: turn?.tools || [],
        subagents: turn?.subagents || [],
        status: ev.status === "SUCCESS" ? "done" : "error",
      });

      this.emitEvent("agent.result", {
        slug: sess.slug,
        status: ev.status,
        response: finalText,
        error: ev.error,
        durationSeconds: ev.durationSeconds,
        numTurns: ev.numTurns,
        usage: ev.usage,
        message: assistantMsg,
      });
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
      wrappedPrompt = await this._buildTurnPrompt(sess.slug, next.userPrompt, isFirstTurn, {
        isSteer: Boolean(next.isSteer),
      });
    } catch {
      wrappedPrompt = next.userPrompt;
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
        text: "",
        tools: [],
        subagents: [],
        startedAtMs: Date.now(),
        finish,
      };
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
    });
    const runArgs = [...spec.args, wrappedPrompt];

    const child = this.spawnFn(spec.exe, runArgs, {
      cwd: this.coeditRoot,
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    sess.proc = child;
    sess.activeTurn = {
      text: "",
      tools: [],
      subagents: [],
      startedAtMs: Date.now(),
      finish,
    };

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
      this.emitEvent("console.data", { slug: sess.slug, stream: "agent_stderr", chunk: d.toString("utf8") });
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
      const turn = sess.activeTurn;
      const finalOut = (turn?.resultResponse || turn?.text || "").trim();
      const succeeded = code === 0 && turn?.resultStatus !== "ERROR";
      const assistantMsg = await appendProjectMessage(this.coeditRoot, sess.slug, {
        role: "assistant",
        content: finalOut || (succeeded ? "(completed)" : `Exited with code ${code}`),
        tools: turn?.tools || [],
        subagents: turn?.subagents || [],
        status: succeeded ? "done" : "error",
      });
      this.emitEvent("agent.result", {
        slug: sess.slug,
        status: succeeded ? "SUCCESS" : "ERROR",
        response: assistantMsg.content,
        message: assistantMsg,
      });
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

  ensurePythonEnvironment() {
    if (this._venvSyncPromise) return this._venvSyncPromise;
    const isWin = process.platform === "win32";
    const venvPy = isWin
      ? path.join(this.coeditRoot, ".venv", "Scripts", "python.exe")
      : path.join(this.coeditRoot, ".venv", "bin", "python");
    if (existsSync(venvPy) || !existsSync(path.join(this.coeditRoot, "pyproject.toml"))) {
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
