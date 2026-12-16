"""CoEdit DaVinci Resolve MCP Server: official Python scripting API wrapper."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.consent_store import has_user_consent, inspect_user_consent
from common.platform_paths import find_resolve_paths

mcp = MCPServer("coedit-resolve")


def _connect_resolve() -> tuple[Any | None, dict[str, Any]]:
    info = find_resolve_paths()
    if not info.get("installed"):
        return None, {"ok": False, "error": "resolve_not_installed", "info": info}
    mod_dir = info.get("scripting_modules")
    if mod_dir and mod_dir not in sys.path:
        sys.path.append(mod_dir)
    try:
        import DaVinciResolveScript as dvr  # type: ignore
        resolve = dvr.scriptapp("Resolve")
        if not resolve:
            return None, {
                "ok": False,
                "error": "resolve_not_running_or_scripting_disabled",
                "message": "Open DaVinci Resolve and enable Preferences > System > General > External scripting using: Local.",
            }
        return resolve, {"ok": True}
    except Exception as exc:
        return None, {"ok": False, "error": "resolve_api_import_failed", "message": str(exc)}


@mcp.tool()
def discover_resolve() -> dict[str, Any]:
    """Detect DaVinci Resolve installation and external scripting availability."""
    return find_resolve_paths()


@mcp.tool()
def get_resolve_project_state() -> dict[str, Any]:
    """Inspect active DaVinci Resolve project, timeline, resolution, and FPS."""
    resolve, status = _connect_resolve()
    if not resolve:
        return status
    pm = resolve.GetProjectManager()
    proj = pm.GetCurrentProject()
    if not proj:
        return {"ok": True, "project_open": False}
    tl = proj.GetCurrentTimeline()
    return {
        "ok": True,
        "project_open": True,
        "project_name": proj.GetName(),
        "timeline_name": tl.GetName() if tl else None,
        "resolution_width": proj.GetSetting("timelineResolutionWidth"),
        "resolution_height": proj.GetSetting("timelineResolutionHeight"),
        "fps": proj.GetSetting("timelineFrameRate"),
    }


@mcp.tool()
def import_and_build_timeline(
    timeline_name: str,
    media_paths: list[str] | None = None,
    fcpxml_path: str = "",
) -> dict[str, Any]:
    """Import media or FCPXML into DaVinci Resolve and create a timeline (consent-gated)."""
    if not (has_user_consent("resolve") or has_user_consent("davinci_resolve")):
        return {
            "ok": False,
            "error": "consent_required",
            "message": "User consent for 'davinci_resolve' is required before modifying Resolve timelines.",
        }
    r1 = inspect_user_consent("resolve", required_scope="resolve")
    r2 = inspect_user_consent("davinci_resolve", required_scope="resolve")
    if (r1.get("matched_key") or r2.get("matched_key")) and not (r1.get("granted") or r2.get("granted")):
        return {
            "ok": False,
            "error": "insufficient_consent_scope",
            "required_scope": "resolve",
            "message": "Recorded DaVinci Resolve consent scope does not allow timeline edits.",
        }
    if not fcpxml_path and not media_paths:
        return {"ok": False, "error": "provide_media_paths_or_fcpxml_path"}
    if not fcpxml_path and not timeline_name.strip():
        return {"ok": False, "error": "timeline_name_required"}
    if fcpxml_path and not Path(fcpxml_path).is_file():
        return {"ok": False, "error": "file_not_found", "path": fcpxml_path}
    if media_paths:
        missing = [p for p in media_paths if not Path(p).is_file()]
        if missing:
            return {"ok": False, "error": "missing_media", "missing_paths": missing}

    resolve, status = _connect_resolve()
    if not resolve:
        return status
    pm = resolve.GetProjectManager()
    proj = pm.GetCurrentProject()
    if not proj:
        return {"ok": False, "error": "no_active_resolve_project"}
    pool = proj.GetMediaPool()

    if fcpxml_path:
        tl = pool.ImportTimelineFromFile(str(Path(fcpxml_path).resolve()))
        return {"ok": bool(tl), "mode": "fcpxml", "timeline_name": tl.GetName() if tl else None}

    if media_paths:
        imported = pool.ImportMedia([str(Path(p).resolve()) for p in media_paths])
        if not imported:
            return {"ok": False, "error": "import_failed"}
        tl = pool.CreateTimelineFromClips(timeline_name, imported)
        return {"ok": bool(tl), "mode": "clips", "timeline_name": tl.GetName() if tl else None, "clips_count": len(imported)}

    return {"ok": False, "error": "provide_media_paths_or_fcpxml_path"}


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
