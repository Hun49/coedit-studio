"""Stateful creative project lifecycle store under projects/<slug>/."""

from __future__ import annotations

import hmac
import json
import os
import shutil
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from .consent_store import _with_named_mutex, clear_project_qa_state, sha256_hex
from .platform_paths import get_coedit_root, safe_project_dir, safe_project_slug


def _project_json_path(slug: str) -> Path:
    return safe_project_dir(slug) / "project.json"


def _load(path: Path, default: dict[str, Any]) -> dict[str, Any]:
    if path.is_symlink() or not path.exists():
        return dict(default)
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else dict(default)
    except Exception:
        return dict(default)


def _save(path: Path, data: dict[str, Any]) -> None:
    tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(path)


def _save_text(path: Path, text: str) -> None:
    if path.is_symlink():
        path.unlink(missing_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _project_mutex_name(slug: str) -> str:
    return f"proj_{safe_project_slug(slug)}.mutex"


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


def _external_ui_session_file(root: Path) -> Path:
    raw_custom_dir = os.environ.get("COEDIT_UI_SESSIONS_DIR") or ""
    sessions_dir = Path(raw_custom_dir).resolve() if raw_custom_dir.strip() else (Path.home() / ".coedit" / "ui_sessions")
    digest = sha256_hex(str(root.resolve()))
    return sessions_dir / f"{digest}.json"


def _evaluate_session_file(session_file: Path) -> dict[str, Any]:
    if not session_file.exists():
        return {"present": False, "ui_active": False, "ui_verified": False, "source": "agent_reported"}
    try:
        sess = json.loads(session_file.read_text(encoding="utf-8"))
    except Exception:
        return {"present": True, "ui_active": True, "ui_verified": False, "source": "agent_reported", "corrupted": True}

    pid = int(sess.get("pid") or 0)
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


def _resolve_approval_context() -> dict[str, Any]:
    """Determine if a trusted CoEdit UI session is active and whether this call holds its secret."""
    root = get_coedit_root()
    ext_ctx = _evaluate_session_file(_external_ui_session_file(root))
    if ext_ctx.get("ui_active") or ext_ctx.get("corrupted"):
        return {k: v for k, v in ext_ctx.items() if k != "present"}

    local_ctx = _evaluate_session_file(root / ".coedit" / "ui_session.json")
    return {k: v for k, v in local_ctx.items() if k != "present"}


def init_project(slug: str, user_prompt: str = "") -> dict[str, Any]:
    def _op() -> dict[str, Any]:
        proj_dir = safe_project_dir(slug)
        pjson = _project_json_path(slug)
        now = int(time.time() * 1000)
        state = _load(
            pjson,
            {
                "slug": proj_dir.name,
                "created_at_ms": now,
                "phase": "intake",
                "user_prompt": user_prompt,
                "brief_approved": False,
                "midway_preview_approved": False,
                "qa_verified": False,
                "required_capabilities": [],
                "previews": [],
                "outputs": [],
                "approval_sources": {},
                "history": [],
            },
        )
        if user_prompt and not state.get("user_prompt"):
            state["user_prompt"] = user_prompt
        state["updated_at_ms"] = now
        _save(pjson, state)
        return _snapshot_project(proj_dir, state)

    return _with_named_mutex(_project_mutex_name(slug), _op)


def save_brief(
    slug: str,
    plain_english_brief: dict[str, Any],
    technical_spec: dict[str, Any],
    required_capabilities: list[str],
    approved: bool = False,
) -> dict[str, Any]:
    ctx = _resolve_approval_context()
    if approved and ctx["ui_active"] and not ctx["ui_verified"]:
        return {
            "ok": False,
            "error": "ui_approval_required",
            "message": "Cannot pre-approve a brief while CoEdit UI session is active; save brief pending and let the user approve.",
        }

    def _op() -> dict[str, Any]:
        proj_dir = safe_project_dir(slug)
        brief_path = proj_dir / "brief.json"
        now = int(time.time() * 1000)
        brief_payload = {
            "plain_english_brief": plain_english_brief,
            "technical_spec": technical_spec,
            "required_capabilities": required_capabilities,
            "updated_at_ms": now,
        }
        _save(brief_path, brief_payload)

        pjson = _project_json_path(slug)
        state = _load(pjson, {"slug": proj_dir.name, "history": []})
        state["required_capabilities"] = list(required_capabilities)
        state["brief_approved"] = bool(approved)
        state["midway_preview_approved"] = False
        state["qa_verified"] = False
        state["previews"] = []
        state["outputs"] = []
        state["phase"] = "production" if approved else "brief_pending"
        state["updated_at_ms"] = now
        sources = state.setdefault("approval_sources", {})
        if approved:
            sources["brief_approved"] = ctx["source"]
        else:
            sources.pop("brief_approved", None)
        sources.pop("midway_preview", None)
        state.setdefault("history", []).append({
            "event": "brief_saved",
            "approved": bool(approved),
            "approval_source": ctx["source"] if approved else None,
            "ts": now,
        })
        _save(pjson, state)
        return _snapshot_project(proj_dir, state)

    return _with_named_mutex(_project_mutex_name(slug), _op)


def _validate_project_artifacts(proj_dir: Path, artifact_paths: list[str] | None) -> tuple[list[Path], dict[str, Any] | None]:
    if not artifact_paths:
        return [], {"ok": False, "error": "artifact_paths_required"}
    if proj_dir.is_symlink():
        return [], {"ok": False, "error": "unsafe_project_symlink"}
    proj_resolved = proj_dir.resolve()
    resolved_list: list[Path] = []
    for raw in artifact_paths:
        raw_str = str(raw).strip()
        if not raw_str:
            return [], {"ok": False, "error": "empty_artifact_path"}
        p = Path(raw_str)
        lexical = p if p.is_absolute() else (proj_resolved / p)
        if lexical.is_symlink():
            return [], {
                "ok": False,
                "error": "artifact_symlink_rejected",
                "path": raw_str,
                "message": f"Artifact path '{raw_str}' must not be a symbolic link.",
            }
        candidate = lexical.resolve()
        if not candidate.is_relative_to(proj_resolved):
            return [], {
                "ok": False,
                "error": "artifact_outside_project",
                "path": raw_str,
                "message": f"Artifact path '{raw_str}' escapes project folder '{proj_resolved.name}'.",
            }
        if not candidate.is_file() or candidate.stat().st_size <= 0:
            return [], {
                "ok": False,
                "error": "artifact_not_found",
                "path": raw_str,
                "resolved_path": str(candidate),
                "message": f"Artifact '{raw_str}' does not exist or is empty on disk.",
            }
        resolved_list.append(candidate)
    return resolved_list, None


def update_checkpoint(
    slug: str,
    checkpoint: str,
    approved: bool = True,
    artifact_paths: list[str] | None = None,
    notes: str = "",
) -> dict[str, Any]:
    cp = checkpoint.strip().lower()
    if cp not in {"brief_approved", "midway_preview", "final_render", "qa_verified"}:
        return {"ok": False, "error": "unknown_checkpoint", "checkpoint": cp}

    ctx = _resolve_approval_context()
    if cp in {"brief_approved", "midway_preview"} and approved and ctx["ui_active"] and not ctx["ui_verified"]:
        return {
            "ok": False,
            "error": "ui_approval_required",
            "checkpoint": cp,
            "message": f"Checkpoint '{cp}' requires direct user approval via the CoEdit UI control while the desktop session is active.",
        }

    def _op() -> dict[str, Any]:
        proj_dir = safe_project_dir(slug)
        pjson = _project_json_path(slug)
        state = _load(pjson, {"slug": proj_dir.name, "history": []})
        now = int(time.time() * 1000)

        if cp == "brief_approved":
            if not (proj_dir / "brief.json").exists():
                return {"ok": False, "error": "brief_missing", "message": "Save the brief before recording approval."}
            allowed_phases = (
                {"brief_pending", "production"}
                if approved
                else {"brief_pending", "production", "preview_pending", "final_render", "qa_pending", "delivered"}
            )
            if state.get("phase") not in allowed_phases:
                return {"ok": False, "error": "invalid_checkpoint_transition", "phase": state.get("phase"), "checkpoint": cp}
            state["brief_approved"] = approved
            if not approved:
                state["midway_preview_approved"] = False
                state["qa_verified"] = False
                state["previews"] = []
                state["outputs"] = []
                clear_project_qa_state(proj_dir)
            state["phase"] = "production" if approved else "brief_pending"
        elif cp == "midway_preview":
            if not state.get("brief_approved"):
                return {"ok": False, "error": "brief_not_approved"}
            allowed_phases = (
                {"production", "preview_pending"}
                if approved
                else {"production", "preview_pending", "final_render", "qa_pending", "delivered"}
            )
            if state.get("phase") not in allowed_phases:
                return {"ok": False, "error": "invalid_checkpoint_transition", "phase": state.get("phase"), "checkpoint": cp}
            if approved:
                if not artifact_paths:
                    return {"ok": False, "error": "preview_artifact_required"}
                _, err = _validate_project_artifacts(proj_dir, artifact_paths)
                if err:
                    return err
                state["previews"] = list(artifact_paths)
            elif artifact_paths:
                state["previews"] = list(artifact_paths)
            else:
                state["previews"] = []
            state["midway_preview_approved"] = approved
            state["qa_verified"] = False
            state["outputs"] = []
            clear_project_qa_state(proj_dir)
            state["phase"] = "final_render" if approved else "production"
        elif cp == "final_render":
            if not state.get("midway_preview_approved"):
                return {"ok": False, "error": "preview_not_approved"}
            if state.get("phase") not in {"final_render", "qa_pending"}:
                return {"ok": False, "error": "invalid_checkpoint_transition", "phase": state.get("phase"), "checkpoint": cp}
            if not artifact_paths:
                return {"ok": False, "error": "output_artifact_required"}
            _, err = _validate_project_artifacts(proj_dir, artifact_paths)
            if err:
                return err
            state["outputs"] = list(artifact_paths)
            state["qa_verified"] = False
            state["phase"] = "qa_pending"
        elif cp == "qa_verified":
            if not state.get("outputs"):
                return {"ok": False, "error": "final_render_missing"}
            if state.get("phase") != "qa_pending":
                return {"ok": False, "error": "invalid_checkpoint_transition", "phase": state.get("phase"), "checkpoint": cp}
            target_outputs = list(artifact_paths or state.get("outputs") or [])
            resolved_outputs, err = _validate_project_artifacts(proj_dir, target_outputs)
            if err:
                return err
            if approved:
                from .consent_store import verify_project_qa_evidence
                qa_check = verify_project_qa_evidence([str(p) for p in resolved_outputs])
                if not qa_check.get("ok"):
                    return qa_check
            state["qa_verified"] = approved
            state["phase"] = "delivered" if approved else "qa_pending"
            qa_md = proj_dir / "qa-report.md"
            _save_text(
                qa_md,
                f"# CoEdit QA Report ({proj_dir.name})\n\n"
                f"- **Verified**: {approved}\n"
                f"- **Approval Source**: {ctx['source'] if cp in {'brief_approved', 'midway_preview'} else 'qa_evidence_verified'}\n"
                f"- **Artifacts**: {', '.join(target_outputs)}\n"
                f"- **Verified At (ms)**: {now}\n"
                f"- **Notes**: {notes}\n",
            )

        if cp in {"brief_approved", "midway_preview"}:
            state.setdefault("approval_sources", {})[cp] = ctx["source"]

        state["updated_at_ms"] = now
        state.setdefault("history", []).append({
            "event": cp,
            "approved": approved,
            "approval_source": ctx["source"] if cp in {"brief_approved", "midway_preview"} else "system",
            "notes": notes,
            "ts": now,
        })
        _save(pjson, state)
        return _snapshot_project(proj_dir, state)

    return _with_named_mutex(_project_mutex_name(slug), _op)


def reset_project_for_revision(
    slug: str,
    scope: str = "edit_only",
    reason: str = "",
    archive_previous: bool = True,
) -> dict[str, Any]:
    """Archive or delete generated drafts/outputs (never touching inputs/) and rewind project state for remake."""
    clean_scope = scope.strip().lower()
    if clean_scope not in {"edit_only", "full_rescript"}:
        return {"ok": False, "error": "invalid_revision_scope", "scope": scope, "supported": ["edit_only", "full_rescript"]}

    def _op() -> dict[str, Any]:
        proj_dir = safe_project_dir(slug)
        pjson = _project_json_path(slug)
        state = _load(pjson, {"slug": proj_dir.name, "phase": "intake", "history": []})
        now = int(time.time() * 1000)
        cur_rev = int(state.get("revision") or 1)
        next_rev = cur_rev + 1

        archive_dir = proj_dir / "archive" / f"v{cur_rev}"
        archived_rel: list[str] = []
        removed_count = 0

        for bucket in ("working", "preview", "outputs"):
            b_dir = proj_dir / bucket
            if not b_dir.exists():
                continue
            entries = [e for e in b_dir.iterdir() if not e.name.startswith(".")]
            if not entries:
                continue
            if archive_previous:
                dest_bucket = archive_dir / bucket
                if dest_bucket.exists():
                    dest_bucket = proj_dir / "archive" / f"v{cur_rev}_{now}" / bucket
                if dest_bucket.is_symlink():
                    raise ValueError("unsafe_archive_symlink")
                dest_bucket.mkdir(parents=True, exist_ok=True)
                if dest_bucket.resolve() != proj_dir.resolve() / "archive" / dest_bucket.parent.name / bucket and not dest_bucket.resolve().is_relative_to(proj_dir.resolve() / "archive"):
                    raise ValueError("archive_outside_project")
                for item in entries:
                    target = dest_bucket / item.name
                    if item.is_symlink():
                        item.unlink(missing_ok=True)
                        removed_count += 1
                        continue
                    if not item.resolve().is_relative_to(proj_dir.resolve()):
                        raise ValueError("unsafe_project_entry")
                    shutil.move(str(item), str(target))
                    archived_rel.append(str(target.relative_to(proj_dir)))
            else:
                for item in entries:
                    if item.is_symlink():
                        item.unlink(missing_ok=True)
                        removed_count += 1
                        continue
                    if not item.resolve().is_relative_to(proj_dir.resolve()):
                        raise ValueError("unsafe_project_entry")
                    if item.is_dir():
                        shutil.rmtree(item, ignore_errors=True)
                    else:
                        item.unlink(missing_ok=True)
                    removed_count += 1

        cleared_qa = clear_project_qa_state(proj_dir)

        sources = state.setdefault("approval_sources", {})
        sources.pop("midway_preview", None)
        state["midway_preview_approved"] = False
        state["qa_verified"] = False
        state["previews"] = []
        state["outputs"] = []
        state["revision"] = next_rev

        if clean_scope == "full_rescript":
            state["brief_approved"] = False
            sources.pop("brief_approved", None)
            state["phase"] = "brief_pending"
        else:
            state["phase"] = "production" if state.get("brief_approved") else "brief_pending"

        state["updated_at_ms"] = now
        state.setdefault("history", []).append({
            "event": "revision_reset",
            "scope": clean_scope,
            "previous_revision": cur_rev,
            "revision": next_rev,
            "archived_to": str(archive_dir.relative_to(proj_dir)) if (archive_previous and archived_rel) else None,
            "archived_count": len(archived_rel),
            "removed_count": removed_count,
            "cleared_qa_entries": cleared_qa,
            "reason": reason.strip(),
            "ts": now,
        })
        _save(pjson, state)
        snap = _snapshot_project(proj_dir, state)
        snap["ok"] = True
        snap["revision"] = next_rev
        snap["archived_to"] = str(archive_dir.relative_to(proj_dir)) if (archive_previous and archived_rel) else None
        snap["archived_files"] = archived_rel
        return snap

    return _with_named_mutex(_project_mutex_name(slug), _op)


def _snapshot_project(proj_dir: Path, state: dict[str, Any]) -> dict[str, Any]:
    def _list_files(sub: str) -> list[str]:
        d = proj_dir / sub
        if not d.exists():
            return []
        return sorted(str(f) for f in d.iterdir() if f.is_file() and not f.is_symlink() and not f.name.startswith("."))

    return {
        "project_dir": str(proj_dir),
        "state": state,
        "files": {
            "inputs": _list_files("inputs"),
            "working": _list_files("working"),
            "preview": _list_files("preview"),
            "outputs": _list_files("outputs"),
        },
    }


def get_project_snapshot(slug: str) -> dict[str, Any]:
    proj_dir = safe_project_dir(slug)
    state = _load(_project_json_path(slug), {"slug": proj_dir.name, "phase": "intake"})
    return _snapshot_project(proj_dir, state)


def list_projects() -> dict[str, Any]:
    """List all workspace creative projects ordered by most recently updated."""
    projects_root = get_coedit_root() / "projects"
    if not projects_root.exists():
        return {"ok": True, "projects": [], "count": 0}
    items: list[dict[str, Any]] = []
    try:
        real_projects = projects_root.resolve()
    except OSError:
        return {"ok": False, "error": "unsafe_projects_root", "projects": [], "count": 0}
    for entry in projects_root.iterdir():
        if entry.is_symlink() or not entry.is_dir() or entry.name.startswith("."):
            continue
        try:
            if not entry.resolve().is_relative_to(real_projects):
                continue
        except OSError:
            continue
        pjson = entry / "project.json"
        state = _load(pjson, {"slug": entry.name, "phase": "intake", "updated_at_ms": 0})
        outputs_dir = entry / "outputs"
        outputs_count = 0
        if outputs_dir.is_dir() and not outputs_dir.is_symlink():
            outputs_count = len([
                f for f in outputs_dir.iterdir()
                if f.is_file() and not f.is_symlink() and not f.name.startswith(".")
            ])
        items.append({
            "slug": str(state.get("slug") or entry.name),
            "phase": str(state.get("phase") or "intake"),
            "user_prompt": str(state.get("user_prompt") or ""),
            "brief_approved": bool(state.get("brief_approved", False)),
            "midway_preview_approved": bool(state.get("midway_preview_approved", False)),
            "qa_verified": bool(state.get("qa_verified", False)),
            "approval_sources": state.get("approval_sources") or {},
            "updated_at_ms": int(state.get("updated_at_ms") or 0),
            "project_dir": str(entry),
            "outputs_count": outputs_count,
        })
    items.sort(key=lambda item: item["updated_at_ms"], reverse=True)
    return {"ok": True, "projects": items, "count": len(items)}
