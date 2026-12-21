"""Local state, consent ledger, cooperative GUI lock, and Vision QA tracking stored under .coedit/."""

from __future__ import annotations

import contextvars
import hashlib
import hmac
import json
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from .platform_paths import get_coedit_root

_ACTIVE_UI_WORKFLOW: contextvars.ContextVar[str] = contextvars.ContextVar("coedit_ui_workflow_id", default="")
_STATE_THREAD_LOCK = threading.RLock()

_VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"}
_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff"}
_AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"}
_DIAGNOSTIC_QA_KINDS = {"contact_sheet", "cut_frames", "audio_waveform", "storyboard", "ui_capture"}
ALLOWED_SECRET_KEYS = frozenset({"GEMINI_API_KEY", "HEYGEN_API_KEY", "ELEVENLABS_API_KEY"})

_SCOPE_CAPABILITIES: dict[str, set[str]] = {
    "full": {"ui", "bridge", "draft", "extendscript", "resolve", "live-bpy", "cli", "mcp-factory", "ui-and-bridge", "toolchain"},
    "ui-and-bridge": {"ui", "bridge", "draft", "extendscript", "resolve", "live-bpy", "cli", "mcp-factory", "ui-and-bridge", "toolchain"},
    "ui-only": {"ui"},
    "bridge-only": {"bridge", "live-bpy", "extendscript", "resolve"},
    "draft-only": {"draft"},
    "cli-only": {"cli"},
    "mcp-factory": {"mcp-factory"},
    "toolchain": {"toolchain"},
    "read-only": set(),
}


def resolve_ui_workflow_id(workflow_id: str = "") -> str:
    return (workflow_id or _ACTIVE_UI_WORKFLOW.get() or os.environ.get("COEDIT_UI_WORKFLOW_ID", "")).strip()


def push_ui_workflow_id(workflow_id: str) -> contextvars.Token[str]:
    return _ACTIVE_UI_WORKFLOW.set(workflow_id)


def pop_ui_workflow_id(token: contextvars.Token[str]) -> None:
    _ACTIVE_UI_WORKFLOW.reset(token)


_UMBRELLA_ALIASES: dict[str, set[str]] = {
    "adobe": {"adobe", "photoshop", "adobephotoshop", "aftereffects", "adobeaftereffects", "premierepro", "adobepremierepro", "illustrator", "adobeillustrator"},
    "davinciresolve": {"davinciresolve", "resolve"},
    "capcut": {"capcut", "lveditor"},
}


def _state_dir() -> Path:
    d = get_coedit_root() / ".coedit"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_json(path: Path, default: dict[str, Any]) -> dict[str, Any]:
    if not path.exists():
        return dict(default)
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else dict(default)
    except Exception:
        return dict(default)


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(path)


def normalize_app_key(app_name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", app_name.strip().lower())


def _normalize_scope(scope: str) -> str:
    s = scope.strip().lower()
    if s in _SCOPE_CAPABILITIES:
        return s
    return s or "ui-and-bridge"


def _scope_allows(granted_scope: str, required_scope: str) -> bool:
    if not required_scope:
        return True
    norm_g = _normalize_scope(granted_scope)
    req = required_scope.strip().lower()
    if norm_g == req:
        return True
    allowed = _SCOPE_CAPABILITIES.get(norm_g)
    if allowed is None:
        return False
    return req in allowed


def _with_named_mutex(mutex_name: str, fn: Any, timeout_sec: float = 5.0) -> Any:
    with _STATE_THREAD_LOCK:
        mutex = _state_dir() / mutex_name
        fd: int | None = None
        deadline = time.monotonic() + timeout_sec
        while time.monotonic() < deadline:
            try:
                fd = os.open(str(mutex), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(fd, f"{os.getpid()}:{threading.get_ident()}".encode("utf-8"))
                break
            except FileExistsError:
                try:
                    if time.time() - mutex.stat().st_mtime > 15.0:
                        mutex.unlink(missing_ok=True)
                except Exception:
                    pass
                time.sleep(0.015)
        if fd is None:
            return {
                "ok": False,
                "error": "state_mutex_timeout" if mutex_name != "ui_lock.mutex" else "ui_lock_mutex_timeout",
                "message": f"Timed out acquiring state coordination mutex '{mutex_name}'.",
            }
        try:
            return fn()
        finally:
            try:
                os.close(fd)
            finally:
                mutex.unlink(missing_ok=True)


def _with_lock_mutex(fn: Any, timeout_sec: float = 5.0) -> Any:
    return _with_named_mutex("ui_lock.mutex", fn, timeout_sec=timeout_sec)


def save_preflight_state(report: dict[str, Any]) -> Path:
    path = _state_dir() / "preflight.json"
    status = report.get("status", "blocked")
    payload = {
        "ok": status != "blocked",
        "status": status,
        "timestamp_ms": int(time.time() * 1000),
        "report": report,
    }
    _write_json(path, payload)
    return path


def get_consent_ledger() -> dict[str, Any]:
    path = _state_dir() / "consent.json"
    if not path.exists():
        return {"grants": {}}
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(parsed, dict) and isinstance(parsed.get("grants", {}), dict):
            return parsed
    except Exception:
        pass
    return {"grants": {}, "corrupted": True}


def _find_matching_grant_entry(
    grants: dict[str, Any],
    app_name: str,
    allow_all_desktop_fallback: bool = True,
) -> tuple[str | None, dict[str, Any] | None]:
    raw_key = app_name.strip().lower()
    if raw_key in grants and isinstance(grants[raw_key], dict):
        return raw_key, grants[raw_key]
    norm = normalize_app_key(app_name)
    if not norm:
        return None, None
    for k, v in grants.items():
        if normalize_app_key(k) == norm and isinstance(v, dict):
            return k, v
    for umbrella, members in _UMBRELLA_ALIASES.items():
        if norm in members:
            for alias in members | {umbrella}:
                for k, v in grants.items():
                    if normalize_app_key(k) == alias and isinstance(v, dict):
                        return k, v
    if allow_all_desktop_fallback and isinstance(grants.get("all-desktop-apps"), dict):
        return "all-desktop-apps", grants["all-desktop-apps"]
    return None, None


def inspect_user_consent(
    app_name: str,
    allow_all_desktop_fallback: bool = True,
    required_scope: str = "",
) -> dict[str, Any]:
    """Return consent check status with scope and wildcard attribution."""
    key = app_name.strip().lower()
    if not key:
        return {"granted": False, "error": "app_name_required", "matched_key": None, "granted_by_wildcard": False}
    ledger = get_consent_ledger()
    if ledger.get("corrupted"):
        return {"granted": False, "error": "corrupted_consent_ledger", "matched_key": None, "granted_by_wildcard": False}
    grants = ledger.get("grants", {})
    matched_key, entry = _find_matching_grant_entry(grants, app_name, allow_all_desktop_fallback=allow_all_desktop_fallback)
    if not entry or entry.get("granted") is not True:
        return {
            "granted": False,
            "matched_key": matched_key,
            "granted_by_wildcard": False,
            "scope": entry.get("scope") if isinstance(entry, dict) else None,
            "scope_allowed": False,
        }
    granted_scope = str(entry.get("scope") or "ui-and-bridge")
    scope_ok = _scope_allows(granted_scope, required_scope)
    return {
        "granted": bool(scope_ok),
        "matched_key": matched_key,
        "granted_by_wildcard": matched_key == "all-desktop-apps",
        "scope": granted_scope,
        "required_scope": required_scope or None,
        "scope_allowed": scope_ok,
    }


def has_user_consent(
    app_name: str,
    allow_all_desktop_fallback: bool = True,
    required_scope: str = "",
) -> bool:
    return bool(
        inspect_user_consent(
            app_name,
            allow_all_desktop_fallback=allow_all_desktop_fallback,
            required_scope=required_scope,
        ).get("granted")
    )


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _ui_session_candidates() -> list[Path]:
    root = get_coedit_root()
    real_root = root.resolve()
    raw_custom_dir = os.environ.get("COEDIT_UI_SESSIONS_DIR") or ""
    sessions_dir = Path(raw_custom_dir).resolve() if raw_custom_dir.strip() else (Path.home() / ".coedit" / "ui_sessions")
    digest = hashlib.sha256(str(real_root).encode("utf-8")).hexdigest()
    return [sessions_dir / f"{digest}.json", root / ".coedit" / "ui_session.json"]


def _evaluate_ui_session_file(session_file: Path) -> dict[str, Any]:
    if not session_file.exists():
        return {"present": False, "ui_active": False, "ui_verified": False, "source": "agent_reported"}
    try:
        sess = json.loads(session_file.read_text(encoding="utf-8"))
    except Exception:
        return {"present": True, "ui_active": True, "ui_verified": False, "source": "agent_reported", "corrupted": True}
    try:
        pid = int(sess.get("pid") or 0)
    except Exception:
        pid = 0
    digest = str(sess.get("secret_digest") or "")
    if not pid or not _pid_alive(pid):
        return {"present": True, "ui_active": False, "ui_verified": False, "source": "agent_reported"}
    supplied = os.environ.get("COEDIT_UI_APPROVAL_SECRET", "").strip()
    verified = bool(supplied and digest and hmac.compare_digest(sha256_hex(supplied), digest))
    return {
        "present": True,
        "ui_active": True,
        "ui_verified": verified,
        "source": "desktop_ui" if verified else "agent_reported",
    }


def resolve_ui_approval_context() -> dict[str, Any]:
    """Resolve whether a live desktop session exists and whether this process holds its approval secret."""
    candidates = _ui_session_candidates()
    # Prefer the out-of-workspace mirror so deleting local metadata cannot weaken the gate.
    ext_ctx = _evaluate_ui_session_file(candidates[0])
    if ext_ctx.get("ui_active") or ext_ctx.get("corrupted"):
        return {k: v for k, v in ext_ctx.items() if k != "present"}
    local_ctx = _evaluate_ui_session_file(candidates[1])
    return {k: v for k, v in local_ctx.items() if k != "present"}


def set_user_consent(app_name: str, granted: bool, scope: str = "ui-and-bridge", note: str = "") -> dict[str, Any]:
    key = app_name.strip().lower()
    if not key:
        return {"ok": False, "error": "app_name_required"}

    def _op() -> dict[str, Any]:
        path = _state_dir() / "consent.json"
        ledger = get_consent_ledger()
        if ledger.get("corrupted"):
            ledger = {"grants": {}}
        grants = ledger.setdefault("grants", {})
        grants[key] = {
            "granted": bool(granted),
            "scope": _normalize_scope(scope),
            "note": note,
            "updated_at_ms": int(time.time() * 1000),
        }
        # Clear matching pending requests when a grant decision is recorded from the UI.
        pending = ledger.get("pending")
        if isinstance(pending, list):
            norm = normalize_app_key(key)
            ledger["pending"] = [
                p for p in pending
                if not (isinstance(p, dict) and normalize_app_key(str(p.get("app_name") or "")) == norm)
            ]
        _write_json(path, ledger)
        return ledger

    return _with_named_mutex("consent.mutex", _op)


def request_user_consent(app_name: str, scope: str = "ui-and-bridge", note: str = "") -> dict[str, Any]:
    """Record a pending consent request that only the user can approve in the CoEdit desktop UI."""
    key = app_name.strip().lower()
    if not key:
        return {"ok": False, "error": "app_name_required"}

    def _op() -> dict[str, Any]:
        path = _state_dir() / "consent.json"
        ledger = get_consent_ledger()
        if ledger.get("corrupted"):
            ledger = {"grants": {}}
        now = int(time.time() * 1000)
        pending = list(ledger.get("pending") or []) if isinstance(ledger.get("pending"), list) else []
        norm = normalize_app_key(key)
        existing = next(
            (p for p in pending if isinstance(p, dict) and normalize_app_key(str(p.get("app_name") or "")) == norm),
            None,
        )
        if existing:
            return {"ok": True, "status": "pending_user_approval", "request": existing}
        req = {
            "id": f"consent-{uuid.uuid4().hex[:10]}",
            "app_name": key,
            "scope": _normalize_scope(scope),
            "note": note,
            "status": "pending_user_approval",
            "requested_at_ms": now,
        }
        pending.append(req)
        ledger["pending"] = pending[-50:]
        _write_json(path, ledger)
        return {"ok": True, "status": "pending_user_approval", "request": req}

    return _with_named_mutex("consent.mutex", _op)


def _read_lock_strict(path: Path) -> tuple[dict[str, Any] | None, bool]:
    """Return (lock_dict, is_corrupted). Corrupted lock files fail closed."""
    if not path.exists():
        return None, False
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None, True
    if not isinstance(raw, dict) or not raw or "expires_at_ms" not in raw:
        return None, True
    return raw, False


def get_ui_lock() -> dict[str, Any]:
    def _op() -> dict[str, Any]:
        path = _state_dir() / "ui_lock.json"
        data, corrupted = _read_lock_strict(path)
        if corrupted:
            return {"locked": True, "corrupted": True, "lock": None, "error": "corrupted_ui_lock_file"}
        if not data:
            return {"locked": False, "lock": None}
        now = int(time.time() * 1000)
        if now >= int(data.get("expires_at_ms") or 0):
            path.unlink(missing_ok=True)
            return {"locked": False, "lock": None}
        return {"locked": True, "lock": data}

    res = _with_lock_mutex(_op)
    if res.get("error") == "ui_lock_mutex_timeout":
        return {"locked": True, "lock": None, "error": "ui_lock_mutex_timeout"}
    return res


def acquire_ui_lock(
    owner: str,
    app_name: str = "",
    workflow_id: str = "",
    ttl_sec: float = 45.0,
) -> dict[str, Any]:
    """Acquire the cooperative desktop Single GUI Lock under .coedit/ui_lock.json."""
    if ttl_sec <= 0:
        return {"ok": False, "error": "invalid_ttl"}

    effective_wf = resolve_ui_workflow_id(workflow_id)

    def _op() -> dict[str, Any]:
        path = _state_dir() / "ui_lock.json"
        now = int(time.time() * 1000)
        cur, corrupted = _read_lock_strict(path)
        if corrupted:
            return {
                "ok": False,
                "error": "corrupted_ui_lock_file",
                "message": "ui_lock.json is damaged; failing closed. Inspect or release with force=True once idle.",
            }
        if cur and now < int(cur.get("expires_at_ms") or 0):
            cur_wf = str(cur.get("workflow_id") or "")
            same_wf = bool(effective_wf and cur_wf and cur_wf == effective_wf)
            if not same_wf:
                return {
                    "ok": False,
                    "error": "ui_lock_busy",
                    "holder": cur,
                    "message": (
                        f"Desktop GUI lock is currently held by '{cur.get('owner')}' "
                        f"for '{cur.get('app_name') or 'desktop'}'. Wait briefly or pass matching workflow_id."
                    ),
                }
        lock_doc = {
            "owner": owner,
            "app_name": app_name,
            "workflow_id": effective_wf or f"{owner}:{os.getpid()}:{uuid.uuid4().hex[:6]}",
            "pid": os.getpid(),
            "acquired_at_ms": cur.get("acquired_at_ms") if cur and now < int(cur.get("expires_at_ms") or 0) else now,
            "expires_at_ms": now + int(round(ttl_sec * 1000)),
        }
        _write_json(path, lock_doc)
        return {"ok": True, "lock": lock_doc}

    return _with_lock_mutex(_op)


def release_ui_lock(workflow_id: str = "", force: bool = False) -> dict[str, Any]:
    effective_wf = resolve_ui_workflow_id(workflow_id)

    def _op() -> dict[str, Any]:
        path = _state_dir() / "ui_lock.json"
        cur, corrupted = _read_lock_strict(path)
        if corrupted:
            if force:
                path.unlink(missing_ok=True)
                return {"ok": True, "released": True, "reason": "forced_corrupt_cleanup"}
            return {
                "ok": False,
                "error": "corrupted_ui_lock_file",
                "message": "ui_lock.json is damaged; pass force=True to clear it.",
            }
        if not cur:
            return {"ok": True, "released": False, "reason": "not_locked"}
        now = int(time.time() * 1000)
        if now >= int(cur.get("expires_at_ms") or 0):
            path.unlink(missing_ok=True)
            return {"ok": True, "released": True, "reason": "expired", "previous_holder": cur}
        cur_wf = str(cur.get("workflow_id") or "")
        if not force and (not effective_wf or not cur_wf or cur_wf != effective_wf):
            return {
                "ok": False,
                "error": "ui_lock_not_owner",
                "holder": cur,
                "message": "A matching workflow_id (or force=True) is required to release an active GUI lock.",
            }
        path.unlink(missing_ok=True)
        return {"ok": True, "released": True, "previous_holder": cur}

    return _with_lock_mutex(_op)


def renew_ui_lock(workflow_id: str = "", ttl_sec: float = 45.0) -> dict[str, Any]:
    """Extend the cooperative GUI lock lease for long-running UI/export actions."""
    if ttl_sec <= 0:
        return {"ok": False, "error": "invalid_ttl"}
    effective_wf = resolve_ui_workflow_id(workflow_id)

    def _op() -> dict[str, Any]:
        path = _state_dir() / "ui_lock.json"
        cur, corrupted = _read_lock_strict(path)
        if corrupted:
            return {"ok": False, "error": "corrupted_ui_lock_file"}
        if not cur:
            return {"ok": False, "error": "ui_lock_not_held"}
        now = int(time.time() * 1000)
        if now >= int(cur.get("expires_at_ms") or 0):
            return {"ok": False, "error": "ui_lock_expired"}
        cur_wf = str(cur.get("workflow_id") or "")
        if not effective_wf or not cur_wf or cur_wf != effective_wf:
            return {"ok": False, "error": "ui_lock_not_owner", "holder": cur}
        cur["expires_at_ms"] = now + int(round(ttl_sec * 1000))
        cur["renewed_at_ms"] = now
        _write_json(path, cur)
        return {"ok": True, "lock": cur}

    return _with_lock_mutex(_op)


def required_qa_kind_for_path(target_path: str | Path) -> str | None:
    ext = Path(target_path).suffix.lower()
    if ext in _VIDEO_EXTS:
        return "video_qc"
    if ext in _IMAGE_EXTS:
        return "image_metrics"
    if ext in _AUDIO_EXTS:
        return "audio_qc"
    return None


def _target_stat(target_path: str) -> tuple[str, int | None, int | None]:
    p = Path(target_path)
    resolved = str(p.resolve())
    if p.exists() and p.is_file():
        st = p.stat()
        return resolved, int(st.st_mtime * 1000), int(st.st_size)
    return resolved, None, None


def record_qa_verification(target_path: str, kind: str, summary: dict[str, Any]) -> Path:
    def _op() -> Path:
        path = _state_dir() / "qa_state.json"
        state = _read_json(path, {"history": [], "targets": {}})
        now = int(time.time() * 1000)
        resolved, mtime_ms, size_bytes = _target_stat(target_path)
        diagnostic_only = bool(summary.get("diagnostic_only", kind in _DIAGNOSTIC_QA_KINDS))
        raw_passed = bool(summary.get("passed", False if diagnostic_only else True))

        state["last_verified_ms"] = now
        if raw_passed and not diagnostic_only:
            state["last_passed_ms"] = now

        targets = state.setdefault("targets", {})
        t_entry = targets.get(resolved) or {"checks": {}}
        checks = t_entry.setdefault("checks", {})
        checks[kind] = {
            "timestamp_ms": now,
            "passed": False if diagnostic_only else raw_passed,
            "diagnostic_only": diagnostic_only,
            "generated": bool(raw_passed) if diagnostic_only else None,
            "target_mtime_ms": mtime_ms,
            "target_size": size_bytes,
        }

        non_diag_checks = {k: c for k, c in checks.items() if not c.get("diagnostic_only")}
        req_kind = required_qa_kind_for_path(resolved)
        has_req = (
            req_kind in non_diag_checks and bool(non_diag_checks[req_kind].get("passed"))
            if req_kind
            else bool(non_diag_checks)
        )
        all_non_diag_passed = bool(non_diag_checks) and all(bool(c.get("passed")) for c in non_diag_checks.values())
        entry_passed = bool(has_req and all_non_diag_passed)

        t_entry["target_path"] = resolved
        t_entry["last_verified_ms"] = now
        t_entry["last_kind"] = kind
        t_entry["last_check_passed"] = False if diagnostic_only else raw_passed
        t_entry["passed"] = entry_passed
        t_entry["required_check"] = req_kind
        t_entry["target_mtime_ms"] = mtime_ms
        t_entry["target_size"] = size_bytes
        if entry_passed and not diagnostic_only:
            t_entry["last_passed_ms"] = now
        targets[resolved] = t_entry

        # Lazily prune missing files past 10m grace period and bound total targets (LRU cap 200)
        stale_cutoff_ms = now - (10 * 60 * 1000)
        for old_key in list(targets.keys()):
            if old_key == resolved:
                continue
            entry = targets.get(old_key) or {}
            last_ms = int(entry.get("last_verified_ms") or 0)
            if last_ms < stale_cutoff_ms and not Path(old_key).exists():
                targets.pop(old_key, None)
        if len(targets) > 200:
            sorted_keys = sorted(
                targets.keys(),
                key=lambda k: int((targets.get(k) or {}).get("last_verified_ms") or 0),
                reverse=True,
            )
            state["targets"] = {k: targets[k] for k in sorted_keys[:200]}

        history = state.setdefault("history", [])
        history.append({
            "timestamp_ms": now,
            "target_path": resolved,
            "kind": kind,
            "diagnostic_only": diagnostic_only,
            "passed": False if diagnostic_only else raw_passed,
            "target_mtime_ms": mtime_ms,
            "target_size": size_bytes,
            "summary": summary,
        })
        state["history"] = history[-100:]
        _write_json(path, state)
        return path

    return _with_named_mutex("qa_state.mutex", _op)


def clear_project_qa_state(project_dir: str | Path) -> int:
    """Remove recorded QA target verdicts belonging to a project directory on remake/reset."""
    proj_resolved = Path(project_dir).resolve()

    def _op() -> int:
        qa_path = _state_dir() / "qa_state.json"
        if not qa_path.exists():
            return 0
        state = _read_json(qa_path, {"history": [], "targets": {}})
        targets = dict(state.get("targets") or {})
        removed = 0
        for key in list(targets.keys()):
            try:
                if Path(key).resolve().is_relative_to(proj_resolved):
                    targets.pop(key, None)
                    removed += 1
            except Exception:
                continue
        if removed:
            state["targets"] = targets
            _write_json(qa_path, state)
        return removed

    return int(_with_named_mutex("qa_state.mutex", _op) or 0)


def verify_project_qa_evidence(artifact_paths: list[str]) -> dict[str, Any]:
    """Verify every output artifact exists on disk and has current, passing type-matched Vision QA evidence."""
    if not artifact_paths:
        return {"ok": False, "error": "qa_artifact_paths_required"}

    qa_path = _state_dir() / "qa_state.json"
    if not qa_path.exists():
        return {"ok": False, "error": "qa_verification_missing", "path": artifact_paths[0]}
    try:
        state = json.loads(qa_path.read_text(encoding="utf-8"))
        if not isinstance(state, dict):
            return {"ok": False, "error": "corrupted_qa_state"}
    except Exception:
        return {"ok": False, "error": "corrupted_qa_state"}

    targets = state.get("targets") or {}
    verified: list[str] = []

    for ap in artifact_paths:
        p = Path(ap)
        resolved = str(p.resolve())
        if not p.is_file() or p.stat().st_size <= 0:
            return {"ok": False, "error": "artifact_not_found", "path": ap}
        st = p.stat()
        cur_mtime = int(st.st_mtime * 1000)
        cur_size = int(st.st_size)
        req_kind = required_qa_kind_for_path(p)

        entry = targets.get(resolved)
        if not entry:
            return {
                "ok": False,
                "error": "qa_verification_missing",
                "path": ap,
                "required_check": req_kind,
                "message": f"No coedit-vision QA verification record exists for '{ap}'. Run coedit-vision tools on it first.",
            }

        checks = entry.get("checks") or {}
        non_diag = {k: v for k, v in checks.items() if isinstance(v, dict) and not v.get("diagnostic_only")}
        failed_kinds = [k for k, v in non_diag.items() if v.get("passed") is not True]
        if failed_kinds:
            return {
                "ok": False,
                "error": "qa_verification_failed",
                "path": ap,
                "failed_checks": failed_kinds,
                "message": f"Vision QA check(s) {failed_kinds} failed for '{ap}'. Fix issues and re-run coedit-vision.",
            }

        if req_kind:
            req_record = non_diag.get(req_kind)
            if not req_record:
                return {
                    "ok": False,
                    "error": "qa_required_check_missing",
                    "path": ap,
                    "required_check": req_kind,
                    "recorded_checks": sorted(checks.keys()),
                    "message": (
                        f"'{ap}' requires a passing '{req_kind}' check before delivery; "
                        f"diagnostic/other records {sorted(checks.keys())} are insufficient."
                    ),
                }
            rec_size = req_record.get("target_size")
            rec_mtime = req_record.get("target_mtime_ms")
            if (rec_size is not None and cur_size != int(rec_size)) or (
                rec_mtime is not None and cur_mtime > int(rec_mtime) + 50
            ):
                return {
                    "ok": False,
                    "error": "qa_verification_stale",
                    "path": ap,
                    "required_check": req_kind,
                    "message": f"Artifact '{ap}' was modified after its last passing '{req_kind}' check.",
                }
        else:
            if not non_diag:
                return {
                    "ok": False,
                    "error": "qa_required_check_missing",
                    "path": ap,
                    "recorded_checks": sorted(checks.keys()),
                    "message": f"No non-diagnostic Vision QA check recorded for '{ap}'.",
                }
            for cname, rec in non_diag.items():
                rec_size = rec.get("target_size")
                rec_mtime = rec.get("target_mtime_ms")
                if (rec_size is not None and cur_size != int(rec_size)) or (
                    rec_mtime is not None and cur_mtime > int(rec_mtime) + 50
                ):
                    return {
                        "ok": False,
                        "error": "qa_verification_stale",
                        "path": ap,
                        "check": cname,
                        "message": f"Artifact '{ap}' was modified after '{cname}' ran.",
                    }

        if not bool(entry.get("passed", False)):
            return {
                "ok": False,
                "error": "qa_verification_failed",
                "path": ap,
                "message": f"Latest Vision QA state for '{ap}' is not passing.",
            }
        verified.append(resolved)

    return {"ok": True, "verified_targets": verified}


def get_or_create_blender_bridge_token() -> tuple[str, Path]:
    """Load or create a user-scoped 0600 auth token shared between coedit-blender and Blender addon."""
    env_tok = os.environ.get("COEDIT_BLENDER_BRIDGE_TOKEN", "").strip()
    tok_file = Path.home() / ".coedit" / "blender_bridge.token"
    if env_tok:
        return env_tok, tok_file
    if tok_file.exists():
        existing = tok_file.read_text(encoding="utf-8").strip()
        if len(existing) >= 32:
            return existing, tok_file
    tok_file.parent.mkdir(parents=True, exist_ok=True)
    token = uuid.uuid4().hex + uuid.uuid4().hex
    tok_file.write_text(token + "\n", encoding="utf-8")
    try:
        os.chmod(tok_file, 0o600)
    except OSError:
        pass
    return token, tok_file


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def load_coedit_secrets() -> dict[str, str]:
    """Read allowlisted key=value pairs from .coedit/secrets.env without logging or exposing raw secrets."""
    sec_file = _state_dir() / "secrets.env"
    if not sec_file.exists():
        return {}
    out: dict[str, str] = {}
    try:
        for raw_line in sec_file.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            key = k.strip()
            val = v.strip().strip('"').strip("'")
            if key and key in ALLOWED_SECRET_KEYS:
                out[key] = val
    except Exception:
        return {}
    return out


def resolve_coedit_secret(key: str) -> str:
    """Resolve secret from .coedit/secrets.env first (UI Settings vault), falling back to process env."""
    vault_val = load_coedit_secrets().get(key, "").strip()
    if vault_val:
        return vault_val
    return os.environ.get(key, "").strip()


def save_coedit_secrets(updates: dict[str, str]) -> dict[str, bool]:
    """Safely update allowlisted keys in .coedit/secrets.env with 0600 permissions; empty values clear keys."""
    allowed_updates: dict[str, str] = {}
    rejected: list[str] = []
    for raw_k, raw_v in (updates or {}).items():
        raw_trimmed = str(raw_k or "").strip()
        if not raw_trimmed:
            continue
        key = re.sub(r"[^A-Za-z0-9_]+", "", raw_trimmed)
        if not key or key not in ALLOWED_SECRET_KEYS:
            rejected.append(key or raw_trimmed)
            continue
        allowed_updates[key] = str(raw_v or "").replace("\r", "").replace("\n", "").strip()
    if rejected:
        raise ValueError(f"disallowed_secret_key: {', '.join(rejected)}")

    def _op() -> dict[str, bool]:
        sec_file = _state_dir() / "secrets.env"
        cur = load_coedit_secrets()
        touched: set[str] = set()
        for key, val in allowed_updates.items():
            touched.add(key)
            if val:
                cur[key] = val
            else:
                cur.pop(key, None)
        lines = [f"{k}={v}" for k, v in sorted(cur.items())]
        tmp = sec_file.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(sec_file)
        try:
            os.chmod(sec_file, 0o600)
        except OSError:
            pass
        return {k: bool(cur.get(k)) for k, v in []} if not (touched | set(cur.keys())) else {
            k: bool(cur.get(k)) for k in sorted(touched | set(cur.keys()))
        }

    return _with_named_mutex("secrets.mutex", _op)


_DEFAULT_OFFICIAL_NPM_PACKAGES = {
    "opencode-ai",
    "@google/gemini-cli",
    "rea-agents",
    "remotion",
    "@remotion/cli",
    "playwright",
    "@playwright/cli",
    "skills",
    "tsx",
}

_DEFAULT_OFFICIAL_RUNTIMES = {
    "node",
    "uv",
    "ffmpeg",
    "venv",
    "playwright",
    "faster_whisper",
    "rea",
    "opencode",
    "gemini_cli",
}


def _load_trust_policy() -> tuple[list[dict[str, Any]], set[str], set[str]]:
    cat_path = get_coedit_root() / "skills" / "external-catalog.json"
    items: list[dict[str, Any]] = []
    official_npm = set(_DEFAULT_OFFICIAL_NPM_PACKAGES)
    official_runtimes = set(_DEFAULT_OFFICIAL_RUNTIMES)
    if cat_path.is_file():
        try:
            cat = json.loads(cat_path.read_text(encoding="utf-8"))
            items = list(cat.get("recommended_external") or cat.get("packages") or [])
            if isinstance(cat.get("official_npm_packages"), list) and cat["official_npm_packages"]:
                official_npm = {str(x).strip() for x in cat["official_npm_packages"] if str(x).strip()}
            if isinstance(cat.get("official_runtimes"), list) and cat["official_runtimes"]:
                official_runtimes = {str(x).strip() for x in cat["official_runtimes"] if str(x).strip()}
        except Exception:
            pass
    return items, official_npm, official_runtimes


def _classify_capability_trust(kind: str, source: str) -> str:
    clean_source = source.strip()
    items, official_npm, official_runtimes = _load_trust_policy()
    for item in items:
        pkg = str(item.get("package") or "")
        short = pkg.split("@")[1] if "@" in pkg else pkg
        if clean_source in {item.get("id"), pkg, short, item.get("url"), item.get("repo")}:
            return "verified_catalog"
    if kind in {"npm_tool", "cli"}:
        base_pkg = re.sub(r"(?<!^)@.*$", "", clean_source)
        if base_pkg in official_npm:
            return "official_registry"
    if kind == "runtime" and clean_source in official_runtimes:
        return "official_registry"
    return "external_unverified"


def list_capability_requests() -> dict[str, Any]:
    req_data = _read_json(_state_dir() / "capability_requests.json", {"requests": []})
    inst_data = _read_json(_state_dir() / "installed_capabilities.json", {"items": []})
    return {
        "requests": req_data.get("requests", []),
        "installed": inst_data.get("items", []),
    }


def create_capability_request(
    kind: str,
    name: str,
    source: str,
    reason: str,
    destination: str = "",
    license_note: str = "",
    origin_slug: str = "",
) -> dict[str, Any]:
    clean_kind = kind.strip().lower()
    if clean_kind not in {"skill", "npm_tool", "plugin", "cli", "runtime"}:
        return {"ok": False, "error": "unsupported_capability_kind", "kind": kind}
    if not name.strip() or not source.strip() or not reason.strip():
        return {"ok": False, "error": "missing_required_fields"}

    def _op() -> dict[str, Any]:
        req_file = _state_dir() / "capability_requests.json"
        data = _read_json(req_file, {"requests": []})
        requests = list(data.get("requests") or [])
        for existing in requests:
            if (
                existing.get("status") == "pending"
                and existing.get("kind") == clean_kind
                and existing.get("name") == name.strip()
                and existing.get("source") == source.strip()
            ):
                return {"ok": True, "already_pending": True, "request": existing}

        default_dest = {
            "skill": f".agents/skills/{name.strip().lower()}",
            "npm_tool": "~/.coedit/tools/npm-global/",
            "cli": "~/.coedit/tools/bin/",
            "plugin": "host plugin registry",
            "runtime": "~/.coedit/tools/",
        }[clean_kind]
        trust_tier = _classify_capability_trust(clean_kind, source.strip())
        now = int(time.time() * 1000)
        entry = {
            "id": f"cap-{uuid.uuid4().hex[:10]}",
            "kind": clean_kind,
            "name": name.strip(),
            "source": source.strip(),
            "reason": reason.strip(),
            "destination": destination.strip() or default_dest,
            "license_note": license_note.strip() or ("Verify external license before commercial distribution." if trust_tier == "external_unverified" else "Official / catalog source"),
            "trust_tier": trust_tier,
            "originSlug": (origin_slug or os.environ.get("COEDIT_PROJECT_SLUG", "")).strip() or None,
            "status": "pending",
            "created_at_ms": now,
            "updated_at_ms": now,
        }
        requests.append(entry)
        _write_json(req_file, {"requests": requests[-100:]})
        return {"ok": True, "request": entry}

    return _with_named_mutex("capabilities.mutex", _op)


def decide_capability_request(
    request_id: str,
    approved: bool,
    decided_by: str = "desktop_ui",
    note: str = "",
) -> dict[str, Any]:
    def _op() -> dict[str, Any]:
        req_file = _state_dir() / "capability_requests.json"
        data = _read_json(req_file, {"requests": []})
        requests = list(data.get("requests") or [])
        target = next((r for r in requests if r.get("id") == request_id), None)
        if not target:
            return {"ok": False, "error": "capability_request_not_found", "request_id": request_id}
        target["status"] = "approved" if approved else "denied"
        target["decided_by"] = decided_by
        target["decision_note"] = note
        target["updated_at_ms"] = int(time.time() * 1000)
        _write_json(req_file, {"requests": requests})
        return {"ok": True, "request": target}

    return _with_named_mutex("capabilities.mutex", _op)
