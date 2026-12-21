import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { applyDirectPlanEdits, planWithBrain } from "../services/coedit-engine/src/brain/brainService.mjs";
import { buildIntakeQuestions, buildIntakeState, selectSkillsAndTools } from "../services/coedit-engine/src/brain/intakeRouter.mjs";
import {
  buildCompactExecutionPrompt,
  buildRevisionDeltaPacket,
  compileExecutionPacket,
} from "../services/coedit-engine/src/brain/packetCompiler.mjs";
import { createCoeditEngine } from "../services/coedit-engine/src/server.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function makeFakeCliSpawn(captured) {
  return (exe, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      return true;
    };
    const rec = { exe, args, cwd: opts?.cwd, stdin: "" };
    captured.push(rec);
    child.stdin.on("data", (chunk) => {
      rec.stdin += chunk.toString("utf8");
      if (rec.stdin.includes("\n")) {
        process.nextTick(() => {
          child.stdout.write(
            JSON.stringify({
              type: "result",
              status: "SUCCESS",
              response: "Executed packet cleanly.",
              conversation_id: "brain-test-conv-1",
            }) + "\n"
          );
        });
      }
    });
    return child;
  };
}

test("CoEdit Brain Phase 1: intakeRouter caps skills <= 3, detects fields, and routes simple vs complex tasks", () => {
  const simple = buildIntakeState({
    coeditRoot: REPO_ROOT,
    slug: "clip-1",
    prompt: "Trim and reframe this clip to 9:16 for TikTok 15s keep audio clean",
    detail: { files: { inputs: [{ name: "raw.mp4", kind: "video", sizeBytes: 1200 }] } },
    ffprobeFn: () => ({ durationSec: 42, width: 1920, height: 1080, codec: "h264", hasVideo: true, hasAudio: true }),
  });
  assert.equal(simple.answers.platform, "tiktok");
  assert.equal(simple.answers.aspect, "9:16");
  assert.equal(simple.answers.lengthSec, 15);
  assert.equal(simple.answers.mood, "clean");
  assert.equal(simple.confirmed, true);
  assert.equal(simple.routeHint, "direct");
  assert.ok(simple.skills.length >= 1 && simple.skills.length <= 3);
  assert.equal(simple.recipe?.kind, "reframe");

  const vague = buildIntakeState({
    coeditRoot: REPO_ROOT,
    slug: "vague-1",
    prompt: "make something cool",
    detail: { files: { inputs: [] } },
  });
  assert.equal(vague.confirmed, false);
  assert.ok(vague.missingFields.length >= 2);
  const qs = buildIntakeQuestions(vague);
  assert.ok(qs.every((q) => Array.isArray(q.options) && q.options.length > 0));

  const blender = selectSkillsAndTools({
    prompt: "Build a 3D Blender product turntable render",
    answers: { platform: "3d" },
    media: [],
    availableApps: [{ id: "blender", installed: false }],
  });
  assert.equal(blender.routeHint, "cli_agent");
  assert.ok(blender.skills.length <= 3);
  assert.deepEqual(blender.missingApps, ["blender"]);
});

test("CoEdit Brain Phase 1: packetCompiler emits lean execution_packet.json and revision deltas", () => {
  const intake = buildIntakeState({
    coeditRoot: REPO_ROOT,
    slug: "motion-demo",
    prompt: "Make a dark cinematic 16:9 launch film 30s with voiceover",
    detail: { files: { inputs: [] } },
  });
  const packet = compileExecutionPacket({
    coeditRoot: REPO_ROOT,
    bundleRoot: REPO_ROOT,
    slug: "motion-demo",
    intake,
    plan: {
      title: "Launch Film",
      hook: "Open dark with crisp headline reveal",
      summary: "30s cinematic launch film",
      script: ["0-3s Hook", "3-20s Features", "20-30s CTA"],
      route: "cli_agent",
    },
  });
  assert.equal(packet.version, 1);
  assert.ok(packet.skills.length <= 3);
  assert.ok(packet.skills.some((s) => s.rules.length > 0));
  const prompt = buildCompactExecutionPrompt(packet, { slug: "motion-demo" });
  assert.match(prompt, /EXECUTE ONLY/);
  assert.match(prompt, /execution_packet\.json/);
  assert.ok(prompt.length < 3200);

  const delta = buildRevisionDeltaPacket(packet, {
    reason: "Make the hook punchier and shorter",
    edits: { script: ["0-2s Fast Hook", "2-15s Features", "15-20s CTA"] },
  });
  assert.equal(delta.revision, 2);
  assert.match(buildCompactExecutionPrompt(delta), /REVISION DELTA ONLY/);
});

test("CoEdit Brain Phase 2: rules, Gemini Flash, rate-limit fallback, one-shot CLI planner, and direct edits", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit-brain-"));
  try {
    mkdirSync(path.join(tmp, ".coedit"), { recursive: true });
    const intake = buildIntakeState({
      coeditRoot: REPO_ROOT,
      slug: "p1",
      prompt: "Create a hype 15s TikTok edit",
      detail: { files: { inputs: [] } },
    });

    const rulesPlan = await planWithBrain({ coeditRoot: tmp, intake, brainMode: "rules" });
    assert.equal(rulesPlan.brainSource, "rules");
    assert.ok(rulesPlan.script.length >= 2);

    // Direct user line edit
    const edited = applyDirectPlanEdits(rulesPlan, {
      hook: "Custom hook line",
      script: ["Line 1", "Line 2"],
    });
    assert.equal(edited.hook, "Custom hook line");
    assert.deepEqual(edited.script, ["Line 1", "Line 2"]);
    assert.equal(edited.editedByUser, true);

    // Gemini Flash success via mocked fetch + secrets.env key
    writeFileSync(path.join(tmp, ".coedit", "secrets.env"), "GEMINI_API_KEY=test-fake-key\n");
    let seenHeader = "";
    const geminiPlan = await planWithBrain({
      coeditRoot: tmp,
      intake,
      brainMode: "auto",
      env: {},
      fetchFn: async (_url, init) => {
        seenHeader = init?.headers?.["x-goog-api-key"] || "";
        return {
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title: "Flash Plan",
                        hook: "Impact cut on frame 1",
                        summary: "Tight hype TikTok cut",
                        script: ["0-2s Slam", "2-15s Montage"],
                        steps: ["Render preview", "QA"],
                        route: "cli_agent",
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        };
      },
    });
    assert.equal(seenHeader, "test-fake-key");
    assert.equal(geminiPlan.brainSource, "gemini");
    assert.equal(geminiPlan.title, "Flash Plan");

    // Gemini HTTP 429 falls back cleanly to built-in rules
    const fallbackPlan = await planWithBrain({
      coeditRoot: tmp,
      intake,
      brainMode: "gemini",
      env: {},
      fetchFn: async () => ({
        ok: false,
        status: 429,
        text: async () => "rate limited",
      }),
    });
    assert.equal(fallbackPlan.brainSource, "rules");
    assert.match(fallbackPlan.brainWarning || "", /429/);

    // One-shot CLI planner adapter
    const cliPlan = await planWithBrain({
      coeditRoot: tmp,
      intake,
      brainMode: "cli_planner",
      env: {},
      cliPlannerFn: async () =>
        JSON.stringify({
          title: "CLI Planned",
          hook: "Fast opener",
          summary: "From one-shot CLI planner",
          script: ["Beat 1", "Beat 2"],
          steps: ["Direct render", "QA"],
          route: "guided_direct",
        }),
    });
    assert.equal(cliPlan.brainSource, "cli_planner");
    assert.equal(cliPlan.route, "guided_direct");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CoEdit Brain E2E: HTTP intake/plan/edit/packet + direct fast-lane (0 CLI spawns) + compact CLI handoff", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit-brain-e2e-"));
  const captured = [];
  const engine = await createCoeditEngine({
    coeditRoot: tmp,
    port: 0,
    spawnFn: makeFakeCliSpawn(captured),
  });
  const headers = {
    Authorization: `Bearer ${engine.token}`,
    "Content-Type": "application/json",
  };
  const post = async (url, body) => {
    const r = await fetch(`${engine.url}${url}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const patch = async (url, body) => {
    const r = await fetch(`${engine.url}${url}`, { method: "PATCH", headers, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };

  try {
    // Profile validation & persistence for brainMode
    const badProf = await post("/api/profile", { brainMode: "bogus" });
    assert.equal(badProf.status, 400);
    const okProf = await post("/api/profile", { brainMode: "rules", cliAgent: "agy" });
    assert.equal(okProf.status, 200);
    assert.equal(okProf.body.profile.brainMode, "rules");

    // 1. Direct fast-lane thumbnail: 0 CLI spawns, real PNG created & Vision QA passed
    const c1 = await post("/api/projects", {
      name: "Direct Thumb",
      prompt: "Create a clean YouTube thumbnail",
    });
    assert.equal(c1.status, 201);
    const s1 = c1.body.project.slug;

    const i1 = await post(`/api/projects/${s1}/intake`, {});
    assert.equal(i1.status, 200);
    assert.equal(i1.body.intake.workflowId, "thumbnail_poster");
    assert.equal(i1.body.intake.recipe?.kind, "thumbnail");

    const p1 = await post(`/api/projects/${s1}/plan`, {});
    assert.equal(p1.status, 200);
    assert.equal(p1.body.plan.brainSource, "rules");

    const ed1 = await patch(`/api/projects/${s1}/plan`, { hook: "Build Faster", summary: "Clean high-contrast thumbnail" });
    assert.equal(ed1.status, 200);
    assert.equal(ed1.body.plan.hook, "Build Faster");

    const ex1 = await post(`/api/projects/${s1}/execute`, {});
    assert.equal(ex1.status, 200);
    assert.equal(ex1.body.mode, "direct");
    assert.equal(ex1.body.result.ok, true);
    assert.ok(existsSync(ex1.body.result.outputPath));
    assert.equal(captured.length, 0, "Direct fast-lane must spawn 0 CLI agent processes");

    const proj1State = JSON.parse(readFileSync(path.join(tmp, "projects", s1, "project.json"), "utf8"));
    assert.match(proj1State.execution_badge?.label || "", /Direct|Guided/);
    assert.equal(proj1State.qa_verified, true, "Direct fast-lane must unwrap pythonBridge QA result and persist qa_verified=true");
    assert.equal(proj1State.phase, "delivered", "Direct fast-lane must advance phase to delivered when QA passes");
    assert.doesNotMatch(p1.body.plan.hook || "", /0\.5s|motion/i, "Still thumbnail plan must use still-image hook copy");
    assert.doesNotMatch(p1.body.plan.recipe?.titleText || "", /^create a/i, "Thumbnail headline should strip raw prompt filler");

    // Verify short 3s rules plan never emits inverted beat timestamps like '4–3s'
    const shortIntake = buildIntakeState({
      coeditRoot: REPO_ROOT,
      slug: "short-3s",
      prompt: "Trim and reframe this clip to 9:16 for TikTok 3s keep audio clean",
      detail: { files: { inputs: [{ name: "src.mp4", kind: "video", sizeBytes: 1000 }] } },
      ffprobeFn: () => ({ durationSec: 4, width: 1280, height: 720, codec: "h264", hasVideo: true, hasAudio: true }),
    });
    const shortPlan = await planWithBrain({ coeditRoot: tmp, intake: shortIntake, brainMode: "rules" });
    assert.ok(!shortPlan.script.some((line) => /4[–-]3s/.test(line)), `Unexpected inverted beat in: ${shortPlan.script.join(" | ")}`);

    // 2. Complex CLI project -> single compact execution_packet.json handoff
    const c2 = await post("/api/projects", {
      name: "Motion Launch",
      prompt: "Make a cinematic 30s launch film with Remotion motion graphics",
    });
    const s2 = c2.body.project.slug;
    await post(`/api/projects/${s2}/intake`, { answers: { platform: "youtube", aspect: "16:9", mood: "cinematic", lengthSec: 30 } });
    await post(`/api/projects/${s2}/plan`, {});
    const ex2 = await post(`/api/projects/${s2}/execute`, { driver: "agy" });
    assert.equal(ex2.status, 200);
    assert.equal(ex2.body.mode, "cli_agent");
    assert.match(ex2.body.badge?.label || "", /via agy · packet/);
    assert.equal(captured.length, 1);
    assert.match(captured[0].stdin, /EXECUTE ONLY/);
    assert.match(captured[0].stdin, /execution_packet\.json/);
  } finally {
    await engine.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
