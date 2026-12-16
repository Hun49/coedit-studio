"""CoEdit Blender Live Bridge Addon (official user-space Blender add-on)."""

from __future__ import annotations

bl_info = {
    "name": "CoEdit Blender Bridge",
    "author": "CoEdit Contributors",
    "version": (0, 2, 0),
    "blender": (3, 6, 0),
    "location": "View3D > Sidebar > CoEdit",
    "description": "Authenticated localhost JSON-RPC bridge allowing CoEdit MCP server to direct scenes, cameras, lighting, and previews.",
    "category": "System",
}

import hmac
import json
import math
import os
from pathlib import Path
import queue
import socket
import threading
import traceback
import uuid

try:
    import bpy  # type: ignore
    import mathutils  # type: ignore
except ImportError:  # Allows security/dispatch unit testing outside Blender UI
    bpy = None  # type: ignore
    mathutils = None  # type: ignore

HOST = "127.0.0.1"
PORT = 9876
MAX_PAYLOAD_BYTES = 1024 * 1024

_REQ_QUEUE: queue.Queue = queue.Queue()
_SERVER_THREAD: threading.Thread | None = None
_STOP_EVENT = threading.Event()

_STUDIO_MOODS = {
    "dark-luxury": {
        "world_rgb": (0.015, 0.018, 0.025),
        "backdrop_rgb": (0.04, 0.045, 0.06, 1.0),
        "key_rgb": (1.0, 0.94, 0.88),
        "key_energy": 320.0,
        "rim_rgb": (0.22, 0.74, 0.97),
        "rim_energy": 480.0,
        "fill_rgb": (0.65, 0.78, 1.0),
        "fill_energy": 75.0,
    },
    "clean-studio": {
        "world_rgb": (0.35, 0.37, 0.40),
        "backdrop_rgb": (0.78, 0.80, 0.83, 1.0),
        "key_rgb": (1.0, 0.99, 0.97),
        "key_energy": 450.0,
        "rim_rgb": (0.95, 0.97, 1.0),
        "rim_energy": 300.0,
        "fill_rgb": (0.88, 0.92, 1.0),
        "fill_energy": 180.0,
    },
    "cyber-neon": {
        "world_rgb": (0.01, 0.01, 0.03),
        "backdrop_rgb": (0.02, 0.02, 0.05, 1.0),
        "key_rgb": (0.20, 0.85, 1.0),
        "key_energy": 360.0,
        "rim_rgb": (0.98, 0.24, 0.62),
        "rim_energy": 560.0,
        "fill_rgb": (0.45, 0.25, 0.95),
        "fill_energy": 110.0,
    },
    "warm-sunset": {
        "world_rgb": (0.05, 0.025, 0.015),
        "backdrop_rgb": (0.12, 0.07, 0.05, 1.0),
        "key_rgb": (1.0, 0.68, 0.35),
        "key_energy": 380.0,
        "rim_rgb": (1.0, 0.88, 0.65),
        "rim_energy": 420.0,
        "fill_rgb": (0.42, 0.56, 0.85),
        "fill_energy": 90.0,
    },
}


def _load_or_create_token() -> str:
    env_tok = os.environ.get("COEDIT_BLENDER_BRIDGE_TOKEN", "").strip()
    if env_tok:
        return env_tok
    tok_file = Path.home() / ".coedit" / "blender_bridge.token"
    if tok_file.exists():
        tok = tok_file.read_text(encoding="utf-8").strip()
        if len(tok) >= 32:
            return tok
    tok_file.parent.mkdir(parents=True, exist_ok=True)
    tok = uuid.uuid4().hex + uuid.uuid4().hex
    tok_file.write_text(tok + "\n", encoding="utf-8")
    try:
        os.chmod(tok_file, 0o600)
    except OSError:
        pass
    return tok


def _verify_auth(payload: dict) -> bool:
    expected = _load_or_create_token()
    supplied = str(payload.get("auth_token") or "")
    return bool(expected and supplied and hmac.compare_digest(supplied, expected))


def _is_raw_exec_allowed(payload: dict) -> tuple[bool, str]:
    """Require explicit addon/env opt-in AND consent from configured COEDIT_ROOT before executing Python."""
    if os.environ.get("COEDIT_BLENDER_ALLOW_RAW_EXEC", "").strip() != "1":
        return False, "raw_exec_disabled"
    raw_env_root = os.environ.get("COEDIT_ROOT") or ""
    raw_supplied = payload.get("coedit_root")
    supplied_root = raw_supplied if isinstance(raw_supplied, str) else ""
    if raw_env_root.strip():
        env_path = Path(raw_env_root).resolve()
        if supplied_root.strip():
            try:
                if Path(supplied_root).resolve() != env_path:
                    return False, "coedit_root_mismatch"
            except Exception:
                return False, "coedit_root_mismatch"
        consent_file = env_path / ".coedit" / "consent.json"
    else:
        if supplied_root.strip():
            return False, "coedit_root_mismatch"
        consent_file = Path.home() / ".coedit" / "consent.json"
    if not consent_file.exists():
        return False, "consent_required"
    try:
        ledger = json.loads(consent_file.read_text(encoding="utf-8"))
        grants = ledger.get("grants") or {}
        entry = grants.get("blender")
        if entry is None:
            entry = grants.get("all-desktop-apps")
        if not isinstance(entry, dict) or entry.get("granted") is not True:
            return False, "consent_required"
        scope = str(entry.get("scope") or "ui-and-bridge").lower()
        if scope not in {"full", "ui-and-bridge", "bridge-only"}:
            return False, "insufficient_consent_scope"
    except Exception:
        return False, "corrupted_consent_ledger"
    return True, "ok"


def _stage_studio_action(params: dict) -> dict:
    mood = str(params.get("mood") or "dark-luxury")
    cfg = _STUDIO_MOODS.get(mood, _STUDIO_MOODS["dark-luxury"])
    lens_mm = float(params.get("lens_mm") or 50.0)
    camera_distance = float(params.get("camera_distance") or 4.2)
    save_blend_path = str(params.get("save_blend_path") or "")

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    for eng in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE", "CYCLES"):
        try:
            scene.render.engine = eng
            break
        except Exception:
            continue
    for vt in ("AgX", "Filmic"):
        try:
            scene.view_settings.view_transform = vt
            break
        except Exception:
            continue

    world = bpy.data.worlds.new("CoEditWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (*cfg["world_rgb"], 1.0)
        bg.inputs[1].default_value = 0.6

    bpy.ops.mesh.primitive_plane_add(size=24, location=(0, 0, 0))
    floor = bpy.context.active_object
    floor.name = "CoEdit_StudioFloor"
    mat = bpy.data.materials.new("CoEdit_StudioMat")
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = cfg["backdrop_rgb"]
        if "Roughness" in bsdf.inputs:
            bsdf.inputs["Roughness"].default_value = 0.42
    floor.data.materials.append(mat)

    bpy.ops.mesh.primitive_cube_add(size=1.2, location=(0, 0, 0.6))
    hero = bpy.context.active_object
    hero.name = "CoEdit_HeroSubject"
    bpy.ops.object.modifier_add(type="BEVEL")
    hero.modifiers["Bevel"].width = 0.06
    hero.modifiers["Bevel"].segments = 3

    bpy.ops.object.empty_add(type="PLAIN_AXES", location=(0, 0, 0.6))
    target = bpy.context.active_object
    target.name = "CoEdit_CameraTarget"

    bpy.ops.object.camera_add(location=(0, -camera_distance, 1.45))
    cam = bpy.context.active_object
    cam.name = "CoEdit_Camera"
    cam.data.lens = lens_mm
    track = cam.constraints.new(type="TRACK_TO")
    track.target = target
    track.track_axis = "TRACK_NEGATIVE_Z"
    track.up_axis = "UP_Y"
    scene.camera = cam

    def add_area(name: str, loc: tuple, energy: float, size: float, rgb: tuple) -> None:
        bpy.ops.object.light_add(type="AREA", location=loc)
        obj = bpy.context.active_object
        obj.name = name
        obj.data.energy = energy
        obj.data.size = size
        obj.data.color = rgb
        c = obj.constraints.new(type="TRACK_TO")
        c.target = target
        c.track_axis = "TRACK_NEGATIVE_Z"
        c.up_axis = "UP_Y"

    add_area("CoEdit_KeyLight", (3.2, -2.8, 3.4), cfg["key_energy"], 2.8, cfg["key_rgb"])
    add_area("CoEdit_RimLight", (-2.8, 3.2, 2.9), cfg["rim_energy"], 1.8, cfg["rim_rgb"])
    add_area("CoEdit_FillLight", (-3.5, -2.5, 1.8), cfg["fill_energy"], 4.0, cfg["fill_rgb"])

    if save_blend_path:
        bpy.ops.wm.save_as_mainfile(filepath=save_blend_path)
    return {"ok": True, "mood": mood, "scene_name": scene.name}


def _animate_camera_action(params: dict) -> dict:
    move = str(params.get("move_type") or "orbit")
    duration_sec = float(params.get("duration_sec") or 4.0)
    fps = int(params.get("fps") or 30)
    r = float(params.get("radius") or 4.2)
    a0 = math.radians(float(params.get("start_angle_deg") or -35.0))
    a1 = math.radians(float(params.get("end_angle_deg") or 35.0))
    z0 = float(params.get("elevation_z") or 1.45)
    save_blend_path = str(params.get("save_blend_path") or "")

    total_frames = max(12, int(round(duration_sec * fps)))
    scene = bpy.context.scene
    scene.render.fps = fps
    scene.frame_start = 1
    scene.frame_end = total_frames
    cam = scene.camera or bpy.data.objects.get("CoEdit_Camera")
    if cam is None:
        return {"ok": False, "error": "camera_not_found"}

    cam.animation_data_clear()
    for frame in (1, total_frames):
        t = 0.0 if frame == 1 else 1.0
        if move == "orbit":
            ang = a0 + (a1 - a0) * t
            loc = (r * math.sin(ang), -r * math.cos(ang), z0)
        elif move == "push_in":
            dist = r * (1.25 - 0.55 * t)
            loc = (0.0, -dist, z0)
        elif move == "crane_rise":
            loc = (0.0, -r, z0 * (0.45 + 0.95 * t))
        else:
            ang = a0 + (a1 - a0) * t
            dist = r * (1.15 - 0.30 * t)
            loc = (dist * math.sin(ang), -dist * math.cos(ang), z0 * (0.65 + 0.55 * t))
        cam.location = loc
        cam.keyframe_insert(data_path="location", frame=frame)

    if cam.animation_data and cam.animation_data.action:
        for fc in cam.animation_data.action.fcurves:
            for kp in fc.keyframe_points:
                kp.interpolation = "BEZIER"
    if save_blend_path:
        bpy.ops.wm.save_as_mainfile(filepath=save_blend_path)
    return {"ok": True, "move_type": move, "total_frames": total_frames}


def _import_asset_action(params: dict) -> dict:
    asset_path = str(params.get("asset_path") or "")
    target_size = float(params.get("target_size") or 2.0)
    save_blend_path = str(params.get("save_blend_path") or "")
    src = Path(asset_path).resolve()
    if not src.is_file():
        return {"ok": False, "error": "asset_not_found", "path": asset_path}

    placeholder = bpy.data.objects.get("CoEdit_HeroSubject")
    if placeholder:
        bpy.data.objects.remove(placeholder, do_unlink=True)

    before = set(bpy.data.objects)
    ext = src.suffix.lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=str(src))
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=str(src))
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=str(src))
    elif ext == ".stl":
        bpy.ops.wm.stl_import(filepath=str(src))
    else:
        return {"ok": False, "error": "unsupported_3d_format", "extension": ext}

    imported = [o for o in bpy.data.objects if o not in before and o.type == "MESH"]
    if imported and mathutils is not None:
        vec = mathutils.Vector
        min_co = vec((1e9, 1e9, 1e9))
        max_co = vec((-1e9, -1e9, -1e9))
        for obj in imported:
            for v in obj.bound_box:
                w = obj.matrix_world @ vec(v)
                min_co.x = min(min_co.x, w.x); min_co.y = min(min_co.y, w.y); min_co.z = min(min_co.z, w.z)
                max_co.x = max(max_co.x, w.x); max_co.y = max(max_co.y, w.y); max_co.z = max(max_co.z, w.z)
        span = max(1e-4, max(max_co - min_co))
        scale_f = target_size / span
        center = (min_co + max_co) * 0.5
        for obj in imported:
            if obj.parent is None:
                obj.scale *= scale_f
                obj.location.x -= center.x * scale_f
                obj.location.y -= center.y * scale_f
                obj.location.z -= min_co.z * scale_f
        target = bpy.data.objects.get("CoEdit_CameraTarget")
        if target:
            target.location = (0.0, 0.0, (max_co.z - min_co.z) * scale_f * 0.5)

    if save_blend_path:
        bpy.ops.wm.save_as_mainfile(filepath=save_blend_path)
    return {"ok": True, "imported_count": len(imported)}


def _render_preview_action(params: dict) -> dict:
    output_png = str(params.get("output_png") or "")
    width = int(params.get("width") or 720)
    height = int(params.get("height") or 1280)
    samples = int(params.get("samples") or 16)
    if not output_png or width <= 0 or height <= 0 or samples <= 0:
        return {"ok": False, "error": "invalid_render_settings"}
    out = Path(output_png).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.filepath = str(out)
    if hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
        scene.eevee.taa_render_samples = samples
    if hasattr(scene, "cycles"):
        scene.cycles.samples = samples
    bpy.ops.render.render(write_still=True)
    exists = out.is_file() and out.stat().st_size > 0
    return {"ok": exists, "output_png": str(out), "exists": exists}


def _handle_payload(payload: dict) -> dict:
    if not isinstance(payload, dict):
        return {"ok": False, "error": "invalid_request"}

    action = payload.get("action")
    if action == "ping":
        ver = bpy.app.version_string if bpy is not None else "unavailable"
        return {"ok": True, "blender_version": ver, "auth_required": True}

    if not _verify_auth(payload):
        return {"ok": False, "error": "unauthorized", "message": "Invalid or missing CoEdit Blender bridge auth token."}

    if bpy is None:
        return {"ok": False, "error": "blender_context_unavailable"}

    if action == "get_scene_info":
        scene = bpy.context.scene
        return {
            "ok": True,
            "scene_name": scene.name,
            "frame_start": scene.frame_start,
            "frame_end": scene.frame_end,
            "fps": scene.render.fps,
            "resolution": [scene.render.resolution_x, scene.render.resolution_y],
            "objects": [
                {"name": o.name, "type": o.type, "location": list(o.location)}
                for o in scene.objects
            ],
        }

    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    if action == "stage_product_studio":
        return _stage_studio_action(params)
    if action == "animate_camera_move":
        return _animate_camera_action(params)
    if action == "import_asset_and_frame":
        return _import_asset_action(params)
    if action == "render_preview":
        return _render_preview_action(params)

    if action == "exec_bpy":
        allowed, reason = _is_raw_exec_allowed(payload)
        if not allowed:
            return {
                "ok": False,
                "error": reason,
                "message": "Raw bpy execution requires COEDIT_BLENDER_ALLOW_RAW_EXEC=1 and recorded Blender consent.",
            }
        code = str(payload.get("code") or "")
        ns = {"bpy": bpy, "math": math, "mathutils": mathutils, "result": {}}
        exec(code, ns, ns)
        return {"ok": True, "result": ns.get("result", {})}

    return {"ok": False, "error": f"Unknown action: {action}"}


def _process_queue():
    while not _REQ_QUEUE.empty():
        payload, resp_q = _REQ_QUEUE.get()
        try:
            resp = _handle_payload(payload)
        except Exception:
            resp = {"ok": False, "error": traceback.format_exc()}
        resp_q.put(resp)
    return 0.05 if not _STOP_EVENT.is_set() else None


def _serve_loop():
    _load_or_create_token()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.settimeout(0.5)
    try:
        srv.bind((HOST, PORT))
        srv.listen(4)
        while not _STOP_EVENT.is_set():
            try:
                conn, _ = srv.accept()
            except TimeoutError:
                continue
            with conn:
                data = b""
                while len(data) <= MAX_PAYLOAD_BYTES:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                    if b"\n" in data:
                        break
                if len(data) > MAX_PAYLOAD_BYTES:
                    resp = {"ok": False, "error": "payload_too_large"}
                else:
                    try:
                        req = json.loads(data.decode("utf-8").strip())
                        rq: queue.Queue = queue.Queue()
                        _REQ_QUEUE.put((req, rq))
                        resp = rq.get(timeout=60)
                    except Exception as exc:
                        resp = {"ok": False, "error": str(exc)}
                conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
    finally:
        srv.close()


def register():
    global _SERVER_THREAD
    _STOP_EVENT.clear()
    _load_or_create_token()
    if bpy is not None and not bpy.app.timers.is_registered(_process_queue):
        bpy.app.timers.register(_process_queue)
    if _SERVER_THREAD is None or not _SERVER_THREAD.is_alive():
        _SERVER_THREAD = threading.Thread(target=_serve_loop, daemon=True)
        _SERVER_THREAD.start()


def unregister():
    _STOP_EVENT.set()
    if bpy is not None and bpy.app.timers.is_registered(_process_queue):
        bpy.app.timers.unregister(_process_queue)


if __name__ == "__main__":
    register()
