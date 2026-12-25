"""CoEdit Consented PC & App Control MCP Server (Windows UIA, macOS Accessibility, and Cooperative GUI Lock)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.consent_store import (
    acquire_ui_lock as _acquire_ui_lock_state,
    get_consent_ledger,
    get_ui_lock as _get_ui_lock_state,
    has_user_consent,
    inspect_user_consent,
    release_ui_lock as _release_ui_lock_state,
    renew_ui_lock as _renew_ui_lock_state,
    resolve_ui_workflow_id,
)
from common.platform_paths import find_executable, is_linux, is_macos, is_windows

mcp = MCPServer("coedit-pc-control")
_ORIG_SUBPROCESS_RUN = subprocess.run
_ORIG_SHUTIL_WHICH = shutil.which
_AX_BUILD_LOCK = threading.Lock()
_AX_SWIFT_SRC = Path(__file__).with_name("macos_ax.swift")
_AX_BIN_PATH = Path.home() / ".coedit" / "tools" / "bin" / "coedit_ax"

_MACOS_KEYCODES: dict[str, int] = {
    "return": 36,
    "enter": 36,
    "tab": 48,
    "space": 49,
    "delete": 51,
    "backspace": 51,
    "esc": 53,
    "escape": 53,
    "f1": 122,
    "f2": 120,
    "f3": 99,
    "f4": 118,
    "f5": 96,
    "f6": 97,
    "f7": 98,
    "f8": 100,
    "f9": 101,
    "f10": 109,
    "f11": 103,
    "f12": 111,
    "left": 123,
    "right": 124,
    "down": 125,
    "up": 126,
}

_WIN_SENDKEYS_MAP: dict[str, str] = {
    "ctrl": "{Ctrl}",
    "control": "{Ctrl}",
    "alt": "{Alt}",
    "option": "{Alt}",
    "shift": "{Shift}",
    "win": "{Win}",
    "meta": "{Win}",
    "cmd": "{Win}",
    "command": "{Win}",
    "enter": "{Enter}",
    "return": "{Enter}",
    "esc": "{Esc}",
    "escape": "{Esc}",
    "tab": "{Tab}",
    "space": " ",
    "delete": "{Delete}",
    "del": "{Delete}",
    "backspace": "{BackSpace}",
    "bs": "{BackSpace}",
    "up": "{Up}",
    "down": "{Down}",
    "left": "{Left}",
    "right": "{Right}",
    "home": "{Home}",
    "end": "{End}",
    "pgup": "{PageUp}",
    "pageup": "{PageUp}",
    "pgdn": "{PageDown}",
    "pagedown": "{PageDown}",
    **{f"f{i}": f"{{F{i}}}" for i in range(1, 13)},
}


def _applescript_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\r", "").replace("\n", "")


def _escape_sendkeys_literal(text: str) -> str:
    out: list[str] = []
    for ch in text.replace("\r\n", "\n"):
        if ch == "\n":
            out.append("{Enter}")
        elif ch in "{}+^%~()":
            out.append(f"{{{ch}}}")
        else:
            out.append(ch)
    return "".join(out)


def _require_consent(app_name: str, required_scope: str = "ui") -> dict[str, Any] | None:
    if not app_name.strip():
        return {"ok": False, "error": "app_name_required"}
    if not has_user_consent(app_name):
        return {
            "ok": False,
            "error": "consent_required",
            "app_name": app_name,
            "message": (
                f"User consent for '{app_name}' is not recorded in .coedit/consent.json. "
                "Ask the user for permission and call record_user_consent first."
            ),
        }
    info = inspect_user_consent(app_name, required_scope=required_scope)
    if info.get("matched_key") and not info.get("granted"):
        return {
            "ok": False,
            "error": "insufficient_consent_scope",
            "app_name": app_name,
            "required_scope": required_scope,
            "granted_scope": info.get("scope"),
            "message": f"Consent scope '{info.get('scope')}' for '{app_name}' does not authorize '{required_scope}'.",
        }
    return None


def _enter_ui_turn(app_name: str, workflow_id: str) -> tuple[str | None, dict[str, Any] | None]:
    effective_wf = resolve_ui_workflow_id(workflow_id)
    lock_res = _acquire_ui_lock_state("coedit-pc-control", app_name=app_name, workflow_id=effective_wf)
    if not lock_res.get("ok"):
        return None, lock_res
    return lock_res["lock"]["workflow_id"], None


def _exit_ui_turn(resolved_wf: str | None, caller_wf: str) -> None:
    if resolved_wf and not resolve_ui_workflow_id(caller_wf):
        _release_ui_lock_state(workflow_id=resolved_wf)


def _using_real_process_tools() -> bool:
    return subprocess.run is _ORIG_SUBPROCESS_RUN and shutil.which is _ORIG_SHUTIL_WHICH


def _ensure_macos_ax_helper() -> str | None:
    if not is_macos() or os.environ.get("COEDIT_DISABLE_NATIVE_AX") == "1":
        return None
    if not _using_real_process_tools():
        return None
    if not _AX_SWIFT_SRC.is_file():
        return str(_AX_BIN_PATH) if _AX_BIN_PATH.is_file() else None
    with _AX_BUILD_LOCK:
        try:
            needs_build = (
                not _AX_BIN_PATH.is_file()
                or _AX_SWIFT_SRC.stat().st_mtime > _AX_BIN_PATH.stat().st_mtime
            )
        except OSError:
            needs_build = True
        if not needs_build:
            return str(_AX_BIN_PATH)
        swiftc = shutil.which("swiftc") or ("/usr/bin/swiftc" if Path("/usr/bin/swiftc").is_file() else None)
        if not swiftc:
            return str(_AX_BIN_PATH) if _AX_BIN_PATH.is_file() else None
        try:
            _AX_BIN_PATH.parent.mkdir(parents=True, exist_ok=True)
            tmp_bin = _AX_BIN_PATH.parent / f".coedit_ax.{os.getpid()}.tmp"
            try:
                res = subprocess.run(
                    [swiftc, "-O", str(_AX_SWIFT_SRC), "-o", str(tmp_bin)],
                    capture_output=True,
                    text=True,
                    timeout=45,
                )
                if res.returncode == 0 and tmp_bin.is_file():
                    os.chmod(tmp_bin, 0o755)
                    os.replace(tmp_bin, _AX_BIN_PATH)
                    return str(_AX_BIN_PATH)
            finally:
                try:
                    tmp_bin.unlink(missing_ok=True)
                except OSError:
                    pass
        except Exception:
            pass
    return str(_AX_BIN_PATH) if _AX_BIN_PATH.is_file() else None


def _run_macos_ax(args: list[str], timeout_sec: float = 10.0) -> dict[str, Any] | None:
    ax_bin = _ensure_macos_ax_helper()
    if not ax_bin:
        return None
    try:
        res = subprocess.run([ax_bin, *args], capture_output=True, text=True, timeout=timeout_sec)
        raw = res.stdout.strip()
        if res.returncode == 0 and raw.startswith("{"):
            return json.loads(raw)
    except Exception:
        return None
    return None


@mcp.tool()
def check_os_permissions() -> dict[str, Any]:
    """Check OS Accessibility, Screen Recording, and native UI automation helper readiness (read-only)."""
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
        ax_bin = _ensure_macos_ax_helper()
        swiftc_ready = bool(shutil.which("swiftc") or Path("/usr/bin/swiftc").is_file())
        return {
            "ok": True,
            "platform": "darwin",
            "accessibility": accessibility,
            "screen_recording": screen_recording,
            "native_ax_helper": bool(ax_bin),
            "native_ax_path": ax_bin,
            "swiftc_available": swiftc_ready,
            "ready": bool(accessibility and screen_recording),
            "settings_urls": {
                "accessibility": "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
                "screen_recording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            },
            "next_step": (
                "Accessibility & Screen Recording are ready."
                if (accessibility and screen_recording)
                else "Enable Accessibility and Screen Recording for CoEdit/Terminal in System Settings > Privacy & Security."
            ),
        }

    if is_windows():
        uia_ok = False
        try:
            import importlib.util
            uia_ok = importlib.util.find_spec("uiautomation") is not None
        except Exception:
            uia_ok = False
        ps_ok = bool(shutil.which("powershell"))
        return {
            "ok": True,
            "platform": "win32",
            "uiautomation_ready": uia_ok,
            "powershell_ready": ps_ok,
            "ready": bool(uia_ok or ps_ok),
            "next_step": (
                "Windows UI Automation is ready."
                if uia_ok
                else "Run `uv sync` so uiautomation is installed alongside PowerShell SendKeys."
            ),
        }

    if is_linux():
        wm_ok = bool(shutil.which("wmctrl"))
        return {
            "ok": True,
            "platform": "linux",
            "wmctrl_ready": wm_ok,
            "ready": wm_ok,
            "mode": "window_focus_only",
            "next_step": "Install `wmctrl` for Linux window listing/focus (click/type/UI-tree are unavailable on Linux).",
        }

    return {"ok": False, "error": "unsupported_platform"}


@mcp.tool()
def get_consent_status() -> dict[str, Any]:
    """Read current desktop application consent grants."""
    return get_consent_ledger()


@mcp.tool()
def get_ui_lock_status() -> dict[str, Any]:
    """Read the cooperative Single GUI Lock status without blocking."""
    return _get_ui_lock_state()


@mcp.tool()
def acquire_ui_lock(app_name: str = "", workflow_id: str = "", ttl_sec: float = 45.0) -> dict[str, Any]:
    """Reserve exclusive foreground/input desktop access for a multi-step GUI workflow."""
    return _acquire_ui_lock_state("coedit-pc-control", app_name=app_name, workflow_id=workflow_id, ttl_sec=ttl_sec)


@mcp.tool()
def release_ui_lock(workflow_id: str = "", force: bool = False) -> dict[str, Any]:
    """Yield the cooperative Single GUI Lock when finished with desktop UI actions."""
    return _release_ui_lock_state(workflow_id=workflow_id, force=force)


@mcp.tool()
def list_windows() -> dict[str, Any]:
    """List visible top-level application windows (read-only)."""
    if is_windows():
        if not shutil.which("powershell"):
            return {"ok": False, "error": "powershell_not_found"}
        ps_cmd = (
            "Get-Process | Where-Object {$_.MainWindowTitle -ne ''} | "
            "Select-Object Id, ProcessName, MainWindowTitle | ConvertTo-Json -Compress"
        )
        try:
            res = subprocess.run(
                ["powershell", "-NoProfile", "-Command", ps_cmd],
                capture_output=True, text=True, timeout=15,
            )
            parsed = json.loads(res.stdout) if res.stdout.strip() else []
            if isinstance(parsed, dict):
                parsed = [parsed]
        except Exception as exc:
            return {"ok": False, "platform": "win32", "error": "list_windows_failed", "message": str(exc)}
        return {"ok": res.returncode == 0, "platform": "win32", "windows": parsed, "stderr": res.stderr.strip()}

    if is_macos():
        native = _run_macos_ax(["windows"], timeout_sec=6.0)
        if native and native.get("ok") and isinstance(native.get("windows"), list):
            return {
                "ok": True,
                "platform": "darwin",
                "backend": "coedit_ax",
                "windows": native["windows"],
            }
        if not shutil.which("osascript"):
            return {"ok": False, "error": "osascript_not_found"}
        script = "\n".join([
            'tell application "System Events"',
            "  set outList to {}",
            "  repeat with p in (every process whose background only is false)",
            '    set end of outList to ((name of p) & "|" & (unix id of p))',
            "  end repeat",
            "  return outList",
            "end tell",
        ])
        try:
            res = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=10)
            raw = res.stdout.strip()
            windows: list[dict[str, Any]] = []
            if res.returncode == 0 and raw:
                for token in raw.split(","):
                    part = token.strip()
                    if "|" in part:
                        w_name, pid_str = part.rsplit("|", 1)
                        try:
                            windows.append({"name": w_name.strip(), "pid": int(pid_str.strip())})
                        except ValueError:
                            windows.append({"name": w_name.strip(), "pid": pid_str.strip()})
                    elif part:
                        windows.append({"name": part, "pid": None})
            return {
                "ok": res.returncode == 0,
                "platform": "darwin",
                "windows": windows,
                "raw_processes": raw,
                "stderr": res.stderr.strip(),
            }
        except subprocess.TimeoutExpired:
            return {"ok": False, "platform": "darwin", "error": "osascript_timeout"}

    if is_linux():
        if not shutil.which("wmctrl"):
            return {"ok": False, "platform": "linux", "error": "wmctrl_not_installed", "message": "Install `wmctrl` for Linux window listing/focus."}
        res = subprocess.run(["wmctrl", "-l", "-p"], capture_output=True, text=True, timeout=10)
        return {"ok": res.returncode == 0, "platform": "linux", "raw_windows": res.stdout.strip(), "stderr": res.stderr.strip()}

    return {"ok": False, "error": "unsupported_platform"}


@mcp.tool()
def inspect_ui_tree(app_name: str, max_nodes: int = 80) -> dict[str, Any]:
    """Read-only inspection of UI buttons, menus, and text fields for an open app window (Windows/macOS)."""
    if not app_name.strip():
        return {"ok": False, "error": "app_name_required"}
    if max_nodes <= 0:
        return {"ok": False, "error": "invalid_max_nodes", "max_nodes": max_nodes}

    if is_windows():
        try:
            import uiautomation as auto  # type: ignore
            win = auto.WindowControl(searchDepth=1, SubName=app_name)
            if not win.Exists(2, 0.2):
                return {"ok": False, "error": "window_not_found", "app_name": app_name}
            nodes: list[dict[str, Any]] = []
            for ctrl, depth in auto.WalkControl(win, maxDepth=6):
                if len(nodes) >= max_nodes:
                    break
                r = ctrl.BoundingRectangle
                nodes.append({
                    "depth": depth,
                    "name": ctrl.Name,
                    "control_type": ctrl.ControlTypeName,
                    "automation_id": ctrl.AutomationId,
                    "rect": [r.left, r.top, r.right, r.bottom] if r else None,
                })
            return {"ok": True, "platform": "win32", "nodes": nodes}
        except Exception as exc:
            return {"ok": False, "error": "windows_uia_error", "message": str(exc)}

    if is_macos():
        native = _run_macos_ax(["tree", app_name, str(int(max_nodes))], timeout_sec=8.0)
        if native and native.get("ok") and isinstance(native.get("nodes"), list):
            return {
                "ok": True,
                "platform": "darwin",
                "backend": "coedit_ax",
                "app_name": native.get("app_name", app_name),
                "pid": native.get("pid"),
                "window_title": native.get("window_title", ""),
                "window_rect": native.get("window_rect", []),
                "nodes_count": len(native["nodes"]),
                "nodes": native["nodes"],
            }
        if not shutil.which("osascript"):
            return {"ok": False, "platform": "darwin", "error": "osascript_not_found"}
        safe = _applescript_escape(app_name)
        script = f'''
tell application "System Events"
  if not (exists process "{safe}") then return "NOT_RUNNING"
  tell process "{safe}"
    if (count of windows) < 1 then return "NO_WINDOW"
    set targetWin to window 1
    repeat with w in windows
      try
        set s to size of w
        if (item 1 of s as integer) > 50 and (item 2 of s as integer) > 50 then
          set targetWin to w
          exit repeat
        end if
      end try
    end repeat
    set out to {{}}
    repeat with elem in entire contents of targetWin
      if (count of out) >= {int(max_nodes)} then exit repeat
      try
        set end of out to (role of elem as text) & "|" & (name of elem as text)
      end try
    end repeat
    set AppleScript's text item delimiters to linefeed
    return out as text
  end tell
end tell
'''
        try:
            res = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=20)
        except subprocess.TimeoutExpired:
            return {"ok": False, "platform": "darwin", "error": "inspect_ui_tree_timeout"}
        stdout = res.stdout.strip()
        if "NOT_RUNNING" in stdout:
            return {"ok": False, "platform": "darwin", "error": "app_not_running", "app_name": app_name}
        if "NO_WINDOW" in stdout:
            return {"ok": False, "platform": "darwin", "error": "window_not_found", "app_name": app_name}
        return {
            "ok": res.returncode == 0,
            "platform": "darwin",
            "raw_elements": stdout,
            "note": "For deep macOS AX inspection + screenshots, also prefer REA `observe_native_ui`.",
            "stderr": res.stderr.strip(),
        }

    return {"ok": False, "error": "unsupported_ui_tree_platform"}


def _macos_click_xy(x: int, y: int) -> dict[str, Any]:
    try:
        import ctypes
        import ctypes.util

        app_services_path = ctypes.util.find_library("ApplicationServices")
        if not app_services_path:
            return {"ok": False, "error": "core_graphics_unavailable"}
        cg = ctypes.CDLL(app_services_path)

        class CGPoint(ctypes.Structure):
            _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]

        cg.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, CGPoint, ctypes.c_uint32]
        cg.CGEventCreateMouseEvent.restype = ctypes.c_void_p
        cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
        cg.CGEventPost.restype = None
        cg.CFRelease.argtypes = [ctypes.c_void_p]
        cg.CFRelease.restype = None

        pt = CGPoint(float(x), float(y))
        down = cg.CGEventCreateMouseEvent(None, 1, pt, 0)
        up = cg.CGEventCreateMouseEvent(None, 2, pt, 0)
        if not down or not up:
            if down:
                cg.CFRelease(down)
            if up:
                cg.CFRelease(up)
            return {"ok": False, "error": "cgevent_create_failed", "xy": [x, y]}
        cg.CGEventPost(0, down)
        time.sleep(0.02)
        cg.CGEventPost(0, up)
        cg.CFRelease(down)
        cg.CFRelease(up)
        return {"ok": True, "clicked_xy": [x, y]}
    except Exception as exc:
        return {"ok": False, "error": "macos_click_xy_failed", "message": str(exc)}


@mcp.tool()
def focus_window(app_name: str, workflow_id: str = "") -> dict[str, Any]:
    """Bring an open desktop application window to the foreground (consent-gated)."""
    blocked = _require_consent(app_name)
    if blocked:
        return blocked
    resolved_wf, lock_err = _enter_ui_turn(app_name, workflow_id)
    if lock_err:
        return lock_err

    try:
        if is_windows():
            try:
                import uiautomation as auto  # type: ignore
                win = auto.WindowControl(searchDepth=1, SubName=app_name)
                if not win.Exists(2, 0.2):
                    return {"ok": False, "error": "window_not_found", "app_name": app_name}
                win.SetActive()
                win.SetTopmost(False)
                return {"ok": True, "focused": win.Name}
            except Exception as exc:
                return {"ok": False, "error": "focus_failed", "message": str(exc)}

        if is_macos():
            native = _run_macos_ax(["focus", app_name], timeout_sec=5.0)
            if native and native.get("ok"):
                return {
                    "ok": True,
                    "backend": "coedit_ax",
                    "app_name": native.get("name", app_name),
                    "pid": native.get("pid"),
                    "result": f"focused:{native.get('name', app_name)}",
                }
            if not shutil.which("osascript"):
                return {"ok": False, "error": "osascript_not_found"}
            safe = _applescript_escape(app_name)
            script = "\n".join([
                'tell application "System Events"',
                f'  set matches to (every process whose background only is false and (name is "{safe}" or name contains "{safe}"))',
                "  if (count of matches) > 0 then",
                "    set targetProc to item 1 of matches",
                "    set frontmost of targetProc to true",
                '    return "focused:" & (name of targetProc)',
                "  end if",
                "end tell",
                f'tell application "{safe}" to activate',
                f'return "activated:{safe}"',
            ])
            try:
                res = subprocess.run(
                    ["osascript", "-e", script],
                    capture_output=True, text=True, timeout=10,
                )
                return {
                    "ok": res.returncode == 0,
                    "app_name": app_name,
                    "result": res.stdout.strip(),
                    "stderr": res.stderr.strip(),
                }
            except subprocess.TimeoutExpired:
                return {"ok": False, "error": "focus_timeout", "app_name": app_name}

        if is_linux():
            if not shutil.which("wmctrl"):
                return {"ok": False, "error": "wmctrl_not_installed", "app_name": app_name}
            res = subprocess.run(["wmctrl", "-a", app_name], capture_output=True, text=True, timeout=10)
            return {"ok": res.returncode == 0, "app_name": app_name, "stderr": res.stderr.strip()}

        return {"ok": False, "error": "unsupported_platform"}
    finally:
        _exit_ui_turn(resolved_wf, workflow_id)


@mcp.tool()
def click_element(
    app_name: str,
    element_name: str = "",
    x: int | None = None,
    y: int | None = None,
    workflow_id: str = "",
) -> dict[str, Any]:
    """Click a named Accessibility/UIA button or verified screen coordinates (consent-gated, Windows/macOS)."""
    blocked = _require_consent(app_name)
    if blocked:
        return blocked
    if x is not None or y is not None:
        if x is None or y is None or int(x) < 0 or int(y) < 0:
            return {"ok": False, "error": "invalid_coordinates", "x": x, "y": y}

    resolved_wf, lock_err = _enter_ui_turn(app_name, workflow_id)
    if lock_err:
        return lock_err

    try:
        if is_windows():
            try:
                import uiautomation as auto  # type: ignore
                if element_name:
                    win = auto.WindowControl(searchDepth=1, SubName=app_name)
                    if not win.Exists(2, 0.2):
                        return {"ok": False, "error": "window_not_found", "app_name": app_name}
                    target = win.Control(searchDepth=8, SubName=element_name)
                    if not target.Exists(2, 0.2):
                        return {"ok": False, "error": "element_not_found", "element_name": element_name}
                    target.Click()
                    return {"ok": True, "clicked_element": target.Name}
                if x is not None and y is not None:
                    auto.Click(int(x), int(y))
                    return {"ok": True, "clicked_xy": [int(x), int(y)]}
                return {"ok": False, "error": "provide_element_name_or_xy"}
            except Exception as exc:
                return {"ok": False, "error": "click_failed", "message": str(exc)}

        if is_macos():
            if x is not None and y is not None:
                return _macos_click_xy(int(x), int(y))
            if element_name:
                native = _run_macos_ax(["press", app_name, element_name], timeout_sec=8.0)
                if native and native.get("ok"):
                    if native.get("method") == "bounds_fallback":
                        center = native.get("center") or []
                        if len(center) == 2:
                            xy_res = _macos_click_xy(int(center[0]), int(center[1]))
                            if xy_res.get("ok"):
                                return {
                                    "ok": True,
                                    "backend": "coedit_ax",
                                    "method": "bounds_click",
                                    "clicked_element": native.get("clicked_element", element_name),
                                    "clicked_xy": xy_res.get("clicked_xy"),
                                }
                    else:
                        return {
                            "ok": True,
                            "backend": "coedit_ax",
                            "method": native.get("method", "AXPress"),
                            "clicked_element": native.get("clicked_element", element_name),
                            "center": native.get("center", []),
                        }
            if not shutil.which("osascript"):
                return {"ok": False, "error": "osascript_not_found"}
            safe_app = _applescript_escape(app_name)
            if element_name:
                safe_el = _applescript_escape(element_name)
                script = f'''
tell application "System Events"
  set matches to (every process whose background only is false and (name is "{safe_app}" or name contains "{safe_app}"))
  if (count of matches) = 0 then error "Process not running"
  tell (item 1 of matches)
    set frontmost to true
    set found to (every UI element of window 1 whose name contains "{safe_el}")
    if (count of found) > 0 then
      click (item 1 of found)
      return "clicked_direct"
    end if
    repeat with el in (entire contents of window 1)
      try
        set nm to (name of el) as text
        if nm contains "{safe_el}" then
          click el
          return "clicked_nested"
        end if
      end try
      try
        set ds to (description of el) as text
        if ds contains "{safe_el}" then
          click el
          return "clicked_nested_desc"
        end if
      end try
    end repeat
    error "AX element not found"
  end tell
end tell
'''
                try:
                    res = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=15)
                    return {
                        "ok": res.returncode == 0,
                        "clicked_element": element_name,
                        "result": res.stdout.strip(),
                        "stderr": res.stderr.strip(),
                        "hint": "If AX click fails on Chromium/custom UI, capture coordinates via inspect_ui_tree/vision and call click_element with x, y.",
                    }
                except subprocess.TimeoutExpired:
                    return {"ok": False, "error": "click_timeout", "element_name": element_name}
            return {"ok": False, "error": "provide_element_name_or_xy"}

        return {"ok": False, "error": "unsupported_platform"}
    finally:
        _exit_ui_turn(resolved_wf, workflow_id)


@mcp.tool()
def type_text(app_name: str, text: str, workflow_id: str = "") -> dict[str, Any]:
    """Type literal text into the focused field of an open consented application (Windows/macOS)."""
    blocked = _require_consent(app_name)
    if blocked:
        return blocked
    if not text:
        return {"ok": False, "error": "empty_text"}

    resolved_wf, lock_err = _enter_ui_turn(app_name, workflow_id)
    if lock_err:
        return lock_err

    try:
        if is_windows():
            try:
                import uiautomation as auto  # type: ignore
                escaped = _escape_sendkeys_literal(text)
                auto.SendKeys(escaped, waitTime=0.02)
                return {"ok": True, "typed_len": len(text)}
            except Exception as exc:
                return {"ok": False, "error": "type_failed", "message": str(exc)}

        if is_macos():
            if not shutil.which("osascript"):
                return {"ok": False, "error": "osascript_not_found"}
            safe_app = _applescript_escape(app_name)
            lines = text.replace("\r\n", "\n").split("\n")
            cmds = [f'tell application "{safe_app}" to activate', 'tell application "System Events"']
            for idx, line in enumerate(lines):
                if line:
                    cmds.append(f'  keystroke "{_applescript_escape(line)}"')
                if idx < len(lines) - 1:
                    cmds.append("  key code 36")
            cmds.append("end tell")
            try:
                res = subprocess.run(["osascript", "-e", "\n".join(cmds)], capture_output=True, text=True, timeout=15)
                return {"ok": res.returncode == 0, "typed_len": len(text), "stderr": res.stderr.strip()}
            except subprocess.TimeoutExpired:
                return {"ok": False, "error": "type_timeout"}

        return {"ok": False, "error": "unsupported_platform"}
    finally:
        _exit_ui_turn(resolved_wf, workflow_id)


@mcp.tool()
def send_hotkey(app_name: str, keys: list[str], workflow_id: str = "") -> dict[str, Any]:
    """Send a keyboard shortcut chord (e.g., ['ctrl', 's'] or ['command', 'e']) to a consented app."""
    blocked = _require_consent(app_name)
    if blocked:
        return blocked
    cleaned_keys = [str(k).strip() for k in (keys or []) if str(k).strip()]
    if not cleaned_keys:
        return {"ok": False, "error": "keys_required"}

    resolved_wf, lock_err = _enter_ui_turn(app_name, workflow_id)
    if lock_err:
        return lock_err

    try:
        if is_windows():
            try:
                import uiautomation as auto  # type: ignore
                parts: list[str] = []
                for k in cleaned_keys:
                    lk = k.lower()
                    if lk in _WIN_SENDKEYS_MAP:
                        parts.append(_WIN_SENDKEYS_MAP[lk])
                    else:
                        parts.append(_escape_sendkeys_literal(k.lower()))
                auto.SendKeys("".join(parts))
                return {"ok": True, "sent": cleaned_keys}
            except Exception as exc:
                return {"ok": False, "error": "hotkey_failed", "message": str(exc)}

        if is_macos():
            mods = []
            main_key = cleaned_keys[-1]
            for k in cleaned_keys[:-1]:
                lk = k.lower()
                if lk in ("cmd", "command", "meta"):
                    mods.append("command down")
                elif lk in ("ctrl", "control"):
                    mods.append("control down")
                elif lk in ("alt", "option"):
                    mods.append("option down")
                elif lk == "shift":
                    mods.append("shift down")
                else:
                    return {"ok": False, "error": "unsupported_modifier", "modifier": k}
            if not shutil.which("osascript"):
                return {"ok": False, "error": "osascript_not_found"}
            safe_app = _applescript_escape(app_name)
            using = f" using {{{', '.join(mods)}}}" if mods else ""
            low_main = main_key.lower()
            if low_main in _MACOS_KEYCODES:
                action_stmt = f"key code {_MACOS_KEYCODES[low_main]}{using}"
            else:
                action_stmt = f'keystroke "{_applescript_escape(main_key)}"{using}'
            script = (
                f'tell application "{safe_app}" to activate\n'
                f'tell application "System Events" to {action_stmt}'
            )
            try:
                res = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=10)
                return {"ok": res.returncode == 0, "sent": cleaned_keys, "stderr": res.stderr.strip()}
            except subprocess.TimeoutExpired:
                return {"ok": False, "error": "hotkey_timeout"}

        return {"ok": False, "error": "unsupported_platform"}
    finally:
        _exit_ui_turn(resolved_wf, workflow_id)


def _open_file_os(app_name: str, resolved_file: Path) -> dict[str, Any]:
    if is_macos():
        open_bin = shutil.which("open") or "/usr/bin/open"
        proc = subprocess.run(
            [open_bin, "-a", app_name, str(resolved_file)],
            capture_output=True,
            text=True,
            timeout=15,
        )
        if proc.returncode != 0:
            return {"ok": False, "error": "open_failed", "stderr": proc.stderr.strip(), "app_name": app_name}
        return {"ok": True, "platform": "darwin", "app_name": app_name, "file_path": str(resolved_file)}

    if is_windows():
        exe = find_executable([app_name, f"{app_name}.exe"])
        if exe:
            subprocess.Popen([exe, str(resolved_file)])
            return {"ok": True, "platform": "win32", "app_name": app_name, "executable": exe, "file_path": str(resolved_file)}
        os.startfile(str(resolved_file))  # type: ignore[attr-defined]
        return {"ok": True, "platform": "win32", "app_name": app_name, "file_path": str(resolved_file)}

    if is_linux():
        exe = find_executable([app_name, app_name.lower()]) or shutil.which("xdg-open")
        if not exe:
            return {"ok": False, "error": "open_handler_not_found", "app_name": app_name}
        subprocess.Popen([exe, str(resolved_file)])
        return {"ok": True, "platform": "linux", "app_name": app_name, "executable": exe, "file_path": str(resolved_file)}

    return {"ok": False, "error": "unsupported_platform"}


@mcp.tool()
def open_file_in_app(
    app_name: str,
    file_path: str,
    wait_ready_sec: float = 12.0,
    workflow_id: str = "",
) -> dict[str, Any]:
    """Open or import a file directly into a consented desktop app without slow Finder/Explorer dialogs."""
    blocked = _require_consent(app_name)
    if blocked:
        return blocked
    src = Path(file_path).expanduser()
    if src.is_symlink():
        return {"ok": False, "error": "unsafe_symlink", "file_path": file_path}
    if not src.exists():
        return {"ok": False, "error": "file_not_found", "file_path": file_path}

    resolved_wf, lock_err = _enter_ui_turn(app_name, workflow_id)
    if lock_err:
        return lock_err

    t0 = time.monotonic()
    try:
        resolved_file = src.resolve()
        opened = _open_file_os(app_name, resolved_file)
        if not opened.get("ok"):
            return opened

        deadline = time.monotonic() + max(0.5, float(wait_ready_sec or 10.0))
        focused: dict[str, Any] = {"ok": False}
        low = app_name.strip().lower()
        while time.monotonic() < deadline:
            lw = list_windows()
            wins = lw.get("windows") or []
            if any(low in str(w.get("name", "")).lower() or low in str(w.get("window_title", "")).lower() for w in wins if isinstance(w, dict)):
                focused = focus_window(app_name, workflow_id=resolved_wf)
                if focused.get("ok"):
                    break
            time.sleep(0.25)

        return {
            "ok": True,
            "app_name": app_name,
            "file_path": str(resolved_file),
            "window_ready": bool(focused.get("ok")),
            "elapsed_ms": int(round((time.monotonic() - t0) * 1000)),
        }
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "open_timeout", "app_name": app_name}
    except Exception as exc:
        return {"ok": False, "error": "open_failed", "message": str(exc)}
    finally:
        _exit_ui_turn(resolved_wf, workflow_id)


def _snapshot_export_dir(export_dir: Path) -> dict[str, tuple[int, int]]:
    snap: dict[str, tuple[int, int]] = {}
    if not export_dir.is_dir():
        return snap
    for p in export_dir.iterdir():
        try:
            if p.is_file() and not p.name.startswith(".") and not p.name.endswith(".crdownload"):
                st = p.stat()
                snap[str(p)] = (st.st_mtime_ns, st.st_size)
        except OSError:
            continue
    return snap


@mcp.tool()
def run_ui_macro(
    app_name: str,
    steps: list[dict[str, Any]],
    workflow_id: str = "",
    screenshot_before_png: str = "",
    screenshot_after_png: str = "",
    export_dir: str = "",
    export_timeout_sec: float = 45.0,
) -> dict[str, Any]:
    """Execute a bounded multi-step UI macro under one GUI lock with optional screenshots and export watch."""
    blocked = _require_consent(app_name)
    if blocked:
        return blocked
    if not isinstance(steps, list) or not steps:
        return {"ok": False, "error": "empty_steps"}
    if len(steps) > 30:
        return {"ok": False, "error": "too_many_steps", "max_steps": 30}

    resolved_wf, lock_err = _enter_ui_turn(app_name, workflow_id)
    if lock_err:
        return lock_err

    t0 = time.monotonic()
    before_shot = None
    after_shot = None
    results: list[dict[str, Any]] = []
    exp_path = Path(export_dir).expanduser() if export_dir.strip() else None
    before_exports = _snapshot_export_dir(exp_path) if exp_path else {}
    exported_file: str | None = None

    try:
        from common.consent_store import pop_ui_workflow_id, push_ui_workflow_id

        wf_token = push_ui_workflow_id(resolved_wf)
        try:
            if screenshot_before_png:
                from coedit_vision.server import capture_window_and_diff
                before_shot = capture_window_and_diff(screenshot_before_png, window_title=app_name)
                if not before_shot.get("ok"):
                    return {"ok": False, "error": "before_screenshot_failed", "before_screenshot": before_shot}

            for idx, step in enumerate(steps):
                if not isinstance(step, dict):
                    return {"ok": False, "error": "invalid_step", "step_index": idx, "results": results}
                op = str(step.get("op") or "").strip().lower()
                _renew_ui_lock_state(workflow_id=resolved_wf, ttl_sec=45.0)
                if op == "focus":
                    r = focus_window(app_name, workflow_id=resolved_wf)
                elif op == "open_file":
                    r = open_file_in_app(
                        app_name,
                        str(step.get("file_path") or ""),
                        wait_ready_sec=float(step.get("wait_ready_sec") or 10.0),
                        workflow_id=resolved_wf,
                    )
                elif op == "click":
                    r = click_element(
                        app_name,
                        element_name=str(step.get("element_name") or ""),
                        x=step.get("x"),
                        y=step.get("y"),
                        workflow_id=resolved_wf,
                    )
                elif op == "type":
                    r = type_text(app_name, str(step.get("text") or ""), workflow_id=resolved_wf)
                elif op == "hotkey":
                    r = send_hotkey(app_name, list(step.get("keys") or []), workflow_id=resolved_wf)
                elif op == "wait_ms":
                    ms = min(5000, max(10, int(step.get("ms") or 200)))
                    time.sleep(ms / 1000.0)
                    r = {"ok": True, "waited_ms": ms}
                elif op == "screenshot":
                    out_png = str(step.get("output_png") or screenshot_after_png or "").strip()
                    if not out_png:
                        r = {"ok": False, "error": "screenshot_output_png_required"}
                    else:
                        from coedit_vision.server import capture_window_and_diff
                        prev_p = str(step.get("previous_png") or "")
                        r = capture_window_and_diff(out_png, window_title=app_name, previous_png=prev_p)
                        if out_png == screenshot_after_png:
                            after_shot = r
                elif op == "wait_window":
                    w_deadline = time.monotonic() + min(30.0, max(0.5, float(step.get("timeout_sec") or 10.0)))
                    low = app_name.strip().lower()
                    found_win = False
                    while time.monotonic() < w_deadline:
                        wins = list_windows().get("windows") or []
                        if any(low in str(w.get("name", "")).lower() or low in str(w.get("window_title", "")).lower() for w in wins if isinstance(w, dict)):
                            found_win = True
                            break
                        time.sleep(0.25)
                    r = {"ok": found_win, **({} if found_win else {"error": "window_not_found"})}
                elif op == "wait_export":
                    target_dir = Path(str(step.get("export_dir") or export_dir or "")).expanduser()
                    if not str(target_dir):
                        r = {"ok": False, "error": "export_dir_required"}
                    else:
                        target_dir.mkdir(parents=True, exist_ok=True)
                        base_snap = before_exports if exp_path == target_dir else _snapshot_export_dir(target_dir)
                        t_sec = min(120.0, max(1.0, float(step.get("timeout_sec") or export_timeout_sec or 45.0)))
                        e_deadline = time.monotonic() + t_sec
                        last_renew = time.monotonic()
                        cand: Path | None = None
                        last_sz = -1
                        stable = 0
                        while time.monotonic() < e_deadline:
                            if time.monotonic() - last_renew >= 15.0:
                                _renew_ui_lock_state(workflow_id=resolved_wf, ttl_sec=45.0)
                                last_renew = time.monotonic()
                            cur_snap = _snapshot_export_dir(target_dir)
                            changed = [Path(k) for k, v in cur_snap.items() if base_snap.get(k) != v]
                            if changed:
                                changed.sort(key=lambda p: p.stat().st_mtime_ns, reverse=True)
                                cand = changed[0]
                            if cand and cand.is_file():
                                sz = cand.stat().st_size
                                if sz > 0 and sz == last_sz:
                                    stable += 1
                                    if stable >= 2:
                                        exported_file = str(cand.resolve())
                                        break
                                else:
                                    last_sz = sz
                                    stable = 0
                            time.sleep(0.5)
                        r = {
                            "ok": bool(exported_file),
                            "exported_file": exported_file,
                            **({} if exported_file else {"error": "export_not_detected"}),
                        }
                else:
                    r = {"ok": False, "error": "unsupported_macro_op", "op": op}

                results.append({"step_index": idx, "op": op, **r})
                if not r.get("ok"):
                    return {
                        "ok": False,
                        "error": r.get("error") or "macro_step_failed",
                        "failed_step": idx,
                        "steps_completed": idx,
                        "results": results,
                        "before_screenshot": before_shot,
                        "elapsed_ms": int(round((time.monotonic() - t0) * 1000)),
                    }

            if screenshot_after_png and after_shot is None:
                from coedit_vision.server import capture_window_and_diff
                after_shot = capture_window_and_diff(
                    screenshot_after_png,
                    window_title=app_name,
                    previous_png=screenshot_before_png if screenshot_before_png else "",
                )
                if not after_shot.get("ok"):
                    return {
                        "ok": False,
                        "error": "after_screenshot_failed",
                        "steps_completed": len(steps),
                        "results": results,
                        "before_screenshot": before_shot,
                        "after_screenshot": after_shot,
                        "elapsed_ms": int(round((time.monotonic() - t0) * 1000)),
                    }

            return {
                "ok": True,
                "app_name": app_name,
                "steps_completed": len(steps),
                "results": results,
                **({"exported_file": exported_file} if exported_file else {}),
                **({"before_screenshot": before_shot} if before_shot else {}),
                **({"after_screenshot": after_shot} if after_shot else {}),
                "elapsed_ms": int(round((time.monotonic() - t0) * 1000)),
            }
        finally:
            pop_ui_workflow_id(wf_token)
    finally:
        _exit_ui_turn(resolved_wf, workflow_id)


_CDP_BRIDGE_SCRIPT = Path(__file__).with_name("cdp_bridge.mjs")
_BROWSER_READ_ACTIONS = {"status", "list_tabs", "inspect_dom", "wait_selector"}
_BROWSER_WRITE_ACTIONS = {"open_url", "upload_file", "click_text", "screenshot"}


@mcp.tool()
def browser_session_action(
    action: str = "status",
    url: str = "",
    selector: str = 'input[type="file"]',
    file_path: str = "",
    text: str = "",
    screenshot_png: str = "",
    headless: bool = False,
    port: int = 0,
    timeout_sec: float = 15.0,
    workflow_id: str = "",
) -> dict[str, Any]:
    """Drive persistent signed-in Chrome CDP (~/.coedit/browser_profile) for <1s web uploads & fast DOM actions.

    action: status | list_tabs | open_url | upload_file | click_text | inspect_dom | wait_selector | screenshot
    """
    act = str(action or "").strip().lower()
    if act not in (_BROWSER_READ_ACTIONS | _BROWSER_WRITE_ACTIONS):
        return {
            "ok": False,
            "error": "unsupported_browser_action",
            "action": action,
            "supported": sorted(_BROWSER_READ_ACTIONS | _BROWSER_WRITE_ACTIONS),
        }

    is_write = act in _BROWSER_WRITE_ACTIONS
    resolved_wf: str | None = None
    if is_write:
        blocked = _require_consent("browser", required_scope="ui")
        if blocked:
            return blocked
        if not headless:
            resolved_wf, lock_err = _enter_ui_turn("browser", workflow_id)
            if lock_err:
                return lock_err

    node_bin = find_executable(["node", "node.exe", "node.cmd"])
    if not node_bin:
        if resolved_wf:
            _exit_ui_turn(resolved_wf, workflow_id)
        return {"ok": False, "error": "node_not_found"}
    if not _CDP_BRIDGE_SCRIPT.is_file():
        if resolved_wf:
            _exit_ui_turn(resolved_wf, workflow_id)
        return {"ok": False, "error": "cdp_bridge_missing", "path": str(_CDP_BRIDGE_SCRIPT)}

    payload = {
        "action": act,
        "url": url,
        "selector": selector,
        "file_path": file_path,
        "text": text,
        "screenshot_png": screenshot_png,
        "headless": bool(headless),
        "port": int(port or 0),
        "timeout_sec": float(timeout_sec or 15.0),
    }

    try:
        proc = subprocess.run(
            [node_bin, str(_CDP_BRIDGE_SCRIPT), json.dumps(payload)],
            capture_output=True,
            text=True,
            timeout=max(10.0, float(timeout_sec or 15.0) + 15.0),
        )
        raw = proc.stdout.strip()
        if raw.startswith("{"):
            return json.loads(raw)
        return {
            "ok": False,
            "error": "browser_bridge_failed",
            "returncode": proc.returncode,
            "stderr_tail": proc.stderr[-1500:].strip(),
        }
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "browser_action_timeout", "action": act}
    except Exception as exc:
        return {"ok": False, "error": "browser_action_exception", "message": str(exc)}
    finally:
        if resolved_wf:
            _exit_ui_turn(resolved_wf, workflow_id)


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
