"""CoEdit Media MCP Server: FFmpeg, FFprobe, beat/drop detection, scalable captions, faster-whisper & thumbnails."""

from __future__ import annotations

import array
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import math
import re
import statistics
import subprocess
import tempfile
import textwrap
import threading
from functools import lru_cache
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from mcp.server.mcpserver import MCPServer

from common.platform_paths import find_executable, get_coedit_root, select_h264_encoder_args

mcp = MCPServer("coedit-media")

_WHISPER_LOCK = threading.Lock()
_WHISPER_MODELS: dict[tuple[int, str, str, str], Any] = {}


def _pil() -> tuple[Any, Any, Any]:
    from PIL import Image, ImageDraw, ImageFont  # type: ignore

    return Image, ImageDraw, ImageFont

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff"}


def _ffmpeg() -> str:
    exe = find_executable(
        ["ffmpeg", "ffmpeg.exe"],
        [
            r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe",
            r"C:\ffmpeg\bin\ffmpeg.exe",
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
        ],
    )
    if not exe:
        raise FileNotFoundError("ffmpeg not found. Run `node scripts/setup.mjs` to install FFmpeg.")
    return exe


def _ffprobe() -> str:
    exe = find_executable(
        ["ffprobe", "ffprobe.exe"],
        [
            r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffprobe.exe",
            r"C:\ffmpeg\bin\ffprobe.exe",
            "/opt/homebrew/bin/ffprobe",
            "/usr/local/bin/ffprobe",
        ],
    )
    if not exe:
        raise FileNotFoundError("ffprobe not found. Run `node scripts/setup.mjs` to install FFmpeg.")
    return exe


def _load_presets() -> dict[str, Any]:
    path = get_coedit_root() / "presets" / "defaults.json"
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def _escape_ffmpeg_filter_path(path: Path) -> str:
    s = path.resolve().as_posix()
    return s.replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")


@lru_cache(maxsize=8)
def _has_ffmpeg_filter(filter_name: str) -> bool:
    try:
        res = subprocess.run([_ffmpeg(), "-filters"], capture_output=True, text=True, timeout=15)
        return bool(re.search(rf"(?m)^\s*[T.S]+\s+{re.escape(filter_name)}\s+", res.stdout))
    except Exception:
        return False


def _concat_file_line(path: Path) -> str:
    escaped = path.resolve().as_posix().replace("'", r"'\''")
    return f"file '{escaped}'"


def _atempo_chain(speed: float) -> str:
    if abs(speed - 1.0) < 1e-6:
        return "anull"
    filters: list[str] = []
    rem = float(speed)
    while rem > 2.0:
        filters.append("atempo=2.0")
        rem /= 2.0
    while rem < 0.5:
        filters.append("atempo=0.5")
        rem /= 0.5
    filters.append(f"atempo={rem:.4f}")
    return ",".join(filters)


def _probe_raw(media_path: str) -> dict[str, Any]:
    p = Path(media_path)
    if not p.exists():
        raise FileNotFoundError(f"Media file not found: {media_path}")
    cmd = [
        _ffprobe(),
        "-v", "quiet",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        str(p),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=30)
    return json.loads(res.stdout)


@mcp.tool()
def probe_media(media_path: str) -> dict[str, Any]:
    """Inspect video, audio, or image metadata (dimensions, FPS, duration, streams)."""
    p = Path(media_path)
    if not p.exists():
        return {"ok": False, "error": "file_not_found", "path": media_path}
    try:
        raw = _probe_raw(media_path)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "ffprobe_timeout", "path": media_path}
    except Exception as exc:
        return {"ok": False, "error": "probe_failed", "path": media_path, "message": str(exc)}

    fmt = raw.get("format", {})
    streams = raw.get("streams", [])
    v_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
    a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)

    fps = None
    if v_stream and v_stream.get("r_frame_rate") and "/" in v_stream["r_frame_rate"]:
        num, den = v_stream["r_frame_rate"].split("/", 1)
        if float(den) != 0:
            fps = round(float(num) / float(den), 3)

    return {
        "ok": True,
        "path": str(p.resolve()),
        "duration_sec": float(fmt.get("duration") or 0.0),
        "size_bytes": int(fmt.get("size") or 0),
        "has_video": v_stream is not None,
        "has_audio": a_stream is not None,
        "width": int(v_stream["width"]) if v_stream and "width" in v_stream else None,
        "height": int(v_stream["height"]) if v_stream and "height" in v_stream else None,
        "fps": fps,
        "video_codec": v_stream.get("codec_name") if v_stream else None,
        "audio_codec": a_stream.get("codec_name") if a_stream else None,
        "sample_rate": int(a_stream["sample_rate"]) if a_stream and a_stream.get("sample_rate") else None,
    }


@mcp.tool()
def analyze_audio_beats(
    audio_path: str,
    min_gap_sec: float = 0.35,
    max_beats: int = 160,
) -> dict[str, Any]:
    """Detect beat onsets, estimated BPM, peak energy drop timestamp, and silence intervals in an audio/video file."""
    if min_gap_sec <= 0 or max_beats <= 0:
        return {"ok": False, "error": "invalid_beat_parameters", "min_gap_sec": min_gap_sec, "max_beats": max_beats}
    src = Path(audio_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": audio_path}

    ffmpeg = _ffmpeg()
    sample_rate = 16000
    try:
        proc = subprocess.run(
            [
                ffmpeg, "-v", "info", "-i", str(src),
                "-filter_complex", "[0:a]aformat=sample_rates=16000:channel_layouts=mono,asplit=2[a][s];[s]silencedetect=n=-42dB:d=0.45[sout]",
                "-map", "[a]", "-f", "s16le", "pipe:1",
                "-map", "[sout]", "-f", "null", "-",
            ],
            capture_output=True,
            timeout=120,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "audio_decode_timeout", "path": audio_path}
    if proc.returncode != 0 or not proc.stdout:
        return {"ok": False, "error": "audio_decode_failed", "stderr": proc.stderr.decode("utf-8", errors="ignore")}

    samples = array.array("h")
    samples.frombytes(proc.stdout)
    if len(samples) < sample_rate // 10:
        return {"ok": False, "error": "audio_too_short"}

    hop = 400  # 25ms frames (40 fps energy envelope)
    win = 800  # 50ms RMS window = 2 adjacent 400-sample blocks
    block_sq: list[float] = []
    for i in range(0, len(samples) - hop + 1, hop):
        chunk = samples[i : i + hop]
        block_sq.append(float(sum(s * s for s in chunk)))
    energies: list[float] = [
        math.sqrt((block_sq[k] + block_sq[k + 1]) / win) / 32768.0
        for k in range(len(block_sq) - 1)
    ]

    if len(energies) < 8:
        return {"ok": False, "error": "audio_too_short"}

    # Novelty/onset flux relative to short trailing baseline
    flux: list[float] = []
    for i, e in enumerate(energies):
        lo = max(0, i - 12)
        hi = max(1, i)
        base = sum(energies[lo:hi]) / max(1, hi - lo)
        flux.append(max(0.0, e - base))

    nonzero_flux = [x for x in flux if x > 1e-5]
    mean_f = statistics.mean(nonzero_flux) if nonzero_flux else 0.0
    std_f = statistics.pstdev(nonzero_flux) if len(nonzero_flux) > 1 else 0.0
    thresh = mean_f + 1.05 * std_f

    beats: list[float] = []
    last_t = -min_gap_sec
    for i in range(1, len(flux) - 1):
        if flux[i] > thresh and flux[i] >= flux[i - 1] and flux[i] >= flux[i + 1]:
            t = round(i * (hop / sample_rate), 3)
            if t - last_t >= min_gap_sec:
                beats.append(t)
                last_t = t
                if len(beats) >= max_beats:
                    break

    # Estimate BPM from median inter-beat interval
    bpm: float | None = None
    if len(beats) >= 3:
        ibis = [beats[k + 1] - beats[k] for k in range(len(beats) - 1)]
        med = statistics.median(ibis)
        if 0.25 <= med <= 2.0:
            est = 60.0 / med
            while est < 75.0:
                est *= 2.0
            while est > 180.0:
                est /= 2.0
            bpm = round(est, 1)

    # Detect biggest 1-second energy drop (surge from prior 1s to next 1s)
    span = 40  # 1.0s at 40 Hz
    drop_sec = beats[0] if beats else 0.0
    best_surge = -1.0
    if len(energies) > span * 2:
        for i in range(span, len(energies) - span):
            before = sum(energies[i - span : i]) / span
            after = sum(energies[i : i + span]) / span
            surge = after - before
            if surge > best_surge:
                best_surge = surge
                drop_sec = round(i * (hop / sample_rate), 3)

    sil_stderr = proc.stderr.decode("utf-8", errors="ignore")
    starts = [float(x) for x in re.findall(r"silence_start:\s*([0-9.]+)", sil_stderr)]
    ends = [float(x) for x in re.findall(r"silence_end:\s*([0-9.]+)", sil_stderr)]
    silences = [{"start": s, "end": e} for s, e in zip(starts, ends)]

    return {
        "ok": True,
        "duration_sec": round(len(samples) / sample_rate, 3),
        "beats_sec": beats,
        "beats_count": len(beats),
        "estimated_bpm": bpm,
        "peak_drop_sec": drop_sec,
        "silences": silences,
    }


def _verify_media_output(out_path: Path, *, require_video: bool = False, require_audio: bool = False) -> dict[str, Any]:
    """Verify rendered output exists, is non-empty, probes cleanly, and contains expected streams."""
    if not out_path.is_file() or out_path.stat().st_size <= 0:
        return {"ok": False, "error": "output_file_missing_or_empty", "path": str(out_path)}
    probe = probe_media(str(out_path))
    if not probe.get("ok"):
        return {"ok": False, "error": "output_probe_failed", "path": str(out_path), "probe": probe}
    if require_video and not probe.get("has_video"):
        return {"ok": False, "error": "output_missing_video_stream", "path": str(out_path), "probe": probe}
    if require_audio and not probe.get("has_audio"):
        return {"ok": False, "error": "output_missing_audio_stream", "path": str(out_path), "probe": probe}
    return probe


@mcp.tool()
def auto_cut_to_beats(
    clips: list[dict[str, Any]],
    music_path: str,
    output_path: str,
    target_duration_sec: float = 15.0,
    width: int = 1080,
    height: int = 1920,
    fps: int = 30,
    cuts_per_n_beats: int = 2,
    target_profile: str = "ad-punchy",
    quality: str = "final",
) -> dict[str, Any]:
    """Automatically cut and assemble input clips locked to detected music beats & energy drop, then normalize LUFS."""
    if not clips:
        return {"ok": False, "error": "empty_clips"}
    if target_duration_sec <= 0 or cuts_per_n_beats <= 0:
        return {"ok": False, "error": "invalid_beat_cut_settings", "target_duration_sec": target_duration_sec, "cuts_per_n_beats": cuts_per_n_beats}
    for idx, c in enumerate(clips):
        raw_cp = str(c.get("path") or "")
        cp = raw_cp if raw_cp.strip() else ""
        if not cp or not Path(cp).exists():
            return {"ok": False, "error": "missing_clip" if cp else "invalid_clip_spec", "clip_index": idx, "path": cp}
    beat_info = analyze_audio_beats(music_path)
    if not beat_info.get("ok"):
        return beat_info

    beats = [b for b in beat_info["beats_sec"] if 0.2 <= b <= target_duration_sec - 0.3]
    step = max(1, cuts_per_n_beats)
    cut_points = [0.0] + beats[::step]
    if cut_points[-1] < target_duration_sec - 0.35:
        cut_points.append(round(target_duration_sec, 3))
    else:
        cut_points[-1] = round(target_duration_sec, 3)

    # Deduplicate tiny segments < 0.35s
    clean_cuts = [cut_points[0]]
    for t in cut_points[1:]:
        if t - clean_cuts[-1] >= 0.35:
            clean_cuts.append(t)
    if len(clean_cuts) < 2:
        clean_cuts = [0.0, round(target_duration_sec, 3)]

    cut_clips: list[dict[str, Any]] = []
    drop_sec = beat_info.get("peak_drop_sec") or 0.0
    for idx in range(len(clean_cuts) - 1):
        seg_start = clean_cuts[idx]
        seg_dur = round(clean_cuts[idx + 1] - seg_start, 3)
        src_clip = clips[idx % len(clips)]
        src_path = src_clip["path"]
        is_drop_seg = abs(seg_start - drop_sec) < 0.6
        item: dict[str, Any] = {
            "path": src_path,
            "start_sec": float(src_clip.get("start_sec") or 0.0),
            "duration_sec": seg_dur,
            "ken_burns": Path(src_path).suffix.lower() in IMAGE_EXTS or is_drop_seg,
        }
        cut_clips.append(item)

    tmp_cut = Path(output_path).with_name(f".{Path(output_path).stem}_rawcut.mp4")
    assembled = trim_concat_and_reframe(cut_clips, str(tmp_cut), width=width, height=height, fps=fps, quality=quality)
    if not assembled.get("ok"):
        return assembled

    mixed = mix_audio_duck_normalize(
        str(tmp_cut),
        output_path,
        music_path=music_path,
        target_profile=target_profile,
        duck_music_below_dialogue=False,
    )
    tmp_cut.unlink(missing_ok=True)
    if not mixed.get("ok"):
        return mixed

    final_probe = _verify_media_output(Path(output_path), require_video=True)
    if not final_probe.get("ok"):
        return {**final_probe, "output_path": str(Path(output_path).resolve())}

    return {
        "ok": True,
        "output_path": str(Path(output_path).resolve()),
        "estimated_bpm": beat_info.get("estimated_bpm"),
        "peak_drop_sec": drop_sec,
        "cut_timestamps": clean_cuts,
        "segments_count": len(cut_clips),
        "probe": final_probe,
    }


def _fmt_srt_ts(sec: float) -> str:
    ms = int(round(max(0.0, sec) * 1000))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _fmt_ass_ts(sec: float) -> str:
    cs = int(round(max(0.0, sec) * 100))
    h, rem = divmod(cs, 360000)
    m, rem = divmod(rem, 6000)
    s, cs = divmod(rem, 100)
    return f"{h:d}:{m:02d}:{s:02d}.{cs:02d}"


@mcp.tool()
def transcribe_captions(
    media_path: str,
    output_dir: str,
    model_size: str = "base",
    style_preset: str = "bold-9x16",
    max_words_per_card: int = 4,
) -> dict[str, Any]:
    """Run offline speech-to-text via faster-whisper to produce SRT, styled ASS captions, and word timestamps."""
    try:
        from faster_whisper import WhisperModel  # type: ignore
    except Exception:
        return {
            "ok": False,
            "error": "faster_whisper_not_installed",
            "install_hint": "Run `uv sync --extra captions` inside CoEdit to enable offline speech-to-text.",
        }

    src = Path(media_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": media_path}

    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)
    stem = src.stem

    cache_key = (id(WhisperModel), str(model_size), "auto", "int8")
    with _WHISPER_LOCK:
        model = _WHISPER_MODELS.get(cache_key)
        if model is None:
            model = WhisperModel(model_size, device="auto", compute_type="int8")
            if len(_WHISPER_MODELS) >= 3:
                _WHISPER_MODELS.clear()
            _WHISPER_MODELS[cache_key] = model
    segments_gen, info = model.transcribe(str(src), word_timestamps=True)
    words: list[dict[str, Any]] = []
    full_segments: list[dict[str, Any]] = []
    for seg in segments_gen:
        full_segments.append({"start": seg.start, "end": seg.end, "text": seg.text.strip()})
        for w in getattr(seg, "words", None) or []:
            words.append({"start": w.start, "end": w.end, "word": w.word.strip()})

    cards: list[dict[str, Any]] = []
    if words:
        for i in range(0, len(words), max(1, max_words_per_card)):
            chunk = words[i : i + max_words_per_card]
            cards.append({
                "start": chunk[0]["start"],
                "end": chunk[-1]["end"],
                "text": " ".join(c["word"] for c in chunk).strip(),
            })
    else:
        cards = full_segments

    srt_lines = []
    for idx, c in enumerate(cards, 1):
        srt_lines.append(f"{idx}\n{_fmt_srt_ts(c['start'])} --> {_fmt_srt_ts(c['end'])}\n{c['text']}\n")
    srt_path = out / f"{stem}.srt"
    srt_path.write_text("\n".join(srt_lines), encoding="utf-8")

    presets = _load_presets().get("captions", {})
    st = presets.get(style_preset, presets.get("bold-9x16", {}))
    font = st.get("font", "Arial")
    size = int(st.get("font_size", 56))
    prim = st.get("primary_colour", "&H00FFFFFF")
    outl_col = st.get("outline_colour", "&H00000000")
    outline = int(st.get("outline", 4))
    shadow = int(st.get("shadow", 2))
    align = int(st.get("alignment", 2))
    margin_v = int(st.get("margin_v", 420))

    ass_header = "\n".join([
        "[Script Info]",
        "ScriptType: v4.00+",
        "PlayResX: 1080",
        "PlayResY: 1920",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        f"Style: Default,{font},{size},{prim},&H000000FF,{outl_col},&H80000000,-1,0,0,0,100,100,0,0,1,{outline},{shadow},{align},80,80,{margin_v},1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ])
    events = []
    for c in cards:
        ass_text = str(c["text"]).replace("\r", "").replace("\n", r"\N")
        events.append(f"Dialogue: 0,{_fmt_ass_ts(c['start'])},{_fmt_ass_ts(c['end'])},Default,,0,0,0,,{ass_text}")
    ass_path = out / f"{stem}.ass"
    ass_path.write_text(ass_header + "\n" + "\n".join(events) + "\n", encoding="utf-8")

    return {
        "ok": True,
        "language": getattr(info, "language", "unknown"),
        "srt_path": str(srt_path),
        "ass_path": str(ass_path),
        "cards_count": len(cards),
        "words": words,
    }


@mcp.tool()
def trim_concat_and_reframe(
    clips: list[dict[str, Any]],
    output_path: str,
    width: int = 1080,
    height: int = 1920,
    fps: int = 30,
    audio_path: str | None = None,
    quality: str = "final",
    max_workers: int = 4,
    title_text: str = "",
) -> dict[str, Any]:
    """Assemble video/image clips into a single reframed MP4 (default 9:16 1080x1920) using parallel HW/fast segment encoding."""
    if not clips:
        return {"ok": False, "error": "empty_clips", "message": "Provide at least one clip."}
    if width <= 0 or height <= 0 or fps <= 0:
        return {"ok": False, "error": "invalid_canvas_spec", "width": width, "height": height, "fps": fps}

    width = max(2, int(width) - (int(width) % 2))
    height = max(2, int(height) - (int(height) % 2))
    ffmpeg = _ffmpeg()
    if width <= 0 or height <= 0:
        return {"ok": False, "error": "invalid_dimensions", "width": width, "height": height}
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    enc_args = select_h264_encoder_args(ffmpeg, quality=quality)

    def _build_and_encode_segment(idx: int, c: dict[str, Any], seg: Path, title_overlay_png: Path | None = None) -> dict[str, Any] | None:
        raw_path = str(c.get("path") or "")
        if not raw_path.strip():
            return {"ok": False, "error": "invalid_clip_spec", "clip_index": idx}
        src = Path(raw_path)
        if not src.exists():
            return {"ok": False, "error": "missing_clip", "path": str(src)}

        is_img = src.suffix.lower() in IMAGE_EXTS
        vf = (
            f"scale={width}:{height}:force_original_aspect_ratio=increase,"
            f"crop={width}:{height},setsar=1,fps={fps},format=yuv420p"
        )

        if is_img:
            raw_dur = c.get("duration_sec")
            dur = 3.0 if raw_dur is None else float(raw_dur)
            if dur <= 0:
                return {"ok": False, "error": "invalid_clip_duration", "clip_index": idx}
            if c.get("ken_burns"):
                frames = max(1, int(round(dur * fps)))
                vf = (
                    f"scale={int(width * 1.2)}:{int(height * 1.2)}:force_original_aspect_ratio=increase,"
                    f"crop={int(width * 1.2)}:{int(height * 1.2)},"
                    f"zoompan=z='min(zoom+0.0012,1.15)':d={frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s={width}x{height}:fps={fps},"
                    f"setsar=1,format=yuv420p"
                )
            cmd = [
                ffmpeg, "-y",
                "-loop", "1", "-t", str(dur), "-i", str(src),
                "-f", "lavfi", "-t", str(dur), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
            ]
            if title_overlay_png is not None:
                cmd += [
                    "-i", str(title_overlay_png),
                    "-filter_complex", f"[0:v]{vf}[vbase];[vbase][2:v]overlay=0:0[vout]",
                    "-map", "[vout]", "-map", "1:a:0",
                ]
            else:
                cmd += ["-vf", vf]
            cmd += [
                *enc_args,
                "-c:a", "aac", "-b:a", "192k", "-shortest",
                str(seg),
            ]
        else:
            probe = probe_media(str(src))
            if not probe.get("ok"):
                return probe
            start = c.get("start_sec")
            end = c.get("end_sec")
            dur = c.get("duration_sec")
            speed = float(c.get("speed") if c.get("speed") is not None else 1.0)
            if speed <= 0:
                return {"ok": False, "error": "invalid_clip_speed", "clip_index": idx, "speed": speed}
            if dur is not None and float(dur) <= 0:
                return {"ok": False, "error": "invalid_clip_duration", "clip_index": idx}

            in_args: list[str] = []
            if start is not None:
                in_args += ["-ss", str(float(start))]
            if end is not None and start is not None:
                in_args += ["-t", str(max(0.05, float(end) - float(start)))]
            elif dur is not None:
                in_args += ["-t", str(float(dur))]

            if speed != 1.0:
                vf = f"setpts=PTS/{speed}," + vf

            if probe.get("has_audio"):
                af = _atempo_chain(speed)
                cmd = [ffmpeg, "-y", *in_args, "-i", str(src)]
                if title_overlay_png is not None:
                    cmd += [
                        "-i", str(title_overlay_png),
                        "-filter_complex", f"[0:v]{vf}[vbase];[vbase][1:v]overlay=0:0[vout]",
                        "-map", "[vout]", "-map", "0:a:0",
                    ]
                else:
                    cmd += ["-vf", vf]
                cmd += [
                    "-af", af,
                    "-ar", "48000", "-ac", "2",
                    *enc_args,
                    "-c:a", "aac", "-b:a", "192k",
                    str(seg),
                ]
            else:
                seg_dur = float(dur or ((float(end) - float(start or 0)) if end is not None else probe["duration_sec"]) or 2.0) / speed
                cmd = [
                    ffmpeg, "-y", *in_args, "-i", str(src),
                    "-f", "lavfi", "-t", str(max(0.1, seg_dur)), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
                ]
                if title_overlay_png is not None:
                    cmd += [
                        "-i", str(title_overlay_png),
                        "-filter_complex", f"[0:v]{vf}[vbase];[vbase][2:v]overlay=0:0[vout]",
                        "-map", "[vout]", "-map", "1:a:0",
                    ]
                else:
                    cmd += ["-vf", vf]
                cmd += [
                    *enc_args,
                    "-c:a", "aac", "-b:a", "192k", "-shortest",
                    str(seg),
                ]

        subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=180)
        return None

    try:
        with tempfile.TemporaryDirectory(prefix="coedit_seg_") as tmp:
            tmp_dir = Path(tmp)
            title_overlay_png: Path | None = None
            clean_title = str(title_text or "").strip()
            if clean_title:
                title_overlay_png = tmp_dir / "title_overlay.png"
                top_margin = int(height * 0.085) if height > width else int(height * 0.06)
                _render_overlay_pill_png(
                    clean_title,
                    width,
                    height,
                    title_overlay_png,
                    position="top",
                    margin=top_margin,
                    font_scale=0.056,
                )
            seg_paths = [tmp_dir / f"seg_{idx:03d}.mp4" for idx in range(len(clips))]
            workers = max(1, min(int(max_workers or 4), len(clips), 4))
            if workers == 1:
                for idx, c in enumerate(clips):
                    err = _build_and_encode_segment(idx, c, seg_paths[idx], title_overlay_png)
                    if err:
                        return err
            else:
                errors: dict[int, dict[str, Any]] = {}
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    futs = {
                        pool.submit(_build_and_encode_segment, idx, c, seg_paths[idx], title_overlay_png): idx
                        for idx, c in enumerate(clips)
                    }
                    for fut in as_completed(futs):
                        err = fut.result()
                        if err:
                            errors[futs[fut]] = err
                if errors:
                    return errors[min(errors.keys())]

            concat_txt = tmp_dir / "concat.txt"
            concat_txt.write_text(
                "\n".join(_concat_file_line(p) for p in seg_paths),
                encoding="utf-8",
            )
            merged = tmp_dir / "merged.mp4" if audio_path else out
            subprocess.run(
                [
                    ffmpeg, "-y", "-f", "concat", "-safe", "0", "-i", str(concat_txt),
                    "-c", "copy", "-movflags", "+faststart", str(merged),
                ],
                capture_output=True, text=True, check=True, timeout=180,
            )

            if audio_path:
                aud = Path(audio_path)
                if not aud.exists():
                    return {"ok": False, "error": "missing_audio", "path": audio_path}
                subprocess.run(
                    [
                        ffmpeg, "-y", "-i", str(merged), "-i", str(aud),
                        "-map", "0:v:0", "-map", "1:a:0",
                        "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                        "-shortest", "-movflags", "+faststart", str(out),
                    ],
                    capture_output=True, text=True, check=True, timeout=180,
                )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "ffmpeg_timeout", "output_path": str(out)}
    except subprocess.CalledProcessError as exc:
        return {"ok": False, "error": "ffmpeg_failed", "stderr_tail": (exc.stderr or "")[-2000:]}

    final_probe = _verify_media_output(out, require_video=True)
    if not final_probe.get("ok"):
        return {**final_probe, "output_path": str(out)}
    return {"ok": True, "output_path": str(out), "probe": final_probe}


@mcp.tool()
def mix_audio_duck_normalize(
    video_path: str,
    output_path: str,
    music_path: str | None = None,
    target_profile: str = "social-reels",
    duck_music_below_dialogue: bool = True,
) -> dict[str, Any]:
    """Mix dialogue + music with automatic sidechain ducking and EBU R128 LUFS normalization."""
    src = Path(video_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": video_path}
    ffmpeg = _ffmpeg()
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    probe = probe_media(str(src))
    if not probe.get("ok"):
        return probe

    targets = _load_presets().get("audio_targets", {})
    warning = None
    if target_profile in targets:
        prof = targets[target_profile]
    else:
        prof = {"lufs": -14.0, "true_peak": -1.0, "lra": 7.0}
        warning = f"Unknown audio target_profile '{target_profile}'; fell back to -14 LUFS social-reels default."
    lufs = prof["lufs"]
    tp = prof["true_peak"]
    lra = prof["lra"]

    if music_path:
        mus = Path(music_path)
        if not mus.exists():
            return {"ok": False, "error": "missing_music", "path": music_path}
        if probe["has_audio"] and duck_music_below_dialogue:
            fc = (
                "[0:a]highpass=f=80,asplit=2[voice][sc];"
                "[1:a]volume=-9dB[mus];"
                "[mus][sc]sidechaincompress=threshold=0.03:ratio=6:attack=25:release=350[ducked];"
                f"[voice][ducked]amix=inputs=2:duration=first:dropout_transition=2,loudnorm=I={lufs}:TP={tp}:LRA={lra}[aout]"
            )
        elif probe["has_audio"]:
            fc = (
                "[0:a]highpass=f=80[voice];"
                "[1:a]volume=-12dB[mus];"
                f"[voice][mus]amix=inputs=2:duration=first:dropout_transition=2,loudnorm=I={lufs}:TP={tp}:LRA={lra}[aout]"
            )
        else:
            fc = f"[1:a]loudnorm=I={lufs}:TP={tp}:LRA={lra}[aout]"
        cmd = [
            ffmpeg, "-y", "-i", str(src), "-stream_loop", "-1", "-i", str(mus),
            "-filter_complex", fc,
            "-map", "0:v:0", "-map", "[aout]",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
            "-shortest", "-movflags", "+faststart", str(out),
        ]
    else:
        if not probe["has_audio"]:
            return {"ok": False, "error": "no_audio_stream", "message": "Provide music_path or a video with audio."}
        cmd = [
            ffmpeg, "-y", "-i", str(src),
            "-af", f"loudnorm=I={lufs}:TP={tp}:LRA={lra}",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
            "-movflags", "+faststart", str(out),
        ]

    try:
        subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=180)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "ffmpeg_timeout", "output_path": str(out)}
    except subprocess.CalledProcessError as exc:
        return {"ok": False, "error": "ffmpeg_failed", "stderr_tail": (exc.stderr or "")[-2000:]}
    final_probe = _verify_media_output(out, require_audio=True)
    if not final_probe.get("ok"):
        return {**final_probe, "output_path": str(out)}
    res: dict[str, Any] = {
        "ok": True,
        "output_path": str(out),
        "target_profile": target_profile,
        "lufs_target": lufs,
        "probe": final_probe,
    }
    if warning:
        res["warning"] = warning
    return res


def _parse_ts_seconds(ts: str) -> float:
    ts = ts.strip().replace(",", ".")
    parts = ts.split(":")
    if len(parts) == 3:
        return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
    if len(parts) == 2:
        return int(parts[0]) * 60 + float(parts[1])
    return float(ts)


def _parse_subtitles(sub_path: Path) -> list[dict[str, Any]]:
    text = sub_path.read_text(encoding="utf-8", errors="ignore")
    cues: list[dict[str, Any]] = []
    if sub_path.suffix.lower() == ".ass":
        for line in text.splitlines():
            if line.startswith("Dialogue:"):
                parts = line.split(",", 9)
                if len(parts) == 10:
                    clean_txt = re.sub(r"\{[^}]*\}", "", parts[9]).replace("\\N", "\n").strip()
                    if clean_txt:
                        cues.append({
                            "start": _parse_ts_seconds(parts[1]),
                            "end": _parse_ts_seconds(parts[2]),
                            "text": clean_txt,
                        })
    else:
        blocks = re.split(r"\r?\n\r?\n+", text.strip())
        for blk in blocks:
            lines = [ln.strip() for ln in blk.splitlines() if ln.strip()]
            ts_line = next((ln for ln in lines if "-->" in ln), None)
            if not ts_line:
                continue
            idx = lines.index(ts_line)
            m = re.match(r"([0-9:.,]+)\s*-->\s*([0-9:.,]+)", ts_line)
            if not m:
                continue
            body = "\n".join(lines[idx + 1 :]).strip()
            if body:
                cues.append({
                    "start": _parse_ts_seconds(m.group(1)),
                    "end": _parse_ts_seconds(m.group(2)),
                    "text": body,
                })
    cues.sort(key=lambda c: c["start"])
    return cues


def _pick_font(size: int) -> Any:
    _, _, ImageFont = _pil()
    font_candidates = [
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        r"C:\Windows\Fonts\arialbd.ttf",
        r"C:\Windows\Fonts\segoeui.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ]
    for fp in font_candidates:
        if Path(fp).exists():
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                continue
    return ImageFont.load_default()


def _wrap_caption_text(text: str, draw: Any, font: Any, max_width: int) -> str:
    wrapped_lines: list[str] = []
    for raw_line in text.splitlines() or [""]:
        words = raw_line.split()
        if not words:
            wrapped_lines.append("")
            continue
        cur = words[0]
        for w in words[1:]:
            cand = f"{cur} {w}"
            bbox = draw.textbbox((0, 0), cand, font=font)
            if (bbox[2] - bbox[0]) <= max_width:
                cur = cand
            else:
                wrapped_lines.append(cur)
                cur = w
        wrapped_lines.append(cur)
    return "\n".join(wrapped_lines) if wrapped_lines else textwrap.fill(text, width=28)


def _render_overlay_pill_png(
    text: str,
    video_w: int,
    video_h: int,
    out_png: Path,
    *,
    position: str = "bottom",
    margin: int = 0,
    font_scale: float = 0.052,
    fill_rgba: tuple[int, int, int, int] = (10, 14, 24, 195),
) -> None:
    Image, ImageDraw, _ = _pil()
    font_size = max(28, int(min(video_w, video_h) * font_scale))
    font = _pick_font(font_size)
    canvas = Image.new("RGBA", (video_w, video_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    wrapped = _wrap_caption_text(text, draw, font, max(160, video_w - 110))
    bbox = draw.multiline_textbbox((0, 0), wrapped, font=font, align="center")
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    pad_x, pad_y = 28, 16
    box_w = min(video_w - 40, tw + pad_x * 2)
    box_h = th + pad_y * 2
    bx0 = (video_w - box_w) // 2
    if position == "top":
        by0 = max(20, margin)
    else:
        by1 = video_h - margin
        by0 = max(20, by1 - box_h)
    draw.rounded_rectangle([bx0, by0, bx0 + box_w, by0 + box_h], radius=16, fill=fill_rgba)
    tx = (video_w - tw) // 2 - bbox[0]
    ty = by0 + pad_y - bbox[1]
    draw.multiline_text((tx, ty), wrapped, font=font, fill=(255, 255, 255, 255), align="center", stroke_width=3, stroke_fill=(0, 0, 0, 255))
    canvas.save(str(out_png), format="PNG", compress_level=1)


def _render_fullframe_caption_png(text: str, video_w: int, video_h: int, margin_bottom: int, out_png: Path) -> None:
    _render_overlay_pill_png(text, video_w, video_h, out_png, position="bottom", margin=margin_bottom)


@mcp.tool()
def apply_captions_and_look(
    video_path: str,
    output_path: str,
    subtitle_path: str | None = None,
    look_preset: str = "crisp-clean",
    quality: str = "final",
) -> dict[str, Any]:
    """Apply a color look preset and burn .ass or .srt captions via native libass or parallel Pillow concat overlay."""
    src = Path(video_path)
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": video_path}
    ffmpeg = _ffmpeg()
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    enc_args = select_h264_encoder_args(ffmpeg, quality=quality)

    looks = _load_presets().get("color_looks", {})
    base_filters: list[str] = []
    look_warning = None
    if look_preset and look_preset != "none":
        if look_preset in looks:
            base_filters.append(looks[look_preset]["ffmpeg_vf"])
        else:
            look_warning = f"Unknown look_preset '{look_preset}'; skipped color look filter."

    caption_renderer = "none"
    try:
        if subtitle_path:
            sub = Path(subtitle_path)
            if not sub.exists():
                return {"ok": False, "error": "missing_subtitles", "path": subtitle_path}

            is_ass = sub.suffix.lower() == ".ass"
            needed_filter = "ass" if is_ass else "subtitles"
            if _has_ffmpeg_filter(needed_filter):
                esc = _escape_ffmpeg_filter_path(sub)
                base_filters.append(f"{needed_filter}='{esc}'")
                caption_renderer = needed_filter
            else:
                cues = _parse_subtitles(sub)
                if cues:
                    caption_renderer = "pillow_concat_overlay"
                    meta = probe_media(str(src))
                    if not meta.get("ok"):
                        return meta
                    vw = int(meta.get("width") or 1080)
                    vh = int(meta.get("height") or 1920)
                    v_dur = max(0.2, float(meta.get("duration_sec") or 10.0))
                    margin_bottom = int(vh * 0.24) if vh > vw else int(vh * 0.10)

                    with tempfile.TemporaryDirectory(prefix="coedit_cap_track_") as tmp:
                        Image, _, _ = _pil()
                        tmp_dir = Path(tmp)
                        blank_png = tmp_dir / "blank.png"
                        Image.new("RGBA", (vw, vh), (0, 0, 0, 0)).save(str(blank_png), format="PNG", compress_level=1)

                        render_jobs: list[tuple[str, Path]] = []
                        lines: list[str] = []
                        cursor = 0.0
                        last_file = blank_png
                        for idx, cue in enumerate(cues):
                            s = max(cursor, float(cue["start"]))
                            e = max(s + 0.05, float(cue["end"]))
                            if s - cursor > 0.01:
                                lines.append(_concat_file_line(blank_png))
                                lines.append(f"duration {s - cursor:.3f}")
                            cue_png = tmp_dir / f"cue_{idx:04d}.png"
                            render_jobs.append((cue["text"], cue_png))
                            lines.append(_concat_file_line(cue_png))
                            lines.append(f"duration {e - s:.3f}")
                            last_file = cue_png
                            cursor = e
                        if cursor < v_dur:
                            lines.append(_concat_file_line(blank_png))
                            lines.append(f"duration {max(0.05, v_dur - cursor):.3f}")
                            last_file = blank_png
                        lines.append(_concat_file_line(last_file))

                        if len(render_jobs) > 1:
                            with ThreadPoolExecutor(max_workers=min(4, len(render_jobs))) as cue_pool:
                                cue_futs = [cue_pool.submit(_render_fullframe_caption_png, txt, vw, vh, margin_bottom, cpath) for txt, cpath in render_jobs]
                                for cf in as_completed(cue_futs):
                                    cf.result()
                        elif render_jobs:
                            _render_fullframe_caption_png(render_jobs[0][0], vw, vh, margin_bottom, render_jobs[0][1])

                        track_txt = tmp_dir / "overlay_track.txt"
                        track_txt.write_text("\n".join(lines) + "\n", encoding="utf-8")

                        fc = (
                            f"[0:v]{','.join(base_filters)}[vbase];[vbase][1:v]overlay=0:0:eof_action=pass[vout]"
                            if base_filters
                            else "[0:v][1:v]overlay=0:0:eof_action=pass[vout]"
                        )
                        cmd = [
                            ffmpeg, "-y",
                            "-i", str(src),
                            "-f", "concat", "-safe", "0", "-i", str(track_txt),
                            "-filter_complex", fc,
                            "-map", "[vout]", "-map", "0:a?",
                            *enc_args,
                            "-c:a", "copy", "-movflags", "+faststart", str(out),
                        ]
                        subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=240)
                        final_probe = _verify_media_output(out, require_video=True)
                        if not final_probe.get("ok"):
                            return {**final_probe, "output_path": str(out)}
                        res: dict[str, Any] = {
                            "ok": True,
                            "output_path": str(out),
                            "look_preset": look_preset,
                            "subtitle_path": subtitle_path,
                            "caption_renderer": caption_renderer,
                            "cues_rendered": len(cues),
                            "probe": final_probe,
                        }
                        if look_warning:
                            res["warning"] = look_warning
                        return res

        if not base_filters:
            base_filters.append("null")

        cmd = [
            ffmpeg, "-y", "-i", str(src),
            "-vf", ",".join(base_filters),
            *enc_args,
            "-c:a", "copy", "-movflags", "+faststart", str(out),
        ]
        subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=240)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "ffmpeg_timeout", "output_path": str(out)}
    except subprocess.CalledProcessError as exc:
        return {"ok": False, "error": "ffmpeg_failed", "stderr_tail": (exc.stderr or "")[-2000:]}

    final_probe = _verify_media_output(out, require_video=True)
    if not final_probe.get("ok"):
        return {**final_probe, "output_path": str(out)}
    res = {
        "ok": True,
        "output_path": str(out),
        "look_preset": look_preset,
        "subtitle_path": subtitle_path,
        "caption_renderer": caption_renderer,
        "probe": final_probe,
    }
    if look_warning:
        res["warning"] = look_warning
    return res


@mcp.tool()
def create_thumbnail_or_poster(
    output_path: str,
    width: int = 1280,
    height: int = 720,
    background_image: str | None = None,
    bg_color: str = "#0F172A",
    title_text: str = "",
    subtitle_text: str = "",
    accent_color: str = "#38BDF8",
) -> dict[str, Any]:
    """Generate a high-contrast thumbnail or poster PNG using Pillow with gradient scrim and bold typography."""
    if width <= 0 or height <= 0:
        return {"ok": False, "error": "invalid_dimensions", "width": width, "height": height}
    Image, ImageDraw, _ = _pil()
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    if background_image and Path(background_image).exists():
        img = Image.open(background_image).convert("RGBA")
        scale = max(width / img.width, height / img.height)
        nw, nh = int(round(img.width * scale)), int(round(img.height * scale))
        img = img.resize((nw, nh), Image.Resampling.LANCZOS)
        left, top = (nw - width) // 2, (nh - height) // 2
        img = img.crop((left, top, left + width, top + height))
    else:
        img = Image.new("RGBA", (width, height), bg_color)
        # Studio backdrop gradient so solid dark themes keep depth and avoid crushed-black luma warnings
        hex_c = accent_color.lstrip("#")
        if len(hex_c) == 6:
            try:
                ar, ag, ab = int(hex_c[0:2], 16), int(hex_c[2:4], 16), int(hex_c[4:6], 16)
            except ValueError:
                ar, ag, ab = 56, 189, 248
        else:
            ar, ag, ab = 56, 189, 248
        glow_mask = Image.radial_gradient("L").resize((width, height), Image.Resampling.BILINEAR)
        glow_mask = glow_mask.point(lambda p: int(round(92 * max(0.0, 1.0 - (p / 255.0)))))
        glow_layer = Image.new("RGBA", (width, height), (min(255, ar + 40), min(255, ag + 40), min(255, ab + 40), 255))
        glow_layer.putalpha(glow_mask)
        img = Image.alpha_composite(img, glow_layer)

    top_y = int(height * 0.35)
    scrim_h = max(1, height - top_y)
    grad_band = Image.linear_gradient("L").resize((width, scrim_h), Image.Resampling.BILINEAR)
    grad_band = grad_band.point(lambda p: int(round(190 * (p / 255.0))))
    alpha_mask = Image.new("L", (width, height), 0)
    alpha_mask.paste(grad_band, (0, top_y))
    overlay = Image.new("RGBA", (width, height), (10, 14, 24, 255))
    overlay.putalpha(alpha_mask)
    img = Image.alpha_composite(img, overlay).convert("RGB")
    draw = ImageDraw.Draw(img)

    def _fit_wrapped(text: str, start_size: int, min_size: int, max_width: int, max_lines: int) -> tuple[Any, list[str], int]:
        words = text.split()
        if not words:
            f = _pick_font(start_size)
            return f, [], start_size
        size = start_size
        while size >= min_size:
            font = _pick_font(size)
            lines: list[str] = []
            cur = words[0]
            fits = True
            for w in words[1:]:
                cand = f"{cur} {w}"
                if draw.textbbox((0, 0), cand, font=font)[2] <= max_width:
                    cur = cand
                else:
                    lines.append(cur)
                    cur = w
                    if draw.textbbox((0, 0), cur, font=font)[2] > max_width:
                        fits = False
                        break
            lines.append(cur)
            if fits and len(lines) <= max_lines:
                return font, lines, size
            size -= 4
        font = _pick_font(min_size)
        # Hard fallback wrap at min_size
        lines = []
        cur = words[0]
        for w in words[1:]:
            cand = f"{cur} {w}"
            if draw.textbbox((0, 0), cand, font=font)[2] <= max_width:
                cur = cand
            else:
                lines.append(cur)
                cur = w
        lines.append(cur)
        return font, lines[:max_lines], min_size

    max_text_w = max(200, width - 120)
    base_title_size = max(40, int(min(width, height) * 0.095))
    base_sub_size = max(22, int(base_title_size * 0.48))
    title_block_bottom = int(height * 0.62)

    if title_text:
        title_font, title_lines, t_size = _fit_wrapped(title_text, base_title_size, 28, max_text_w, 3)
        line_h = int(t_size * 1.18)
        total_h = line_h * len(title_lines)
        start_y = max(40, int(height * 0.56) - total_h // 2)
        max_line_w = max((draw.textbbox((0, 0), ln, font=title_font)[2] for ln in title_lines), default=160)
        bar_w = min(max_text_w, max(160, max_line_w + 40))
        draw.rounded_rectangle(
            [(width - bar_w) // 2, start_y - 24, (width + bar_w) // 2, start_y - 14],
            radius=5,
            fill=accent_color,
        )
        for idx, ln in enumerate(title_lines):
            bb = draw.textbbox((0, 0), ln, font=title_font)
            tw = bb[2] - bb[0]
            draw.text(
                ((width - tw) // 2, start_y + idx * line_h),
                ln,
                font=title_font,
                fill="#FFFFFF",
                stroke_width=3,
                stroke_fill="#000000",
            )
        title_block_bottom = start_y + total_h

    if subtitle_text:
        sub_font, sub_lines, s_size = _fit_wrapped(subtitle_text, base_sub_size, 18, max_text_w, 2)
        s_line_h = int(s_size * 1.25)
        sy = min(height - s_line_h * len(sub_lines) - 36, max(int(height * 0.72), title_block_bottom + 24))
        for idx, ln in enumerate(sub_lines):
            sb = draw.textbbox((0, 0), ln, font=sub_font)
            sw = sb[2] - sb[0]
            draw.text(
                ((width - sw) // 2, sy + idx * s_line_h),
                ln,
                font=sub_font,
                fill="#E2E8F0",
                stroke_width=2,
                stroke_fill="#000000",
            )

    img.save(str(out), format="PNG")
    if not out.is_file() or out.stat().st_size <= 0:
        return {"ok": False, "error": "thumbnail_write_failed", "output_path": str(out)}
    return {"ok": True, "output_path": str(out), "width": width, "height": height}


@mcp.tool()
def export_timeline_interchange(
    clips: list[dict[str, Any]],
    output_path: str,
    project_name: str = "CoEdit_Sequence",
    width: int = 1080,
    height: int = 1920,
    fps: int = 30,
    format: str = "fcpxml",
) -> dict[str, Any]:
    """Export timeline clips as FCPXML 1.9 (.fcpxml) or OpenTimelineIO (.otio) interchange for NLEs."""
    if not clips:
        return {"ok": False, "error": "empty_clips", "message": "Provide at least one clip."}
    if width <= 0 or height <= 0 or fps <= 0:
        return {"ok": False, "error": "invalid_timeline_settings", "width": width, "height": height, "fps": fps}

    if width <= 0 or height <= 0:
        return {"ok": False, "error": "invalid_dimensions", "width": width, "height": height}
    Image, ImageDraw, _ = _pil()
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    selected_fmt = "otio" if (format.strip().lower() == "otio" or out.suffix.lower() == ".otio") else "fcpxml"
    if format.strip().lower() not in {"fcpxml", "otio"}:
        return {"ok": False, "error": "unsupported_interchange_format", "format": format, "supported": ["fcpxml", "otio"]}

    missing_sources: list[str] = []
    normalized_clips: list[tuple[Path, int, int]] = []
    for idx, c in enumerate(clips):
        raw_path = str(c.get("path") or "")
        if not raw_path.strip():
            return {"ok": False, "error": "invalid_clip_spec", "clip_index": idx}
        src = Path(raw_path).resolve()
        if not src.exists():
            missing_sources.append(str(src))
        raw_dur = c.get("duration_sec")
        dur_sec = (
            float(raw_dur)
            if raw_dur is not None
            else (float(c.get("end_sec", 3.0)) - float(c.get("start_sec", 0.0)))
        )
        if dur_sec <= 0:
            return {"ok": False, "error": "invalid_clip_duration", "clip_index": idx}
        dur_frames = max(1, int(round(dur_sec * fps)))
        start_frames = max(0, int(round(float(c.get("start_sec") or 0.0) * fps)))
        normalized_clips.append((src, start_frames, dur_frames))

    if selected_fmt == "otio":
        otio_children = [
            {
                "OTIO_SCHEMA": "Clip.2",
                "name": src.name,
                "source_range": {
                    "OTIO_SCHEMA": "TimeRange.1",
                    "start_time": {"OTIO_SCHEMA": "RationalTime.1", "value": start_frames, "rate": float(fps)},
                    "duration": {"OTIO_SCHEMA": "RationalTime.1", "value": dur_frames, "rate": float(fps)},
                },
                "media_reference": {
                    "OTIO_SCHEMA": "ExternalReference.1",
                    "target_url": src.as_uri(),
                },
            }
            for src, start_frames, dur_frames in normalized_clips
        ]
        otio_doc = {
            "OTIO_SCHEMA": "Timeline.1",
            "name": project_name,
            "metadata": {"coedit": {"width": width, "height": height, "fps": fps}},
            "tracks": {
                "OTIO_SCHEMA": "Stack.1",
                "name": "tracks",
                "children": [
                    {
                        "OTIO_SCHEMA": "Track.1",
                        "name": "V1",
                        "kind": "Video",
                        "children": otio_children,
                    }
                ],
            },
        }
        out.write_text(json.dumps(otio_doc, indent=2) + "\n", encoding="utf-8")
        total_frames = sum(d for _, _, d in normalized_clips)
        res: dict[str, Any] = {
            "ok": True,
            "format": "otio",
            "output_path": str(out),
            "clips_count": len(normalized_clips),
            "total_frames": total_frames,
        }
        if missing_sources:
            res["missing_sources"] = missing_sources
        return res

    assets_xml = []
    spine_xml = []
    offset_frames = 0
    for idx, (src, start_frames, dur_frames) in enumerate(normalized_clips, 1):
        aid = f"r{idx + 1}"
        uri = escape(src.as_uri())
        name = escape(src.name)
        assets_xml.append(
            f'    <asset id="{aid}" name="{name}" src="{uri}" start="0s" duration="{dur_frames}/{fps}s" hasVideo="1" hasAudio="1"/>'
        )
        spine_xml.append(
            f'            <asset-clip name="{name}" ref="{aid}" offset="{offset_frames}/{fps}s" start="{start_frames}/{fps}s" duration="{dur_frames}/{fps}s"/>'
        )
        offset_frames += dur_frames

    xml = "\n".join([
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<fcpxml version="1.9">',
        "  <resources>",
        f'    <format id="r1" name="FFVideoFormat{height}p{fps}" frameDuration="1/{fps}s" width="{width}" height="{height}"/>',
        *assets_xml,
        "  </resources>",
        "  <library>",
        f'    <event name="{escape(project_name)}">',
        f'      <project name="{escape(project_name)}">',
        f'        <sequence format="r1" duration="{offset_frames}/{fps}s">',
        "          <spine>",
        *spine_xml,
        "          </spine>",
        "        </sequence>",
        "      </project>",
        "    </event>",
        "  </library>",
        "</fcpxml>",
        "",
    ])
    out.write_text(xml, encoding="utf-8")
    res = {"ok": True, "format": "fcpxml", "output_path": str(out), "clips_count": len(normalized_clips), "total_frames": offset_frames}
    if missing_sources:
        res["missing_sources"] = missing_sources
    return res


def _verify_project_containment(source_path: Path, target_path: Path) -> str | None:
    """Reject symlinks and keep outputs within the owning project root when source lives under projects/<slug>."""
    if source_path.is_symlink() or target_path.is_symlink():
        return "unsafe_symlink"
    try:
        projects_root = (get_coedit_root() / "projects").resolve()
        resolved_src = source_path.resolve()
    except OSError:
        return "unsafe_path"
    if resolved_src.is_relative_to(projects_root):
        rel = resolved_src.relative_to(projects_root).parts
        if rel:
            proj_dir = (projects_root / rel[0]).resolve()
            try:
                resolved_dst = target_path.resolve()
            except OSError:
                return "unsafe_path_outside_project"
            if not resolved_dst.is_relative_to(proj_dir):
                return "unsafe_path_outside_project"
            cur = target_path
            while cur != proj_dir and cur != cur.parent:
                if cur.is_symlink():
                    return "unsafe_symlink"
                cur = cur.parent
    return None


@mcp.tool()
def extract_audio_from_media(
    media_path: str,
    output_audio_path: str,
    output_format: str = "m4a",
    strip_video_path: str | None = None,
) -> dict[str, Any]:
    """Extract clean audio (.m4a or .wav) from a video/audio file and optionally write a silent video-only copy."""
    src = Path(media_path)
    if src.is_symlink():
        return {"ok": False, "error": "unsafe_symlink", "path": media_path}
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": media_path}

    fmt = str(output_format or "m4a").strip().lower().lstrip(".")
    if fmt not in {"m4a", "wav"}:
        return {"ok": False, "error": "unsupported_audio_format", "output_format": output_format}

    out_audio = Path(output_audio_path)
    err_audio = _verify_project_containment(src, out_audio)
    if err_audio:
        return {"ok": False, "error": err_audio, "path": output_audio_path}

    out_vid: Path | None = Path(strip_video_path) if strip_video_path else None
    if out_vid is not None:
        err_vid = _verify_project_containment(src, out_vid)
        if err_vid:
            return {"ok": False, "error": err_vid, "path": strip_video_path}

    probe = probe_media(str(src))
    if not probe.get("ok"):
        return probe
    if not probe.get("has_audio"):
        return {
            "ok": True,
            "has_audio": False,
            "has_video": bool(probe.get("has_video")),
            "skipped": "no_audio_stream",
            "path": str(src.resolve()),
        }

    ffmpeg = _ffmpeg()
    out_audio.parent.mkdir(parents=True, exist_ok=True)
    stream_copied = False
    try:
        if fmt == "m4a" and str(probe.get("audio_codec") or "").lower() == "aac":
            copy_res = subprocess.run(
                [ffmpeg, "-y", "-i", str(src), "-vn", "-c:a", "copy", "-movflags", "+faststart", str(out_audio)],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if copy_res.returncode == 0 and out_audio.is_file() and out_audio.stat().st_size > 0:
                stream_copied = True
            else:
                subprocess.run(
                    [
                        ffmpeg, "-y", "-i", str(src), "-vn",
                        "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                        "-movflags", "+faststart", str(out_audio),
                    ],
                    capture_output=True, text=True, check=True, timeout=180,
                )
        elif fmt == "m4a":
            subprocess.run(
                [
                    ffmpeg, "-y", "-i", str(src), "-vn",
                    "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                    "-movflags", "+faststart", str(out_audio),
                ],
                capture_output=True, text=True, check=True, timeout=180,
            )
        else:
            subprocess.run(
                [ffmpeg, "-y", "-i", str(src), "-vn", "-c:a", "pcm_s16le", "-ar", "16000", "-ac", "1", str(out_audio)],
                capture_output=True, text=True, check=True, timeout=180,
            )

        audio_probe = _verify_media_output(out_audio, require_audio=True)
        if not audio_probe.get("ok"):
            return audio_probe

        result: dict[str, Any] = {
            "ok": True,
            "has_audio": True,
            "has_video": bool(probe.get("has_video")),
            "audio_path": str(out_audio.resolve()),
            "audio_format": fmt,
            "audio_codec": audio_probe.get("audio_codec"),
            "sample_rate": audio_probe.get("sample_rate"),
            "duration_sec": audio_probe.get("duration_sec"),
            "size_bytes": audio_probe.get("size_bytes"),
            "stream_copied": stream_copied,
        }

        if out_vid is not None and probe.get("has_video"):
            out_vid.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                [
                    ffmpeg, "-y", "-i", str(src),
                    "-map", "0:v:0", "-c:v", "copy", "-an",
                    "-movflags", "+faststart", str(out_vid),
                ],
                capture_output=True, text=True, check=True, timeout=180,
            )
            vid_probe = _verify_media_output(out_vid, require_video=True)
            if not vid_probe.get("ok"):
                return vid_probe
            result["stripped_video_path"] = str(out_vid.resolve())
            result["stripped_has_audio"] = bool(vid_probe.get("has_audio"))

        return result
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "ffmpeg_timeout", "output_path": str(out_audio)}
    except subprocess.CalledProcessError as exc:
        return {"ok": False, "error": "ffmpeg_failed", "stderr_tail": (exc.stderr or "")[-2000:]}


@mcp.tool()
def create_media_proxy(
    video_path: str,
    output_path: str,
    max_short_side: int = 540,
    fps: int = 24,
) -> dict[str, Any]:
    """Create a fast preview proxy (default 540p @ 24fps) preserving orientation for oversized source clips."""
    if int(max_short_side or 0) < 120 or int(fps or 0) <= 0:
        return {"ok": False, "error": "invalid_proxy_settings", "max_short_side": max_short_side, "fps": fps}

    src = Path(video_path)
    if src.is_symlink():
        return {"ok": False, "error": "unsafe_symlink", "path": video_path}
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "path": video_path}

    out = Path(output_path)
    err_out = _verify_project_containment(src, out)
    if err_out:
        return {"ok": False, "error": err_out, "path": output_path}

    probe = probe_media(str(src))
    if not probe.get("ok"):
        return probe
    if not probe.get("has_video"):
        return {"ok": False, "error": "no_video_stream", "path": video_path}

    src_w = int(probe.get("width") or 0)
    src_h = int(probe.get("height") or 0)
    target_short = max(120, int(max_short_side) - (int(max_short_side) % 2))
    target_fps = max(1, int(fps))

    if src_w > 0 and src_h > 0:
        short = min(src_w, src_h)
        clamped_short = min(short, target_short)
        ratio = float(clamped_short) / float(short)
        out_w = max(2, int(round((src_w * ratio) / 2.0)) * 2)
        out_h = max(2, int(round((src_h * ratio) / 2.0)) * 2)
        vf = f"scale={out_w}:{out_h},setsar=1,fps={target_fps},format=yuv420p"
    else:
        vf = f"scale=-2:{target_short},setsar=1,fps={target_fps},format=yuv420p"

    ffmpeg = _ffmpeg()
    enc_args = select_h264_encoder_args(ffmpeg, quality="preview")
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = [ffmpeg, "-y", "-i", str(src), "-vf", vf, *enc_args]
    if probe.get("has_audio"):
        cmd += ["-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]
    cmd += ["-movflags", "+faststart", str(out)]

    try:
        subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=240)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "ffmpeg_timeout", "output_path": str(out)}
    except subprocess.CalledProcessError as exc:
        return {"ok": False, "error": "ffmpeg_failed", "stderr_tail": (exc.stderr or "")[-2000:]}

    final_probe = _verify_media_output(out, require_video=True)
    if not final_probe.get("ok"):
        return final_probe
    return {
        "ok": True,
        "output_path": str(out.resolve()),
        "width": final_probe.get("width"),
        "height": final_probe.get("height"),
        "fps": final_probe.get("fps"),
        "duration_sec": final_probe.get("duration_sec"),
        "size_bytes": final_probe.get("size_bytes"),
        "source_width": src_w,
        "source_height": src_h,
    }


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
