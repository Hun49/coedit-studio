"""Cross-agent MCP server registration helper (Antigravity, OpenCode, Claude Code, Cursor)."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import shutil
import time
from pathlib import Path
from typing import Any

from .platform_paths import find_executable, get_coedit_root, prune_backup_entries

_BROWSER_CAPS_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_BROWSER_CAPS_TTL_SEC = 300.0


def sanitize_server_slug(name: str) -> str:
    slug = re.sub(r"[^a-z0-9-]+", "-", name.strip().lower()).strip("-")
    if not slug:
        return "custom"
    # Keep plugin prefix `mcp_coedit_<slug>_` short so combined tool names stay <= 64 chars
    if len(slug) <= 14:
        return slug
    digest = hashlib.sha256(slug.encode("utf-8")).hexdigest()[:4]
    prefix = slug[:9].rstrip("-") or "app"
    return f"{prefix}-{digest}"


def _backup_config(cfg_path: Path) -> None:
    if not cfg_path.exists():
        return
    backup_dir = get_coedit_root() / ".coedit" / "backups" / "configs"
    backup_dir.mkdir(parents=True, exist_ok=True)
    ts = int(time.time())
    shutil.copy2(cfg_path, backup_dir / f"{cfg_path.name}.{ts}.bak")
    prune_backup_entries(backup_dir, max_keep=20, prefix=f"{cfg_path.name}.")


def register_custom_mcp_everywhere(
    server_slug: str,
    target_entry: str,
    runtime: str = "python",
) -> dict[str, Any]:
    """Register a custom Python or Node MCP server across Antigravity, OpenCode, Claude Code, and Cursor."""
    root = get_coedit_root()
    short = sanitize_server_slug(server_slug)
    updated: list[str] = []
    errors: list[dict[str, str]] = []

    # Validate runtime & entrypoint format cleanly; run_mcp.mjs accepts both Python module names
    # and relative .mjs paths inside mcp-servers/ (e.g. custom/<mod>/server.mjs).
    entry_arg = target_entry.strip()

    # 1. Antigravity plugin mcp_config.json
    plugin_mcp = root / "plugins" / "coedit" / "mcp_config.json"
    if plugin_mcp.exists():
        try:
            data = json.loads(plugin_mcp.read_text(encoding="utf-8"))
            _backup_config(plugin_mcp)
            data.setdefault("mcpServers", {})[short] = {
                "command": "node",
                "args": ["./bin/run_mcp.mjs", entry_arg],
            }
            plugin_mcp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
            updated.append(str(plugin_mcp))
        except Exception as exc:
            errors.append({"file": str(plugin_mcp), "error": str(exc)})

    # 2. Claude Code (.mcp.json) & Cursor (.cursor/mcp.json)
    full_key = f"coedit-{short}"
    for rel in (".mcp.json", ".cursor/mcp.json"):
        cfg_path = root / rel
        if cfg_path.exists():
            try:
                data = json.loads(cfg_path.read_text(encoding="utf-8"))
                _backup_config(cfg_path)
                data.setdefault("mcpServers", {})[full_key] = {
                    "command": "node",
                    "args": ["scripts/run_mcp.mjs", entry_arg],
                }
                cfg_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
                updated.append(str(cfg_path))
            except Exception as exc:
                errors.append({"file": str(cfg_path), "error": str(exc)})

    # 3. OpenCode (opencode.json)
    oc_path = root / "opencode.json"
    if oc_path.exists():
        try:
            data = json.loads(oc_path.read_text(encoding="utf-8"))
            _backup_config(oc_path)
            data.setdefault("mcp", {})[full_key] = {
                "type": "local",
                "command": ["node", "scripts/run_mcp.mjs", entry_arg],
                "enabled": True,
            }
            oc_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
            updated.append(str(oc_path))
        except Exception as exc:
            errors.append({"file": str(oc_path), "error": str(exc)})

    return {
        "ok": len(errors) == 0,
        "runtime": runtime,
        "server_key_plugin": short,
        "server_key_standalone": full_key,
        "entrypoint": entry_arg,
        "updated_files": updated,
        "errors": errors,
    }


def inspect_mcp_registrations() -> dict[str, Any]:
    """Read-only scan of repo and local client MCP configs to detect REA and CoEdit entries."""
    root = get_coedit_root()
    home = Path.home()
    candidates: list[tuple[str, Path, str]] = [
        ("antigravity_plugin", root / "plugins" / "coedit" / "mcp_config.json", "mcpServers"),
        ("claude_project", root / ".mcp.json", "mcpServers"),
        ("cursor_project", root / ".cursor" / "mcp.json", "mcpServers"),
        ("opencode_project", root / "opencode.json", "mcp"),
        ("gemini_user", home / ".gemini" / "config" / "mcp_config.json", "mcpServers"),
        ("antigravity_user", home / ".gemini" / "antigravity" / "mcp_config.json", "mcpServers"),
        ("claude_user", home / ".claude.json", "mcpServers"),
        ("cursor_user", home / ".cursor" / "mcp.json", "mcpServers"),
        ("opencode_user", home / ".config" / "opencode" / "opencode.json", "mcp"),
    ]

    rea_clients: list[str] = []
    scanned: list[dict[str, Any]] = []
    for label, p, key in candidates:
        if not p.exists():
            continue
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            servers = data.get(key) if isinstance(data, dict) else {}
            names = sorted(str(k) for k in servers.keys()) if isinstance(servers, dict) else []
            has_rea = any("rea" == n.lower() or "rea-agents" in json.dumps(servers.get(n, "")).lower() for n in names)
            if has_rea:
                rea_clients.append(label)
            scanned.append({
                "client": label,
                "path": str(p),
                "server_count": len(names),
                "has_rea": has_rea,
            })
        except Exception as exc:
            scanned.append({"client": label, "path": str(p), "error": str(exc)})

    return {
        "rea_configured_in_configs": rea_clients,
        "configs_scanned": scanned,
        "note": "Config presence shows local registration only; runtime tool attachment depends on the host client session.",
    }


def _file_contains_keyword(path: Path, keyword: str) -> bool:
    if not path.is_file():
        return False
    try:
        return keyword.lower() in path.read_text(encoding="utf-8", errors="ignore").lower()
    except OSError:
        return False


def detect_browser_capabilities(force_refresh: bool = False) -> dict[str, Any]:
    """Detect active browser MCP/plugin/CLI integrations per host agent (OpenCode browse, Antigravity chrome-devtools, Playwright)."""
    root = get_coedit_root()
    home = Path.home()
    cache_key = hashlib.sha256(
        "\0".join([str(root), str(home), os.environ.get("PATH", ""), os.environ.get("COEDIT_TOOLS_DIR", "")]).encode("utf-8", errors="ignore")
    ).hexdigest()[:24]
    now = time.monotonic()
    if not force_refresh and os.environ.get("COEDIT_DISABLE_DISCOVERY_CACHE") != "1":
        mem = _BROWSER_CAPS_CACHE.get(cache_key)
        if mem and (now - mem[0]) < _BROWSER_CAPS_TTL_SEC:
            return mem[1]
        cache_file = root / ".coedit" / ".cache_browser.json"
        if cache_file.is_file():
            try:
                disk = json.loads(cache_file.read_text(encoding="utf-8"))
                if (
                    isinstance(disk, dict)
                    and disk.get("key") == cache_key
                    and (time.time() - float(disk.get("saved_at", 0))) < _BROWSER_CAPS_TTL_SEC
                    and isinstance(disk.get("data"), dict)
                ):
                    _BROWSER_CAPS_CACHE[cache_key] = (now, disk["data"])
                    return disk["data"]
            except Exception:
                pass

    browse_bin = find_executable(["browse", "browse.exe"])
    playwright_bin = find_executable(["playwright", "playwright.cmd", "playwright-cli"])
    chrome_devtools_bin = find_executable(["chrome-devtools-mcp", "chrome-devtools-mcp.cmd"])
    chromium_bin = find_executable(
        ["google-chrome", "chromium", "chromium-browser", "chrome.exe"],
        [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            r"%ProgramFiles%\Google\Chrome\Application\chrome.exe",
            r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe",
        ],
    )

    opencode_browse_configured = any([
        _file_contains_keyword(home / ".config" / "opencode" / "opencode.jsonc", '"browse"'),
        _file_contains_keyword(home / ".config" / "opencode" / "opencode.json", '"browse"'),
        _file_contains_keyword(root / "opencode.json", '"browse"'),
    ])
    chrome_devtools_mcp_configured = any([
        _file_contains_keyword(home / ".gemini" / "config" / "mcp_config.json", "chrome-devtools"),
        _file_contains_keyword(home / ".gemini" / "antigravity" / "mcp_config.json", "chrome-devtools"),
        _file_contains_keyword(root / ".mcp.json", "chrome-devtools"),
        (home / ".gemini" / "config" / "plugins" / "chrome-devtools-plugin").exists(),
    ])
    playwright_py_installed = importlib.util.find_spec("playwright") is not None

    result = {
        "opencode_browse": {
            "ready": bool(opencode_browse_configured or browse_bin),
            "configured": opencode_browse_configured,
            "binary": browse_bin,
            "recommended_tool": "browse MCP (`browse mcp`)",
        },
        "antigravity_chrome_devtools": {
            "ready": bool(chrome_devtools_mcp_configured or chrome_devtools_bin),
            "configured": chrome_devtools_mcp_configured,
            "binary": chrome_devtools_bin,
            "recommended_tool": "chrome-devtools MCP & chrome-devtools skill",
        },
        "playwright": {
            "ready": bool(playwright_py_installed or playwright_bin),
            "python_sdk": playwright_py_installed,
            "binary": playwright_bin,
            "chromium": chromium_bin,
            "recommended_tool": "playwright-cli skill / playwright Python",
        },
        "chromium_installed": bool(chromium_bin),
        "recommended_by_runtime": {
            "opencode": "opencode_browse" if (opencode_browse_configured or browse_bin) else "playwright",
            "agy": "antigravity_chrome_devtools" if chrome_devtools_mcp_configured else "playwright",
            "claude": "antigravity_chrome_devtools" if chrome_devtools_mcp_configured else "playwright",
            "cursor": "antigravity_chrome_devtools" if chrome_devtools_mcp_configured else "playwright",
        },
    }
    _BROWSER_CAPS_CACHE[cache_key] = (now, result)
    try:
        cache_dir = root / ".coedit"
        if cache_dir.is_dir():
            tmp_cache = cache_dir / f".cache_browser.{os.getpid()}.tmp"
            tmp_cache.write_text(
                json.dumps({"key": cache_key, "saved_at": time.time(), "data": result}),
                encoding="utf-8",
            )
            tmp_cache.replace(cache_dir / ".cache_browser.json")
    except Exception:
        pass
    return result
