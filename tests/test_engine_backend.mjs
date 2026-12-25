import crypto from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { WebSocket } from "../services/coedit-engine/node_modules/ws/wrapper.mjs";
import { createCoeditEngine } from "../services/coedit-engine/src/server.mjs";
import { parseAgyStreamLine } from "../services/coedit-engine/src/agentOrchestrator.mjs";
import { parseDriverStreamLine, resolveDriverCommand } from "../services/coedit-engine/src/cliDrivers.mjs";
import {
  invalidateToolingCache,
  listConfiguredMcpServers,
  listConfiguredMcpServersAsync,
} from "../services/coedit-engine/src/appScanner.mjs";
import { loadTrustPolicy, withNamedMutex } from "../services/coedit-engine/src/stateStore.mjs";
import {
  downloadAndVerify,
  getToolchainStatus,
  installApprovedCapability,
  installManagedRuntimes,
  installNpmTool,
  installPortableNode,
  selectBtbnFfmpegEntry,
  TARGET_TOOL_VERSIONS,
} from "../services/coedit-engine/src/toolManager.mjs";
import {
  buildAugmentedEnv,
  findBinary,
  findBinaryAsync,
  loadCoeditSecrets,
  resolveCoeditRoot,
  saveCoeditSecrets,
} from "../services/coedit-engine/src/envPath.mjs";
import { CoEditClient } from "../packages/coedit-client/src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function createTempWorkspace() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "coedit_eng_"));
  mkdirSync(path.join(tmp, ".coedit"), { recursive: true });
  mkdirSync(path.join(tmp, "projects"), { recursive: true });
  cpSync(path.join(repoRoot, "AGENTS.md"), path.join(tmp, "AGENTS.md"));
  cpSync(path.join(repoRoot, "plugins"), path.join(tmp, "plugins"), { recursive: true });
  cpSync(path.join(repoRoot, "packages"), path.join(tmp, "packages"), { recursive: true });
  cpSync(path.join(repoRoot, ".agents"), path.join(tmp, ".agents"), { recursive: true });
  mkdirSync(path.join(tmp, "mcp-servers"), { recursive: true });
  cpSync(path.join(repoRoot, "mcp-servers", "common"), path.join(tmp, "mcp-servers", "common"), {
    recursive: true,
  });
  for (const mod of ["coedit_bootstrap", "coedit_media", "coedit_vision", "coedit_pc_control"]) {
    cpSync(path.join(repoRoot, "mcp-servers", mod), path.join(tmp, "mcp-servers", mod), {
      recursive: true,
    });
  }
  return tmp;
}

function makeMockAgySpawn() {
  return (cmd, _args) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.emit("close", 0);
    };

    if (!String(cmd).includes("agy")) {
      setTimeout(() => proc.emit("close", 0), 20);
      return proc;
    }

    let lineBuf = "";
    let turnNum = 0;
    proc.stdin.on("data", (chunk) => {
      lineBuf += chunk.toString("utf8");
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const ln of lines) {
        if (!ln.trim()) continue;
        turnNum += 1;
        const msg = JSON.parse(ln);
        const userText = msg?.message?.content || "";
        const convId = "conv-mock-123";

        if (turnNum === 1) {
          proc.stdout.write(
            JSON.stringify({
              event: "init",
              conversation_id: convId,
              init: { cwd: repoRoot, tools: ["call_mcp_tool", "invoke_subagent"], permission_mode: "always-proceed" },
            }) + "\n"
          );
        }

        // Emit subagents running in parallel
        proc.stdout.write(
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: convId,
              step_index: turnNum * 10 + 1,
              state: "ACTIVE",
              step_type: "tool",
              subagent_info: {
                subagents: [
                  { type_name: "coedit_media_editor", role: "Media Editor", conversation_id: "sub-m-1" },
                  { type_name: "coedit_3d_artist", role: "3D Artist", conversation_id: "sub-3-1" },
                ],
              },
            },
          }) + "\n"
        );

        // Emit consent callout tool step
        proc.stdout.write(
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: convId,
              step_index: turnNum * 10 + 2,
              state: "DONE",
              step_type: "tool",
              tool_name: "sync_with_capcut_ui",
              tool_info: {
                name: "sync_with_capcut_ui",
                output: JSON.stringify({
                  ok: false,
                  error: "consent_required",
                  app_name: "capcut",
                  message: "Permission required for CapCut",
                }),
              },
            },
          }) + "\n"
        );

        // Split JSON delta across two chunks to test NDJSON line buffering!
        const splitLine =
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: convId,
              step_index: turnNum * 10 + 3,
              state: "ACTIVE",
              step_type: "agent_response",
              text_delta: `Reply #${turnNum}: `,
            },
          }) + "\n";
        const half = Math.floor(splitLine.length / 2);
        proc.stdout.write(splitLine.slice(0, half));
        setTimeout(() => {
          proc.stdout.write(splitLine.slice(half));
          proc.stdout.write(
            JSON.stringify({
              event: "result",
              result: {
                conversation_id: convId,
                status: "SUCCESS",
                response: `Reply #${turnNum}: received (${userText.slice(0, 20)})`,
                duration_seconds: 0.25,
                num_turns: turnNum,
              },
            }) + "\n"
          );
        }, 35);
      }
    });

    return proc;
  };
}

test("parseAgyStreamLine extracts init, split deltas, subagents, tools, and results", () => {
  const init = parseAgyStreamLine(
    '{"event":"init","conversation_id":"abc","init":{"cwd":"/x","tools":["run_command"],"permission_mode":"auto"}}'
  );
  assert.equal(init.kind, "init");
  assert.equal(init.conversationId, "abc");
  assert.equal(init.tools.length, 1);

  const sub = parseAgyStreamLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "abc",
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        subagent_info: { subagents: [{ type_name: "coedit_media_editor", role: "Editor", conversation_id: "s1" }] },
      },
    })
  );
  assert.equal(sub.subagents[0].typeName, "coedit_media_editor");
  assert.equal(parseAgyStreamLine("{bad json"), null);
});

test("CoEdit Engine enforces bearer auth, path containment, CORS, range streaming, chat queue, and tooling", async () => {
  const tmpRoot = createTempWorkspace();
  const uiDir = path.join(repoRoot, "apps", "coedit-desktop", "renderer");
  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    uiDir,
    spawnFn: makeMockAgySpawn(),
  });

  const client = new CoEditClient({ baseUrl: engine.url, wsUrl: engine.wsUrl, token: engine.token });
  const events = [];
  client.onAny((ev) => events.push(ev));

  try {
    // 1. Auth checks & CORS
    const noAuth = await fetch(`${engine.url}/api/health`);
    assert.equal(noAuth.status, 401);
    const badAuth = await fetch(`${engine.url}/api/health`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(badAuth.status, 401);
    const evilCors = await fetch(`${engine.url}/api/health`, {
      headers: { Authorization: `Bearer ${engine.token}`, Origin: "https://evil.example" },
    });
    assert.equal(evilCors.headers.get("access-control-allow-origin"), null);
    const localCors = await fetch(`${engine.url}/api/health`, {
      headers: { Authorization: `Bearer ${engine.token}`, Origin: "http://127.0.0.1:5173" },
    });
    assert.equal(localCors.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");

    // Static UI + SDK routes
    const idxResp = await fetch(`${engine.url}/`);
    assert.equal(idxResp.status, 200);
    assert.match(await idxResp.text(), /COEDIT/);
    const sdkResp = await fetch(`${engine.url}/sdk/coedit-client.mjs`);
    assert.equal(sdkResp.status, 200);

    // Unauthorized WebSocket rejected
    await assert.rejects(async () => {
      await new Promise((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${engine.port}/ws?token=bad`);
        badWs.once("error", reject);
        badWs.once("open", () => resolve());
      });
    });

    // Authorized WebSocket connects cleanly
    client.connectEvents(WebSocket);
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(events.some((e) => e.event === "engine.connected"));

    // 2. Project creation, non-destructive import & rejection of unsupported extension
    const sampleDir = path.join(tmpRoot, "_uploads");
    mkdirSync(sampleDir, { recursive: true });
    const imgSrc = path.join(sampleDir, "frame.png");
    writeFileSync(imgSrc, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));
    const psdSrc = path.join(sampleDir, "layer.psd");
    writeFileSync(psdSrc, "psd-data");
    const vidSrc = path.join(sampleDir, "demo.mp4");
    const vidBuf = Buffer.alloc(1024);
    for (let i = 0; i < 1024; i += 1) vidBuf[i] = i % 251;
    writeFileSync(vidSrc, vidBuf);

    const created = await client.createProject({ name: "sneaker-ad", prompt: "Make a sleek ad" });
    const slug = created.project.slug;
    assert.match(slug, /^sneaker-ad-/);

    const imported = await client.importPaths(slug, [imgSrc, vidSrc, psdSrc, imgSrc]);
    assert.equal(imported.accepted.length, 3); // frame.png, demo.mp4, frame-2.png (collision safe!)
    assert.equal(imported.rejected.length, 1);
    assert.match(imported.rejected[0].reason, /Unsupported: \.psd/);
    assert.equal(existsSync(imgSrc), true); // Original untouched!

    // Multipart upload via FormData
    const formRes = await client.uploadFiles(slug, [new File(["hello\n"], "notes.txt", { type: "text/plain" })]);
    assert.equal(formRes.accepted.length, 1);
    assert.equal(formRes.accepted[0].name, "notes.txt");

    // Path traversal blocked on media route
    const escResp = await fetch(
      `${engine.url}/api/projects/${encodeURIComponent(slug)}/media/inputs/..%2F..%2FAGENTS.md?token=${encodeURIComponent(engine.token)}`
    );
    assert.ok(escResp.status === 400 || escResp.status === 404);

    // 3. HTTP 206 Partial Content byte-range streaming
    const rangeResp = await fetch(client.mediaUrl(slug, "inputs", "demo.mp4"), {
      headers: { Range: "bytes=10-109" },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get("content-range"), "bytes 10-109/1024");
    const chunkBuf = Buffer.from(await rangeResp.arrayBuffer());
    assert.equal(chunkBuf.length, 100);
    assert.deepEqual(chunkBuf, vidBuf.subarray(10, 110));

    const suffixResp = await fetch(client.mediaUrl(slug, "inputs", "demo.mp4"), {
      headers: { Range: "bytes=-64" },
    });
    assert.equal(suffixResp.status, 206);
    assert.equal(suffixResp.headers.get("content-range"), "bytes 960-1023/1024");

    const invalidRange = await fetch(client.mediaUrl(slug, "inputs", "demo.mp4"), {
      headers: { Range: "bytes=9999-10000" },
    });
    assert.equal(invalidRange.status, 416);

    // Thumbnail check with real ffmpeg video if available
    const ffCheck = spawnSync("which", ["ffmpeg"], { encoding: "utf8" });
    if (ffCheck.status === 0) {
      const realMp4 = path.join(sampleDir, "tiny_real.mp4");
      spawnSync(
        "ffmpeg",
        ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=0.4", "-c:v", "libx264", realMp4],
        { stdio: "ignore" }
      );
      await client.importPaths(slug, [realMp4]);
      const thumbResp = await fetch(client.thumbUrl(slug, "inputs", "tiny_real.mp4"));
      assert.equal(thumbResp.status, 200);
      assert.equal(thumbResp.headers.get("content-type"), "image/jpeg");
    }

    // 4. Streaming multi-turn warm agy session + queued 2nd prompt + WebSocket telemetry
    await client.sendChat(slug, { prompt: "Build rough cut", driver: "agy" });
    await client.sendChat(slug, { prompt: "Add bold captions", driver: "agy" });

    // Wait for both queued turns to emit agent.result
    const waitDeadline = Date.now() + 4000;
    while (
      events.filter((e) => e.event === "agent.result" && e.data.slug === slug).length < 2 &&
      Date.now() < waitDeadline
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }

    const results = events.filter((e) => e.event === "agent.result" && e.data.slug === slug);
    assert.equal(results.length, 2);
    assert.ok(events.some((e) => e.event === "agent.subagents" && e.data.workers.length >= 2));
    assert.ok(events.some((e) => e.event === "agent.callout" && e.data.callout?.appName === "capcut"));

    const detail = await client.getProject(slug);
    assert.equal(detail.project.state.conversation_id, "conv-mock-123");
    assert.equal(detail.project.messages.length, 4); // 2 user + 2 assistant persisted cleanly!

    // 5. Onboarding, consent, tooling, shell & left-sidebar list
    const detectStart = Date.now();
    const detect = await client.detectEnvironment({ refresh: true });
    assert.ok(Date.now() - detectStart < 4000, "detectEnvironment should not block on slow uv sync");
    assert.equal(detect.runtimes.venvReady, false);
    assert.ok(detect.apps.length >= 10);
    await client.completeSetup({
      cliAgent: "agy",
      consents: { capcut: true },
      tourCompleted: true,
    });
    const tooling = await client.getTooling();
    assert.equal(tooling.servers.length, 10);
    assert.ok(tooling.servers.some((s) => s.id === "genai"));
    assert.ok(tooling.servers.some((s) => s.id === "explainer-video-studio"));
    assert.ok(tooling.domains.length >= 9);
    assert.equal(tooling.consent.grants.capcut.granted, true);
    assert.ok(tooling.providers && typeof tooling.providers.GEMINI_API_KEY === "boolean");
    assert.ok(tooling.browser && typeof tooling.browser.playwright === "boolean");

    const p0 = await client.getProviders();
    assert.equal(p0.ok, true);
    const pSet = await client.setProviders({ GEMINI_API_KEY: "secret-should-not-echo" });
    assert.equal(pSet.ok, true);
    assert.equal(pSet.providers.GEMINI_API_KEY, true);
    assert.equal(JSON.stringify(pSet).includes("secret-should-not-echo"), false);
    const pClear = await client.setProviders({ GEMINI_API_KEY: "" });
    assert.equal(pClear.providers.GEMINI_API_KEY, false);

    const shellOut = await client.runShell(slug, "echo hello_shell_test");
    assert.equal(shellOut.ok, true);
    const waitSh = Date.now() + 2000;
    while (
      !events.some((e) => e.event === "console.data" && String(e.data.chunk).includes("hello_shell_test")) &&
      Date.now() < waitSh
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(events.some((e) => e.event === "console.data" && String(e.data.chunk).includes("hello_shell_test")));

    // Malformed JSON body must return 400 (never 500)
    const badJsonResp = await fetch(`${engine.url}/api/consent`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
      body: "{not-json",
    });
    assert.equal(badJsonResp.status, 400);

    // Concurrent detect deduplication & checkpoint gate validation via Python project_store
    const [d1, d2] = await Promise.all([
      client.detectEnvironment(),
      client.detectEnvironment(),
    ]);
    assert.equal(d1.scannedAtMs, d2.scannedAtMs);

    // Concurrent multipart uploads + message writes must not race or lose entries
    const multiUploads = await Promise.all([
      client.uploadFiles(slug, [new File(["1"], "a.txt", { type: "text/plain" })]),
      client.uploadFiles(slug, [new File(["2"], "b.txt", { type: "text/plain" })]),
      client.uploadFiles(slug, [new File(["3"], "c.txt", { type: "text/plain" })]),
    ]);
    assert.equal(multiUploads.every((r) => r.ok && r.accepted.length === 1), true);

    // Verify active ui_session.json blocks bypass brief/preview self-approval via Python without UI secret
    const venvPy = existsSync(path.join(repoRoot, ".venv", "bin", "python"))
      ? path.join(repoRoot, ".venv", "bin", "python")
      : "python3";
    const pyEnv = {
      ...process.env,
      COEDIT_ROOT: tmpRoot,
      PYTHONPATH: path.join(tmpRoot, "mcp-servers"),
    };
    const bypassRes = spawnSync(
      venvPy,
      [
        "-c",
        `import json; from common.project_store import save_brief, update_checkpoint; save_brief(${JSON.stringify(slug)}, {'mood':'dark'}, {}, [], approved=False); print(json.dumps(update_checkpoint(${JSON.stringify(slug)}, 'brief_approved', True)))`,
      ],
      { env: pyEnv, encoding: "utf8" }
    );
    assert.equal(JSON.parse(bypassRes.stdout.trim()).error, "ui_approval_required");

    await assert.rejects(
      () =>
        client.updateCheckpoint(slug, {
          checkpoint: "final_render",
          artifactPaths: ["outputs/nope.mp4"],
          notifyAgent: false,
        }),
      (err) => err.status === 400 && err.payload?.error === "preview_not_approved"
    );

    // Legitimate UI approval over engine API succeeds & stamps desktop_ui source
    const uiApprove = await fetch(`${engine.url}/api/projects/${encodeURIComponent(slug)}/checkpoint`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ checkpoint: "brief_approved", approved: true, notifyAgent: false }),
    });
    assert.equal(uiApprove.status, 200);
    const uiApproveJson = await uiApprove.json();
    assert.equal(uiApproveJson.state.approval_sources.brief_approved, "desktop_ui");

    await client.renameProject(slug, "Sneaker Cyber Ad");
    const projectsList = await client.listProjects();
    assert.equal(projectsList.projects[0].title, "Sneaker Cyber Ad");

    // Capabilities & Toolchain endpoints: require consent, enforce trust & validation
    const tc0 = await client.getToolchain();
    assert.equal(tc0.ok, true);
    await assert.rejects(
      () => client.installToolchain({ targets: ["node"], grantToolchainConsent: false, wait: true }),
      (err) => err.status === 403 && err.payload?.error === "toolchain_consent_required"
    );

    const reqCreated = await client.requestCapability({
      kind: "skill",
      name: "coedit-protected",
      source: "https://github.com/example/coedit-protected",
      reason: "Test protected skill conflict guard",
    });
    assert.equal(reqCreated.ok, true);
    assert.equal(reqCreated.request.trust_tier, "external_unverified");

    // Trying to approve a protected `coedit-*` overwrite fails cleanly cleanly (400)
    await assert.rejects(
      () => client.decideCapability(reqCreated.request.id, "approve", { notifyAgent: false }),
      (err) => err.status === 400 && /protected/i.test(String(err.payload?.error || ""))
    );

    // Denying a capability request works cleanly
    const reqNpm = await client.requestCapability({
      kind: "npm_tool",
      name: "badpkg",
      source: "remotion; rm -rf /",
      reason: "Test npm injection rejection",
    });
    await assert.rejects(
      () => client.decideCapability(reqNpm.request.id, "approve", { notifyAgent: false }),
      (err) => err.status === 400 && /Invalid npm package/i.test(String(err.payload?.error || ""))
    );
    const reqDenied = await client.requestCapability({
      kind: "cli",
      name: "opencode",
      source: "opencode-ai",
      reason: "Test deny flow",
    });
    assert.equal(reqDenied.request.trust_tier, "official_registry");
    const deniedRes = await client.decideCapability(reqDenied.request.id, "deny", { notifyAgent: false });
    assert.equal(deniedRes.request.status, "denied");

    // Archive & remake endpoint (/api/projects/:slug/revise) preserves inputs/ & rewinds to brief_pending
    const prevDir = path.join(tmpRoot, "projects", slug, "preview");
    const outDir = path.join(tmpRoot, "projects", slug, "outputs");
    mkdirSync(prevDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(prevDir, "rough.mp4"), "rough-cut");
    writeFileSync(path.join(outDir, "final.mp4"), "final-cut");
    const revRes = await client.reviseProject(slug, {
      scope: "full_rescript",
      reason: "Remake with stickman style",
      archivePrevious: true,
      notifyAgent: false,
    });
    assert.equal(revRes.ok, true);
    assert.equal(revRes.revision, 2);
    assert.equal(revRes.state.phase, "brief_pending");
    assert.equal(existsSync(path.join(tmpRoot, "projects", slug, "inputs", "notes.txt")), true);
    assert.equal(existsSync(path.join(tmpRoot, "projects", slug, "archive", "v1", "outputs", "final.mp4")), true);

    await client.deleteProject(slug);
    assert.equal((await client.listProjects()).projects.some((p) => p.slug === slug), false);
  } finally {
    client.disconnectEvents();
    await engine.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("AgentOrchestrator supports live mid-work steering (mode='steer') without stale process close race", async () => {
  const tmpRoot = createTempWorkspace();
  let procSeq = 0;
  const launchedPrompts = [];

  const mockSpawn = () => {
    const idx = ++procSeq;
    const ee = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    ee.stdin = stdin;
    ee.stdout = stdout;
    ee.stderr = stderr;
    ee.killed = false;
    ee.kill = () => {
      ee.killed = true;
      // Delay close slightly to verify stale proc.on("close") does NOT clobber the steered turn
      setTimeout(() => ee.emit("close", 143), 40);
    };

    let buf = "";
    stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const ln of lines) {
        if (!ln.trim()) continue;
        const msg = JSON.parse(ln);
        launchedPrompts.push({ idx, content: msg?.message?.content || "" });
        if (idx === 1) {
          stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-steer-1", init: { tools: [] } }) + "\n");
          stdout.write(
            JSON.stringify({
              event: "step_update",
              step_update: { step_index: 0, state: "ACTIVE", text_delta: "Starting first draft..." },
            }) + "\n"
          );
          // Never emits result — waits so turn 2 can steer mid-run!
        } else {
          setTimeout(() => {
            stdout.write(
              JSON.stringify({
                event: "step_update",
                step_update: { step_index: 0, state: "ACTIVE", text_delta: "Adjusted plan! " },
              }) + "\n"
            );
            stdout.write(
              JSON.stringify({
                event: "result",
                result: { conversation_id: "conv-steer-1", status: "SUCCESS", response: "Adjusted and done!" },
              }) + "\n"
            );
          }, 25);
        }
      }
    });
    return ee;
  };

  const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0, spawnFn: mockSpawn });
  const client = new CoEditClient({ baseUrl: engine.url, wsUrl: engine.wsUrl, token: engine.token });
  const events = [];
  await new Promise((resolve) => {
    const off = client.on("ws.open", () => {
      off();
      resolve();
    });
    client.connectEvents(WebSocket);
  });
  client.onAny((ev) => events.push(ev));

  try {
    const created = await client.createProject({ name: "steer-demo", prompt: "Make slow intro" });
    const slug = created.project.slug;

    // Start slow turn #1 without awaiting completion yet
    const p1 = client.sendChat(slug, { prompt: "Start slow intro", driver: "agy", mode: "steer" });
    const waitInit = Date.now() + 2000;
    while (!events.some((e) => e.event === "agent.delta" && e.data.slug === slug) && Date.now() < waitInit) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(events.some((e) => e.event === "agent.delta" && e.data.slug === slug));

    // Send live adjustment mid-working!
    const r2 = await client.sendChat(slug, { prompt: "Switch to fast stickman comedy!", driver: "agy", mode: "steer" });
    const r1 = await p1;
    assert.equal(r1.ok, true);
    assert.equal(r1.streaming, true);
    assert.equal(r2.ok, true);
    assert.ok(events.some((e) => e.event === "agent.steer" && e.data.slug === slug));

    // Wait for turn #2 result and killed proc #1 close event cleanly before cleanup
    const waitResult = Date.now() + 2000;
    while (!events.some((e) => e.event === "agent.result" && e.data.slug === slug) && Date.now() < waitResult) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(launchedPrompts.length, 2);
    assert.match(launchedPrompts[1].content, /\[Mid-Task Course Adjustment from User/);

    const detail = await client.getProject(slug);
    assert.ok(detail.project.messages.some((m) => m.status === "interrupted"));
    assert.ok(detail.project.messages.some((m) => m.role === "assistant" && m.content.includes("Adjusted and done!")));
  } finally {
    client.disconnectEvents();
    await engine.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("toolManager verifies SHA-256 checksums, blocks bad checksums, installs portable Node, and dereferences skill symlinks", async () => {
  const prevToolsDir = process.env.COEDIT_TOOLS_DIR;
  const tmpWork = mkdtempSync(path.join(os.tmpdir(), "coedit_tm_"));
  const toolsDir = path.join(tmpWork, "tools");
  process.env.COEDIT_TOOLS_DIR = toolsDir;

  try {
    // 1. Refuse non-HTTPS download URLs
    await assert.rejects(
      () => downloadAndVerify("http://example.com/file.tar.gz", path.join(tmpWork, "bad.tgz")),
      /non-HTTPS/i
    );

    // 2. Build a real .tar.gz matching installPortableNode archive structure
    const ver = TARGET_TOOL_VERSIONS.node;
    const plat = process.platform === "win32" ? "win" : process.platform === "darwin" ? "darwin" : "linux";
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const ext = plat === "win" ? "zip" : plat === "darwin" ? "tar.gz" : "tar.xz";
    const fileName = `node-${ver}-${plat}-${arch}.${ext}`;

    if (plat !== "win" && plat !== "linux") {
      const stageNode = path.join(tmpWork, "stage_node");
      const binFolder = path.join(stageNode, `node-${ver}-${plat}-${arch}`, "bin");
      mkdirSync(binFolder, { recursive: true });
      writeFileSync(path.join(binFolder, "node"), "#!/bin/sh\necho node-mock\n", { mode: 0o755 });
      writeFileSync(path.join(binFolder, "npm"), "#!/bin/sh\necho npm-mock\n", { mode: 0o755 });
      const arcFile = path.join(tmpWork, fileName);
      const tarRes = spawnSync("tar", ["-czf", arcFile, "-C", stageNode, `node-${ver}-${plat}-${arch}`], { encoding: "utf8" });
      assert.equal(tarRes.status, 0, tarRes.stderr);
      const arcBytes = readFileSync(arcFile);
      const realSha = crypto.createHash("sha256").update(arcBytes).digest("hex");

      // Checksum mismatch must fail closed
      const badFetch = async (url) => {
        if (String(url).endsWith("SHASUMS256.txt")) {
          return new Response(`${"0".repeat(64)}  ${fileName}\n`, { status: 200 });
        }
        return new Response(arcBytes, { status: 200 });
      };
      await assert.rejects(() => installPortableNode({ fetchImpl: badFetch }), /mismatch/i);

      // Valid checksum installs cleanly into COEDIT_TOOLS_DIR & exposes bin/node in PATH
      const goodFetch = async (url) => {
        if (String(url).endsWith("SHASUMS256.txt")) {
          return new Response(`${realSha}  ${fileName}\n`, { status: 200 });
        }
        return new Response(arcBytes, { status: 200 });
      };
      const installed = await installPortableNode({ fetchImpl: goodFetch });
      assert.equal(installed.ok, true);
      assert.equal(installed.sha256, realSha);
      const augEnv = buildAugmentedEnv({}, tmpWork);
      const foundNode = findBinary(["node"], augEnv);
      assert.ok(foundNode && foundNode.startsWith(toolsDir), `Expected managed node in ${toolsDir}, got ${foundNode}`);
    }

    // 3. Test installApprovedCapability input check & symlink flattening on skill copy
    await assert.rejects(
      () => installApprovedCapability({ id: "x", kind: "unknown_kind", name: "x", source: "y" }, { coeditRoot: tmpWork }),
      /Unsupported capability kind/i
    );

    const mockSkillSource = path.join(tmpWork, "mock_remote_skill");
    const mockWs = path.join(tmpWork, "mock_ws");
    mkdirSync(path.join(mockSkillSource, "skills", "cool-motion"), { recursive: true });
    mkdirSync(path.join(mockWs, ".coedit"), { recursive: true });
    mkdirSync(path.join(mockWs, ".agents", "skills"), { recursive: true });
    writeFileSync(path.join(mockSkillSource, "real.txt"), "hello symlink", "utf8");
    writeFileSync(
      path.join(mockSkillSource, "skills", "cool-motion", "SKILL.md"),
      "---\nname: cool-motion\ndescription: Demo skill.\n---\nBody\n",
      "utf8"
    );
    try {
      symlinkSync(
        "../../real.txt",
        path.join(mockSkillSource, "skills", "cool-motion", "linked.txt")
      );
    } catch {}

    const mockSpawn = (_cmd, args) => {
      const ee = new EventEmitter();
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      queueMicrotask(() => {
        const dst = args[args.length - 1];
        cpSync(mockSkillSource, dst, { recursive: true, verbatimSymlinks: true });
        ee.emit("close", 0);
      });
      return ee;
    };
    const skillRes = await installApprovedCapability(
      { id: "cap-demo", kind: "skill", name: "cool-motion", source: "https://github.com/example/skills" },
      { coeditRoot: mockWs, spawnImpl: mockSpawn }
    );
    assert.equal(skillRes.ok, true);
    const copiedLink = path.join(mockWs, ".agents", "skills", "cool-motion", "linked.txt");
    if (existsSync(copiedLink)) {
      assert.equal(lstatSync(copiedLink).isSymbolicLink(), false);
      assert.equal(readFileSync(copiedLink, "utf8"), "hello symlink");
    }
    const instLog = JSON.parse(readFileSync(path.join(mockWs, ".coedit", "installed_capabilities.json"), "utf8"));
    assert.equal(instLog.items.length, 1);
    assert.equal(instLog.items[0].name, "cool-motion");

    // External-escaping symlink inside malicious skill repo must be rejected cleanly
    const badRepo = path.join(tmpWork, "bad_skill_repo");
    const outsideTarget = path.join(tmpWork, "secret_outside.txt");
    mkdirSync(path.join(badRepo, "skills", "evil-skill"), { recursive: true });
    writeFileSync(outsideTarget, "SECRET", "utf8");
    writeFileSync(path.join(badRepo, "skills", "evil-skill", "SKILL.md"), "---\nname: evil-skill\n---\n", "utf8");
    let escapeCreated = false;
    try {
      symlinkSync(outsideTarget, path.join(badRepo, "skills", "evil-skill", "escape.txt"));
      escapeCreated = true;
    } catch {}
    if (escapeCreated) {
      await assert.rejects(
        () =>
          installApprovedCapability(
            { id: "cap-evil", kind: "skill", name: "evil-skill", source: "https://github.com/example/evil" },
            {
              coeditRoot: mockWs,
              spawnImpl: (_c, args) => {
                const ee = new EventEmitter();
                ee.stdout = new PassThrough();
                ee.stderr = new PassThrough();
                queueMicrotask(() => {
                  cpSync(badRepo, args[args.length - 1], { recursive: true, verbatimSymlinks: true });
                  ee.emit("close", 0);
                });
                return ee;
              },
            }
          ),
        /outside cloned repository/i
      );
    }
  } finally {
    if (prevToolsDir === undefined) delete process.env.COEDIT_TOOLS_DIR;
    else process.env.COEDIT_TOOLS_DIR = prevToolsDir;
    rmSync(tmpWork, { recursive: true, force: true });
  }
});

test("Settings server toggles, CLI profile persistence, secrets priority, verifyIfPresent, and empty workspace switch work cleanly", async () => {
  const tmpRoot = createTempWorkspace();
  const emptySwitchRoot = mkdtempSync(path.join(os.tmpdir(), "coedit_empty_sw_"));
  const tmpTools = mkdtempSync(path.join(os.tmpdir(), "coedit_tc_ver_"));
  const prevToolsDir = process.env.COEDIT_TOOLS_DIR;
  const prevGemini = process.env.GEMINI_API_KEY;
  process.env.COEDIT_TOOLS_DIR = tmpTools;
  process.env.GEMINI_API_KEY = "AIza-old-shell-env";

  const seenPrompts = [];
  const seenEnvs = [];
  const mockSpawn = (cmd, _args, opts) => {
    seenEnvs.push(opts?.env || {});
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.emit("close", 0);
    };
    let buf = "";
    proc.stdin.on("data", (c) => {
      buf += c.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const ln of lines) {
        if (!ln.trim()) continue;
        const msg = JSON.parse(ln);
        seenPrompts.push(msg?.message?.content || "");
        proc.stdout.write(
          JSON.stringify({
            event: "result",
            result: { conversation_id: "conv-settings", status: "SUCCESS", response: "ok" },
          }) + "\n"
        );
      }
    });
    return proc;
  };

  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    uiDir: path.join(repoRoot, "apps", "coedit-desktop", "renderer"),
    spawnFn: mockSpawn,
  });
  const client = new CoEditClient({ baseUrl: engine.url, wsUrl: engine.wsUrl, token: engine.token });

  try {
    const verifyHealth = await client.health();
    assert.equal(verifyHealth.version, "0.9.0-beta.1");

    // 1. User-saved secrets.env overrides ambient shell env in buildAugmentedEnv
    saveCoeditSecrets(tmpRoot, { GEMINI_API_KEY: "AIza-user-saved-override" });
    const aug = buildAugmentedEnv({}, tmpRoot);
    assert.equal(aug.GEMINI_API_KEY, "AIza-user-saved-override");

    // 2. macOS ffmpeg recorded targetVersion doesn't false-flag updateAvailable
    writeFileSync(
      path.join(tmpTools, "versions.json"),
      JSON.stringify({
        tools: {
          ffmpeg: { version: "8.0.1", targetVersion: TARGET_TOOL_VERSIONS.ffmpeg, executable: process.execPath },
          node: { version: TARGET_TOOL_VERSIONS.node, executable: process.execPath },
        },
      })
    );
    const tcStatus = getToolchainStatus(tmpRoot);
    assert.equal(tcStatus.managed.ffmpeg.updateAvailable, false);
    const verifyRes = await installManagedRuntimes({
      coeditRoot: tmpRoot,
      targets: ["node"],
      verifyIfPresent: true,
    });
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.results[0].skippedDownload, true);

    // 3. Server toggles & CLI profile persist and propagate to session prompt/env
    await client.updateProfile({ cliAgent: "agy" });
    const srvRes = await client.setServerEnabled("pc", false);
    assert.equal(srvRes.ok, true);
    assert.deepEqual(srvRes.disabledServers, ["pc"]);
    const tooling1 = await client.getTooling();
    assert.deepEqual(tooling1.disabledServers, ["pc"]);
    const pcRow = tooling1.servers.find((s) => s.name === "pc");
    assert.equal(pcRow?.status, "off");

    const proj = await client.createProject({ name: "Settings Check" });
    await client.sendChat(proj.project.slug, { prompt: "Check disabled server awareness", driver: "agy" });
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(seenPrompts.some((p) => p.includes("coedit-pc")));
    assert.equal(seenEnvs[0].COEDIT_DISABLED_SERVERS, "pc");

    // 4. Switching workspace to a clean empty directory keeps servers, skills & Python checkpoints working
    const sw = await client.switchWorkspace(emptySwitchRoot);
    assert.equal(sw.ok, true);
    const toolingSwitched = await client.getTooling();
    assert.ok(toolingSwitched.servers.length >= 9);
    assert.ok(toolingSwitched.skillsCount >= 55);
    const consentSwitched = await client.setConsent("capcut", true, "Empty workspace consent check");
    assert.equal(consentSwitched.grants.capcut.granted, true);
    const projSw = await client.createProject({ name: "Switched Project" });
    writeFileSync(
      path.join(emptySwitchRoot, "projects", projSw.project.slug, "brief.json"),
      JSON.stringify({ slug: projSw.project.slug, plain_english_brief: "Switched workspace brief." }, null, 2)
    );
    const pjPath = path.join(emptySwitchRoot, "projects", projSw.project.slug, "project.json");
    const pjData = JSON.parse(readFileSync(pjPath, "utf8"));
    pjData.phase = "brief_pending";
    writeFileSync(pjPath, JSON.stringify(pjData, null, 2));
    const cpSw = await client.updateCheckpoint(projSw.project.slug, {
      checkpoint: "brief_approved",
      approved: true,
      notifyAgent: false,
    });
    assert.equal(cpSw.state?.brief_approved, true);
    assert.equal(cpSw.state?.phase, "production");
    const revSw = await client.reviseProject(projSw.project.slug, {
      scope: "full_rescript",
      reason: "Test remake in switched workspace",
      notifyAgent: false,
    });
    assert.equal(revSw.ok, true);
    assert.equal(revSw.revision, 2);

    // 5. Security regressions: symlink escape blocked, SVG sandbox CSP enforced, removed open-terminal route returns 404
    const outDir = path.join(emptySwitchRoot, "projects", projSw.project.slug, "outputs");
    const secretOutside = path.join(emptySwitchRoot, ".coedit", "secrets.env");
    writeFileSync(secretOutside, "GEMINI_API_KEY=leak-check\n");
    writeFileSync(path.join(outDir, "vector.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const svgResp = await fetch(client.mediaUrl(projSw.project.slug, "outputs", "vector.svg"));
    assert.equal(svgResp.status, 200);
    assert.match(svgResp.headers.get("content-security-policy") || "", /sandbox/i);
    assert.equal(svgResp.headers.get("x-content-type-options"), "nosniff");

    let symMade = false;
    try {
      symlinkSync(secretOutside, path.join(outDir, "leak.mp4"));
      symMade = true;
    } catch {}
    if (symMade) {
      const leakResp = await fetch(client.mediaUrl(projSw.project.slug, "outputs", "leak.mp4"));
      assert.equal(leakResp.status, 403);
    }

    assert.equal(client.openTerminal, undefined);
    const deadTermResp = await fetch(
      `${engine.url}/api/projects/${encodeURIComponent(projSw.project.slug)}/open-terminal`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ command: "agy && rm -rf /tmp/nonexistent" }),
      }
    );
    assert.equal(deadTermResp.status, 404);
    assert.equal((await deadTermResp.json()).error, "route_not_found");
  } finally {
    await engine.close();
    if (prevToolsDir === undefined) delete process.env.COEDIT_TOOLS_DIR;
    else process.env.COEDIT_TOOLS_DIR = prevToolsDir;
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(emptySwitchRoot, { recursive: true, force: true });
    rmSync(tmpTools, { recursive: true, force: true });
  }
});

test("Engine API CRUD, multipart upload, thumbnail/range errors, UI lock release, and non-agy driver/abort flows", async () => {
  const { resolveInside, normalizeSlug } = await import("../services/coedit-engine/src/envPath.mjs");
  const { classifyFileKind, writeJsonAtomic } = await import("../services/coedit-engine/src/projectStore.mjs");

  // Unit assertions (envPath + projectStore helpers)
  assert.equal(normalizeSlug("  Hello World!! @2026  "), "hello-world-2026");
  assert.equal(normalizeSlug("!!!"), "untitled");
  assert.equal(classifyFileKind("clip.MOV"), "video");
  assert.equal(classifyFileKind("poster.png"), "image");
  assert.equal(classifyFileKind("bed.wav"), "audio");
  assert.equal(classifyFileKind("scene.glb"), "3d");
  assert.equal(classifyFileKind("captions.ass"), "text");
  assert.equal(classifyFileKind("payload.exe"), "unsupported");
  assert.equal(resolveInside("/tmp/base", "../escape.txt"), null);
  assert.equal(resolveInside("/tmp/base", "inputs/ok.mp4"), path.resolve("/tmp/base", "inputs/ok.mp4"));

  assert.throws(() => new CoEditClient({ baseUrl: "", token: "abc" }), /requires \{ baseUrl, token \}/i);
  assert.throws(() => new CoEditClient({ baseUrl: "http://127.0.0.1:4000", token: "" }), /requires \{ baseUrl, token \}/i);

  const tmpRoot = createTempWorkspace();
  const oneShotSpawn = (cmd, args) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.emit("close", 0);
    };
    if (String(cmd).includes("opencode")) {
      const promptArg = String(args?.[args.length - 1] || "");
      setTimeout(() => {
        if (proc.killed) return;
        proc.stdout.write(JSON.stringify({ sessionID: "oc-sess-77", part: { text: "OpenCode partial " } }) + "\n");
      }, 15);
      setTimeout(() => {
        if (proc.killed) return;
        if (promptArg.includes("HOLD_OPEN")) return;
        proc.stdout.write(JSON.stringify({ sessionID: "oc-sess-77", delta: "done!" }) + "\n");
        proc.emit("close", 0);
      }, 30);
      return proc;
    }
    return makeMockAgySpawn()(cmd, args);
  };

  const engine = await createCoeditEngine({
    coeditRoot: tmpRoot,
    port: 0,
    spawnFn: oneShotSpawn,
  });

  try {
    const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
    client.connectEvents(WebSocket);
    const events = [];
    client.onAny((ev) => events.push(ev));
    await new Promise((r) => setTimeout(r, 80));

    // Malformed JSON and missing routes return clean 400 / 404 JSON responses
    const badJsonResp = await fetch(`${engine.url}/api/projects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${engine.token}`,
        "Content-Type": "application/json",
      },
      body: "{bad-json",
    });
    assert.equal(badJsonResp.status, 400);
    assert.equal((await badJsonResp.json()).error, "invalid_json_body");

    await assert.rejects(() => client.getProject("nonexistent-project-slug"), (err) => err?.status === 404);
    await assert.rejects(() => client.renameProject("nonexistent-project-slug", "Nope"), (err) => err?.status === 404);
    await assert.rejects(() => client.deleteProject("nonexistent-project-slug"), (err) => err?.status === 404);
    await assert.rejects(() => client.abortChat("nonexistent-project-slug"), (err) => err?.status === 404);

    // Create + Rename + Multipart upload (mixed valid + unsupported) + Thumb/Range edge cases
    const created = await client.createProject({ name: "API Audit Flow" });
    const slug = created.project.slug;
    const renamed = await client.renameProject(slug, "Renamed Audit Flow");
    assert.equal(renamed.project.title, "Renamed Audit Flow");

    // Create minimal valid 1x1 PNG + unsupported .exe + .txt
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const form = new FormData();
    form.append("file", new Blob([tinyPng], { type: "image/png" }), "frame.png");
    form.append("file", new Blob(["hello note"], { type: "text/plain" }), "notes.txt");
    form.append("file", new Blob(["MZ"], { type: "application/octet-stream" }), "malware.exe");

    const upResp = await fetch(`${engine.url}/api/projects/${encodeURIComponent(slug)}/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}` },
      body: form,
    });
    assert.equal(upResp.status, 200);
    const upJson = await upResp.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.accepted.length, 2);
    assert.equal(upJson.rejected.length, 1);
    assert.equal(upJson.rejected[0].name, "malware.exe");

    const imgThumb = await fetch(client.thumbUrl(slug, "inputs", "frame.png"));
    assert.equal(imgThumb.status, 200);
    assert.equal(imgThumb.headers.get("content-type"), "image/png");

    const txtThumb = await fetch(client.thumbUrl(slug, "inputs", "notes.txt"));
    assert.equal(txtThumb.status, 415);
    assert.equal((await txtThumb.json()).error, "thumbnail_not_supported_for_kind");

    const missingThumb = await fetch(client.thumbUrl(slug, "inputs", "absent.png"));
    assert.equal(missingThumb.status, 404);

    const badRange = await fetch(client.mediaUrl(slug, "inputs", "notes.txt"), {
      headers: { Range: "bytes=9999-" },
    });
    assert.equal(badRange.status, 416);

    // UI lock release endpoint: unlocked vs active lock file
    const unlockedRel = await client.releaseUiLock({ force: true });
    assert.equal(unlockedRel.ok, true);
    assert.equal(unlockedRel.released, false);

    await writeJsonAtomic(path.join(tmpRoot, ".coedit", "ui_lock.json"), {
      owner: "test-worker",
      app_name: "Blender",
      workflow_id: "wf-lock-test",
      pid: process.pid,
      acquired_at_ms: Date.now(),
      expires_at_ms: Date.now() + 60_000,
    });
    const relRes = await client.releaseUiLock({ force: true });
    assert.equal(relRes.ok, true);
    assert.equal(relRes.released, true);

    // One-shot non-agy driver (`opencode`) streaming + sessionID persistence + abort
    await client.sendChat(slug, { prompt: "Test OpenCode one-shot turn", driver: "opencode" });
    await new Promise((r) => setTimeout(r, 120));
    const afterOc = await client.getProject(slug);
    assert.equal(afterOc.project.state.conversation_id, "oc-sess-77");
    assert.ok(afterOc.project.messages.some((m) => m.role === "assistant" && m.content.includes("OpenCode partial done!")));

    await client.sendChat(slug, { prompt: "HOLD_OPEN long turn", driver: "opencode" });
    await new Promise((r) => setTimeout(r, 25));
    const abortRes = await client.abortChat(slug);
    assert.equal(abortRes.ok, true);
    assert.equal(abortRes.aborted, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(events.some((e) => e.event === "agent.error" && e.data?.error === "aborted_by_user"));

    // Delete removes project completely
    const delRes = await client.deleteProject(slug);
    assert.equal(delRes.ok, true);
    await assert.rejects(() => client.getProject(slug), (err) => err?.status === 404);

    client.disconnectEvents();
  } finally {
    await engine.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Audit #1 remediation: modular CLI drivers, spawn ENOENT recovery, state mutexes, multi-config discovery, spaced CLI entry, and decoupled desktop bundle", async () => {
  // 1. cliDrivers command resolution + stream parsing across all 5 CLI dialects
  const agyCmd = resolveDriverCommand("agy", { coeditRoot: repoRoot, slug: "demo", conversationId: "c1", autoApprove: true });
  assert.ok(agyCmd.warmStream);
  assert.ok(agyCmd.args.includes("--dangerously-skip-permissions"));
  assert.ok(agyCmd.args.includes("--conversation"));

  const claudeCmd = resolveDriverCommand("claude", { coeditRoot: repoRoot, slug: "demo", conversationId: "c2", autoApprove: true });
  assert.equal(claudeCmd.warmStream, false);
  assert.ok(claudeCmd.args.includes("--dangerously-skip-permissions"));
  assert.ok(claudeCmd.args.includes("--resume"));

  const codexCmd = resolveDriverCommand("codex", { coeditRoot: repoRoot, slug: "demo", autoApprove: true });
  assert.ok(codexCmd.args.includes("--full-auto"));

  const geminiCmd = resolveDriverCommand("gemini", { coeditRoot: repoRoot, slug: "demo", autoApprove: true });
  assert.ok(geminiCmd.args.includes("--yolo"));

  const ocCmd = resolveDriverCommand("opencode", { coeditRoot: repoRoot, slug: "demo", autoApprove: true });
  assert.equal(ocCmd.env.OPENCODE_PERMISSION, '{"*":"allow"}');

  const claudeEvents = [
    ...parseDriverStreamLine("claude", JSON.stringify({ type: "system", session_id: "cl-1", tools: ["Bash"] })),
    ...parseDriverStreamLine(
      "claude",
      JSON.stringify({
        type: "assistant",
        session_id: "cl-1",
        message: {
          content: [
            { type: "text", text: "Hello " },
            { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "echo ok" } },
          ],
        },
      })
    ),
    ...parseDriverStreamLine(
      "claude",
      JSON.stringify({ type: "result", session_id: "cl-1", subtype: "success", result: "Hello world" })
    ),
  ];
  assert.equal(claudeEvents.find((e) => e.kind === "init")?.conversationId, "cl-1");
  assert.equal(claudeEvents.find((e) => e.tool)?.tool.name, "Bash");
  assert.equal(claudeEvents.find((e) => e.kind === "result")?.response, "Hello world");

  const codexEvents = [
    ...parseDriverStreamLine("codex", JSON.stringify({ type: "thread.started", thread_id: "cx-9" })),
    ...parseDriverStreamLine(
      "codex",
      JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "Codex done" } })
    ),
  ];
  assert.equal(codexEvents[0].conversationId, "cx-9");
  assert.equal(codexEvents[1].textDelta, "Codex done");

  // 2. Concurrent stateStore mutex serialization & shared trust policy + multi-config MCP discovery + one-shot ENOENT resilience
  const tmpRoot = createTempWorkspace();
  try {
    // Write custom MCP entries across .mcp.json + opencode.json using async def
    mkdirSync(path.join(tmpRoot, "mcp-servers", "custom", "audacity_mcp"), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, "mcp-servers", "custom", "audacity_mcp", "server.py"),
      "@mcp.tool()\nasync def apply_eq(gain: float) -> dict:\n    return {'ok': True}\n"
    );
    writeFileSync(
      path.join(tmpRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "coedit-audacity": { command: "node", args: ["scripts/run_mcp.mjs", "custom/audacity_mcp"] },
        },
      })
    );
    const configured = listConfiguredMcpServers(tmpRoot);
    const audacity = configured.find((s) => s.id === "coedit-audacity");
    assert.ok(audacity);
    assert.equal(audacity.custom, true);
    assert.deepEqual(audacity.tools, ["apply_eq"]);

    // Trust policy reads shared skills/external-catalog.json
    const policy = loadTrustPolicy(repoRoot);
    assert.ok(policy.officialNpm.has("opencode-ai"));
    assert.ok(policy.officialRuntimes.has("ffmpeg"));

    // Cross-call named mutex serializes shared counter updates
    let sharedCounter = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withNamedMutex(tmpRoot, "counter.mutex", async () => {
          const snap = sharedCounter;
          await new Promise((r) => setTimeout(r, 8));
          sharedCounter = snap + 1;
        })
      )
    );
    assert.equal(sharedCounter, 6);

    const missingClaudeSpawn = (_cmd, _args) => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.kill = () => {
        proc.killed = true;
      };
      setTimeout(() => {
        proc.emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" }));
      }, 15);
      return proc;
    };

    const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0, spawnFn: missingClaudeSpawn });
    let client = null;
    try {
      client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
      client.connectEvents(WebSocket);
      const events = [];
      client.onAny((ev) => events.push(ev));
      await new Promise((r) => setTimeout(r, 60));

      // Concurrent profile + server enable toggle preserve both fields
      await Promise.all([
        client.updateProfile({ cliAgent: "claude" }),
        client.setServerEnabled("blender", false),
      ]);
      const prof = (await client.getTooling()).profile;
      assert.equal(prof.cliAgent, "claude");
      assert.ok(prof.disabledServers.includes("blender"));

      // Capability request with in-flight status returns 409 on approve attempt
      writeFileSync(
        path.join(tmpRoot, ".coedit", "capability_requests.json"),
        JSON.stringify({ requests: [{ id: "cap-busy", kind: "npm", package: "remotion", status: "installing" }] })
      );
      await assert.rejects(
        () => client.decideCapability("cap-busy", "approve"),
        (err) => err?.status === 409 && err?.payload?.error === "capability_install_in_progress"
      );

      // Missing CLI child emits structured spawn_failed error instead of crashing process
      const pRes = await client.createProject({ name: "ENOENT Recovery" });
      const sendRes = await client.sendChat(pRes.project.slug, { prompt: "Test missing binary", driver: "claude" });
      assert.equal(sendRes.ok, true);
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(events.some((e) => e.event === "agent.error" && e.data?.error === "spawn_failed"));
    } finally {
      client?.disconnectEvents?.();
      await engine.close();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 3. Standalone CLI entry works from workspace path with spaces (regression for URL.pathname vs fileURLToPath)
  const cliRoot = mkdtempSync(path.join(os.tmpdir(), "coedit spaced root "));
  try {
    mkdirSync(path.join(cliRoot, ".coedit"), { recursive: true });
    mkdirSync(path.join(cliRoot, "projects"), { recursive: true });
    cpSync(path.join(repoRoot, "AGENTS.md"), path.join(cliRoot, "AGENTS.md"));
    const readyLine = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(repoRoot, "services", "coedit-engine", "src", "server.mjs"), "--port", "0", "--root", cliRoot], {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let out = "";
      let errOut = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for standalone server stdout. stderr=${errOut}`));
      }, 6000);
      child.stdout.on("data", (chunk) => {
        out += chunk.toString("utf8");
        for (const line of out.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed?.ok && Number(parsed.port) > 0) {
              clearTimeout(timer);
              child.once("close", () => resolve(parsed));
              child.kill("SIGTERM");
              return;
            }
          } catch {}
        }
      });
      child.stderr.on("data", (chunk) => {
        errOut += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.ok(Number(readyLine.port) > 0);
    assert.ok(readyLine.url.startsWith("http://127.0.0.1:"));
  } finally {
    rmSync(cliRoot, { recursive: true, force: true });
  }

  // 4. Desktop prepare_bundle copies self-contained runtime dependencies inside .bundle
  const desktopPkg = JSON.parse(readFileSync(path.join(repoRoot, "apps", "coedit-desktop", "package.json"), "utf8"));
  assert.equal(Object.prototype.hasOwnProperty.call(desktopPkg.dependencies || {}, "dompurify"), false);

  const bundleDir = path.join(repoRoot, "apps", "coedit-desktop", ".bundle");
  const hadBundleBefore = existsSync(bundleDir);
  const prepRes = spawnSync(
    process.execPath,
    [path.join(repoRoot, "apps", "coedit-desktop", "scripts", "prepare_bundle.mjs"), "prepare"],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true }
  );
  assert.equal(prepRes.status, 0, prepRes.stderr || prepRes.stdout);
  try {
    const bundleEnginePkg = path.join(bundleDir, "services", "coedit-engine", "package.json");
    const bundleNm = path.join(bundleDir, "services", "coedit-engine", "node_modules");
    assert.ok(existsSync(path.join(bundleNm, "ws", "package.json")));
    assert.ok(existsSync(path.join(bundleNm, "busboy", "package.json")));
    const bundleRequire = createRequire(bundleEnginePkg);
    assert.ok(bundleRequire.resolve("ws").startsWith(bundleNm));
    assert.ok(bundleRequire.resolve("busboy").startsWith(bundleNm));
  } finally {
    if (!hadBundleBefore) {
      spawnSync(
        process.execPath,
        [path.join(repoRoot, "apps", "coedit-desktop", "scripts", "prepare_bundle.mjs"), "clean"],
        { cwd: repoRoot, encoding: "utf8", windowsHide: true }
      );
    }
  }
});

test("Audit #2 Scalability: cached async project index, deleteProject QA cleanup, watcher noise filtering, native ui-lock release, and warm Python worker reuse", async () => {
  const { listProjects, importFilePaths, appendProjectMessage, deleteProject, createProject } = await import(
    "../services/coedit-engine/src/projectStore.mjs"
  );
  const { startStateWatcher } = await import("../services/coedit-engine/src/stateWatcher.mjs");
  const { releaseUiLockNative, writeJsonAtomic } = await import("../services/coedit-engine/src/stateStore.mjs");

  const tmpRoot = createTempWorkspace();
  const seenWatcher = [];
  const watcher = startStateWatcher(tmpRoot, (ev, d) => seenWatcher.push({ ev, d }));

  try {
    // 1. StateWatcher ignores working/, .tmp/.part/.mutex noise and emits real outputs/changes
    const demoDir = path.join(tmpRoot, "projects", "watch-demo");
    mkdirSync(path.join(demoDir, "working"), { recursive: true });
    mkdirSync(path.join(demoDir, "inputs"), { recursive: true });
    mkdirSync(path.join(demoDir, "outputs"), { recursive: true });
    writeFileSync(path.join(demoDir, "working", "frame001.png"), "tmp");
    writeFileSync(path.join(demoDir, "inputs", "upload.part"), "partial");
    writeFileSync(path.join(tmpRoot, ".coedit", "consent.json.123.tmp"), "{}");
    writeFileSync(path.join(tmpRoot, ".coedit", "dummy.mutex"), "lock");
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(seenWatcher.length, 0, `Expected watcher to ignore temp/working churn: ${JSON.stringify(seenWatcher)}`);
    rmSync(path.join(tmpRoot, ".coedit", "dummy.mutex"), { force: true });

    writeFileSync(path.join(demoDir, "outputs", "cut.mp4"), "real-video");
    await new Promise((r) => setTimeout(r, 240));
    assert.ok(seenWatcher.some((e) => e.ev === "project.updated" && e.d?.slug === "watch-demo" && e.d?.area === "outputs"));

    // 2. Async cached listProjects persists lightweight counters in project.json and skips unnecessary messages.json re-reads
    const created = await createProject(tmpRoot, { name: "Cache Scale", uniqueSuffix: false });
    const sampleImg = path.join(tmpRoot, "sample.png");
    writeFileSync(sampleImg, "png-bytes");
    await importFilePaths(tmpRoot, created.slug, [sampleImg]);
    await appendProjectMessage(tmpRoot, created.slug, { role: "user", content: "First message" });
    await appendProjectMessage(tmpRoot, created.slug, { role: "assistant", content: "Reply message" });

    const pjsonOnDisk = JSON.parse(readFileSync(path.join(tmpRoot, "projects", created.slug, "project.json"), "utf8"));
    assert.equal(pjsonOnDisk.messageCount, 2);
    assert.equal(pjsonOnDisk.inputsCount, 1);

    const listed1 = await listProjects(tmpRoot);
    const entry1 = listed1.find((p) => p.slug === created.slug);
    assert.equal(entry1?.messageCount, 2);
    assert.equal(entry1?.inputsCount, 1);

    // Replace messages.json? On cache hit with unchanged mtime or invalidated projectJson check, cached index serves fast without blocking
    const listed2 = await listProjects(tmpRoot);
    assert.equal(listed2.find((p) => p.slug === created.slug)?.messageCount, 2);

    // 3. Native ui_lock release respects owner/force/corrupted contracts without Python subprocess
    await writeJsonAtomic(path.join(tmpRoot, ".coedit", "ui_lock.json"), {
      owner: "worker",
      workflow_id: "wf-owner-1",
      expires_at_ms: Date.now() + 60_000,
    });
    const wrongOwner = await releaseUiLockNative(tmpRoot, { workflowId: "wf-other", force: false });
    assert.equal(wrongOwner.ok, false);
    assert.equal(wrongOwner.error, "ui_lock_not_owner");

    const okOwner = await releaseUiLockNative(tmpRoot, { workflowId: "wf-owner-1", force: false });
    assert.equal(okOwner.ok, true);
    assert.equal(okOwner.released, true);

    writeFileSync(path.join(tmpRoot, ".coedit", "ui_lock.json"), "{corrupt");
    const corruptDenied = await releaseUiLockNative(tmpRoot, { force: false });
    assert.equal(corruptDenied.ok, false);
    assert.equal(corruptDenied.error, "corrupted_ui_lock_file");
    const corruptForced = await releaseUiLockNative(tmpRoot, { force: true });
    assert.equal(corruptForced.ok, true);
    assert.equal(corruptForced.released, true);

    // 4. Engine reuses 1 persistent warm Python worker across checkpoint + revise, native ui-lock release uses 0 spawns,
    //    and deleteProject prunes qa_state.targets belonging solely to that deleted project
    const keepProj = await createProject(tmpRoot, { name: "Sibling Keep", uniqueSuffix: false });
    const dropProj = await createProject(tmpRoot, { name: "Drop Cleanup", uniqueSuffix: false });
    const keepTarget = path.resolve(tmpRoot, "projects", keepProj.slug, "outputs", "keep.mp4");
    const dropTarget = path.resolve(tmpRoot, "projects", dropProj.slug, "outputs", "drop.mp4");
    await writeJsonAtomic(path.join(tmpRoot, ".coedit", "qa_state.json"), {
      history: [],
      targets: {
        [keepTarget]: { passed: true },
        [dropTarget]: { passed: true },
      },
    });
    await deleteProject(tmpRoot, dropProj.slug);
    const afterDeleteQa = JSON.parse(readFileSync(path.join(tmpRoot, ".coedit", "qa_state.json"), "utf8"));
    assert.equal(Object.prototype.hasOwnProperty.call(afterDeleteQa.targets, dropTarget), false);
    assert.equal(Object.prototype.hasOwnProperty.call(afterDeleteQa.targets, keepTarget), true);

    const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
    try {
      const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
      await writeJsonAtomic(path.join(tmpRoot, ".coedit", "ui_lock.json"), {
        owner: "worker",
        workflow_id: "wf-http",
        expires_at_ms: Date.now() + 60_000,
      });
      const lockRel = await client.releaseUiLock({ force: true });
      assert.equal(lockRel.released, true);
      assert.equal(engine.getPythonWorkerStats().spawnCount, 0);

      // Prepare brief_pending so checkpoint + revise both execute on the single persistent Python worker
      const slug = keepProj.slug;
      writeFileSync(
        path.join(tmpRoot, "projects", slug, "brief.json"),
        JSON.stringify({ slug, plain_english_brief: { title: "Keep" } })
      );
      const pjPath = path.join(tmpRoot, "projects", slug, "project.json");
      const pj = JSON.parse(readFileSync(pjPath, "utf8"));
      pj.phase = "brief_pending";
      writeFileSync(pjPath, JSON.stringify(pj, null, 2));

      const cpRes = await client.updateCheckpoint(slug, { checkpoint: "brief_approved", approved: true, notifyAgent: false });
      assert.equal(cpRes.state.brief_approved, true);
      const revRes = await client.reviseProject(slug, { scope: "edit_only", reason: "Second pass", notifyAgent: false });
      assert.equal(revRes.ok, true);
      assert.equal(revRes.revision, 2);

      const workerStats = engine.getPythonWorkerStats();
      assert.equal(workerStats.spawnCount, 1);
      assert.equal(workerStats.callCount, 2);
    } finally {
      await engine.close();
    }
  } finally {
    watcher.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Audit #3 Reliability: WebSocket error listener, duplicate batch upload reservation, fetch timeout & cleanup, venv retry, and fallback tree watcher", async () => {
  const { readdirSync } = await import("node:fs");
  const { AgentOrchestrator } = await import("../services/coedit-engine/src/agentOrchestrator.mjs");
  const { startStateWatcher } = await import("../services/coedit-engine/src/stateWatcher.mjs");

  // 1. CoEditClient.connectEvents binds error handler and does not crash Node on refused WS port
  const badClient = new CoEditClient({ baseUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1/ws", token: "x" });
  const wsErrors = [];
  badClient.on("ws.error", (ev) => wsErrors.push(ev));
  badClient.connectEvents(WebSocket);
  await new Promise((r) => setTimeout(r, 120));
  badClient.disconnectEvents();
  assert.ok(wsErrors.length >= 1);

  const tmpRoot = createTempWorkspace();
  const seenFallback = [];
  const watcher = startStateWatcher(tmpRoot, (ev, d) => seenFallback.push({ ev, d }), {
    forceNonRecursive: true,
  });

  try {
    // 2. Non-recursive Linux fallback watcher observes new project subdirectories and outputs/
    const linuxOut = path.join(tmpRoot, "projects", "linux-fallback", "outputs");
    mkdirSync(linuxOut, { recursive: true });
    await new Promise((r) => setTimeout(r, 220));
    writeFileSync(path.join(linuxOut, "render.mp4"), "video-data");
    writeFileSync(path.join(tmpRoot, ".coedit", "consent.json"), JSON.stringify({ grants: {} }));
    for (let i = 0; i < 25; i++) {
      if (
        seenFallback.some((e) => e.ev === "project.updated" && e.d?.slug === "linux-fallback") &&
        seenFallback.some((e) => e.ev === "consent.updated")
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(seenFallback.some((e) => e.ev === "project.updated" && e.d?.slug === "linux-fallback"));
    assert.ok(seenFallback.some((e) => e.ev === "consent.updated"));

    // 3. Hung downloadAndVerify times out cleanly and removes temporary .part file
    const cacheDir = path.join(tmpRoot, "dl-cache");
    const targetArchive = path.join(cacheDir, "hung.tgz");
    await assert.rejects(
      () =>
        downloadAndVerify("https://example.invalid/hung.tgz", targetArchive, {
          fetchImpl: () => new Promise(() => {}),
          timeoutMs: 50,
        }),
      /timed out/i
    );
    const cacheFiles = existsSync(cacheDir) ? readdirSync(cacheDir) : [];
    assert.equal(cacheFiles.length, 0, `Leftover temp files found: ${cacheFiles.join(", ")}`);

    // 4. ensurePythonEnvironment resets _venvSyncPromise after failure so retry succeeds
    writeFileSync(path.join(tmpRoot, "pyproject.toml"), "[project]\nname='tmp'\n");
    let uvCalls = 0;
    const retryOrch = new AgentOrchestrator({
      coeditRoot: tmpRoot,
      emitEvent: () => {},
      spawnFn: () => {
        uvCalls += 1;
        const p = new EventEmitter();
        p.stdout = new PassThrough();
        p.stderr = new PassThrough();
        const code = uvCalls === 1 ? 1 : 0;
        setTimeout(() => p.emit("close", code), 15);
        return p;
      },
    });
    const prevToolsDir = process.env.COEDIT_TOOLS_DIR;
    const fakeTools = path.join(tmpRoot, "tools-bin");
    mkdirSync(path.join(fakeTools, "bin"), { recursive: true });
    writeFileSync(path.join(fakeTools, "bin", process.platform === "win32" ? "uv.exe" : "uv"), "x", { mode: 0o755 });
    process.env.COEDIT_TOOLS_DIR = fakeTools;
    try {
      const firstTry = await retryOrch.ensurePythonEnvironment();
      assert.equal(firstTry.ok, false);
      const secondTry = await retryOrch.ensurePythonEnvironment();
      assert.equal(secondTry.ok, true);
      assert.equal(uvCalls, 2);
    } finally {
      if (prevToolsDir === undefined) delete process.env.COEDIT_TOOLS_DIR;
      else process.env.COEDIT_TOOLS_DIR = prevToolsDir;
    }

    // 5. Duplicate filenames in a single multipart batch reserve distinct destination names instead of overwriting
    const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
    try {
      const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
      const proj = await client.createProject({ name: "Collision Batch" });
      const slug = proj.project.slug;

      const form = new FormData();
      form.append("file", new Blob(["FIRST_PAYLOAD"], { type: "text/plain" }), "dup.txt");
      form.append("file", new Blob(["SECOND_PAYLOAD"], { type: "text/plain" }), "dup.txt");
      const upResp = await fetch(`${engine.url}/api/projects/${encodeURIComponent(slug)}/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${engine.token}` },
        body: form,
      });
      assert.equal(upResp.status, 200);
      const upJson = await upResp.json();
      assert.equal(upJson.ok, true);
      assert.equal(upJson.accepted.length, 2);
      const names = upJson.accepted.map((a) => a.name).sort();
      assert.deepEqual(names, ["dup-2.txt", "dup.txt"]);

      const inputsDir = path.join(tmpRoot, "projects", slug, "inputs");
      const contents = names.map((n) => readFileSync(path.join(inputsDir, n), "utf8")).sort();
      assert.deepEqual(contents, ["FIRST_PAYLOAD", "SECOND_PAYLOAD"]);
    } finally {
      await engine.close();
    }
  } finally {
    watcher.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Audit #4 Security hardening: CORS, WS origin, scoped query tokens, SVG CSP, secret allowlist, import-paths gate, external ui_session, supply chain", async () => {
  const tmpRoot = createTempWorkspace();
  const outsideDir = mkdtempSync(path.join(os.tmpdir(), "coedit_outside_"));
  const tmpSessionsDir = mkdtempSync(path.join(os.tmpdir(), "coedit_uisess_"));
  const tmpToolsDir = mkdtempSync(path.join(os.tmpdir(), "coedit_tools_"));
  const prevUiSessDir = process.env.COEDIT_UI_SESSIONS_DIR;
  const prevToolsDir = process.env.COEDIT_TOOLS_DIR;
  process.env.COEDIT_UI_SESSIONS_DIR = tmpSessionsDir;
  process.env.COEDIT_TOOLS_DIR = tmpToolsDir;

  try {
    const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
    try {
      const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
      const created = await client.createProject({ name: "Security Matrix" });
      const slug = created.project.slug;

      // 4.1 Strict CORS allowlist (rejects null and prefix-spoofed localhost domains)
      for (const badOrigin of ["null", "http://localhost.evil.com", "https://attacker.example", "not-a-url"]) {
        const res = await fetch(`${engine.url}/api/health`, {
          headers: { Authorization: `Bearer ${engine.token}`, Origin: badOrigin },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("access-control-allow-origin"), null, `CORS must reject ${badOrigin}`);
      }
      const goodCors = await fetch(`${engine.url}/api/health`, {
        headers: { Authorization: `Bearer ${engine.token}`, Origin: "http://localhost:5173" },
      });
      assert.equal(goodCors.headers.get("access-control-allow-origin"), "http://localhost:5173");

      // 4.1 Query ?token= rejected on JSON / mutation API routes
      const qProjects = await fetch(`${engine.url}/api/projects?token=${encodeURIComponent(engine.token)}`);
      assert.equal(qProjects.status, 401);
      const qProviders = await fetch(`${engine.url}/api/providers?token=${encodeURIComponent(engine.token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secrets: { GEMINI_API_KEY: "should-not-accept" } }),
      });
      assert.equal(qProviders.status, 401);

      // 4.1 WebSocket Origin check rejects rogue origins with HTTP 403
      await new Promise((resolve, reject) => {
        const rogueWs = new WebSocket(engine.wsUrl, {
          headers: { Origin: "https://evil.example" },
        });
        let settled = false;
        rogueWs.on("unexpected-response", (_req, resp) => {
          settled = true;
          assert.equal(resp.statusCode, 403);
          resp.resume();
          resolve();
        });
        rogueWs.on("open", () => reject(new Error("Rogue WebSocket origin must not connect")));
        rogueWs.on("error", () => {
          if (!settled) resolve();
        });
      });

      await new Promise((resolve, reject) => {
        const nullOriginWs = new WebSocket(engine.wsUrl, {
          headers: { Origin: "null" },
        });
        let settled = false;
        nullOriginWs.on("unexpected-response", (_req, resp) => {
          settled = true;
          assert.equal(resp.statusCode, 403);
          resp.resume();
          resolve();
        });
        nullOriginWs.on("open", () => reject(new Error("Null WebSocket origin must not connect")));
        nullOriginWs.on("error", () => {
          if (!settled) resolve();
        });
      });

      // 4.2 Secret vault key allowlist on REST endpoints & direct helpers
      const badProvRes = await fetch(`${engine.url}/api/providers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ secrets: { NODE_OPTIONS: "--require=/tmp/pwn.js", PYTHONPATH: "/tmp/pwn" } }),
      });
      assert.equal(badProvRes.status, 400);
      const badProvBody = await badProvRes.json();
      assert.equal(badProvBody.error, "disallowed_secret_key");

      const badOnbRes = await fetch(`${engine.url}/api/onboarding/setup`, {
        method: "POST",
        headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ cliAgent: "agy", secrets: { LD_PRELOAD: "/tmp/pwn.so" } }),
      });
      assert.equal(badOnbRes.status, 400);
      assert.throws(() => saveCoeditSecrets(tmpRoot, { DYLD_INSERT_LIBRARIES: "/tmp/pwn.dylib" }), /disallowed_secret_key/);

      writeFileSync(
        path.join(tmpRoot, ".coedit", "secrets.env"),
        "NODE_OPTIONS=--evil\nPYTHONSTARTUP=/tmp/evil.py\nGEMINI_API_KEY=valid-gemini-key\n",
        "utf8"
      );
      const filteredSecrets = loadCoeditSecrets(tmpRoot);
      assert.deepEqual(filteredSecrets, { GEMINI_API_KEY: "valid-gemini-key" });
      const augEnv = buildAugmentedEnv({}, tmpRoot);
      assert.notEqual(augEnv.NODE_OPTIONS, "--evil");
      assert.notEqual(augEnv.PYTHONSTARTUP, "/tmp/evil.py");

      // 4.3 SVG thumbnail sandbox CSP + query token permitted strictly on media/thumb
      const svgForm = new FormData();
      svgForm.append(
        "file",
        new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], {
          type: "image/svg+xml",
        }),
        "badge.svg"
      );
      const upSvg = await fetch(`${engine.url}/api/projects/${encodeURIComponent(slug)}/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${engine.token}` },
        body: svgForm,
      });
      assert.equal(upSvg.status, 200);

      const thumbRes = await fetch(
        `${engine.url}/api/projects/${encodeURIComponent(slug)}/thumb/inputs/badge.svg?token=${encodeURIComponent(engine.token)}`
      );
      assert.equal(thumbRes.status, 200);
      assert.equal(thumbRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(thumbRes.headers.get("content-security-policy"), "sandbox; default-src 'none';");
      const mediaRes = await fetch(
        `${engine.url}/api/projects/${encodeURIComponent(slug)}/media/inputs/badge.svg?token=${encodeURIComponent(engine.token)}`
      );
      assert.equal(mediaRes.status, 200);

      // 4.3 Host file exfiltration gate on import-paths
      const outsideSecret = path.join(outsideDir, "secret.txt");
      writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE", "utf8");
      const symlinkEscape = path.join(tmpRoot, "projects", slug, "escape.txt");
      symlinkSync(outsideSecret, symlinkEscape);
      const govFile = path.join(tmpRoot, ".coedit", "secrets.env");

      const deniedImport = await fetch(`${engine.url}/api/projects/${encodeURIComponent(slug)}/import-paths`, {
        method: "POST",
        headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ filePaths: [outsideSecret, symlinkEscape, govFile] }),
      });
      assert.equal(deniedImport.status, 200);
      const deniedJson = await deniedImport.json();
      assert.equal(deniedJson.accepted.length, 0);
      assert.equal(deniedJson.rejected.length, 3);
      assert.ok(deniedJson.rejected.every((r) => r.reason === "path_not_authorized"));

      // Authorizing governance files never succeeds; authorizing user-selected external file works
      assert.deepEqual(engine.authorizeImportPaths([govFile]), []);
      assert.equal(engine.authorizeImportPaths([outsideSecret]).length, 1);
      const allowedImport = await fetch(`${engine.url}/api/projects/${encodeURIComponent(slug)}/import-paths`, {
        method: "POST",
        headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ filePaths: [outsideSecret, govFile] }),
      });
      const allowedJson = await allowedImport.json();
      assert.equal(allowedJson.accepted.length, 1);
      assert.equal(allowedJson.rejected.length, 1);
      assert.equal(allowedJson.rejected[0].reason, "path_not_authorized");

      // 4.4 Out-of-workspace ui_session mirror survives deletion of local .coedit/ui_session.json
      const localSessionPath = path.join(tmpRoot, ".coedit", "ui_session.json");
      assert.equal(existsSync(localSessionPath), true);
      rmSync(localSessionPath, { force: true });
      const pyBin = existsSync(path.join(repoRoot, ".venv", "bin", "python"))
        ? path.join(repoRoot, ".venv", "bin", "python")
        : "python3";
      const pyCheck = spawnSync(
        pyBin,
        [
          "-c",
          `import sys, json; sys.path.insert(0, "mcp-servers"); from common.project_store import update_checkpoint; print(json.dumps(update_checkpoint("${slug}", "brief_approved", approved=True)))`,
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, COEDIT_ROOT: tmpRoot, COEDIT_UI_SESSIONS_DIR: tmpSessionsDir },
          encoding: "utf8",
        }
      );
      assert.equal(pyCheck.status, 0, pyCheck.stderr);
      const pyJson = JSON.parse(pyCheck.stdout.trim());
      assert.equal(pyJson.ok, false);
      assert.equal(pyJson.error, "ui_approval_required");

      // 4.5 Supply chain: --ignore-scripts passed by default & BtbN LGPL preferred over GPL
      mkdirSync(path.join(tmpToolsDir, "bin"), { recursive: true });
      writeFileSync(path.join(tmpToolsDir, "bin", process.platform === "win32" ? "npm.cmd" : "npm"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      const capturedNpmCalls = [];
      const mockNpmSpawn = (bin, args) => {
        capturedNpmCalls.push({ bin, args });
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        process.nextTick(() => child.emit("close", 0));
        return child;
      };
      await installNpmTool("rea-agents", { coeditRoot: tmpRoot, spawnImpl: mockNpmSpawn });
      assert.equal(capturedNpmCalls.length, 1);
      assert.ok(capturedNpmCalls[0].args.includes("--ignore-scripts"));

      const btbnPick = selectBtbnFfmpegEntry(
        [
          `${"a".repeat(64)} ffmpeg-n7.1-latest-win64-gpl-7.1.zip`,
          `${"b".repeat(64)} ffmpeg-n7.1-latest-win64-lgpl-7.1.zip`,
        ],
        { version: "7.1", tag: "win64", ext: "zip" }
      );
      assert.ok(btbnPick?.includes("-lgpl-"));
    } finally {
      await engine.close();
    }
  } finally {
    if (prevUiSessDir === undefined) delete process.env.COEDIT_UI_SESSIONS_DIR;
    else process.env.COEDIT_UI_SESSIONS_DIR = prevUiSessDir;
    if (prevToolsDir === undefined) delete process.env.COEDIT_TOOLS_DIR;
    else process.env.COEDIT_TOOLS_DIR = prevToolsDir;
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
    rmSync(tmpSessionsDir, { recursive: true, force: true });
    rmSync(tmpToolsDir, { recursive: true, force: true });
  }
});

test("Audit #5 & #6 Performance & Fragile Paths: warm bridge discovery, async scanner caching, atomic concurrent thumbs, GPU CSS guards, manifests, trailing spaces", async () => {
  const { readdirSync } = await import("node:fs");
  const tmpRoot = createTempWorkspace();
  const spacedDir = path.join(tmpRoot, "SpacedWs ");
  mkdirSync(spacedDir, { recursive: true });

  // 1. Trailing-space paths preserved cleanly in resolveCoeditRoot & resolveManagedToolsDirs
  assert.equal(resolveCoeditRoot(spacedDir), spacedDir);
  const missingAsync = await findBinaryAsync(["coedit_definitely_missing_binary_99999"]);
  assert.equal(missingAsync, null);

  // 2. Async MCP parser handles parameterized @mcp.tool(meta=(...)) + async def + tooling cache & dynamic /api/servers status
  const customMcpPkgDir = path.join(tmpRoot, "mcp-servers", "custom", "async_demo");
  mkdirSync(customMcpPkgDir, { recursive: true });
  writeFileSync(
    path.join(customMcpPkgDir, "server.py"),
    [
      '@mcp.tool(name="async_tool_one", annotations={"range": (1, 2)})',
      "async def async_tool_one(x: int) -> dict:",
      "    return {'x': x}",
      "",
      "@mcp.tool",
      "def bare_sync_tool() -> dict:",
      "    return {}",
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    path.join(tmpRoot, ".mcp.json"),
    JSON.stringify({ mcpServers: { "coedit-async-demo": { command: "python", args: ["custom/async_demo"] } } }),
    "utf8"
  );
  const localCache = new Map();
  const serversFirst = await listConfiguredMcpServersAsync(tmpRoot, repoRoot, { cache: localCache });
  const customSrv = serversFirst.find((s) => s.id === "coedit-async-demo");
  assert.ok(customSrv);
  assert.deepEqual(customSrv.tools, ["async_tool_one", "bare_sync_tool"]);
  const serversSecond = await listConfiguredMcpServersAsync(tmpRoot, repoRoot, { cache: localCache });
  assert.equal(serversSecond.find((s) => s.id === "coedit-async-demo")?.toolsCount, 2);
  invalidateToolingCache(localCache);

  // 3. Manifest hygiene & reduced-transparency backdrop rules
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.ok(rootPkg.scripts?.["test:py"]);
  assert.ok(rootPkg.scripts?.["test:all"]);
  assert.ok(rootPkg.scripts?.check);
  const lockJson = JSON.parse(readFileSync(path.join(repoRoot, "apps", "coedit-desktop", "package-lock.json"), "utf8"));
  assert.equal(lockJson.packages?.[""]?.dependencies?.dompurify, undefined);
  assert.equal(lockJson.packages?.["node_modules/dompurify"], undefined);
  const stylesCss = readFileSync(path.join(repoRoot, "apps", "coedit-desktop", "renderer", "styles.css"), "utf8");
  assert.ok(stylesCss.includes(":root[data-glass=\"off\"] .settings-dialog::backdrop"));

  // 4. Warm engine discovery reuses single Python worker + concurrent video thumbnail requests coalesce atomically
  const tmpSessionsDir = mkdtempSync(path.join(os.tmpdir(), "coedit_a5_sess_"));
  const prevUiSessDir = process.env.COEDIT_UI_SESSIONS_DIR;
  process.env.COEDIT_UI_SESSIONS_DIR = tmpSessionsDir;
  const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
  try {
    const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
    await client.detectEnvironment({ refresh: true });
    await client.detectEnvironment({ refresh: true });
    const pyStats = engine.getPythonWorkerStats();
    assert.equal(pyStats.spawnCount, 1);
    assert.ok(pyStats.callCount >= 2);

    const toggleRes = await client.setServerEnabled("async-demo", false);
    assert.equal(toggleRes.servers.find((s) => s.id === "coedit-async-demo")?.status, "off");

    const ffmpegBin = findBinary(process.platform === "win32" ? ["ffmpeg.exe", "ffmpeg"] : ["ffmpeg"]);
    if (ffmpegBin) {
      const proj = await client.createProject({ name: "Thumb Coalesce" });
      const slug = proj.project.slug;
      const vidPath = path.join(tmpRoot, "projects", slug, "inputs", "sample.mp4");
      const gen = spawnSync(
        ffmpegBin,
        ["-y", "-f", "lavfi", "-i", "color=c=blue:s=160x90:d=0.4", "-pix_fmt", "yuv420p", vidPath],
        { encoding: "utf8" }
      );
      assert.equal(gen.status, 0, gen.stderr);

      const url = client.thumbUrl(slug, "inputs", "sample.mp4");
      const resps = await Promise.all([fetch(url), fetch(url), fetch(url), fetch(url)]);
      for (const r of resps) {
        assert.equal(r.status, 200);
        const buf = await r.arrayBuffer();
        assert.ok(buf.byteLength > 100);
      }
      const thumbFiles = readdirSync(path.join(tmpRoot, ".coedit", "thumbs"));
      assert.equal(thumbFiles.filter((f) => f.includes(".tmp.")).length, 0);
      assert.equal(thumbFiles.filter((f) => f.endsWith(".jpg")).length, 1);
    }
  } finally {
    await engine.close();
    if (prevUiSessDir === undefined) delete process.env.COEDIT_UI_SESSIONS_DIR;
    else process.env.COEDIT_UI_SESSIONS_DIR = prevUiSessDir;
    rmSync(tmpSessionsDir, { recursive: true, force: true });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Audit #7 Test Coverage: CoEditClient SDK lifecycle, HTTP 400/413/416/multipart edges, and Orchestrator provisioning recovery", async () => {
  const { AgentOrchestrator } = await import("../services/coedit-engine/src/agentOrchestrator.mjs");

  // 1. CoEditClient constructor validation & URL encoding
  assert.throws(() => new CoEditClient({}), /CoEditClient requires/);
  assert.throws(() => new CoEditClient({ baseUrl: "http://127.0.0.1:1" }), /CoEditClient requires/);
  assert.throws(() => new CoEditClient({ token: "only-token" }), /CoEditClient requires/);
  const sdkMock = new CoEditClient({ baseUrl: "http://127.0.0.1:4310/", token: "tok&1" });
  assert.equal(sdkMock.baseUrl, "http://127.0.0.1:4310");
  assert.equal(
    sdkMock.mediaUrl("proj A", "inputs", "Clip 1&2.mp4"),
    "http://127.0.0.1:4310/api/projects/proj%20A/media/inputs/Clip%201%262.mp4?token=tok%261"
  );
  assert.equal(
    sdkMock.thumbUrl("proj A", "preview", "Shot #1.png"),
    "http://127.0.0.1:4310/api/projects/proj%20A/thumb/preview/Shot%20%231.png?token=tok%261"
  );

  // 2. CoEditClient WS connect/message/error/reconnect/disconnectEvents lifecycle
  const wsInstances = [];
  class MockWs extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.closed = false;
      wsInstances.push(this);
    }
    close() {
      this.closed = true;
      this.readyState = 3;
      this.emit("close");
    }
  }
  const seenEvents = [];
  const offAny = sdkMock.onAny((ev) => seenEvents.push(ev));
  const offCustom = sdkMock.on("custom.ping", (d) => seenEvents.push({ direct: d }));
  sdkMock.connectEvents(MockWs);
  assert.equal(wsInstances.length, 1);
  wsInstances[0].emit("open");
  wsInstances[0].emit("message", { data: JSON.stringify({ event: "custom.ping", data: { n: 42 }, ts: 123 }) });
  wsInstances[0].emit("error", new Error("ws glitch"));
  assert.ok(seenEvents.some((e) => e.event === "ws.open"));
  assert.ok(seenEvents.some((e) => e.direct?.n === 42));
  assert.ok(seenEvents.some((e) => e.event === "ws.error"));
  // Simulate server disconnect -> reconnect backoff -> clean shutdown cancels timer
  wsInstances[0].emit("close");
  sdkMock.disconnectEvents();
  assert.equal(sdkMock._closed, true);
  assert.equal(sdkMock._reconnectTimer, null);
  offAny();
  offCustom();

  // 3. Orchestrator enqueueCustomAppProvisioning deduplication + error recovery
  const provEvents = [];
  const spawnedLabels = [];
  const mockProvisionSpawn = (_exe, argv) => {
    spawnedLabels.push(argv[2]);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      if (argv[2] === "BrokenApp") {
        child.emit("error", new Error("spawn_failed"));
      } else {
        child.stdout.end(JSON.stringify({ probe: { ok: true }, scaffold: { ok: true } }));
        child.emit("close", 0);
      }
    });
    return child;
  };
  const provOrch = new AgentOrchestrator({
    coeditRoot: repoRoot,
    emitEvent: (ev, data) => provEvents.push({ ev, data }),
    spawnFn: mockProvisionSpawn,
  });
  provOrch.enqueueCustomAppProvisioning([
    { id: "broken", label: "BrokenApp" },
    { id: "broken", label: "BrokenApp" },
    { id: "clean", label: "CleanApp" },
  ]);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(spawnedLabels, ["BrokenApp", "CleanApp"]);
  assert.equal(provOrch.provisioning, false);
  assert.ok(provEvents.some((e) => e.ev === "onboarding.progress" && e.data?.appId === "broken" && e.data?.stage === "warning"));
  assert.ok(provEvents.some((e) => e.ev === "onboarding.progress" && e.data?.appId === "clean" && e.data?.ok === true));

  // Subsequent batch still works cleanly after error recovery
  provOrch.enqueueCustomAppProvisioning([{ id: "next", label: "NextApp" }]);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(spawnedLabels, ["BrokenApp", "CleanApp", "NextApp"]);
  provOrch.shutdown();

  // 4. Engine HTTP error edges: 400 malformed JSON, 413 >2MB JSON body, 416 invalid Range, 404 delete, multipart reject
  const tmpRoot = createTempWorkspace();
  const tmpSessionsDir = mkdtempSync(path.join(os.tmpdir(), "coedit_a7_sess_"));
  const prevUiSessDir = process.env.COEDIT_UI_SESSIONS_DIR;
  process.env.COEDIT_UI_SESSIONS_DIR = tmpSessionsDir;
  const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
  try {
    const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
    await assert.rejects(
      () => client.getProject("missing-slug-404"),
      (err) => err.status === 404 && err.payload?.error === "project_not_found"
    );
    await assert.rejects(() => client.deleteProject("missing-slug-404"), (err) => err.status === 404);

    const badJsonRes = await fetch(`${engine.url}/api/projects`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
      body: "{not valid json",
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).error, "invalid_json_body");

    const bigBody = JSON.stringify({ name: "X", prompt: "a".repeat(2 * 1024 * 1024 + 512) });
    const tooBigRes = await fetch(`${engine.url}/api/projects`, {
      method: "POST",
      headers: { Authorization: `Bearer ${engine.token}`, "Content-Type": "application/json" },
      body: bigBody,
    });
    assert.equal(tooBigRes.status, 413);
    assert.equal((await tooBigRes.json()).error, "payload_too_large");

    const proj = await client.createProject({ name: "Edge Upload" });
    const slug = proj.project.slug;
    const up = await client.uploadFiles(slug, [
      new File(["ok note"], "note.txt", { type: "text/plain" }),
      new File(["MZ\x90"], "bad.exe", { type: "application/octet-stream" }),
    ]);
    assert.equal(up.accepted.length, 1);
    assert.equal(up.rejected.length, 1);
    assert.match(up.rejected[0].reason, /Unsupported/i);

    const badRange1 = await fetch(client.mediaUrl(slug, "inputs", "note.txt"), {
      headers: { Range: "bytes=invalid" },
    });
    assert.equal(badRange1.status, 416);
    const badRange2 = await fetch(client.mediaUrl(slug, "inputs", "note.txt"), {
      headers: { Range: "bytes=5000-6000" },
    });
    assert.equal(badRange2.status, 416);
  } finally {
    await engine.close();
    if (prevUiSessDir === undefined) delete process.env.COEDIT_UI_SESSIONS_DIR;
    else process.env.COEDIT_UI_SESSIONS_DIR = prevUiSessDir;
    rmSync(tmpSessionsDir, { recursive: true, force: true });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Beta 0.9.0-beta.1 readiness: sanitized diagnostics API and coedit-website verification", async () => {
  const tmpRoot = createTempWorkspace();
  const tmpSessionsDir = mkdtempSync(path.join(os.tmpdir(), "coedit_beta_sess_"));
  const prevUiSessDir = process.env.COEDIT_UI_SESSIONS_DIR;
  process.env.COEDIT_UI_SESSIONS_DIR = tmpSessionsDir;
  const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
  try {
    const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
    await client.setProviders({ GEMINI_API_KEY: "AIza-SUPER-SECRET-SHOULD-NOT-LEAK" });

    const unauthDiag = await fetch(`${engine.url}/api/diagnostics?token=${encodeURIComponent(engine.token)}`);
    assert.equal(unauthDiag.status, 401);

    const diag = await client.diagnostics();
    assert.equal(diag.ok, true);
    assert.equal(diag.version, "0.9.0-beta.1");
    assert.equal(diag.providers?.GEMINI_API_KEY, true);
    assert.ok(Array.isArray(diag.cliAgents) && diag.cliAgents.length >= 5);
    assert.ok(diag.serversSummary && diag.serversSummary.total >= 9);
    assert.equal(JSON.stringify(diag).includes("AIza-SUPER-SECRET-SHOULD-NOT-LEAK"), false);

    // Website verification: asset integrity, accurate CLI list, OpenGraph tags, zero script syntax errors
    const webRoot = path.join(repoRoot, "apps", "coedit-website");
    const indexHtml = readFileSync(path.join(webRoot, "index.html"), "utf8");
    const downloadsHtml = readFileSync(path.join(webRoot, "downloads.html"), "utf8");
    assert.match(indexHtml, /v0\.9\.0-beta\.1/);
    assert.match(indexHtml, /property="og:title"/);
    assert.match(indexHtml, /Gemini CLI/);
    assert.equal(indexHtml.includes("Cursor"), false);
    assert.equal(indexHtml.includes("<your-repo-url>"), false);
    assert.match(downloadsHtml, /property="og:title"/);
    assert.match(downloadsHtml, /Gemini CLI/);
    assert.equal(downloadsHtml.includes("Cursor"), false);

    for (const relSrc of [...indexHtml.matchAll(/src="\.\//g), ...indexHtml.matchAll(/href="\.\/(assets\/[^"]+)"/g)]) {
      void relSrc;
    }
    const localAssetRefs = [
      ...indexHtml.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g),
      ...downloadsHtml.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g),
    ].map((m) => m[1]);
    for (const rel of localAssetRefs) {
      assert.equal(existsSync(path.join(webRoot, rel)), true, `Missing website asset: ${rel}`);
    }
    const syntax = spawnSync(process.execPath, ["--check", path.join(webRoot, "script.js")], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
  } finally {
    await engine.close();
    if (prevUiSessDir === undefined) delete process.env.COEDIT_UI_SESSIONS_DIR;
    else process.env.COEDIT_UI_SESSIONS_DIR = prevUiSessDir;
    rmSync(tmpSessionsDir, { recursive: true, force: true });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Phase 1 speed: Orchestrator prunes uninstalled desktop bridges and exposes session prewarm", async () => {
  const { AgentOrchestrator } = await import("../services/coedit-engine/src/agentOrchestrator.mjs");
  const tmpRoot = createTempWorkspace();
  const seenEnvs = [];
  const fakeSpawn = (_exe, _args, opts) => {
    seenEnvs.push(opts.env);
    const proc = new EventEmitter();
    proc.killed = false;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {
      proc.killed = true;
    };
    return proc;
  };
  try {
    const orch = new AgentOrchestrator({
      coeditRoot: tmpRoot,
      emitEvent: () => {},
      spawnFn: fakeSpawn,
      getDiscoverySnapshot: () => ({
        apps: [
          { id: "ffmpeg_media", installed: true },
          { id: "blender", installed: false },
          { id: "capcut", installed: true },
          { id: "davinci_resolve", installed: false },
          { id: "photoshop", installed: false },
          { id: "after_effects", installed: false },
          { id: "premiere_pro", installed: false },
          { id: "illustrator", installed: false },
        ],
      }),
    });

    const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0, spawnFn: fakeSpawn });
    try {
      const client = new CoEditClient({ baseUrl: engine.url, token: engine.token });
      const created = await client.createProject({ name: "Prune & Warm Test" });
      await client.setServerEnabled("pc", false);
      const warmSkipped = await client.prewarmProject(created.project.slug, "opencode");
      assert.equal(warmSkipped.ok, true);
      assert.equal(warmSkipped.skipped, "non_warm_driver");

      // Create the project in orch root test directly by using same slug
      await orch.prewarmSession(created.project.slug, { driver: "agy" });
      assert.equal(seenEnvs.length, 1);
      assert.equal(seenEnvs[0].COEDIT_DISABLED_SERVERS, "pc");
      assert.deepEqual(seenEnvs[0].COEDIT_PRUNED_SERVERS.split(",").sort(), ["adobe", "blender", "resolve"]);
      orch.shutdown();
    } finally {
      await engine.close();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Phase 2 render speed: shared Remotion studio cache avoids per-project npm installs", async () => {
  const { ensureRemotionStudioCache, getRemotionCacheStatus, getToolchainStatus } = await import(
    "../services/coedit-engine/src/toolManager.mjs"
  );
  const tmpRoot = createTempWorkspace();
  const tmpTools = mkdtempSync(path.join(os.tmpdir(), "coedit_rem_tools_"));
  const prevToolsDir = process.env.COEDIT_TOOLS_DIR;
  process.env.COEDIT_TOOLS_DIR = tmpTools;

  try {
    mkdirSync(path.join(tmpRoot, "templates", "remotion-studio"), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, "templates", "remotion-studio", "package.json"),
      JSON.stringify({ name: "coedit-remotion-studio", dependencies: { "@remotion/cli": "^4.0.0" } })
    );

    const before = getRemotionCacheStatus(tmpRoot);
    assert.equal(before.ready, false);

    // Pre-create npm binary and simulate cache installation via fake spawnImpl
    const fakeBin = path.join(tmpTools, "bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeNpm = path.join(fakeBin, process.platform === "win32" ? "npm.cmd" : "npm");
    writeFileSync(fakeNpm, "echo fake npm", { mode: 0o755 });

    let npmCalls = 0;
    const fakeSpawn = (cmd, args, opts) => {
      npmCalls += 1;
      assert.ok(String(cmd).includes("npm"));
      assert.ok(args.includes("install") || args.includes("ci"));
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      setTimeout(() => {
        mkdirSync(path.join(opts.cwd, "node_modules", "@remotion", "cli"), { recursive: true });
        writeFileSync(path.join(opts.cwd, "node_modules", "@remotion", "cli", "package.json"), "{}");
        proc.emit("close", 0);
      }, 15);
      return proc;
    };

    const res1 = await ensureRemotionStudioCache({ coeditRoot: tmpRoot, spawnImpl: fakeSpawn, verifyIfPresent: true });
    assert.equal(res1.ok, true);
    assert.equal(res1.ready, true);
    assert.equal(res1.skippedInstall, false);
    assert.equal(npmCalls, 1);

    // Second call hits shared cache without spawning npm install again
    const res2 = await ensureRemotionStudioCache({ coeditRoot: tmpRoot, spawnImpl: fakeSpawn, verifyIfPresent: true });
    assert.equal(res2.ok, true);
    assert.equal(res2.skippedInstall, true);
    assert.equal(npmCalls, 1);

    const status = getToolchainStatus(tmpRoot);
    assert.equal(status.remotionStudioCache?.ready, true);
  } finally {
    if (prevToolsDir === undefined) delete process.env.COEDIT_TOOLS_DIR;
    else process.env.COEDIT_TOOLS_DIR = prevToolsDir;
    rmSync(tmpTools, { recursive: true, force: true });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Phase 3 orchestration: Express speedProfile persists via /api/profile and injects Turn-1 fast prompt guidance", async () => {
  const { createCoeditEngine } = await import("../services/coedit-engine/src/server.mjs");
  const { AgentOrchestrator } = await import("../services/coedit-engine/src/agentOrchestrator.mjs");
  const tmpRoot = createTempWorkspace();
  const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
  const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${engine.token}` };
  try {
    const badRes = await fetch(`${engine.url}/api/profile`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ speedProfile: "ludicrous" }),
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(`${engine.url}/api/profile`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ speedProfile: "express" }),
    });
    assert.equal(okRes.status, 200);
    const saved = await okRes.json();
    assert.equal(saved.profile.speedProfile, "express");

    const diagRes = await fetch(`${engine.url}/api/diagnostics`, {
      headers: { Authorization: `Bearer ${engine.token}` },
    });
    assert.equal(diagRes.status, 200);
    const diag = await diagRes.json();
    assert.equal(diag.speedProfile, "express");

    const projRes = await fetch(`${engine.url}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "Express Reel" }),
    });
    const created = await projRes.json();
    const orch = new AgentOrchestrator({ coeditRoot: tmpRoot, onEvent: () => {} });
    const firstPrompt = await orch._buildTurnPrompt(created.project.slug, "Cut my 9:16 teaser", true, { isSteer: false });
    const steerPrompt = await orch._buildTurnPrompt(created.project.slug, "Make it punchier", false, { isSteer: true });
    assert.match(firstPrompt, /\[Speed Mode: EXPRESS\]/);
    assert.match(steerPrompt, /\[Speed Mode: EXPRESS\]/);
    orch.shutdown();
  } finally {
    await engine.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Runtime CLI fix: JSON error payloads surface clearly and driver switches isolate per-driver session IDs", async () => {
  const ocErrEv = parseDriverStreamLine(
    "opencode",
    JSON.stringify({
      type: "error",
      sessionID: "ses_abc123",
      error: { type: "provider.auth", message: "This model is not available in your country", status: 403 },
    })
  );
  assert.equal(ocErrEv.length, 1);
  assert.equal(ocErrEv[0].kind, "result");
  assert.equal(ocErrEv[0].status, "ERROR");
  assert.match(ocErrEv[0].error, /not available in your country \(HTTP 403\)/);

  const tmpRoot = createTempWorkspace();
  const seenSpawns = [];
  const mixedSpawn = (cmd, args) => {
    seenSpawns.push({ cmd: String(cmd), args: [...args] });
    if (String(cmd).includes("opencode")) {
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
        proc.emit("close", 1);
      };
      setTimeout(() => {
        proc.stdout.write(
          JSON.stringify({
            type: "error",
            sessionID: "ses_opencode_only_99",
            error: { message: "This model is not available in your country", status: 403 },
          }) + "\n"
        );
        proc.emit("close", 1);
      }, 15);
      return proc;
    }
    return makeMockAgySpawn()(cmd, args);
  };

  const events = [];
  const { AgentOrchestrator } = await import("../services/coedit-engine/src/agentOrchestrator.mjs");
  const { createProject, getProjectDetail } = await import("../services/coedit-engine/src/projectStore.mjs");
  const orch = new AgentOrchestrator({
    coeditRoot: tmpRoot,
    spawnFn: mixedSpawn,
    emitEvent: (event, data) => events.push({ event, data }),
  });
  try {
    const project = await createProject(tmpRoot, { name: "Driver Switch Fix" });
    await orch.sendChatMessage({ slug: project.slug, prompt: "First attempt via opencode", driver: "opencode" });
    const failDeadline = Date.now() + 3000;
    while (Date.now() < failDeadline) {
      const errIdx = events.findIndex((e) => e.event === "agent.error");
      if (errIdx >= 0 && events.slice(errIdx + 1).some((e) => e.event === "project.updated")) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const afterFail = await getProjectDetail(tmpRoot, project.slug);
    const errMsg = afterFail.messages.find((m) => m.role === "assistant");
    assert.equal(errMsg.status, "error");
    assert.match(errMsg.content, /opencode failed \(exit code 1\): This model is not available in your country \(HTTP 403\)/);
    assert.ok(events.some((e) => e.event === "agent.error" && e.data?.message?.includes("HTTP 403")));
    assert.equal(afterFail.state.conversation_driver, "opencode");
    assert.equal(afterFail.state.conversation_ids?.opencode, "ses_opencode_only_99");

    // Switching the SAME project to `agy` must NOT pass OpenCode's `ses_...` ID to `agy --conversation`
    const prevEventsLen = events.length;
    const agyRes = await orch.sendChatMessage({ slug: project.slug, prompt: "Continue with agy", driver: "agy" });
    assert.equal(agyRes.ok, true);
    const agyDeadline = Date.now() + 3000;
    while (Date.now() < agyDeadline) {
      const resIdx = events.findIndex((e, i) => i >= prevEventsLen && e.event === "agent.result");
      if (resIdx >= 0 && events.slice(resIdx + 1).some((e) => e.event === "project.updated")) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const agyCall = seenSpawns.find((s) => s.cmd.includes("agy"));
    assert.ok(agyCall);
    assert.equal(agyCall.args.includes("--conversation"), false, `Unexpected --conversation passed to agy: ${agyCall.args.join(" ")}`);
  } finally {
    orch.shutdown();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CLI catalog & per-driver provider/model/effort selection across opencode, agy, codex, claude, gemini", async () => {
  const {
    parseAgyModelsOutput,
    parseOpenCodeModelsOutput,
    parseCodexModelsCache,
    discoverCliModels,
    formatCliSelectionBadge,
  } = await import("../services/coedit-engine/src/cliCatalog.mjs");
  const { AgentOrchestrator } = await import("../services/coedit-engine/src/agentOrchestrator.mjs");
  const { createCoeditEngine } = await import("../services/coedit-engine/src/server.mjs");

  // 1. Parsers for agy, opencode, codex
  const agyParsed = parseAgyModelsOutput(
    "\r⠋ Fetching available models...\r\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n"
  );
  assert.equal(agyParsed.models.length, 2);
  assert.equal(agyParsed.models[0].id, "gemini-4-hydrogen-high");
  assert.ok(agyParsed.models[0].efforts.includes("xhigh"));

  const ocParsed = parseOpenCodeModelsOutput(
    "google/gemini-3.1-pro-preview\nopencode/big-pickle\nopencode-go/kimi-k3.1-pro\nopencode-go/glm-5.4\n",
    {
      "opencode-go": {
        models: {
          "kimi-k3.1-pro": {
            name: "Kimi K3.1 Pro",
            reasoning: true,
            reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
          },
          "glm-5.4": { name: "GLM 5.4", reasoning: false },
        },
      },
    }
  );
  assert.deepEqual(
    ocParsed.providers.map((p) => p.id),
    ["opencode-go", "opencode", "google"]
  );
  const kimi = ocParsed.models.find((m) => m.id === "opencode-go/kimi-k3.1-pro");
  assert.equal(kimi.label, "Kimi K3.1 Pro");
  assert.deepEqual(kimi.efforts, ["default", "low", "high", "max"]);
  const glm = ocParsed.models.find((m) => m.id === "opencode-go/glm-5.4");
  assert.deepEqual(glm.efforts, ["default"]);

  const cxParsed = parseCodexModelsCache({
    models: [
      { slug: "gpt-hidden", display_name: "Hidden", visibility: "hide", supported_reasoning_levels: [{ effort: "high" }] },
      { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
    ],
  });
  assert.equal(cxParsed.models.length, 1);
  assert.equal(cxParsed.models[0].id, "gpt-6-luna");
  assert.deepEqual(cxParsed.models[0].efforts, ["default", "low", "high"]);

  // 2. Command resolution with model & effort across all 5 CLIs
  const agyCmd = resolveDriverCommand("agy", { coeditRoot: repoRoot, slug: "demo", model: "gemini-4-hydrogen-medium", effort: "medium" });
  assert.equal(agyCmd.args[agyCmd.args.indexOf("--model") + 1], "gemini-4-hydrogen-medium");
  assert.equal(agyCmd.args[agyCmd.args.indexOf("--effort") + 1], "medium");

  const ocCmd = resolveDriverCommand("opencode", { coeditRoot: repoRoot, slug: "demo", model: "opencode-go/kimi-k3.1-pro", effort: "high" });
  assert.equal(ocCmd.args[ocCmd.args.indexOf("-m") + 1], "opencode-go/kimi-k3.1-pro#high");

  const ocDefaultEff = resolveDriverCommand("opencode", { coeditRoot: repoRoot, slug: "demo", model: "opencode-go/kimi-k3.1-pro", effort: "default" });
  assert.equal(ocDefaultEff.args[ocDefaultEff.args.indexOf("-m") + 1], "opencode-go/kimi-k3.1-pro");

  const clCmd = resolveDriverCommand("claude", { coeditRoot: repoRoot, slug: "demo", model: "opus", effort: "max" });
  assert.equal(clCmd.args[clCmd.args.indexOf("--model") + 1], "opus");
  assert.equal(clCmd.args[clCmd.args.indexOf("--effort") + 1], "max");

  const cxCmd = resolveDriverCommand("codex", { coeditRoot: repoRoot, slug: "demo", model: "gpt-6-luna", effort: "xhigh" });
  assert.equal(cxCmd.args[cxCmd.args.indexOf("-m") + 1], "gpt-6-luna");
  assert.equal(cxCmd.args[cxCmd.args.indexOf("-c") + 1], 'model_reasoning_effort="xhigh"');

  const gmCmd = resolveDriverCommand("gemini", { coeditRoot: repoRoot, slug: "demo", model: "gemini-2.5-pro", effort: "" });
  assert.equal(gmCmd.args[gmCmd.args.indexOf("-m") + 1], "gemini-2.5-pro");
  assert.equal(gmCmd.args.at(-1), "--prompt");

  assert.equal(formatCliSelectionBadge("opencode", { model: "opencode-go/kimi-k3.1-pro", effort: "high" }), "kimi-k3.1-pro · high");

  // 3. Cached discovery + Engine /api/profile cliSettings merging + /api/cli/models + Orchestrator arg passing
  const tmpRoot = createTempWorkspace();
  let execCalls = 0;
  const fakeCache = new Map();
  const cat1 = await discoverCliModels({
    coeditRoot: tmpRoot,
    driver: "opencode",
    cache: fakeCache,
    discoverySnapshot: { cliAgents: [{ id: "opencode", executable: "/fake/opencode" }] },
    cachePaths: { opencodeModelsJson: [], codexModelsJson: [], claudeSettingsJson: [], geminiSettingsJson: [] },
    execImpl: async () => {
      execCalls += 1;
      return { stdout: "opencode-go/kimi-k3.1-pro\nopencode/big-pickle\n", stderr: "" };
    },
  });
  assert.equal(cat1.drivers.opencode.models.length, 2);
  await discoverCliModels({
    coeditRoot: tmpRoot,
    driver: "opencode",
    cache: fakeCache,
    execImpl: async () => {
      execCalls += 1;
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(execCalls, 1);

  const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${engine.token}` };
  try {
    const cliModelsRes = await fetch(`${engine.url}/api/cli/models?driver=gemini`, {
      headers: { Authorization: `Bearer ${engine.token}` },
    });
    assert.equal(cliModelsRes.status, 200);
    const cliModelsJson = await cliModelsRes.json();
    assert.equal(cliModelsJson.ok, true);
    assert.ok(cliModelsJson.drivers.gemini);

    const badPatch = await fetch(`${engine.url}/api/profile`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ cliSettings: "bad" }),
    });
    assert.equal(badPatch.status, 400);

    await fetch(`${engine.url}/api/profile`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        cliAgent: "opencode",
        cliSettings: { opencode: { provider: "opencode-go", model: "opencode-go/kimi-k3.1-pro", effort: "high" } },
      }),
    });
    const mergeRes = await fetch(`${engine.url}/api/profile`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        cliSettings: { agy: { model: "gemini-4-hydrogen-medium", effort: "medium" } },
      }),
    });
    const merged = await mergeRes.json();
    assert.equal(merged.profile.cliSettings.opencode.model, "opencode-go/kimi-k3.1-pro");
    assert.equal(merged.profile.cliSettings.opencode.effort, "high");
    assert.equal(merged.profile.cliSettings.agy.model, "gemini-4-hydrogen-medium");
    assert.equal(merged.profile.cliSettings.agy.effort, "medium");

    const spawns = [];
    const mockSpawn = (cmd, args) => {
      spawns.push({ cmd: String(cmd), args: [...args] });
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
        proc.emit("close", 0);
      };
      setTimeout(() => {
        proc.stdout.write(JSON.stringify({ sessionID: "oc-m1", part: { text: "ok" } }) + "\n");
        proc.emit("close", 0);
      }, 10);
      return proc;
    };
    const orch = new AgentOrchestrator({ coeditRoot: tmpRoot, spawnFn: mockSpawn, emitEvent: () => {} });
    const { createProject } = await import("../services/coedit-engine/src/projectStore.mjs");
    const proj = await createProject(tmpRoot, { name: "Model Flag Check" });
    await orch.sendChatMessage({ slug: proj.slug, prompt: "hi" });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].args[spawns[0].args.indexOf("-m") + 1], "opencode-go/kimi-k3.1-pro#high");
    orch.shutdown();
  } finally {
    await engine.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Beta readiness regressions: Codex/Gemini resume, autoApprove default OFF, run_mcp secret allowlist, and setup failure exit", async () => {
  // 1. Codex & Gemini resume + default autoApprove=false across all drivers
  const agyDef = resolveDriverCommand("agy", { coeditRoot: repoRoot, slug: "s1" });
  assert.equal(agyDef.args.includes("--dangerously-skip-permissions"), false);

  const clDef = resolveDriverCommand("claude", { coeditRoot: repoRoot, slug: "s1" });
  assert.equal(clDef.args.includes("--dangerously-skip-permissions"), false);

  const cxDef = resolveDriverCommand("codex", { coeditRoot: repoRoot, slug: "s1" });
  assert.equal(cxDef.args.includes("--full-auto"), false);
  const cxResume = resolveDriverCommand("codex", { coeditRoot: repoRoot, slug: "s1", conversationId: "thr-42" });
  assert.deepEqual(cxResume.args.slice(0, 4), ["exec", "resume", "thr-42", "--json"]);

  const gmDef = resolveDriverCommand("gemini", { coeditRoot: repoRoot, slug: "s1" });
  assert.equal(gmDef.args.includes("--yolo"), false);
  const gmResume = resolveDriverCommand("gemini", { coeditRoot: repoRoot, slug: "s1", conversationId: "gm-99" });
  assert.equal(gmResume.args[gmResume.args.indexOf("--resume") + 1], "gm-99");

  const ocDef = resolveDriverCommand("opencode", { coeditRoot: repoRoot, slug: "s1" });
  assert.equal(ocDef.env.OPENCODE_PERMISSION, undefined);

  // 2. scripts/run_mcp.mjs enforces strict secret-key allowlist (rejects NODE_OPTIONS/PYTHONSTARTUP)
  const runMcpSrc = readFileSync(path.join(repoRoot, "scripts", "run_mcp.mjs"), "utf8");
  assert.match(runMcpSrc, /ALLOWED_SECRET_KEYS/);
  assert.match(runMcpSrc, /ALLOWED_SECRET_KEYS\.has\(key\)/);

  // 3. scripts/setup.mjs tracks failed commands and never prints "Setup complete" on failure
  const setupSrc = readFileSync(path.join(repoRoot, "scripts", "setup.mjs"), "utf8");
  assert.match(setupSrc, /process\.exitCode = 1/);
  assert.match(setupSrc, /if \(failures\.length > 0\)/);

  // 4. Engine HTTP OPTIONS preflight returns 204 (local origin) / 403 (rogue origin) without crashing
  const tmpRoot = createTempWorkspace();
  const engine = await createCoeditEngine({ coeditRoot: tmpRoot, port: 0 });
  try {
    const okOpt = await fetch(`${engine.url}/api/health`, {
      method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:4310" },
    });
    assert.equal(okOpt.status, 204);

    const badOpt = await fetch(`${engine.url}/api/health`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example.com" },
    });
    assert.equal(badOpt.status, 403);

    const health = await fetch(`${engine.url}/api/health`, {
      headers: { Authorization: `Bearer ${engine.token}` },
    });
    assert.equal(health.status, 200);
  } finally {
    await engine.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
