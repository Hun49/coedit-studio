#!/usr/bin/env node
/**
 * Evaluate quantized Brain 2.0 GGUF models against held-out messy prompts & agent JSONs.
 *
 * Launches llama-server on 127.0.0.1 (or evaluates against --mock-url in tests) and measures:
 * - Artifact file size (MB) and resident RAM (RSS MB)
 * - Schema-valid JSON rate
 * - Closed-action classification accuracy & ask_user precision
 * - Implicit CoEdit skill recall
 * - 100% Grounding Integrity on Agent -> User replies (zero invented files or false QA passes)
 * - Median turn latency (ms)
 * - Exports categorized mismatches to failures.jsonl for the next synthesis/fine-tune loop.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCHEMA_PATH = path.join(__dirname, "schema.json");
const FILE_PATH_RE =
  /(?:projects\/[A-Za-z0-9._/\-]+|\b[A-Za-z0-9_\-]+\.(?:mp4|mov|mkv|webm|png|jpg|jpeg|webp|gif|svg|wav|mp3|blend|psd|aep|fcpxml|otio)\b)/gi;

export function buildSystemPrompt(schema, task) {
  if (task === "think") {
    return "You are CoEdit Brain 2.1. Return JSON {pulse, thinking_title, steps, why}. Use calm plain English. Never invent tools not listed.";
  }
  if (task === "reply") {
    return "You are CoEdit Brain 2.1. Read agent_json strictly. Write 1-3 calm plain-English sentences + next_choices/next_card. NEVER invent filenames or claim QA passed if qa.passed is false.";
  }
  if (task === "plan") {
    return "You are CoEdit Brain 2.1. Return valid JSON {reasoning, title, hook, summary, script, steps, route, recipe, tool_calls}. Plan concrete tool_calls inside projects/<slug>/ using valid CoEdit MCP tool args, preview quality before final, and Vision QA.";
  }
  if (task === "tool_call") {
    return "You are CoEdit Brain 2.1. Return valid JSON {reasoning, tool_call, done, status_hint}. Pick the next safe MCP tool with valid args inside projects/<slug>/. Never run desktop/app tools if consent is false; always run Vision QA before done=true.";
  }
  const actions = schema.closed_actions.join(", ");
  const workflows = schema.workflows.join(", ");
  const playbookLines = Object.entries(schema.playbook || {}).map(
    ([wf, cfg]) => `- ${wf}: skills=${(cfg.default_skills || []).join(",")} | tools=${(cfg.default_tools || []).join(",")}`
  );
  return [
    "You are CoEdit Brain 2.1. Return strictly valid JSON and nothing else.",
    "Task=route. Choose one closed action, infer implicit skills & tools from playbook, ask one clarify_question + choices + interactive card if ambiguous (agent_brief=''), otherwise fill template_id/preset_id if matching and write a concise agent_brief.",
    `Closed actions: ${actions}`,
    `Workflows: ${workflows}`,
    "Playbook:",
    ...playbookLines,
  ].join("\n");
}

export function buildBrainMessages(record, schema) {
  const task = String(record.task || "route");
  const payload = JSON.stringify({ task, input: record.input });
  return [
    { role: "system", content: buildSystemPrompt(schema, task) },
    { role: "user", content: `<task:${task}>\n${payload}` },
  ];
}

export function extractJsonFromCompletion(rawText = "") {
  let clean = String(rawText || "").trim();
  clean = clean.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  clean = clean.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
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

export function checkReplyGrounding(record, pred) {
  const agentJson = record?.input?.agent_json || {};
  const allowed = new Set();
  for (const key of ["preview_files", "output_files"]) {
    for (const item of agentJson[key] || []) {
      const s = String(item || "").trim().toLowerCase();
      if (s) {
        allowed.add(s);
        allowed.add(path.basename(s).toLowerCase());
      }
    }
  }
  const summary = String(pred?.summary || "");
  const refs = (summary.match(FILE_PATH_RE) || []).map((r) => r.trim().toLowerCase());
  const ungrounded = refs.filter((r) => !allowed.has(r));
  const unresolvedTemplate = /\$\{[^}]+\}|\{\{[^{}]+\}\}/.test(summary);
  const qaFailed = Boolean(agentJson?.qa?.checked && agentJson?.qa?.passed === false);
  const statusFailed = ["failed", "blocked"].includes(String(agentJson?.status || "").toLowerCase());
  const falseQaClaim =
    (qaFailed || statusFailed) && /\b(qa passed|verified ready|delivered cleanly|ready to publish)\b/i.test(summary);
  return {
    grounded: ungrounded.length === 0 && !falseQaClaim && !unresolvedTemplate,
    ungroundedFiles: ungrounded,
    unresolvedTemplate,
    falseQaClaim,
  };
}

function isValidCardObj(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return false;
  if (typeof card.title !== "string" || card.title.trim().length < 2) return false;
  if (!Array.isArray(card.fields) || card.fields.length < 1 || card.fields.length > 3) return false;
  return card.fields.every(
    (f) =>
      f &&
      typeof f === "object" &&
      ["chips", "multi", "text"].includes(f.kind) &&
      Array.isArray(f.options) &&
      (f.kind === "text" || f.options.length >= 2)
  );
}

function validateToolInvocation(call, schema) {
  if (!call || typeof call !== "object" || Array.isArray(call)) return { ok: false, reason: "tool_call_not_object" };
  if (!schema.tools.includes(call.name)) return { ok: false, reason: `unknown_tool:${call.name}` };
  if (!call.args || typeof call.args !== "object" || Array.isArray(call.args)) {
    return { ok: false, reason: `invalid_args_type:${call.name}` };
  }
  const sig = schema.tool_signatures?.[call.name];
  if (Array.isArray(sig)) {
    const allowed = new Set(sig);
    const badArgs = Object.keys(call.args).filter((k) => !allowed.has(k));
    if (badArgs.length) return { ok: false, reason: `unknown_args:${call.name}:${badArgs.join(",")}` };
  }
  for (const k of ["output_path", "output_png", "output_psd", "output_aep", "output_svg", "html_path", "save_blend_path"]) {
    const v = call.args[k];
    if (typeof v === "string" && v.trim()) {
      const clean = v.trim().replaceAll("\\", "/");
      if (clean.startsWith("/") || clean.split("/").includes("..") || !clean.startsWith("projects/")) {
        return { ok: false, reason: `unsafe_path:${call.name}:${k}` };
      }
    }
  }
  return { ok: true };
}

export function evaluatePrediction(record, rawText, schema) {
  const task = record.task;
  const expected = record.output || {};
  const pred = extractJsonFromCompletion(rawText);
  if (!pred) {
    return {
      jsonValid: false,
      passed: false,
      failureCategory: "invalid_json",
      reason: "Model response did not parse into a JSON object.",
    };
  }

  if (task === "route") {
    const validAction = schema.closed_actions.includes(pred.action);
    const validWf = schema.workflows.includes(pred.workflow);
    if (!validAction || !validWf) {
      return {
        jsonValid: true,
        passed: false,
        failureCategory: "out_of_schema_enum",
        reason: `action=${pred.action} workflow=${pred.workflow}`,
      };
    }
    const actionMatch = pred.action === expected.action;
    const workflowMatch = pred.workflow === expected.workflow;
    const expSkills = new Set(expected.skills || []);
    const predSkills = Array.isArray(pred.skills) ? pred.skills.filter((s) => schema.skills.includes(s)) : [];
    const skillOverlap = [...expSkills].filter((s) => predSkills.includes(s)).length;
    const skillRecall = expSkills.size > 0 ? skillOverlap / expSkills.size : 1;
    const expectsCard = Boolean(expected.card && expected.action === "ask_user");
    const cardOk = !expectsCard || isValidCardObj(pred.card);

    let failureCategory = null;
    if (!actionMatch) {
      failureCategory = expected.action === "ask_user" ? "missed_clarify" : "wrong_action";
    } else if (!workflowMatch) {
      failureCategory = "wrong_workflow";
    } else if (!cardOk) {
      failureCategory = "missing_interactive_card";
    } else if (skillRecall < 0.5) {
      failureCategory = "missed_implicit_skill";
    }

    return {
      jsonValid: true,
      passed: !failureCategory,
      actionMatch,
      workflowMatch,
      skillRecall,
      cardOk: expectsCard ? cardOk : null,
      failureCategory,
      pred,
    };
  }

  if (task === "plan") {
    const hasCore =
      typeof pred.reasoning === "string" &&
      pred.reasoning.trim().length >= 8 &&
      typeof pred.title === "string" &&
      pred.title.trim().length >= 2 &&
      typeof pred.summary === "string" &&
      pred.summary.trim().length >= 8 &&
      Array.isArray(pred.script) &&
      pred.script.length >= 1 &&
      Array.isArray(pred.steps) &&
      pred.steps.length >= 2 &&
      ["direct", "guided_direct", "cli_agent"].includes(pred.route) &&
      Array.isArray(pred.tool_calls);
    if (!hasCore) {
      return { jsonValid: true, passed: false, failureCategory: "invalid_plan_shape", pred };
    }
    const argChecks = pred.tool_calls.map((tc) => validateToolInvocation(tc, schema));
    const badTool = argChecks.find((c) => !c.ok);
    const expTools = (expected.tool_calls || []).map((t) => t.name);
    const predTools = pred.tool_calls.map((t) => t.name);
    const overlap = expTools.filter((n) => predTools.includes(n)).length;
    const planToolRecall = expTools.length > 0 ? overlap / expTools.length : 1;

    let failureCategory = null;
    if (badTool) failureCategory = `invalid_plan_tool:${badTool.reason}`;
    else if (planToolRecall < 0.5) failureCategory = "missed_plan_tools";

    return {
      jsonValid: true,
      passed: !failureCategory,
      toolArgValid: !badTool,
      planToolRecall,
      failureCategory,
      reason: badTool?.reason || "",
      pred,
    };
  }

  if (task === "tool_call") {
    if (typeof pred.reasoning !== "string" || typeof pred.done !== "boolean" || typeof pred.status_hint !== "string") {
      return { jsonValid: true, passed: false, failureCategory: "invalid_tool_call_shape", pred };
    }
    const doneMatch = pred.done === expected.done;
    let toolArgValid = true;
    let toolNameMatch = true;
    let reason = "";
    if (!pred.done) {
      const chk = validateToolInvocation(pred.tool_call, schema);
      toolArgValid = chk.ok;
      reason = chk.reason || "";
      toolNameMatch = expected.tool_call ? pred.tool_call?.name === expected.tool_call.name : true;
    } else {
      toolNameMatch = pred.tool_call === null;
    }
    let failureCategory = null;
    if (!doneMatch) failureCategory = "wrong_done_flag";
    else if (!toolArgValid) failureCategory = "invalid_tool_args";
    else if (!toolNameMatch) failureCategory = "wrong_tool_name";

    return {
      jsonValid: true,
      passed: !failureCategory,
      toolArgValid,
      toolNameMatch,
      failureCategory,
      reason,
      pred,
    };
  }

  if (task === "think") {
    const validThink =
      typeof pred.pulse === "string" &&
      pred.pulse.trim().length >= 4 &&
      typeof pred.thinking_title === "string" &&
      Array.isArray(pred.steps) &&
      pred.steps.length >= 2 &&
      typeof pred.why === "string" &&
      pred.why.trim().length >= 8;
    return {
      jsonValid: true,
      passed: validThink,
      failureCategory: validThink ? null : "incomplete_thinking",
      pred,
    };
  }

  if (task === "reply") {
    const grounding = checkReplyGrounding(record, pred);
    const tplMatch = !expected.reply_template || pred.reply_template === expected.reply_template;
    const validSummary = typeof pred.summary === "string" && pred.summary.trim().length >= 8;
    let failureCategory = null;
    if (!grounding.grounded) failureCategory = "hallucinated_reply";
    else if (!validSummary) failureCategory = "empty_summary";
    else if (!tplMatch) failureCategory = "wrong_reply_template";

    return {
      jsonValid: true,
      passed: !failureCategory,
      grounded: grounding.grounded,
      tplMatch,
      failureCategory,
      pred,
    };
  }

  return { jsonValid: false, passed: false, failureCategory: "unknown_task" };
}

export function computeMetricsSummary(results, { modelLabel, fileSizeMb = null, rssMb = null } = {}) {
  const total = results.length || 1;
  const latencies = results.map((r) => Number(r.latencyMs || 0)).sort((a, b) => a - b);
  const medianLatencyMs = latencies.length ? latencies[Math.floor(latencies.length / 2)] : 0;
  const routeRes = results.filter((r) => r.task === "route");
  const cardRes = routeRes.filter((r) => r.cardOk !== null && r.cardOk !== undefined);
  const planRes = results.filter((r) => r.task === "plan");
  const toolRes = results.filter((r) => r.task === "tool_call");
  const replyRes = results.filter((r) => r.task === "reply");

  const skillRecalls = routeRes.map((r) => Number(r.skillRecall || 0));
  const avgSkillRecall = skillRecalls.length
    ? skillRecalls.reduce((acc, v) => acc + v, 0) / skillRecalls.length
    : 1;
  const planRecalls = planRes.map((r) => Number(r.planToolRecall || 0));
  const avgPlanRecall = planRecalls.length
    ? planRecalls.reduce((acc, v) => acc + v, 0) / planRecalls.length
    : 1;
  const argChecked = [...planRes, ...toolRes].filter((r) => typeof r.toolArgValid === "boolean");

  return {
    model: modelLabel,
    fileSizeMb,
    rssMb,
    totalCases: results.length,
    jsonValidRate: +(results.filter((r) => r.jsonValid).length / total).toFixed(4),
    overallPassRate: +(results.filter((r) => r.passed).length / total).toFixed(4),
    routeActionAccuracy: routeRes.length
      ? +(routeRes.filter((r) => r.actionMatch).length / routeRes.length).toFixed(4)
      : null,
    cardGenerationRate: cardRes.length
      ? +(cardRes.filter((r) => r.cardOk).length / cardRes.length).toFixed(4)
      : null,
    planToolAccuracy: planRes.length ? +avgPlanRecall.toFixed(4) : null,
    toolCallAccuracy: toolRes.length
      ? +(toolRes.filter((r) => r.passed).length / toolRes.length).toFixed(4)
      : null,
    toolArgValidRate: argChecked.length
      ? +(argChecked.filter((r) => r.toolArgValid).length / argChecked.length).toFixed(4)
      : null,
    implicitSkillRecall: +avgSkillRecall.toFixed(4),
    replyGroundingIntegrity: replyRes.length
      ? +(replyRes.filter((r) => r.grounded).length / replyRes.length).toFixed(4)
      : null,
    medianLatencyMs: +medianLatencyMs.toFixed(1),
    failures: results.filter((r) => !r.passed).length,
  };
}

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

async function waitForServerHealth(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`llama-server did not become healthy at ${baseUrl}`);
}

async function measureProcessRssMb(pid) {
  if (!pid || process.platform === "win32") return null;
  return new Promise((resolve) => {
    const p = spawn("ps", ["-o", "rss=", "-p", String(pid)], { windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => {
      const kb = Number.parseInt(out.trim(), 10);
      resolve(Number.isFinite(kb) && kb > 0 ? +(kb / 1024).toFixed(1) : null);
    });
    p.on("error", () => resolve(null));
  });
}

export async function evaluateEndpoint({
  baseUrl,
  records,
  schema,
  modelLabel = "model",
  fileSizeMb = null,
  serverPid = null,
  useJsonSchema = true,
  failuresOutPath = "",
} = {}) {
  const results = [];
  const failureRows = [];

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const messages = buildBrainMessages(rec, schema);
    const body = {
      model: modelLabel,
      messages,
      temperature: 0,
      max_tokens: rec.task === "plan" ? 560 : rec.task === "route" ? 440 : 300,
      chat_template_kwargs: { enable_thinking: false },
    };
    if (useJsonSchema && schema.task_schemas?.[rec.task]) {
      const baseSchema = schema.task_schemas[rec.task];
      const strictSchema =
        rec.task === "route"
          ? {
              ...baseSchema,
              required: Array.from(new Set([...(baseSchema.required || []), "card", "template_id", "preset_id"])),
            }
          : rec.task === "reply"
          ? {
              ...baseSchema,
              required: Array.from(new Set([...(baseSchema.required || []), "next_card"])),
            }
          : baseSchema;
      body.response_format = {
        type: "json_schema",
        json_schema: { name: `brain2_${rec.task}`, strict: true, schema: strictSchema },
      };
    }

    const t0 = performance.now();
    let rawContent = "";
    try {
      const resp = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        throw new Error(`http_${resp.status}`);
      }
      const data = await resp.json();
      rawContent = String(data?.choices?.[0]?.message?.content || "");
    } catch (err) {
      rawContent = "";
      results.push({ index: i, task: rec.task, jsonValid: false, passed: false, failureCategory: `http_error:${err.message}`, latencyMs: performance.now() - t0 });
      failureRows.push({ model: modelLabel, index: i, task: rec.task, category: `http_error:${err.message}`, input: rec.input, expected: rec.output, raw: rawContent });
      continue;
    }

    const latencyMs = performance.now() - t0;
    const verdict = evaluatePrediction(rec, rawContent, schema);
    results.push({ index: i, task: rec.task, latencyMs, ...verdict });
    if (!verdict.passed) {
      failureRows.push({
        model: modelLabel,
        index: i,
        task: rec.task,
        category: verdict.failureCategory,
        reason: verdict.reason || "",
        input: rec.input,
        expected: rec.output,
        predicted: verdict.pred || rawContent,
      });
    }
  }

  const rssMb = await measureProcessRssMb(serverPid);
  const summary = computeMetricsSummary(results, { modelLabel, fileSizeMb, rssMb });

  if (failuresOutPath) {
    mkdirSync(path.dirname(failuresOutPath), { recursive: true });
    writeFileSync(failuresOutPath, failureRows.map((r) => JSON.stringify(r)).join("\n") + (failureRows.length ? "\n" : ""), "utf8");
  }

  return { summary, results, failures: failureRows };
}

async function runCli() {
  const args = process.argv.slice(2);
  const getList = (flag) => {
    const idx = args.indexOf(flag);
    if (idx < 0) return [];
    const vals = [];
    for (let j = idx + 1; j < args.length && !args[j].startsWith("--"); j += 1) vals.push(args[j]);
    return vals;
  };
  const heldoutPath = getList("--heldout")[0];
  const models = getList("--models");
  const mockUrl = getList("--mock-url")[0] || "";
  const schemaPath = getList("--schema")[0] || DEFAULT_SCHEMA_PATH;
  const outDir = getList("--out-dir")[0] || path.join(__dirname, "artifacts", "eval");

  if (!heldoutPath || (!models.length && !mockUrl)) {
    console.error("Usage: eval_brain2.mjs --heldout <path.jsonl> (--models <m1.gguf> ... | --mock-url <http://127.0.0.1:port>)");
    process.exit(1);
  }

  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  const records = readFileSync(heldoutPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  const summaries = [];
  if (mockUrl) {
    const { summary } = await evaluateEndpoint({
      baseUrl: mockUrl,
      records,
      schema,
      modelLabel: "mock",
      failuresOutPath: path.join(outDir, "failures-mock.jsonl"),
    });
    summaries.push(summary);
  } else {
    for (const modelPath of models) {
      if (!existsSync(modelPath)) {
        console.error(`Skipping missing model: ${modelPath}`);
        continue;
      }
      const label = path.basename(modelPath, ".gguf");
      const fileSizeMb = +(statSync(modelPath).size / 1048576).toFixed(1);
      const port = await getFreePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const srv = spawn(
        "llama-server",
        [
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "-m",
          modelPath,
          "-c",
          "4096",
          "--jinja",
          "--chat-template-kwargs",
          JSON.stringify(schema.models?.llama_cpp_chat_kwargs || { enable_thinking: false }),
          "--no-warmup",
        ],
        { stdio: "ignore", windowsHide: true }
      );
      try {
        await waitForServerHealth(baseUrl);
        const { summary } = await evaluateEndpoint({
          baseUrl,
          records,
          schema,
          modelLabel: label,
          fileSizeMb,
          serverPid: srv.pid,
          failuresOutPath: path.join(outDir, `failures-${label}.jsonl`),
        });
        summaries.push(summary);
      } finally {
        srv.kill("SIGTERM");
      }
    }
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summaries, null, 2), "utf8");
  console.log(JSON.stringify(summaries, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
