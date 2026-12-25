import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { buildAugmentedEnv, findBinary } from "./envPath.mjs";

const WORKER_SCRIPT = [
  "import json, os, sys",
  "from common.project_store import update_checkpoint, reset_project_for_revision",
  "from common.platform_paths import discover_all_creative_apps",
  "_ALLOWED_ENV = {'COEDIT_UI_APPROVAL_SECRET'}",
  "for raw in sys.stdin:",
  "    line = raw.strip()",
  "    if not line:",
  "        continue",
  "    req_id = None",
  "    prev_env = {}",
  "    try:",
  "        req = json.loads(line)",
  "        req_id = req.get('id')",
  "        op = req.get('op')",
  "        payload = req.get('payload') or {}",
  "        extra_env = req.get('env') or {}",
  "        for k, v in extra_env.items():",
  "            if k in _ALLOWED_ENV:",
  "                prev_env[k] = os.environ.get(k)",
  "                os.environ[k] = str(v)",
  "        if op == 'update_checkpoint':",
  "            res = update_checkpoint(",
  "                payload['slug'],",
  "                payload['checkpoint'],",
  "                bool(payload.get('approved', True)),",
  "                payload.get('artifact_paths'),",
  "                payload.get('notes', ''),",
  "            )",
  "        elif op == 'reset_project_for_revision':",
  "            res = reset_project_for_revision(",
  "                payload['slug'],",
  "                payload.get('scope', 'edit_only'),",
  "                payload.get('reason', ''),",
  "                bool(payload.get('archivePrevious', True)),",
  "            )",
  "        elif op == 'discover_all_creative_apps':",
  "            res = discover_all_creative_apps()",
  "        elif op == 'media_trim_concat_reframe':",
  "            from coedit_media.server import trim_concat_and_reframe",
  "            res = trim_concat_and_reframe(",
  "                clips=payload['clips'],",
  "                output_path=payload['output_path'],",
  "                width=int(payload.get('width', 1080)),",
  "                height=int(payload.get('height', 1920)),",
  "                fps=int(payload.get('fps', 30)),",
  "                audio_path=payload.get('audio_path'),",
  "                quality=payload.get('quality', 'final'),",
  "                title_text=payload.get('title_text', ''),",
  "            )",
  "        elif op == 'media_create_thumbnail':",
  "            from coedit_media.server import create_thumbnail_or_poster",
  "            res = create_thumbnail_or_poster(",
  "                output_path=payload['output_path'],",
  "                width=int(payload.get('width', 1280)),",
  "                height=int(payload.get('height', 720)),",
  "                background_image=payload.get('background_image'),",
  "                bg_color=payload.get('bg_color', '#0F172A'),",
  "                title_text=payload.get('title_text', ''),",
  "                subtitle_text=payload.get('subtitle_text', ''),",
  "                accent_color=payload.get('accent_color', '#38BDF8'),",
  "            )",
  "        elif op == 'vision_inspect_video_qc':",
  "            from coedit_vision.server import inspect_video_qc",
  "            res = inspect_video_qc(",
  "                video_path=payload['video_path'],",
  "                expected_aspect=payload.get('expected_aspect'),",
  "            )",
  "        elif op == 'vision_inspect_image_metrics':",
  "            from coedit_vision.server import inspect_image_metrics",
  "            res = inspect_image_metrics(image_path=payload['image_path'])",
  "        elif op == 'genai_render_html_motion_frames':",
  "            from coedit_genai.server import render_html_motion_frames",
  "            res = render_html_motion_frames(",
  "                html_path=payload['html_path'],",
  "                output_path=payload['output_path'],",
  "                width=int(payload.get('width', 1080)),",
  "                height=int(payload.get('height', 1920)),",
  "                fps=int(payload.get('fps', 60)),",
  "                duration_sec=float(payload.get('duration_sec', 5.0)),",
  "                mode=payload.get('mode', 'mp4'),",
  "                device_scale_factor=float(payload.get('device_scale_factor', 1.0)),",
  "                quality=payload.get('quality', 'final'),",
  "                parallel_workers=int(payload.get('parallel_workers', 3)),",
  "            )",
  "        elif op == 'tool_dispatch':",
  "            import importlib, inspect as _insp",
  "            tool_name = str(payload.get('tool_name') or '').strip()",
  "            targs = payload.get('args') if isinstance(payload.get('args'), dict) else {}",
  "            _SAFE_TOOLS = {",
  "                'probe_media': ('coedit_media.server', 'probe_media'),",
  "                'trim_concat_and_reframe': ('coedit_media.server', 'trim_concat_and_reframe'),",
  "                'apply_captions_and_look': ('coedit_media.server', 'apply_captions_and_look'),",
  "                'analyze_audio_beats': ('coedit_media.server', 'analyze_audio_beats'),",
  "                'auto_cut_to_beats': ('coedit_media.server', 'auto_cut_to_beats'),",
  "                'mix_audio_duck_normalize': ('coedit_media.server', 'mix_audio_duck_normalize'),",
  "                'create_thumbnail_or_poster': ('coedit_media.server', 'create_thumbnail_or_poster'),",
  "                'create_media_proxy': ('coedit_media.server', 'create_media_proxy'),",
  "                'extract_audio_from_media': ('coedit_media.server', 'extract_audio_from_media'),",
  "                'transcribe_captions': ('coedit_media.server', 'transcribe_captions'),",
  "                'export_timeline_interchange': ('coedit_media.server', 'export_timeline_interchange'),",
  "                'inspect_video_qc': ('coedit_vision.server', 'inspect_video_qc'),",
  "                'inspect_image_metrics': ('coedit_vision.server', 'inspect_image_metrics'),",
  "                'inspect_audio_qc': ('coedit_vision.server', 'inspect_audio_qc'),",
  "                'extract_contact_sheet': ('coedit_vision.server', 'extract_contact_sheet'),",
  "                'extract_cut_frames': ('coedit_vision.server', 'extract_cut_frames'),",
  "                'render_audio_waveform_png': ('coedit_vision.server', 'render_audio_waveform_png'),",
  "                'genai_status': ('coedit_genai.server', 'genai_status'),",
  "                'generate_image_gemini': ('coedit_genai.server', 'generate_image_gemini'),",
  "                'generate_speech_gemini': ('coedit_genai.server', 'generate_speech_gemini'),",
  "                'generate_video_gemini': ('coedit_genai.server', 'generate_video_gemini'),",
  "                'render_html_motion_frames': ('coedit_genai.server', 'render_html_motion_frames'),",
  "                'batch_generate_assets': ('coedit_genai.server', 'batch_generate_assets'),",
  "                'start_video_jobs': ('coedit_genai.server', 'start_video_jobs'),",
  "                'wait_for_video_jobs': ('coedit_genai.server', 'wait_for_video_jobs'),",
  "                'coedit_preflight_check': ('coedit_bootstrap.server', 'coedit_preflight_check'),",
  "                'discover_installed_apps': ('coedit_bootstrap.server', 'discover_installed_apps'),",
  "                'check_task_requirements': ('coedit_bootstrap.server', 'check_task_requirements'),",
  "                'check_os_permissions': ('coedit_pc_control.server', 'check_os_permissions'),",
  "                'get_project_state': ('coedit_bootstrap.server', 'get_project_state'),",
  "                'get_consent_status': ('coedit_pc_control.server', 'get_consent_status'),",
  "            }",
  "            target_spec = _SAFE_TOOLS.get(tool_name)",
  "            if not target_spec:",
  "                res = {'ok': False, 'error': f'tool_not_direct_allowlisted:{tool_name}'}",
  "            else:",
  "                mod = importlib.import_module(target_spec[0])",
  "                fn = getattr(mod, target_spec[1])",
  "                sig_params = set(_insp.signature(fn).parameters.keys())",
  "                clean_kwargs = {k: v for k, v in targs.items() if k in sig_params}",
  "                res = fn(**clean_kwargs)",
  "        else:",
  "            res = {'ok': False, 'error': f'unknown_worker_op:{op}'}",
  "        out = {'id': req_id, 'ok': True, 'result': res}",
  "    except Exception as exc:",
  "        out = {'id': req_id, 'ok': False, 'error': str(exc)}",
  "    finally:",
  "        for k, old_v in prev_env.items():",
  "            if old_v is None:",
  "                os.environ.pop(k, None)",
  "            else:",
  "                os.environ[k] = old_v",
  "    sys.stdout.write(json.dumps(out) + '\\n')",
  "    sys.stdout.flush()",
].join("\n");

function resolvePythonExecutable(coeditRoot, bundleRoot) {
  const isWin = process.platform === "win32";
  const mcpPaths = [
    path.join(coeditRoot, "mcp-servers"),
    path.join(bundleRoot, "mcp-servers"),
  ].filter((p, idx, arr) => existsSync(p) && arr.indexOf(p) === idx);
  const env = buildAugmentedEnv(
    {
      COEDIT_ROOT: coeditRoot,
      PYTHONPATH: mcpPaths.join(path.delimiter),
    },
    coeditRoot
  );
  const venvRel = isWin ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
  const venvCandidates = [path.join(coeditRoot, venvRel), path.join(bundleRoot, venvRel)];
  const venvPy = venvCandidates.find((p) => existsSync(p));
  const exe = venvPy || findBinary(isWin ? ["python.exe"] : ["python3", "python"], env) || "python3";
  return { exe, env };
}

/**
 * Persistent warm JSON-lines worker wrapping `common.project_store` checkpoint and revision mutations.
 */
export function createPythonBridge({ coeditRoot, bundleRoot, spawnImpl = spawn } = {}) {
  let proc = null;
  let lineBuffer = "";
  let queueTail = Promise.resolve();
  let activePending = null;
  let closed = false;
  let spawnCount = 0;
  let callCount = 0;
  let stderrTail = "";

  const killWorker = (target = proc) => {
    if (!target) return;
    if (proc === target) proc = null;
    try {
      target.stdin?.end();
      target.kill("SIGTERM");
      const kt = setTimeout(() => {
        try {
          if (!target.killed) target.kill("SIGKILL");
        } catch {}
      }, 800);
      kt.unref?.();
    } catch {}
  };

  const ensureWorker = () => {
    if (closed) throw new Error("python_bridge_closed");
    if (proc && !proc.killed) return proc;

    const { exe, env } = resolvePythonExecutable(coeditRoot, bundleRoot);
    const child = spawnImpl(exe, ["-u", "-c", WORKER_SCRIPT], {
      cwd: coeditRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    spawnCount += 1;
    proc = child;
    lineBuffer = "";
    stderrTail = "";

    child.stdout?.on("data", (chunk) => {
      if (proc !== child) return;
      lineBuffer += chunk.toString("utf8");
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? "";
      for (const raw of lines) {
        const clean = raw.trim();
        if (!clean || !activePending) continue;
        try {
          const parsed = JSON.parse(clean);
          if (parsed.id === activePending.id) {
            const p = activePending;
            activePending = null;
            clearTimeout(p.timer);
            p.resolve(parsed);
          }
        } catch {}
      }
    });

    child.stderr?.on("data", (chunk) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2000);
    });

    const handleWorkerDown = (errMsg) => {
      if (proc === child) proc = null;
      if (activePending && activePending.child === child) {
        const p = activePending;
        activePending = null;
        clearTimeout(p.timer);
        p.resolve({ ok: false, error: errMsg || stderrTail || "python_worker_exited" });
      }
    };

    child.on("error", (err) => handleWorkerDown(err?.message));
    child.on("close", (code) => handleWorkerDown(`Exited with code ${code}${stderrTail ? `: ${stderrTail}` : ""}`));
    return child;
  };

  const call = (op, payload = {}, { extraEnv = {}, timeoutMs = 15_000 } = {}) => {
    const run = async () => {
      if (closed) return { ok: false, error: "python_bridge_closed" };
      callCount += 1;
      const child = ensureWorker();
      const id = crypto.randomUUID().slice(0, 8);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (activePending?.id === id) {
            activePending = null;
          }
          killWorker(child);
          resolve({ ok: false, error: "python_store_timeout" });
        }, timeoutMs);
        timer.unref?.();

        activePending = { id, child, timer, resolve };
        try {
          child.stdin.write(JSON.stringify({ id, op, payload, env: extraEnv }) + "\n");
        } catch (err) {
          if (activePending?.id === id) {
            activePending = null;
          }
          clearTimeout(timer);
          killWorker(child);
          resolve({ ok: false, error: err?.message || "python_worker_write_failed" });
        }
      });
    };

    const next = queueTail.then(run, run);
    queueTail = next.catch(() => {});
    return next;
  };

  const shutdown = () => {
    closed = true;
    if (activePending) {
      const p = activePending;
      activePending = null;
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: "python_bridge_closed" });
    }
    killWorker(proc);
  };

  return {
    call,
    shutdown,
    getStats: () => ({ spawnCount, callCount, active: Boolean(proc && !proc.killed) }),
  };
}
