"""CoEdit Consented PC & App Control MCP Server (Windows UIA, macOS Accessibility, and Cooperative GUI Lock)."""

from __future__ import annotations

import json
import shutil
import subprocess
import time
from typing import Any

from mcp.server.mcpserver import MCPServer

from common.consent_store import (
    acquire_ui_lock as _acquire_ui_lock_state,
    get_consent_ledger,
    get_ui_lock as _get_ui_lock_state,
    has_user_consent,
    inspect_user_consent,
    release_ui_lock as _release_ui_lock_state,
    resolve_ui_workflow_id,
)
from common.platform_paths import is_linux, is_macos, is_windows

mcp = MCPServer("coedit-pc-control")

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
        if not shutil.which("osascript"):
            return {"ok": False, "platform": "darwin", "error": "osascript_not_found"}
        safe = _applescript_escape(app_name)
        script = f'''
tell application "System Events"
  if not (exists process "{safe}") then return "NOT_RUNNING"
  tell process "{safe}"
    if (count of windows) < 1 then return "NO_WINDOW"
    set out to {{}}
    repeat with elem in entire contents of window 1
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


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
