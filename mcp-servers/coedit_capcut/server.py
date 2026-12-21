"""CoEdit CapCut MCP Server: rich local draft JSON authoring synced with live UI control & Vision QA."""

from __future__ import annotations

import json
import shutil
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.consent_store import has_user_consent, inspect_user_consent
from common.platform_paths import find_capcut_paths, get_coedit_root, is_macos, is_windows, prune_backup_entries
from coedit_pc_control.server import click_element, focus_window, inspect_ui_tree, send_hotkey
from coedit_vision.server import capture_window_and_diff

mcp = MCPServer("coedit-capcut")


def _draft_files(draft_dir: Path) -> dict[str, Path]:
    return {
        "content": draft_dir / "draft_content.json",
        "info": draft_dir / "draft_info.json",
        "meta": draft_dir / "draft_meta_info.json",
    }


def _try_load_json(path: Path) -> tuple[bool, Any]:
    if not path.exists():
        return False, None
    raw = path.read_bytes()
    try:
        return True, json.loads(raw.decode("utf-8"))
    except Exception:
        return False, None


@mcp.tool()
def discover_capcut_install(draft_root_override: str = "") -> dict[str, Any]:
    """Detect CapCut Desktop installation, local draft folder, and existing projects."""
    info = find_capcut_paths()
    draft_root = Path(draft_root_override) if draft_root_override else (Path(info["draft_dir"]) if info.get("draft_dir") else None)
    projects: list[dict[str, Any]] = []
    if draft_root and draft_root.exists():
        for entry in sorted(draft_root.iterdir()):
            if entry.is_dir() and not entry.name.startswith("."):
                files = _draft_files(entry)
                ok_content, _ = _try_load_json(files["content"])
                ok_info, _ = _try_load_json(files["info"])
                projects.append({
                    "name": entry.name,
                    "path": str(entry),
                    "plaintext_json_readable": ok_content or ok_info,
                })
    info["draft_root_used"] = str(draft_root) if draft_root else None
    info["projects"] = projects
    return info


@mcp.tool()
def inspect_capcut_draft(draft_path: str) -> dict[str, Any]:
    """Inspect a CapCut draft folder, reporting whether JSON is plaintext-readable or encrypted."""
    d = Path(draft_path)
    if not d.exists():
        return {"ok": False, "error": "draft_not_found", "path": draft_path}

    files = _draft_files(d)
    ok_content, content_data = _try_load_json(files["content"])
    ok_info, info_data = _try_load_json(files["info"])
    ok_meta, meta_data = _try_load_json(files["meta"])

    primary = content_data if ok_content else (info_data if ok_info else None)
    if primary is None:
        return {
            "ok": True,
            "plaintext_json": False,
            "encrypted_or_binary": files["content"].exists() or files["info"].exists(),
            "message": "Draft JSON is encrypted/non-JSON on this CapCut version. Use coedit-media assembly + sync_with_capcut_ui.",
        }

    tracks = primary.get("tracks") or []
    return {
        "ok": True,
        "plaintext_json": True,
        "draft_path": str(d),
        "canvas_config": primary.get("canvas_config"),
        "duration_us": primary.get("duration"),
        "tracks_count": len(tracks),
        "track_types": [t.get("type") for t in tracks],
        "has_meta": ok_meta,
        "meta_name": (meta_data or {}).get("draft_name") if ok_meta else None,
    }


def _require_capcut_consent(required_scope: str) -> dict[str, Any] | None:
    if not has_user_consent("capcut"):
        return {
            "ok": False,
            "error": "consent_required",
            "message": "User consent for 'capcut' is required. Call record_user_consent first.",
        }
    info = inspect_user_consent("capcut", required_scope=required_scope)
    if info.get("matched_key") and not info.get("granted"):
        return {
            "ok": False,
            "error": "insufficient_consent_scope",
            "required_scope": required_scope,
            "granted_scope": info.get("scope"),
            "message": f"CapCut grant scope '{info.get('scope')}' does not authorize '{required_scope}'.",
        }
    return None


@mcp.tool()
def create_or_update_draft(
    draft_name: str,
    clips: list[dict[str, Any]],
    width: int = 1080,
    height: int = 1920,
    fps: int = 30,
    texts: list[dict[str, Any]] | None = None,
    audios: list[dict[str, Any]] | None = None,
    draft_root_override: str = "",
) -> dict[str, Any]:
    """Create or update a CapCut local draft JSON (video, audio, styled text, keyframe fades) with backup."""
    blocked = _require_capcut_consent("draft")
    if blocked:
        return blocked

    info = find_capcut_paths()
    root_dir = Path(draft_root_override) if draft_root_override else (Path(info["draft_dir"]) if info.get("draft_dir") else None)
    if not root_dir:
        return {"ok": False, "error": "capcut_draft_dir_not_found", "message": "CapCut draft directory not found."}
    root_dir.mkdir(parents=True, exist_ok=True)

    safe_name = "".join(c if (c.isalnum() or c in "-_ ") else "_" for c in draft_name).strip() or "CoEdit_Draft"
    draft_dir = root_dir / safe_name

    if draft_dir.exists():
        files = _draft_files(draft_dir)
        has_existing = files["content"].exists() or files["info"].exists()
        ok_c, _ = _try_load_json(files["content"])
        ok_i, _ = _try_load_json(files["info"])
        if has_existing and not (ok_c or ok_i):
            return {
                "ok": False,
                "error": "encrypted_draft_schema",
                "message": "Existing CapCut draft uses an encrypted/non-JSON format. Will not overwrite; route via coedit-media + sync_with_capcut_ui.",
            }
        backup_root = get_coedit_root() / ".coedit" / "backups" / "capcut" / f"{safe_name}_{int(time.time())}"
        backup_root.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(draft_dir, backup_root)
        prune_backup_entries(backup_root.parent, max_keep=15, prefix=f"{safe_name}_")

    if not clips:
        return {"ok": False, "error": "empty_clips", "message": "Provide at least one video or image clip."}
    if width <= 0 or height <= 0 or fps <= 0:
        return {"ok": False, "error": "invalid_canvas_spec", "width": width, "height": height, "fps": fps}
    for idx, c in enumerate(clips):
        if not str(c.get("path") or "").strip():
            return {"ok": False, "error": "invalid_clip_spec", "message": "Each clip must specify a non-empty 'path'."}
        raw_speed = c.get("speed")
        speed_val = 1.0 if raw_speed is None else float(raw_speed)
        if speed_val <= 0:
            return {"ok": False, "error": "invalid_clip_speed", "speed": raw_speed}
        raw_dur = c.get("duration_sec")
        dur_val = (
            float(raw_dur)
            if raw_dur is not None
            else (float(c.get("end_sec", 3.0)) - float(c.get("start_sec", 0.0)))
        )
        if dur_val <= 0:
            return {"ok": False, "error": "invalid_clip_duration", "clip_index": idx}
    for idx, a in enumerate(audios or []):
        if not str(a.get("path") or "").strip():
            return {"ok": False, "error": "invalid_audio_spec", "audio_index": idx, "message": "Each audio item must specify a non-empty 'path'."}
        if a.get("duration_sec") is not None and float(a["duration_sec"]) <= 0:
            return {"ok": False, "error": "invalid_audio_duration", "audio_index": idx}
    for idx, t in enumerate(texts or []):
        if t.get("duration_sec") is not None and float(t["duration_sec"]) <= 0:
            return {"ok": False, "error": "invalid_text_duration", "text_index": idx}
    if not safe_name or ".." in draft_dir.parts:
        return {"ok": False, "error": "invalid_draft_path", "draft_name": draft_name}

    draft_dir.mkdir(parents=True, exist_ok=True)
    draft_id = str(uuid.uuid4()).upper()
    now_us = int(time.time() * 1_000_000)

    video_materials: list[dict[str, Any]] = []
    video_segments: list[dict[str, Any]] = []
    cursor_us = 0

    for c in clips:
        src = str(Path(c["path"]).resolve())
        raw_dur = c.get("duration_sec")
        dur_sec = (
            float(raw_dur)
            if raw_dur is not None
            else (float(c.get("end_sec", 3.0)) - float(c.get("start_sec", 0.0)))
        )
        src_start_sec = float(c.get("start_sec") or 0.0)
        dur_us = max(100_000, int(round(dur_sec * 1_000_000)))
        src_start_us = max(0, int(round(src_start_sec * 1_000_000)))
        mat_id = str(uuid.uuid4()).upper()
        seg_id = str(uuid.uuid4()).upper()

        video_materials.append({
            "id": mat_id,
            "path": src,
            "material_name": Path(src).name,
            "type": "video",
            "duration": dur_us,
            "width": width,
            "height": height,
        })
        scale = float(c.get("scale") or 1.0)
        seg_obj: dict[str, Any] = {
            "id": seg_id,
            "material_id": mat_id,
            "source_timerange": {"start": src_start_us, "duration": dur_us},
            "target_timerange": {"start": cursor_us, "duration": dur_us},
            "speed": 1.0 if c.get("speed") is None else float(c["speed"]),
            "volume": float(c.get("volume") if c.get("volume") is not None else 1.0),
            "clip": {"scale": {"x": scale, "y": scale}, "transform": {"x": 0.0, "y": 0.0}, "alpha": 1.0},
            "common_keyframes": [],
        }
        if c.get("fade_in_sec"):
            fade_us = min(dur_us // 2, int(round(float(c["fade_in_sec"]) * 1_000_000)))
            seg_obj["common_keyframes"].append({
                "property_type": "KFTypeAlpha",
                "keyframe_list": [
                    {"time_offset": 0, "values": [0.0]},
                    {"time_offset": fade_us, "values": [1.0]},
                ],
            })
        video_segments.append(seg_obj)
        cursor_us += dur_us

    audio_materials: list[dict[str, Any]] = []
    audio_segments: list[dict[str, Any]] = []
    for a in audios or []:
        asrc = str(Path(a["path"]).resolve())
        a_start_us = max(0, int(round(float(a.get("start_sec") or 0.0) * 1_000_000)))
        a_dur_us = max(100_000, int(round(float(a.get("duration_sec") or (cursor_us / 1_000_000)) * 1_000_000)))
        mat_id = str(uuid.uuid4()).upper()
        seg_id = str(uuid.uuid4()).upper()
        audio_materials.append({
            "id": mat_id,
            "path": asrc,
            "name": Path(asrc).name,
            "type": "extract_music",
            "duration": a_dur_us,
        })
        audio_segments.append({
            "id": seg_id,
            "material_id": mat_id,
            "source_timerange": {"start": 0, "duration": a_dur_us},
            "target_timerange": {"start": a_start_us, "duration": a_dur_us},
            "volume": float(a.get("volume") if a.get("volume") is not None else 0.8),
        })

    text_materials: list[dict[str, Any]] = []
    text_segments: list[dict[str, Any]] = []
    for t in texts or []:
        t_start = max(0, int(round(float(t.get("start_sec", 0.0)) * 1_000_000)))
        t_dur = max(100_000, int(round(float(t.get("duration_sec", 2.0)) * 1_000_000)))
        mat_id = str(uuid.uuid4()).upper()
        seg_id = str(uuid.uuid4()).upper()
        text_str = str(t.get("text", ""))
        font_size = float(t.get("font_size") or 9.0)
        y_pos = float(t.get("y") if t.get("y") is not None else -0.45)
        content_json = json.dumps({
            "text": text_str,
            "styles": [{
                "fill": {"content": {"solid": {"color": [1.0, 1.0, 1.0]}}},
                "strokes": [{"content": {"solid": {"color": [0.0, 0.0, 0.0]}}, "width": 0.08}],
                "size": font_size,
                "bold": True,
                "range": [0, len(text_str)],
            }],
        })
        text_materials.append({
            "id": mat_id,
            "type": "text",
            "content": content_json,
            "alignment": 1,
        })
        text_segments.append({
            "id": seg_id,
            "material_id": mat_id,
            "target_timerange": {"start": t_start, "duration": t_dur},
            "clip": {"scale": {"x": 1.0, "y": 1.0}, "transform": {"x": 0.0, "y": y_pos}},
        })

    tracks: list[dict[str, Any]] = [
        {"id": str(uuid.uuid4()).upper(), "type": "video", "segments": video_segments},
    ]
    if audio_segments:
        tracks.append({"id": str(uuid.uuid4()).upper(), "type": "audio", "segments": audio_segments})
    if text_segments:
        tracks.append({"id": str(uuid.uuid4()).upper(), "type": "text", "segments": text_segments})

    draft_content = {
        "id": draft_id,
        "version": 360000,
        "fps": float(fps),
        "duration": cursor_us,
        "canvas_config": {"width": width, "height": height, "ratio": f"{width}:{height}"},
        "materials": {
            "videos": video_materials,
            "texts": text_materials,
            "audios": audio_materials,
        },
        "tracks": tracks,
    }
    draft_meta = {
        "draft_id": draft_id,
        "draft_name": safe_name,
        "draft_fold_path": str(draft_dir),
        "tm_draft_create": now_us,
        "tm_draft_modified": now_us,
        "tm_duration": cursor_us,
    }

    content_text = json.dumps(draft_content, indent=2)
    (draft_dir / "draft_content.json").write_text(content_text, encoding="utf-8")
    (draft_dir / "draft_info.json").write_text(content_text, encoding="utf-8")
    (draft_dir / "draft_meta_info.json").write_text(json.dumps(draft_meta, indent=2), encoding="utf-8")

    return {
        "ok": True,
        "draft_name": safe_name,
        "draft_dir": str(draft_dir),
        "duration_sec": round(cursor_us / 1_000_000, 3),
        "clips_count": len(video_segments),
        "audios_count": len(audio_segments),
        "texts_count": len(text_segments),
        "next_sync_step": "Call sync_with_capcut_ui to focus CapCut Desktop, open the project card, verify via Vision screenshot, and export.",
    }


def _snapshot_exports(export_dir: Path) -> dict[str, tuple[int, int]]:
    snap: dict[str, tuple[int, int]] = {}
    if not export_dir.exists() or not export_dir.is_dir():
        return snap
    for pat in ("*.mp4", "*.mov"):
        for p in export_dir.glob(pat):
            try:
                if p.is_file():
                    st = p.stat()
                    snap[str(p)] = (st.st_mtime_ns, st.st_size)
            except OSError:
                continue
    return snap


def _wait_for_new_export(
    export_dir: Path,
    before_files: dict[str, tuple[int, int]] | set[str],
    timeout_sec: float = 90.0,
    on_tick: Any = None,
) -> str | None:
    deadline = time.time() + timeout_sec
    last_renew = time.monotonic()
    candidate: Path | None = None
    last_size = -1
    stable_ticks = 0
    while time.time() < deadline:
        if on_tick and (time.monotonic() - last_renew) >= 15.0:
            try:
                on_tick()
            except Exception:
                pass
            last_renew = time.monotonic()
        if export_dir.exists() and export_dir.is_dir():
            found: list[tuple[int, Path]] = []
            for pat in ("*.mp4", "*.mov"):
                for p in export_dir.glob(pat):
                    try:
                        if not p.is_file():
                            continue
                        st = p.stat()
                        key = str(p)
                        if isinstance(before_files, dict):
                            prev = before_files.get(key)
                            if prev is not None and prev == (st.st_mtime_ns, st.st_size):
                                continue
                        elif key in before_files:
                            continue
                        found.append((st.st_mtime_ns, p))
                    except OSError:
                        continue
            found.sort(key=lambda pair: pair[0], reverse=True)
            if found:
                candidate = found[0][1]
        if candidate and candidate.exists():
            sz = candidate.stat().st_size
            if sz > 0 and sz == last_size:
                stable_ticks += 1
                if stable_ticks >= 2:
                    return str(candidate)
            else:
                last_size = sz
                stable_ticks = 0
        time.sleep(1.0)
    return None


@mcp.tool()
def sync_with_capcut_ui(
    action: str = "focus_and_capture",
    draft_name: str = "",
    element_name: str = "",
    hotkey: list[str] | None = None,
    screenshot_before_png: str = "",
    screenshot_after_png: str = "",
    export_dir: str = "",
    export_timeout_sec: float = 90.0,
    launch_if_closed: bool = True,
    workflow_id: str = "",
) -> dict[str, Any]:
    """Synchronize local CapCut draft work with live CapCut Desktop GUI + Vision screenshot verification.

    action: focus_and_capture | inspect_tree | open_project_card | click_button | send_hotkey | trigger_export
    """
    blocked = _require_capcut_consent("ui")
    if blocked:
        return blocked

    supported_actions = {
        "focus_and_capture",
        "inspect_tree",
        "open_project_card",
        "click_button",
        "send_hotkey",
        "trigger_export",
    }
    if action not in supported_actions:
        return {"ok": False, "error": "unsupported_action", "action": action}
    if action == "open_project_card" and not draft_name:
        return {"ok": False, "error": "draft_name_required"}
    if action == "click_button" and not element_name:
        return {"ok": False, "error": "element_name_required"}
    if action == "send_hotkey" and not hotkey:
        return {"ok": False, "error": "hotkey_required"}
    if action == "trigger_export":
        if not export_dir or not export_dir.strip():
            return {"ok": False, "error": "export_dir_required"}
        exp_dir_path = Path(export_dir)
        if exp_dir_path.exists() and not exp_dir_path.is_dir():
            return {"ok": False, "error": "invalid_export_dir", "export_dir": export_dir}
    if action == "focus_and_capture" and not screenshot_after_png:
        return {"ok": False, "error": "screenshot_after_png_required"}
    if action in {"open_project_card", "click_button", "send_hotkey", "trigger_export"}:
        if not screenshot_before_png or not screenshot_after_png:
            return {"ok": False, "error": "before_and_after_screenshots_required"}

    from common.consent_store import (
        acquire_ui_lock,
        pop_ui_workflow_id,
        push_ui_workflow_id,
        release_ui_lock,
        renew_ui_lock,
    )

    lock_res = acquire_ui_lock("coedit-capcut", app_name="CapCut", workflow_id=workflow_id)
    if not lock_res.get("ok"):
        return lock_res
    resolved_wf = lock_res["lock"]["workflow_id"]
    wf_token = push_ui_workflow_id(resolved_wf)
    try:
        info = find_capcut_paths()
        exe = info.get("executable")
        focused = focus_window("CapCut")
        launched_by_coedit = False
        if not focused.get("ok") and launch_if_closed and exe:
            if is_macos():
                subprocess.Popen(["open", "-a", exe])
            elif is_windows():
                subprocess.Popen([exe])
            launched_by_coedit = True
            deadline = time.monotonic() + 8.0
            delay = 0.25
            while time.monotonic() < deadline:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(delay, remaining))
                focused = focus_window("CapCut")
                if focused.get("ok"):
                    break
                delay = min(0.6, delay * 1.5)
        if not focused.get("ok"):
            return {
                "ok": False,
                "error": "focus_failed",
                "focused": focused,
                "message": "CapCut could not be opened or focused; no further UI action was attempted.",
            }

        before_shot = None
        if screenshot_before_png:
            before_shot = capture_window_and_diff(screenshot_before_png, window_title="CapCut")
            if isinstance(before_shot, dict) and before_shot.get("ok") is False:
                return {
                    "ok": False,
                    "error": "before_screenshot_failed",
                    "before_screenshot": before_shot,
                }

        action_result: dict[str, Any] = {"action": action}
        if action == "inspect_tree":
            action_result["tree"] = inspect_ui_tree("CapCut", max_nodes=100)
        elif action == "open_project_card" and draft_name:
            action_result["click"] = click_element("CapCut", element_name=draft_name)
            time.sleep(1.5)
        elif action == "click_button" and element_name:
            action_result["click"] = click_element("CapCut", element_name=element_name)
            time.sleep(0.8)
        elif action == "send_hotkey" and hotkey:
            action_result["hotkey"] = send_hotkey("CapCut", hotkey)
            time.sleep(0.8)
        elif action == "trigger_export":
            exp_path = Path(export_dir)
            exp_path.mkdir(parents=True, exist_ok=True)
            before_files = _snapshot_exports(exp_path)
            renew_ui_lock(workflow_id=resolved_wf, ttl_sec=45.0)
            if element_name:
                action_result["click"] = click_element("CapCut", element_name=element_name)
            else:
                keys = ["command", "e"] if is_macos() else ["ctrl", "e"]
                action_result["hotkey"] = send_hotkey("CapCut", keys)
            time.sleep(1.2)
            exported = _wait_for_new_export(
                exp_path,
                before_files,
                timeout_sec=export_timeout_sec,
                on_tick=lambda: renew_ui_lock(workflow_id=resolved_wf, ttl_sec=45.0),
            )
            action_result["exported_file"] = exported
            if not exported:
                action_result["error"] = "export_not_detected"

        after_shot = None
        if screenshot_after_png:
            after_shot = capture_window_and_diff(
                screenshot_after_png,
                window_title="CapCut",
                previous_png=screenshot_before_png if screenshot_before_png else "",
            )

        nested_results = [
            value for value in action_result.values()
            if isinstance(value, dict) and "ok" in value
        ]
        screenshot_results = [shot for shot in (before_shot, after_shot) if isinstance(shot, dict) and "ok" in shot]
        action_result["ok"] = (
            "error" not in action_result
            and all(result.get("ok") is True for result in nested_results + screenshot_results)
        )
        return {
            "ok": focused.get("ok") is True and action_result["ok"],
            "focused": focused,
            "launched_by_coedit": launched_by_coedit,
            "before_screenshot": before_shot,
            "action_result": action_result,
            "after_screenshot": after_shot,
        }
    finally:
        pop_ui_workflow_id(wf_token)
        if not workflow_id:
            release_ui_lock(workflow_id=resolved_wf)


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
