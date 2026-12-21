"""Tests for Phase 2 specialist plugin subagents, strict plugin validation, and concurrent Single GUI Lock."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
AGENTS_DIR = REPO_ROOT / "plugins" / "coedit" / "agents"


def _parse_frontmatter(md_path: Path) -> dict[str, object]:
    text = md_path.read_text(encoding="utf-8")
    match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---", text)
    assert match, f"Missing YAML frontmatter in {md_path}"
    data: dict[str, object] = {}
    current_key: str | None = None
    for line in match.group(1).splitlines():
        if re.match(r"^\s*-\s+", line) and current_key:
            arr = data.setdefault(current_key, [])
            assert isinstance(arr, list)
            arr.append(re.sub(r"^\s*-\s+", "", line).strip())
            continue
        if ":" in line:
            k, v = line.split(":", 1)
            k = k.strip()
            v = v.strip()
            current_key = k
            if not v:
                data[k] = []
            elif v == "true":
                data[k] = True
            elif v == "false":
                data[k] = False
            else:
                data[k] = v
    return data


def test_five_specialist_plugin_subagents_are_valid() -> None:
    expected = {
        "coedit_media_editor",
        "coedit_3d_artist",
        "coedit_app_controller",
        "coedit_qa_reviewer",
        "coedit_designer",
    }
    found_files = list(AGENTS_DIR.glob("*.md"))
    assert {f.stem for f in found_files} == expected

    for md_path in found_files:
        fm = _parse_frontmatter(md_path)
        assert fm["name"] == md_path.stem
        assert fm["subagent"] is True
        assert fm["mainAgent"] is False
        assert isinstance(fm.get("description"), str) and len(str(fm["description"])) > 20
        # Avoid hardcoded brittle tool lists that can hang subagents across hosts
        assert "tools" not in fm
        expected_model = "flash" if md_path.stem in {"coedit_qa_reviewer", "coedit_app_controller"} else "inherit"
        assert fm.get("model") == expected_model
        for skill_ref in fm.get("skills", []):
            rel = str(skill_ref).lstrip("/")
            assert (REPO_ROOT / rel / "SKILL.md").exists(), f"Missing skill {rel} in {md_path.name}"

    if shutil.which("agy"):
        res = subprocess.run(
            ["agy", "plugin", "validate", "./plugins/coedit", "--strict", "--json"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=20,
        )
        assert res.returncode == 0, res.stderr or res.stdout
        report = json.loads(res.stdout)
        assert report["components"]["agents"] == 5
        assert report["findings"] == []


def test_single_gui_lock_serializes_concurrent_subagents_and_expires_stale(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    from common.consent_store import acquire_ui_lock, get_ui_lock, release_ui_lock

    results: list[dict[str, object]] = []

    def try_worker(idx: int) -> dict[str, object]:
        return acquire_ui_lock(f"worker-{idx}", app_name="CapCut", workflow_id=f"wf-{idx}", ttl_sec=5.0)

    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(try_worker, range(6)))

    winners = [r for r in results if r.get("ok") is True]
    losers = [r for r in results if r.get("error") == "ui_lock_busy"]
    assert len(winners) == 1, f"Expected exactly 1 lock winner, got {results}"
    assert len(losers) == 5

    winner_wf = winners[0]["lock"]["workflow_id"]
    assert release_ui_lock(workflow_id=winner_wf)["ok"] is True
    assert get_ui_lock()["locked"] is False

    # Stale expired lock must auto-clear cleanly so dead workers never deadlock the studio
    short = acquire_ui_lock("worker-stale", app_name="Blender", workflow_id="wf-stale", ttl_sec=0.05)
    assert short["ok"] is True
    time.sleep(0.08)
    assert get_ui_lock()["locked"] is False
    recovered = acquire_ui_lock("worker-next", app_name="Adobe", workflow_id="wf-next", ttl_sec=5.0)
    assert recovered["ok"] is True
    assert release_ui_lock(workflow_id="wf-next")["ok"] is True

    # Empty workflow_id must NOT steal another owner's active lock
    owner_lock = acquire_ui_lock("worker-owner", app_name="CapCut", workflow_id="wf-owner", ttl_sec=10.0)
    assert owner_lock["ok"] is True
    steal = release_ui_lock()
    assert steal["ok"] is False and steal["error"] == "ui_lock_not_owner"
    assert get_ui_lock()["locked"] is True
    assert release_ui_lock(workflow_id="wf-owner")["ok"] is True

    # Corrupted ui_lock.json must fail closed until explicitly forced
    lock_file = tmp_path / ".coedit" / "ui_lock.json"
    lock_file.write_text("{CORRUPTED_LOCK", encoding="utf-8")
    assert get_ui_lock()["locked"] is True
    assert acquire_ui_lock("worker-other", workflow_id="wf-other")["error"] == "corrupted_ui_lock_file"
    assert release_ui_lock(workflow_id="wf-other")["error"] == "corrupted_ui_lock_file"
    assert release_ui_lock(force=True)["ok"] is True
    assert get_ui_lock()["locked"] is False

    # Contended O_EXCL mutex timing out must fail closed (never execute fn unguarded)
    from common.consent_store import _with_lock_mutex

    mutex_path = tmp_path / ".coedit" / "ui_lock.mutex"
    mutex_path.write_text("99999:1", encoding="utf-8")
    ran = []
    mutex_res = _with_lock_mutex(lambda: ran.append(True) or {"ok": True}, timeout_sec=0.05)
    assert mutex_res["ok"] is False and mutex_res["error"] == "ui_lock_mutex_timeout"
    assert not ran
    mutex_path.unlink(missing_ok=True)
