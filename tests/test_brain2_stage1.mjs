import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildBrainMessages,
  checkReplyGrounding,
  evaluateEndpoint,
  evaluatePrediction,
  extractJsonFromCompletion,
} from "../training/brain2/eval_brain2.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const schemaPath = path.join(repoRoot, "training", "brain2", "schema.json");
const pilotSamplePath = path.join(repoRoot, "training", "brain2", "examples", "pilot_sample.jsonl");
const heldoutSamplePath = path.join(repoRoot, "training", "brain2", "examples", "heldout_sample.jsonl");
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));

test("Brain 2.0 schema skills match bundled .agents/skills/ and validate_dataset accepts sample splits", () => {
  assert.ok(schema.skills.includes("coedit-media-ffmpeg"));
  assert.ok(schema.skills.includes("coedit-visual-qa"));
  assert.ok(schema.tools.includes("render_html_motion_frames"));
  assert.deepEqual(
    schema.models.candidates.map((c) => c.id),
    ["gemma3_270m_qat", "qwen2_5_0_5b", "qwen3_0_6b"]
  );

  const py = spawnSync(
    "python3",
    [
      path.join(repoRoot, "training", "brain2", "validate_dataset.py"),
      "--train",
      pilotSamplePath,
      "--heldout",
      heldoutSamplePath,
    ],
    { encoding: "utf8" }
  );
  assert.equal(py.status, 0, py.stderr || py.stdout);
  const report = JSON.parse(py.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.overlap_count, 0);
  assert.ok(report.train_count >= 9);
  assert.ok(report.heldout_count >= 4);

  // Also test deterministic dataset synthesizer -> validator end-to-end
  const tmpGen = mkdtempSync(path.join(os.tmpdir(), "brain2-gen-"));
  try {
    const genTrain = path.join(tmpGen, "gen_train.jsonl");
    const genHeld = path.join(tmpGen, "gen_heldout.jsonl");
    const gen = spawnSync(
      "python3",
      [
        path.join(repoRoot, "training", "brain2", "generate_dataset.py"),
        "--train-out",
        genTrain,
        "--heldout-out",
        genHeld,
        "--train-count",
        "120",
        "--heldout-count",
        "30",
      ],
      { encoding: "utf8" }
    );
    assert.equal(gen.status, 0, gen.stderr || gen.stdout);
    const valGen = spawnSync(
      "python3",
      [
        path.join(repoRoot, "training", "brain2", "validate_dataset.py"),
        "--train",
        genTrain,
        "--heldout",
        genHeld,
      ],
      { encoding: "utf8" }
    );
    assert.equal(valGen.status, 0, valGen.stderr || valGen.stdout);
    const repGen = JSON.parse(valGen.stdout);
    assert.equal(repGen.ok, true);
    assert.equal(repGen.overlap_count, 0);
    assert.ok(repGen.task_counts.plan > 0 && repGen.task_counts.tool_call > 0, "Expected plan & tool_call samples");
  } finally {
    rmSync(tmpGen, { recursive: true, force: true });
  }
});

test("validate_dataset rejects bad tool parameters, unsafe paths, and eval_brain2 scores card/plan/tool capabilities", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "brain2-toolval-"));
  try {
    const badToolPath = path.join(tmp, "bad_tool.jsonl");
    const badToolRec = {
      task: "tool_call",
      input: { user_goal: "Trim video", slug: "demo" },
      output: {
        reasoning: "Trim video preview outside project scope",
        tool_call: {
          name: "trim_concat_and_reframe",
          args: { clips: [], output_path: "/tmp/escape.mp4", bogus_arg: 123 },
        },
        done: false,
        status_hint: "Running trim",
      },
    };
    writeFileSync(badToolPath, JSON.stringify(badToolRec) + "\n", "utf8");
    const res = spawnSync(
      "python3",
      [path.join(repoRoot, "training", "brain2", "validate_dataset.py"), "--train", badToolPath],
      { encoding: "utf8" }
    );
    assert.notEqual(res.status, 0);
    const rep = JSON.parse(res.stdout);
    assert.equal(rep.ok, false);
    assert.ok(rep.errors.some((e) => /invalid arg\(s\).*bogus_arg/i.test(e)));
    assert.ok(rep.errors.some((e) => /unsafe\/non-project path/i.test(e)));

    const tcPass = evaluatePrediction(
      {
        task: "tool_call",
        input: { user_goal: "Check video", slug: "demo" },
        output: {
          reasoning: "Check stream metadata",
          tool_call: { name: "probe_media", args: { media_path: "inputs/a.mp4" } },
          done: false,
          status_hint: "Probing clip",
        },
      },
      JSON.stringify({
        reasoning: "Inspect clip first",
        tool_call: { name: "probe_media", args: { media_path: "inputs/a.mp4" } },
        done: false,
        status_hint: "Probing clip",
      }),
      schema
    );
    assert.equal(tcPass.passed, true);
    assert.equal(tcPass.toolArgValid, true);

    const cardMiss = evaluatePrediction(
      {
        task: "route",
        input: { user_msg: "make cool thing" },
        output: {
          action: "ask_user",
          workflow: "other",
          skills: ["coedit-vision-director"],
          tools: ["coedit_preflight_check"],
          clarify_question: "Which format?",
          choices: ["9:16", "16:9"],
          card: { title: "Setup", fields: [{ id: "format", label: "Format", kind: "chips", options: [{ value: "9:16", label: "9:16" }, { value: "16:9", label: "16:9" }] }] },
          agent_brief: "",
        },
      },
      JSON.stringify({
        action: "ask_user",
        workflow: "other",
        skills: ["coedit-vision-director"],
        tools: ["coedit_preflight_check"],
        clarify_question: "Which format?",
        choices: ["9:16", "16:9"],
        card: null,
        agent_brief: "",
      }),
      schema
    );
    assert.equal(cardMiss.passed, false);
    assert.equal(cardMiss.failureCategory, "missing_interactive_card");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("validate_dataset rejects invented files, false QA pass claims, and train/heldout leakage", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "brain2-val-"));
  try {
    const badTrain = path.join(tmp, "bad_train.jsonl");
    const leakHeldout = path.join(tmp, "leak_heldout.jsonl");
    const rowHallucinated = {
      task: "reply",
      input: {
        user_goal: "Render edit",
        agent_json: {
          status: "failed",
          preview_files: [],
          output_files: [],
          qa: { checked: true, passed: false, warning: "truncated video" },
        },
      },
      output: {
        reply_template: "error_explain",
        summary: "Your video projects/fake/outputs/ghost.mp4 is verified ready to publish!",
        next_choices: ["Retry"],
      },
    };
    writeFileSync(badTrain, JSON.stringify(rowHallucinated) + "\n", "utf8");
    const res1 = spawnSync(
      "python3",
      [path.join(repoRoot, "training", "brain2", "validate_dataset.py"), "--train", badTrain],
      { encoding: "utf8" }
    );
    assert.notEqual(res1.status, 0);
    const out1 = JSON.parse(res1.stdout);
    assert.equal(out1.ok, false);
    assert.ok(out1.errors.some((e) => /ungrounded file reference/i.test(e)));
    assert.ok(out1.errors.some((e) => /falsely claims QA pass/i.test(e)));

    // Leakage check using identical sample in both files
    const firstPilotLine = readFileSync(pilotSamplePath, "utf8").split(/\r?\n/)[0];
    writeFileSync(badTrain, firstPilotLine + "\n", "utf8");
    writeFileSync(leakHeldout, firstPilotLine + "\n", "utf8");
    const res2 = spawnSync(
      "python3",
      [
        path.join(repoRoot, "training", "brain2", "validate_dataset.py"),
        "--train",
        badTrain,
        "--heldout",
        leakHeldout,
      ],
      { encoding: "utf8" }
    );
    assert.notEqual(res2.status, 0);
    const out2 = JSON.parse(res2.stdout);
    assert.equal(out2.overlap_count, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("eval_brain2 strips leaked <think> blocks, catches hallucinated replies, and scores mock HTTP server", async () => {
  const qwenRaw = `<think>\nlet me reason\n</think>\n{"action":"ask_user","workflow":"other","skills":["coedit-vision-director"],"tools":["coedit_preflight_check"],"clarify_question":"Short or wide?","choices":["9:16","16:9"],"agent_brief":""}`;
  const parsed = extractJsonFromCompletion(qwenRaw);
  assert.equal(parsed?.action, "ask_user");

  const sampleHeldout = readFileSync(heldoutSamplePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  // Verify grounding guard independently
  const replyCase = sampleHeldout.find((r) => r.task === "reply");
  const badPred = evaluatePrediction(
    replyCase,
    JSON.stringify({
      reply_template: "success_final",
      summary: "All good! Open projects/other/outputs/invented.mp4, QA passed!",
      next_choices: ["Done"],
    }),
    schema
  );
  assert.equal(badPred.passed, false);
  assert.equal(badPred.failureCategory, "hallucinated_reply");
  assert.equal(checkReplyGrounding(replyCase, { summary: "Check projects/other/outputs/invented.mp4" }).grounded, false);

  // Spin up mock OpenAI-compatible HTTP endpoint simulating llama-server
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(body.chat_template_kwargs?.enable_thinking, false);
    assert.ok(body.response_format?.json_schema?.schema);

    const userMsg = body.messages[1].content;
    const reqJson = JSON.parse(userMsg.replace(/^<task:[^>]+>\n/, ""));
    const match = sampleHeldout.find((r) => r.task === reqJson.task && JSON.stringify(r.input) === JSON.stringify(reqJson.input));
    // Intentionally return one wrong action on the first item to test failures.jsonl generation
    const outObj =
      match === sampleHeldout[0]
        ? { ...match.output, action: "handoff_raw" }
        : match.output;

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(outObj) } }],
      })
    );
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const tmp = mkdtempSync(path.join(os.tmpdir(), "brain2-eval-"));
  try {
    const port = srv.address().port;
    const failuresOut = path.join(tmp, "failures.jsonl");
    const msgs = buildBrainMessages(sampleHeldout[0], schema);
    assert.equal(msgs[0].role, "system");
    assert.match(msgs[1].content, /^<task:route>/);

    const { summary, failures } = await evaluateEndpoint({
      baseUrl: `http://127.0.0.1:${port}`,
      records: sampleHeldout,
      schema,
      modelLabel: "mock-compressed",
      fileSizeMb: 98.4,
      failuresOutPath: failuresOut,
    });
    assert.equal(summary.totalCases, sampleHeldout.length);
    assert.equal(summary.jsonValidRate, 1);
    assert.equal(summary.replyGroundingIntegrity, 1);
    assert.equal(summary.failures, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].category, "wrong_action");
    const written = readFileSync(failuresOut, "utf8").trim().split(/\r?\n/);
    assert.equal(written.length, 1);
  } finally {
    srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
