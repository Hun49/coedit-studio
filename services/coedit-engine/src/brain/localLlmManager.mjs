/**
 * CoEdit Brain 2.0 Local LLM Supervisor (llama-server + optional local Ollama reuse).
 *
 * - Keeps the trained compressed GGUF (~100-300 MB) resident on 127.0.0.1 with an ephemeral bearer token.
 * - Enforces enable_thinking=false so Qwen3/Gemma3 return instant structured JSON.
 * - Supports pauseForHeavyRender() on <=9 GB hosts (e.g., 8 GB Apple M1) before heavy Chromium/FFmpeg/Blender renders.
 */

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAugmentedEnv, findBinary } from "../envPath.mjs";
import { resolveToolsRoot } from "../toolManager.mjs";

const ENGINE_BUNDLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

export function stripThinkingTags(text = "") {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

export function parseStrictJsonObject(rawText = "") {
  const clean = stripThinkingTags(rawText);
  if (!clean) return null;
  try {
    const parsed = JSON.parse(clean);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const a = clean.indexOf("{");
    const b = clean.lastIndexOf("}");
    if (a >= 0 && b > a) {
      try {
        const parsed = JSON.parse(clean.slice(a, b + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function discoverBrainModels({ coeditRoot = "", bundleRoot = ENGINE_BUNDLE_ROOT, env = process.env } = {}) {
  const dirs = [];
  if (env.COEDIT_BRAIN_MODEL_PATH && existsSync(env.COEDIT_BRAIN_MODEL_PATH)) {
    const p = path.resolve(env.COEDIT_BRAIN_MODEL_PATH);
    return [
      {
        id: path.basename(p, ".gguf"),
        name: path.basename(p),
        path: p,
        sizeMb: +(statSync(p).size / 1048576).toFixed(1),
        source: "env",
      },
    ];
  }
  const { root: toolsRoot } = resolveToolsRoot();
  for (const d of [
    coeditRoot ? path.join(coeditRoot, ".coedit", "models") : "",
    path.join(toolsRoot, "models"),
    path.join(bundleRoot, "models"),
    path.join(bundleRoot, "training", "brain2", "artifacts", "quants"),
  ]) {
    if (d && existsSync(d) && !dirs.includes(d)) dirs.push(d);
  }
  const out = [];
  const seen = new Set();
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".gguf")) continue;
      if (seen.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = statSync(full);
        if (st.size < 1024 * 1024) continue;
        seen.add(ent.name);
        out.push({
          id: ent.name.replace(/\.gguf$/i, ""),
          name: ent.name,
          path: full,
          sizeMb: +(st.size / 1048576).toFixed(1),
          source: dir,
        });
      } catch {}
    }
  }
  return out.sort((a, b) => a.sizeMb - b.sizeMb);
}

export class LocalLlmManager {
  constructor({
    coeditRoot = "",
    bundleRoot = ENGINE_BUNDLE_ROOT,
    spawnFn = spawn,
    fetchFn = fetch,
    env = process.env,
    suppressAutoStart = false,
  } = {}) {
    this.coeditRoot = coeditRoot;
    this.bundleRoot = bundleRoot;
    this.spawnFn = spawnFn;
    this.fetchFn = fetchFn;
    this.env = env;
    this.suppressAutoStart = Boolean(suppressAutoStart);

    this.proc = null;
    this.baseUrl = "";
    this.healthy = false;
    this.apiKey = "";
    this.activeModelPath = "";
    this.activeModelId = "";
    this.startingPromise = null;
    this.pausedForRender = false;
    this.lastError = "";
    this.ollamaUrl = String(env.COEDIT_OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
    this.ollamaCache = { checkedAtMs: 0, detected: false, models: [] };
  }

  setCoeditRoot(nextRoot) {
    if (nextRoot && path.resolve(nextRoot) !== path.resolve(this.coeditRoot || "")) {
      this.stop();
      this.coeditRoot = nextRoot;
    }
  }

  getHardwareProfile() {
    const totalRamMb = Math.round(os.totalmem() / 1048576);
    return {
      totalRamMb,
      lowMemoryHost: totalRamMb <= 9000,
      recommendedCtxSize: 4096,
      recommendedQuantNote: totalRamMb <= 9000 ? "Compressed <= 250 MB GGUF (auto-pauses on heavy renders)" : "Compressed <= 300 MB GGUF",
    };
  }

  findLlamaServer() {
    const binEnv = buildAugmentedEnv({}, this.coeditRoot);
    const names = process.platform === "win32" ? ["llama-server.exe", "llama-server"] : ["llama-server"];
    return findBinary(names, binEnv);
  }

  async probeOllama({ force = false, timeoutMs = 600 } = {}) {
    if (!force && Date.now() - this.ollamaCache.checkedAtMs < 30_000) {
      return this.ollamaCache;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await this.fetchFn(`${this.ollamaUrl}/api/tags`, { signal: ctrl.signal });
      if (!resp.ok) throw new Error(`ollama_${resp.status}`);
      const data = await resp.json();
      const models = (data?.models || []).map((m) => String(m?.name || "")).filter(Boolean);
      this.ollamaCache = { checkedAtMs: Date.now(), detected: true, models };
    } catch {
      this.ollamaCache = { checkedAtMs: Date.now(), detected: false, models: [] };
    } finally {
      clearTimeout(timer);
    }
    return this.ollamaCache;
  }

  getStatus({ includeModels = true } = {}) {
    const llamaServerPath = this.findLlamaServer();
    const models = includeModels ? discoverBrainModels({ coeditRoot: this.coeditRoot, bundleRoot: this.bundleRoot, env: this.env }) : [];
    const running = Boolean(this.baseUrl && this.healthy && (this.proc ? !this.proc.killed : true));
    return {
      llamaServerAvailable: Boolean(llamaServerPath),
      llamaServerPath: llamaServerPath || null,
      running,
      pausedForRender: this.pausedForRender,
      activeModelId: this.activeModelId || null,
      activeModelPath: this.activeModelPath || null,
      endpoint: running ? this.baseUrl : null,
      models,
      ollamaDetected: this.ollamaCache.detected,
      ollamaModels: this.ollamaCache.models,
      hardware: this.getHardwareProfile(),
      lastError: this.lastError || "",
    };
  }

  async ensureStarted({ modelId = "", modelPath = "", mockBaseUrl = "" } = {}) {
    if (mockBaseUrl) {
      this.baseUrl = String(mockBaseUrl).replace(/\/+$/, "");
      this.healthy = true;
      this.activeModelId = modelId || "mock-brain2";
      this.activeModelPath = modelPath || "";
      this.pausedForRender = false;
      this.lastError = "";
      return { ok: true, endpoint: this.baseUrl, activeModelId: this.activeModelId };
    }

    if (this.startingPromise) {
      return this.startingPromise;
    }

    const models = discoverBrainModels({ coeditRoot: this.coeditRoot, bundleRoot: this.bundleRoot, env: this.env });
    let chosen = null;
    if (modelPath && existsSync(modelPath)) {
      chosen = { id: path.basename(modelPath, ".gguf"), path: path.resolve(modelPath) };
    } else if (modelId) {
      chosen = models.find((m) => m.id === modelId || m.name === modelId) || null;
    } else if (models.length > 0) {
      chosen = models[0];
    }
    if (!chosen) {
      this.lastError = "no_brain2_model_installed";
      return { ok: false, error: "no_brain2_model_installed" };
    }

    if (this.proc && !this.proc.killed && this.healthy && this.baseUrl && this.activeModelPath === chosen.path) {
      this.pausedForRender = false;
      return { ok: true, endpoint: this.baseUrl, activeModelId: chosen.id };
    }

    this.startingPromise = (async () => {
      this.stop();
      this.healthy = false;
      const llamaBin = this.findLlamaServer();
      if (!llamaBin) {
        this.lastError = "llama_server_not_found";
        return { ok: false, error: "llama_server_not_found" };
      }
      const port = await getFreePort();
      const secret = crypto.randomBytes(16).toString("hex");
      const baseUrl = `http://127.0.0.1:${port}`;
      const args = [
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "-m",
        chosen.path,
        "-c",
        "4096",
        "--jinja",
        "--sleep-idle-seconds",
        "180",
        "--api-key",
        secret,
        "--chat-template-kwargs",
        JSON.stringify({ enable_thinking: false }),
      ];
      const child = this.spawnFn(llamaBin, args, {
        cwd: this.coeditRoot || os.homedir(),
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      let errBuf = "";
      child.on("error", (err) => {
        errBuf = `${errBuf}${err?.message || "llama_server_spawn_error"}`.slice(-1000);
        if (this.proc === child) {
          this.proc = null;
          this.baseUrl = "";
          this.healthy = false;
        }
      });
      child.stderr?.on("data", (d) => {
        errBuf = `${errBuf}${d.toString("utf8")}`.slice(-1000);
      });
      child.on("exit", () => {
        if (this.proc === child) {
          this.proc = null;
          this.baseUrl = "";
          this.healthy = false;
        }
      });

      this.proc = child;
      this.baseUrl = baseUrl;
      this.healthy = false;
      this.apiKey = secret;
      this.activeModelPath = chosen.path;
      this.activeModelId = chosen.id;
      this.pausedForRender = false;

      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        if (!this.proc || this.proc !== child) {
          this.lastError = errBuf || "llama_server_exited";
          return { ok: false, error: this.lastError };
        }
        try {
          const r = await this.fetchFn(`${baseUrl}/health`);
          if (r.ok) {
            this.healthy = true;
            this.lastError = "";
            return { ok: true, endpoint: baseUrl, activeModelId: chosen.id };
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 200));
      }
      this.lastError = errBuf || "llama_server_health_timeout";
      this.stop();
      return { ok: false, error: this.lastError };
    })().finally(() => {
      this.startingPromise = null;
    });

    return this.startingPromise;
  }

  pauseForHeavyRender() {
    if (!this.getHardwareProfile().lowMemoryHost) return false;
    if (this.proc) {
      this.stop();
      this.pausedForRender = true;
      return true;
    }
    return false;
  }

  stop() {
    if (this.proc) {
      try {
        this.proc.kill("SIGTERM");
      } catch {}
      this.proc = null;
    }
    this.baseUrl = "";
    this.healthy = false;
    this.apiKey = "";
  }

  shutdown() {
    this.stop();
    this.pausedForRender = false;
  }

  async _runChatCompletion({
    messages = [],
    expectJson = true,
    jsonSchema = null,
    maxTokens = 260,
    temperature = 0,
    timeoutMs = 6000,
    modelId = "",
    useOllama = false,
  } = {}) {
    const t0 = performance.now();
    // 1. Prefer managed or mock llama-server if models or mock endpoint exist
    const hasConfiguredOrRunning = Boolean((this.healthy && this.baseUrl) || this.startingPromise);
    const hasLocalModels =
      !this.suppressAutoStart &&
      Boolean(modelId || discoverBrainModels({ coeditRoot: this.coeditRoot, bundleRoot: this.bundleRoot, env: this.env }).length > 0);
    if (hasConfiguredOrRunning || hasLocalModels) {
      const started =
        this.healthy && this.baseUrl && (!this.proc || !this.proc.killed)
          ? { ok: true, endpoint: this.baseUrl }
          : await this.ensureStarted({ modelId });
      if (started.ok && this.baseUrl) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const body = {
            model: this.activeModelId || "brain2",
            messages,
            temperature,
            max_tokens: maxTokens,
            chat_template_kwargs: { enable_thinking: false },
          };
          if (expectJson && jsonSchema) {
            body.response_format = {
              type: "json_schema",
              json_schema: { name: "brain2_response", strict: true, schema: jsonSchema },
            };
          }
          const headers = { "Content-Type": "application/json" };
          if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
          const resp = await this.fetchFn(`${this.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: ctrl.signal,
          });
          if (!resp.ok) {
            throw new Error(`local_llm_http_${resp.status}`);
          }
          const data = await resp.json();
          const rawText = String(data?.choices?.[0]?.message?.content || "");
          if (expectJson) {
            const parsed = parseStrictJsonObject(rawText);
            if (!parsed) throw new Error("local_llm_invalid_json");
            return {
              ok: true,
              data: parsed,
              rawText,
              source: "local_llm",
              modelId: this.activeModelId || "brain2",
              latencyMs: +(performance.now() - t0).toFixed(1),
            };
          }
          const text = stripThinkingTags(rawText);
          if (!text) throw new Error("local_llm_empty_reply");
          return {
            ok: true,
            text,
            rawText,
            source: "local_llm",
            modelId: this.activeModelId || "brain2",
            latencyMs: +(performance.now() - t0).toFixed(1),
          };
        } finally {
          clearTimeout(timer);
        }
      }
    }

    // 2. Optional Ollama local API reuse if explicitly enabled and available
    if (useOllama) {
      const ollama = await this.probeOllama();
      if (ollama.detected && ollama.models.length > 0) {
        const selected = modelId && ollama.models.includes(modelId) ? modelId : ollama.models[0];
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const reqBody = {
            model: selected,
            messages,
            temperature,
            max_tokens: maxTokens,
          };
          if (expectJson) reqBody.response_format = { type: "json_object" };
          const resp = await this.fetchFn(`${this.ollamaUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(reqBody),
            signal: ctrl.signal,
          });
          if (!resp.ok) throw new Error(`ollama_http_${resp.status}`);
          const data = await resp.json();
          const rawText = String(data?.choices?.[0]?.message?.content || "");
          if (expectJson) {
            const parsed = parseStrictJsonObject(rawText);
            if (!parsed) throw new Error("ollama_invalid_json");
            return {
              ok: true,
              data: parsed,
              rawText,
              source: "ollama",
              modelId: selected,
              latencyMs: +(performance.now() - t0).toFixed(1),
            };
          }
          const text = stripThinkingTags(rawText);
          if (!text) throw new Error("ollama_empty_reply");
          return {
            ok: true,
            text,
            rawText,
            source: "ollama",
            modelId: selected,
            latencyMs: +(performance.now() - t0).toFixed(1),
          };
        } finally {
          clearTimeout(timer);
        }
      }
    }

    return { ok: false, error: this.lastError || "local_llm_unavailable" };
  }

  async chatCompletionJson(opts = {}) {
    return this._runChatCompletion({ ...opts, expectJson: true, temperature: 0 });
  }

  async chatCompletionText(opts = {}) {
    return this._runChatCompletion({
      maxTokens: 160,
      temperature: 0.25,
      timeoutMs: 8000,
      ...opts,
      expectJson: false,
      jsonSchema: null,
    });
  }
}
