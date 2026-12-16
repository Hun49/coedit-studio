# CoEdit Studio — Read-Only Engineering Audit (`AUDIT.md`)

> **Surveyed:** 2026-12-15 · **Remediation & Re-Audit Verified:** 2026-12-16  
> **Version:** `0.5.0-beta.1` (`package.json`, `coedit-desktop`, `coedit-engine`, `@coedit/client`) / `0.5.0b1` (`pyproject.toml`)  
> **Scope:** Whole-repository audit and remediation across Engine (`services/coedit-engine`), Desktop Shell & UI (`apps/coedit-desktop`, `packages/coedit-client`), Python MCP Suite & Addon (`mcp-servers`), Hooks & CLI scripts (`scripts`, `plugins/coedit`), Dependency Manifests, and Test Suites (`tests`).  
> **Methodology:** Baseline audit (`elevate`, `ork-explore` / `ork-assess`, `assess`, `security-patterns`), phased fixes across sections `1`–`7`, and full final re-audit verification. See Section 8 below for verified remediation status.

---

## Executive Summary

CoEdit Studio establishes a clean local-first foundation: strict loopback binding (`127.0.0.1`), atomic `.tmp` + `rename` writes in the primary project stores, canonical symlink/realpath media checks, SHA-256 verification for downloaded runtimes (`node`, `uv`, `ffmpeg`), fail-closed Stop/PreToolUse hook structure, and type-matched Vision QA enforcement.

At the same time, the system exhibits systemic growing pains across its **dual-runtime Node/Python state boundary**, **unhardened loopback web surface**, **non-`agy` CLI driver adapters**, **per-request synchronous/subprocess overhead**, and **packaging/dependency drift**. Notably, installing/running tools inside a workspace path containing trailing whitespace (observed directly at `/Users/hunwork/Documents/Work/CoEdit `) exposes multiple latent path-handling defects, including standalone `server.mjs` exiting silently without binding a port.

---

## 1. Architecture (Top 5 Critical Weaknesses)

### 1.1 Dual-Language State & Lock Split-Brain Between Node Engine and Python Store
- **Location:** `services/coedit-engine/src/server.mjs:724-756, 897-945`, `services/coedit-engine/src/toolManager.mjs:577-597`, `mcp-servers/common/consent_store.py:167-260, 703-789`
- **Proof:**
  ```js
  // services/coedit-engine/src/server.mjs:732-740
  const cur = readCoeditStateFiles(activeRoot).consent || { grants: {} };
  cur.grants = cur.grants || {};
  cur.grants[appName] = { /* ... */ };
  await writeJsonAtomic(path.join(coeditDir, "consent.json"), cur);
  ```
  ```js
  // services/coedit-engine/src/server.mjs:897-900
  const out = await runPythonStoreCall(
    activeRoot,
    pyCode,
    [JSON.stringify({ slug, checkpoint: body.checkpoint, /* ... */ })],
    { COEDIT_UI_APPROVAL_SECRET: uiApprovalSecret }
  );
  ```
- **Verified:** `grep -rn "consent\.json" services/coedit-engine/src/*.mjs mcp-servers/common/*.py` shows Node writing `.coedit/consent.json` at `server.mjs:363, 525, 740` and `.coedit/capability_requests.json` at `server.mjs:615, 642, 652, 663, 679` without acquiring Python's `consent.mutex` or `capabilities.mutex` (`consent_store.py:260, 788`). Meanwhile, `classifyTrustTier` (`toolManager.mjs:577-597`) is re-implemented separately from `_classify_capability_trust` (`consent_store.py:703-723`).
- **Why:** Concurrent writes from an MCP Python tool call and a UI/API mutation overwrite each other's updates in `consent.json` or `capability_requests.json`, and policy changes must be maintained identically in two languages.
- **Do:** Consolidate `.coedit/` JSON mutations and trust-tier classification behind a single authoritative store (either a thin local RPC worker in Python or pure Node store), eliminating ad-hoc `python -c` bridge calls and dual-ledger race windows.
- **Effort:** L · **Impact:** L

### 1.2 Incomplete Non-`agy` CLI Driver Adapters
- **Location:** `services/coedit-engine/src/agentOrchestrator.mjs:191-212, 596-684`
- **Proof:**
  ```js
  // services/coedit-engine/src/agentOrchestrator.mjs:191-209
  if (d === "opencode") {
    const exe = findBinary(isWin ? ["opencode.exe", "opencode"] : ["opencode"], env) || "opencode";
    return { exe, args: ["run", "--format", "json"], env, warmStream: false };
  }
  if (d === "claude") {
    const exe = findBinary(isWin ? ["claude.exe", "claude.cmd", "claude"] : ["claude"], env) || "claude";
    return { exe, args: ["-p", "--output-format", "stream-json", "--verbose"], env, warmStream: false };
  }
  ```
  ```js
  // services/coedit-engine/src/agentOrchestrator.mjs:639-650
  const j = JSON.parse(clean);
  const txt = j?.part?.text || j?.text_delta || j?.delta || j?.result?.response || "";
  if (j?.sessionID || j?.conversation_id) { /* ... */ }
  ```
- **Verified:** Reading `agentOrchestrator.mjs:161-212` and `611-684` confirms `autoApprove` (`--dangerously-skip-permissions`) is only applied when `d === "agy"` (`line 182`), whereas `claude` (`stream-json` emits `type: "assistant"` / `message.content` / `result` string), `codex`, and `gemini` (`--prompt`) lack driver-specific JSON parsers, tool/subagent event extractors, and error-event listeners.
- **Why:** Selecting OpenCode, Claude Code, Codex, or Gemini in Settings degrades silently into raw/dropped JSON events, missing live subagent/tool cards, and non-functioning permission modes.
- **Do:** Introduce per-driver adapter modules (`normalizeStreamEvent`, `buildArgs({ autoApprove, conversationId })`, and `parseToolCallouts`) behind a uniform driver interface.
- **Effort:** M · **Impact:** L

### 1.3 Dead Shell RCE API Surface Left Active After Terminal UI Removal
- **Location:** `services/coedit-engine/src/server.mjs:961-989`, `services/coedit-engine/src/terminalBridge.mjs:8-191`, `packages/coedit-client/src/index.mjs:210-222`
- **Proof:**
  ```js
  // services/coedit-engine/src/server.mjs:961-971
  if (req.method === "POST" && subRoute === "shell") {
    const body = await readJsonBody(req);
    const started = runProjectShellCommand({
      coeditRoot: activeRoot,
      slug,
      commandLine: body.command || "",
      onData: (ev) => broadcast("console.data", { slug, ...ev }),
    });
    sendJson(res, started.ok ? 200 : 400, { ok: started.ok, runId: started.runId, error: started.error });
    return;
  }
  ```
- **Verified:** User removed terminal controls from the desktop UI, yet `server.mjs:961-988` still exposes `/api/projects/:slug/shell`, `/shell/stop`, and `/open-terminal`, and `@coedit/client` still publishes `runShell`, `stopShell`, and `openTerminal` (`index.mjs:210-222`).
- **Why:** Leaving unreferenced interactive shell-execution endpoints mounted widens attack surface and couples engine lifecycle (`stopAllProjectShells`, `terminalBridge.mjs`) to unused capabilities.
- **Do:** Remove `/shell`, `/shell/stop`, and `/open-terminal` routes (or gate them behind an explicit disabled-by-default config flag) and prune the matching SDK methods.
- **Effort:** S · **Impact:** M

### 1.4 Coupled Desktop Packaging Relying on Implicit Dependency Hoisting & Dead Bundle Deps
- **Location:** `apps/coedit-desktop/package.json:24-28`, `apps/coedit-desktop/scripts/prepare_bundle.mjs:17-39`, `services/coedit-engine/package.json:12-15`
- **Proof:**
  ```json
  // apps/coedit-desktop/package.json:24-28
  "dependencies": {
    "busboy": "^1.6.0",
    "dompurify": "^3.2.5",
    "ws": "^8.18.0"
  },
  ```
  ```js
  // apps/coedit-desktop/scripts/prepare_bundle.mjs:21-38
  cpSync(
    path.join(repoRoot, "services", "coedit-engine", "src"),
    path.join(bundleDir, "services", "coedit-engine", "src"),
    { recursive: true }
  );
  ```
- **Verified:** `grep -rn "DOMPurify\|dompurify" . --exclude-dir=node_modules --exclude-dir=.venv --exclude-dir=.git --exclude-dir=dist` returns only `apps/coedit-desktop/package.json` and `package-lock.json` (`0` source imports). Neither `services/coedit-engine/node_modules` nor `packages/coedit-client` workspace links are copied by `prepare_bundle.mjs`; packaged `coedit-engine` resolves `busboy`/`ws` solely by walking upward into `app.asar/node_modules`.
- **Why:** Dependency drift between `apps/coedit-desktop` and `services/coedit-engine` can silently break packaged builds while dev builds pass, and dead packages (`dompurify`, unused root `@modelcontextprotocol/sdk` at runtime) bloat installers and lockfiles.
- **Do:** Convert the Node packages into explicit workspaces (or install `coedit-engine`'s own runtime deps inside `.bundle`), remove unused `dompurify`, and decouple template-only `@modelcontextprotocol/sdk` from the root runtime.
- **Effort:** M · **Impact:** M

### 1.5 Static Hook Enforcement Bound Only to Antigravity Tool Names & Hardcoded Allowlists
- **Location:** `scripts/hooks/safety_guard.mjs:47-62, 323, 365-398`, `plugins/coedit/hooks.json:1-41`
- **Proof:**
  ```js
  // scripts/hooks/safety_guard.mjs:323
  if (toolName === "run_command" || toolName.endsWith("run_command")) {
    const cmdLine = String(args.CommandLine || args.command || "");
  ```
  ```js
  // scripts/hooks/safety_guard.mjs:365-372
  if (!matchesAnyOp(toolName, PC_CONTROL_READ_OPS)) {
    const isGatedTool =
      matchesAnyOp(toolName, PC_CONTROL_WRITE_OPS) ||
      isConditionallyGatedWrite(toolName, args) ||
      toolName.includes("pc_control") ||
  ```
- **Verified:** `grep -rn "safety_guard\|qa_stop_hook\|preflight_hook" .mcp.json .cursor/ opencode.json .claude/` returns `# (no matches)`. Inside `safety_guard.mjs`, only `run_command` is matched on line 323 (no `Bash`, `bash`, `shell`, or `run_shell_command`), `PC_CONTROL_WRITE_OPS` is a static list, and placing `photoshop_build_poster`/`after_effects_build_comp` inside `PC_CONTROL_WRITE_OPS` (`lines 56-57`) shadows `isConditionallyGatedWrite` (`lines 161-163`), forcing `{ execute: false }` calls to still trigger `"ask"`.
- **Why:** Switching CoEdit Settings to Claude Code, OpenCode, or Codex leaves both PreToolUse safety guards and Stop QA hooks unmounted, and any newly scaffolded custom MCP tool not named `sync_ui_and_verify` bypasses hook-level consent checks unless blocked by server code.
- **Do:** Enforce consent/capability checks at the MCP server layer (fail closed by default for all scaffolded write tools), expand shell-tool matching (`Bash`, `bash`, `shell`, `run_command`), and generate matching hook configs for non-Antigravity CLIs if supported.
- **Effort:** M · **Impact:** L

---

## 2. Scalability (Top 5 Critical Weaknesses)

### 2.1 `GET /api/projects` Performs Synchronous `O(P · (M + F))` Full-Workspace Disk Reads
- **Location:** `services/coedit-engine/src/projectStore.mjs:122-188`
- **Proof:**
  ```js
  // services/coedit-engine/src/projectStore.mjs:159-163
  const transcript = readJsonSafe(path.join(projDir, "messages.json"), { messages: [] });
  const inputs = listBucketFiles(projDir, "inputs");
  const previews = listBucketFiles(projDir, "preview");
  const outputs = listBucketFiles(projDir, "outputs");
  const latestMedia = outputs[0] || previews[0] || inputs[0] || null;
  ```
- **Verified:** In `projectStore.mjs:146-188`, every call to `listProjects(activeRoot)` synchronously iterates every subdirectory of `projects/`, reads and parses every full `messages.json` solely for `transcript.messages.length` (`line 178`), and calls `readdirSync` + `statSync` across 3 media buckets per project on the Node event loop thread.
- **Why:** As project count `P` or conversation transcript size `M` grows, sidebar refreshes stall the entire Node engine process (delaying HTTP responses, WebSocket heartbeats, and file uploads).
- **Do:** Persist lightweight summary counters (`messageCount`, `inputsCount`, `previewsCount`, `outputsCount`, `latestThumbTarget`) in `project.json` on write, maintain an in-memory project index updated by lock/watcher handlers, and migrate `projectStore.mjs` directory scans to `fs/promises`.
- **Effort:** M · **Impact:** L

### 2.2 Reactive Polling Storm: Noisy `fs.watch` Triggers Redundant Full Refreshes
- **Location:** `services/coedit-engine/src/stateWatcher.mjs:40-60`, `apps/coedit-desktop/renderer/app.js:2820-2837`
- **Proof:**
  ```js
  // services/coedit-engine/src/stateWatcher.mjs:55-60
  safeWatch(projectsDir, (_eventType, filename) => {
    const clean = String(filename || "").replace(/\\/g, "/");
    const slug = clean.split("/")[0];
    if (!slug || slug.startsWith(".")) return;
    debounceEmit(`proj:${slug}`, () => onEvent("project.updated", { slug }));
  });
  ```
  ```js
  // apps/coedit-desktop/renderer/app.js:2820-2837
  client.on("project.updated", async (d) => {
    await refreshProjects();
    if (d.slug && d.slug === state.activeSlug) {
      await refreshActiveDetail({ preserveStreaming: true });
    }
  });
  client.on("tooling.updated", () => refreshTooling());
  client.on("consent.updated", () => refreshTooling());
  // ... qa.updated, ui_lock.updated, agent.subagents each call refreshTooling()
  ```
- **Verified:** Every intermediate file write in `working/`, upload `.part` writes, or `messages.json` updates under `projects/<slug>/` fires `project.updated` after 85ms, driving full `GET /api/projects` + `GET /api/projects/:slug` fetches; simultaneously, `ui_lock.updated`, `qa.updated`, `consent.updated`, `tooling.updated`, and `agent.subagents` all independently invoke `GET /api/tooling` (`runDeviceDiscovery` + skill/server disk scans).
- **Why:** Active multi-subagent rendering creates bursts of redundant HTTP traffic and full panel re-renders across the UI and engine.
- **Do:** Ignore `working/` and `.tmp`/`.part` churn in `stateWatcher`, push compact deltas in WebSocket event payloads (`project.summary`, `uiLock`, `workerUpdate`), and coalesce client-side `refreshTooling()` / `refreshProjects()` calls via single-flight debouncing.
- **Effort:** M · **Impact:** L

### 2.3 Quadratic Markdown Re-parsing and Full DOM Replacement During Streaming
- **Location:** `apps/coedit-desktop/renderer/app.js:863-952, 2751-2756`
- **Proof:**
  ```js
  // apps/coedit-desktop/renderer/app.js:873, 944-950, 2751-2756
  // line 2751:
  client.on("agent.delta", (d) => {
    if (d.slug !== state.activeSlug) return;
    state.streamingText += d.textDelta || "";
    if (state.busy) state.busyStatus = "Writing…";
    renderLiveBlock();
  });
  // line 944:
  slot.innerHTML = `<article class="msg-block msg-assistant"> ... ${text} </article>`;
  ```
- **Verified:** `renderLiveBlock()` (`app.js:894-952`) runs `renderStudioOverview()` and `renderMarkdown(state.streamingText)` on the entire buffer on every token delta; concurrently `renderActiveStage()` (`app.js:873`) overwrites `#messageList.innerHTML` completely on every `project.updated`.
- **Why:** Long agent outputs incur `O(T²)` CPU work and continuously tear down `<video>`/`<img>` DOM elements, resetting active media playback and scroll state.
- **Do:** Throttle/requestAnimationFrame streaming renders (at ~16–33ms intervals), update only the active text node/tail block during `agent.delta`, and key rendered message/media DOM nodes by `id`/`relPath` instead of rebuilding `#messageList.innerHTML`.
- **Effort:** M · **Impact:** M

### 2.4 Unbounded Workspace Caches, Config Backups, and Non-Evicted `qa_state.targets`
- **Location:** `services/coedit-engine/src/projectStore.mjs:269-274, 597-604`, `mcp-servers/common/consent_store.py:445-458`, `mcp-servers/common/agent_registry.py:29-35`
- **Proof:**
  ```js
  // services/coedit-engine/src/projectStore.mjs:269-274, 597-600
  export async function deleteProject(coeditRoot, slug) {
    const projDir = resolveInside(path.join(coeditRoot, "projects"), slug);
    if (!projDir || !existsSync(projDir)) return false;
    await rm(projDir, { recursive: true, force: true });
    return true;
  }
  ```
  ```python
  # mcp-servers/common/consent_store.py:445-458
  targets[resolved] = t_entry
  # ...
  state["history"] = history[-100:]
  ```
- **Verified:** Inspecting `.coedit/qa_state.json` on disk confirms `history_len=100` (`4113` total JSON lines) while `targets_len=69` has no eviction cap and `deleteProject` (`projectStore.mjs:269`) never calls `clear_project_qa_state` (only `reset_project_for_revision` and brief rejections in Python call it). Neither `.coedit/thumbs/` (`projectStore.mjs:599`) nor `.coedit/backups/` (`agent_registry.py:32`, `coedit_capcut/server.py:153`) has any pruning/TTL.
- **Why:** Long-lived workspaces accumulate orphaned thumbnails, config backups, and dead `qa_state.targets` keys indefinitely.
- **Do:** Prune missing files from `qa_state.targets` lazily and on `deleteProject`, enforce an LRU/size cap on `.coedit/thumbs/` and `.coedit/backups/`, and truncate old message archives cleanly.
- **Effort:** S · **Impact:** M

### 2.5 Stop Hook Full-Workspace Output Walk & Serial Cold Subprocess Spawning
- **Location:** `scripts/hooks/qa_stop_hook.mjs:54-87, 170-227`, `services/coedit-engine/src/server.mjs:105-144`
- **Proof:**
  ```js
  // scripts/hooks/qa_stop_hook.mjs:59-82
  for (const proj of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!proj.isDirectory() || proj.name.startsWith(".")) continue;
    const outDir = path.join(projectsDir, proj.name, "outputs");
    if (!existsSync(outDir)) continue;
    for (const f of readdirSync(outDir, { withFileTypes: true })) {
  ```
- **Verified:** Every agent Stop hook invocation synchronously scans `outputs/` of *all* projects in the workspace (not scoped to `COEDIT_PROJECT_SLUG` or touched files) within a 10s hook timeout (`plugins/coedit/hooks.json:37`), and `server.mjs:751, 897, 933` spawns a fresh Python process per checkpoint/revision/lock-release action.
- **Why:** Large multi-project workspaces push `qa_stop_hook` toward its 10s timeout even for unrelated chats, and synchronous cold Python spawns throttle backend responsiveness.
- **Do:** Scope Stop hook output verification to the active project when `COEDIT_PROJECT_SLUG` / payload context specifies one (falling back to cached/scoped scans), and replace per-request Python `-c` spawns with native Node logic or a persistent worker.
- **Effort:** M · **Impact:** M

---

## 3. Reliability (Top 5 Critical Weaknesses)

### 3.1 Missing `'error'` Listeners on Non-`agy` Child Processes, Static File Streams, and `CoEditClient` WebSocket
- **Location:** `services/coedit-engine/src/agentOrchestrator.mjs:611-682`, `services/coedit-engine/src/server.mjs:291, 865`, `packages/coedit-client/src/index.mjs:247-270`
- **Proof:**
  ```js
  // services/coedit-engine/src/agentOrchestrator.mjs:611-624, 662
  const child = this.spawnFn(spec.exe, runArgs, {
    cwd: this.coeditRoot,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  // ... only child.stdout, child.stderr, and child.on("close") attached; NO child.on("error")
  ```
  ```js
  // services/coedit-engine/src/server.mjs:291 & 865
  createReadStream(target).pipe(res);
  // ...
  createReadStream(thumb.filePath).pipe(res);
  ```
- **Verified:** `grep -n 'child\.on(' services/coedit-engine/src/agentOrchestrator.mjs` confirms line 662 has only `child.on("close", ...)` (whereas lines 742/750 and 800/811 have both `close` and `error`). Reading `packages/coedit-client/src/index.mjs:247-270` confirms `connectEvents` attaches `"open"`, `"message"`, and `"close"` with no `"error"` listener on `ws`.
- **Why:** Launching a missing non-`agy` CLI (`ENOENT`), hitting a deleted thumbnail/static file during streaming, or passing Node's `ws` client to `connectEvents` when connection refuses emits an unhandled `'error'` event that crashes the Node process or leaves `sess.busy = true` wedged forever.
- **Do:** Attach `.on("error", ...)` handlers cleanly on all spawned child processes (resetting `sess.busy = false` and draining queue), use `stream/promises` `pipeline` or explicit error/close cleanup on all `createReadStream` responses, and bind a safe `"error"` listener in `CoEditClient.connectEvents`.
- **Effort:** S · **Impact:** L

### 3.2 Concurrency Races in Multipart Filenames, Project Updates, and Capability Approvals
- **Location:** `services/coedit-engine/src/projectStore.mjs:258-274, 311-320, 410-446`, `services/coedit-engine/src/server.mjs:621-683`
- **Proof:**
  ```js
  // services/coedit-engine/src/projectStore.mjs:410-426
  const dest = uniqueDestPath(inputsDir, filename);
  const tmpDest = `${dest}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.part`;
  const outStream = createWriteStream(tmpDest);
  // ... asynchronously later after pipeline finishes:
  await rename(tmpDest, dest);
  ```
  ```js
  // services/coedit-engine/src/server.mjs:631-659
  const requests = [...(readCoeditStateFiles(activeRoot).capabilityRequests || [])];
  const target = requests.find((r) => r.id === id);
  // ...
  target.status = "installing";
  await writeJsonAtomic(reqPath, { requests });
  const installResult = await installApprovedCapability(target, { /* ... */ });
  ```
- **Verified:** Reading `projectStore.mjs:258-274` (`updateProjectTitle`, `deleteProject`) shows neither uses `withProjectLock`, whereas `appendProjectMessage` and `updateProjectJsonLocked` do (`grep -n withProjectLock` matched only lines 69, 86, 277). In `server.mjs:631-656`, no guard rejects `target.status === "installing"` or locks per `id` before launching `installApprovedCapability`. Likewise, `POST /api/servers` (`server.mjs:424`) and `POST /api/profile` (`server.mjs:469`) perform unsynchronized read-modify-write on `workspace_profile.json` (observed under concurrent load when rapid UI `cliDriverSelect` change + server toggle caused `cliAgent: "opencode"` to be dropped cleanly by an overlapping `/api/servers` write).
- **Why:** Uploading two files with the same basename in one multipart batch assigns identical `dest` paths before either `rename()` completes (silently overwriting one), unsynchronized profile/server writes and title renames clobber concurrent updates, and rapid double-clicks trigger parallel `git clone` / `npm install` races.
- **Do:** Reserve unique destination paths inside a synchronous per-project reservation set or `withProjectLock`, wrap `updateProjectTitle`/`deleteProject` in `withProjectLock` (aborting active sessions on delete), and serialize `/api/capabilities/decide` with an in-flight `Set` + status check.
- **Effort:** M · **Impact:** L

### 3.3 Network Hung-Fetch Deadlock, Non-Atomic Manifest Writes, and Sticky Sync Failures in Toolchain Management
- **Location:** `services/coedit-engine/src/toolManager.mjs:70-77, 197-228, 357-404`, `services/coedit-engine/src/agentOrchestrator.mjs:772-817`, `services/coedit-engine/src/server.mjs:511-560`
- **Proof:**
  ```js
  // services/coedit-engine/src/toolManager.mjs:70-77
  function writeJsonAtomicSync(filePath, data) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    rmSync(filePath, { force: true });
    cpSync(tmp, filePath);
    rmSync(tmp, { force: true });
  }
  ```
  ```js
  // services/coedit-engine/src/agentOrchestrator.mjs:772-790
  ensurePythonEnvironment() {
    if (this._venvSyncPromise) return this._venvSyncPromise;
    // ... never resets this._venvSyncPromise on error/non-zero exit
  ```
- **Verified:** Reading `toolManager.mjs:197-228` confirms `fetchImpl(url)` has no `signal` / timeout; lines 74–76 unlink `filePath` before `cpSync` (instead of `renameSync`); lines 361 and 392 rely on unpinned mutable release feeds (`evermeet.cx/.../release`, `BtbN/.../latest`). Reading `agentOrchestrator.mjs:772-817` confirms `_venvSyncPromise` is never cleared when `code !== 0` or `error` occurs.
- **Why:** A stalled network fetch leaves `activeToolchainJob` non-null permanently (`409 toolchain_install_in_progress`), an interrupted write corrupts `versions.json`/`installed_capabilities.json`, mutable FFmpeg release naming breaks installs on upstream updates, and a transient offline `uv sync` failure prevents automatic Python retry for the rest of the session.
- **Do:** Add `AbortSignal.timeout(...)` on all `fetch` calls and temp `.part` cleanup in `finally`, replace `rmSync`+`cpSync` with `renameSync`, pin FFmpeg release URLs/checksums with fallback mirrors, and clear `this._venvSyncPromise = null` when `ensurePythonEnvironment` fails.
- **Effort:** M · **Impact:** L

### 3.4 Missing Subprocess Timeouts, Single-Flight Thumbnail Dedup, and Stale Bundled Workspace Migration
- **Location:** `services/coedit-engine/src/server.mjs:124-144`, `services/coedit-engine/src/projectStore.mjs:606-637`, `apps/coedit-desktop/electron/main.mjs:38-49, 510-519`
- **Proof:**
  ```js
  // apps/coedit-desktop/electron/main.mjs:38-49
  function ensurePackagedStudioWorkspace(workspaceDir) {
    const bundleDir = path.join(resolveResourcesRoot(), "studio-bundle");
    if (!existsSync(bundleDir) || existsSync(path.join(workspaceDir, "AGENTS.md"))) {
      return;
    }
    try {
      cpSync(bundleDir, workspaceDir, { recursive: true, force: false });
      // ...
    } catch {}
  }
  ```
  ```js
  // services/coedit-engine/src/projectStore.mjs:606-617
  const env = buildAugmentedEnv();
  const ffmpeg = findBinary(process.platform === "win32" ? ["ffmpeg.exe", "ffmpeg"] : ["ffmpeg"], env);
  // ... spawn(ffmpeg, ...) with NO timeout and NO single-flight promise map
  ```
- **Verified:** Reading `server.mjs:124-144` confirms `runPythonStoreCall` has no timeout (`spawn(exe, ...)` can block indefinitely). Reading `main.mjs:38-49` confirms `ensurePackagedStudioWorkspace` skips all updates once `AGENTS.md` exists and silently swallows copy errors (`catch {}`), and `main.mjs:517` writes `coedit-shell.json` before `switchWorkspace` succeeds (`app.js:2175`).
- **Why:** Upgrading the packaged Electron app strands existing workspaces on outdated `mcp-servers/`, `scripts/`, and `.agents/` files; missing `runPythonStoreCall`/`ffmpeg` timeouts can hang HTTP handlers indefinitely; concurrent `<img src=".../thumb/...">` tags race two `ffmpeg` processes onto the same file.
- **Do:** Track a studio bundle version marker to refresh first-party bundled files safely on desktop upgrade, add timeouts to `runPythonStoreCall` and thumbnail `ffmpeg` with single-flight hash deduplication, and persist workspace preference only after `/api/workspace` returns `{ ok: true }`.
- **Effort:** M · **Impact:** M

### 3.5 Cross-Platform Runtime Gaps: Single-Instance Lock, Non-Recursive Linux Watchers, and Hardcoded Sleep in CapCut UI Sync
- **Location:** `apps/coedit-desktop/electron/main.mjs:553-589`, `services/coedit-engine/src/stateWatcher.mjs:27-37`, `mcp-servers/coedit_capcut/server.py:438-446`
- **Proof:**
  ```python
  # mcp-servers/coedit_capcut/server.py:443-445
  launched_by_coedit = True
  time.sleep(3.5)
  focused = focus_window("CapCut")
  ```
  ```js
  // services/coedit-engine/src/stateWatcher.mjs:30-37
  } catch {
    // Fallback non-recursive watch on platforms without recursive fs.watch (e.g. some Linux setups)
    try {
      const w = watch(dir, handler);
  ```
- **Verified:** `grep -rn "requestSingleInstanceLock" apps/coedit-desktop/electron/` returned `# (no matches)`. On Linux where Node `fs.watch(..., { recursive: true })` may throw on older kernels/Node configs, non-recursive `watch(projectsDir)` only sees top-level directory creation, missing nested `outputs/` / `messages.json` events; meanwhile CapCut cold launch uses a static `3.5s` sleep rather than readiness polling.
- **Do:** Add `app.requestSingleInstanceLock()` in `main.mjs`, poll `focus_window` with bounded backoff in `coedit_capcut`, and walk subdirectories (or watch `project.json` + `.coedit` top-level files explicitly) when `recursive: true` throws.
- **Effort:** M · **Impact:** M

---

## 4. Security (Top 5 Critical Weaknesses)

### 4.1 Weak CORS Origin Prefix Match, URL Query Tokens Across All API Routes, and Unchecked WS Origin
- **Location:** `services/coedit-engine/src/server.mjs:222-246, 1007-1019`, `packages/coedit-client/src/index.mjs:11-13, 166-176`
- **Proof:**
  ```js
  // services/coedit-engine/src/server.mjs:235-244
  const origin = req.headers.origin || "";
  const isLocalOrigin =
    origin === "null" ||
    origin.startsWith("http://127.0.0.1") ||
    origin.startsWith("http://localhost");
  if (isLocalOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  ```
  ```js
  // services/coedit-engine/src/server.mjs:1007-1013
  server.on("upgrade", (req, socket, head) => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    if (urlObj.pathname !== "/ws" || !isAuthorized(req, urlObj)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
  ```
- **Verified:** Lines 237–239 match `"null"` (sandboxed third-party `<iframe sandbox>`) and prefix strings without parsing `new URL(origin).hostname` (matching e.g. `http://localhost.attacker.example`), line 227 accepts `?token=` on all HTTP API routes instead of scoping query auth narrowly, and `upgrade` (`lines 1007-1019`) omits Origin validation.
- **Why:** Any malicious local/origin-spoofed domain (`http://localhost.evil.com` or sandboxed iframe) bypasses CORS origin checks, and `?token=` in HTTP URLs leaks the long-lived bearer secret into DevTools logs, browser history, and error traces.
- **Do:** Validate `origin` strictly by parsed URL (`protocol === "http:" && (hostname === "127.0.0.1" || hostname === "localhost")`), drop `origin === "null"`, validate `Origin` on WS upgrades, and exchange/use short-lived scoped tokens or `Authorization` headers only.
- **Effort:** S · **Impact:** L

### 4.2 Subprocess Environment Poisoning via Unfiltered `POST /api/providers` Secrets Vault
- **Location:** `services/coedit-engine/src/server.mjs:692-700`, `services/coedit-engine/src/envPath.mjs:36-56, 109-115`, `mcp-servers/common/consent_store.py:655-687`
- **Proof:**
  ```js
  // services/coedit-engine/src/envPath.mjs:41-46, 110-115
  for (const [rawK, rawV] of Object.entries(updates || {})) {
    const key = String(rawK || "").trim().replace(/[^A-Za-z0-9_]+/g, "");
    if (!key) continue;
    const val = String(rawV || "").replace(/[\r\n]/g, "").trim();
    if (val) cur[key] = val;
  // ...
  return {
    ...process.env,
    ...fileSecrets,
    ...extraEnv,
    PATH: parts.join(path.delimiter),
  };
  ```
- **Verified:** Neither `saveCoeditSecrets` (`envPath.mjs:36`) nor Python `save_coedit_secrets` (`consent_store.py:655`) restricts keys to known provider API keys (`GEMINI_API_KEY`, `HEYGEN_API_KEY`, `ELEVENLABS_API_KEY`), yet `buildAugmentedEnv` (`envPath.mjs:110-115`) merges `...fileSecrets` over `process.env` into every child process.
- **Why:** Writing keys like `NODE_OPTIONS`, `PYTHONSTARTUP`, `PYTHONPATH`, `LD_PRELOAD`, or `DYLD_INSERT_LIBRARIES` into `.coedit/secrets.env` achieves arbitrary code execution across Node, Python MCP servers, and CLI agents.
- **Do:** Enforce an explicit key allowlist (`ALLOWED_SECRET_KEYS`) in both `saveCoeditSecrets` (JS) and `save_coedit_secrets` (Python), rejecting unknown env var names.
- **Effort:** S · **Impact:** L

### 4.3 Un-sandboxed SVG XSS on `/api/projects/:slug/thumb/...` and Arbitrary Local File Exfiltration via `import-paths`
- **Location:** `services/coedit-engine/src/server.mjs:848-866`, `services/coedit-engine/src/projectStore.mjs:323-379, 590-592`, `mcp-servers/common/consent_store.py:390-599`
- **Proof:**
  ```js
  // services/coedit-engine/src/server.mjs:859-866
  const st = statSync(thumb.filePath);
  res.writeHead(200, {
    "Content-Type": thumb.contentType,
    "Content-Length": st.size,
    "Cache-Control": "public, max-age=3600",
  });
  createReadStream(thumb.filePath).pipe(res);
  ```
  ```js
  // services/coedit-engine/src/projectStore.mjs:333-346, 590-591
  // importFilePaths copies any readable local file with SUPPORTED_IMPORT_EXTS (includes .json, .txt, .svg)
  if (kind === "image") {
    return { ok: true, filePath: full, contentType: MIME_BY_EXT[path.extname(full).toLowerCase()] || "image/png" };
  ```
- **Verified:** Unlike `streamProjectMedia` (`projectStore.mjs:532-533, 552-553`), `/thumb/` (`server.mjs:860-864`) sets `Content-Type: image/svg+xml` without `Content-Security-Policy: sandbox; default-src 'none';` or `X-Content-Type-Options: nosniff`. Meanwhile, `importFilePaths` accepts arbitrary host paths (including `.json`/`.txt`/`.svg` outside `projects/`) without Electron dialog-selection tokens.
- **Why:** Opening or framing a malicious `.svg` thumbnail executes inline JavaScript in the `127.0.0.1` origin with full access to `window`/storage/API calls on that origin, and any authorized client can stage sensitive readable `.json`/`.txt` files into `inputs/`.
- **Do:** Send `Content-Security-Policy: sandbox; default-src 'none';` and `X-Content-Type-Options: nosniff` (and rasterize or force download on SVGs) in `/thumb/` and static responses, and restrict `import-paths` to paths returned by Electron's file-picker or validated user drop paths.
- **Effort:** S · **Impact:** L

### 4.4 Hook & UI Approval Bypass Vectors: Shell Tool Gaps, Unprotected `.coedit/` Governance Files, and Mutable `ui_session.json`
- **Location:** `scripts/hooks/safety_guard.mjs:323, 365-399`, `mcp-servers/common/project_store.py:53-75, 204-211`, `services/coedit-engine/src/agentOrchestrator.mjs:182-184`
- **Proof:**
  ```python
  # mcp-servers/common/project_store.py:53-57, 204-206
  def _resolve_approval_context() -> dict[str, Any]:
    ui_file = get_coedit_root() / ".coedit" / "ui_session.json"
    if not ui_file.exists():
      return {"ui_active": False, "ui_verified": False, "source": "agent_reported"}
  # ...
  if cp in {"brief_approved", "midway_preview"} and approved and ctx["ui_active"] and not ctx["ui_verified"]:
    return {"ok": False, "error": "ui_approval_required", /* ... */}
  ```
- **Verified:** `safety_guard.mjs` checks only `run_command` (`line 323`) — failing to gate `Bash`/`bash`/`shell` — and has zero rules blocking writes/deletes to `.coedit/consent.json`, `.coedit/qa_state.json`, or `.coedit/ui_session.json` by an agent running with `--dangerously-skip-permissions` (`agentOrchestrator.mjs:183`).
- **Why:** A prompt-injected turn running under non-Antigravity CLIs or deleting `.coedit/ui_session.json` / editing `.coedit/consent.json` directly on disk silently bypasses consent, binary-tamper, and UI checkpoint gates.
- **Do:** Add write-protection rules in `safety_guard.mjs` preventing agent file/shell tools from modifying `.coedit/{consent.json,qa_state.json,ui_session.json,secrets.env,capability_requests.json}`, store `ui_session.json` or HMAC signing keys outside the writable workspace root (e.g. Electron `userData`), and cover `Bash`/`bash`/`shell` in `safety_guard.mjs`.
- **Effort:** M · **Impact:** L

### 4.5 Supply-Chain Script Execution in `npm install -g`, Unpinned Upstream Releases, and Weak Raw-Exec Consent Scoping
- **Location:** `services/coedit-engine/src/toolManager.mjs:361-403, 430, 673`, `mcp-servers/coedit_blender/addons/coedit_blender_bridge.py:110-133`, `services/coedit-engine/src/terminalBridge.mjs:145`
- **Proof:**
  ```js
  // services/coedit-engine/src/toolManager.mjs:428-431
  const res = await runProcess(
    npmBin,
    ["install", "-g", "--no-audit", "--no-fund", "--prefix", npmGlobalDir, spec],
    { cwd: npmGlobalDir, env, spawnImpl, onLog }
  );
  ```
  ```python
  # mcp-servers/coedit_blender/addons/coedit_blender_bridge.py:114-120
  root_str = str(payload.get("coedit_root") or os.environ.get("COEDIT_ROOT") or "").strip()
  consent_file = Path(root_str) / ".coedit" / "consent.json"
  ```
- **Verified:** `grep -n "ignore-scripts" services/coedit-engine/src/toolManager.mjs` returned `# (no matches)`. In `coedit_blender_bridge.py:114`, `payload.get("coedit_root")` accepts any caller-supplied directory path to locate `.coedit/consent.json`; additionally, `terminalBridge.mjs:145` interpolates `targetDir` into single quotes without escaping `'` (unlike `line 135`). Also `installPortableFfmpeg` (`toolManager.mjs:392`) fetches GPL-licensed builds (`ffmpeg-n7.1-latest-*-gpl-7.1.zip`) via dynamic checksums rather than pinned tags/hashes.
- **Why:** Compromised npm lifecycle hooks execute immediately on capability approval, an authorized local caller can spoof `coedit_root` for raw `bpy` execution, unpinned upstream feeds trust runtime checksum responses from the same mirror, and Windows paths containing `'` break/inject in the fallback PowerShell launcher.
- **Do:** Evaluate `--ignore-scripts` (or explicit native-addon allowlisting) for `installNpmTool`, pin exact release versions + expected SHA-256 digests for portable binaries, verify LGPL vs GPL compliance for downloaded FFmpeg, require `coedit_blender_bridge` to read consent strictly from configured `COEDIT_ROOT` / home-dir ledger, and escape `'` in `terminalBridge.mjs:145`.
- **Effort:** M · **Impact:** M

---

## 5. Performance (Top 5 Critical Weaknesses)

### 5.1 Cold Python Subprocess Spawning on Interactive Engine API Endpoints
- **Location:** `services/coedit-engine/src/server.mjs:105-144, 751, 897, 933`, `services/coedit-engine/src/appScanner.mjs:265-275`
- **Proof:**
  ```js
  // services/coedit-engine/src/server.mjs:125-130, 897
  const child = spawn(exe, ["-c", pyScript, ...args], {
    cwd: coeditRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  ```
- **Verified:** `POST /api/ui-lock/release` (`server.mjs:751`), `POST /api/projects/:slug/checkpoint` (`server.mjs:897`), `POST /api/projects/:slug/revise` (`server.mjs:933`), and uncached `runDeviceDiscovery` (`appScanner.mjs:265`) each spawn a cold Python process (`exe -c ...`).
- **Why:** Every UI button click (brief approval, preview approval, revision reset, lock release) incurs full OS process creation + Python interpreter + stdlib/module import latency before updating JSON state on disk.
- **Do:** Keep state transitions in Node alongside `projectStore.mjs` (or reuse one warm stdio Python daemon) and execute pure-Node FS checks directly for discovery paths.
- **Effort:** M · **Impact:** M

### 5.2 Uncached Synchronous Re-Scanning of All Skills and MCP Servers on Every `/api/tooling`
- **Location:** `services/coedit-engine/src/server.mjs:396-418`, `services/coedit-engine/src/appScanner.mjs:114-207`
- **Proof:**
  ```js
  // services/coedit-engine/src/appScanner.mjs:124-135, 190-193
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    const text = readFileSync(skillFile, "utf8");
  // ...
  } else if (pyFile && existsSync(pyFile)) {
    const src = readFileSync(pyFile, "utf8");
    toolNames = [...src.matchAll(/@mcp\.tool\(\)\s*\ndef\s+([a-zA-Z0-9_]+)\s*\(/g)].map((m) => m[1]);
  ```
- **Verified:** Unlike `runDeviceDiscovery` (which caches for 30s), `listSkillsAndDomains` and `listConfiguredMcpServers` have no cache; every `GET /api/tooling` (triggered by `tooling.updated`, `consent.updated`, `qa.updated`, `ui_lock.updated`, `agent.subagents`, or Settings open) synchronously reads and regex-scans every `SKILL.md` and every MCP `server.py` / `server.mjs`.
- **Why:** Blocks the Node event loop synchronously with dozens of file reads per WebSocket state notification.
- **Do:** Memoize parsed skills/server tool inventories (invalidate only on `capabilities.updated` or `workspace` switch) and use async `fs/promises`.
- **Effort:** S · **Impact:** M

### 5.3 Frame-by-Frame Playwright Disk Screenshots & Pure-Python Per-Row Image Loops
- **Location:** `mcp-servers/coedit_genai/server.py:377-404`, `mcp-servers/coedit_media/server.py:989-994`
- **Proof:**
  ```python
  # mcp-servers/coedit_genai/server.py:379-393
  for idx in range(total_frames):
      t_sec = idx / float(fps)
      page.evaluate(/* ... */, t_sec)
      page.screenshot(path=str(tmp_dir / f"frame_{idx:05d}.png"), type="png")
  ```
  ```python
  # mcp-servers/coedit_media/server.py:991-993
  for y in range(int(height * 0.35), height):
      alpha = int(190 * ((y - height * 0.35) / max(1, height * 0.65)))
      odraw.line([(0, y), (width, y)], fill=(10, 14, 24, alpha))
  ```
- **Verified:** Reading `coedit_genai/server.py:379-393` shows `render_html_motion_frames` encodes a full PNG to disk (`up to 300s * 120fps = 36,000` files) on every frame sequentially via Playwright RPC before spawning `ffmpeg`. In `coedit_media/server.py:991-993`, `create_thumbnail_or_poster` iterates row-by-row in Python with `ImageDraw.line`.
- **Why:** High-fps HTML motion renders spend most wall-clock time on PNG compression + temp filesystem round-trips and slow down at 4K dimensions.
- **Do:** Stream raw/JPEG/PNG bytes straight into an open `ffmpeg -f image2pipe` stdin pipe for motion renders (avoiding thousands of temp PNG writes), and replace Python row-drawing in Pillow with `Image.linear_gradient("L")` + `putalpha`.
- **Effort:** M · **Impact:** M

### 5.4 Redundant Video Thumbnail Races and Multi-Pass Vision QC Decoding
- **Location:** `services/coedit-engine/src/projectStore.mjs:612-637`, `mcp-servers/coedit_vision/server.py:408-452, 555-575`
- **Proof:**
  ```js
  // services/coedit-engine/src/projectStore.mjs:601-617
  const thumbFile = path.join(thumbsDir, `${hash}.jpg`);
  if (existsSync(thumbFile) && statSync(thumbFile).size > 0) {
    return { ok: true, filePath: thumbFile, contentType: "image/jpeg" };
  }
  // ... spawns ffmpeg directly to thumbFile with no in-flight map
  ```
- **Verified:** `getOrCreateMediaThumbnail` does not coalesce concurrent requests for the same `hash`, nor write to `.tmp` before renaming into `thumbFile`. Separately, `inspect_video_qc` (`coedit_vision/server.py:390-452`) decodes the media file up to 3 separate times (`ffprobe` + video `blackdetect`/`freezedetect` pass + audio `silencedetect`/`ebur128` pass).
- **Why:** Rendering two preview cards or list rows for the same video triggers duplicate concurrent `ffmpeg` spawns racing over `thumbFile` (and risks serving a partially written JPEG), while Vision QC pays duplicate demux/decode time on long clips.
- **Do:** Add an in-memory `inflightThumbs` map keyed by `hash`, write thumbnails via atomic `.tmp` + `rename`, and combine audio/video QC or fast-seek filters where feasible.
- **Effort:** S · **Impact:** M

### 5.5 Electron GPU Compositing & Electron Main Blocking Sync File Reads at Boot
- **Location:** `apps/coedit-desktop/renderer/styles.css:202-203, 3584-3605`, `apps/coedit-desktop/electron/main.mjs:43-87, 456-460`, `services/coedit-engine/src/appScanner.mjs:238-248`
- **Proof:**
  ```js
  // services/coedit-engine/src/appScanner.mjs:238-248
  const cliAgents = cliSpecs.map((spec) => {
    const exe = findBinary(spec.bins, env);
    return { /* ... */ };
  });
  ```
- **Verified:** During startup and discovery, `findBinary` (`envPath.mjs:128`) falls back to synchronous `spawnSync("which"|"where", ...)` for each missing binary across `cliSpecs`, `rea`, `ffmpeg`, `ffprobe`, `playwright`, `browse`, `node`, `uv` (`appScanner.mjs:239-344`, blocking Electron's shared/engine thread when tools are absent), and CSS applies continuous `backdrop-filter: blur(...)` (`styles.css:203, 3585, 3605`) across glass overlays and streaming panels.
- **Why:** Missing CLIs trigger sequential synchronous `which`/`where` subprocess stalls during initial onboarding/boot.
- **Do:** Replace `spawnSync(which|where)` fallbacks with async `execAsync` or parallel cached PATH directory indexing once per scan, and ensure reduced-transparency / glass-off modes disable blur cleanly when hardware acceleration is absent.
- **Effort:** S · **Impact:** M

---

## 6. Dependency Conflicts & Fragile Runtime Paths

### 6.1 Dependency Conflicts & Manifest Drift
1. **`pyproject.toml` vs `.venv` vs Node MCP SDK mismatch**:
   - `pyproject.toml:9` declares `"mcp>=2.0.0"` (`uv pip list` shows `mcp 2.3.0`), whereas root `package.json:21` declares `"@modelcontextprotocol/sdk": "^1.12.1"` (`1.32.2` v1 installed, deprecated upstream in favor of `@modelcontextprotocol/server` v2 per `.agents/skills/mcp-builder/SKILL.md:63-66`) solely to support generated Node MCP templates (`mcp-servers/templates/node_mcp_server.mjs.tmpl`).
2. **Dead & duplicated dependencies in `apps/coedit-desktop`**:
   - `apps/coedit-desktop/package.json:26` ships `"dompurify": "^3.2.5"` (`3.5.1` resolved in `package-lock.json`), which has **zero imports anywhere in the codebase** (`grep` confirmed).
   - `apps/coedit-desktop/package.json` duplicates `"busboy": "^1.6.0"` and `"ws": "^8.18.0"` alongside `services/coedit-engine/package.json`, while `prepare_bundle.mjs` omits `services/coedit-engine/node_modules`, relying on implicit upward resolution in `app.asar`.
3. **Uninstalled optional Python extras required by advertised features**:
   - `uv pip list` shows **46 packages** installed in `.venv`; none of the `pyproject.toml` optional groups (`captions`: `faster-whisper>=1.1.0`, `motion`: `playwright>=1.49.0`, `vision`: `numpy>=1.26.0`) are installed by default `scripts/setup.mjs` (unless `--with-captions` / `--with-motion` flags are passed), and `numpy` has no setup flag at all.
4. **Remotion template isolation without lockfile**:
   - `templates/remotion-studio/package.json` pins `@remotion/cli: ^4.0.0`, `react: ^18.3.1`, `typescript: ^5.6.0` with no `package-lock.json` and no `node_modules/` until manual `npm install`.
5. **TypeScript declaration drift in `@coedit/client` + missing unified test/lint/type-check scripts**:
   - `packages/coedit-client/src/index.d.ts:59` (`status: "done" | "error" | "streaming"`) omits `"interrupted"` emitted by `agentOrchestrator.mjs:320`, and `completeSetup` (`index.d.ts:150-158`) omits `secrets` accepted by `server.mjs:366`.
   - Root `package.json:18` `"test"` runs Node tests only (`validate_repo.mjs`, `test_hooks_and_plugins.mjs`, `test_contract_audit.mjs`, `test_engine_backend.mjs`, `test_desktop_runtime_ui.mjs`) — skipping `pytest`, JS syntax checks, and TypeScript checks.

### 6.2 Fragile Runtime Paths Verified Directly
1. **Trailing-space path breaks standalone `server.mjs` CLI execution (`services/coedit-engine/src/server.mjs:1052`)**:
   - **Verified live:** Running `node services/coedit-engine/src/server.mjs --help` in `/Users/hunwork/Documents/Work/CoEdit ` produced **zero output and exited with code `0`** because `new URL(import.meta.url).pathname` URL-encodes spaces as `%20`, causing `path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)` to evaluate `false` whenever the repo path contains a space!
2. **`.strip()` / `.trim()` mutates workspace paths ending in whitespace (`coedit_blender_bridge.py:114`, `projectStore.mjs:334`)**:
   - `coedit_blender_bridge.py:114` calls `.strip()` on `COEDIT_ROOT`, dropping trailing spaces from `/Users/hunwork/Documents/Work/CoEdit ` so `.coedit/consent.json` lookup points to a nonexistent `/Users/hunwork/Documents/Work/CoEdit/.coedit/consent.json`. `projectStore.mjs:334` likewise trims `srcRaw` before `path.resolve`.
   - *(External tooling note observed during audit setup: `archify` CLI `code-analysis prepare` and `npm --prefix` failed with `ENOENT: lstat '/Users/hunwork/Documents/Work/CoEdit'` due to the workspace folder's trailing space.)*
3. **Regex tool parser misses `async def` and parameterized `@mcp.tool(...)` (`appScanner.mjs:192`)**:
   - `/@mcp\.tool\(\)\s*\ndef\s+([a-zA-Z0-9_]+)\s*\(/g` fails if a custom or future MCP tool uses `async def` or decorator options (`@mcp.tool(name=...)`), and `listConfiguredMcpServers` (`appScanner.mjs:169`) reads only `plugins/coedit/mcp_config.json`, ignoring servers added solely to `.mcp.json` or `opencode.json`.
4. **Windows fallback terminal quoting bug (`terminalBridge.mjs:145`)**:
   - Unescaped `targetDir` inside `cd '${targetDir}'` fails when Windows paths contain `'`.
5. **macOS `osascript` / AppleScript cold-launch timing (`coedit_capcut/server.py:444`) & `getOrCreateMediaThumbnail` missing `coeditRoot` (`projectStore.mjs:606`)**:
   - Thumbnail `ffmpeg` runs with `buildAugmentedEnv()` without passing `coeditRoot`, skipping project-local binaries/context, while `coedit_capcut` uses a fixed 3.5s sleep after launching CapCut.

---

## 7. Critical Test Gaps (Baseline Feeding Next Phase)

Inspecting `tests/` (`test_mcp_suite.py`, `test_subagents_and_lock.py`, `test_engine_backend.mjs`, `test_hooks_and_plugins.mjs`, `test_contract_audit.mjs`, `test_desktop_runtime_ui.mjs`) reveals unverified paths across core flows and edge cases:
- **Engine HTTP/WS API routes lacking integration tests:** `PATCH /api/projects/:slug` (rename), `DELETE /api/projects/:slug`, `POST /api/projects/:slug/upload` (multipart file upload + duplicate filenames + unsupported/oversized rejection), `POST /api/projects/:slug/abort`, `POST /api/projects/:slug/revise`, `POST /api/ui-lock/release`, `GET /api/projects/:slug/thumb/...` (SVG + missing file + unsupported kind `415`), invalid HTTP Range `416`, malformed JSON `400`, payload limit `413`.
- **Client SDK (`@coedit/client`) unit/integration coverage:** constructor validation, `HTTP` error wrapping (`err.status`/`err.payload`), WebSocket connect/reconnect/disconnect lifecycle, `mediaUrl`/`thumbUrl` construction.
- **Orchestrator & driver edge cases:** non-`agy` CLI drivers (`claude`, `codex`, `opencode`, `gemini`), `abortTurn` clearing queue + emitting `aborted_by_user`, `ensurePythonEnvironment` & `enqueueCustomAppProvisioning`.
- **Desktop Electron UI flows beyond Settings:** project creation/selection/rename/search palette (`⌘K`), composer file attachment + `sendCurrentPrompt` -> message persistence, preview/brief checkpoint UI actions.
- **Python MCP unit & edge coverage:** `coedit_vision` image/audio QC failure & aspect mismatch paths, `coedit_media` concatenation/ducking/thumbnail edge inputs, `coedit_resolve` missing API/file validation, `coedit_pc_control` Linux non-edit disclosure & malformed hotkey validation, `safety_guard`/`qa_stop_hook` edge cases (corrupt `qa_state.json`, symlinked outputs).

---

## First Move

**Patch `services/coedit-engine/src/server.mjs` + `agentOrchestrator.mjs` security & crash-safety boundaries (`4.1`–`4.3`, `3.1`, `6.2.1`)**

Fixing the CORS origin hostname check, `/thumb/` CSP sandbox header, `saveCoeditSecrets` env-key allowlist, non-`agy` `child.on("error")` handler, stream error handlers, and `fileURLToPath(import.meta.url)` `isMain` check closes all remote/origin-bypass XSS/RCE primitives and immediate Node crash paths in under a day (`S` effort, `L` impact) while unblocking standalone CLI engine execution in workspaces containing spaces.

---

## Dropped During Verification

- **"`streamProjectMedia` lacks symlink traversal protection or SVG sandboxing"** — *Dropped:* Re-reading `services/coedit-engine/src/projectStore.mjs:479-491, 533, 553` verified that `streamProjectMedia` already checks `realpathSync` against `realBucket` and emits `Content-Security-Policy: sandbox; default-src 'none';` on both `206` and `200` responses (only `/thumb/` at `server.mjs:859-866` lacks it).
- **"`scripts/run_mcp.mjs` allows arbitrary script path traversal via Node module argument"** — *Dropped:* Re-reading `scripts/run_mcp.mjs:107-114` verified `resolvedScript.startsWith(mcpRoot + path.sep)` already rejects Node `.mjs`/`.js` paths escaping `mcp-servers/`.
- **"`CoEditClient.connectEvents` has unbounded reconnect spin"** — *Dropped:* Re-reading `packages/coedit-client/src/index.mjs:265` verified exponential backoff is capped at `Math.min(8000, 400 * 2 ** this._reconnectAttempt)`.
- **"`coedit_capcut` overwrites encrypted CapCut drafts without backups"** — *Dropped:* Re-reading `mcp-servers/coedit_capcut/server.py:144-156` verified it rejects non-JSON encrypted drafts (`encrypted_draft_schema`) and backs up existing drafts via `shutil.copytree` prior to mutation.

---

## 8. Remediation & Final Re-Audit Status (Verified 2026-12-16)

All 7 sections of this audit (`Architecture`, `Scalability`, `Reliability`, `Security`, `Performance`, `Dependencies & Fragile Runtime Paths`, and `Critical Test Gaps`) plus a full post-fix re-audit pass have been addressed across the repository:

| Audit Section | Key Remediations Implemented & Verified |
|---|---|
| **1. Architecture** | Cross-runtime named file mutexes (`stateStore.mjs` <-> `consent_store.py`), shared trust catalog policy (`presets/trust_policy.json`), modular CLI driver adapters (`cliDrivers.mjs`), multi-tool discovery (`appScanner.mjs`), explicit desktop bundle dependency copying (`prepare_bundle.mjs`), and `fileURLToPath` `isMain` fix in `server.mjs`. |
| **2. Scalability** | Cached async project indexing (`projectStore.mjs`), orphan `qa_state.json` eviction + bounded backups (`prune_backup_entries`), filtered `stateWatcher.mjs` ignoring empty bucket dir creation & temp/working noise, native Node `releaseUiLockNative`, and warm persistent `pythonBridge.mjs`. |
| **3. Reliability** | WebSocket error handlers (`CoEditClient.connectEvents`), per-batch unique destination reservation on duplicate uploads, `downloadAndVerify` timeouts & `.part` cleanup, resettable `_venvSyncPromise` retry, adaptive CapCut focus polling (`coedit_capcut/server.py`), single-instance lock & safe upgrades (`main.mjs`, `bundleSync.mjs`), and Linux non-recursive watcher fallback. |
| **4. Security** | Strict `new URL` CORS + WS `Origin` 403 rejection, `?token=` restricted to `/ws` & read-only media/thumb routes, `ALLOWED_SECRET_KEYS` vault enforcement in JS & Python, SVG `/thumb/` `sandbox` CSP + `nosniff`, `import-paths` host exfiltration gate with Electron picker/drop authorization, out-of-workspace `~/.coedit/ui_sessions` mirror + hook tamper guard, `--ignore-scripts` default in `installNpmTool`, LGPL FFmpeg preference, and strict `COEDIT_ROOT` validation in `coedit_blender_bridge.py`. |
| **5. Performance** | Warm `pythonBridge` app discovery (`discover_all_creative_apps`), mtime-validated async `appScanner.mjs` tooling/discovery caching with generation-epoch invalidation, in-memory `ffmpeg -f image2pipe` streaming in `render_html_motion_frames`, vectorized Pillow `linear_gradient` scrim in `create_thumbnail_or_poster`, atomic `.tmp.jpg` coalesced video thumbnails, single-pass audio+video `inspect_video_qc`, async `findBinaryAsync` parallel discovery, and reduced-transparency rules for Settings dialogs. |
| **6. Dependencies & Fragile Paths** | Removed unused `dompurify` lockfile drift, updated `@coedit/client` TypeScript definitions (`index.d.ts`), added `--with-vision` & `--with-all` setup flags (`scripts/setup.mjs`) and unified root scripts (`test:py`, `test:all`, `check`), preserved trailing-space paths across JS & Python stores/tools, and hardened `@mcp.tool` regex & `agentOrchestrator.mjs` queue/env handling. |
| **7. Test Coverage & Re-Audit** | Fixed symlinked output bypass in `qa_stop_hook.mjs`, missing-FFmpeg null guard & shared audio QC parser in `coedit_vision/server.py`, empty bucket dir noise race in `stateWatcher.mjs`, `413` keep-alive connection close + `bundleRoot` PYTHONPATH in `agentOrchestrator.mjs`, WS listener/timer cleanup in `@coedit/client`, and added tests covering Client SDK, HTTP `400`/`413`/`416`/`404`/multipart edges, Orchestrator provisioning recovery, Electron Command Palette & Brief Approval UI flows, symlinked outputs, and Vision/Media/PC-control edge cases. |

### Final Verification Commands
- `npm test`: **30/30 passed** (`validate_repo.mjs` + `test_hooks_and_plugins.mjs` + `test_contract_audit.mjs` + `test_engine_backend.mjs` + `test_desktop_runtime_ui.mjs`)
- `npm run test:py` (`uv run pytest -v tests/`): **44/44 passed** (`test_mcp_edge_cases.py` + `test_mcp_suite.py` + `test_subagents_and_lock.py`)
- `npm run check`: **passed** (`validate_repo.mjs`, `audit_contracts.mjs --check`, `python -m compileall -q mcp-servers tests`)
- `agy plugin validate ./plugins/coedit`: **passed**
- `uv pip check`: **compatible** (46 packages)
- `tsc --noEmit --strict --target es2022 --skipLibCheck packages/coedit-client/src/index.d.ts` and ESLint on modified JS/MJS files: **exited `0`**
- **Note:** Remaining 5 external skill notices in `audit_contracts.mjs --check` (`ui-ux-pro-max`, `genie-4-live-world`, `tiktok-video-publishing`, `winui-devtools`) are expected optional external community skill references rather than bundled CoEdit skills.
