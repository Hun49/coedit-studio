import { buildAugmentedEnv, findBinary } from "./envPath.mjs";

export function parseAgyStreamLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (obj.event === "init") {
    return {
      kind: "init",
      conversationId: obj.conversation_id || obj.init?.conversation_id || null,
      cwd: obj.init?.cwd || null,
      tools: Array.isArray(obj.init?.tools) ? obj.init.tools : [],
      permissionMode: obj.init?.permission_mode || null,
    };
  }

  if (obj.event === "step_update" && obj.step_update) {
    const su = obj.step_update;
    const subagents = Array.isArray(su.subagent_info?.subagents)
      ? su.subagent_info.subagents.map((s) => ({
          typeName: s.type_name || s.typeName || "subagent",
          role: s.role || s.type_name || "Worker",
          conversationId: s.conversation_id || null,
          state: su.state || "ACTIVE",
        }))
      : [];

    const tool = su.tool_info
      ? {
          stepIndex: su.step_index,
          state: su.state || "ACTIVE",
          name: su.tool_info.name || su.tool_name || "tool",
          parameters: su.tool_info.parameters || {},
          output: su.tool_info.output ?? null,
          error: su.tool_info.error || null,
          durationSeconds: su.duration_seconds ?? null,
        }
      : su.step_type === "tool" && su.tool_name
      ? {
          stepIndex: su.step_index,
          state: su.state || "ACTIVE",
          name: su.tool_name,
          parameters: {},
          output: null,
          error: null,
          durationSeconds: su.duration_seconds ?? null,
        }
      : null;

    return {
      kind: "step_update",
      conversationId: su.conversation_id || null,
      stepIndex: su.step_index ?? null,
      state: su.state || null,
      stepType: su.step_type || null,
      textDelta: typeof su.text_delta === "string" ? su.text_delta : "",
      tool,
      subagents,
      usage: su.usage || null,
    };
  }

  if (obj.event === "result" && obj.result) {
    return {
      kind: "result",
      conversationId: obj.result.conversation_id || null,
      status: obj.result.status || "SUCCESS",
      response: typeof obj.result.response === "string" ? obj.result.response : "",
      error: obj.result.error || null,
      durationSeconds: obj.result.duration_seconds ?? null,
      numTurns: obj.result.num_turns ?? null,
      usage: obj.result.usage || null,
    };
  }

  return null;
}

function extractJsonErrorMessage(obj) {
  if (!obj || typeof obj !== "object") return "";
  const err = obj.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    const msg = err.message || err.data?.message || err.type || err.code;
    if (typeof msg === "string" && msg.trim()) {
      const status = err.status || err.statusCode;
      return status ? `${msg.trim()} (HTTP ${status})` : msg.trim();
    }
  }
  if ((obj.type === "error" || obj.event === "error") && typeof obj.message === "string" && obj.message.trim()) {
    return obj.message.trim();
  }
  return "";
}

function parseClaudeObject(obj) {
  const convId = obj.session_id || obj.conversation_id || null;
  if (obj.type === "error") {
    const errMsg = extractJsonErrorMessage(obj) || "Claude CLI error";
    return [{ kind: "result", conversationId: convId, status: "ERROR", response: "", error: errMsg }];
  }
  if (obj.type === "system") {
    return [
      {
        kind: "init",
        conversationId: convId,
        tools: Array.isArray(obj.tools) ? obj.tools : [],
        permissionMode: obj.permissionMode || null,
      },
    ];
  }
  if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
    const out = [];
    for (const block of obj.message.content) {
      if (block?.type === "text" && typeof block.text === "string" && block.text) {
        out.push({
          kind: "step_update",
          conversationId: convId,
          state: "ACTIVE",
          textDelta: block.text,
          tool: null,
          subagents: [],
        });
      } else if (block?.type === "tool_use") {
        out.push({
          kind: "step_update",
          conversationId: convId,
          stepIndex: block.id || block.name,
          state: "ACTIVE",
          textDelta: "",
          tool: {
            stepIndex: block.id || block.name,
            state: "ACTIVE",
            name: block.name || "tool",
            parameters: block.input || {},
            output: null,
            error: null,
          },
          subagents: [],
        });
      }
    }
    return out;
  }
  if (obj.type === "user" && Array.isArray(obj.message?.content)) {
    const out = [];
    for (const block of obj.message.content) {
      if (block?.type === "tool_result") {
        const rawOut = Array.isArray(block.content)
          ? block.content.map((c) => c?.text || "").join("\n")
          : block.content;
        out.push({
          kind: "step_update",
          conversationId: convId,
          stepIndex: block.tool_use_id || "tool",
          state: block.is_error ? "ERROR" : "DONE",
          textDelta: "",
          tool: {
            stepIndex: block.tool_use_id || "tool",
            state: block.is_error ? "ERROR" : "DONE",
            name: block.tool_name || "tool",
            parameters: {},
            output: block.is_error ? null : rawOut ?? null,
            error: block.is_error ? rawOut || "Tool failed" : null,
          },
          subagents: [],
        });
      }
    }
    return out;
  }
  if (obj.type === "result") {
    return [
      {
        kind: "result",
        conversationId: convId,
        status: obj.is_error ? "ERROR" : "SUCCESS",
        response: typeof obj.result === "string" ? obj.result : "",
        error: obj.is_error ? obj.result || "error" : null,
        durationSeconds: obj.duration_ms ? obj.duration_ms / 1000 : null,
        numTurns: obj.num_turns ?? null,
        usage: obj.usage || null,
      },
    ];
  }
  return [];
}

function parseCodexObject(obj) {
  const convId = obj.thread_id || obj.session_id || obj.conversation_id || null;
  if (obj.type === "error" || obj.event === "error") {
    const errMsg = extractJsonErrorMessage(obj) || "Codex CLI error";
    return [{ kind: "result", conversationId: convId, status: "ERROR", response: "", error: errMsg }];
  }
  if (obj.type === "thread.started" || obj.event === "thread.started") {
    return [{ kind: "init", conversationId: convId, tools: [], permissionMode: null }];
  }
  const item = obj.item;
  if (item && (obj.type?.startsWith("item.") || obj.event?.startsWith("item."))) {
    if (item.type === "agent_message" && typeof item.text === "string" && item.text) {
      return [
        {
          kind: "step_update",
          conversationId: convId,
          stepIndex: item.id ?? null,
          state: obj.type === "item.completed" ? "DONE" : "ACTIVE",
          textDelta: item.text,
          tool: null,
          subagents: [],
        },
      ];
    }
    if (item.type === "command_execution" || item.type === "mcp_tool_call") {
      const done = obj.type === "item.completed";
      const errMsg = item.error?.message || (item.exit_code && item.exit_code !== 0 ? `Exit ${item.exit_code}` : null);
      return [
        {
          kind: "step_update",
          conversationId: convId,
          stepIndex: item.id ?? item.tool ?? item.command,
          state: done ? (errMsg ? "ERROR" : "DONE") : "ACTIVE",
          textDelta: "",
          tool: {
            stepIndex: item.id ?? item.tool ?? item.command,
            state: done ? (errMsg ? "ERROR" : "DONE") : "ACTIVE",
            name: item.tool || item.server || (item.type === "command_execution" ? "shell" : "mcp_tool"),
            parameters: item.arguments || (item.command ? { command: item.command } : {}),
            output: item.result ?? item.aggregated_output ?? null,
            error: errMsg,
          },
          subagents: [],
        },
      ];
    }
  }
  if (obj.type === "turn.completed" || obj.type === "turn.failed") {
    return [
      {
        kind: "result",
        conversationId: convId,
        status: obj.type === "turn.failed" ? "ERROR" : "SUCCESS",
        response: typeof obj.response === "string" ? obj.response : "",
        error: obj.error?.message || null,
        usage: obj.usage || null,
      },
    ];
  }
  return [];
}

function parseGenericJsonEvent(obj) {
  const convId = obj.sessionID || obj.session_id || obj.conversation_id || obj.conversationId || null;
  if (obj.type === "init" || obj.event === "init") {
    return [{ kind: "init", conversationId: convId, tools: [], permissionMode: null }];
  }
  if (obj.type === "tool_use" || obj.part?.type === "tool") {
    const t = obj.part || obj;
    const stateObj = t.state || {};
    const status = String(stateObj.status || t.status || "ACTIVE").toUpperCase();
    return [
      {
        kind: "step_update",
        conversationId: convId,
        stepIndex: t.callID || t.id || t.tool || t.name,
        state: status === "COMPLETED" || status === "DONE" ? "DONE" : status === "ERROR" ? "ERROR" : "ACTIVE",
        textDelta: "",
        tool: {
          stepIndex: t.callID || t.id || t.tool || t.name,
          state: status === "COMPLETED" || status === "DONE" ? "DONE" : status === "ERROR" ? "ERROR" : "ACTIVE",
          name: t.tool || t.name || "tool",
          parameters: t.parameters || stateObj.input || t.input || {},
          output: stateObj.output ?? t.output ?? null,
          error: stateObj.error || t.error || null,
        },
        subagents: [],
      },
    ];
  }
  const errMsg = extractJsonErrorMessage(obj);
  if (obj.type === "error" || obj.event === "error" || errMsg) {
    return [
      {
        kind: "result",
        conversationId: convId,
        status: "ERROR",
        response: "",
        error: errMsg || "CLI error",
      },
    ];
  }
  const txt =
    obj?.part?.text ??
    obj?.text_delta ??
    obj?.delta ??
    (obj?.type === "message" && obj?.role === "assistant" ? obj.content : null) ??
    obj?.result?.response ??
    (typeof obj?.response === "string" ? obj.response : null);
  if (typeof txt === "string" && txt) {
    return [
      {
        kind: "step_update",
        conversationId: convId,
        state: "ACTIVE",
        textDelta: txt,
        tool: null,
        subagents: [],
      },
    ];
  }
  if (convId) {
    return [{ kind: "step_update", conversationId: convId, state: "ACTIVE", textDelta: "", tool: null, subagents: [] }];
  }
  return [];
}

/**
 * Parse one stdout line from any supported CLI agent into normalized events:
 * `{ kind: "init" | "step_update" | "result", ... }`.
 */
export function parseDriverStreamLine(driver, rawLine) {
  const clean = String(rawLine || "").trim();
  if (!clean) return [];
  const d = String(driver || "agy").toLowerCase();

  if (d === "agy") {
    const ev = parseAgyStreamLine(clean);
    return ev ? [ev] : [];
  }

  if (clean.startsWith("{")) {
    try {
      const obj = JSON.parse(clean);
      if (obj.event) {
        const agyEv = parseAgyStreamLine(clean);
        if (agyEv) return [agyEv];
      }
      if (d === "claude") {
        const parsed = parseClaudeObject(obj);
        if (parsed.length) return parsed;
      } else if (d === "codex") {
        const parsed = parseCodexObject(obj);
        if (parsed.length) return parsed;
      }
      const generic = parseGenericJsonEvent(obj);
      if (generic.length) return generic;
      return [];
    } catch {
      // Fall through to plain-text delta for non-JSON lines starting with `{`
    }
  }

  return [
    {
      kind: "step_update",
      conversationId: null,
      state: "ACTIVE",
      textDelta: `${clean}\n`,
      tool: null,
      subagents: [],
    },
  ];
}

export function resolveDriverCommand(
  driver,
  {
    coeditRoot,
    slug,
    conversationId = null,
    autoApprove = false,
    disabledServers = [],
    prunedServers = [],
    model = "",
    effort = "",
  }
) {
  const d = String(driver || "agy").toLowerCase();
  const cleanModel = String(model || "").trim();
  const cleanEffort = String(effort || "").trim().toLowerCase();
  const hasExplicitEffort = Boolean(cleanEffort && cleanEffort !== "default" && cleanEffort !== "auto");

  const extraEnv = {
    COEDIT_ROOT: coeditRoot,
    COEDIT_PROJECT_SLUG: slug,
    ...(disabledServers.length ? { COEDIT_DISABLED_SERVERS: disabledServers.join(",") } : {}),
    ...(prunedServers.length ? { COEDIT_PRUNED_SERVERS: prunedServers.join(",") } : {}),
    ...(d === "opencode" && autoApprove ? { OPENCODE_PERMISSION: '{"*":"allow"}' } : {}),
  };
  const env = buildAugmentedEnv(extraEnv, coeditRoot);
  const isWin = process.platform === "win32";
  const needsShell = (exe) => isWin && /\.(cmd|bat)$/i.test(String(exe || ""));

  if (d === "agy") {
    const exe = findBinary(isWin ? ["agy.exe", "agy.cmd", "agy"] : ["agy"], env) || "agy";
    const args = [
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--add-dir", coeditRoot,
      "--mode", "auto",
    ];
    if (autoApprove) args.push("--dangerously-skip-permissions");
    if (cleanModel) args.push("--model", cleanModel);
    if (hasExplicitEffort) args.push("--effort", cleanEffort);
    if (conversationId) args.push("--conversation", conversationId);
    return { exe, args, env, warmStream: true, shell: needsShell(exe) };
  }

  if (d === "opencode") {
    const exe = findBinary(isWin ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"], env) || "opencode";
    const args = ["run", "--format", "json"];
    if (cleanModel) {
      const modelSpec = hasExplicitEffort && !cleanModel.includes("#") ? `${cleanModel}#${cleanEffort}` : cleanModel;
      args.push("-m", modelSpec);
    }
    if (conversationId) args.push("--session", conversationId);
    return { exe, args, env, warmStream: false, shell: needsShell(exe) };
  }

  if (d === "claude") {
    const exe = findBinary(isWin ? ["claude.exe", "claude.cmd", "claude"] : ["claude"], env) || "claude";
    const args = ["-p", "--output-format", "stream-json", "--verbose"];
    if (autoApprove) args.push("--dangerously-skip-permissions");
    if (cleanModel) args.push("--model", cleanModel);
    if (hasExplicitEffort) args.push("--effort", cleanEffort);
    if (conversationId) args.push("--resume", conversationId);
    return { exe, args, env, warmStream: false, shell: needsShell(exe) };
  }

  if (d === "codex") {
    const exe = findBinary(isWin ? ["codex.exe", "codex.cmd", "codex"] : ["codex"], env) || "codex";
    const args = conversationId ? ["exec", "resume", conversationId, "--json"] : ["exec", "--json"];
    if (autoApprove) args.push("--full-auto");
    if (cleanModel) args.push("-m", cleanModel);
    if (hasExplicitEffort) args.push("-c", `model_reasoning_effort="${cleanEffort}"`);
    return { exe, args, env, warmStream: false, shell: needsShell(exe) };
  }

  if (d === "gemini") {
    const exe = findBinary(isWin ? ["gemini.exe", "gemini.cmd", "gemini"] : ["gemini"], env) || "gemini";
    const args = ["--output-format", "stream-json"];
    if (autoApprove) args.push("--yolo");
    if (cleanModel) args.push("-m", cleanModel);
    if (hasExplicitEffort) args.push("--effort", cleanEffort);
    if (conversationId) args.push("--resume", conversationId);
    args.push("--prompt");
    return { exe, args, env, warmStream: false, shell: needsShell(exe) };
  }

  return { exe: d, args: [], env, warmStream: false, shell: needsShell(d) };
}
