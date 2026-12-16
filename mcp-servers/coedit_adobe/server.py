"""CoEdit Adobe MCP Server: Windows COM / macOS AppleScript ExtendScript, aerender & ES3 generators."""

from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.consent_store import (
    acquire_ui_lock,
    has_user_consent,
    inspect_user_consent,
    pop_ui_workflow_id,
    push_ui_workflow_id,
    release_ui_lock,
)
from common.platform_paths import find_adobe_apps, is_macos, is_windows
from coedit_pc_control.server import focus_window
from coedit_vision.server import capture_window_and_diff

mcp = MCPServer("coedit-adobe")
_SUPPORTED_ADOBE_PRODUCTS = {"photoshop", "after_effects", "premiere_pro", "illustrator"}


def _applescript_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\r", "").replace("\n", "")


def _require_adobe_consent(product_key: str, required_scope: str) -> dict[str, Any] | None:
    if not (has_user_consent(product_key) or has_user_consent("adobe")):
        return {
            "ok": False,
            "error": "consent_required",
            "message": f"User consent for '{product_key}' (or 'adobe') is required.",
        }
    info_p = inspect_user_consent(product_key, required_scope=required_scope)
    info_a = inspect_user_consent("adobe", required_scope=required_scope)
    if (info_p.get("matched_key") or info_a.get("matched_key")) and not (info_p.get("granted") or info_a.get("granted")):
        return {
            "ok": False,
            "error": "insufficient_consent_scope",
            "required_scope": required_scope,
            "message": f"Recorded Adobe consent scope does not authorize '{required_scope}'.",
        }
    return None


@mcp.tool()
def discover_adobe_apps() -> dict[str, Any]:
    """Detect installed Photoshop, After Effects, Premiere Pro, Illustrator, and aerender."""
    return find_adobe_apps()


@mcp.tool()
def run_extendscript(
    product: str,
    jsx_code: str,
    timeout_sec: int = 60,
    workflow_id: str = "",
) -> dict[str, Any]:
    """Execute official ExtendScript (.jsx) in Photoshop, After Effects, Premiere Pro, or Illustrator (consent-gated)."""
    key = product.strip().lower()
    if key not in _SUPPORTED_ADOBE_PRODUCTS:
        return {
            "ok": False,
            "error": "unsupported_adobe_product",
            "product": product,
            "supported": sorted(_SUPPORTED_ADOBE_PRODUCTS),
        }
    if not jsx_code or not jsx_code.strip():
        return {"ok": False, "error": "empty_jsx"}
    if timeout_sec <= 0:
        return {"ok": False, "error": "invalid_timeout", "timeout_sec": timeout_sec}
    blocked = _require_adobe_consent(key, "extendscript")
    if blocked:
        return blocked

    apps = find_adobe_apps()
    spec = apps.get(key)
    if not spec or not spec.get("installed"):
        return {"ok": False, "error": "adobe_app_not_installed", "product": key}

    if key == "premiere_pro":
        return {
            "ok": False,
            "error": "premiere_cli_jsx_unsupported",
            "message": "Premiere Pro does not support headless/AppleScript .jsx execution; export FCPXML via coedit-media + sync_adobe_ui instead.",
        }

    lock_res = acquire_ui_lock("coedit-adobe", app_name=key, workflow_id=workflow_id)
    if not lock_res.get("ok"):
        return lock_res
    resolved_wf = lock_res["lock"]["workflow_id"]

    with tempfile.NamedTemporaryFile("w", suffix=".jsx", delete=False, encoding="utf-8") as tf:
        tf.write(jsx_code)
        jsx_path = Path(tf.name)

    try:
        exe = spec["executable"]
        if is_windows():
            if key in ("photoshop", "illustrator"):
                prog_id = "Photoshop.Application" if key == "photoshop" else "Illustrator.Application"
                safe_jsx = str(jsx_path).replace("'", "''")
                ps = (
                    f"$app = New-Object -ComObject {prog_id}; "
                    f"$res = $app.DoJavaScriptFile('{safe_jsx}'); "
                    f"if ($res) {{ Write-Output $res }}"
                )
                cmd = ["powershell", "-NoProfile", "-Command", ps]
            else:
                cmd = [exe, "-r", str(jsx_path)]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_sec)
        elif is_macos():
            app_name = _applescript_escape(Path(exe).stem)
            safe_path = _applescript_escape(str(jsx_path))
            if key == "illustrator":
                osa = f'tell application "{app_name}" to do javascript file POSIX file "{safe_path}"'
            elif key == "after_effects":
                osa = f'tell application "{app_name}" to DoScriptFile POSIX file "{safe_path}"'
            else:
                osa = f'tell application "{app_name}" to do javascript (read POSIX file "{safe_path}")'
            res = subprocess.run(["osascript", "-e", osa], capture_output=True, text=True, timeout=timeout_sec)
        else:
            return {"ok": False, "error": "unsupported_platform_for_adobe"}

        return {
            "ok": res.returncode == 0,
            "product": key,
            "returncode": res.returncode,
            "stdout": res.stdout.strip(),
            "stderr": res.stderr.strip(),
        }
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "extendscript_timeout", "product": key, "timeout_sec": timeout_sec}
    finally:
        jsx_path.unlink(missing_ok=True)
        if not workflow_id:
            release_ui_lock(workflow_id=resolved_wf)


def build_photoshop_poster_jsx(
    output_psd: str,
    output_png: str,
    width: int = 1080,
    height: int = 1920,
    title_text: str = "COEDIT DROP",
    subtitle_text: str = "BUILT AUTONOMOUSLY",
) -> str:
    """Generate ES3-safe Photoshop ExtendScript (.jsx) creating layered poster PSD + PNG."""
    psd_posix = Path(output_psd).as_posix()
    png_posix = Path(output_png).as_posix()
    return "\n".join([
        "// ES3-safe CoEdit Photoshop ExtendScript",
        "var doc = app.documents.add(" + f"{int(width)}, {int(height)}, 72, 'CoEditPoster', NewDocumentMode.RGB, DocumentFill.BLACK);",
        "var titleLayer = doc.artLayers.add();",
        "titleLayer.kind = LayerKind.TEXT;",
        "var tItem = titleLayer.textItem;",
        "tItem.contents = " + json.dumps(title_text) + ";",
        "tItem.size = " + str(max(42, int(width * 0.08))) + ";",
        "tItem.position = [" + f"{int(width * 0.1)}, {int(height * 0.55)}" + "];",
        "var subLayer = doc.artLayers.add();",
        "subLayer.kind = LayerKind.TEXT;",
        "var sItem = subLayer.textItem;",
        "sItem.contents = " + json.dumps(subtitle_text) + ";",
        "sItem.size = " + str(max(24, int(width * 0.04))) + ";",
        "sItem.position = [" + f"{int(width * 0.1)}, {int(height * 0.64)}" + "];",
        "doc.saveAs(new File(" + json.dumps(psd_posix) + "), new PhotoshopSaveOptions(), true);",
        "var pngOpts = new PNGSaveOptions();",
        "doc.saveAs(new File(" + json.dumps(png_posix) + "), pngOpts, true);",
        "'COEDIT_PS_OK';",
    ])


def build_after_effects_comp_jsx(
    comp_name: str,
    output_aep: str,
    headline_text: str,
    width: int = 1080,
    height: int = 1920,
    duration_sec: float = 5.0,
    fps: int = 30,
) -> str:
    """Generate ES3-safe After Effects ExtendScript (.jsx) creating a 9:16 kinetic comp."""
    aep_posix = Path(output_aep).as_posix()
    return "\n".join([
        "// ES3-safe CoEdit After Effects ExtendScript",
        "app.beginUndoGroup('CoEdit Build Comp');",
        "var proj = app.project || app.newProject();",
        f"var comp = proj.items.addComp({json.dumps(comp_name)}, {int(width)}, {int(height)}, 1.0, {float(duration_sec):.2f}, {int(fps)});",
        "var bg = comp.layers.addSolid([0.04, 0.06, 0.11], 'Backdrop', " + f"{int(width)}, {int(height)}, 1.0);",
        "var txt = comp.layers.addText(" + json.dumps(headline_text) + ");",
        "var op = txt.property('ADBE Transform Group').property('ADBE Opacity');",
        "op.setValueAtTime(0, 0);",
        "op.setValueAtTime(0.4, 100);",
        "app.project.save(new File(" + json.dumps(aep_posix) + "));",
        "app.endUndoGroup();",
        "'COEDIT_AE_OK';",
    ])


@mcp.tool()
def photoshop_build_poster(
    output_psd: str,
    output_png: str,
    title_text: str,
    subtitle_text: str = "",
    width: int = 1080,
    height: int = 1920,
    execute: bool = True,
) -> dict[str, Any]:
    """Generate ES3-safe Photoshop poster .jsx script and optionally execute it inside Photoshop."""
    if width <= 0 or height <= 0:
        return {"ok": False, "error": "invalid_dimensions", "width": width, "height": height}
    jsx = build_photoshop_poster_jsx(output_psd, output_png, width, height, title_text, subtitle_text)
    if not execute:
        return {"ok": True, "mode": "script_only", "jsx_code": jsx}
    Path(output_psd).parent.mkdir(parents=True, exist_ok=True)
    Path(output_png).parent.mkdir(parents=True, exist_ok=True)
    res = run_extendscript("photoshop", jsx)
    psd_ok = Path(output_psd).is_file() and Path(output_psd).stat().st_size > 0
    png_ok = Path(output_png).is_file() and Path(output_png).stat().st_size > 0
    res["output_psd"] = output_psd
    res["output_png"] = output_png
    res["exists"] = {"psd": psd_ok, "png": png_ok}
    res["ok"] = bool(res.get("ok")) and psd_ok and png_ok
    return res


@mcp.tool()
def after_effects_build_comp(
    comp_name: str,
    output_aep: str,
    headline_text: str,
    width: int = 1080,
    height: int = 1920,
    duration_sec: float = 5.0,
    fps: int = 30,
    execute: bool = True,
) -> dict[str, Any]:
    """Generate ES3-safe After Effects composition .jsx script and optionally execute it in After Effects."""
    if width <= 0 or height <= 0 or duration_sec <= 0 or fps <= 0:
        return {"ok": False, "error": "invalid_comp_settings", "width": width, "height": height, "duration_sec": duration_sec, "fps": fps}
    jsx = build_after_effects_comp_jsx(comp_name, output_aep, headline_text, width, height, duration_sec, fps)
    if not execute:
        return {"ok": True, "mode": "script_only", "jsx_code": jsx}
    Path(output_aep).parent.mkdir(parents=True, exist_ok=True)
    res = run_extendscript("after_effects", jsx)
    aep_ok = Path(output_aep).is_file() and Path(output_aep).stat().st_size > 0
    res["output_aep"] = output_aep
    res["exists"] = aep_ok
    res["ok"] = bool(res.get("ok")) and aep_ok
    return res


@mcp.tool()
def render_after_effects_comp(
    project_aep: str,
    comp_name: str,
    output_path: str,
    start_frame: int | None = None,
    end_frame: int | None = None,
) -> dict[str, Any]:
    """Render an After Effects composition deterministically using official aerender CLI."""
    if not Path(project_aep).is_file():
        return {"ok": False, "error": "project_not_found", "project_aep": project_aep}
    if not comp_name.strip():
        return {"ok": False, "error": "comp_name_required"}

    apps = find_adobe_apps()
    aerender = (apps.get("after_effects") or {}).get("aerender")
    if not aerender:
        return {"ok": False, "error": "aerender_not_found"}

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = [aerender, "-project", project_aep, "-comp", comp_name, "-output", str(out)]
    if start_frame is not None:
        cmd += ["-s", str(start_frame)]
    if end_frame is not None:
        cmd += ["-e", str(end_frame)]

    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "aerender_timeout", "output_path": str(out)}
    exists = out.is_file() and out.stat().st_size > 0
    return {
        "ok": res.returncode == 0 and exists,
        "exists": exists,
        "output_path": str(out),
        "stdout_tail": res.stdout[-2000:],
        "stderr_tail": res.stderr[-2000:],
    }


@mcp.tool()
def create_illustrator_svg(svg_content: str, output_svg: str) -> dict[str, Any]:
    """Write a clean parametric SVG file ready for Adobe Illustrator, web, or Remotion import."""
    if not svg_content or "<svg" not in svg_content.lower():
        return {"ok": False, "error": "invalid_svg_content"}
    out = Path(output_svg)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(svg_content, encoding="utf-8")
    return {"ok": True, "output_svg": str(out), "bytes": out.stat().st_size}


@mcp.tool()
def sync_adobe_ui(product: str, screenshot_png: str, workflow_id: str = "") -> dict[str, Any]:
    """Focus an Adobe application window and capture a Vision verification screenshot (consent-gated)."""
    key = product.strip().lower()
    blocked = _require_adobe_consent(key, "ui")
    if blocked:
        return blocked
    title_map = {
        "photoshop": "Photoshop",
        "after_effects": "After Effects",
        "premiere_pro": "Premiere Pro",
        "illustrator": "Illustrator",
    }
    title = title_map.get(key, product)
    lock_res = acquire_ui_lock("coedit-adobe", app_name=title, workflow_id=workflow_id)
    if not lock_res.get("ok"):
        return lock_res
    resolved_wf = lock_res["lock"]["workflow_id"]
    wf_token = push_ui_workflow_id(resolved_wf)
    try:
        foc = focus_window(title)
        shot = capture_window_and_diff(screenshot_png, window_title=title)
        return {
            "ok": bool(foc.get("ok")) and bool(shot.get("ok")),
            "focus": foc,
            "screenshot": shot,
        }
    finally:
        pop_ui_workflow_id(wf_token)
        if not workflow_id:
            release_ui_lock(workflow_id=resolved_wf)


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
