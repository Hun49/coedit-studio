import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { applyDirectPlanEdits, extractExplicitOverlayTitle, planWithBrain } from "../services/coedit-engine/src/brain/brainService.mjs";
import { buildIntakeQuestions, buildIntakeState, selectSkillsAndTools } from "../services/coedit-engine/src/brain/intakeRouter.mjs";
import { LocalLlmManager } from "../services/coedit-engine/src/brain/localLlmManager.mjs";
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

test("CoEdit Brain Model-First: unavailable error when no LLM, local_llm, Gemini Flash, 429 error, one-shot CLI planner, and direct edits", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit-brain-"));
  const mockSrv = http.createServer(async (req, res) => {
    let bodyStr = "";
    for await (const c of req) bodyStr += c;
    const reqJson = JSON.parse(bodyStr || "{}");
    const usr = String(reqJson.messages?.[reqJson.messages.length - 1]?.content || "");
    const payload = usr.includes("thumbnail")
      ? {
          title: "Clean YouTube Thumbnail",
          hook: "Bold visual hook",
          summary: "Clean thumbnail rendered by local model.",
          script: ["Hero frame centered", "2-word bold headline"],
          steps: ["Render thumbnail", "QA"],
          route: "direct",
          recipe: { kind: "thumbnail", titleText: "BETA FAST", aspect: "16:9", mood: "dark" },
        }
      : {
          title: "Local Brain Plan",
          hook: "Fast vertical opener",
          summary: "Tight 15s hype TikTok plan from local model.",
          script: ["0-3s Hook", "3-15s Payoff"],
          steps: ["Render preview", "QA"],
          route: "cli_agent",
        };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
  });
  await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));

  try {
    mkdirSync(path.join(tmp, ".coedit"), { recursive: true });
    const intake = buildIntakeState({
      coeditRoot: REPO_ROOT,
      slug: "p1",
      prompt: "Create a hype 15s TikTok edit",
      detail: { files: { inputs: [] } },
    });

    // Without any LLM configured or running, planWithBrain reports unavailable cleanly (no fake rules plan)
    const noLlmPlan = await planWithBrain({ coeditRoot: tmp, intake, brainMode: "auto", env: {} });
    assert.equal(noLlmPlan.ok, false);
    assert.equal(noLlmPlan.brainSource, "unavailable");

    // Local Brain 2.1 planning via LocalLlmManager
    const llm = new LocalLlmManager({ coeditRoot: tmp, bundleRoot: REPO_ROOT });
    await llm.ensureStarted({ mockBaseUrl: `http://127.0.0.1:${mockSrv.address().port}` });
    const localPlan = await planWithBrain({ coeditRoot: tmp, intake, brainMode: "local_llm", localLlm: llm, env: {} });
    assert.equal(localPlan.ok, true);
    assert.equal(localPlan.brainSource, "local_llm");
    assert.ok(localPlan.script.length >= 2);

    // Direct user line edit
    const edited = applyDirectPlanEdits(localPlan, {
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
      brainMode: "gemini",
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

    // Gemini HTTP 429 reports unavailable honestly instead of faking rules
    const failedPlan = await planWithBrain({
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
    assert.equal(failedPlan.ok, false);
    assert.equal(failedPlan.brainSource, "unavailable");
    assert.match(failedPlan.brainWarning || "", /429/);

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
    await new Promise((r) => mockSrv.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CoEdit Brain E2E: HTTP intake/plan/edit/packet + direct fast-lane (0 CLI spawns) + compact CLI handoff", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit-brain-e2e-"));
  const captured = [];
  const mockBrainSrv = http.createServer(async (req, res) => {
    let bodyStr = "";
    for await (const c of req) bodyStr += c;
    const reqJson = JSON.parse(bodyStr || "{}");
    const usr = String(reqJson.messages?.[reqJson.messages.length - 1]?.content || "");
    const payload = usr.includes("thumbnail") || usr.includes("Direct Thumb") || usr.includes("BETA FAST")
      ? {
          title: "Clean YouTube Thumbnail",
          hook: "Clean focal subject legible at mobile preview size.",
          summary: "Render a high-contrast thumbnail and verify image metrics.",
          script: ["Center hero subject", "Apply crisp focal typography"],
          steps: ["Render thumbnail", "Run visual QC"],
          route: "guided_direct",
          recipe: { kind: "thumbnail", titleText: usr.includes("BETA FAST") ? "BETA FAST" : "FEATURED EDIT", aspect: "16:9", mood: "dark" },
        }
      : {
          title: "Motion Launch",
          hook: "Open dark with crisp headline reveal",
          summary: "30s cinematic Remotion launch film.",
          script: ["0-3s Hook", "3-20s Features", "20-30s CTA"],
          steps: ["Render preview", "Approve", "Render final"],
          route: "cli_agent",
        };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
  });
  await new Promise((r) => mockBrainSrv.listen(0, "127.0.0.1", r));
  const engine = await createCoeditEngine({
    coeditRoot: tmp,
    port: 0,
    spawnFn: makeFakeCliSpawn(captured),
    mockBrainUrl: `http://127.0.0.1:${mockBrainSrv.address().port}`,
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
    // Profile rejects removed rules mode & invalid values, persists local_llm cleanly
    const rulesProf = await post("/api/profile", { brainMode: "rules" });
    assert.equal(rulesProf.status, 400);
    const badProf = await post("/api/profile", { brainMode: "bogus" });
    assert.equal(badProf.status, 400);
    const okProf = await post("/api/profile", { brainMode: "local_llm", cliAgent: "agy" });
    assert.equal(okProf.status, 200);
    assert.equal(okProf.body.profile.brainMode, "local_llm");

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
    assert.equal(p1.body.plan.brainSource, "local_llm");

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

    // Verify local LLM plan respects explicit title text
    const thumbIntake = buildIntakeState({
      coeditRoot: REPO_ROOT,
      slug: "thumb-headline",
      prompt: "Create a clean dark 16:9 YouTube thumbnail with bold white text BETA FAST",
      detail: { files: { inputs: [] } },
    });
    const llmDirect = new LocalLlmManager({ coeditRoot: tmp, bundleRoot: REPO_ROOT });
    await llmDirect.ensureStarted({ mockBaseUrl: `http://127.0.0.1:${mockBrainSrv.address().port}` });
    const thumbPlan = await planWithBrain({ coeditRoot: tmp, intake: thumbIntake, brainMode: "local_llm", localLlm: llmDirect });
    assert.equal(thumbPlan.recipe?.titleText, "BETA FAST");
    assert.equal(Boolean(thumbPlan.recipe?.subtitleText), false);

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
    await new Promise((r) => mockBrainSrv.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CoEdit Brain regressions: hyphenated duration, zero-input audio, bespoke/motion routing, execute brief_approved + midway_preview + revise", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit-brain-reg-"));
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
  const get = async (url) => {
    const r = await fetch(`${engine.url}${url}`, { headers });
    return { status: r.status, body: await r.json() };
  };
  let mockRegSrv = null;
  let engineWithBrain = null;

  try {
    // 1. Hyphenated durations + quick adjective + no bogus 'keep' default with 0 inputs + motion routing
    const vidSimple = buildIntakeState({
      coeditRoot: REPO_ROOT,
      slug: "vid-simple",
      prompt: "Create a quick 5-second dark 9:16 vertical test video with bold title text BETA TEST",
      detail: { files: { inputs: [] } },
    });
    assert.equal(vidSimple.answers.lengthSec, 5);
    assert.equal(vidSimple.answers.speedProfile, "guided");
    assert.notEqual(vidSimple.answers.audioMode, "keep");
    assert.equal(vidSimple.workflowId, "motion_launch");
    assert.equal(vidSimple.routeHint, "cli_agent");

    const vidComplex = buildIntakeState({
      coeditRoot: REPO_ROOT,
      slug: "vid-complex",
      prompt: "Make a 10-second dark futuristic 9:16 product launch video for PulseOS with kinetic spring UI reveal cards, beat drops, synced captions, and custom logo intro",
      detail: { files: { inputs: [] } },
    });
    assert.equal(vidComplex.answers.lengthSec, 10);
    assert.equal(vidComplex.answers.audioMode, "beat_sync");
    assert.equal(vidComplex.workflowId, "motion_launch");
    assert.equal(vidComplex.routeHint, "cli_agent");

    const pktComplex = compileExecutionPacket({
      coeditRoot: REPO_ROOT,
      bundleRoot: REPO_ROOT,
      slug: "vid-complex",
      intake: vidComplex,
      plan: { title: "PulseOS", summary: "Launch video", route: "cli_agent" },
    });
    assert.match(buildCompactExecutionPrompt(pktComplex, { slug: "vid-complex" }), /MID-WAY PREVIEW GATE FIRST/);

    // 2. Bespoke art routes to cli_agent instead of plain rectangle fast-lane
    const bespokeBanner = buildIntakeState({
      coeditRoot: REPO_ROOT,
      slug: "bespoke-banner",
      prompt: "Design a luxury editorial 16:9 YouTube channel banner for Midnight Chapters with deep navy and warm bronze clockwork geometry, minimalist literary layout, and tagline Stay for the plot",
      detail: { files: { inputs: [] } },
    });
    assert.equal(bespokeBanner.routeHint, "cli_agent");
    assert.ok(bespokeBanner.skills.includes("coedit-ui-graphic-design"));

    // 3. Explicit title extraction for thumbnail & video overlay
    assert.equal(
      extractExplicitOverlayTitle("Create a clean dark 16:9 YouTube thumbnail with bold white text BETA FAST"),
      "BETA FAST"
    );
    assert.equal(
      extractExplicitOverlayTitle("Trim the best 6 seconds of this screen recording, reframe to 9:16 vertical, add bold punchy top title DEMO CLIP, and polish for Reels"),
      "DEMO CLIP"
    );
    const thumbIntake = buildIntakeState({
      coeditRoot: REPO_ROOT,
      slug: "thumb-headline",
      prompt: "Create a clean dark 16:9 YouTube thumbnail with bold white text BETA FAST",
      detail: { files: { inputs: [] } },
    });
    assert.equal(extractExplicitOverlayTitle(thumbIntake.prompt), "BETA FAST");

    mockRegSrv = http.createServer(async (req, res) => {
      let bodyStr = "";
      for await (const c of req) bodyStr += c;
      const reqJson = JSON.parse(bodyStr || "{}");
      const usr = String(reqJson.messages?.[reqJson.messages.length - 1]?.content || "");
      const payload = usr.includes("Direct Thumb Revise") || usr.includes("BETA FAST")
        ? {
            title: "Direct Thumb Revise",
            hook: "Bold white typography BETA FAST",
            summary: "Render dark 16:9 YouTube thumbnail and verify quality.",
            script: ["Dark background frame", "BETA FAST bold white headline"],
            steps: ["Render thumbnail", "Vision QA"],
            route: "guided_direct",
            recipe: { kind: "thumbnail", titleText: "BETA FAST", aspect: "16:9", mood: "dark" },
          }
        : {
            title: "PulseOS Gate Flow",
            hook: "Open futuristic 9:16 reveal",
            summary: "10s dark futuristic 9:16 PulseOS launch video.",
            script: ["0-2s Hook", "2-8s Showcase", "8-10s CTA"],
            steps: ["Render preview", "Approve", "Final render"],
            route: "cli_agent",
          };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
    });
    await new Promise((r) => mockRegSrv.listen(0, "127.0.0.1", r));
    await engine.close();
    engineWithBrain = await createCoeditEngine({
      coeditRoot: tmp,
      port: 0,
      spawnFn: makeFakeCliSpawn(captured),
      mockBrainUrl: `http://127.0.0.1:${mockRegSrv.address().port}`,
    });
    const post2 = async (url, body) => {
      const r = await fetch(`${engineWithBrain.url}${url}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${engineWithBrain.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const get2 = async (url) => {
      const r = await fetch(`${engineWithBrain.url}${url}`, {
        headers: { Authorization: `Bearer ${engineWithBrain.token}` },
      });
      return { status: r.status, body: await r.json() };
    };

    // 4. Execute -> brief_approved=true, execution_badge persisted, midway_preview succeeds, edit_only keeps brief_approved
    const cCli = await post2("/api/projects", {
      name: "Gate Flow",
      prompt: "Make a 10-second dark futuristic 9:16 product launch video for PulseOS",
    });
    const sCli = cCli.body.project.slug;
    await post2(`/api/projects/${sCli}/intake`, {
      answers: { platform: "tiktok", aspect: "9:16", mood: "dark", lengthSec: 10, audioMode: "captions_only" },
    });
    await post2(`/api/projects/${sCli}/plan`, {});
    const exCli = await post2(`/api/projects/${sCli}/execute`, { driver: "agy" });
    assert.equal(exCli.status, 200);
    assert.equal(exCli.body.mode, "cli_agent");

    const afterExecDetail = await get2(`/api/projects/${sCli}`);
    assert.equal(afterExecDetail.body.project.state.brief_approved, true);
    assert.equal(afterExecDetail.body.project.state.phase, "production");
    assert.equal(afterExecDetail.body.project.state.execution_badge?.mode, "cli_agent");
    assert.ok(existsSync(path.join(tmp, "projects", sCli, "brief.json")));

    // Wait briefly for fake CLI output + syncProjectMediaCounters to settle
    await new Promise((r) => setTimeout(r, 120));
    mkdirSync(path.join(tmp, "projects", sCli, "preview"), { recursive: true });
    writeFileSync(path.join(tmp, "projects", sCli, "preview", `${sCli}-preview.mp4`), "preview-bytes");

    const cpRes = await post2(`/api/projects/${sCli}/checkpoint`, {
      checkpoint: "midway_preview",
      approved: true,
      artifact_paths: [`preview/${sCli}-preview.mp4`],
    });
    assert.equal(cpRes.status, 200);
    assert.equal(cpRes.body.error, undefined);
    assert.equal(cpRes.body.state.midway_preview_approved, true);
    assert.equal(cpRes.body.state.phase, "final_render");

    // Direct fast-lane execute also sets brief_approved=true so edit_only revise stays in production (not brief_pending)
    const cDirect = await post2("/api/projects", {
      name: "Direct Thumb Revise",
      prompt: "Create a clean dark 16:9 YouTube thumbnail with bold white text BETA FAST",
    });
    const sDir = cDirect.body.project.slug;
    await post2(`/api/projects/${sDir}/intake`, {});
    await post2(`/api/projects/${sDir}/plan`, {});
    const exDir = await post2(`/api/projects/${sDir}/execute`, {});
    assert.equal(exDir.status, 200);
    assert.equal(exDir.body.mode, "direct");
    const stDir = JSON.parse(readFileSync(path.join(tmp, "projects", sDir, "project.json"), "utf8"));
    assert.equal(stDir.brief_approved, true);
    assert.equal(stDir.midway_preview_approved, true);
    assert.equal(stDir.qa_verified, true);
    assert.equal(stDir.phase, "delivered");

    const revDir = await post2(`/api/projects/${sDir}/revise`, {
      scope: "edit_only",
      reason: "Make headline bigger",
      notifyAgent: false,
    });
    assert.equal(revDir.status, 200);
    assert.equal(revDir.body.state.brief_approved, true);
    assert.equal(revDir.body.state.phase, "production");
    await engineWithBrain.close();
    await new Promise((r) => mockRegSrv.close(r));
  } finally {
    try { await engineWithBrain?.close?.(); } catch {}
    try { await new Promise((r) => mockRegSrv?.close?.(r)); } catch {}
    try { await engine.close(); } catch {}
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Packet compiler integrates preprocessed working/ingest artifacts and living brain_state preferences", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit-packet-ingest-"));
  const slug = "demo-ingest-pack";
  const projDir = path.join(tmp, "projects", slug);
  mkdirSync(path.join(projDir, "inputs"), { recursive: true });
  mkdirSync(path.join(projDir, "working", "ingest"), { recursive: true });
  try {
    writeFileSync(
      path.join(projDir, "brain_state.json"),
      JSON.stringify({
        goal: "Launch reel",
        locked: { workflow: "video_edit" },
        locked_preferences: {
          platform: "tiktok",
          aspect: "9:16",
          mood: "warm-gold",
          presetId: "warm-gold",
          templateId: "chapter_reel_9x16",
          audioMode: "beat_sync",
          captionsKeep: false,
          lengthSec: 15,
        },
      })
    );
    writeFileSync(
      path.join(projDir, "working", "ingest", "media_manifest.json"),
      JSON.stringify({
        version: 1,
        slug,
        status: "ready",
        items: [
          {
            relPath: "inputs/clip.mp4",
            name: "clip.mp4",
            kind: "video",
            durationSec: 12.5,
            width: 1080,
            height: 1920,
            hasAudio: true,
            audioPath: "working/ingest/clip_audio.m4a",
            bpm: 124,
            peakDropSec: 4.5,
            beats: [0.5, 1.0, 1.5],
            waveformPng: "working/ingest/clip_waveform.png",
            captionsStatus: "ready",
            srtPath: "working/ingest/clip.srt",
            assPath: "working/ingest/clip.ass",
            language: "en",
            transcriptExcerpt: "Launch day starts right now",
            cutsPng: "working/ingest/clip_cuts.png",
            cutTimestamps: [0.0, 4.2, 8.1],
            proxyPath: "",
          },
        ],
      })
    );

    const packet = compileExecutionPacket({
      coeditRoot: tmp,
      bundleRoot: REPO_ROOT,
      slug,
      intake: {
        prompt: "Cut this to beats",
        workflowId: "video_edit",
        skills: ["coedit-media-ffmpeg", "coedit-visual-qa"],
        tools: ["auto_cut_to_beats", "inspect_video_qc"],
        media: [{ relPath: "inputs/clip.mp4", kind: "video", durationSec: 12.5, width: 1080, height: 1920, hasAudio: true }],
        answers: {},
      },
      plan: {
        title: "Beat Sync Reveal",
        hook: "Drop on the 4.5s beat",
        summary: "Warm gold chapter reel synced cleanly to 124 BPM.",
        script: ["Open on cut 1", "Drop title on peak beat"],
        route: "cli_agent",
      },
    });

    assert.equal(packet.brief.presetId, "warm-gold");
    assert.equal(packet.brief.templateId, "chapter_reel_9x16");
    assert.equal(packet.brief.captionsKeep, false);
    assert.equal(packet.brief.audioMode, "beat_sync");
    assert.equal(packet.preprocessedMedia.length, 1);
    assert.equal(packet.preprocessedMedia[0].audioPath, "working/ingest/clip_audio.m4a");

    const prompt = buildCompactExecutionPrompt(packet, { slug });
    assert.match(prompt, /Pre-Processed Assets Ready in working\/ingest\//);
    assert.match(prompt, /working\/ingest\/clip_audio\.m4a/);
    assert.match(prompt, /124 BPM/);
    assert.match(prompt, /captions=REMOVE/);
    assert.match(prompt, /Launch day starts right now/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
