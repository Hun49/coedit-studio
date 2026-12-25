"""CoEdit Vision MCP Server: scene-cut inspection, audio waveforms, rich metrics, storyboards & UI diff."""

from __future__ import annotations

import array
import json
import math
import os
import re
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.consent_store import record_qa_verification
from common.platform_paths import find_executable, is_linux, is_macos, is_windows

mcp = MCPServer("coedit-vision")


def _pil_all() -> tuple[Any, Any, Any, Any, Any, Any, Any]:
    from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageGrab, ImageStat, UnidentifiedImageError  # type: ignore

    return Image, ImageChops, ImageDraw, ImageFilter, ImageGrab, ImageStat, UnidentifiedImageError

_ASPECT_RATIOS: dict[str, float] = {
    "9:16": 9.0 / 16.0,
    "16:9": 16.0 / 9.0,
    "1:1": 1.0,
    "4:5": 4.0 / 5.0,
}


def _ffmpeg() -> str:
    exe = find_executable(
        ["ffmpeg", "ffmpeg.exe"],
        [r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"],
    )
    if not exe:
        raise FileNotFoundError("ffmpeg not found.")
    return exe


def _ffprobe() -> str:
    exe = find_executable(
        ["ffprobe", "ffprobe.exe"],
        [r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffprobe.exe", "/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"],
    )
    if not exe:
        raise FileNotFoundError("ffprobe not found.")
    return exe


def _probe_json(src: Path) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    try:
        probe_res = subprocess.run(
            [_ffprobe(), "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", str(src)],
            capture_output=True, text=True, check=True, timeout=30,
        )
        return json.loads(probe_res.stdout or "{}"), None
    except subprocess.TimeoutExpired:
        return None, {"ok": False, "error": "ffprobe_timeout", "path": str(src)}
    except Exception as exc:
        return None, {"ok": False, "error": "ffprobe_failed", "path": str(src), "message": str(exc)}


def _compose_grid_from_frames(
    frame_items: list[tuple[float, Path]],
    vw: int,
    vh: int,
    output_png: Path,
    cols: int = 4,
    safe_zone_9x16: bool = False,
) -> int:
    cols = max(1, cols)
    valid_items = [(ts, fp) for ts, fp in frame_items if fp.exists() and fp.stat().st_size > 0]
    if not valid_items:
        return 0
    Image, _, ImageDraw, _, _, _, _ = _pil_all()
    rows = max(1, math.ceil(len(frame_items) / cols))
    thumb_w = 320
    thumb_h = max(120, int(round(thumb_w * (vh / max(1, vw)))))
    sheet = Image.new("RGB", (cols * thumb_w, rows * thumb_h), (18, 22, 30))

    rendered = 0
    for idx, (ts, frame_path) in enumerate(frame_items):
        if not frame_path.exists() or frame_path.stat().st_size <= 0:
            continue
        im = Image.open(frame_path)
        if im.size != (thumb_w, thumb_h):
            im = im.resize((thumb_w, thumb_h), Image.Resampling.BILINEAR)
        tile = im.convert("RGBA")
        if safe_zone_9x16 and vh > vw:
            overlay = Image.new("RGBA", (thumb_w, thumb_h), (0, 0, 0, 0))
            od = ImageDraw.Draw(overlay)
            top_y = int(thumb_h * (220 / 1920))
            bot_y = int(thumb_h * (1460 / 1920))
            right_x = int(thumb_w * (920 / 1080))
            od.rectangle([0, 0, thumb_w, top_y], fill=(239, 68, 68, 65))
            od.rectangle([0, bot_y, thumb_w, thumb_h], fill=(239, 68, 68, 65))
            od.rectangle([right_x, top_y, thumb_w, bot_y], fill=(245, 158, 11, 65))
            tile = Image.alpha_composite(tile, overlay)

        tile_rgb = tile.convert("RGB")
        td = ImageDraw.Draw(tile_rgb)
        td.rectangle([6, 6, 98, 28], fill=(0, 0, 0))
        td.text((12, 10), f"{ts:.2f}s", fill=(255, 255, 255))
        r, c = divmod(idx, cols)
        sheet.paste(tile_rgb, (c * thumb_w, r * thumb_h))
        rendered += 1

    output_png.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(str(output_png), format="PNG")
    return rendered


def _extract_frames_parallel(
    ffmpeg: str,
    src: Path,
    timestamps: list[float],
    tmp_dir: Path,
    *,
    prefix: str = "f",
    thumb_w: int = 320,
    max_workers: int | None = None,
) -> list[tuple[float, Path]]:
    """Extract evenly-downscaled JPEG frames concurrently across worker processes."""
    if not timestamps:
        return []
    workers = max_workers or min(6, max(2, os.cpu_count() or 4), len(timestamps))

    def _grab(idx_ts: tuple[int, float]) -> tuple[float, Path]:
        idx, ts = idx_ts
        fp = tmp_dir / f"{prefix}_{idx:03d}.jpg"
        subprocess.run(
            [
                ffmpeg, "-y", "-v", "error", "-ss", f"{ts:.3f}", "-i", str(src),
                "-vframes", "1", "-vf", f"scale={thumb_w}:-2:flags=fast_bilinear",
                "-q:v", "3", str(fp),
            ],
            capture_output=True, text=True, timeout=30,
        )
        return ts, fp

    if workers <= 1 or len(timestamps) == 1:
        return [_grab(item) for item in enumerate(timestamps)]
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(_grab, enumerate(timestamps)))


def _select_cut_timestamps(scene_ts: list[float], duration: float, max_frames: int) -> list[float]:
    picks: list[float] = [0.0]
    for t in scene_ts:
        if all(abs(t - p) > 0.25 for p in picks):
            picks.append(round(min(max(0.0, t + 0.05), max(0.0, duration - 0.05)), 3))
    if duration > 0.2 and all(abs(duration - 0.1 - p) > 0.25 for p in picks):
        picks.append(round(max(0.0, duration - 0.1), 3))

    if len(picks) < 4 and duration > 0.4:
        for i in range(1, 4):
            cand = round((duration * i) / 4.0, 3)
            if all(abs(cand - p) > 0.2 for p in picks):
                picks.append(cand)
    return sorted(picks)[: max(1, max_frames)]


@mcp.tool()
def extract_contact_sheet(
    video_path: str,
    output_png: str,
    cols: int = 4,
    rows: int = 3,
    safe_zone_9x16: bool = False,
) -> dict[str, Any]:
    """Extract a labeled evenly-spaced timestamp contact-sheet PNG from a video."""
    if cols <= 0 or rows <= 0:
        return {"ok": False, "error": "invalid_grid_dimensions", "cols": cols, "rows": rows}
    src = Path(video_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": video_path}

    info, probe_err = _probe_json(src)
    if probe_err or info is None:
        return probe_err or {"ok": False, "error": "ffprobe_failed"}

    duration = float(info.get("format", {}).get("duration") or 0.0)
    v_stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    if not v_stream:
        return {"ok": False, "error": "no_video_stream", "path": video_path}
    vw = int(v_stream.get("width") or 1080)
    vh = int(v_stream.get("height") or 1920)

    count = max(1, cols * rows)
    timestamps = [
        round((duration * i) / max(1, count - 1), 3) if count > 1 and duration > 0 else 0.0
        for i in range(count)
    ]
    if duration > 0.1 and count > 1:
        timestamps[-1] = max(0.0, round(duration - 0.08, 3))

    ffmpeg = _ffmpeg()
    out = Path(output_png)
    with tempfile.TemporaryDirectory(prefix="coedit_frames_") as tmp:
        tmp_dir = Path(tmp)
        items = _extract_frames_parallel(ffmpeg, src, timestamps, tmp_dir, prefix="f")
        rendered = _compose_grid_from_frames(items, vw, vh, out, cols=cols, safe_zone_9x16=safe_zone_9x16)
        if rendered == 0:
            return {"ok": False, "error": "no_frames_extracted", "path": video_path}

    res = {
        "ok": True,
        "status": "generated",
        "qa_gate": "diagnostic_only",
        "output_png": str(out),
        "frames_extracted": rendered,
        "video_width": vw,
        "video_height": vh,
        "duration_sec": duration,
        "timestamps": timestamps,
    }
    record_qa_verification(str(src), "contact_sheet", {**res, "diagnostic_only": True})
    return res


@mcp.tool()
def extract_cut_frames(
    video_path: str,
    output_png: str,
    scene_threshold: float = 0.22,
    max_frames: int = 12,
    safe_zone_9x16: bool = False,
) -> dict[str, Any]:
    """Detect actual scene/cut transitions and extract a contact sheet right at cut boundaries."""
    if max_frames <= 0:
        return {"ok": False, "error": "invalid_max_frames", "max_frames": max_frames}
    src = Path(video_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": video_path}

    info, probe_err = _probe_json(src)
    if probe_err or info is None:
        return probe_err or {"ok": False, "error": "ffprobe_failed"}

    duration = float(info.get("format", {}).get("duration") or 0.0)
    v_stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    if not v_stream:
        return {"ok": False, "error": "no_video_stream", "path": video_path}
    vw = int(v_stream.get("width") or 1080)
    vh = int(v_stream.get("height") or 1920)

    ffmpeg = _ffmpeg()
    try:
        sc_res = subprocess.run(
            [ffmpeg, "-i", str(src), "-vf", f"select='gt(scene,{scene_threshold})',showinfo", "-an", "-f", "null", "-"],
            capture_output=True, text=True, timeout=120,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "scene_detect_timeout", "path": video_path}
    scene_ts = [float(t) for t in re.findall(r"pts_time:([0-9.]+)", sc_res.stderr)]
    picks = _select_cut_timestamps(scene_ts, duration, max_frames)

    out = Path(output_png)
    with tempfile.TemporaryDirectory(prefix="coedit_cuts_") as tmp:
        tmp_dir = Path(tmp)
        items = _extract_frames_parallel(ffmpeg, src, picks, tmp_dir, prefix="c")
        rendered = _compose_grid_from_frames(items, vw, vh, out, cols=min(4, len(items)), safe_zone_9x16=safe_zone_9x16)
        if rendered == 0:
            return {"ok": False, "error": "no_frames_extracted", "path": video_path}

    res = {
        "ok": True,
        "status": "generated",
        "qa_gate": "diagnostic_only",
        "output_png": str(out),
        "frames_extracted": rendered,
        "detected_scene_changes": len(scene_ts),
        "extracted_timestamps": picks,
    }
    record_qa_verification(str(src), "cut_frames", {**res, "diagnostic_only": True})
    return res


@mcp.tool()
def render_audio_waveform_png(
    media_path: str,
    output_png: str,
    width: int = 1280,
    height: int = 320,
) -> dict[str, Any]:
    """Render an audio amplitude & RMS energy timeline PNG so the Vision model can inspect beats, ducking & gaps."""
    if width <= 0 or height <= 0:
        return {"ok": False, "error": "invalid_dimensions", "width": width, "height": height}
    src = Path(media_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": media_path}

    ffmpeg = _ffmpeg()
    try:
        proc = subprocess.run(
            [ffmpeg, "-v", "error", "-i", str(src), "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"],
            capture_output=True, timeout=60,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "waveform_decode_timeout", "path": media_path}
    if proc.returncode != 0 or not proc.stdout:
        return {"ok": False, "error": "no_audio_or_decode_failed"}

    samples = array.array("h")
    samples.frombytes(proc.stdout)
    if not samples:
        return {"ok": False, "error": "empty_audio_samples"}
    Image, _, ImageDraw, _, _, _, _ = _pil_all()
    duration = len(samples) / 8000.0

    img = Image.new("RGB", (width, height), (15, 23, 42))
    draw = ImageDraw.Draw(img)
    mid_y = height // 2
    draw.line([(0, mid_y), (width, mid_y)], fill=(51, 65, 85), width=1)

    bucket_size = max(1, len(samples) // width)
    for x in range(width):
        lo = x * bucket_size
        hi = min(len(samples), lo + bucket_size)
        if lo >= hi:
            break
        chunk = samples[lo:hi]
        peak = max(abs(min(chunk)), abs(max(chunk))) / 32768.0
        bar_h = max(1, int(peak * (height * 0.42)))
        color = (244, 114, 182) if peak > 0.88 else (56, 189, 248)
        draw.line([(x, mid_y - bar_h), (x, mid_y + bar_h)], fill=color, width=1)

    steps = max(2, min(10, int(duration) + 1))
    for i in range(steps):
        tx = int((i / max(1, steps - 1)) * max(1, width - 60)) + 10
        ts = (i / max(1, steps - 1)) * duration
        draw.text((tx, height - 22), f"{ts:.1f}s", fill=(148, 163, 184))

    out = Path(output_png)
    out.parent.mkdir(parents=True, exist_ok=True)
    img.save(str(out), format="PNG")
    res = {"ok": True, "status": "generated", "qa_gate": "diagnostic_only", "output_png": str(out), "duration_sec": round(duration, 3)}
    record_qa_verification(str(src), "audio_waveform", {**res, "diagnostic_only": True})
    return res


@mcp.tool()
def create_storyboard_sheet(
    panels: list[dict[str, Any]],
    output_png: str,
    title: str = "CoEdit Mid-Way Storyboard Preview",
) -> dict[str, Any]:
    """Generate a visual storyboard PNG for mid-way non-technical human approval.

    Each panel: {label, beat_time?, caption?, image_path?, bg_hex?}.
    """
    if not panels:
        return {"ok": False, "error": "empty_panels"}

    Image, _, ImageDraw, _, _, _, _ = _pil_all()
    cols = min(4, len(panels))
    rows = math.ceil(len(panels) / cols)
    card_w, card_h = 340, 480
    header_h = 64
    canvas = Image.new("RGB", (cols * card_w, header_h + rows * card_h), (12, 16, 24))
    draw = ImageDraw.Draw(canvas)
    draw.text((24, 20), title, fill=(248, 250, 252))

    for idx, p in enumerate(panels):
        r, c = divmod(idx, cols)
        x0, y0 = c * card_w + 12, header_h + r * card_h + 12
        pw, ph = card_w - 24, card_h - 24

        img_path = p.get("image_path")
        if img_path and Path(img_path).exists():
            tile = Image.open(img_path).convert("RGB")
            scale = max(pw / tile.width, (ph - 96) / tile.height)
            nw, nh = int(round(tile.width * scale)), int(round(tile.height * scale))
            tile = tile.resize((nw, nh), Image.Resampling.LANCZOS)
            lx, ty = (nw - pw) // 2, (nh - (ph - 96)) // 2
            tile = tile.crop((lx, ty, lx + pw, ty + (ph - 96)))
            canvas.paste(tile, (x0, y0))
        else:
            bg = p.get("bg_hex") or "#1E293B"
            draw.rectangle([x0, y0, x0 + pw, y0 + ph - 96], fill=bg)

        draw.rectangle([x0, y0 + ph - 96, x0 + pw, y0 + ph], fill=(30, 41, 59))
        label = str(p.get("label") or f"Shot {idx + 1}")
        beat = f" [{p['beat_time']}]" if p.get("beat_time") else ""
        cap = str(p.get("caption") or "")[:44]
        draw.text((x0 + 10, y0 + ph - 84), f"{label}{beat}", fill=(56, 189, 248))
        if cap:
            draw.text((x0 + 10, y0 + ph - 52), cap, fill=(241, 245, 249))

    out = Path(output_png)
    out.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(str(out), format="PNG")
    res = {"ok": True, "status": "generated", "qa_gate": "diagnostic_only", "output_png": str(out), "panels_count": len(panels)}
    record_qa_verification(str(out), "storyboard", {**res, "diagnostic_only": True})
    return res


def _parse_audio_qc_stderr(
    stderr_log: str,
    duration: float,
    warnings: list[str],
) -> tuple[float | None, float | None, list[str]]:
    lufs: float | None = None
    true_peak: float | None = None
    silence_hits = re.findall(r"silence_duration:\s*([0-9.]+)", stderr_log)
    m_i = re.findall(r"I:\s*(-?[0-9.]+)\s*LUFS", stderr_log)
    m_tp = re.findall(r"Peak:\s*(-?[0-9.]+)\s*dBFS", stderr_log)
    if m_i:
        lufs = float(m_i[-1])
    if m_tp:
        true_peak = float(m_tp[-1])
    if true_peak is not None and true_peak > -0.2:
        warnings.append(f"Audio true peak is hot/clipping ({true_peak} dBFS).")
    if silence_hits and duration > 2.5:
        warnings.append(f"Detected silence gap(s) >1.8s: {silence_hits}.")
    return lufs, true_peak, silence_hits


@mcp.tool()
def inspect_video_qc(
    video_path: str,
    expected_aspect: str | None = None,
    contact_sheet_png: str = "",
    cut_frames_png: str = "",
    scene_threshold: float = 0.22,
    max_frames: int = 12,
    cols: int = 4,
    rows: int = 3,
    safe_zone_9x16: bool = False,
) -> dict[str, Any]:
    """Run automated video/audio QC in a single pass, with optional contact-sheet & cut-frame grids."""
    if expected_aspect is not None and expected_aspect not in _ASPECT_RATIOS:
        return {
            "ok": False,
            "error": "unsupported_expected_aspect",
            "expected_aspect": expected_aspect,
            "supported": sorted(_ASPECT_RATIOS.keys()),
        }
    src = Path(video_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": video_path}

    info, probe_err = _probe_json(src)
    if probe_err or info is None:
        return probe_err or {"ok": False, "error": "ffprobe_failed"}

    duration = float(info.get("format", {}).get("duration") or 0.0)
    v_stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    a_stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)

    ffmpeg = _ffmpeg()
    if not ffmpeg:
        return {"ok": False, "error": "ffmpeg_not_found"}
    warnings: list[str] = []
    aspect_check = "not_requested"

    if expected_aspect and not v_stream:
        aspect_check = "failed"
        warnings.append("No video stream was found for aspect-ratio validation.")
    if v_stream:
        vw = int(v_stream.get("width") or 0)
        vh = int(v_stream.get("height") or 0)
        if expected_aspect:
            target_aspect = _ASPECT_RATIOS[expected_aspect]
            aspect_check = "passed" if vw > 0 and vh > 0 and abs((vw / vh) - target_aspect) <= 0.03 else "failed"
            if aspect_check == "failed":
                warnings.append(f"Expected {expected_aspect} aspect ratio, got {vw}x{vh}.")
    else:
        vw, vh = 0, 0
        warnings.append("No video stream present.")

    lufs: float | None = None
    true_peak: float | None = None
    silence_hits: list[str] = []
    scan_failed = False
    scan_error: str | None = None
    scan_exit_code: int | None = None
    want_cuts = bool(str(cut_frames_png or "").strip()) and bool(v_stream)
    want_sheet = bool(str(contact_sheet_png or "").strip()) and bool(v_stream)
    scene_ts: list[float] = []
    if v_stream or a_stream:
        # Run a single FFmpeg pass scanning video QC, optional scene-cut detection, and audio filters together.
        qc_cmd = [ffmpeg, "-i", str(src)]
        if v_stream and want_cuts:
            qc_cmd += [
                "-filter_complex",
                f"[0:v]split=2[v1][v2];[v1]blackdetect=d=0.25:pix_th=0.10,freezedetect=n=-60dB:d=1.5[vq];[v2]select='gt(scene,{scene_threshold})',showinfo,nullsink",
                "-map", "[vq]",
            ]
        elif v_stream:
            qc_cmd += ["-vf", "blackdetect=d=0.25:pix_th=0.10,freezedetect=n=-60dB:d=1.5"]
        else:
            qc_cmd += ["-vn"]
        if a_stream:
            if v_stream and want_cuts:
                qc_cmd += ["-map", "0:a", "-af", "silencedetect=n=-50dB:d=1.8,ebur128=peak=true"]
            else:
                qc_cmd += ["-af", "silencedetect=n=-50dB:d=1.8,ebur128=peak=true"]
        else:
            qc_cmd += ["-an"]
        qc_cmd += ["-f", "null", "-"]
        try:
            qc_proc = subprocess.run(qc_cmd, capture_output=True, text=True, timeout=180 if (v_stream and a_stream) else 120)
            qc_log = qc_proc.stderr or ""
            scan_exit_code = int(getattr(qc_proc, "returncode", 1) or 0)
            if scan_exit_code != 0:
                scan_failed = True
                scan_error = "ffmpeg_qc_failed"
                tail = qc_log.strip().splitlines()[-3:]
                detail = f": {' | '.join(tail)[:400]}" if tail else ""
                warnings.append(f"FFmpeg media stream QC scan failed with exit code {scan_exit_code}{detail}")
            else:
                if v_stream:
                    black_hits = re.findall(r"black_duration:([0-9.]+)", qc_log)
                    freeze_hits = re.findall(r"freeze_duration:([0-9.]+)", qc_log)
                    if want_cuts:
                        scene_ts = [float(t) for t in re.findall(r"pts_time:([0-9.]+)", qc_log)]
                    if black_hits:
                        warnings.append(f"Detected {len(black_hits)} black segment(s): {black_hits}.")
                    if freeze_hits and duration > 2.0:
                        warnings.append(f"Detected {len(freeze_hits)} frozen video segment(s): {freeze_hits}.")
                if a_stream:
                    lufs, true_peak, silence_hits = _parse_audio_qc_stderr(qc_log, duration, warnings)
        except subprocess.TimeoutExpired:
            scan_failed = True
            scan_error = "ffmpeg_qc_timeout"
            warnings.append("Media stream QC scan timed out.")
        except OSError as exc:
            scan_failed = True
            scan_error = "ffmpeg_qc_failed"
            warnings.append(f"FFmpeg media stream QC scan could not start: {exc}")

    extras: dict[str, Any] = {}
    if want_sheet or want_cuts:
        sheet_ts: list[float] = []
        cut_ts: list[float] = []
        if want_sheet:
            cnt = max(1, max(1, cols) * max(1, rows))
            sheet_ts = [round((duration * i) / max(1, cnt - 1), 3) if cnt > 1 and duration > 0 else 0.0 for i in range(cnt)]
            if duration > 0.1 and cnt > 1:
                sheet_ts[-1] = max(0.0, round(duration - 0.08, 3))
        if want_cuts:
            cut_ts = _select_cut_timestamps(scene_ts, duration, max_frames)
        unique_ts = sorted({round(t, 3) for t in [*sheet_ts, *cut_ts]})
        with tempfile.TemporaryDirectory(prefix="coedit_qc_grids_") as tmp:
            fetched = _extract_frames_parallel(ffmpeg, src, unique_ts, Path(tmp), prefix="q")
            by_ts = {round(ts, 3): fp for ts, fp in fetched}
            if want_sheet:
                s_out = Path(contact_sheet_png)
                s_items = [(ts, by_ts[round(ts, 3)]) for ts in sheet_ts if round(ts, 3) in by_ts]
                s_rendered = _compose_grid_from_frames(s_items, vw, vh, s_out, cols=max(1, cols), safe_zone_9x16=safe_zone_9x16)
                if s_rendered > 0:
                    s_res = {"ok": True, "status": "generated", "qa_gate": "diagnostic_only", "output_png": str(s_out), "frames_extracted": s_rendered}
                    record_qa_verification(str(src), "contact_sheet", {**s_res, "diagnostic_only": True})
                    extras["contact_sheet_png"] = str(s_out)
            if want_cuts:
                c_out = Path(cut_frames_png)
                c_items = [(ts, by_ts[round(ts, 3)]) for ts in cut_ts if round(ts, 3) in by_ts]
                c_rendered = _compose_grid_from_frames(c_items, vw, vh, c_out, cols=min(4, max(1, len(c_items))), safe_zone_9x16=safe_zone_9x16)
                if c_rendered > 0:
                    c_res = {"ok": True, "status": "generated", "qa_gate": "diagnostic_only", "output_png": str(c_out), "frames_extracted": c_rendered, "detected_scene_changes": len(scene_ts)}
                    record_qa_verification(str(src), "cut_frames", {**c_res, "diagnostic_only": True})
                    extras["cut_frames_png"] = str(c_out)
                    extras["detected_scene_changes"] = len(scene_ts)

    result = {
        "ok": not scan_failed,
        "passed": (not scan_failed) and len(warnings) == 0,
        "warnings": warnings,
        "audio_present": bool(a_stream),
        "aspect_check": aspect_check,
        "duration_sec": duration,
        "resolution": f"{vw}x{vh}",
        "integrated_lufs": lufs,
        "true_peak_dbfs": true_peak,
        "silence_durations": silence_hits,
        **({"error": scan_error, "exit_code": scan_exit_code} if scan_failed else {}),
        **extras,
    }
    # Always persist the latest verdict (including failures) so an older passing record cannot survive.
    record_qa_verification(str(src), "video_qc", result)
    return result


@mcp.tool()
def inspect_image_metrics(image_path: str) -> dict[str, Any]:
    """Analyze brightness, contrast, sharpness, shadow/highlight clipping, center balance, and color palette."""
    src = Path(image_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": image_path}

    Image, _, _, ImageFilter, _, ImageStat, UnidentifiedImageError = _pil_all()
    try:
        img = Image.open(src).convert("RGB")
    except (UnidentifiedImageError, OSError) as exc:
        return {"ok": False, "error": "invalid_image_file", "path": image_path, "message": str(exc)}

    gray = img.convert("L")
    stat = ImageStat.Stat(gray)
    mean_luma = float(stat.mean[0])
    contrast_std = float(stat.stddev[0])

    hist = gray.histogram()
    total_px = max(1, sum(hist))
    crushed_black_pct = round((sum(hist[:10]) / total_px) * 100.0, 2)
    blown_white_pct = round((sum(hist[248:]) / total_px) * 100.0, 2)

    edges = gray.filter(ImageFilter.FIND_EDGES)
    sharpness = float(ImageStat.Stat(edges).mean[0])

    cw, ch = img.width // 4, img.height // 4
    center_crop = edges.crop((cw, ch, max(cw + 1, img.width - cw), max(ch + 1, img.height - ch)))
    center_sharpness = float(ImageStat.Stat(center_crop).mean[0])

    quant = img.resize((96, 96)).quantize(colors=4).convert("RGB")
    palette_counts = sorted(quant.getcolors(maxcolors=16) or [], reverse=True)
    dominant_hex = [f"#{r:02X}{g:02X}{b:02X}" for _, (r, g, b) in palette_counts[:4]]

    warnings: list[str] = []
    bright_pct = round((sum(hist[160:]) / total_px) * 100.0, 2)
    intentional_dark = mean_luma >= 6.0 and contrast_std >= 25.0 and bright_pct >= 0.5
    if mean_luma < 18 and not intentional_dark:
        warnings.append("Image is very dark (mean luma < 18).")
    elif mean_luma > 240:
        warnings.append("Image is heavily overexposed (mean luma > 240).")
    if contrast_std < 12:
        warnings.append("Low tonal contrast (flat/washed image).")
    if blown_white_pct > 25.0:
        warnings.append(f"High blown-highlight area ({blown_white_pct}% > 25%).")

    res = {
        "ok": True,
        "passed": len(warnings) == 0,
        "warnings": warnings,
        "width": img.width,
        "height": img.height,
        "mean_luma": round(mean_luma, 2),
        "contrast_stddev": round(contrast_std, 2),
        "edge_sharpness": round(sharpness, 2),
        "center_edge_sharpness": round(center_sharpness, 2),
        "crushed_black_pct": crushed_black_pct,
        "bright_highlight_pct": bright_pct,
        "blown_white_pct": blown_white_pct,
        "dominant_palette": dominant_hex,
    }
    record_qa_verification(str(src), "image_metrics", res)
    return res


@mcp.tool()
def inspect_audio_qc(audio_path: str) -> dict[str, Any]:
    """Run automated audio-only QC: stream presence, duration, silence gaps, LUFS loudness, and true peak clipping."""
    src = Path(audio_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": audio_path}
    info, probe_err = _probe_json(src)
    if probe_err or info is None:
        return probe_err or {"ok": False, "error": "ffprobe_failed"}

    duration = float(info.get("format", {}).get("duration") or 0.0)
    a_stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)
    if not a_stream:
        return {"ok": False, "error": "no_audio_stream", "path": audio_path}

    ffmpeg = _ffmpeg()
    if not ffmpeg:
        return {"ok": False, "error": "ffmpeg_not_found"}
    warnings: list[str] = []
    if duration <= 0.05:
        warnings.append("Audio duration is zero or near-zero.")
    lufs: float | None = None
    true_peak: float | None = None
    silence_hits: list[str] = []
    scan_failed = False
    scan_error: str | None = None
    scan_exit_code: int | None = None
    try:
        a_qc = subprocess.run(
            [
                ffmpeg, "-i", str(src),
                "-af", "silencedetect=n=-50dB:d=1.8,ebur128=peak=true",
                "-vn", "-f", "null", "-",
            ],
            capture_output=True, text=True, timeout=120,
        )
        a_log = a_qc.stderr or ""
        scan_exit_code = int(getattr(a_qc, "returncode", 1) or 0)
        if scan_exit_code != 0:
            scan_failed = True
            scan_error = "ffmpeg_qc_failed"
            tail = a_log.strip().splitlines()[-3:]
            detail = f": {' | '.join(tail)[:400]}" if tail else ""
            warnings.append(f"FFmpeg audio stream QC scan failed with exit code {scan_exit_code}{detail}")
        else:
            lufs, true_peak, silence_hits = _parse_audio_qc_stderr(a_log, duration, warnings)
    except subprocess.TimeoutExpired:
        scan_failed = True
        scan_error = "ffmpeg_qc_timeout"
        warnings.append("Audio stream QC scan timed out.")
    except OSError as exc:
        scan_failed = True
        scan_error = "ffmpeg_qc_failed"
        warnings.append(f"FFmpeg audio stream QC scan could not start: {exc}")

    result = {
        "ok": not scan_failed,
        "passed": (not scan_failed) and len(warnings) == 0,
        "warnings": warnings,
        "duration_sec": duration,
        "integrated_lufs": lufs,
        "true_peak_dbfs": true_peak,
        "silence_durations": silence_hits,
        **({"error": scan_error, "exit_code": scan_exit_code} if scan_failed else {}),
    }
    # Always persist the latest verdict (including failures) so an older passing record cannot survive.
    record_qa_verification(str(src), "audio_qc", result)
    return result


def _macos_window_rect(window_title: str) -> tuple[int, int, int, int] | None:
    if not window_title.strip():
        return None
    # Prefer the cached native coedit_ax helper when available for millisecond window lookup across multi-window apps.
    try:
        ax_bin = Path.home() / ".coedit" / "tools" / "bin" / "coedit_ax"
        if ax_bin.is_file():
            ax_res = subprocess.run([str(ax_bin), "rect", window_title], capture_output=True, text=True, timeout=4)
            if ax_res.returncode == 0 and ax_res.stdout.strip().startswith("{"):
                data = json.loads(ax_res.stdout)
                r = data.get("rect")
                if data.get("ok") and isinstance(r, list) and len(r) == 4 and int(r[2]) > 20 and int(r[3]) > 20:
                    return int(r[0]), int(r[1]), int(r[2]), int(r[3])
    except Exception:
        pass
    safe = window_title.replace("\\", "\\\\").replace('"', '\\"').replace("\r", "").replace("\n", "")
    script = f'''
tell application "System Events"
  set procs to every process whose background only is false and name contains "{safe}"
  if (count of procs) < 1 then return ""
  tell item 1 of procs
    set winCount to count of windows
    if winCount < 1 then return ""
    set bestArea to 0
    set bestCoords to ""
    repeat with w in windows
      try
        set p to position of w
        set s to size of w
        set ww to (item 1 of s as integer)
        set hh to (item 2 of s as integer)
        if ww > 20 and hh > 20 then
          set area to ww * hh
          if area > bestArea then
            set bestArea to area
            set bestCoords to (item 1 of p as text) & "," & (item 2 of p as text) & "," & (ww as text) & "," & (hh as text)
          end if
        end if
      end try
    end repeat
    return bestCoords
  end tell
end tell
'''
    try:
        res = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=6)
        raw = res.stdout.strip()
        parts = [int(float(x.strip())) for x in raw.split(",")] if raw else []
        if len(parts) == 4 and parts[2] > 20 and parts[3] > 20:
            return parts[0], parts[1], parts[2], parts[3]
    except Exception:
        return None
    return None


@mcp.tool()
def capture_window_and_diff(
    output_png: str,
    window_title: str = "",
    previous_png: str = "",
) -> dict[str, Any]:
    """Capture desktop/window screenshot across Windows/macOS/Linux and optionally compute pixel diff vs previous_png."""
    out = Path(output_png)
    out.parent.mkdir(parents=True, exist_ok=True)

    captured = False
    capture_scope = "fullscreen"
    if is_macos():
        rect = _macos_window_rect(window_title) if window_title else None
        cmd = ["screencapture", "-x"]
        if rect:
            cmd += ["-R", f"{rect[0]},{rect[1]},{rect[2]},{rect[3]}"]
            capture_scope = "window"
        cmd.append(str(out))
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
            captured = res.returncode == 0 and out.exists()
        except Exception as exc:
            return {"ok": False, "error": "screenshot_failed", "message": str(exc)}
    elif is_windows() or is_linux():
        try:
            bbox = None
            if is_windows() and window_title:
                try:
                    import uiautomation as auto  # type: ignore
                    win = auto.WindowControl(searchDepth=1, SubName=window_title)
                    if win.Exists(1, 0.2):
                        r = win.BoundingRectangle
                        if r.width() > 20 and r.height() > 20:
                            bbox = (r.left, r.top, r.right, r.bottom)
                            capture_scope = "window"
                except Exception:
                    bbox = None
            Image, _, _, _, ImageGrab, _, _ = _pil_all()
            shot = ImageGrab.grab(bbox=bbox)
            shot.save(str(out), format="PNG")
            captured = out.exists()
        except Exception as exc:
            return {"ok": False, "error": "screenshot_failed", "message": str(exc)}
    else:
        return {"ok": False, "error": "unsupported_platform"}

    if not captured:
        return {"ok": False, "error": "screenshot_failed", "output_png": str(out)}

    diff_pct: float | None = None
    if previous_png and Path(previous_png).exists():
        Image, ImageChops, _, _, _, ImageStat, _ = _pil_all()
        a = Image.open(previous_png).convert("RGB")
        b = Image.open(out).convert("RGB")
        if a.size != b.size:
            b = b.resize(a.size, Image.Resampling.BILINEAR)
        diff = ImageChops.difference(a, b)
        mean_diff = sum(ImageStat.Stat(diff).mean) / 3.0
        diff_pct = round((mean_diff / 255.0) * 100.0, 3)

    res_obj = {
        "ok": True,
        "status": "generated",
        "qa_gate": "diagnostic_only",
        "output_png": str(out),
        "window_title_filter": window_title or None,
        "capture_scope": capture_scope,
        "diff_percent_vs_previous": diff_pct,
    }
    record_qa_verification(str(out), "ui_capture", {**res_obj, "diagnostic_only": True})
    return res_obj


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
