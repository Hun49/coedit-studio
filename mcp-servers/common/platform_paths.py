"""Cross-platform path resolution and creative app discovery (Windows, macOS, Linux)."""

from __future__ import annotations

import glob
import importlib.util
import os
import shutil
import sys
from pathlib import Path
from typing import Any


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


def safe_project_dir(slug: str) -> Path:
    clean = "".join(ch if (ch.isalnum() or ch in "-_") else "-" for ch in slug.strip())
    clean = clean.strip("-_") or "untitled"
    root = get_coedit_root() / "projects" / clean
    for sub in ("inputs", "working", "preview", "outputs"):
        (root / sub).mkdir(parents=True, exist_ok=True)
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


def discover_all_creative_apps() -> dict[str, Any]:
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

    try:
        import faster_whisper  # type: ignore  # noqa: F401
        whisper_ready = True
    except Exception:
        whisper_ready = False

    google_genai_ready = safe_has_module("google.genai")
    playwright_ready = bool(
        safe_has_module("playwright")
        or find_executable(["playwright", "playwright-cli"])
    )

    adobe = find_adobe_apps()
    return {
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
        "apps": {
            "ffmpeg_media": {
                "installed": bool(ffmpeg_bin and ffprobe_bin),
                "executable": ffmpeg_bin,
                "tier": "Tier 1 (Deterministic CLI)",
            },
            "blender": find_blender_paths(),
            "capcut": find_capcut_paths(),
            "davinci_resolve": find_resolve_paths(),
            "obs": {
                "installed": bool(obs_bin),
                "executable": obs_bin,
                "tier": "Tier 1/3 (WebSocket / UI Sync)",
            },
            **adobe,
        },
    }
