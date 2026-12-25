"""Cross-platform path resolution and creative app discovery (Windows, macOS, Linux)."""

from __future__ import annotations

import glob
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

_DISCOVERY_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_DISCOVERY_TTL_SEC = 300.0
_HW_ENCODER_LOCK = threading.Lock()
_HW_ENCODER_CACHE: dict[str, str] = {}


def invalidate_discovery_cache() -> None:
    """Clear in-memory creative app discovery cache."""
    _DISCOVERY_CACHE.clear()


def safe_has_module(module_name: str) -> bool:
    """Safely check whether a Python module or dotted submodule can be resolved without raising."""
    try:
        return importlib.util.find_spec(module_name) is not None
    except (ImportError, ModuleNotFoundError, ValueError):
        return False


def get_coedit_root() -> Path:
    env_root = os.environ.get("COEDIT_ROOT")
    if env_root:
        return Path(env_root).resolve()
    return Path(__file__).resolve().parents[2]


def is_windows() -> bool:
    return sys.platform == "win32"


def is_macos() -> bool:
    return sys.platform == "darwin"


def is_linux() -> bool:
    return sys.platform.startswith("linux")


def prune_backup_entries(parent_dir: Path, max_keep: int = 20, prefix: str = "") -> int:
    """Keep only the newest `max_keep` backup files/directories matching `prefix` inside `parent_dir`."""
    if max_keep < 0 or not parent_dir.exists() or not parent_dir.is_dir():
        return 0
    entries: list[tuple[float, Path]] = []
    for entry in parent_dir.iterdir():
        if entry.name.startswith("."):
            continue
        if prefix and not entry.name.startswith(prefix):
            continue
        try:
            entries.append((entry.stat().st_mtime, entry))
        except OSError:
            continue
    if len(entries) <= max_keep:
        return 0
    entries.sort(key=lambda pair: pair[0], reverse=True)
    removed = 0
    for _, old in entries[max_keep:]:
        try:
            if old.is_dir():
                shutil.rmtree(old, ignore_errors=True)
            else:
                old.unlink(missing_ok=True)
            removed += 1
        except OSError:
            continue
    return removed


def safe_project_slug(slug: str) -> str:
    """Normalize a project slug to a single safe path component."""
    clean = "".join(ch if (ch.isalnum() or ch in "-_") else "-" for ch in str(slug or "").strip())
    return clean.strip("-_") or "untitled"


def safe_project_dir(slug: str) -> Path:
    """Return the canonical project directory, creating buckets only under symlink-safe containment."""
    clean = safe_project_slug(slug)
    coedit_root = get_coedit_root()
    real_root = coedit_root.resolve()
    projects_root = coedit_root / "projects"
    projects_root.mkdir(parents=True, exist_ok=True)
    if projects_root.is_symlink():
        raise ValueError("unsafe_projects_root_symlink")
    try:
        real_projects = projects_root.resolve()
    except OSError as exc:
        raise ValueError("unsafe_projects_root") from exc
    if real_projects != real_root / "projects":
        raise ValueError("projects_root_outside_workspace")
    root = real_projects / clean
    if root.is_symlink():
        raise ValueError("unsafe_project_symlink")
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise ValueError("unsafe_project_dir") from exc
    if root.resolve() != real_projects / clean:
        raise ValueError("project_dir_outside_workspace")
    for sub in ("inputs", "working", "preview", "outputs"):
        bucket = root / sub
        if bucket.is_symlink():
            raise ValueError("unsafe_project_bucket_symlink")
        bucket.mkdir(parents=True, exist_ok=True)
        if bucket.resolve() != root / sub:
            raise ValueError("project_bucket_outside_project")
    return root


def _expand_candidates(patterns: list[str]) -> list[str]:
    found: list[str] = []
    for pat in patterns:
        expanded = os.path.expandvars(os.path.expanduser(pat))
        if any(c in expanded for c in "*?[]"):
            found.extend(sorted(glob.glob(expanded), reverse=True))
        elif os.path.exists(expanded):
            found.append(expanded)
    return found


def _managed_tools_bin_dirs() -> list[Path]:
    tools_dir = os.environ.get("COEDIT_TOOLS_DIR") or ""
    root = Path(tools_dir).expanduser().resolve() if tools_dir.strip() else (Path.home() / ".coedit" / "tools")
    npm_bin = root / "npm-global" if is_windows() else root / "npm-global" / "bin"
    return [root / "bin", npm_bin]


def find_executable(names: list[str], extra_globs: list[str] | None = None) -> str | None:
    for tools_dir in _managed_tools_bin_dirs():
        if tools_dir.is_dir():
            for name in names:
                cand = tools_dir / name
                if cand.is_file():
                    return str(cand)
    for name in names:
        hit = shutil.which(name)
        if hit:
            return hit
    if extra_globs:
        for candidate in _expand_candidates(extra_globs):
            if os.path.isfile(candidate) or (is_macos() and candidate.endswith(".app")):
                return candidate
    return None


def find_capcut_paths() -> dict[str, Any]:
    if is_windows():
        exe = find_executable(
            ["CapCut.exe"],
            [
                r"%LOCALAPPDATA%\CapCut\Apps\CapCut.exe",
                r"%LOCALAPPDATA%\CapCut\Apps\*\CapCut.exe",
                r"%ProgramFiles%\CapCut\CapCut.exe",
            ],
        )
        draft_candidates = _expand_candidates([
            r"%LOCALAPPDATA%\CapCut\User Data\Projects\com.lveditor.draft",
            r"%USERPROFILE%\AppData\Local\CapCut\User Data\Projects\com.lveditor.draft",
        ])
    elif is_macos():
        exe = find_executable(
            [],
            ["/Applications/CapCut.app", "~/Applications/CapCut.app"],
        )
        draft_candidates = _expand_candidates([
            "~/Movies/CapCut/User Data/Projects/com.lveditor.draft",
            "~/Library/Containers/com.lemon.lvoverseas/Data/Movies/CapCut/User Data/Projects/com.lveditor.draft",
        ])
    else:
        exe = None
        draft_candidates = []

    draft_dir = draft_candidates[0] if draft_candidates else None
    return {
        "installed": bool(exe or draft_dir),
        "executable": exe,
        "draft_dir": draft_dir,
        "tier": "Tier 2/3 (Draft JSON + Synced UI Control)",
    }


def find_blender_paths() -> dict[str, Any]:
    if is_windows():
        exe = find_executable(
            ["blender", "blender.exe"],
            [
                r"%ProgramFiles%\Blender Foundation\Blender *\blender.exe",
                r"%LOCALAPPDATA%\Programs\Blender Foundation\Blender *\blender.exe",
            ],
        )
        addons_glob = _expand_candidates([r"%APPDATA%\Blender Foundation\Blender\*"])
    elif is_macos():
        exe = find_executable(
            ["blender"],
            [
                "/Applications/Blender.app/Contents/MacOS/Blender",
                "~/Applications/Blender.app/Contents/MacOS/Blender",
            ],
        )
        addons_glob = _expand_candidates(["~/Library/Application Support/Blender/*"])
    else:
        exe = find_executable(["blender"], ["/usr/bin/blender", "/usr/local/bin/blender"])
        addons_glob = _expand_candidates(["~/.config/blender/*"])

    addons_dirs = [str(Path(v) / "scripts" / "addons") for v in addons_glob]
    return {
        "installed": bool(exe),
        "executable": exe,
        "addons_dirs": addons_dirs,
        "tier": "Tier 1 (Live Bridge Addon + Headless bpy)",
    }


def find_resolve_paths() -> dict[str, Any]:
    if is_windows():
        exe = find_executable(
            ["Resolve.exe"],
            [r"%ProgramFiles%\Blackmagic Design\DaVinci Resolve\Resolve.exe"],
        )
        script_api = _expand_candidates([
            r"%PROGRAMDATA%\Blackmagic Design\DaVinci Resolve\Support\Developer\Scripting\Modules",
        ])
    elif is_macos():
        exe = find_executable(
            [],
            ["/Applications/DaVinci Resolve/DaVinci Resolve.app"],
        )
        script_api = _expand_candidates([
            "/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting/Modules",
        ])
    else:
        exe = find_executable(["resolve"], ["/opt/resolve/bin/resolve"])
        script_api = _expand_candidates(["/opt/resolve/Developer/Scripting/Modules"])

    return {
        "installed": bool(exe),
        "executable": exe,
        "scripting_modules": script_api[0] if script_api else None,
        "tier": "Tier 1 (DaVinci Resolve Python API + UI Sync)",
    }


def find_roblox_paths() -> dict[str, Any]:
    studio_exe = find_executable(
        ["RobloxStudio", "RobloxStudioBeta.exe"],
        [
            "/Applications/RobloxStudio.app",
            "/Applications/Roblox Studio.app",
            "~/Applications/RobloxStudio.app",
            r"%LOCALAPPDATA%\Roblox\Versions\*\RobloxStudioBeta.exe",
        ],
    )
    player_exe = find_executable(
        ["RobloxPlayer", "RobloxPlayerBeta.exe"],
        [
            "/Applications/Roblox.app",
            "~/Applications/Roblox.app",
            r"%LOCALAPPDATA%\Roblox\Versions\*\RobloxPlayerBeta.exe",
        ],
    )
    builtin_mcp = None
    if studio_exe:
        cand = Path(studio_exe) / "Contents" / "MacOS" / "StudioMCP" if str(studio_exe).endswith(".app") else Path(studio_exe).with_name("StudioMCP.exe")
        if cand.is_file():
            builtin_mcp = str(cand)
    community_mcp = find_executable(["robloxstudio-mcp"])
    return {
        "studio": {
            "installed": bool(studio_exe),
            "executable": studio_exe,
            "builtin_mcp": builtin_mcp,
            "community_mcp": community_mcp,
            "tier": "Tier 1 (Built-in StudioMCP / robloxstudio-mcp + UI Sync)" if (builtin_mcp or community_mcp) else "Tier 2/3 (Studio Capture & UI Sync)",
        },
        "player": {
            "installed": bool(player_exe),
            "executable": player_exe,
            "tier": "Tier 2/3 (Player Launch & Gameplay Capture)",
        },
    }


def find_stickman_paths() -> dict[str, Any]:
    exe = find_executable(
        ["stick-man", "stick-man.exe"],
        [
            "~/.coedit/tools/apps/Stick Man.app/Contents/MacOS/stick-man",
            "~/.coedit/tools/apps/Stick Man.app",
            "/Applications/Stick Man.app/Contents/MacOS/stick-man",
            "/Applications/Stick Man.app",
        ],
    )
    return {
        "installed": bool(exe),
        "executable": exe,
        "mcp_supported": bool(exe),
        "tier": "Tier 1 (Stick Man MCP / CLI + GLB -> Blender)" if exe else "Tier 1 (HTML/SVG/Three.js + Blender)",
    }


def find_adobe_apps() -> dict[str, dict[str, Any]]:
    if is_windows():
        specs = {
            "photoshop": [r"%ProgramFiles%\Adobe\Adobe Photoshop *\Photoshop.exe"],
            "after_effects": [r"%ProgramFiles%\Adobe\Adobe After Effects *\Support Files\AfterFX.exe"],
            "premiere_pro": [r"%ProgramFiles%\Adobe\Adobe Premiere Pro *\Adobe Premiere Pro.exe"],
            "illustrator": [r"%ProgramFiles%\Adobe\Adobe Illustrator *\Support Files\Contents\Windows\Illustrator.exe"],
        }
        aerender = _expand_candidates([r"%ProgramFiles%\Adobe\Adobe After Effects *\Support Files\aerender.exe"])
    elif is_macos():
        specs = {
            "photoshop": ["/Applications/Adobe Photoshop */Adobe Photoshop *.app"],
            "after_effects": ["/Applications/Adobe After Effects */Adobe After Effects *.app"],
            "premiere_pro": ["/Applications/Adobe Premiere Pro */Adobe Premiere Pro *.app"],
            "illustrator": ["/Applications/Adobe Illustrator */Adobe Illustrator*.app"],
        }
        aerender = _expand_candidates(["/Applications/Adobe After Effects */aerender"])
    else:
        specs = {k: [] for k in ("photoshop", "after_effects", "premiere_pro", "illustrator")}
        aerender = []

    out: dict[str, dict[str, Any]] = {}
    for name, patterns in specs.items():
        hits = _expand_candidates(patterns)
        info: dict[str, Any] = {
            "installed": bool(hits),
            "executable": hits[0] if hits else None,
            "tier": "Tier 1/2 (ExtendScript .jsx + UI Sync)",
        }
        if name == "after_effects":
            info["aerender"] = aerender[0] if aerender else None
        out[name] = info
    return out


def _discovery_cache_key() -> str:
    parts = (
        str(get_coedit_root()),
        sys.executable,
        os.environ.get("PATH", ""),
        os.environ.get("COEDIT_TOOLS_DIR", ""),
        os.environ.get("HOME", ""),
    )
    return hashlib.sha256("\0".join(parts).encode("utf-8", errors="ignore")).hexdigest()[:24]


def get_os_permissions_summary() -> dict[str, Any]:
    """Check OS Accessibility, Screen Recording, and native AX helper readiness cleanly (<2ms)."""
    if is_macos():
        accessibility = False
        screen_recording = False
        try:
            import ctypes
            import ctypes.util

            app_srv_path = ctypes.util.find_library("ApplicationServices")
            cg_path = ctypes.util.find_library("CoreGraphics")
            if app_srv_path:
                app_srv = ctypes.CDLL(app_srv_path)
                app_srv.AXIsProcessTrusted.restype = ctypes.c_bool
                accessibility = bool(app_srv.AXIsProcessTrusted())
            if cg_path:
                cg = ctypes.CDLL(cg_path)
                cg.CGPreflightScreenCaptureAccess.restype = ctypes.c_bool
                screen_recording = bool(cg.CGPreflightScreenCaptureAccess())
        except Exception:
            pass
        ax_bin = Path.home() / ".coedit" / "tools" / "bin" / "coedit_ax"
        swiftc_ready = bool(find_executable(["swiftc"]) or Path("/usr/bin/swiftc").is_file())
        return {
            "ok": True,
            "platform": "darwin",
            "accessibility": accessibility,
            "screen_recording": screen_recording,
            "native_ax_helper": ax_bin.is_file(),
            "native_ax_path": str(ax_bin) if ax_bin.is_file() else None,
            "swiftc_available": swiftc_ready,
            "ready": bool(accessibility and screen_recording),
            "settings_urls": {
                "accessibility": "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
                "screen_recording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            },
        }
    if is_windows():
        uia_ready = safe_has_module("uiautomation")
        ps_ready = bool(find_executable(["powershell", "powershell.exe"]))
        return {"ok": True, "platform": "win32", "uiautomation_ready": uia_ready, "powershell_ready": ps_ready, "ready": bool(uia_ready or ps_ready)}
    return {"ok": True, "platform": sys.platform, "ready": bool(find_executable(["wmctrl"])), "mode": "window_focus_only"}


def discover_all_creative_apps(force_refresh: bool = False) -> dict[str, Any]:
    cache_key = _discovery_cache_key()
    now = time.monotonic()
    if not force_refresh and os.environ.get("COEDIT_DISABLE_DISCOVERY_CACHE") != "1":
        mem = _DISCOVERY_CACHE.get(cache_key)
        if mem and (now - mem[0]) < _DISCOVERY_TTL_SEC:
            return mem[1]
        cache_file = get_coedit_root() / ".coedit" / ".cache_discovery.json"
        if cache_file.is_file():
            try:
                disk = json.loads(cache_file.read_text(encoding="utf-8"))
                if (
                    isinstance(disk, dict)
                    and disk.get("key") == cache_key
                    and (time.time() - float(disk.get("saved_at", 0))) < _DISCOVERY_TTL_SEC
                    and isinstance(disk.get("data"), dict)
                ):
                    _DISCOVERY_CACHE[cache_key] = (now, disk["data"])
                    return disk["data"]
            except Exception:
                pass

    ffmpeg_bin = find_executable(
        ["ffmpeg", "ffmpeg.exe"],
        [
            r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe",
            r"C:\ffmpeg\bin\ffmpeg.exe",
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
        ],
    )
    ffprobe_bin = find_executable(
        ["ffprobe", "ffprobe.exe"],
        [
            r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffprobe.exe",
            r"C:\ffmpeg\bin\ffprobe.exe",
            "/opt/homebrew/bin/ffprobe",
            "/usr/local/bin/ffprobe",
        ],
    )
    rea_bin = find_executable(["rea", "rea.cmd"])
    node_bin = find_executable(["node", "node.exe"])
    uv_bin = find_executable(["uv", "uv.exe"])
    agy_bin = find_executable(["agy", "agy.exe", "agy.cmd"])
    obs_bin = find_executable(
        ["obs64", "obs64.exe", "obs"],
        [
            r"%ProgramFiles%\obs-studio\bin\64bit\obs64.exe",
            "/Applications/OBS.app",
        ],
    )

    whisper_ready = safe_has_module("faster_whisper")
    google_genai_ready = safe_has_module("google.genai")
    playwright_ready = bool(
        safe_has_module("playwright")
        or find_executable(["playwright", "playwright-cli"])
    )

    adobe = find_adobe_apps()
    roblox = find_roblox_paths()
    stickman = find_stickman_paths()
    result = {
        "platform": sys.platform,
        "coedit_root": str(get_coedit_root()),
        "runtimes": {
            "python": sys.executable,
            "node": node_bin,
            "uv": uv_bin,
            "agy": agy_bin,
            "rea": rea_bin,
            "ffmpeg": ffmpeg_bin,
            "ffprobe": ffprobe_bin,
            "faster_whisper": whisper_ready,
            "google_genai": google_genai_ready,
            "playwright": playwright_ready,
        },
        "os_permissions": get_os_permissions_summary(),
        "apps": {
            "ffmpeg_media": {
                "installed": bool(ffmpeg_bin and ffprobe_bin),
                "executable": ffmpeg_bin,
                "tier": "Tier 1 (Deterministic CLI)",
            },
            "blender": find_blender_paths(),
            "capcut": find_capcut_paths(),
            "davinci_resolve": find_resolve_paths(),
            "roblox_studio": roblox["studio"],
            "roblox_player": roblox["player"],
            "stick_man": stickman,
            "obs": {
                "installed": bool(obs_bin),
                "executable": obs_bin,
                "tier": "Tier 1/3 (WebSocket / UI Sync)",
            },
            **adobe,
        },
    }
    _DISCOVERY_CACHE[cache_key] = (now, result)
    try:
        cache_dir = get_coedit_root() / ".coedit"
        if cache_dir.is_dir():
            tmp_cache = cache_dir / f".cache_discovery.{os.getpid()}.tmp"
            tmp_cache.write_text(
                json.dumps({"key": cache_key, "saved_at": time.time(), "data": result}),
                encoding="utf-8",
            )
            tmp_cache.replace(cache_dir / ".cache_discovery.json")
    except Exception:
        pass
    return result


def _detect_hw_h264_encoder(ffmpeg_bin: str) -> str:
    """Probe and cache the fastest working hardware H.264 encoder for `ffmpeg_bin`."""
    if os.environ.get("COEDIT_DISABLE_HW_ENCODER") == "1" or not ffmpeg_bin:
        return "libx264"
    with _HW_ENCODER_LOCK:
        cached = _HW_ENCODER_CACHE.get(ffmpeg_bin)
        if cached:
            return cached

    if is_macos():
        candidates = ["h264_videotoolbox"]
    elif is_windows():
        candidates = ["h264_nvenc", "h264_qsv", "h264_amf", "h264_mf"]
    else:
        candidates = ["h264_nvenc", "h264_qsv"]

    chosen = "libx264"
    try:
        enc_res = subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-encoders"],
            capture_output=True, text=True, timeout=6,
        )
        listed = enc_res.stdout or ""
    except Exception:
        listed = ""

    for enc in candidates:
        if enc not in listed:
            continue
        try:
            probe_res = subprocess.run(
                [
                    ffmpeg_bin, "-y", "-v", "error",
                    "-f", "lavfi", "-i", "color=c=black:s=128x128:d=0.05",
                    "-pix_fmt", "yuv420p", "-c:v", enc, "-f", "null", "-",
                ],
                capture_output=True, text=True, timeout=6,
            )
            if probe_res.returncode == 0:
                chosen = enc
                break
        except Exception:
            continue

    with _HW_ENCODER_LOCK:
        _HW_ENCODER_CACHE[ffmpeg_bin] = chosen
    return chosen


def select_h264_encoder_args(ffmpeg_bin: str, quality: str = "final") -> list[str]:
    """Return FFmpeg video encoder flags tuned for 'preview' speed or 'final' quality."""
    q = "preview" if str(quality or "final").strip().lower() == "preview" else "final"
    enc = _detect_hw_h264_encoder(ffmpeg_bin)
    if enc == "h264_videotoolbox":
        return ["-c:v", "h264_videotoolbox", "-q:v", "55" if q == "preview" else "72", "-pix_fmt", "yuv420p"]
    if enc == "h264_nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p1" if q == "preview" else "p4", "-cq", "24" if q == "preview" else "19", "-pix_fmt", "yuv420p"]
    if enc in {"h264_qsv", "h264_amf", "h264_mf"}:
        return ["-c:v", enc, "-pix_fmt", "yuv420p"]
    return [
        "-c:v", "libx264",
        "-preset", "ultrafast" if q == "preview" else "veryfast",
        "-crf", "24" if q == "preview" else "18",
        "-pix_fmt", "yuv420p",
    ]
