import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { CoEditClient } from "../packages/coedit-client/src/index.mjs";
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

  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    token: "brain2-test-token",
    spawnFn: fakeSpawn,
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
    await client.sendBrainTurn(slug, { prompt: "make a 9:16 tiktok edit for this", driver: "agy" });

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

    const r1 = await client.sendBrainTurn(s1, {
      prompt: "make something cool",
      fromFreshTurn: true,
    });
    assert.equal(r1.mode, "clarify");
    assert.equal(r1.message?.brainCard?.title, "Quick Creative Pick");
    assert.equal(r1.message?.brainCard?.fields?.length, 2);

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
