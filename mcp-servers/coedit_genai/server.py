"""CoEdit GenAI & Motion MCP Server: Gemini NanoBanana images, Veo/Omni video, Gemini TTS & Playwright HTML render."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import asyncio
import atexit
import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import wave
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.consent_store import resolve_coedit_secret
from common.platform_paths import find_executable, safe_has_module, select_h264_encoder_args

mcp = MCPServer("coedit-genai")

_SUPPORTED_IMAGE_ASPECTS = {"1:1", "9:16", "16:9", "4:5", "3:4", "4:3", "21:9", "3:2", "2:3"}
_SUPPORTED_VIDEO_ASPECTS = {"9:16", "16:9"}
_POLL_BACKOFF_SEC = (1.5, 2.0, 2.5, 3.0, 4.0, 5.0)

_CLIENT_LOCK = threading.Lock()
_CLIENT_CACHE: tuple[str, Any] | None = None
_VIDEO_JOBS_LOCK = threading.Lock()
_VIDEO_JOBS: dict[str, dict[str, Any]] = {}


def _pil_image() -> Any:
    from PIL import Image  # type: ignore

    return Image


def _ffmpeg() -> str | None:
    return find_executable(
        ["ffmpeg", "ffmpeg.exe"],
        [r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"],
    )


def _node() -> str | None:
    return find_executable(["node", "node.exe"])


def _google_genai_ready() -> bool:
    return safe_has_module("google.genai")


def _playwright_py_ready() -> bool:
    return safe_has_module("playwright.async_api") or safe_has_module("playwright.sync_api")


def _gemini_client() -> tuple[Any | None, dict[str, Any] | None]:
    global _CLIENT_CACHE
    if not _google_genai_ready():
        return None, {
            "ok": False,
            "error": "google_genai_not_installed",
            "message": "Install Python SDK via `uv sync` (`google-genai>=1.0.0`).",
        }
    api_key = resolve_coedit_secret("GEMINI_API_KEY")
    if not api_key:
        return None, {
            "ok": False,
            "error": "gemini_api_key_missing",
            "message": (
                "GEMINI_API_KEY is not configured. Save it in CoEdit Studio Settings or `.coedit/secrets.env`, "
                "or continue with CoEdit's free local engines (HTML Motion, FFmpeg, Blender)."
            ),
        }
    key_digest = hashlib.sha256(api_key.encode("utf-8")).hexdigest()
    with _CLIENT_LOCK:
        if _CLIENT_CACHE and _CLIENT_CACHE[0] == key_digest:
            return _CLIENT_CACHE[1], None
        from google import genai  # type: ignore

        client = genai.Client(api_key=api_key)
        _CLIENT_CACHE = (key_digest, client)
        return client, None


@mcp.tool()
def genai_status() -> dict[str, Any]:
    """Check Google Gemini API key readiness, google-genai SDK, Playwright renderer, and available creative modes."""
    has_key = bool(resolve_coedit_secret("GEMINI_API_KEY"))
    sdk_ok = _google_genai_ready()
    pw_py = _playwright_py_ready()
    pw_cli = bool(find_executable(["playwright", "playwright.cmd"]))
    ffmpeg = _ffmpeg()
    return {
        "ok": True,
        "gemini_api_key_configured": has_key,
        "google_genai_installed": sdk_ok,
        "gemini_ready": bool(has_key and sdk_ok),
        "playwright_python_installed": pw_py,
        "playwright_cli_installed": pw_cli,
        "ffmpeg_installed": bool(ffmpeg),
        "capabilities": {
            "generate_image_gemini": bool(has_key and sdk_ok),
            "generate_video_gemini": bool(has_key and sdk_ok),
            "generate_speech_gemini": bool(has_key and sdk_ok),
            "render_html_motion_frames": bool((pw_py or _node()) and ffmpeg),
        },
    }


@mcp.tool()
def generate_image_gemini(
    prompt: str,
    output_path: str,
    aspect_ratio: str = "9:16",
    model: str = "gemini-2.5-flash-image",
    reference_image_path: str = "",
) -> dict[str, Any]:
    """Generate or edit an image using Gemini (NanoBanana / Imagen models) and verify output PNG."""
    if not prompt or not prompt.strip():
        return {"ok": False, "error": "empty_prompt"}
    if aspect_ratio not in _SUPPORTED_IMAGE_ASPECTS:
        return {"ok": False, "error": "unsupported_aspect_ratio", "aspect_ratio": aspect_ratio, "supported": sorted(_SUPPORTED_IMAGE_ASPECTS)}

    ref_img = None
    Image = _pil_image()
    if reference_image_path:
        rp = Path(reference_image_path)
        if not rp.is_file():
            return {"ok": False, "error": "reference_image_not_found", "path": reference_image_path}
        ref_img = Image.open(rp)

    client, err = _gemini_client()
    if err or client is None:
        return err or {"ok": False, "error": "gemini_unavailable"}

    from google.genai import types  # type: ignore

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    contents: list[Any] = [prompt.strip()]
    if ref_img is not None:
        contents.append(ref_img)

    try:
        cfg_kwargs: dict[str, Any] = {"response_modalities": ["IMAGE"]}
        if hasattr(types, "ImageConfig"):
            cfg_kwargs["image_config"] = types.ImageConfig(aspect_ratio=aspect_ratio)
        config = types.GenerateContentConfig(**cfg_kwargs)
        resp = client.models.generate_content(model=model, contents=contents, config=config)
    except Exception as exc:
        return {"ok": False, "error": "gemini_image_failed", "model": model, "message": str(exc)}

    saved_size: tuple[int, int] | None = None
    for cand in getattr(resp, "candidates", None) or []:
        parts = getattr(getattr(cand, "content", None), "parts", None) or []
        for part in parts:
            inline = getattr(part, "inline_data", None)
            if inline and getattr(inline, "data", None):
                img = Image.open(io.BytesIO(inline.data))
                img.save(str(out), format="PNG")
                saved_size = img.size
                break
            as_img_fn = getattr(part, "as_image", None)
            if callable(as_img_fn):
                g_img = as_img_fn()
                g_img.save(str(out))
                with Image.open(out) as check_img:
                    saved_size = check_img.size
                break
        if saved_size is not None:
            break

    if saved_size is None or not out.is_file() or out.stat().st_size <= 0:
        return {"ok": False, "error": "no_image_returned", "model": model}

    return {
        "ok": True,
        "output_path": str(out.resolve()),
        "model": model,
        "aspect_ratio": aspect_ratio,
        "width": saved_size[0],
        "height": saved_size[1],
        "bytes": out.stat().st_size,
    }


def _submit_video_operation(
    client: Any,
    *,
    prompt: str,
    model: str,
    aspect_ratio: str,
    image_path: str = "",
    last_frame_path: str = "",
    duration_sec: int = 6,
) -> Any:
    from google.genai import types  # type: ignore

    cfg_kwargs: dict[str, Any] = {"aspect_ratio": aspect_ratio}
    if duration_sec in (4, 5, 6, 8):
        cfg_kwargs["duration_seconds"] = int(duration_sec)
    if last_frame_path:
        cfg_kwargs["last_frame"] = types.Image.from_file(location=str(Path(last_frame_path).resolve()))
    config = types.GenerateVideosConfig(**cfg_kwargs)
    req_kwargs: dict[str, Any] = {"model": model, "prompt": prompt.strip(), "config": config}
    if image_path:
        req_kwargs["image"] = types.Image.from_file(location=str(Path(image_path).resolve()))
    return client.models.generate_videos(**req_kwargs)


def _finalize_video_operation(
    client: Any,
    operation: Any,
    *,
    out: Path,
    model: str,
    aspect_ratio: str,
) -> dict[str, Any]:
    if getattr(operation, "error", None):
        return {"ok": False, "error": "gemini_video_operation_error", "message": str(operation.error)}
    vids = getattr(getattr(operation, "response", None), "generated_videos", None) or []
    if not vids:
        return {"ok": False, "error": "no_video_returned", "model": model}
    vid_obj = vids[0].video
    try:
        client.files.download(file=vid_obj)
    except Exception:
        pass
    out.parent.mkdir(parents=True, exist_ok=True)
    vid_obj.save(str(out))
    if not out.is_file() or out.stat().st_size <= 0:
        return {"ok": False, "error": "video_write_failed", "output_path": str(out)}
    return {
        "ok": True,
        "output_path": str(out.resolve()),
        "model": model,
        "aspect_ratio": aspect_ratio,
        "bytes": out.stat().st_size,
    }


def _validate_video_args(
    prompt: str,
    aspect_ratio: str,
    duration_sec: int,
    max_wait_sec: int,
    image_path: str,
    last_frame_path: str,
) -> dict[str, Any] | None:
    if not prompt or not prompt.strip():
        return {"ok": False, "error": "empty_prompt"}
    if aspect_ratio not in _SUPPORTED_VIDEO_ASPECTS:
        return {"ok": False, "error": "unsupported_aspect_ratio", "aspect_ratio": aspect_ratio, "supported": sorted(_SUPPORTED_VIDEO_ASPECTS)}
    if duration_sec <= 0 or max_wait_sec <= 0:
        return {"ok": False, "error": "invalid_duration_or_timeout"}
    if image_path and not Path(image_path).is_file():
        return {"ok": False, "error": "image_not_found", "path": image_path}
    if last_frame_path and not Path(last_frame_path).is_file():
        return {"ok": False, "error": "last_frame_not_found", "path": last_frame_path}
    return None


@mcp.tool()
def generate_video_gemini(
    prompt: str,
    output_path: str,
    model: str = "veo-3.0-generate-001",
    aspect_ratio: str = "9:16",
    image_path: str = "",
    last_frame_path: str = "",
    duration_sec: int = 6,
    max_wait_sec: int = 300,
) -> dict[str, Any]:
    """Generate or animate a video via Veo / Gemini video generation API (text-to-video, image-to-video, transitions)."""
    invalid = _validate_video_args(prompt, aspect_ratio, duration_sec, max_wait_sec, image_path, last_frame_path)
    if invalid:
        return invalid

    client, err = _gemini_client()
    if err or client is None:
        return err or {"ok": False, "error": "gemini_unavailable"}

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    try:
        operation = _submit_video_operation(
            client,
            prompt=prompt,
            model=model,
            aspect_ratio=aspect_ratio,
            image_path=image_path,
            last_frame_path=last_frame_path,
            duration_sec=duration_sec,
        )
        deadline = time.monotonic() + float(max_wait_sec)
        poll_idx = 0
        while not getattr(operation, "done", False):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return {"ok": False, "error": "gemini_video_timeout", "max_wait_sec": max_wait_sec}
            wait_sec = min(_POLL_BACKOFF_SEC[min(poll_idx, len(_POLL_BACKOFF_SEC) - 1)], remaining)
            time.sleep(wait_sec)
            poll_idx += 1
            operation = client.operations.get(operation)

        return _finalize_video_operation(client, operation, out=out, model=model, aspect_ratio=aspect_ratio)
    except Exception as exc:
        return {"ok": False, "error": "gemini_video_failed", "model": model, "message": str(exc)}


@mcp.tool()
def start_video_jobs(jobs: list[dict[str, Any]], max_workers: int = 4) -> dict[str, Any]:
    """Submit multiple Gemini/Veo video generation jobs concurrently and return job_ids without waiting."""
    if not jobs:
        return {"ok": False, "error": "empty_jobs"}

    client, err = _gemini_client()
    if err or client is None:
        return err or {"ok": False, "error": "gemini_unavailable"}

    def _submit_one(idx: int, spec: dict[str, Any]) -> dict[str, Any]:
        prompt = str(spec.get("prompt") or "")
        output_path = str(spec.get("output_path") or "")
        model = str(spec.get("model") or "veo-3.0-generate-001")
        aspect_ratio = str(spec.get("aspect_ratio") or "9:16")
        image_path = str(spec.get("image_path") or "")
        last_frame_path = str(spec.get("last_frame_path") or "")
        duration_sec = int(spec.get("duration_sec") or 6)
        if not output_path.strip():
            return {"index": idx, "ok": False, "error": "empty_output_path"}
        invalid = _validate_video_args(prompt, aspect_ratio, duration_sec, 300, image_path, last_frame_path)
        if invalid:
            return {"index": idx, **invalid}
        out = Path(output_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        try:
            op = _submit_video_operation(
                client,
                prompt=prompt,
                model=model,
                aspect_ratio=aspect_ratio,
                image_path=image_path,
                last_frame_path=last_frame_path,
                duration_sec=duration_sec,
            )
            job_id = f"vj-{uuid.uuid4().hex[:10]}"
            with _VIDEO_JOBS_LOCK:
                _VIDEO_JOBS[job_id] = {
                    "job_id": job_id,
                    "operation": op,
                    "output_path": str(out),
                    "model": model,
                    "aspect_ratio": aspect_ratio,
                    "created_at": time.monotonic(),
                }
            return {"index": idx, "ok": True, "job_id": job_id, "output_path": str(out.resolve()), "done": bool(getattr(op, "done", False))}
        except Exception as exc:
            return {"index": idx, "ok": False, "error": "gemini_video_submit_failed", "model": model, "message": str(exc)}

    workers = max(1, min(int(max_workers or 4), len(jobs), 8))
    results: list[dict[str, Any]] = [{}] * len(jobs)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(_submit_one, i, spec or {}): i for i, spec in enumerate(jobs)}
        for fut in as_completed(futs):
            idx = futs[fut]
            results[idx] = fut.result()

    job_ids = [r["job_id"] for r in results if r.get("ok") and r.get("job_id")]
    return {
        "ok": len(job_ids) == len(jobs),
        "submitted": len(job_ids),
        "total": len(jobs),
        "job_ids": job_ids,
        "jobs": results,
    }


@mcp.tool()
def wait_for_video_jobs(
    job_ids: list[str],
    max_wait_sec: int = 300,
    max_workers: int = 4,
) -> dict[str, Any]:
    """Poll active video jobs concurrently with adaptive backoff and save completed videos in parallel."""
    if not job_ids:
        return {"ok": False, "error": "empty_job_ids"}
    if max_wait_sec <= 0:
        return {"ok": False, "error": "invalid_timeout"}

    client, err = _gemini_client()
    if err or client is None:
        return err or {"ok": False, "error": "gemini_unavailable"}

    deadline = time.monotonic() + float(max_wait_sec)
    pending: dict[str, dict[str, Any]] = {}
    final_results: dict[str, dict[str, Any]] = {}

    with _VIDEO_JOBS_LOCK:
        for jid in job_ids:
            entry = _VIDEO_JOBS.get(jid)
            if not entry:
                final_results[jid] = {"ok": False, "job_id": jid, "error": "unknown_video_job"}
            else:
                pending[jid] = dict(entry)

    workers = max(1, min(int(max_workers or 4), max(1, len(pending)), 8))
    poll_idx = 0

    def _poll_one(jid: str, rec: dict[str, Any]) -> tuple[str, Any, str | None]:
        try:
            op = rec["operation"]
            if not getattr(op, "done", False):
                op = client.operations.get(op)
            return jid, op, None
        except Exception as exc:
            return jid, rec["operation"], str(exc)

    def _download_one(jid: str, rec: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        try:
            res = _finalize_video_operation(
                client,
                rec["operation"],
                out=Path(rec["output_path"]),
                model=rec["model"],
                aspect_ratio=rec["aspect_ratio"],
            )
            return jid, {"job_id": jid, **res}
        except Exception as exc:
            return jid, {"job_id": jid, "ok": False, "error": "gemini_video_failed", "message": str(exc)}

    with ThreadPoolExecutor(max_workers=workers) as pool:
        while pending:
            ready_to_save: list[tuple[str, dict[str, Any]]] = []
            still_running: dict[str, dict[str, Any]] = {}

            poll_futs = [pool.submit(_poll_one, jid, rec) for jid, rec in pending.items()]
            for fut in as_completed(poll_futs):
                jid, op, poll_err = fut.result()
                rec = pending[jid]
                if poll_err:
                    final_results[jid] = {"job_id": jid, "ok": False, "error": "gemini_video_poll_failed", "message": poll_err}
                    continue
                rec["operation"] = op
                if getattr(op, "done", False):
                    ready_to_save.append((jid, rec))
                else:
                    still_running[jid] = rec

            if ready_to_save:
                dl_futs = [pool.submit(_download_one, jid, rec) for jid, rec in ready_to_save]
                for fut in as_completed(dl_futs):
                    jid, res = fut.result()
                    final_results[jid] = res
                with _VIDEO_JOBS_LOCK:
                    for jid, _ in ready_to_save:
                        _VIDEO_JOBS.pop(jid, None)

            pending = still_running
            if not pending:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                for jid in list(pending.keys()):
                    final_results[jid] = {"job_id": jid, "ok": False, "error": "gemini_video_timeout", "max_wait_sec": max_wait_sec}
                break
            wait_sec = min(_POLL_BACKOFF_SEC[min(poll_idx, len(_POLL_BACKOFF_SEC) - 1)], remaining)
            time.sleep(wait_sec)
            poll_idx += 1

    ordered = [final_results[jid] for jid in job_ids]
    completed_ok = sum(1 for r in ordered if r.get("ok"))
    return {
        "ok": completed_ok == len(ordered),
        "completed": completed_ok,
        "total": len(ordered),
        "results": ordered,
    }


@mcp.tool()
def batch_generate_assets(tasks: list[dict[str, Any]], max_workers: int = 6) -> dict[str, Any]:
    """Generate multiple NanoBanana images, Veo videos, and Gemini TTS lines concurrently in one call."""
    if not tasks:
        return {"ok": False, "error": "empty_tasks"}

    t0 = time.monotonic()

    def _run_task(idx: int, spec: dict[str, Any]) -> dict[str, Any]:
        kind = str(spec.get("kind") or spec.get("type") or "").strip().lower()
        out_path = str(spec.get("output_path") or "")
        if not out_path.strip():
            return {"index": idx, "kind": kind or "unknown", "ok": False, "error": "empty_output_path"}
        if kind == "image":
            res = generate_image_gemini(
                prompt=str(spec.get("prompt") or ""),
                output_path=out_path,
                aspect_ratio=str(spec.get("aspect_ratio") or "9:16"),
                model=str(spec.get("model") or "gemini-2.5-flash-image"),
                reference_image_path=str(spec.get("reference_image_path") or ""),
            )
            return {"index": idx, "kind": "image", **res}
        if kind == "speech":
            res = generate_speech_gemini(
                text=str(spec.get("text") or spec.get("prompt") or ""),
                output_path=out_path,
                voice_name=str(spec.get("voice_name") or "Kore"),
                model=str(spec.get("model") or "gemini-2.5-flash-preview-tts"),
            )
            return {"index": idx, "kind": "speech", **res}
        if kind == "video":
            res = generate_video_gemini(
                prompt=str(spec.get("prompt") or ""),
                output_path=out_path,
                model=str(spec.get("model") or "veo-3.0-generate-001"),
                aspect_ratio=str(spec.get("aspect_ratio") or "9:16"),
                image_path=str(spec.get("image_path") or ""),
                last_frame_path=str(spec.get("last_frame_path") or ""),
                duration_sec=int(spec.get("duration_sec") or 6),
                max_wait_sec=int(spec.get("max_wait_sec") or 300),
            )
            return {"index": idx, "kind": "video", **res}
        return {"index": idx, "kind": kind or "unknown", "ok": False, "error": "unsupported_task_kind", "supported": ["image", "video", "speech"]}

    workers = max(1, min(int(max_workers or 6), len(tasks), 8))
    results: list[dict[str, Any]] = [{}] * len(tasks)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(_run_task, i, task or {}): i for i, task in enumerate(tasks)}
        for fut in as_completed(futs):
            idx = futs[fut]
            results[idx] = fut.result()

    succeeded = sum(1 for r in results if r.get("ok"))
    return {
        "ok": succeeded == len(results),
        "succeeded": succeeded,
        "failed": len(results) - succeeded,
        "total": len(results),
        "elapsed_sec": round(time.monotonic() - t0, 3),
        "results": results,
    }


@mcp.tool()
def generate_speech_gemini(
    text: str,
    output_path: str,
    voice_name: str = "Kore",
    model: str = "gemini-2.5-flash-preview-tts",
) -> dict[str, Any]:
    """Generate clean narration voiceover WAV using Gemini TTS ready for audio mixing and QC."""
    if not text or not text.strip():
        return {"ok": False, "error": "empty_text"}

    client, err = _gemini_client()
    if err or client is None:
        return err or {"ok": False, "error": "gemini_unavailable"}

    from google.genai import types  # type: ignore

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    try:
        config = types.GenerateContentConfig(
            response_modalities=["AUDIO"],
            speech_config=types.SpeechConfig(
                voice_config=types.VoiceConfig(
                    prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice_name)
                )
            ),
        )
        resp = client.models.generate_content(model=model, contents=text.strip(), config=config)
    except Exception as exc:
        return {"ok": False, "error": "gemini_tts_failed", "model": model, "message": str(exc)}

    audio_bytes: bytes | None = None
    mime_type = "audio/pcm"
    for cand in getattr(resp, "candidates", None) or []:
        parts = getattr(getattr(cand, "content", None), "parts", None) or []
        for part in parts:
            inline = getattr(part, "inline_data", None)
            if inline and getattr(inline, "data", None):
                audio_bytes = bytes(inline.data)
                mime_type = str(getattr(inline, "mime_type", "") or "audio/pcm").lower()
                break
        if audio_bytes is not None:
            break

    if not audio_bytes:
        return {"ok": False, "error": "no_audio_returned", "model": model}

    if "wav" in mime_type and out.suffix.lower() == ".wav":
        out.write_bytes(audio_bytes)
    else:
        wav_target = out if out.suffix.lower() == ".wav" else out.with_suffix(".wav")
        with wave.open(str(wav_target), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(24000)
            wf.writeframes(audio_bytes)
        if wav_target != out:
            ffmpeg = _ffmpeg()
            if not ffmpeg:
                return {"ok": False, "error": "ffmpeg_required_for_non_wav", "temp_wav": str(wav_target)}
            subprocess.run([ffmpeg, "-y", "-i", str(wav_target), str(out)], check=True, capture_output=True, timeout=60)
            wav_target.unlink(missing_ok=True)

    if not out.is_file() or out.stat().st_size <= 0:
        return {"ok": False, "error": "audio_write_failed", "output_path": str(out)}

    return {
        "ok": True,
        "output_path": str(out.resolve()),
        "voice_name": voice_name,
        "model": model,
        "bytes": out.stat().st_size,
    }


_SEEK_JS = """(t) => {
  if (typeof window.__coeditSeek === 'function') { window.__coeditSeek(t); return; }
  if (typeof window.seek === 'function') { window.seek(t); return; }
  if (document.getAnimations) {
    for (const a of document.getAnimations()) {
      try { a.pause(); a.currentTime = t * 1000; } catch {}
    }
  }
}"""


def _pipe_frames_to_ffmpeg(
    ffmpeg: str,
    out_path: Path,
    fps: float,
    frames_iter: Any,
    *,
    vcodec: str = "png",
    quality: str = "final",
    timeout_sec: int = 300,
) -> None:
    """Stream raw PNG or JPEG bytes directly into FFmpeg via image2pipe without temp frame files on disk."""
    enc_args = select_h264_encoder_args(ffmpeg, quality=quality)
    ffmpeg_cmd = [
        ffmpeg, "-y",
        "-f", "image2pipe",
        "-vcodec", vcodec,
        "-framerate", str(fps),
        "-i", "-",
        *enc_args,
        "-movflags", "+faststart",
        str(out_path),
    ]
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr_file:
        proc = subprocess.Popen(
            ffmpeg_cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=stderr_file,
        )
        try:
            for frame_bytes in frames_iter:
                if proc.stdin is None:
                    break
                try:
                    proc.stdin.write(frame_bytes)
                except BrokenPipeError:
                    break
            if proc.stdin is not None:
                try:
                    proc.stdin.flush()
                    proc.stdin.close()
                except Exception:
                    pass
                proc.stdin = None
            ret = proc.wait(timeout=timeout_sec)
            if ret != 0:
                stderr_file.seek(0)
                err_tail = stderr_file.read()[-1000:].strip()
                raise RuntimeError(f"ffmpeg exited with code {ret}: {err_tail}")
        finally:
            if proc.stdin is not None:
                try:
                    proc.stdin.close()
                except Exception:
                    pass
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)


def _pipe_png_frames_to_ffmpeg(
    ffmpeg: str,
    out_path: Path,
    fps: float,
    frames_iter: Any,
    timeout_sec: int = 300,
) -> None:
    _pipe_frames_to_ffmpeg(ffmpeg, out_path, fps, frames_iter, vcodec="png", quality="final", timeout_sec=timeout_sec)


class _WarmPlaywrightWorker:
    """Persistent single-thread async Playwright host reusing one Chromium instance and capturing parallel frames."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._pw: Any = None
        self._browser: Any = None

    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        if self._loop and self._thread and self._thread.is_alive():
            return self._loop
        ready = threading.Event()

        def _runner() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop
            ready.set()
            loop.run_forever()
            try:
                loop.close()
            except Exception:
                pass

        t = threading.Thread(target=_runner, name="coedit-pw-worker", daemon=True)
        t.start()
        ready.wait(timeout=10)
        self._thread = t
        assert self._loop is not None
        return self._loop

    async def _ensure_browser(self) -> Any:
        if self._browser is not None:
            try:
                if self._browser.is_connected():
                    return self._browser
            except Exception:
                pass
            self._browser = None
        if self._pw is None:
            from playwright.async_api import async_playwright  # type: ignore

            self._pw = await async_playwright().start()
        self._browser = await self._pw.chromium.launch()
        return self._browser

    async def _render_impl(
        self,
        *,
        src_uri: str,
        out: Path,
        width: int,
        height: int,
        fps: int,
        duration_sec: float,
        mode: str,
        device_scale_factor: float,
        quality: str,
        parallel_workers: int,
        ffmpeg: str | None,
    ) -> dict[str, Any]:
        browser = await self._ensure_browser()
        contexts: list[Any] = []
        pages: list[Any] = []
        total_frames = 1 if mode == "png_still" else max(1, int(round(duration_sec * fps)))
        worker_count = 1 if mode == "png_still" else max(1, min(int(parallel_workers or 3), 4, total_frames))

        async def _open_page() -> Any:
            ctx = await browser.new_context(
                viewport={"width": width, "height": height},
                device_scale_factor=float(device_scale_factor),
            )
            contexts.append(ctx)
            page = await ctx.new_page()
            await page.goto(src_uri, wait_until="networkidle", timeout=30000)
            await page.evaluate("() => document.fonts ? document.fonts.ready : Promise.resolve()")
            return page

        try:
            pages = list(await asyncio.gather(*(_open_page() for _ in range(worker_count))))
            if mode == "png_still":
                await pages[0].screenshot(path=str(out), type="png")
                return {"ok": True, "capture_codec": "png", "workers_used": 1, "frames_rendered": 1}

            if not ffmpeg:
                return {"ok": False, "error": "ffmpeg_not_found"}

            img_type = "jpeg" if quality == "preview" else "png"
            vcodec = "mjpeg" if img_type == "jpeg" else "png"
            shot_kwargs: dict[str, Any] = {"type": img_type}
            if img_type == "jpeg":
                shot_kwargs["quality"] = 84

            enc_args = select_h264_encoder_args(ffmpeg, quality=quality)
            ffmpeg_cmd = [
                ffmpeg, "-y",
                "-f", "image2pipe",
                "-vcodec", vcodec,
                "-framerate", str(fps),
                "-i", "-",
                *enc_args,
                "-movflags", "+faststart",
                str(out),
            ]

            async def _capture_frame(page: Any, frame_idx: int) -> bytes:
                t_sec = frame_idx / float(fps)
                await page.evaluate(_SEEK_JS, t_sec)
                return bytes(await page.screenshot(**shot_kwargs))

            with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr_file:
                proc = subprocess.Popen(
                    ffmpeg_cmd,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.DEVNULL,
                    stderr=stderr_file,
                )
                try:
                    for batch_start in range(0, total_frames, worker_count):
                        batch_end = min(total_frames, batch_start + worker_count)
                        batch_bytes = await asyncio.gather(
                            *(_capture_frame(pages[idx - batch_start], idx) for idx in range(batch_start, batch_end))
                        )
                        if proc.stdin is None:
                            break
                        for frame_bytes in batch_bytes:
                            try:
                                proc.stdin.write(frame_bytes)
                            except BrokenPipeError:
                                break
                    if proc.stdin is not None:
                        try:
                            proc.stdin.flush()
                            proc.stdin.close()
                        except Exception:
                            pass
                        proc.stdin = None
                    ret = await asyncio.to_thread(proc.wait, 300)
                    if ret != 0:
                        stderr_file.seek(0)
                        err_tail = stderr_file.read()[-1000:].strip()
                        raise RuntimeError(f"ffmpeg exited with code {ret}: {err_tail}")
                finally:
                    if proc.stdin is not None:
                        try:
                            proc.stdin.close()
                        except Exception:
                            pass
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)
            return {
                "ok": True,
                "capture_codec": img_type,
                "workers_used": worker_count,
                "frames_rendered": total_frames,
            }
        finally:
            for ctx in contexts:
                try:
                    await ctx.close()
                except Exception:
                    pass

    def render(self, **kwargs: Any) -> dict[str, Any]:
        with self._lock:
            loop = self._ensure_loop()
            fut = asyncio.run_coroutine_threadsafe(self._render_impl(**kwargs), loop)
            return fut.result(timeout=330)

    def close(self) -> None:
        loop = self._loop
        if not loop or not loop.is_running():
            return

        async def _cleanup() -> None:
            if self._browser is not None:
                try:
                    await self._browser.close()
                except Exception:
                    pass
                self._browser = None
            if self._pw is not None:
                try:
                    await self._pw.stop()
                except Exception:
                    pass
                self._pw = None

        try:
            asyncio.run_coroutine_threadsafe(_cleanup(), loop).result(timeout=5)
        except Exception:
            pass
        try:
            loop.call_soon_threadsafe(loop.stop)
        except Exception:
            pass


_PW_WORKER = _WarmPlaywrightWorker()
atexit.register(_PW_WORKER.close)


@mcp.tool()
def render_html_motion_frames(
    html_path: str,
    output_path: str,
    width: int = 1080,
    height: int = 1920,
    fps: int = 60,
    duration_sec: float = 5.0,
    mode: str = "mp4",
    device_scale_factor: float = 1.0,
    quality: str = "final",
    parallel_workers: int = 3,
) -> dict[str, Any]:
    """Render an HTML/CSS/SVG UI design (`png_still`) or deterministic motion reel (`mp4`) via warm parallel Playwright."""
    src = Path(html_path).resolve()
    if not src.is_file():
        return {"ok": False, "error": "html_not_found", "path": html_path}
    if width <= 0 or height <= 0 or fps <= 0 or duration_sec <= 0 or device_scale_factor <= 0:
        return {"ok": False, "error": "invalid_render_settings"}
    if width > 4096 or height > 4096 or fps > 120 or duration_sec > 300:
        return {"ok": False, "error": "render_limits_exceeded", "max_width": 4096, "max_height": 4096, "max_fps": 120, "max_duration_sec": 300}
    selected_mode = mode.strip().lower()
    if selected_mode not in {"mp4", "png_still"}:
        return {"ok": False, "error": "unsupported_mode", "mode": mode, "supported": ["mp4", "png_still"]}
    selected_quality = "preview" if str(quality or "final").strip().lower() == "preview" else "final"

    if selected_mode == "mp4" and selected_quality == "preview" and width == 1080 and height == 1920 and fps == 60:
        width, height, fps = 540, 960, 24

    out = Path(output_path).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)

    width_even = max(2, int(width) - (int(width) % 2))
    height_even = max(2, int(height) - (int(height) % 2))

    if _playwright_py_ready():
        try:
            ffmpeg = _ffmpeg() if selected_mode == "mp4" else None
            if selected_mode == "mp4" and not ffmpeg:
                return {"ok": False, "error": "ffmpeg_not_found"}
            meta = _PW_WORKER.render(
                src_uri=src.as_uri(),
                out=out,
                width=width_even,
                height=height_even,
                fps=fps,
                duration_sec=duration_sec,
                mode=selected_mode,
                device_scale_factor=device_scale_factor,
                quality=selected_quality,
                parallel_workers=parallel_workers,
                ffmpeg=ffmpeg,
            )
            if not meta.get("ok"):
                return meta
        except Exception as exc:
            return {"ok": False, "error": "playwright_render_failed", "message": str(exc)}
    else:
        return {
            "ok": False,
            "error": "playwright_not_installed",
            "install_hint": "Run `uv sync --extra motion && .venv/bin/playwright install chromium` to enable HTML UI/Motion rendering.",
        }

    if not out.is_file() or out.stat().st_size <= 0:
        return {"ok": False, "error": "render_output_missing", "output_path": str(out)}
    return {
        "ok": True,
        "mode": selected_mode,
        "quality": selected_quality,
        "output_path": str(out),
        "width": width_even,
        "height": height_even,
        "fps": fps if selected_mode == "mp4" else None,
        "capture_codec": meta.get("capture_codec"),
        "workers_used": meta.get("workers_used", 1),
        "bytes": out.stat().st_size,
    }


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
