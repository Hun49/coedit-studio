"""CoEdit GenAI & Motion MCP Server: Gemini NanoBanana images, Veo/Omni video, Gemini TTS & Playwright HTML render."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer
from PIL import Image

from common.consent_store import resolve_coedit_secret
from common.platform_paths import find_executable, safe_has_module

mcp = MCPServer("coedit-genai")

_SUPPORTED_IMAGE_ASPECTS = {"1:1", "9:16", "16:9", "4:5", "3:4", "4:3", "21:9", "3:2", "2:3"}
_SUPPORTED_VIDEO_ASPECTS = {"9:16", "16:9"}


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
    return safe_has_module("playwright.sync_api")


def _gemini_client() -> tuple[Any | None, dict[str, Any] | None]:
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
    from google import genai  # type: ignore

    return genai.Client(api_key=api_key), None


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

    client, err = _gemini_client()
    if err or client is None:
        return err or {"ok": False, "error": "gemini_unavailable"}

    from google.genai import types  # type: ignore

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    try:
        cfg_kwargs: dict[str, Any] = {"aspect_ratio": aspect_ratio}
        if duration_sec in (4, 5, 6, 8):
            cfg_kwargs["duration_seconds"] = int(duration_sec)
        if last_frame_path:
            cfg_kwargs["last_frame"] = types.Image.from_file(location=str(Path(last_frame_path).resolve()))
        config = types.GenerateVideosConfig(**cfg_kwargs)
        req_kwargs: dict[str, Any] = {"model": model, "prompt": prompt.strip(), "config": config}
        if image_path:
            req_kwargs["image"] = types.Image.from_file(location=str(Path(image_path).resolve()))

        operation = client.models.generate_videos(**req_kwargs)
        deadline = time.monotonic() + float(max_wait_sec)
        while not getattr(operation, "done", False):
            if time.monotonic() >= deadline:
                return {"ok": False, "error": "gemini_video_timeout", "max_wait_sec": max_wait_sec}
            time.sleep(5)
            operation = client.operations.get(operation)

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
        vid_obj.save(str(out))
    except Exception as exc:
        return {"ok": False, "error": "gemini_video_failed", "model": model, "message": str(exc)}

    if not out.is_file() or out.stat().st_size <= 0:
        return {"ok": False, "error": "video_write_failed", "output_path": str(out)}

    return {
        "ok": True,
        "output_path": str(out.resolve()),
        "model": model,
        "aspect_ratio": aspect_ratio,
        "bytes": out.stat().st_size,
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


def _pipe_png_frames_to_ffmpeg(
    ffmpeg: str,
    out_path: Path,
    fps: float,
    frames_iter: Any,
    timeout_sec: int = 300,
) -> None:
    """Stream raw PNG bytes directly into FFmpeg via image2pipe without temp frame files on disk."""
    ffmpeg_cmd = [
        ffmpeg, "-y",
        "-f", "image2pipe",
        "-vcodec", "png",
        "-framerate", str(fps),
        "-i", "-",
        "-c:v", "libx264", "-preset", "medium", "-crf", "17",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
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
) -> dict[str, Any]:
    """Render an HTML/CSS/SVG UI design (`png_still`) or deterministic motion reel (`mp4`) via headless Playwright."""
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

    out = Path(output_path).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)

    width_even = max(2, int(width) - (int(width) % 2))
    height_even = max(2, int(height) - (int(height) % 2))

    if _playwright_py_ready():
        try:
            from playwright.sync_api import sync_playwright  # type: ignore

            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                try:
                    page = browser.new_page(
                        viewport={"width": width_even, "height": height_even},
                        device_scale_factor=float(device_scale_factor),
                    )
                    page.goto(src.as_uri(), wait_until="networkidle", timeout=30000)
                    page.evaluate("() => document.fonts ? document.fonts.ready : Promise.resolve()")

                    if selected_mode == "png_still":
                        page.screenshot(path=str(out), type="png")
                    else:
                        ffmpeg = _ffmpeg()
                        if not ffmpeg:
                            return {"ok": False, "error": "ffmpeg_not_found"}
                        total_frames = max(1, int(round(duration_sec * fps)))
                        def _iter_png_frames() -> Any:
                            for idx in range(total_frames):
                                t_sec = idx / float(fps)
                                page.evaluate(
                                    """(t) => {
                                      if (typeof window.__coeditSeek === 'function') { window.__coeditSeek(t); return; }
                                      if (typeof window.seek === 'function') { window.seek(t); return; }
                                      if (document.getAnimations) {
                                        for (const a of document.getAnimations()) {
                                          try { a.pause(); a.currentTime = t * 1000; } catch {}
                                        }
                                      }
                                    }""",
                                    t_sec,
                                )
                                yield page.screenshot(type="png")

                        _pipe_png_frames_to_ffmpeg(ffmpeg, out, fps, _iter_png_frames())
                finally:
                    browser.close()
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
        "output_path": str(out),
        "width": width_even,
        "height": height_even,
        "fps": fps if selected_mode == "mp4" else None,
        "bytes": out.stat().st_size,
    }


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
