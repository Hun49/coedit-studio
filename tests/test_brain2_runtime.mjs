import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { CoEditClient } from "../packages/coedit-client/src/index.mjs";
import { findBinary } from "../services/coedit-engine/src/envPath.mjs";
import {
  buildAuthoritativeAgentJson,
  enforceReplyGrounding,
  mediateAgentOutcome,
  mediateUserTurn,
  narrateLiveProgress,
  readBrainStateCard,
} from "../services/coedit-engine/src/brain/brainService.mjs";
import { runFastLaneRecipe } from "../services/coedit-engine/src/brain/fastLane.mjs";
import { LocalLlmManager, stripThinkingTags } from "../services/coedit-engine/src/brain/localLlmManager.mjs";
import { loadPresetCatalog, loadTemplateCatalog, matchStarterTemplate } from "../services/coedit-engine/src/brain/templateRegistry.mjs";
import { createCoeditEngine } from "../services/coedit-engine/src/server.mjs";
import { collectStudioPackEntries } from "../services/coedit-engine/src/studioSync.mjs";
import * as brainSvc from "../services/coedit-engine/src/brain/brainService.mjs";
import { createPythonBridge } from "../services/coedit-engine/src/pythonBridge.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("Presets, parametric templates catalog, and studioSync bundle integrity", () => {
  const presets = loadPresetCatalog({ coeditRoot: REPO_ROOT });
  assert.ok(presets.motion_themes["kinetic-dark"]);
  assert.ok(presets.motion_themes["warm-gold"]);
  assert.ok(presets.banner_layouts["youtube-safe-16x9"]);

  const catalog = loadTemplateCatalog({ coeditRoot: REPO_ROOT });
  assert.ok(catalog.templates.length >= 5);
  for (const tpl of catalog.templates) {
    assert.ok(existsSync(tpl.absFile), `Missing template file ${tpl.absFile}`);
  }

  const hit = matchStarterTemplate({
    prompt: "make a dark launch card reel for tiktok",
    workflowId: "motion_launch",
    answers: { aspect: "9:16", mood: "dark" },
    media: [],
    catalog,
    presets,
  });
  assert.equal(hit?.template?.id, "launch_card_9x16");

  const stickHit = matchStarterTemplate({
    prompt: "make an 8-beat stickman story short for reels",
    workflowId: "stickman",
    answers: { aspect: "9:16", mood: "dark" },
    media: [],
    catalog,
    presets,
  });
  assert.equal(stickHit?.template?.id, "stickman_story_9x16");
  assert.equal(stickHit?.presetId, "stickman-neon-3d");

  const rbxHit = matchStarterTemplate({
    prompt: "make a viral roblox story 9:16 short",
    workflowId: "roblox",
    answers: { aspect: "9:16" },
    media: [],
    catalog,
    presets,
  });
  assert.equal(rbxHit?.template?.id, "roblox_story_9x16");
  assert.equal(rbxHit?.presetId, "roblox-blockbuster");

  const blenderSkip = matchStarterTemplate({
    prompt: "render a 3D stickman rig in Blender Cycles",
    workflowId: "three_d",
    answers: { aspect: "16:9" },
    media: [],
    catalog,
    presets,
  });
  assert.equal(blenderSkip, null);

  const prefPatch = brainSvc.extractPreferencePatch("actually switch to stickman paper and strip sound nosound", {
    coeditRoot: REPO_ROOT,
  });
  assert.equal(prefPatch.presetId, "stickman-paper");
  assert.equal(prefPatch.audioMode, "beat_sync");
  assert.equal(prefPatch.stripAudio, true);

  const packEntries = collectStudioPackEntries(REPO_ROOT).map((e) => e.relPath);
  assert.ok(packEntries.includes("templates/catalog.json"));
  assert.ok(packEntries.includes("templates/html-motion/launch_card_9x16.html"));
  assert.ok(packEntries.includes("templates/remotion-studio/src/compositions/FeatureSplit9x16.tsx"));
});

test("LocalLlmManager strips <think> blocks, validates local JSON server, and honors grounding rejection", async () => {
  const stripped = stripThinkingTags("<think>internal</think>\n```json\n{\"ok\":true}\n```");
  assert.equal(stripped, "{\"ok\":true}");

  let sawEnableThinkingFalse = false;
  const mockSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.chat_template_kwargs?.enable_thinking === false) {
      sawEnableThinkingFalse = true;
    }
    const lastUser = body.messages[body.messages.length - 1]?.content || "";
    let payload;
    if (lastUser.includes("<task:reply>")) {
      // Simulate hallucinated path that Brain 2 grounding check MUST reject
      payload = {
        reply_template: "success_final",
        summary: "Saved projects/demo/outputs/hallucinated.mp4 QA passed!",
        next_choices: ["Open"],
      };
    } else {
      payload = {
        action: "dispatch_agent",
        workflow: "video_edit",
        skills: ["coedit-media-ffmpeg", "invented-skill-drop-me", "coedit-visual-qa"],
        tools: ["probe_media", "inspect_video_qc"],
        clarify_question: null,
        choices: [],
        agent_brief: "Reframe to 9:16 vertical for TikTok with punchy hook and Vision QA.",
      };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: `<think>hidden</think>${JSON.stringify(payload)}` } }],
      })
    );
  });
  await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));

  const tmp = mkdtempSync(path.join(os.tmpdir(), "brain2-llm-"));
  try {
    mkdirSync(path.join(tmp, "projects", "demo"), { recursive: true });
    const port = mockSrv.address().port;
    const llm = new LocalLlmManager({ coeditRoot: tmp, bundleRoot: REPO_ROOT });
    await llm.ensureStarted({ mockBaseUrl: `http://127.0.0.1:${port}` });

    const routed = await mediateUserTurn({
      coeditRoot: tmp,
      bundleRoot: REPO_ROOT,
      slug: "demo",
      userMsg: "fix this clip for shorts",
      detail: { slug: "demo", files: { inputs: [{ name: "raw.mp4", kind: "video" }] } },
      brainConfig: { brainMode: "local_llm" },
      localLlm: llm,
    });
    assert.equal(sawEnableThinkingFalse, true);
    assert.equal(routed.source, "local_llm");
    assert.equal(routed.decision.action, "dispatch_agent");
    assert.ok(!routed.decision.skills.includes("invented-skill-drop-me"));
    assert.match(routed.decision.agent_brief, /9:16/);

    // Verify hallucinated path from mock LLM is blocked by grounding guard cleanly
    const failedOutcome = await mediateAgentOutcome({
      coeditRoot: tmp,
      bundleRoot: REPO_ROOT,
      userGoal: "Make clip",
      status: "ERROR",
      errDetail: "ffmpeg: truncated moov atom not found",
      detail: { slug: "demo", state: { phase: "production", qa_verified: false }, files: { preview: [], outputs: [] } },
      brainConfig: { brainMode: "local_llm" },
      localLlm: llm,
    });
    assert.equal(failedOutcome.replyTemplate, "error_explain");
    assert.ok(!failedOutcome.summary.includes("hallucinated.mp4"));
    assert.equal(
      enforceReplyGrounding("Your file projects/demo/outputs/invented.mp4 is ready", {
        status: "failed",
        preview_files: [],
        output_files: [],
        qa: { checked: true, passed: false },
      }).grounded,
      false
    );
    assert.equal(
      enforceReplyGrounding("I rendered a vision render at ${preview_files[0]} and retry.", {
        status: "failed",
        preview_files: [],
        output_files: [],
        qa: { checked: true, passed: false },
      }).grounded,
      false
    );

    const noLlmTurn = await mediateUserTurn({
      coeditRoot: tmp,
      bundleRoot: REPO_ROOT,
      slug: "demo",
      userMsg: "make something cool",
      detail: { slug: "demo", files: { inputs: [] } },
      brainConfig: { brainMode: "gemini" },
      env: {},
    });
    assert.equal(noLlmTurn.brainUnavailable, true);
    assert.equal(noLlmTurn.decision.action, "handoff_raw");

    const card = readBrainStateCard(tmp, "demo");
    assert.equal(card.recent_turns.length, 1);
  } finally {
    mockSrv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Brain 2.0 middleman HTTP API, Two-Tier live thinking events, Fast-Lane HTML escaping, and plain error translation", async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "brain2-e2e-"));
  mkdirSync(path.join(tmpRoot, ".coedit"), { recursive: true });
  mkdirSync(path.join(tmpRoot, "projects"), { recursive: true });

  const fakeSpawn = (exe, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      return true;
    };
    child.stdin.on("data", (chunk) => {
      if (chunk.toString("utf8").includes("\n")) {
        setTimeout(() => {
          child.stdout.write(
            JSON.stringify({
              event: "step_update",
              step_update: {
                step_index: 1,
                state: "ACTIVE",
                tool_info: { name: "probe_media", parameters: {} },
              },
            }) + "\n"
          );
        }, 25);
        setTimeout(() => {
          child.stdout.write(
            JSON.stringify({
              event: "result",
              result: {
                status: "ERROR",
                error: "ffmpeg process exited non-zero: truncated moov atom not found",
                response: "Traceback lines ... moov atom not found",
              },
            }) + "\n"
          );
        }, 65);
      }
    });
    return child;
  };

  const mockE2eBrain = http.createServer(async (req, res) => {
    let bodyStr = "";
    for await (const c of req) bodyStr += c;
    const body = JSON.parse(bodyStr || "{}");
    const usr = String(body.messages?.[body.messages.length - 1]?.content || "");
    let parsed = {};
    try {
      const idx = usr.indexOf("{");
      if (idx >= 0) parsed = JSON.parse(usr.slice(idx));
    } catch {}
    let payload = {};
    if (usr.startsWith("<task:think>")) {
      payload = {
        pulse: "Checking source clip and preparing 9:16 edit…",
        thinking_title: "Analyzing video clip",
        steps: ["Probing media streams", "Preparing vertical 9:16 workflow"],
        why: "CoEdit Brain 2.1 selected coedit-media-ffmpeg for a clean 9:16 edit.",
      };
    } else if (usr.startsWith("<task:reply>")) {
      payload = {
        reply_template: "error_explain",
        summary: "The clip container appears truncated (missing moov atom). Re-save or export a clean copy and try again.",
        next_choices: ["Retry with clean file"],
        next_card: null,
      };
    } else {
      const msg = String(parsed?.input?.user_msg || "");
      payload = msg.includes("make something cool") && !msg.includes("tiktok")
        ? {
            action: "ask_user",
            workflow: "other",
            skills: ["coedit-vision-director"],
            tools: ["check_task_requirements"],
            clarify_question: "What kind of video or visual are we making?",
            choices: ["Vertical Short (9:16)", "YouTube Thumbnail (16:9)"],
            card: null,
            template_id: null,
            preset_id: null,
            agent_brief: "",
          }
        : {
            action: "dispatch_agent",
            workflow: "video_edit",
            skills: ["coedit-media-ffmpeg", "coedit-visual-qa"],
            tools: ["probe_media", "trim_concat_and_reframe", "inspect_video_qc"],
            clarify_question: null,
            choices: [],
            card: null,
            template_id: null,
            preset_id: null,
            agent_brief: "Reframe to 9:16 TikTok edit and verify output with Vision QA.",
          };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
  });
  await new Promise((r) => mockE2eBrain.listen(0, "127.0.0.1", r));

  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    token: "brain2-test-token",
    spawnFn: fakeSpawn,
    mockBrainUrl: `http://127.0.0.1:${mockE2eBrain.address().port}`,
  });
  const client = new CoEditClient({ baseUrl: engine.url, token: "brain2-test-token" });
  const events = [];
  client.onAny(({ event, data }) => events.push({ ev: event, d: data }));
  const wsOpenPromise = new Promise((resolve) => client.on("ws.open", resolve));
  client.connectEvents();
  await wsOpenPromise;

  try {
    // 1. Profile accepts local_llm + endpoints return brain2 & presets/templates
    await client.updateProfile({ brainMode: "local_llm", localLlmModel: "demo.gguf" });
    const status = await client.getBrainStatus();
    assert.equal(status.brainMode, "local_llm");
    const pt = await client.getPresetsAndTemplates();
    assert.ok(pt.presets.motion_themes["kinetic-dark"]);
    assert.ok(pt.templates.length >= 5);

    // 2. Clarifying card -> user follow-up -> agent error translated cleanly with rawContent preserved
    const created = await client.createProject({ prompt: "make something cool" });
    const slug = created.project.slug;

    const clarifyRes = await client.sendBrainTurn(slug, { prompt: "make something cool" });
    assert.equal(clarifyRes.mode, "clarify");
    assert.ok(clarifyRes.decision.choices.length >= 2);

    // Simulate active turn receiving brain.thinking + translated plain error
    await client.sendBrainTurn(slug, { prompt: "make a 9:16 tiktok edit for this", driver: "agy", skipPlan: true });

    const deadline = Date.now() + 4000;
    while (!events.some((e) => e.ev === "agent.result" && e.d.slug === slug) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.ok(events.some((e) => e.ev === "brain.thinking" && e.d.slug === slug && e.d.pulse && Array.isArray(e.d.steps)));
    const resultEv = events.find((e) => e.ev === "agent.result" && e.d.slug === slug);
    assert.ok(resultEv);
    assert.equal(resultEv.d.brainReplyTemplate, "error_explain");
    assert.ok(resultEv.d.rawContent.includes("moov atom"));
    assert.ok(resultEv.d.brainSummary && !resultEv.d.brainSummary.includes("Traceback"), "User-facing brainSummary must be plain English");

    // 3. Fast Lane HTML motion recipe safely escapes XSS slot values into working HTML
    const fakeBridge = {
      async call(op, payload) {
        if (op === "genai_render_html_motion_frames") {
          const html = readFileSync(payload.html_path, "utf8");
          assert.ok(!html.includes("</script>alert(1)"), "Slot injection must escape </script>");
          writeFileSync(payload.output_path, Buffer.from("fake-mp4"));
          return { result: { ok: true, output_path: payload.output_path } };
        }
        if (op === "vision_inspect_video_qc") {
          return { result: { ok: true, passed: true } };
        }
        return { result: { ok: false } };
      },
    };
    const fl = await runFastLaneRecipe({
      coeditRoot: tmpRoot,
      slug,
      pythonBridge: fakeBridge,
      quality: "preview",
      packet: {
        targets: { outputPath: `projects/${slug}/outputs/${slug}-final.mp4` },
        recipe: {
          kind: "html_motion",
          templateId: "launch_card_9x16",
          presetId: "warm-gold",
          slots: { headline: "</script>alert(1) LAUNCH" },
        },
      },
    });
    assert.equal(fl.ok, true);
    assert.equal(fl.templateId, "launch_card_9x16");
    assert.equal(fl.presetId, "warm-gold");
    assert.ok(fl.outputRel.startsWith("preview/"));

    // Verify authoritative agent_json builds strictly from project files + QA state
    const authJson = buildAuthoritativeAgentJson({
      detail: { slug, state: { phase: "preview_pending", qa_verified: false }, files: { preview: [{ name: "x.mp4" }], outputs: [] } },
      status: "SUCCESS",
    });
    assert.equal(authJson.status, "preview_ready");
    assert.equal(authJson.preview_files[0], `projects/${slug}/preview/x.mp4`);

    // Direct narrateLiveProgress test
    const th = await narrateLiveProgress({ userGoal: "Launch card", workflowId: "motion_graphics", skills: ["coedit-motion-graphics"], activeTools: [{ name: "render_html_motion_frames", state: "active" }] });
    assert.ok(th.pulse && th.steps.length >= 2 && th.why);
  } finally {
    client.disconnectEvents();
    await engine.close();
    await new Promise((r) => mockE2eBrain.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Brain 2.1 <task:plan>, <task:tool_call> Python bridge dispatch, brainCard interactive turns, and nextCard", async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "coedit-brain21-"));
  const slug = "demo-brain21";
  mkdirSync(path.join(tmpRoot, "projects", slug, "inputs"), { recursive: true });
  mkdirSync(path.join(tmpRoot, "projects", slug, "preview"), { recursive: true });
  mkdirSync(path.join(tmpRoot, "projects", slug, "outputs"), { recursive: true });

  // Mock local LLM server returning v2.1 route/card, plan/tool_calls, tool_call loop, and grounded reply
  let toolStep = 0;
  const llmSrv = http.createServer(async (req, res) => {
    if (req.url === "/api/tags") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "coedit-brain21-mock" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      let bodyStr = "";
      for await (const ch of req) bodyStr += ch;
      const body = JSON.parse(bodyStr || "{}");
      const sys = String(body.messages?.[0]?.content || "");
      const usr = String(body.messages?.[1]?.content || "");
      let parsedUsr = {};
      try {
        const idx = usr.indexOf("{");
        if (idx >= 0) parsedUsr = JSON.parse(usr.slice(idx));
      } catch {}
      const reqSlug = String(parsedUsr?.input?.slug || slug);
      const userGoalStr = String(parsedUsr?.input?.user_goal || usr);

      let payload = {};
      if (usr.startsWith("<task:plan>") || sys.includes("<task:plan>")) {
        payload = {
          workflow: "thumbnail_poster",
          reasoning: "Build a crisp poster via Pillow and verify visual metrics.",
          title: "Bold Editorial Poster",
          hook: "Bold editorial poster",
          summary: "Create a crisp graphic and verify visual quality.",
          script: ["Create poster graphic", "Run visual QC check"],
          steps: ["Generate poster visual", "Run visual QC check"],
          route: "direct",
          tool_calls: [
            {
              name: "create_thumbnail_or_poster",
              args: {
                output_path: `projects/${reqSlug}/preview/poster.png`,
                width: 1280,
                height: 720,
                bg_color: "#111827",
                title_text: "COEDIT POSTER",
                subtitle_text: "Clean studio design",
                accent_color: "#38BDF8",
                unexpected_arg: "must_be_stripped",
              },
            },
            // Path traversal and unallowlisted tools/args should be stripped by sanitizeToolCalls
            { name: "probe_media", args: { media_path: "../../../etc/passwd" } },
            { name: "fake_unknown_tool", args: { x: 1 } },
          ],
          confirmed: true,
        };
      } else if (usr.startsWith("<task:tool_call>") || sys.includes("<task:tool_call>")) {
        toolStep += 1;
        if (toolStep === 1) {
          payload = {
            done: false,
            tool_call: {
              name: "create_thumbnail_or_poster",
              args: {
                output_path: `projects/${reqSlug}/preview/poster.png`,
                width: 1280,
                height: 720,
                bg_color: "#111827",
                title_text: "COEDIT POSTER",
                subtitle_text: "Clean studio design",
                accent_color: "#38BDF8",
              },
            },
            status_hint: "Creating poster graphic…",
          };
        } else if (toolStep === 2) {
          payload = {
            done: false,
            tool_call: {
              name: "inspect_image_metrics",
              args: {
                image_path: `projects/${reqSlug}/preview/poster.png`,
              },
            },
            status_hint: "Inspecting poster image quality…",
          };
        } else {
          payload = {
            done: true,
            status_hint: "Poster created and verified cleanly.",
          };
        }
      } else if (usr.startsWith("<task:reply>") || sys.includes("<task:reply>")) {
        const aj = parsedUsr?.input?.agent_json || {};
        if (aj.status === "preview_ready") {
          const pf = aj.preview_files?.[0] || "preview/poster.png";
          payload = {
            summary: `Your preview poster is ready at ${pf}. Review it before rendering the final pass.`,
            reply_template: "success_preview",
            next_choices: ["Approve Final", "Tweak Style"],
            next_card: null,
          };
        } else {
          payload = {
            summary: "The encoder hit a truncated clip format — convert or try a clean source file.",
            reply_template: "error_explain",
            next_choices: ["Try clean export", "Switch to thumbnail"],
            next_card: {
              title: "Next Creative Step",
              fields: [
                {
                  id: "next_format",
                  label: "Pick how to recover",
                  kind: "chips",
                  options: [
                    { value: "thumb_16x9", label: "YouTube Thumbnail (16:9)" },
                    { value: "reel_9x16", label: "Vertical Reel (9:16)" },
                  ],
                },
              ],
            },
          };
        }
      } else {
        // <task:route>
        if (userGoalStr.includes("make something cool") && !userGoalStr.includes("format:")) {
          payload = {
            workflow: "other",
            skills: ["coedit-vision-director"],
            tools: ["check_task_requirements"],
            fast_lane: false,
            action: "ask_user",
            clarify_question: "What are we making today?",
            choices: ["Vertical Video (9:16)", "YouTube Thumbnail (16:9)", "3D Product Shot"],
            card: {
              title: "Quick Creative Pick",
              fields: [
                {
                  id: "format",
                  label: "Pick a format",
                  kind: "chips",
                  options: [
                    { value: "reel_9x16", label: "Vertical Video (9:16)" },
                    { value: "thumb_16x9", label: "YouTube Thumbnail (16:9)" },
                    { value: "3d_shot", label: "3D Product Shot" },
                  ],
                },
                { id: "vibe", label: "Mood words (optional)", kind: "text", options: [] },
              ],
            },
            agent_brief: "",
            reason: "Prompt needs format choice before planning.",
          };
        } else if (userGoalStr.includes("quick poster preview right now")) {
          payload = {
            workflow: "thumbnail_poster",
            skills: ["coedit-image-design"],
            tools: ["create_thumbnail_or_poster", "inspect_image_metrics"],
            fast_lane: false,
            action: "run_preset_recipe",
            agent_brief: "Generate a clean poster preview and check its visual quality.",
            reason: "Direct safe tool chain task.",
          };
        } else {
          payload = {
            workflow: "thumbnail_poster",
            skills: ["coedit-image-design"],
            tools: ["create_thumbnail_or_poster", "inspect_image_metrics"],
            fast_lane: false,
            action: "dispatch_agent",
            agent_brief: `Build a graphic asset from user choices: ${userGoalStr}`,
            reason: "Sufficient creative direction.",
          };
        }
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(payload) } }],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => llmSrv.listen(0, "127.0.0.1", resolve));
  const addr = llmSrv.address();
  const prevOllama = process.env.COEDIT_OLLAMA_URL;
  const prevHome = process.env.HOME;
  process.env.COEDIT_OLLAMA_URL = `http://127.0.0.1:${addr.port}`;
  process.env.HOME = tmpRoot;

  const fakeSpawn = (exe) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      return true;
    };
    const code = String(exe).includes("llama-server") ? 1 : 0;
    setTimeout(() => {
      child.emit("exit", code, null);
      child.emit("close", code);
    }, 5);
    return child;
  };

  let engine;
  let pyBridge;
  let client;
  try {
    // 1. Direct planWithBrain sanitization + Python bridge dispatch verification
    const llm = new LocalLlmManager({
      coeditRoot: tmpRoot,
      bundleRoot: process.cwd(),
      spawnFn: fakeSpawn,
      env: { ...process.env, HOME: tmpRoot, COEDIT_OLLAMA_URL: `http://127.0.0.1:${addr.port}` },
    });
    await llm.probeOllama(true);

    const planRes = await brainSvc.planWithBrain({
      intake: { prompt: "design an editorial poster", slug, workflowId: "thumbnail_poster", answers: {}, media: [] },
      coeditRoot: tmpRoot,
      localLlm: llm,
      brainMode: "local_llm",
      useOllama: true,
      localLlmModel: "coedit-brain21-mock",
    });
    assert.equal(planRes.brainSource, "ollama");
    assert.equal(planRes.toolCalls.length, 1, JSON.stringify(planRes.toolCalls));
    assert.equal(planRes.toolCalls[0].name, "create_thumbnail_or_poster");
    assert.equal(planRes.toolCalls[0].args.unexpected_arg, undefined);

    pyBridge = createPythonBridge({ coeditRoot: tmpRoot, bundleRoot: process.cwd() });
    const disallowed = await pyBridge.call("tool_dispatch", {
      tool_name: "install_official_bridge",
      args: { bridge_name: "evil" },
    });
    const disallowedInner = disallowed?.result && typeof disallowed.result === "object" ? disallowed.result : disallowed;
    assert.equal(disallowedInner.ok, false);
    assert.match(String(disallowedInner.error), /tool_not_direct_allowlisted/);

    const chainRes = await brainSvc.runBrainToolChain({
      coeditRoot: tmpRoot,
      slug,
      userGoal: "make a quick poster preview",
      pythonBridge: pyBridge,
      localLlm: llm,
      brainConfig: { brainMode: "local_llm", useOllama: true, localLlmModel: "coedit-brain21-mock" },
    });
    assert.equal(chainRes.ok, true);
    assert.equal(chainRes.outputRel, `projects/${slug}/preview/poster.png`);
    assert.equal(existsSync(path.join(tmpRoot, chainRes.outputRel)), true);
    assert.ok(chainRes.trace.some((s) => s.tool === "create_thumbnail_or_poster" && s.ok === true));
    assert.ok(chainRes.trace.some((s) => s.tool === "inspect_image_metrics" && s.ok === true));

    // 2. Full Engine HTTP flow: vague fresh prompt -> brainCard -> cardSelections -> plan -> direct tool_direct + nextCard
    engine = await createCoeditEngine({
      coeditRoot: tmpRoot,
      port: 0,
      token: "brain21-test-token",
      spawnFn: fakeSpawn,
    });
    client = new CoEditClient({ baseUrl: engine.url, token: "brain21-test-token" });
    await client.updateProfile({
      brainMode: "local_llm",
      brainUseOllama: true,
      localLlmModel: "coedit-brain21-mock",
    });
    await client.getTooling({ refresh: true });

    const p1 = await client.createProject({ prompt: "make something cool" });
    const s1 = p1.project.slug;

    // By default, vague prompts ask follow-ups naturally in chat without forcing setup cards
    const r1 = await client.sendBrainTurn(s1, {
      prompt: "make something cool",
      fromFreshTurn: true,
    });
    assert.equal(r1.mode, "clarify");
    assert.equal(r1.message?.brainCard || null, null);
    assert.equal((r1.message?.clarifyChoices || []).length, 0);

    // Explicit allowCards preserves structured brainCard widget when requested
    const r1Card = await client.sendBrainTurn(s1, {
      prompt: "make something cool",
      fromFreshTurn: true,
      allowCards: true,
    });
    assert.equal(r1Card.mode, "clarify");
    assert.equal(r1Card.message?.brainCard?.title, "Quick Creative Pick");
    assert.equal(r1Card.message?.brainCard?.fields?.length, 2);

    const r2 = await client.sendBrainTurn(s1, {
      prompt: "format: poster; vibe: editorial",
      cardSelections: { format: "poster", vibe: "editorial" },
      fromFreshTurn: true,
    });
    assert.equal(r2.mode, "plan");
    assert.ok(Array.isArray(r2.plan?.toolCalls) && r2.plan.toolCalls.length === 1);
    const execPlanRes = await client.executePacket(s1, { quality: "preview" });
    assert.equal(execPlanRes.ok, true);
    assert.equal(execPlanRes.mode, "direct");
    const execOutRel = String(execPlanRes.result?.outputRel || "");
    assert.ok(
      execOutRel &&
        (existsSync(path.join(tmpRoot, execOutRel)) || existsSync(path.join(tmpRoot, "projects", s1, execOutRel)))
    );

    const p2 = await client.createProject({ prompt: "make a quick poster preview right now" });
    const s2 = p2.project.slug;
    toolStep = 0;
    const r3 = await client.sendBrainTurn(s2, {
      prompt: "make a quick poster preview right now",
      fromFreshTurn: true,
    });
    assert.equal(r3.mode, "tool_direct");
    assert.equal(r3.message?.brainReplyTemplate, "success_preview");
    assert.ok(Array.isArray(r3.message?.nextChoices) && r3.message.nextChoices.length >= 1);
    assert.equal(r3.result?.outputRel, `projects/${s2}/preview/poster.png`);
    assert.equal(existsSync(path.join(tmpRoot, `projects/${s2}/preview/poster.png`)), true);

    const mediatedErr = await brainSvc.mediateAgentOutcome({
      coeditRoot: tmpRoot,
      userGoal: "make a poster",
      status: "ERROR",
      errDetail: "ffmpeg truncated stream",
      rawText: "ffmpeg error traceback",
      detail: { slug: s2, state: { phase: "production", qa_verified: false }, files: { preview: [], outputs: [] } },
      brainConfig: { brainMode: "local_llm", useOllama: true, localLlmModel: "coedit-brain21-mock" },
      localLlm: llm,
    });
    assert.equal(mediatedErr.source, "ollama");
    assert.equal(mediatedErr.replyTemplate, "error_explain");
    assert.equal(mediatedErr.nextCard?.title, "Next Creative Step");
  } finally {
    if (prevOllama === undefined) delete process.env.COEDIT_OLLAMA_URL;
    else process.env.COEDIT_OLLAMA_URL = prevOllama;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    try { client?.disconnectEvents?.(); } catch {}
    try { pyBridge?.shutdown?.(); } catch {}
    try { await engine?.close?.(); } catch {}
    try { llmSrv.closeAllConnections?.(); } catch {}
    await new Promise((r) => llmSrv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CoEdit AI conversational chat, Vision Director dialogue, and CLI technical consult escalation", async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "coedit-chat-consult-"));
  mkdirSync(path.join(tmpRoot, ".coedit"), { recursive: true });
  mkdirSync(path.join(tmpRoot, "projects"), { recursive: true });

  const cliCaptured = [];
  const fakeCliSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      return true;
    };
    let inBuf = "";
    child.stdin.on("data", (chunk) => {
      inBuf += chunk.toString("utf8");
      if (inBuf.includes("\n")) {
        const line = inBuf.trim();
        inBuf = "";
        cliCaptured.push(line);
        process.nextTick(() => {
          child.stdout.write(
            JSON.stringify({
              event: "result",
              result: {
                status: "SUCCESS",
                response: "Checked services/coedit-engine/src/server.mjs:320 — OPTIONS returns 403 when req.headers.origin fails isAllowedLocalOrigin().",
                conversation_id: "consult-conv-1",
              },
            }) + "\n"
          );
        });
      }
    });
    return child;
  };

  const brainMock = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      let bodyStr = "";
      for await (const c of req) bodyStr += c;
      const body = JSON.parse(bodyStr || "{}");
      const sys = String(body.messages?.[0]?.content || "");
      const usr = String(body.messages?.[body.messages.length - 1]?.content || "");

      let content = "";
      if (sys.includes("<task:converse_classify>")) {
        if (usr.includes("server.mjs")) {
          content = JSON.stringify({ mode: "consult_agent", needs_agent: true });
        } else if (usr.includes("thumbnail") || usr.includes("make a dark")) {
          content = JSON.stringify({ mode: "creative", needs_agent: false });
        } else {
          content = JSON.stringify({ mode: "chat", needs_agent: false });
        }
      } else if (sys.includes("relaying a technical answer")) {
        content =
          "I checked with your CLI agent: in services/coedit-engine/src/server.mjs:320, OPTIONS requests return 403 whenever the request Origin is not an allowed loopback origin.";
      } else if (usr.startsWith("<task:plan>")) {
        content = JSON.stringify({
          title: "Dark YouTube Thumbnail",
          hook: "Bold 3-word contrast",
          summary: "Clean dark 16:9 YouTube thumbnail.",
          script: ["Subject centered", "Bold top hook text"],
          steps: ["Render thumbnail", "Vision QA"],
          route: "direct",
          recipe: { kind: "thumbnail", titleText: "COEDIT AI", aspect: "16:9", mood: "dark" },
        });
      } else if (usr.startsWith("<task:route>")) {
        content = JSON.stringify({
          action: "dispatch_agent",
          workflow: "image_thumbnail",
          skills: ["coedit-image-design"],
          tools: ["create_thumbnail_or_poster", "inspect_image_metrics"],
          clarify_question: null,
          choices: [],
          card: null,
          template_id: null,
          preset_id: null,
          agent_brief: "Design a clean dark 16:9 YouTube thumbnail.",
        });
      } else if (usr.includes("aspect ratio")) {
        content = "Use 9:16 vertical (1080x1920) for TikTok so it fills mobile screens cleanly.";
      } else {
        content = "Hey! I'm CoEdit AI — what are we creating or figuring out today?";
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => brainMock.listen(0, "127.0.0.1", r));

  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    spawnFn: fakeCliSpawn,
    mockBrainUrl: `http://127.0.0.1:${brainMock.address().port}`,
  });
  const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
  const events = [];
  client.onAny((ev) => events.push(ev));
  const wsOpen = new Promise((r) => client.on("ws.open", r));
  client.connectEvents();
  await wsOpen;

  try {
    // 1. Greeting & easy creative Q&A happen naturally in chat with 0 CLI spawns & 0 cards
    const pChat = await client.createProject({ prompt: "hey" });
    const slug = pChat.project.slug;

    const greetRes = await client.sendBrainTurn(slug, { prompt: "hey", fromFreshTurn: true });
    assert.equal(greetRes.mode, "chat");
    assert.match(greetRes.message?.content || "", /Hey!.*CoEdit AI/);
    assert.equal(greetRes.message?.brainCard || null, null);
    assert.equal((greetRes.message?.clarifyChoices || []).length, 0);
    assert.equal(cliCaptured.length, 0);

    const easyRes = await client.sendBrainTurn(slug, { prompt: "what aspect ratio should I use for TikTok?" });
    assert.equal(easyRes.mode, "chat");
    assert.match(easyRes.message?.content || "", /9:16 vertical/);
    assert.equal(cliCaptured.length, 0);

    // 2. Technical question escalates to user's CLI agent & relays findings clearly back into chat
    const consultRes = await client.sendBrainTurn(slug, {
      prompt: "why does services/coedit-engine/src/server.mjs return 403 on OPTIONS?",
    });
    assert.equal(consultRes.mode, "consult_agent");
    assert.equal(consultRes.consult, true);

    const waitDeadline = Date.now() + 4000;
    while (!events.some((e) => e.event === "agent.result" && e.data?.slug === slug) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(cliCaptured.length, 1);
    assert.match(cliCaptured[0], /CoEdit AI Technical Consultation/);

    const detailAfterConsult = await client.getProject(slug);
    // Greeting project title promoted cleanly + user bubble stayed clean
    assert.notEqual(detailAfterConsult.project.title.toLowerCase(), "hey");
    const userConsultMsg = detailAfterConsult.project.messages.find((m) => m.role === "user" && m.content.includes("server.mjs"));
    assert.ok(userConsultMsg);
    assert.doesNotMatch(userConsultMsg.content, /CoEdit AI Technical Consultation/);

    const mediatedReply = detailAfterConsult.project.messages.find((m) => m.role === "assistant" && m.brainSummary?.includes("403"));
    assert.ok(mediatedReply, JSON.stringify(detailAfterConsult.project.messages));
    assert.match(mediatedReply.rawContent || "", /isAllowedLocalOrigin/);
    assert.equal(existsSync(path.join(tmpRoot, "projects", slug, "brief.json")), false, "Technical consult must not generate fake creative briefs");
  } finally {
    client.disconnectEvents();
    await engine.close();
    await new Promise((r) => brainMock.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Background media ingest runs automatically on upload and middleman chat bank + living memory drive multi-turn pivots", async (t) => {
  const ffmpeg = findBinary(["ffmpeg", "ffmpeg.exe"]);
  if (!ffmpeg) {
    t.skip("ffmpeg binary required for background ingest integration test");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "coedit-ingest-bank-"));
  mkdirSync(path.join(tmpRoot, ".coedit"), { recursive: true });
  mkdirSync(path.join(tmpRoot, "projects"), { recursive: true });

  const sampleMp4 = path.join(tmpRoot, "sample_clip.mp4");
  execFileSync(ffmpeg, [
    "-y",
    "-f", "lavfi", "-i", "color=c=steelblue:s=640x360:d=1.2:r=24",
    "-f", "lavfi", "-i", "sine=frequency=520:duration=1.2:sample_rate=48000",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest",
    sampleMp4,
  ]);

  const capturedChatPrompts = [];
  const capturedCliPrompts = [];
  const fakeCliSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      return true;
    };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\n")) {
        const line = buf.trim();
        buf = "";
        capturedCliPrompts.push(line);
        process.nextTick(() => {
          child.stdout.write(
            JSON.stringify({
              event: "result",
              result: {
                status: "SUCCESS",
                response: "Recommend 3-beat animated callouts synced to sample_clip_audio.m4a with warm-gold palette and clean bottom safe margins.",
                conversation_id: "design-conv-1",
              },
            }) + "\n"
          );
        });
      }
    });
    return child;
  };

  const brainMock = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      let bodyStr = "";
      for await (const c of req) bodyStr += c;
      const body = JSON.parse(bodyStr || "{}");
      const sys = String(body.messages?.[0]?.content || "");
      const usr = String(body.messages?.[body.messages.length - 1]?.content || "");

      let content = "";
      if (sys.includes("<task:converse_classify>")) {
        const latest = usr.split("Latest user message:").pop() || usr;
        if (latest.includes("how should we pace")) {
          content = JSON.stringify({ mode: "consult_agent", needs_agent: true });
        } else if (latest.includes("build a 9:16")) {
          content = JSON.stringify({ mode: "creative", needs_agent: false });
        } else {
          content = JSON.stringify({ mode: "chat", needs_agent: false });
        }
      } else if (sys.includes("You are CoEdit AI — CoEdit Studio's warm, helpful AI middleman.")) {
        capturedChatPrompts.push({ sys, usr });
        if (usr.includes("warm gold")) {
          content = "Got it — switched to Warm Gold with captions off. Want to adjust anything else before planning?";
        } else {
          content = "Try chapter_reel_9x16 in Warm Gold or launch_card_9x16 in Kinetic Dark depending on the vibe.";
        }
      } else if (sys.includes("relaying a technical answer")) {
        content =
          "Checked with your agent: aim for 3 tight beat-synced chapters over sample_clip_audio.m4a using Warm Gold accents.";
      } else if (usr.startsWith("<task:plan>")) {
        content = JSON.stringify({
          title: "Warm Gold Beat Reel",
          hook: "Sharp launch reveal",
          summary: "9:16 warm gold reel with captions removed.",
          script: ["Cut 1 on beat", "Chapter callout", "Closing card"],
          steps: ["Render preview", "Vision QA"],
          route: "cli_agent",
        });
      } else if (usr.startsWith("<task:route>")) {
        content = JSON.stringify({
          action: "dispatch_agent",
          workflow: "video_edit",
          skills: ["coedit-media-ffmpeg", "coedit-visual-qa"],
          tools: ["auto_cut_to_beats", "inspect_video_qc"],
          clarify_question: null,
          choices: [],
          card: null,
          template_id: "chapter_reel_9x16",
          preset_id: "warm-gold",
          agent_brief: "Build a 9:16 Warm Gold reel without subtitles using extracted clip audio.",
        });
      } else {
        content = JSON.stringify({ ok: true });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => brainMock.listen(0, "127.0.0.1", r));

  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    spawnFn: fakeCliSpawn,
    mockBrainUrl: `http://127.0.0.1:${brainMock.address().port}`,
  });
  const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
  const events = [];
  client.onAny((ev) => events.push(ev));
  const wsOpen = new Promise((r) => client.on("ws.open", r));
  client.connectEvents();
  await wsOpen;

  try {
    const chatBank = brainSvc.loadChatBank(process.cwd());
    assert.ok(Array.isArray(chatBank?.categories?.pivot_acknowledged));
    assert.ok(collectStudioPackEntries(process.cwd()).some((e) => e.relPath === "presets/chat_bank.json"));

    const created = await client.createProject({ prompt: "Launch promo" });
    const slug = created.project.slug;

    const form = new FormData();
    form.append("file", new Blob([readFileSync(sampleMp4)], { type: "video/mp4" }), "sample_clip.mp4");
    const upRes = await fetch(`${engine.url}/api/projects/${slug}/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}` },
      body: form,
    });
    assert.equal(upRes.status, 200);

    // Wait for background ingest to finish populating media_manifest.json
    let manifestDoc = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const mRes = await client.getMediaManifest(slug);
      if (mRes?.manifest?.status === "ready" && mRes.manifest.items?.length === 1) {
        manifestDoc = mRes.manifest;
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(manifestDoc, "Background ingest should populate media_manifest.json");
    const item = manifestDoc.items[0];
    assert.equal(item.audioPath, "working/ingest/sample_clip_audio.m4a");
    assert.equal(item.waveformPng, "working/ingest/sample_clip_waveform.png");
    assert.equal(item.cutsPng, "working/ingest/sample_clip_cuts.png");
    assert.equal(existsSync(path.join(tmpRoot, "projects", slug, item.audioPath)), true);
    assert.equal(existsSync(path.join(tmpRoot, "projects", slug, item.waveformPng)), true);
    assert.equal(existsSync(path.join(tmpRoot, "projects", slug, item.cutsPng)), true);
    assert.equal(item.proxyStatus, "skipped_small");
    assert.ok(["ready", "not_installed", "silent"].includes(item.captionsStatus));

    // 0. Attachments-only drop routes through Brain ingest summary without 400 or CLI tokens
    const t0 = await client.sendBrainTurn(slug, {
      prompt: "",
      attachments: [{ name: "sample_clip.mp4", kind: "video" }],
    });
    assert.equal(t0.ok, true);
    assert.equal(t0.mode, "chat");
    assert.equal(capturedCliPrompts.length, 0);

    // 1. Style/template chat keeps exploring using curated bank + ingested facts + 0 CLI calls
    const t1 = await client.sendBrainTurn(slug, { prompt: "what styles or templates do we have?" });
    assert.equal(t1.mode, "chat");
    assert.equal(capturedCliPrompts.length, 0);
    assert.ok(capturedChatPrompts.some((p) => p.sys.includes("Reply Bank Starters") && p.sys.includes("sample_clip.mp4")));

    // 2. Mid-chat pivot updates living brain_state.json preferences smoothly without premature form cards
    const t2 = await client.sendBrainTurn(slug, { prompt: "actually switch to warm gold and remove captions" });
    assert.equal(t2.mode, "chat");
    assert.equal(t2.preferences?.presetId, "warm-gold");
    assert.equal(t2.preferences?.captionsKeep, false);
    const bs = readBrainStateCard(tmpRoot, slug);
    assert.equal(bs.locked_preferences?.mood, "warm-gold");
    assert.equal(bs.locked_preferences?.captionsKeep, false);

    // 3. Deep design question escalates to CLI agent with working/ingest summary + living prefs
    const t3 = await client.sendBrainTurn(slug, {
      prompt: "how should we pace animated callouts and beat cuts for our launch story?",
    });
    assert.equal(t3.mode, "consult_agent");
    const waitConsult = Date.now() + 5000;
    while (!events.some((e) => e.event === "agent.result" && e.data?.slug === slug) && Date.now() < waitConsult) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(capturedCliPrompts.length, 1);
    assert.match(capturedCliPrompts[0], /sample_clip_audio\.m4a/);
    assert.match(capturedCliPrompts[0], /warm-gold/);

    // 4. Ready to plan carries living preferences forward into intake & execution packet
    const t4 = await client.sendBrainTurn(slug, { prompt: "let's build a 9:16 launch reel now", fromFreshTurn: true });
    assert.equal(t4.mode, "plan");
    assert.equal(t4.intake?.answers?.mood, "warm-gold");
    assert.equal(t4.intake?.answers?.captionsKeep, false);

    const pktRes = await fetch(`${engine.url}/api/projects/${slug}/packet`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(pktRes.ok, true);
    assert.equal(pktRes.packet.preprocessedMedia.length, 1);
    assert.equal(pktRes.packet.brief.presetId, "warm-gold");
    assert.equal(pktRes.packet.brief.captionsKeep, false);
  } finally {
    client.disconnectEvents();
    await engine.close();
    await new Promise((r) => brainMock.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Chat truth guard blocks unrendered lies, local slot drift stays grounded, and clip trim gets direct reframe recipe", async (t) => {
  const ffmpeg = findBinary(["ffmpeg", "ffmpeg.exe"]);
  if (!ffmpeg) {
    t.skip("ffmpeg binary required for clip trim intake regression test");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "coedit-truth-reframe-"));
  mkdirSync(path.join(tmpRoot, ".coedit"), { recursive: true });
  mkdirSync(path.join(tmpRoot, "projects"), { recursive: true });

  const sampleMp4 = path.join(tmpRoot, "demo_clip.mp4");
  execFileSync(ffmpeg, [
    "-y",
    "-f", "lavfi", "-i", "color=c=navy:s=640x360:d=2.0:r=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2.0:sample_rate=48000",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest",
    sampleMp4,
  ]);

  const fakeLlm = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      let bodyStr = "";
      for await (const c of req) bodyStr += c;
      const body = JSON.parse(bodyStr || "{}");
      const sys = String(body.messages?.[0]?.content || "");
      const usr = String(body.messages?.[body.messages.length - 1]?.content || "");
      let content = "";
      if (sys.includes("<task:converse_classify>")) {
        const latest = usr.split("Latest user message:").pop() || usr;
        content = JSON.stringify({
          mode: /trim this clip|stickman story/i.test(latest) ? "creative" : "chat",
          needs_agent: false,
        });
      } else if (sys.includes("You are CoEdit AI — CoEdit Studio's warm, helpful AI middleman.")) {
        // Simulated 0.5B hallucinated build/render leak on empty-prompt attachment upload
        content = "Great — composed and encoded the 540x960 draft for outputs/demo-final.mp4 at 24fps.";
      } else if (usr.startsWith("<task:route>")) {
        if (/trim/i.test(usr)) {
          content = JSON.stringify({
            action: "dispatch_agent",
            workflow: "video_edit",
            skills: ["coedit-media-ffmpeg"],
            tools: ["trim_concat_and_reframe"],
            clarify_question: null,
            choices: [],
            card: null,
            template_id: null,
            preset_id: null,
            agent_brief: "Trim uploaded clip to 1s 9:16 vertical.",
          });
        } else {
          content = JSON.stringify({
            action: "dispatch_agent",
            workflow: "image_thumbnail",
            skills: ["coedit-image-design"],
            tools: ["create_thumbnail_or_poster"],
            clarify_question: null,
            choices: [],
            card: null,
            template_id: "youtube_banner_16x9",
            preset_id: null,
            agent_brief: "Stickman story short.",
          });
        }
      } else if (usr.startsWith("<task:plan>")) {
        if (/trim/i.test(usr)) {
          content = JSON.stringify({
            title: "1s TikTok Clip",
            summary: "Trim clip to 1s 9:16.",
            script: ["Trim start 0..1s"],
            steps: ["Reframe clip", "Inspect video QC"],
            route: "cli_agent",
            recipe: { kind: "reframe", aspect: "9:16" },
          });
        } else {
          content = JSON.stringify({
            title: "STICKY V2",
            summary: "Stickman Neon 3D Short",
            script: ["Opening hook"],
            steps: ["Render preview"],
            route: "cli_agent",
            recipe: {
              kind: "html_motion",
              templateId: "stickman_story_9x16",
              presetId: "stickman-neon-3d",
              slots: { headline: "STICKY V2", subheadline: "captions_only" },
            },
          });
        }
      } else {
        content = JSON.stringify({ ok: true });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => fakeLlm.listen(0, "127.0.0.1", r));

  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    mockBrainUrl: `http://127.0.0.1:${fakeLlm.address().port}`,
  });
  const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });

  try {
    // 1. Upload + empty prompt chat must suppress hallucinated outputs/ renders
    const p1 = await client.createProject({ prompt: "Clip test" });
    const slug = p1.project.slug;
    const form = new FormData();
    form.append("file", new Blob([readFileSync(sampleMp4)], { type: "video/mp4" }), "demo_clip.mp4");
    const up = await fetch(`${engine.url}/api/projects/${slug}/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}` },
      body: form,
    });
    assert.equal(up.status, 200);

    const chatRes = await client.sendBrainTurn(slug, {
      prompt: "",
      attachments: [{ name: "demo_clip.mp4", kind: "video" }],
    });
    assert.equal(chatRes.mode, "chat");
    assert.doesNotMatch(chatRes.message?.content || "", /composed and encoded|outputs\/|540x960|24fps/i);

    // 2. Trim request gets direct reframe recipe with targetLengthSec: 1
    const trimPlan = await client.sendBrainTurn(slug, {
      prompt: "Trim this clip to 1s 9:16 vertical for TikTok keep audio",
    });
    assert.equal(trimPlan.mode, "plan");
    assert.equal(trimPlan.plan?.route, "direct");
    assert.equal(trimPlan.plan?.recipe?.kind, "reframe");
    assert.equal(trimPlan.plan?.recipe?.targetLengthSec, 1);

    // 3. Stickman prompt keeps grounded slots (blocks STICKY V2 / 30-day transformation drift)
    const p2 = await client.createProject({ prompt: "Create a neon 3D stickman story Short about midnight coding" });
    const s2 = p2.project.slug;
    const stickPlan = await client.sendBrainTurn(s2, {
      prompt: "Create a neon 3D stickman story Short about midnight coding",
      fromFreshTurn: true,
    });
    assert.equal(stickPlan.mode, "plan");
    assert.equal(stickPlan.plan?.workflowId, "animation_edit");
    assert.equal(stickPlan.plan?.recipe?.kind, "html_motion");
    assert.equal(stickPlan.plan?.recipe?.templateId, "stickman_story_9x16");
    assert.notEqual(stickPlan.plan?.recipe?.slots?.headline, "STICKY V2");
    assert.notEqual(stickPlan.plan?.recipe?.slots?.subheadline, "captions_only");
    assert.deepEqual(stickPlan.plan?.toolCalls, []);
  } finally {
    client.disconnectEvents();
    await engine.close();
    await new Promise((r) => fakeLlm.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
