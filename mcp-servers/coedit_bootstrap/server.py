"""CoEdit Bootstrap, Preflight, Project State, REA Surface Inspector & MCP Factory Server."""

from __future__ import annotations

import importlib.util
import json
import os
import plistlib
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.agent_registry import (
    detect_browser_capabilities,
    inspect_mcp_registrations,
    register_custom_mcp_everywhere,
    sanitize_server_slug,
)
from common.consent_store import (
    create_capability_request,
    get_consent_ledger,
    get_or_create_blender_bridge_token,
    get_ui_lock,
    has_user_consent,
    inspect_user_consent,
    list_capability_requests as store_list_capability_requests,
    request_user_consent,
    resolve_coedit_secret,
    resolve_ui_approval_context,
    save_preflight_state,
    set_user_consent,
)
from common.platform_paths import (
    discover_all_creative_apps,
    find_blender_paths,
    find_executable,
    get_coedit_root,
    invalidate_discovery_cache,
    is_linux,
    is_macos,
    is_windows,
    prune_backup_entries,
    safe_has_module,
)
from common.project_store import (
    get_project_snapshot,
    init_project,
    list_projects,
    reset_project_for_revision as store_reset_project_for_revision,
    save_brief,
    update_checkpoint,
)

mcp = MCPServer("coedit-bootstrap")

UI_SYNC_IMPORT_BLOCK = """from coedit_pc_control.server import (
    focus_window,
    inspect_ui_tree,
    open_file_in_app as _pc_open_file,
    run_ui_macro as _pc_run_macro,
)
from coedit_vision.server import capture_window_and_diff"""

UI_SYNC_TOOL_BLOCK = """

@mcp.tool()
def sync_ui_and_verify(screenshot_png: str, inspect_tree: bool = False, workflow_id: str = "") -> dict[str, Any]:
    \"\"\"Focus __APP_TITLE__, optionally inspect Accessibility/UIA tree, and capture a Vision screenshot.\"\"\"
    blocked = _require_consent()
    if blocked:
        return blocked
    lock_res = acquire_ui_lock(f"{APP_NAME}-mcp", APP_TITLE, workflow_id=workflow_id)
    if not lock_res.get("ok"):
        return lock_res
    resolved_wf = lock_res["lock"]["workflow_id"]
    try:
        foc = focus_window(APP_TITLE, workflow_id=resolved_wf)
        if not foc.get("ok"):
            return {"ok": False, "error": "focus_failed", "focus": foc, "screenshot": None}
        shot = capture_window_and_diff(screenshot_png, window_title=APP_TITLE)
        res: dict[str, Any] = {
            "ok": bool(foc.get("ok")) and bool(shot.get("ok")),
            "focus": foc,
            "screenshot": shot,
        }
        if inspect_tree:
            res["ui_tree"] = inspect_ui_tree(APP_TITLE, max_nodes=60)
        return res
    finally:
        if not workflow_id:
            release_ui_lock(workflow_id=resolved_wf)


@mcp.tool()
def open_media_file(file_path: str, wait_ready_sec: float = 12.0, workflow_id: str = "") -> dict[str, Any]:
    \"\"\"Open or import a file directly into __APP_TITLE__ via cached surface strategy without slow file dialogs.\"\"\"
    blocked = _require_consent()
    if blocked:
        return blocked
    return _pc_open_file(APP_TITLE, file_path=file_path, wait_ready_sec=wait_ready_sec, workflow_id=workflow_id)


@mcp.tool()
def run_app_macro(
    steps: list[dict[str, Any]],
    screenshot_before_png: str = "",
    screenshot_after_png: str = "",
    export_dir: str = "",
    export_timeout_sec: float = 45.0,
    workflow_id: str = "",
) -> dict[str, Any]:
    \"\"\"Execute a deterministic multi-step workflow macro inside __APP_TITLE__ with optional screenshots & export watch.\"\"\"
    blocked = _require_consent()
    if blocked:
        return blocked
    return _pc_run_macro(
        APP_TITLE,
        steps=steps,
        workflow_id=workflow_id,
        screenshot_before_png=screenshot_before_png,
        screenshot_after_png=screenshot_after_png,
        export_dir=export_dir,
        export_timeout_sec=export_timeout_sec,
    )
"""


_REA_STATUS_CACHE: dict[tuple[str, str, str], tuple[float, dict[str, Any]]] = {}
_REA_STATUS_TTL_SEC = 600.0


def _list_repo_skills() -> list[str]:
    skills_dir = get_coedit_root() / ".agents" / "skills"
    if not skills_dir.exists():
        return []
    return sorted(
        d.name for d in skills_dir.iterdir()
        if d.is_dir() and (d / "SKILL.md").exists()
    )


def _check_rea_status(rea_bin: str | None, client: str = "antigravity", force_refresh: bool = False) -> dict[str, Any]:
    registrations = inspect_mcp_registrations()
    if not rea_bin:
        return {
            "installed": False,
            "ready": False,
            "client": client,
            "mcp_registrations": registrations,
            "note": "Install with `npm install -g rea-agents`.",
        }
    allowed_clients = {"antigravity", "claude-code", "opencode", "cursor", "codex"}
    selected_client = client.strip().lower() if client.strip().lower() in allowed_clients else "antigravity"
    root = get_coedit_root()
    cache_key = (str(root), rea_bin, selected_client)
    now = time.monotonic()
    if not force_refresh and os.environ.get("COEDIT_DISABLE_DISCOVERY_CACHE") != "1":
        mem = _REA_STATUS_CACHE.get(cache_key)
        if mem and (now - mem[0]) < _REA_STATUS_TTL_SEC:
            return {**mem[1], "mcp_registrations": registrations}
        cache_file = root / ".coedit" / ".cache_rea.json"
        if cache_file.is_file():
            try:
                disk = json.loads(cache_file.read_text(encoding="utf-8"))
                if (
                    isinstance(disk, dict)
                    and disk.get("key") == list(cache_key)
                    and (time.time() - float(disk.get("saved_at", 0))) < _REA_STATUS_TTL_SEC
                    and isinstance(disk.get("data"), dict)
                ):
                    data = {**disk["data"], "mcp_registrations": registrations}
                    _REA_STATUS_CACHE[cache_key] = (now, disk["data"])
                    return data
            except Exception:
                pass
    try:
        res = subprocess.run(
            [rea_bin, "doctor", "--client", selected_client, "--json"],
            capture_output=True, text=True, timeout=12,
        )
        raw_out = (res.stdout or res.stderr).strip()
        parsed_doctor: dict[str, Any] | None = None
        if raw_out.startswith("{"):
            try:
                parsed_doctor = json.loads(raw_out)
            except Exception:
                parsed_doctor = None
        core = {
            "installed": True,
            "executable": rea_bin,
            "client": selected_client,
            "doctor_exit": res.returncode,
            "ready": res.returncode == 0,
            "doctor": parsed_doctor,
            "doctor_preview": raw_out[:1000],
        }
        _REA_STATUS_CACHE[cache_key] = (now, core)
        try:
            cache_dir = root / ".coedit"
            if cache_dir.is_dir():
                tmp_cache = cache_dir / f".cache_rea.{os.getpid()}.tmp"
                tmp_cache.write_text(
                    json.dumps({"key": list(cache_key), "saved_at": time.time(), "data": core}),
                    encoding="utf-8",
                )
                tmp_cache.replace(cache_dir / ".cache_rea.json")
        except Exception:
            pass
        return {**core, "mcp_registrations": registrations}
    except subprocess.TimeoutExpired:
        return {
            "installed": True,
            "executable": rea_bin,
            "client": selected_client,
            "ready": False,
            "error": "rea_doctor_timeout",
            "mcp_registrations": registrations,
        }
    except Exception as exc:
        return {
            "installed": True,
            "executable": rea_bin,
            "client": selected_client,
            "ready": False,
            "error": str(exc),
            "mcp_registrations": registrations,
        }


@mcp.tool()
def coedit_preflight_check(client: str = "antigravity", force_refresh: bool = False) -> dict[str, Any]:
    """Run mandatory CoEdit startup preflight check: skills, runtimes, creative apps, REA, and consent."""
    if force_refresh:
        invalidate_discovery_cache()
        _REA_STATUS_CACHE.clear()
    inventory = discover_all_creative_apps()
    skills = _list_repo_skills()
    rea_bin = inventory["runtimes"].get("rea")
    rea_info = _check_rea_status(rea_bin) if client == "antigravity" else _check_rea_status(rea_bin, client)
    consent = get_consent_ledger()
    projects_info = list_projects()
    runtimes = inventory["runtimes"]
    blockers = [
        runtime for runtime in ("python", "ffmpeg", "ffprobe")
        if not runtimes.get(runtime)
    ]
    warnings = [
        runtime for runtime in ("node", "uv", "faster_whisper")
        if not runtimes.get(runtime)
    ]
    if not rea_info.get("ready"):
        warnings.append("rea_doctor")
    if is_linux():
        warnings.append("linux_pc_control_limited")
    os_permissions: dict[str, Any] = {"ok": True, "platform": inventory["platform"], "ready": True}
    if not is_linux():
        try:
            from coedit_pc_control.server import check_os_permissions
            os_permissions = check_os_permissions()
            if os_permissions.get("ok") and not os_permissions.get("ready"):
                warnings.append("os_permissions_needed")
        except Exception:
            pass
    browser_caps = detect_browser_capabilities(force_refresh=force_refresh)
    gemini_key_set = bool(resolve_coedit_secret("GEMINI_API_KEY"))
    genai_sdk_ok = safe_has_module("google.genai")
    if not gemini_key_set:
        warnings.append("gemini_api_key_not_set")
    report = {
        "status": "blocked" if blockers else ("ready_with_warnings" if warnings else "ready"),
        "blockers": blockers,
        "warnings": warnings,
        "platform": inventory["platform"],
        "platform_capabilities": {
            "pc_control_mode": "full" if (is_windows() or is_macos()) else "window_focus_only",
            "supported_pc_operations": (
                ["inspect", "focus", "click", "type", "hotkey", "lock"]
                if (is_windows() or is_macos())
                else ["list_windows", "focus"]
            ),
        },
        "coedit_root": inventory["coedit_root"],
        "skills_count": len(skills),
        "skills": skills,
        "projects_count": projects_info.get("count", 0),
        "runtimes": inventory["runtimes"],
        "apps": inventory["apps"],
        "os_permissions": os_permissions,
        "rea": rea_info,
        "browser": browser_caps,
        "genai": {
            "gemini_api_key_configured": gemini_key_set,
            "google_genai_installed": genai_sdk_ok,
        },
        "consent_grants": sorted((consent.get("grants") or {}).keys()),
        "ui_lock": get_ui_lock(),
    }
    state_file = save_preflight_state(report)
    report["preflight_file"] = str(state_file)
    return report


@mcp.tool()
def discover_installed_apps() -> dict[str, Any]:
    """Scan Windows, macOS, or Linux for installed creative software and runtimes."""
    return discover_all_creative_apps()


@mcp.tool()
def inspect_browser_capabilities() -> dict[str, Any]:
    """Detect browser MCP tools & plugins (OpenCode browse, Antigravity chrome-devtools, Playwright CLI)."""
    return detect_browser_capabilities()


@mcp.tool()
def check_task_requirements(capabilities: list[str]) -> dict[str, Any]:
    """Check which apps and tools are ready vs missing for a specific creative task."""
    inv = discover_all_creative_apps()
    runtimes = inv["runtimes"]
    apps = inv["apps"]

    win = is_windows()
    mac = is_macos()

    def hint(win_cmd: str, mac_cmd: str, note: str = "") -> str:
        base = win_cmd if win else (mac_cmd if mac else note or win_cmd)
        return f"{base} ({note})" if note and base != note else base

    def _browser_ready() -> bool:
        caps = detect_browser_capabilities()
        return bool(
            caps["opencode_browse"]["ready"]
            or caps["antigravity_chrome_devtools"]["ready"]
            or caps["playwright"]["ready"]
        )

    def _has_gemini_sdk() -> tuple[bool, bool]:
        return bool(resolve_coedit_secret("GEMINI_API_KEY")), safe_has_module("google.genai")

    # Lazy builders avoid running `rea doctor` or browser detection unless explicitly requested.
    requirements_builders: dict[str, Any] = {
        "shortform_9x16": lambda: {
            "label": "Short-Form 9:16 Video Editing (FFmpeg)",
            "ready": bool(apps["ffmpeg_media"]["installed"]),
            "install_hint": hint("winget install Gyan.FFmpeg", "brew install ffmpeg"),
        },
        "captions": lambda: {
            "label": "Offline Auto-Captions (faster-whisper + FFmpeg)",
            "ready": bool(runtimes.get("faster_whisper")) and bool(apps["ffmpeg_media"]["installed"]),
            "install_hint": "uv sync --extra captions (and FFmpeg installed)",
        },
        "image_design": lambda: {
            "label": "Image / Thumbnail / Poster Design (Pillow + FFmpeg)",
            "ready": bool(apps["ffmpeg_media"]["installed"]),
            "install_hint": "Pillow built-in via coedit-media; install FFmpeg for composite video exports",
        },
        "blender_3d": lambda: {
            "label": "Blender 3D Studio",
            "ready": bool(apps["blender"]["installed"]),
            "install_hint": hint("winget install BlenderFoundation.Blender", "brew install --cask blender"),
        },
        "remotion_motion": lambda: {
            "label": "Remotion Motion Graphics (Node.js 20+)",
            "ready": bool(runtimes.get("node")),
            "install_hint": hint("winget install OpenJS.NodeJS.LTS", "brew install node"),
        },
        "capcut_sync": lambda: {
            "label": "CapCut Desktop (Draft JSON + Synced UI)",
            "ready": bool(apps["capcut"]["installed"]),
            "install_hint": "Install CapCut Desktop from capcut.com and open it once to create the drafts folder.",
        },
        "photoshop": lambda: {
            "label": "Adobe Photoshop",
            "ready": bool(apps["photoshop"]["installed"]),
            "install_hint": "Install Adobe Photoshop via Creative Cloud.",
        },
        "after_effects": lambda: {
            "label": "Adobe After Effects",
            "ready": bool(apps["after_effects"]["installed"]),
            "install_hint": "Install Adobe After Effects via Creative Cloud.",
        },
        "premiere_pro": lambda: {
            "label": "Adobe Premiere Pro",
            "ready": bool(apps["premiere_pro"]["installed"]),
            "install_hint": "Install Adobe Premiere Pro via Creative Cloud.",
        },
        "illustrator": lambda: {
            "label": "Adobe Illustrator",
            "ready": bool(apps["illustrator"]["installed"]),
            "install_hint": "Install Adobe Illustrator via Creative Cloud.",
        },
        "davinci_resolve": lambda: {
            "label": "DaVinci Resolve",
            "ready": bool(apps["davinci_resolve"]["installed"]),
            "install_hint": "Install DaVinci Resolve and enable External Scripting in Preferences.",
        },
        "rea_inspect": lambda: {
            "label": "REA CLI Health (rea-agents)",
            "ready": bool(_check_rea_status(runtimes.get("rea")).get("ready")),
            "install_hint": "Run `rea doctor --client antigravity --json`; config readiness alone does not prove active MCP host attachment.",
        },
        "pc_control": lambda: {
            "label": "Desktop UI Control (OS Accessibility / UIA)",
            "ready": is_windows() or is_macos(),
            "platform_supported": is_windows() or is_macos(),
            "requires_consent": True,
            "requires_accessibility_permission": is_macos(),
            "supported_operations": (
                ["inspect", "focus", "click", "type", "hotkey", "lock"]
                if is_windows() or is_macos()
                else ["list_windows", "focus"]
            ),
            "install_hint": (
                "Linux UI editing actions are not implemented; use a connected REA tool or another supported controller."
                if is_linux()
                else "Requires user consent via record_user_consent and OS Accessibility permission on macOS."
            ),
        },
        "ui_design": lambda: {
            "label": "UI & Graphic Design (HTML/SVG/Pillow + Figma/Adobe)",
            "ready": True,
            "install_hint": "Built-in with CoEdit design skills, Pillow, and Illustrator SVG; run `uv sync --extra motion` for Chromium PNG rendering.",
        },
        "launch_motion": lambda: {
            "label": "Launch Films & Motion Graphics (HTML Springs / Remotion)",
            "ready": bool(apps["ffmpeg_media"]["installed"]),
            "install_hint": "Requires FFmpeg plus `uv sync --extra motion` (Playwright Chromium) or `npm install` in `templates/remotion-studio/`.",
        },
        "genai_image": lambda: {
            "label": "Gemini Image Generation (NanoBanana Pro)",
            "ready": all(_has_gemini_sdk()),
            "install_hint": "Set GEMINI_API_KEY in CoEdit Studio Settings or `.coedit/secrets.env` (optional; HTML/Pillow fallback works free offline).",
        },
        "genai_video": lambda: {
            "label": "Gemini Video Generation (Veo / Omni Flash)",
            "ready": all(_has_gemini_sdk()),
            "install_hint": "Set GEMINI_API_KEY in CoEdit Studio Settings or `.coedit/secrets.env` (optional; local motion/FFmpeg fallback works free offline).",
        },
        "genai_voice": lambda: {
            "label": "Gemini Voiceover / TTS",
            "ready": all(_has_gemini_sdk()),
            "install_hint": "Set GEMINI_API_KEY in CoEdit Studio Settings or `.coedit/secrets.env`.",
        },
        "browser_control": lambda: {
            "label": "Adaptive Browser Control (Chrome CDP / OpenCode browse / Playwright)",
            "ready": _browser_ready(),
            "install_hint": "Enable `chrome-devtools` MCP, OpenCode `browse`, or Chrome CDP (`browser_session_action`).",
        },
        "roblox_studio": lambda: {
            "label": "Roblox Studio (Built-in StudioMCP + R6/R15 Export)",
            "ready": bool((apps.get("roblox_studio") or {}).get("installed")),
            "builtin_mcp": (apps.get("roblox_studio") or {}).get("builtin_mcp"),
            "community_mcp": (apps.get("roblox_studio") or {}).get("community_mcp"),
            "install_hint": "Install Roblox Studio (`brew install --cask robloxstudio` on macOS) and enable Built-in Studio MCP in Assistant settings.",
        },
        "roblox_player": lambda: {
            "label": "Roblox Player (Gameplay Capture)",
            "ready": bool((apps.get("roblox_player") or {}).get("installed")),
            "install_hint": "Install Roblox (`brew install --cask roblox` on macOS) for standalone gameplay recording.",
        },
        "stickman_studio": lambda: {
            "label": "3D Stickman Story & Rig Engine (Stick Man + HTML/Three.js + Blender)",
            "ready": bool((apps.get("stick_man") or {}).get("installed") or apps["ffmpeg_media"]["installed"]),
            "native_app": bool((apps.get("stick_man") or {}).get("installed")),
            "install_hint": "Uses Stick Man (`~/.coedit/tools/bin/stick-man --mcp`), Three.js/SVG Playwright frames, and Blender 3D staging.",
        },
        "explainer_video": lambda: {
            "label": "YouTube 3D & Explainer Engine (Three.js/Canvas + FFmpeg)",
            "ready": bool(runtimes.get("node")) and (get_coedit_root() / ".agents" / "skills" / "explainer-video" / "core" / "mcp" / "server.mjs").is_file(),
            "install_hint": "Requires Node.js and the bundled `.agents/skills/explainer-video` runtime.",
        },
    }

    ready_items: list[dict[str, Any]] = []
    missing_items: list[dict[str, Any]] = []
    for cap in capabilities:
        key = cap.strip().lower()
        builder = requirements_builders.get(key)
        if not builder:
            missing_items.append({
                "capability": key,
                "label": f"Custom app '{key}'",
                "ready": False,
                "install_hint": "Run probe_app_surface + scaffold_and_register_mcp to build a connector.",
            })
            continue
        spec = builder()
        item = {"capability": key, **spec}
        if spec["ready"]:
            ready_items.append(item)
        else:
            missing_items.append(item)

    return {
        "all_ready": len(missing_items) == 0,
        "ready": ready_items,
        "missing": missing_items,
    }


@mcp.tool()
def init_creative_project(slug: str, user_prompt: str = "") -> dict[str, Any]:
    """Initialize structured project folder (inputs, working, preview, outputs) and state tracker."""
    return init_project(slug=slug, user_prompt=user_prompt)


@mcp.tool()
def save_creative_brief(
    slug: str,
    plain_english_brief: dict[str, Any],
    technical_spec: dict[str, Any],
    required_capabilities: list[str],
    approved: bool = False,
) -> dict[str, Any]:
    """Save the user-facing Creative Brief, silent technical spec, and run required-apps check."""
    snap = save_brief(
        slug=slug,
        plain_english_brief=plain_english_brief,
        technical_spec=technical_spec,
        required_capabilities=required_capabilities,
        approved=approved,
    )
    snap["task_requirements"] = check_task_requirements(required_capabilities)
    return snap


@mcp.tool()
def update_project_checkpoint(
    slug: str,
    checkpoint: str,
    approved: bool = True,
    artifact_paths: list[str] | None = None,
    notes: str = "",
) -> dict[str, Any]:
    """Advance project checkpoint: brief_approved | midway_preview | final_render | qa_verified."""
    return update_checkpoint(
        slug=slug,
        checkpoint=checkpoint,
        approved=approved,
        artifact_paths=artifact_paths,
        notes=notes,
    )


@mcp.tool()
def reset_project_for_revision(
    slug: str,
    scope: str = "edit_only",
    reason: str = "",
    archive_previous: bool = True,
) -> dict[str, Any]:
    """Archive/clear rejected working/preview/outputs (preserving inputs/) and rewind project to re-script or remake."""
    return store_reset_project_for_revision(
        slug=slug,
        scope=scope,
        reason=reason,
        archive_previous=archive_previous,
    )


@mcp.tool()
def get_project_state(slug: str) -> dict[str, Any]:
    """Return full creative project state, phase, and files under inputs/working/preview/outputs."""
    return get_project_snapshot(slug)


@mcp.tool()
def list_creative_projects() -> dict[str, Any]:
    """List all creative projects under projects/ sorted by most recent activity."""
    return list_projects()


def _discover_app_data_dirs(app_stem: str) -> list[str]:
    clean = app_stem.strip()
    if not clean:
        return []
    candidates: list[Path] = []
    if is_macos():
        candidates = [
            Path.home() / "Library" / "Application Support" / clean,
            Path.home() / "Movies" / clean,
        ]
    elif is_windows():
        candidates = [
            Path(os.path.expandvars(r"%APPDATA%")) / clean,
            Path(os.path.expandvars(r"%LOCALAPPDATA%")) / clean,
        ]
    else:
        candidates = [
            Path.home() / ".config" / clean.lower(),
            Path.home() / ".local" / "share" / clean.lower(),
        ]
    return [str(p) for p in candidates if p.exists()]


@mcp.tool()
def probe_app_surface(app_name_or_path: str) -> dict[str, Any]:
    """Legally inspect any installed app's automation surfaces (CLI, Electron ASAR, plist, UIA/AX, REA)."""
    raw = app_name_or_path.strip()
    if not raw:
        return {"ok": False, "error": "app_name_or_path_required"}

    p = Path(os.path.expandvars(os.path.expanduser(raw)))
    resolved: Path | None = p if p.exists() else None
    if resolved is None:
        compact = raw.replace(" ", "")
        hit = find_executable([raw, compact, f"{raw}.exe", f"{compact}.exe"], [
            f"/Applications/{raw}.app",
            f"/Applications/{raw.title()}.app",
            f"/Applications/{compact}.app",
            f"/Applications/*{raw}*.app",
            f"/Applications/*{compact}*.app",
            f"~/Applications/*{raw}*.app",
            f"~/Applications/*{compact}*.app",
            f"~/.coedit/tools/apps/{raw}.app",
            f"~/.coedit/tools/apps/*{raw}*.app",
            f"~/.coedit/tools/apps/*{compact}*.app",
            f"~/.coedit/tools/bin/{raw}",
            f"~/.coedit/tools/bin/{compact}",
            rf"%ProgramFiles%\{raw}\{raw}.exe",
            rf"%ProgramFiles%\{raw}*\*.exe",
            rf"%LOCALAPPDATA%\{raw}\{raw}.exe",
            rf"%LOCALAPPDATA%\Programs\{raw}\*.exe",
            rf"%LOCALAPPDATA%\Roblox\Versions\*\{compact}Beta.exe",
        ])
        if hit:
            resolved = Path(hit)

    if resolved is None:
        return {"ok": False, "error": "app_not_found", "query": app_name_or_path}

    surfaces: list[str] = []
    details: dict[str, Any] = {"resolved_path": str(resolved)}
    rea_bin = find_executable(["rea", "rea.cmd"])
    app_stem = resolved.stem if resolved.name.endswith(".app") else resolved.stem

    # 1. Electron ASAR detection across macOS .app and Windows/Linux install trees
    asar_candidates = [
        resolved / "Contents" / "Resources" / "app.asar",
        resolved / "resources" / "app.asar",
        resolved.parent / "resources" / "app.asar",
    ]
    asar_hit = next((a for a in asar_candidates if a.exists()), None)
    if asar_hit:
        surfaces.append("electron_asar")
        details["asar_path"] = str(asar_hit)
        details["rea_recommendation"] = f'rea analyze-javascript-application "{asar_hit}" --detail summary --json'

    # 2. macOS .app Info.plist detection via REA (and stdlib plistlib fallback)
    plist_path = resolved / "Contents" / "Info.plist"
    if is_macos() and plist_path.exists():
        surfaces.append("macos_bundle_plist")
        loaded_plist = False
        if rea_bin:
            try:
                pr = subprocess.run(
                    [rea_bin, "inspect-plist", str(plist_path), "--json"],
                    capture_output=True, text=True, timeout=15,
                )
                if pr.returncode == 0 and pr.stdout.strip():
                    parsed = json.loads(pr.stdout)
                    bundle = (parsed.get("normalized_result") or {}).get("bundle") or {}
                    val = (parsed.get("normalized_result") or {}).get("value") or {}
                    details["macos_bundle"] = bundle
                    if val.get("CFBundleURLTypes"):
                        surfaces.append("url_scheme_ipc")
                        details["url_schemes"] = val.get("CFBundleURLTypes")
                    loaded_plist = True
            except Exception:
                pass
        if not loaded_plist:
            try:
                with plist_path.open("rb") as pf:
                    pdata = plistlib.load(pf)
                details["macos_bundle"] = {
                    "bundle_id": pdata.get("CFBundleIdentifier"),
                    "executable": pdata.get("CFBundleExecutable"),
                    "version": pdata.get("CFBundleShortVersionString"),
                }
                if pdata.get("CFBundleURLTypes"):
                    surfaces.append("url_scheme_ipc")
                    details["url_schemes"] = pdata.get("CFBundleURLTypes")
            except Exception:
                pass

    # 3. Local app data / config / database dirs
    data_dirs = _discover_app_data_dirs(app_stem)
    if data_dirs:
        surfaces.append("local_app_data_dir")
        details["app_data_dirs"] = data_dirs

    # 4. Cross-platform CLI --help check on non-.app executables (skip packaged GUI/Electron binaries)
    is_inside_app_bundle = ".app/" in str(resolved).replace("\\", "/") or resolved.suffix.lower() == ".app"
    is_desktop_gui_electron = bool(asar_hit and is_windows())
    if resolved.is_file() and not is_inside_app_bundle:
        surfaces.append("cli_executable")
        if not is_desktop_gui_electron:
            try:
                hr = subprocess.run([str(resolved), "--help"], capture_output=True, text=True, timeout=4)
                out = (hr.stdout or hr.stderr)[:800].strip()
                if out:
                    surfaces.append("cli_help_flags")
                    details["cli_help_preview"] = out
            except Exception:
                pass

    # 5. Built-in MCP server discovery & Accessibility/UIA fallback
    builtin_mcp_bin = next(
        (
            c
            for c in (
                resolved / "Contents" / "MacOS" / "StudioMCP",
                resolved.parent / "StudioMCP.exe",
            )
            if c.is_file()
        ),
        None,
    )
    stickman_cli_bin = resolved / "Contents" / "MacOS" / "stick-man"
    if builtin_mcp_bin:
        surfaces.append("builtin_mcp_server")
        details["builtin_mcp_command"] = str(builtin_mcp_bin)
    elif stickman_cli_bin.is_file():
        surfaces.append("builtin_mcp_server")
        details["builtin_mcp_command"] = f"{stickman_cli_bin} --mcp"
    elif "cli_help_flags" in surfaces and "--mcp" in str(details.get("cli_help_preview", "")):
        surfaces.append("builtin_mcp_server")
        details["builtin_mcp_command"] = f"{resolved} --mcp"

    surfaces.append("windows_uia_automation" if is_windows() else ("macos_ax_rea_ui" if is_macos() else "linux_atspi"))
    rea_commands = [f'rea inspect-artifact "{resolved}" --json']
    if data_dirs:
        rea_commands.append(f'rea inspect-desktop-application "{data_dirs[0]}" --json')
    details["rea_commands"] = rea_commands

    recommended_tier = (
        "Tier 1 (CLI / Built-in MCP Bridge)"
        if ("cli_help_flags" in surfaces or "builtin_mcp_server" in surfaces)
        else (
            "Tier 2 (Electron/Config/Scheme + UI Sync)"
            if ("electron_asar" in surfaces or "url_scheme_ipc" in surfaces or "local_app_data_dir" in surfaces)
            else "Tier 3 (Consented UI Automation + Vision QA)"
        )
    )
    slug = sanitize_server_slug(raw)
    is_chrome_family = any(k in slug for k in ("chrome", "chromium", "brave", "edge", "arc", "browser"))
    fast_load_strategy = (
        "cli_direct" if "cli_help_flags" in surfaces
        else ("cdp_set_file_input" if is_chrome_family
              else ("url_scheme_or_open" if "url_scheme_ipc" in surfaces
                    else "os_open_file"))
    )
    official_mcp_hints = {
        "blender": "CoEdit bundled coedit-blender (live addon + headless bpy)",
        "capcut": "CoEdit bundled coedit-capcut (draft JSON + fast UI macro)",
        "davinci_resolve": "CoEdit bundled coedit-resolve (DaVinci Python API)",
        "google_chrome": "Antigravity chrome-devtools MCP + CoEdit browser_session_action (CDP setFileInputFiles)",
        "chrome": "Antigravity chrome-devtools MCP + CoEdit browser_session_action (CDP setFileInputFiles)",
        "robloxstudio": "CoEdit coedit-roblox-content + REA cached surface + official Roblox Studio MCP when enabled",
        "figma": "chrome-devtools MCP (Figma Web) + REA cached Desktop surface",
    }
    norm_lookup = slug.replace("-", "_")
    official_hint = official_mcp_hints.get(norm_lookup) or (
        "Antigravity chrome-devtools / OpenCode browse + browser_session_action" if is_chrome_family else None
    )

    result: dict[str, Any] = {
        "ok": True,
        "app": raw,
        "slug": slug,
        "surfaces": surfaces,
        "recommended_tier": recommended_tier,
        "fast_load_strategy": fast_load_strategy,
        **({"official_mcp_hint": official_hint} if official_hint else {}),
        "rea_available": bool(rea_bin),
        "details": details,
        "probed_at_ms": int(time.time() * 1000),
        "next_step": "Gather REA evidence for any schemas/CLI flags/UI labels, then call scaffold_and_register_mcp.",
    }

    # Cache verified surface map under .coedit/app_surfaces/<slug>.json for reuse across turns/custom MCPs.
    try:
        root = get_coedit_root()
        coedit_dir = root / ".coedit"
        surf_dir = coedit_dir / "app_surfaces"
        if not coedit_dir.is_symlink() and not surf_dir.is_symlink():
            surf_dir.mkdir(parents=True, exist_ok=True)
            surf_file = (surf_dir / f"{slug}.json").resolve()
            if surf_file.parent == surf_dir.resolve() and not surf_file.is_symlink():
                tmp_file = surf_dir / f".{slug}.{os.getpid()}.tmp"
                tmp_file.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
                tmp_file.replace(surf_file)
                result["surface_cache_path"] = str(surf_file)
    except Exception:
        pass

    return result


@mcp.tool()
def get_consent_status() -> dict[str, Any]:
    """Return all recorded desktop/app control consent grants in .coedit/consent.json."""
    return get_consent_ledger()


@mcp.tool()
def record_user_consent(
    app_name: str,
    granted: bool,
    scope: str = "ui-and-bridge",
    note: str = "",
) -> dict[str, Any]:
    """Record explicit human user agreement before controlling an app, editing drafts, or installing bridges.

    Agents cannot self-grant consent: revocations are applied immediately, while new grants must be
    approved by the live desktop UI (or submitted with its trusted approval secret).
    """
    key = app_name.strip().lower()
    if not key:
        return {"ok": False, "error": "app_name_required"}
    if not granted:
        return set_user_consent(app_name=key, granted=False, scope=scope, note=note)
    ctx = resolve_ui_approval_context()
    if not ctx.get("ui_verified"):
        pending = request_user_consent(app_name=key, scope=scope, note=note)
        return {
            "ok": False,
            "error": "user_approval_required",
            "status": "pending_user_approval",
            "pending_request": pending.get("request") if isinstance(pending, dict) else None,
            "app_name": key,
            "message": (
                f"Consent for '{key}' cannot be self-granted by an agent. Ask the user to toggle permission "
                "for this app in CoEdit Studio UI (or approve it through the trusted desktop session)."
            ),
        }
    return set_user_consent(app_name=key, granted=True, scope=scope, note=note)


@mcp.tool()
def install_official_bridge(app_name: str) -> dict[str, Any]:
    """Install an official CoEdit user-space plugin/bridge (e.g., Blender live socket addon) with backup."""
    key = app_name.strip().lower()
    if not has_user_consent(key):
        return {
            "ok": False,
            "error": "consent_required",
            "message": f"Explicit user consent is required before installing bridge for '{key}'. Ask the user and call record_user_consent first.",
        }
    cinfo = inspect_user_consent(key, required_scope="bridge")
    if cinfo.get("matched_key") and not cinfo.get("granted"):
        return {
            "ok": False,
            "error": "insufficient_consent_scope",
            "required_scope": "bridge",
            "message": f"Grant scope '{cinfo.get('scope')}' for '{key}' does not authorize bridge installation.",
        }

    root = get_coedit_root()
    if key == "blender":
        info = find_blender_paths()
        src = root / "mcp-servers" / "coedit_blender" / "addons" / "coedit_blender_bridge.py"
        if not src.exists():
            return {"ok": False, "error": "missing_addon_source", "path": str(src)}
        targets = info.get("addons_dirs") or []
        if not targets:
            return {
                "ok": False,
                "error": "blender_config_dir_not_found",
                "message": "Open Blender once so it initializes its user preferences/addons directory, or run Blender headless directly via coedit-blender.",
            }
        installed_to: list[str] = []
        for d in targets:
            addon_dir = Path(d)
            addon_dir.mkdir(parents=True, exist_ok=True)
            dest = addon_dir / "coedit_blender_bridge.py"
            if dest.exists():
                backup = addon_dir / f"coedit_blender_bridge.py.bak-{int(time.time())}"
                shutil.copy2(dest, backup)
            shutil.copy2(src, dest)
            installed_to.append(str(dest))
        _, token_path = get_or_create_blender_bridge_token()
        return {
            "ok": True,
            "app": "blender",
            "installed_paths": installed_to,
            "bridge_auth_token_path": str(token_path),
            "next_step": "In Blender: Edit > Preferences > Add-ons > enable 'CoEdit Blender Bridge' (auth token stored in 0600 file; set COEDIT_BLENDER_ALLOW_RAW_EXEC=1 only if raw exec_bpy is desired).",
        }

    return {
        "ok": False,
        "error": "unsupported_bridge",
        "message": f"No built-in addon package exists for '{app_name}'. Use coedit-mcp-factory + scaffold_and_register_mcp instead.",
    }


@mcp.tool()
def scaffold_and_register_mcp(
    app_name: str,
    executable_name: str = "",
    register_everywhere: bool = False,
    include_ui_sync: bool = True,
    runtime: str = "python",
) -> dict[str, Any]:
    """Generate a Python or Node MCPServer from template, run its stdio handshake test, and optionally register across agents."""
    if not app_name.strip():
        return {"ok": False, "error": "app_name_required"}
    rt = runtime.strip().lower()
    if rt not in {"python", "node"}:
        return {"ok": False, "error": "unsupported_runtime", "runtime": runtime, "supported": ["python", "node"]}

    root = get_coedit_root()
    slug = sanitize_server_slug(app_name)
    mod_name = f"{slug.replace('-', '_')}_mcp"

    # Consent must be established BEFORE any backup, file write, handshake test, or registration.
    if not (
        has_user_consent(slug, allow_all_desktop_fallback=False, required_scope="mcp-factory")
        or has_user_consent("mcp-factory", allow_all_desktop_fallback=False, required_scope="mcp-factory")
    ):
        return {
            "ok": False,
            "error": "consent_required",
            "message": (
                f"Explicit user consent for '{slug}' (or 'mcp-factory') is required before scaffolding "
                "or registering a custom MCP server."
            ),
        }

    custom_root = (root / "mcp-servers" / "custom").resolve()
    target_dir = (custom_root / mod_name).resolve()
    if target_dir == custom_root or not target_dir.is_relative_to(custom_root):
        return {"ok": False, "error": "invalid_scaffold_target"}

    # Backup pre-existing scaffold before overwriting
    if target_dir.exists() and any(target_dir.iterdir()):
        backup_dir = root / ".coedit" / "backups" / "custom_mcp" / f"{mod_name}.{int(time.time())}"
        shutil.copytree(target_dir, backup_dir)
        prune_backup_entries(backup_dir.parent, max_keep=15, prefix=f"{mod_name}.")
    target_dir.mkdir(parents=True, exist_ok=True)

    tmpl_dir = root / "mcp-servers" / "templates"
    app_title = app_name.strip().title()
    exe = executable_name.strip() or slug

    def _py_literal(value: str) -> str:
        return json.dumps(str(value))

    def _js_literal(value: str) -> str:
        return json.dumps(str(value))

    def _text_escape(value: str) -> str:
        # Inner string content safe for both normal and triple-quoted string literals.
        return json.dumps(str(value))[1:-1]

    if rt == "python":
        server_tmpl = (tmpl_dir / "python_fastmcp_server.py.tmpl").read_text(encoding="utf-8")
        test_tmpl = (tmpl_dir / "test_mcp_server.py.tmpl").read_text(encoding="utf-8")
        ui_imports = UI_SYNC_IMPORT_BLOCK if include_ui_sync else ""
        ui_tool = UI_SYNC_TOOL_BLOCK if include_ui_sync else ""

        server_code = (
            server_tmpl
            .replace("__UI_SYNC_IMPORTS__", ui_imports)
            .replace("__UI_SYNC_TOOL__", ui_tool)
            .replace("__SERVER_TITLE__", f"coedit-{slug}")
            .replace("__APP_SLUG__", slug)
            .replace("__APP_TITLE_LITERAL__", _py_literal(app_title))
            .replace("__APP_EXE_LITERAL__", _py_literal(exe))
            .replace("__APP_TITLE_TEXT__", _text_escape(app_title))
        )
        test_code = test_tmpl.replace("__MODULE_NAME__", mod_name)

        (target_dir / "__init__.py").write_text(f'"""Generated CoEdit MCP server for {_text_escape(app_title)}."""\n', encoding="utf-8")
        (target_dir / "server.py").write_text(server_code, encoding="utf-8")
        (target_dir / "__main__.py").write_text("from .server import main\n\nif __name__ == '__main__':\n    main()\n", encoding="utf-8")
        test_path = target_dir / f"test_{mod_name}.py"
        test_path.write_text(test_code, encoding="utf-8")
        has_pytest = importlib.util.find_spec("pytest") is not None
        test_cmd = [sys.executable, "-m", "pytest", str(test_path)] if has_pytest else [sys.executable, str(test_path)]
        entry_arg = mod_name
    else:
        server_tmpl = (tmpl_dir / "node_mcp_server.mjs.tmpl").read_text(encoding="utf-8")
        test_tmpl = (tmpl_dir / "test_node_mcp_server.mjs.tmpl").read_text(encoding="utf-8")
        server_code = (
            server_tmpl
            .replace("__SERVER_TITLE__", f"coedit-{slug}")
            .replace("__APP_SLUG__", slug)
            .replace("__APP_TITLE_LITERAL__", _js_literal(app_title))
            .replace("__APP_EXE_LITERAL__", _js_literal(exe))
            .replace("__APP_TITLE_TEXT__", _text_escape(app_title))
        )
        test_code = test_tmpl.replace("__MODULE_NAME__", mod_name)
        (target_dir / "server.mjs").write_text(server_code, encoding="utf-8")
        test_path = target_dir / f"test_{mod_name}.mjs"
        test_path.write_text(test_code, encoding="utf-8")
        node_bin = find_executable(["node", "node.exe"]) or "node"
        test_cmd = [node_bin, "--test", str(test_path)]
        entry_arg = f"custom/{mod_name}/server.mjs"

    bundle_mcp_dir = str(Path(__file__).resolve().parents[1])
    env = dict(os.environ)
    env["COEDIT_ROOT"] = str(root)
    py_paths = [
        str(root / "mcp-servers"),
        str(root / "mcp-servers" / "custom"),
        bundle_mcp_dir,
        env.get("PYTHONPATH", ""),
    ]
    env["PYTHONPATH"] = os.pathsep.join(dict.fromkeys(p for p in py_paths if p))

    try:
        test_res = subprocess.run(
            test_cmd,
            cwd=str(root),
            env=env,
            capture_output=True, text=True, timeout=30,
        )
        passed = test_res.returncode == 0
        test_out = (test_res.stdout + "\n" + test_res.stderr).strip()
    except Exception as exc:
        passed = False
        test_out = str(exc)

    registration: dict[str, Any] | None = None
    if passed and register_everywhere:
        if not (
            has_user_consent(slug, allow_all_desktop_fallback=False, required_scope="mcp-factory")
            or has_user_consent("mcp-factory", allow_all_desktop_fallback=False, required_scope="mcp-factory")
        ):
            return {
                "ok": False,
                "runtime": rt,
                "module_name": mod_name,
                "scaffolded_dir": str(target_dir),
                "handshake_passed": True,
                "error": "consent_required_to_register",
                "message": f"MCP server scaffolded and passed handshake test, but user consent for '{slug}' or 'mcp-factory' is required before registering.",
            }
        registration = register_custom_mcp_everywhere(slug, entry_arg, runtime=rt)

    return {
        "ok": passed and (registration is None or registration.get("ok", True)),
        "runtime": rt,
        "module_name": mod_name,
        "entrypoint": entry_arg,
        "scaffolded_dir": str(target_dir),
        "handshake_passed": passed,
        "include_ui_sync": include_ui_sync if rt == "python" else False,
        "test_output": test_out,
        "registration": registration,
    }


@mcp.tool()
def inspect_capability_catalog(query: str = "") -> dict[str, Any]:
    """List bundled skills, recommended external packs, installed capabilities, and CoEdit-managed runtime versions."""
    root = get_coedit_root()
    cat_file = root / "skills" / "external-catalog.json"
    external: list[dict[str, Any]] = []
    if cat_file.is_file():
        try:
            raw = json.loads(cat_file.read_text(encoding="utf-8"))
            external = list(raw.get("recommended_external") or [])
        except Exception:
            external = []

    q = query.strip().lower()
    if q:
        external = [
            it for it in external
            if q in str(it.get("package", "")).lower() or q in str(it.get("category", "")).lower()
        ]

    tools_dir = Path(os.environ.get("COEDIT_TOOLS_DIR", "")).expanduser() if os.environ.get("COEDIT_TOOLS_DIR") else (Path.home() / ".coedit" / "tools")
    versions_file = tools_dir / "versions.json"
    managed_tools = {}
    if versions_file.is_file():
        try:
            managed_tools = json.loads(versions_file.read_text(encoding="utf-8")).get("tools", {})
        except Exception:
            managed_tools = {}

    cap_state = store_list_capability_requests()
    return {
        "ok": True,
        "bundled_skills": _list_repo_skills(),
        "recommended_external": external,
        "installed_capabilities": cap_state["installed"],
        "pending_requests": [r for r in cap_state["requests"] if r.get("status") == "pending"],
        "managed_tools": managed_tools,
    }


@mcp.tool()
def request_capability_install(
    kind: str,
    name: str,
    source: str,
    reason: str,
    destination: str = "",
    license_note: str = "",
    origin_slug: str = "",
) -> dict[str, Any]:
    """Request user confirmation to install an external skill, npm/npx CLI tool, plugin, or managed runtime."""
    created = create_capability_request(
        kind=kind,
        name=name,
        source=source,
        reason=reason,
        destination=destination,
        license_note=license_note,
        origin_slug=origin_slug,
    )
    if not created.get("ok"):
        return created
    req = created["request"]
    return {
        "ok": True,
        "status": "pending_user_approval",
        "request_id": req["id"],
        "request": req,
        "message": (
            f"Recorded install approval request '{req['id']}' for {req['kind']} '{req['name']}' "
            f"(trust tier: {req['trust_tier']}). Ask the user to approve & trust it in CoEdit Studio UI "
            "or confirm before installation proceeds."
        ),
    }


@mcp.tool()
def list_capability_requests() -> dict[str, Any]:
    """Inspect pending, approved, denied, and installed external capabilities in this workspace."""
    state = store_list_capability_requests()
    return {"ok": True, **state}


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
