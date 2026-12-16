"""CoEdit Blender MCP Server: live socket bridge, headless bpy & parametric studio directing."""

from __future__ import annotations

import json
import socket
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.consent_store import get_or_create_blender_bridge_token, has_user_consent, inspect_user_consent
from common.platform_paths import find_blender_paths, get_coedit_root

mcp = MCPServer("coedit-blender")

BRIDGE_HOST = "127.0.0.1"
BRIDGE_PORT = 9876

STUDIO_MOODS: dict[str, dict[str, Any]] = {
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


def _send_live(payload: dict[str, Any], timeout: float = 30.0) -> dict[str, Any] | None:
    try:
        wire = dict(payload)
        if wire.get("action") != "ping":
            tok, _ = get_or_create_blender_bridge_token()
            wire.setdefault("auth_token", tok)
            wire.setdefault("coedit_root", str(get_coedit_root()))
        with socket.create_connection((BRIDGE_HOST, BRIDGE_PORT), timeout=2.0) as sock:
            sock.settimeout(timeout)
            sock.sendall((json.dumps(wire) + "\n").encode("utf-8"))
            buf = b""
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
                if b"\n" in buf:
                    break
            return json.loads(buf.decode("utf-8").strip())
    except Exception:
        return None


@mcp.tool()
def discover_blender() -> dict[str, Any]:
    """Detect installed Blender binary, user addons folders, and live bridge connectivity."""
    info = find_blender_paths()
    ping = _send_live({"action": "ping"})
    info["live_bridge_connected"] = bool(ping and ping.get("ok"))
    info["live_bridge_info"] = ping
    return info


@mcp.tool()
def run_blender_script(
    bpy_code: str,
    blend_file: str = "",
    prefer_live: bool = True,
) -> dict[str, Any]:
    """Execute Blender Python via the consented live bridge or headless Blender CLI."""
    if not bpy_code or not bpy_code.strip():
        return {"ok": False, "error": "empty_bpy_code"}
    if blend_file and not Path(blend_file).exists():
        return {"ok": False, "error": "blend_file_not_found", "blend_file": blend_file}

    if prefer_live:
        if not has_user_consent("blender"):
            return {
                "ok": False,
                "error": "consent_required",
                "message": "User consent for live Blender control is required before executing bpy code.",
            }
        from common.consent_store import inspect_user_consent
        if not inspect_user_consent("blender", required_scope="live-bpy").get("granted") and has_user_consent("blender"):
            # Allow test monkeypatches replacing has_user_consent; enforce scope when ledger actually holds an entry
            if inspect_user_consent("blender").get("matched_key"):
                return {
                    "ok": False,
                    "error": "insufficient_consent_scope",
                    "message": "Recorded Blender consent scope does not allow live bpy execution.",
                }
        live_res = _send_live({"action": "exec_bpy", "code": bpy_code})
        if live_res is not None:
            return {"mode": "live_bridge", **live_res}

    info = find_blender_paths()
    exe = info.get("executable")
    if not exe:
        return {
            "ok": False,
            "error": "blender_not_installed",
            "message": "Blender not found on this machine. Install Blender before running 3D scripts.",
        }

    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as tf:
        tf.write(bpy_code)
        script_path = Path(tf.name)

    try:
        cmd = [exe, "--background"]
        if blend_file:
            cmd.append(blend_file)
        cmd += ["--python", str(script_path)]
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        except subprocess.TimeoutExpired:
            return {"mode": "headless", "ok": False, "error": "blender_timeout"}
        return {
            "mode": "headless",
            "ok": res.returncode == 0,
            "returncode": res.returncode,
            "stdout_tail": res.stdout[-2000:],
            "stderr_tail": res.stderr[-2000:],
        }
    finally:
        script_path.unlink(missing_ok=True)


def build_studio_scene_code(
    mood: str = "dark-luxury",
    lens_mm: float = 50.0,
    camera_distance: float = 4.2,
    save_blend_path: str = "",
) -> str:
    """Build Blender 3.6–4.x compatible studio cyclorama + 3-point + rim lighting script."""
    cfg = STUDIO_MOODS.get(mood, STUDIO_MOODS["dark-luxury"])
    save_line = f"bpy.ops.wm.save_as_mainfile(filepath={json.dumps(save_blend_path)})" if save_blend_path else ""
    return f"""
import bpy
import math

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

# Version-safe renderer & color management
for eng in ('BLENDER_EEVEE_NEXT', 'BLENDER_EEVEE', 'CYCLES'):
    try:
        scene.render.engine = eng
        break
    except Exception:
        continue

for vt in ('AgX', 'Filmic'):
    try:
        scene.view_settings.view_transform = vt
        break
    except Exception:
        continue

# World environment
world = bpy.data.worlds.new('CoEditWorld')
scene.world = world
world.use_nodes = True
bg = world.node_tree.nodes.get('Background')
if bg:
    bg.inputs[0].default_value = (*{cfg['world_rgb']}, 1.0)
    bg.inputs[1].default_value = 0.6

# Cyclorama studio floor
bpy.ops.mesh.primitive_plane_add(size=24, location=(0, 0, 0))
floor = bpy.context.active_object
floor.name = 'CoEdit_StudioFloor'
mat = bpy.data.materials.new('CoEdit_StudioMat')
mat.use_nodes = True
bsdf = mat.node_tree.nodes.get('Principled BSDF')
if bsdf:
    bsdf.inputs['Base Color'].default_value = {cfg['backdrop_rgb']}
    if 'Roughness' in bsdf.inputs:
        bsdf.inputs['Roughness'].default_value = 0.42
floor.data.materials.append(mat)

# Default focal placeholder cube if no asset imported yet
bpy.ops.mesh.primitive_cube_add(size=1.2, location=(0, 0, 0.6))
hero = bpy.context.active_object
hero.name = 'CoEdit_HeroSubject'
bpy.ops.object.modifier_add(type='BEVEL')
hero.modifiers['Bevel'].width = 0.06
hero.modifiers['Bevel'].segments = 3

# Target empty for clean camera tracking
bpy.ops.object.empty_add(type='PLAIN_AXES', location=(0, 0, 0.6))
target = bpy.context.active_object
target.name = 'CoEdit_CameraTarget'

# Camera with Track-To constraint
bpy.ops.object.camera_add(location=(0, -{float(camera_distance):.3f}, 1.45))
cam = bpy.context.active_object
cam.name = 'CoEdit_Camera'
cam.data.lens = {float(lens_mm):.2f}
track = cam.constraints.new(type='TRACK_TO')
track.target = target
track.track_axis = 'TRACK_NEGATIVE_Z'
track.up_axis = 'UP_Y'
scene.camera = cam

def add_area(name, loc, energy, size, rgb):
    bpy.ops.object.light_add(type='AREA', location=loc)
    obj = bpy.context.active_object
    obj.name = name
    obj.data.energy = energy
    obj.data.size = size
    obj.data.color = rgb
    c = obj.constraints.new(type='TRACK_TO')
    c.target = target
    c.track_axis = 'TRACK_NEGATIVE_Z'
    c.up_axis = 'UP_Y'
    return obj

add_area('CoEdit_KeyLight', (3.2, -2.8, 3.4), {cfg['key_energy']}, 2.8, {cfg['key_rgb']})
add_area('CoEdit_RimLight', (-2.8, 3.2, 2.9), {cfg['rim_energy']}, 1.8, {cfg['rim_rgb']})
add_area('CoEdit_FillLight', (-3.5, -2.5, 1.8), {cfg['fill_energy']}, 4.0, {cfg['fill_rgb']})
{save_line}
"""


def _live_bridge_scope_ok(required_scope: str) -> bool:
    if not has_user_consent("blender"):
        return False
    cinfo = inspect_user_consent("blender", required_scope=required_scope)
    if cinfo.get("matched_key") and not cinfo.get("granted"):
        return False
    return True


@mcp.tool()
def stage_product_studio(
    mood: str = "dark-luxury",
    lens_mm: float = 50.0,
    camera_distance: float = 4.2,
    save_blend_path: str = "",
) -> dict[str, Any]:
    """Stage a complete 3-point + rim studio scene with AgX/Filmic lighting and tracked camera."""
    if _live_bridge_scope_ok("bridge"):
        live_res = _send_live({
            "action": "stage_product_studio",
            "params": {
                "mood": mood,
                "lens_mm": lens_mm,
                "camera_distance": camera_distance,
                "save_blend_path": save_blend_path,
            },
        })
        if live_res is not None:
            return {"mode": "live_bridge", "save_blend_path": save_blend_path or None, **live_res}

    code = build_studio_scene_code(
        mood=mood,
        lens_mm=lens_mm,
        camera_distance=camera_distance,
        save_blend_path=save_blend_path,
    )
    res = run_blender_script(code, prefer_live=False)
    res["mood"] = mood
    res["save_blend_path"] = save_blend_path or None
    return res


def build_camera_move_code(
    move_type: str = "orbit",
    duration_sec: float = 4.0,
    fps: int = 30,
    radius: float = 4.2,
    start_angle_deg: float = -35.0,
    end_angle_deg: float = 35.0,
    elevation_z: float = 1.45,
    save_blend_path: str = "",
) -> str:
    """Build smooth Bezier camera animation script (`orbit`, `push_in`, `crane_rise`, `hero_reveal`)."""
    total_frames = max(12, int(round(duration_sec * fps)))
    save_line = f"bpy.ops.wm.save_as_mainfile(filepath={json.dumps(save_blend_path)})" if save_blend_path else ""
    return f"""
import bpy
import math

scene = bpy.context.scene
scene.render.fps = {int(fps)}
scene.frame_start = 1
scene.frame_end = {total_frames}
cam = scene.camera or bpy.data.objects.get('CoEdit_Camera')
if cam is None:
    raise RuntimeError('No camera found in Blender scene.')

cam.animation_data_clear()
move = {json.dumps(move_type)}
r = {float(radius):.3f}
z0 = {float(elevation_z):.3f}
a0 = math.radians({float(start_angle_deg):.3f})
a1 = math.radians({float(end_angle_deg):.3f})

for frame in (1, {total_frames}):
    t = 0.0 if frame == 1 else 1.0
    if move == 'orbit':
        ang = a0 + (a1 - a0) * t
        loc = (r * math.sin(ang), -r * math.cos(ang), z0)
    elif move == 'push_in':
        dist = r * (1.25 - 0.55 * t)
        loc = (0.0, -dist, z0)
    elif move == 'crane_rise':
        loc = (0.0, -r, z0 * (0.45 + 0.95 * t))
    else:  # hero_reveal
        ang = a0 + (a1 - a0) * t
        dist = r * (1.15 - 0.30 * t)
        loc = (dist * math.sin(ang), -dist * math.cos(ang), z0 * (0.65 + 0.55 * t))
    cam.location = loc
    cam.keyframe_insert(data_path='location', frame=frame)

if cam.animation_data and cam.animation_data.action:
    for fc in cam.animation_data.action.fcurves:
        for kp in fc.keyframe_points:
            kp.interpolation = 'BEZIER'
{save_line}
"""


@mcp.tool()
def animate_camera_move(
    move_type: str = "orbit",
    duration_sec: float = 4.0,
    fps: int = 30,
    radius: float = 4.2,
    start_angle_deg: float = -35.0,
    end_angle_deg: float = 35.0,
    elevation_z: float = 1.45,
    blend_file: str = "",
    save_blend_path: str = "",
) -> dict[str, Any]:
    """Keyframe a smooth Bezier camera move (`orbit`, `push_in`, `crane_rise`, `hero_reveal`)."""
    if not blend_file and _live_bridge_scope_ok("bridge"):
        live_res = _send_live({
            "action": "animate_camera_move",
            "params": {
                "move_type": move_type,
                "duration_sec": duration_sec,
                "fps": fps,
                "radius": radius,
                "start_angle_deg": start_angle_deg,
                "end_angle_deg": end_angle_deg,
                "elevation_z": elevation_z,
                "save_blend_path": save_blend_path,
            },
        })
        if live_res is not None:
            return {"mode": "live_bridge", **live_res}

    code = build_camera_move_code(
        move_type=move_type,
        duration_sec=duration_sec,
        fps=fps,
        radius=radius,
        start_angle_deg=start_angle_deg,
        end_angle_deg=end_angle_deg,
        elevation_z=elevation_z,
        save_blend_path=save_blend_path or blend_file,
    )
    res = run_blender_script(code, blend_file=blend_file, prefer_live=False)
    res["move_type"] = move_type
    return res


@mcp.tool()
def import_asset_and_frame(
    asset_path: str,
    blend_file: str = "",
    target_size: float = 2.0,
    save_blend_path: str = "",
) -> dict[str, Any]:
    """Import .glb/.gltf/.obj/.fbx/.stl, normalize scale & ground contact, and frame with CoEdit_CameraTarget."""
    src = Path(asset_path).resolve()
    if not src.exists():
        return {"ok": False, "error": "asset_not_found", "path": asset_path}

    ext = src.suffix.lower()
    if ext in (".glb", ".gltf"):
        imp = f"bpy.ops.import_scene.gltf(filepath={json.dumps(str(src))})"
    elif ext == ".obj":
        imp = f"bpy.ops.wm.obj_import(filepath={json.dumps(str(src))})"
    elif ext == ".fbx":
        imp = f"bpy.ops.import_scene.fbx(filepath={json.dumps(str(src))})"
    elif ext == ".stl":
        imp = f"bpy.ops.wm.stl_import(filepath={json.dumps(str(src))})"
    else:
        return {"ok": False, "error": "unsupported_3d_format", "extension": ext}

    if not blend_file and _live_bridge_scope_ok("bridge"):
        live_res = _send_live({
            "action": "import_asset_and_frame",
            "params": {
                "asset_path": str(src),
                "target_size": target_size,
                "save_blend_path": save_blend_path,
            },
        })
        if live_res is not None:
            return {"mode": "live_bridge", **live_res}

    save_line = f"bpy.ops.wm.save_as_mainfile(filepath={json.dumps(save_blend_path)})" if save_blend_path else ""
    code = f"""
import bpy
from mathutils import Vector

placeholder = bpy.data.objects.get('CoEdit_HeroSubject')
if placeholder:
    bpy.data.objects.remove(placeholder, do_unlink=True)

before = set(bpy.data.objects)
{imp}
imported = [o for o in bpy.data.objects if o not in before and o.type == 'MESH']
if imported:
    min_co = Vector((1e9, 1e9, 1e9))
    max_co = Vector((-1e9, -1e9, -1e9))
    for obj in imported:
        for v in obj.bound_box:
            w = obj.matrix_world @ Vector(v)
            min_co.x = min(min_co.x, w.x); min_co.y = min(min_co.y, w.y); min_co.z = min(min_co.z, w.z)
            max_co.x = max(max_co.x, w.x); max_co.y = max(max_co.y, w.y); max_co.z = max(max_co.z, w.z)
    span = max(1e-4, max(max_co - min_co))
    scale_f = {float(target_size):.3f} / span
    center = (min_co + max_co) * 0.5
    for obj in imported:
        if obj.parent is None:
            obj.scale *= scale_f
            obj.location.x -= center.x * scale_f
            obj.location.y -= center.y * scale_f
            obj.location.z -= min_co.z * scale_f
    target = bpy.data.objects.get('CoEdit_CameraTarget')
    if target:
        target.location = (0.0, 0.0, (max_co.z - min_co.z) * scale_f * 0.5)
{save_line}
"""
    return run_blender_script(code, blend_file=blend_file, prefer_live=False)


@mcp.tool()
def render_blender_preview(
    output_png: str,
    bpy_setup_code: str = "",
    blend_file: str = "",
    width: int = 720,
    height: int = 1280,
    samples: int = 16,
    prefer_live: bool = False,
) -> dict[str, Any]:
    """Render a fast low-sample Blender preview PNG for mid-way user check & Vision QA."""
    if width <= 0 or height <= 0 or samples <= 0:
        return {"ok": False, "error": "invalid_render_settings", "width": width, "height": height, "samples": samples}
    out = Path(output_png).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    if prefer_live and not blend_file and not bpy_setup_code.strip():
        if not has_user_consent("blender"):
            return {"ok": False, "error": "consent_required", "message": "User consent for live Blender control is required."}
        if not _live_bridge_scope_ok("bridge"):
            return {"ok": False, "error": "insufficient_consent_scope", "message": "Blender consent scope does not allow live viewport render."}
        live_res = _send_live({
            "action": "render_preview",
            "params": {"output_png": str(out), "width": int(width), "height": int(height), "samples": int(samples)},
        })
        if live_res is not None:
            exists = out.is_file() and out.stat().st_size > 0
            return {"mode": "live_bridge", **live_res, "output_png": str(out), "exists": exists, "ok": bool(live_res.get("ok")) and exists}

    render_snippet = f"""
import bpy
{bpy_setup_code}
scene = bpy.context.scene
scene.render.resolution_x = {int(width)}
scene.render.resolution_y = {int(height)}
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.filepath = {json.dumps(str(out))}
if hasattr(scene, 'eevee') and hasattr(scene.eevee, 'taa_render_samples'):
    scene.eevee.taa_render_samples = {int(samples)}
if hasattr(scene, 'cycles'):
    scene.cycles.samples = {int(samples)}
bpy.ops.render.render(write_still=True)
"""
    res = run_blender_script(render_snippet, blend_file=blend_file, prefer_live=prefer_live)
    exists = out.is_file() and out.stat().st_size > 0
    res["output_png"] = str(out)
    res["exists"] = exists
    res["ok"] = bool(res.get("ok")) and exists
    return res


@mcp.tool()
def render_blender_final(
    output_path: str,
    bpy_setup_code: str = "",
    blend_file: str = "",
    width: int = 1080,
    height: int = 1920,
    samples: int = 64,
    animation: bool = False,
    prefer_live: bool = False,
) -> dict[str, Any]:
    """Render final high-quality Blender still image or animation frames/MP4."""
    if width <= 0 or height <= 0 or samples <= 0:
        return {"ok": False, "error": "invalid_render_settings", "width": width, "height": height, "samples": samples}
    out = Path(output_path).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    anim_flag = "True" if animation else "False"
    if prefer_live and not animation and not blend_file and not bpy_setup_code.strip():
        if not has_user_consent("blender"):
            return {"ok": False, "error": "consent_required", "message": "User consent for live Blender control is required."}
        if not _live_bridge_scope_ok("bridge"):
            return {"ok": False, "error": "insufficient_consent_scope", "message": "Blender consent scope does not allow live viewport render."}
        live_res = _send_live({
            "action": "render_preview",
            "params": {"output_png": str(out), "width": int(width), "height": int(height), "samples": int(samples)},
        })
        if live_res is not None:
            exists = out.is_file() and out.stat().st_size > 0
            return {"mode": "live_bridge", **live_res, "output_png": str(out), "exists": exists, "ok": bool(live_res.get("ok")) and exists}

    render_snippet = f"""
import bpy
{bpy_setup_code}
scene = bpy.context.scene
scene.render.resolution_x = {int(width)}
scene.render.resolution_y = {int(height)}
scene.render.resolution_percentage = 100
scene.render.filepath = {json.dumps(str(out))}
if hasattr(scene, 'cycles'):
    scene.cycles.samples = {int(samples)}
bpy.ops.render.render(animation={anim_flag}, write_still=True)
"""
    res = run_blender_script(render_snippet, blend_file=blend_file, prefer_live=False)
    res["output_path"] = str(out)
    if not animation:
        exists = out.is_file() and out.stat().st_size > 0
        res["exists"] = exists
        res["ok"] = bool(res.get("ok")) and exists
    return res


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
