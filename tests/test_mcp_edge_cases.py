"""Unit and integration edge-case tests for CoEdit Python MCP servers and common state stores."""

from __future__ import annotations

import json
import subprocess
import threading
import time
from pathlib import Path

import pytest

import common.consent_store as cs
import common.platform_paths as pp
import common.project_store as ps
import coedit_media.server as media_srv
import coedit_pc_control.server as pc_srv
import coedit_resolve.server as resolve_srv
import coedit_vision.server as vision_srv


def test_get_coedit_root_preserves_trailing_space_in_workspace_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Arrange
    spaced = tmp_path / "CoEdit "
    spaced.mkdir(parents=True)
    monkeypatch.setenv("COEDIT_ROOT", str(spaced))

    # Act
    resolved = pp.get_coedit_root()

    # Assert
    assert resolved == spaced.resolve()
    assert resolved.name == "CoEdit "


@pytest.mark.parametrize(
    ("speed", "expected"),
    [
        (1.0, "anull"),
        (0.25, "atempo=0.5,atempo=0.5000"),
        (0.2, "atempo=0.5,atempo=0.5,atempo=0.8000"),
        (4.0, "atempo=2.0,atempo=2.0000"),
    ],
)
def test_atempo_chain_parametrized_bounds(speed: float, expected: str) -> None:
    # Act / Assert
    assert media_srv._atempo_chain(speed) == expected


def test_concat_file_line_escapes_quotes_and_spaces(tmp_path: Path) -> None:
    # Arrange
    clip = tmp_path / "take one 'hero'.mp4"
    clip.write_bytes(b"0")

    # Act
    line = media_srv._concat_file_line(clip)

    # Assert
    assert line.startswith("file '")
    assert r"'\''hero'\''" in line
    assert "take one " in line


def test_checkpoint_transitions_path_escape_and_revision_inputs_preserved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Arrange
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    ps.init_project("edge-demo", "Make a product teaser")
    inp = tmp_path / "projects" / "edge-demo" / "inputs" / "raw.txt"
    inp.write_text("source material", encoding="utf-8")

    # Unknown checkpoint & invalid phase jumps rejected
    unknown = ps.update_checkpoint("edge-demo", "unknown_gate", True)
    assert unknown["error"] == "unknown_checkpoint"

    early_final = ps.update_checkpoint("edge-demo", "final_render", True, ["outputs/out.mp4"])
    assert early_final["error"] == "preview_not_approved"

    early_qa = ps.update_checkpoint("edge-demo", "qa_verified", True, ["outputs/out.mp4"])
    assert early_qa["error"] == "final_render_missing"

    # Brief must be saved & approved before midway_preview; escape paths must be blocked
    ps.save_brief(
        "edge-demo",
        {"goal": "Teaser"},
        {"aspect": "9:16"},
        ["shortform_9x16"],
        approved=False,
    )
    ps.update_checkpoint("edge-demo", "brief_approved", True)
    outside = tmp_path / "outside.png"
    outside.write_bytes(b"x")
    escape_res = ps.update_checkpoint("edge-demo", "midway_preview", True, ["../outside.png"])
    assert escape_res["error"] == "artifact_outside_project"

    prev_file = tmp_path / "projects" / "edge-demo" / "preview" / "rough.png"
    prev_file.write_bytes(b"123")
    ps.update_checkpoint("edge-demo", "midway_preview", True, ["preview/rough.png"])

    # Invalid revision scope rejected; valid multi-revision preserves inputs/
    bad_rev = ps.reset_project_for_revision("edge-demo", scope="bad_scope")
    assert bad_rev["error"] == "invalid_revision_scope"

    rev2 = ps.reset_project_for_revision("edge-demo", scope="edit_only", reason="Faster hook")
    assert rev2["ok"] is True
    assert rev2["revision"] == 2
    assert inp.exists()


def test_ui_lock_edge_cases_and_corrupted_state_fail_closed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Arrange
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    coedit_dir = tmp_path / ".coedit"
    coedit_dir.mkdir(parents=True)

    # Act / Assert
    assert cs.acquire_ui_lock("agent", ttl_sec=0)["error"] == "invalid_ttl"
    assert cs.release_ui_lock(force=False)["released"] is False

    # Corrupted lock file fails closed across read/acquire until forced
    (coedit_dir / "ui_lock.json").write_text("{broken", encoding="utf-8")
    assert cs.get_ui_lock()["error"] == "corrupted_ui_lock_file"
    assert cs.acquire_ui_lock("agent")["error"] == "corrupted_ui_lock_file"
    assert cs.release_ui_lock(force=False)["error"] == "corrupted_ui_lock_file"
    assert cs.release_ui_lock(force=True)["released"] is True

    # Wrong workflow_id cannot steal active lock
    acq = cs.acquire_ui_lock("owner-1", app_name="Blender", workflow_id="wf-a", ttl_sec=30)
    assert acq["ok"] is True
    assert cs.release_ui_lock(workflow_id="wf-b")["error"] == "ui_lock_not_owner"
    assert cs.release_ui_lock(workflow_id="wf-a")["released"] is True


def test_vision_and_media_error_paths_and_timeline_interchange_with_spaces(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Arrange
    ws = tmp_path / "spaced dir "
    ws.mkdir(parents=True)
    monkeypatch.setenv("COEDIT_ROOT", str(ws))

    # Act / Assert — Vision missing & corrupted inputs
    assert vision_srv.inspect_video_qc(str(ws / "missing.mp4"))["error"] == "file_not_found"
    assert vision_srv.inspect_video_qc(str(ws / "missing.mp4"), expected_aspect="7:3")["error"] == "unsupported_expected_aspect"
    assert vision_srv.inspect_image_metrics(str(ws / "missing.png"))["error"] == "file_not_found"
    assert vision_srv.inspect_audio_qc(str(ws / "missing.wav"))["error"] == "file_not_found"

    bad_img = ws / "corrupt.png"
    bad_img.write_bytes(b"not-an-image")
    assert vision_srv.inspect_image_metrics(str(bad_img))["error"] == "invalid_image_file"

    # Media validation + thumbnail + FCPXML/OTIO interchange with spaces
    assert media_srv.probe_media(str(ws / "absent.mp4"))["error"] == "file_not_found"
    assert media_srv.trim_concat_and_reframe([], str(ws / "out.mp4"))["error"] == "empty_clips"
    assert media_srv.create_thumbnail_or_poster(str(ws / "bad.png"), width=0, height=720)["error"] == "invalid_dimensions"

    poster_path = ws / "hero poster.png"
    poster = media_srv.create_thumbnail_or_poster(
        str(poster_path),
        width=640,
        height=360,
        title_text="COEDIT AUDIT",
        subtitle_text="Unit + Integration",
    )
    assert poster["ok"] is True
    iqc = vision_srv.inspect_image_metrics(str(poster_path))
    assert iqc["ok"] is True
    assert iqc["passed"] is True

    fake_clip = ws / "scene clip.mp4"
    fake_clip.write_bytes(b"0" * 64)
    fcpxml_out = ws / "timeline.fcpxml"
    otio_out = ws / "timeline.otio"
    res_fcp = media_srv.export_timeline_interchange([{"path": str(fake_clip), "duration_sec": 3.0}], str(fcpxml_out), format="fcpxml")
    res_otio = media_srv.export_timeline_interchange([{"path": str(fake_clip), "duration_sec": 3.0}], str(otio_out), format="otio")
    assert res_fcp["ok"] is True and "<fcpxml" in fcpxml_out.read_text(encoding="utf-8")
    assert res_otio["ok"] is True and json.loads(otio_out.read_text(encoding="utf-8"))["OTIO_SCHEMA"] == "Timeline.1"


def test_pc_control_and_resolve_input_validation_gates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Arrange
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    cs.set_user_consent("davinci_resolve", True, scope="resolve")
    cs.set_user_consent("Notepad", True, scope="ui")

    # Act / Assert
    assert resolve_srv.import_and_build_timeline(timeline_name="Demo")["error"] == "provide_media_paths_or_fcpxml_path"
    assert resolve_srv.import_and_build_timeline(timeline_name="  ", media_paths=["clip.mp4"])["error"] == "timeline_name_required"
    res_missing = resolve_srv.import_and_build_timeline(
        timeline_name="Demo",
        fcpxml_path=str(tmp_path / "missing.fcpxml"),
    )
    assert res_missing["ok"] is False
    assert res_missing["error"] == "file_not_found"
    res_missing_media = resolve_srv.import_and_build_timeline(
        timeline_name="Demo",
        media_paths=[str(tmp_path / "absent.mp4")],
    )
    assert res_missing_media["ok"] is False
    assert res_missing_media["error"] == "missing_media"

    bad_click = pc_srv.click_element("Notepad", x=-5, y=10)
    assert bad_click["error"] == "invalid_coordinates"
    assert pc_srv.type_text("Notepad", "")["error"] == "empty_text"
    assert pc_srv.send_hotkey("Notepad", [])["error"] == "keys_required"


def test_shared_trust_policy_from_external_catalog(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Arrange: custom skills/external-catalog.json overrides Python official trust lists cleanly
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    skills_dir = tmp_path / "skills"
    skills_dir.mkdir(parents=True)
    (skills_dir / "external-catalog.json").write_text(
        json.dumps({
            "official_npm_packages": ["custom-official-cli"],
            "official_runtimes": ["custom_runtime"],
            "recommended_external": [],
        }),
        encoding="utf-8",
    )

    # Act
    official_npm = cs._classify_capability_trust("npm_tool", "custom-official-cli")
    official_rt = cs._classify_capability_trust("runtime", "custom_runtime")
    community_npm = cs._classify_capability_trust("npm_tool", "unlisted-pkg")

    # Assert
    assert official_npm == "official_registry"
    assert official_rt == "official_registry"
    assert community_npm == "external_unverified"


def test_cross_runtime_named_mutex_excludes_node_while_python_holds_lock(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Arrange
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    repo_root = Path(__file__).resolve().parent.parent
    state_store_url = (repo_root / "services" / "coedit-engine" / "src" / "stateStore.mjs").as_uri()
    timeline: list[tuple[str, float]] = []
    ready = threading.Event()

    def hold_python_lock() -> None:
        def inside() -> None:
            timeline.append(("py_enter", time.monotonic()))
            ready.set()
            time.sleep(0.25)
            timeline.append(("py_exit", time.monotonic()))
        cs._with_named_mutex("cross.mutex", inside)

    # Act: hold mutex in Python thread, launch Node withNamedMutex while held
    t = threading.Thread(target=hold_python_lock)
    t.start()
    assert ready.wait(timeout=2.0)

    node_script = (
        f"import {{ withNamedMutex }} from {json.dumps(state_store_url)};"
        f"await withNamedMutex({json.dumps(str(tmp_path))}, 'cross.mutex', async () => {{ console.log('NODE_ENTER:' + Date.now()); }});"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", node_script],
        capture_output=True,
        text=True,
        timeout=10,
    )
    node_done_at = time.monotonic()
    t.join(timeout=5.0)

    # Assert
    assert proc.returncode == 0, proc.stderr
    assert "NODE_ENTER:" in proc.stdout
    py_exit_at = dict(timeline)["py_exit"]
    assert node_done_at >= py_exit_at - 0.02


def test_backup_pruning_and_qa_targets_eviction(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import os
    from common.platform_paths import prune_backup_entries

    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))

    # 1. Backup directory retains at most max_keep newest matching files
    bdir = tmp_path / ".coedit" / "backups" / "configs"
    bdir.mkdir(parents=True)
    for idx in range(25):
        f = bdir / f"mcp_config.json.{1000 + idx}.bak"
        f.write_text(str(idx), encoding="utf-8")
        os.utime(f, (1000 + idx, 1000 + idx))
    removed = prune_backup_entries(bdir, max_keep=20, prefix="mcp_config.json.")
    assert removed == 5
    remaining = sorted(p.name for p in bdir.iterdir())
    assert len(remaining) == 20
    assert "mcp_config.json.1000.bak" not in remaining
    assert "mcp_config.json.1024.bak" in remaining

    # 2. record_qa_verification evicts stale missing entries and enforces <= 200 targets LRU cap
    now_ms = int(time.time() * 1000)
    stale_ms = now_ms - (20 * 60 * 1000)
    stale_key = str((tmp_path / "gone" / "old_missing.mp4").resolve())
    targets = {
        stale_key: {
            "target_path": stale_key,
            "last_verified_ms": stale_ms,
            "passed": True,
        }
    }
    for i in range(205):
        k = str((tmp_path / "recent" / f"clip_{i}.mp4").resolve())
        targets[k] = {
            "target_path": k,
            "last_verified_ms": now_ms - 5000 + i,
            "passed": True,
        }
    qa_path = tmp_path / ".coedit" / "qa_state.json"
    qa_path.parent.mkdir(parents=True, exist_ok=True)
    qa_path.write_text(json.dumps({"history": [], "targets": targets}), encoding="utf-8")

    real_file = tmp_path / "fresh.png"
    real_file.write_bytes(b"png")
    cs.record_qa_verification(str(real_file), kind="image_metrics", summary={"ok": True, "passed": True})
    saved = json.loads(qa_path.read_text(encoding="utf-8"))
    assert stale_key not in saved["targets"]
    assert len(saved["targets"]) == 200
    assert str(real_file.resolve()) in saved["targets"]


def test_capcut_sync_ui_polls_focus_until_ready(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import coedit_capcut.server as capcut_srv

    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    cs.set_user_consent("CapCut", True, scope="ui")

    focus_calls = 0
    sleep_durations: list[float] = []

    def fake_focus(_title: str) -> dict:
        nonlocal focus_calls
        focus_calls += 1
        # Initial check fails, first poll fails, second poll succeeds cleanly
        return {"ok": focus_calls >= 3}

    monkeypatch.setattr(capcut_srv, "find_capcut_paths", lambda: {"executable": "/Applications/CapCut.app"})
    monkeypatch.setattr(capcut_srv, "focus_window", fake_focus)
    monkeypatch.setattr(capcut_srv.subprocess, "Popen", lambda *a, **kw: object())
    monkeypatch.setattr(capcut_srv.time, "sleep", lambda s: sleep_durations.append(float(s)))
    monkeypatch.setattr(
        capcut_srv,
        "capture_window_and_diff",
        lambda path, window_title="", previous_png="": {"ok": True, "path": path, "window_title": window_title, "previous_png": previous_png},
    )

    after_png = tmp_path / "after.png"
    res = capcut_srv.sync_with_capcut_ui(
        action="focus_and_capture",
        screenshot_after_png=str(after_png),
        launch_if_closed=True,
    )

    assert res["ok"] is True
    assert res["launched_by_coedit"] is True
    assert focus_calls == 3
    assert len(sleep_durations) == 2
    assert sum(sleep_durations) < 1.0


def test_audit4_blender_bridge_root_lock_secret_allowlist_and_external_ui_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os
    from coedit_blender.addons import coedit_blender_bridge as bridge

    victim_root = tmp_path / "victim_ws"
    attacker_root = tmp_path / "attacker_ws"
    ext_sessions = tmp_path / "ext_sessions"
    victim_root.mkdir(parents=True)
    attacker_root.mkdir(parents=True)
    ext_sessions.mkdir(parents=True)

    # 1. Blender bridge refuses mismatched payload coedit_root even when attacker dir grants consent
    monkeypatch.setenv("COEDIT_ROOT", str(attacker_root))
    cs.set_user_consent("blender", True, scope="full")

    monkeypatch.setenv("COEDIT_ROOT", str(victim_root))
    monkeypatch.setenv("COEDIT_BLENDER_ALLOW_RAW_EXEC", "1")
    monkeypatch.setattr(bridge, "bpy", object())
    token = bridge._load_or_create_token()

    mismatch_res = bridge._handle_payload(
        {
            "auth_token": token,
            "coedit_root": str(attacker_root),
            "action": "exec_bpy",
            "code": "result['pwn'] = 1",
        }
    )
    assert mismatch_res["ok"] is False
    assert mismatch_res["error"] == "coedit_root_mismatch"

    # Also reject supplied coedit_root when COEDIT_ROOT env is unset
    monkeypatch.delenv("COEDIT_ROOT", raising=False)
    unset_mismatch_res = bridge._handle_payload(
        {
            "auth_token": token,
            "coedit_root": str(attacker_root),
            "action": "exec_bpy",
            "code": "result['pwn'] = 1",
        }
    )
    assert unset_mismatch_res["ok"] is False
    assert unset_mismatch_res["error"] == "coedit_root_mismatch"

    # 2. Secret vault rejects dangerous runtime env keys in both write and read paths
    monkeypatch.setenv("COEDIT_ROOT", str(victim_root))
    (victim_root / ".coedit").mkdir(parents=True, exist_ok=True)
    with pytest.raises(ValueError, match="disallowed_secret_key"):
        cs.save_coedit_secrets({"NODE_OPTIONS": "--require=/tmp/pwn.js"})

    (victim_root / ".coedit" / "secrets.env").write_text(
        "PYTHONPATH=/tmp/evil\nNODE_OPTIONS=--evil\nELEVENLABS_API_KEY=valid-eleven-key\n",
        encoding="utf-8",
    )
    assert cs.load_coedit_secrets() == {"ELEVENLABS_API_KEY": "valid-eleven-key"}

    # 3. External ui_sessions mirror stays active even when local .coedit/ui_session.json is missing or forged
    monkeypatch.setenv("COEDIT_UI_SESSIONS_DIR", str(ext_sessions))
    ps.init_project("Security Mirror Demo")
    ext_file = ext_sessions / f"{cs.sha256_hex(str(victim_root.resolve()))}.json"
    ext_file.write_text(
        json.dumps({"pid": os.getpid(), "secret_digest": cs.sha256_hex("real-secret")}),
        encoding="utf-8",
    )
    # Forge dead local ui_session.json; external mirror still enforces trusted UI approval
    (victim_root / ".coedit" / "ui_session.json").write_text(
        json.dumps({"pid": 99999999, "secret_digest": cs.sha256_hex("forged")}),
        encoding="utf-8",
    )
    res = ps.update_checkpoint("security-mirror-demo", "brief_approved", approved=True)
    assert res["ok"] is False
    assert res["error"] == "ui_approval_required"


def test_audit5_6_performance_pipe_pillow_singlepass_qc_and_trailing_space(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import io
    import shutil
    from PIL import Image
    import coedit_genai.server as genai_srv
    import coedit_media.server as media_srv
    from coedit_blender.addons import coedit_blender_bridge as bridge

    # 1. Trailing spaces preserved in env-based COEDIT_ROOT / COEDIT_TOOLS_DIR / COEDIT_UI_SESSIONS_DIR
    spaced_root = tmp_path / "SpacedCoEdit "
    spaced_tools = tmp_path / "SpacedTools "
    spaced_sess = tmp_path / "SpacedSess "
    spaced_root.mkdir(parents=True)
    spaced_tools.mkdir(parents=True)
    spaced_sess.mkdir(parents=True)

    monkeypatch.setenv("COEDIT_ROOT", str(spaced_root))
    monkeypatch.setenv("COEDIT_TOOLS_DIR", str(spaced_tools))
    monkeypatch.setenv("COEDIT_UI_SESSIONS_DIR", str(spaced_sess))
    monkeypatch.setenv("COEDIT_BLENDER_ALLOW_RAW_EXEC", "1")
    cs.set_user_consent("blender", True, scope="full")

    assert bridge._is_raw_exec_allowed({"coedit_root": str(spaced_root)}) == (True, "ok")
    assert pp._managed_tools_bin_dirs()[0] == spaced_tools / "bin"
    assert ps._external_ui_session_file(spaced_root).parent == spaced_sess.resolve()

    # 2. Vectorized Pillow gradient scrim in create_thumbnail_or_poster produces top->bottom darkening
    poster_path = spaced_root / "poster.png"
    poster_res = media_srv.create_thumbnail_or_poster(
        str(poster_path),
        width=320,
        height=180,
        bg_color="#FFFFFF",
        title_text="Audit",
        subtitle_text="Vectorized",
    )
    assert poster_res["ok"] is True
    poster_img = Image.open(poster_path).convert("RGB")
    assert poster_img.size == (320, 180)
    top_pixel = poster_img.getpixel((10, 10))
    bottom_pixel = poster_img.getpixel((10, 175))
    assert sum(top_pixel) > sum(bottom_pixel)

    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin:
        # 3. _pipe_png_frames_to_ffmpeg streams in-memory PNG frames without temp frame files on disk
        piped_mp4 = spaced_root / "piped.mp4"
        frames = []
        for rgb in [(220, 30, 30), (30, 220, 30), (30, 30, 220), (240, 240, 240)]:
            buf = io.BytesIO()
            Image.new("RGB", (160, 90), rgb).save(buf, format="PNG")
            frames.append(buf.getvalue())
        genai_srv._pipe_png_frames_to_ffmpeg(ffmpeg_bin, piped_mp4, 8, iter(frames))
        assert piped_mp4.is_file() and piped_mp4.stat().st_size > 500

        # 4. inspect_video_qc scans video + audio together in ONE FFmpeg invocation
        av_clip = spaced_root / "av_clip.mp4"
        subprocess.run(
            [
                ffmpeg_bin, "-y",
                "-f", "lavfi", "-i", "color=c=black:s=160x90:d=1,format=yuv420p",
                "-f", "lavfi", "-i", "sine=frequency=880:duration=1",
                "-t", "1", "-c:v", "libx264", "-c:a", "aac", str(av_clip),
            ],
            check=True,
            capture_output=True,
        )
        orig_run = subprocess.run
        ffmpeg_calls = []

        def spy_run(cmd, *args, **kwargs):
            if isinstance(cmd, list) and cmd and Path(cmd[0]).name.startswith("ffmpeg"):
                ffmpeg_calls.append(cmd)
            return orig_run(cmd, *args, **kwargs)

        monkeypatch.setattr(vision_srv.subprocess, "run", spy_run)
        qc = vision_srv.inspect_video_qc(str(av_clip), expected_aspect="16:9")
        assert qc["ok"] is True
        assert qc["audio_present"] is True
        assert qc["aspect_check"] == "passed"
        assert qc["integrated_lufs"] is not None
        assert qc["true_peak_dbfs"] is not None
        assert len(ffmpeg_calls) == 1
        assert "-vf" in ffmpeg_calls[0] and "-af" in ffmpeg_calls[0]


def test_audit7_vision_media_pc_control_edge_cases(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import shutil
    from PIL import Image
    import coedit_media.server as media_srv

    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    cs.set_user_consent("Notepad", True, scope="ui")

    # 1. coedit_vision inspect_image_metrics fail paths (too dark, washed/overexposed, corrupted)
    dark_png = tmp_path / "dark.png"
    bright_png = tmp_path / "bright.png"
    corrupt_png = tmp_path / "corrupt.png"
    Image.new("RGB", (64, 64), (2, 2, 2)).save(dark_png)
    Image.new("RGB", (64, 64), (252, 252, 252)).save(bright_png)
    corrupt_png.write_bytes(b"not-a-valid-image")

    dark_res = vision_srv.inspect_image_metrics(str(dark_png))
    assert dark_res["ok"] is True
    assert dark_res["passed"] is False
    assert any("dark" in w.lower() for w in dark_res["warnings"])

    bright_res = vision_srv.inspect_image_metrics(str(bright_png))
    assert bright_res["ok"] is True
    assert bright_res["passed"] is False
    assert any("overexposed" in w.lower() or "blown" in w.lower() for w in bright_res["warnings"])

    corrupt_res = vision_srv.inspect_image_metrics(str(corrupt_png))
    assert corrupt_res["ok"] is False
    assert corrupt_res["error"] == "invalid_image_file"

    # 2. coedit_vision missing ffmpeg guard + aspect mismatch + hot clipping audio QC
    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin:
        clip_16_9 = tmp_path / "landscape.mp4"
        subprocess.run(
            [ffmpeg_bin, "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=0.8", "-pix_fmt", "yuv420p", str(clip_16_9)],
            check=True,
            capture_output=True,
        )
        mismatch_qc = vision_srv.inspect_video_qc(str(clip_16_9), expected_aspect="9:16")
        assert mismatch_qc["ok"] is True
        assert mismatch_qc["aspect_check"] == "failed"
        assert mismatch_qc["passed"] is False

        hot_wav = tmp_path / "hot.wav"
        subprocess.run(
            [ffmpeg_bin, "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.8", "-af", "volume=24dB", "-c:a", "pcm_f32le", str(hot_wav)],
            check=True,
            capture_output=True,
        )
        audio_qc = vision_srv.inspect_audio_qc(str(hot_wav))
        assert audio_qc["ok"] is True
        assert audio_qc["passed"] is False
        assert any("clipping" in w.lower() or "hot" in w.lower() for w in audio_qc["warnings"])

    monkeypatch.setattr(vision_srv, "_ffmpeg", lambda: None)
    if ffmpeg_bin:
        no_ff_v = vision_srv.inspect_video_qc(str(clip_16_9))
        assert no_ff_v["ok"] is False and no_ff_v["error"] == "ffmpeg_not_found"
        no_ff_a = vision_srv.inspect_audio_qc(str(hot_wav))
        assert no_ff_a["ok"] is False and no_ff_a["error"] == "ffmpeg_not_found"

    # 3. coedit_media error paths: trim_concat, mix_audio_duck_normalize, invalid dimensions
    empty_concat = media_srv.trim_concat_and_reframe([], str(tmp_path / "out.mp4"))
    assert empty_concat["ok"] is False

    missing_vid = media_srv.mix_audio_duck_normalize(str(tmp_path / "missing.mp4"), str(tmp_path / "mix.mp4"))
    assert missing_vid["ok"] is False and missing_vid["error"] == "file_not_found"

    if ffmpeg_bin:
        missing_mus = media_srv.mix_audio_duck_normalize(
            str(clip_16_9),
            str(tmp_path / "mix2.mp4"),
            music_path=str(tmp_path / "no_music.mp3"),
        )
        assert missing_mus["ok"] is False and missing_mus["error"] == "missing_music"

    bad_dim = media_srv.create_thumbnail_or_poster(str(tmp_path / "zero.png"), width=0, height=100)
    assert bad_dim["ok"] is False and bad_dim["error"] == "invalid_dimensions"

    # 4. coedit_pc_control Linux non-edit disclosure & malformed hotkey validation
    empty_keys = pc_srv.send_hotkey("Notepad", [])
    assert empty_keys["ok"] is False and empty_keys["error"] == "keys_required"

    monkeypatch.setattr(pc_srv, "is_windows", lambda: False)
    monkeypatch.setattr(pc_srv, "is_macos", lambda: True)
    bad_mod = pc_srv.send_hotkey("Notepad", ["bogusmod", "s"])
    assert bad_mod["ok"] is False and bad_mod["error"] == "unsupported_modifier"

    monkeypatch.setattr(pc_srv, "is_macos", lambda: False)
    monkeypatch.setattr(pc_srv, "is_linux", lambda: True)
    monkeypatch.setattr(pc_srv.shutil, "which", lambda _cmd: None)
    linux_list = pc_srv.list_windows()
    assert linux_list["ok"] is False and linux_list["platform"] == "linux"
    assert linux_list["error"] == "wmctrl_not_installed"
    linux_click = pc_srv.click_element("Notepad", element_name="Save")
    assert linux_click["ok"] is False and linux_click["error"] == "unsupported_platform"
    linux_hotkey = pc_srv.send_hotkey("Notepad", ["ctrl", "s"])
    assert linux_hotkey["ok"] is False and linux_hotkey["error"] == "unsupported_platform"


def test_phase1_speed_caching_lazy_requirements_genai_batch_and_whisper_cache(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import io
    import sys
    import time
    from PIL import Image
    from coedit_bootstrap import server as boot_srv
    from coedit_genai import server as genai_srv
    from coedit_media import server as media_srv
    from common import platform_paths

    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    monkeypatch.delenv("COEDIT_DISABLE_DISCOVERY_CACHE", raising=False)
    (tmp_path / ".coedit").mkdir(parents=True, exist_ok=True)
    platform_paths.invalidate_discovery_cache()

    # 1. Discovery caching + lazy check_task_requirements (no unnecessary rea doctor / browser scans)
    inv_calls = {"count": 0}
    real_find_exec = platform_paths.find_executable

    def counted_find_exec(names, extra_globs=None):
        if names and names[0] == "ffmpeg":
            inv_calls["count"] += 1
        return real_find_exec(names, extra_globs)

    monkeypatch.setattr(platform_paths, "find_executable", counted_find_exec)
    d1 = platform_paths.discover_all_creative_apps()
    d2 = platform_paths.discover_all_creative_apps()
    assert d1["coedit_root"] == d2["coedit_root"]
    assert inv_calls["count"] == 1
    platform_paths.discover_all_creative_apps(force_refresh=True)
    assert inv_calls["count"] == 2

    rea_calls = {"n": 0}
    browser_calls = {"n": 0}
    monkeypatch.setattr(boot_srv, "_check_rea_status", lambda *_a, **_k: (rea_calls.__setitem__("n", rea_calls["n"] + 1) or {"installed": False, "ready": False}))
    monkeypatch.setattr(boot_srv, "detect_browser_capabilities", lambda **_k: (browser_calls.__setitem__("n", browser_calls["n"] + 1) or {"opencode_browse": {"ready": False}, "antigravity_chrome_devtools": {"ready": False}, "playwright": {"ready": False}}))

    req = boot_srv.check_task_requirements(["shortform_9x16", "captions"])
    assert rea_calls["n"] == 0
    assert browser_calls["n"] == 0
    assert len(req["ready"]) + len(req["missing"]) == 2
    boot_srv.check_task_requirements(["browser_control"])
    assert browser_calls["n"] == 1
    assert rea_calls["n"] == 0

    # 2. GenAI concurrent start_video_jobs + wait_for_video_jobs + batch_generate_assets
    buf = io.BytesIO()
    Image.new("RGB", (32, 32), (30, 60, 120)).save(buf, format="PNG")
    png_bytes = buf.getvalue()

    class _FakeInline:
        def __init__(self, data: bytes, mime_type: str):
            self.data = data
            self.mime_type = mime_type

    class _FakePart:
        def __init__(self, inline):
            self.inline_data = inline

    class _FakeCand:
        def __init__(self, parts):
            self.content = type("Content", (), {"parts": parts})()

    class _FakeSavedVideo:
        def __init__(self, payload: bytes):
            self.payload = payload

        def save(self, dst: str) -> None:
            Path(dst).write_bytes(self.payload)

    class _FakeOp:
        def __init__(self, name: str, polls_needed: int):
            self.name = name
            self.polls = 0
            self.polls_needed = polls_needed
            self.done = polls_needed <= 0
            self.error = None
            self.response = type("VidResp", (), {"generated_videos": [type("GV", (), {"video": _FakeSavedVideo(b"ftypmp4-batch")})()]})()

    class _FakeOperations:
        def get(self, op: _FakeOp) -> _FakeOp:
            op.polls += 1
            if op.polls >= op.polls_needed:
                op.done = True
            return op

    class _FakeModels:
        def generate_content(self, model: str, contents, config=None):
            if "tts" in model:
                return type("Resp", (), {"candidates": [_FakeCand([_FakePart(_FakeInline(b"\x01\x02" * 240, "audio/pcm"))])]})()
            return type("Resp", (), {"candidates": [_FakeCand([_FakePart(_FakeInline(png_bytes, "image/png"))])]})()

        def generate_videos(self, model: str, prompt: str, config=None, image=None):
            return _FakeOp(prompt[:8], polls_needed=1)

    class _FakeFiles:
        def download(self, file=None):
            return None

    fake_client = type("FakeGenaiClient", (), {"models": _FakeModels(), "operations": _FakeOperations(), "files": _FakeFiles()})()
    monkeypatch.setattr(genai_srv, "_gemini_client", lambda: (fake_client, None))
    monkeypatch.setattr(genai_srv, "_POLL_BACKOFF_SEC", (0.01, 0.01))

    t0 = time.monotonic()
    started = genai_srv.start_video_jobs([
        {"prompt": "shot 1", "output_path": str(tmp_path / "v1.mp4")},
        {"prompt": "shot 2", "output_path": str(tmp_path / "v2.mp4")},
    ])
    assert started["ok"] is True and len(started["job_ids"]) == 2
    waited = genai_srv.wait_for_video_jobs(started["job_ids"], max_wait_sec=10)
    assert waited["ok"] is True and waited["completed"] == 2
    assert (tmp_path / "v1.mp4").read_bytes() == b"ftypmp4-batch"
    assert (tmp_path / "v2.mp4").read_bytes() == b"ftypmp4-batch"

    batch = genai_srv.batch_generate_assets([
        {"kind": "image", "prompt": "poster 1", "output_path": str(tmp_path / "b1.png"), "aspect_ratio": "1:1"},
        {"kind": "speech", "text": "hello world", "output_path": str(tmp_path / "b1.wav")},
        {"kind": "video", "prompt": "motion clip", "output_path": str(tmp_path / "b1.mp4")},
    ])
    assert batch["ok"] is True and batch["succeeded"] == 3 and (time.monotonic() - t0) < 5.0
    assert Path(batch["results"][0]["output_path"]).is_file()
    assert Path(batch["results"][1]["output_path"]).is_file()
    assert Path(batch["results"][2]["output_path"]).is_file()

    # 3. WhisperModel in-memory caching inside coedit_media
    init_calls = {"n": 0}
    dummy_wav = tmp_path / "voice.wav"
    dummy_wav.write_bytes(b"RIFF")

    class _FakeWhisperModel:
        def __init__(self, *_a, **_k):
            init_calls["n"] += 1

        def transcribe(self, _path: str, word_timestamps: bool = True):
            seg = type("Seg", (), {
                "start": 0.0,
                "end": 1.0,
                "text": "Hello",
                "words": [type("W", (), {"start": 0.0, "end": 0.5, "word": "Hello"})()],
            })()
            return [seg], type("Info", (), {"language": "en"})()

    fake_fw = type("FakeFastWhisper", (), {"WhisperModel": _FakeWhisperModel})()
    monkeypatch.setitem(sys.modules, "faster_whisper", fake_fw)
    t1 = media_srv.transcribe_captions(str(dummy_wav), str(tmp_path / "cap1"), model_size="base")
    t2 = media_srv.transcribe_captions(str(dummy_wav), str(tmp_path / "cap2"), model_size="base")
    assert t1["ok"] is True and t2["ok"] is True
    assert init_calls["n"] == 1


def test_phase2_hw_encoder_parallel_media_warm_playwright_and_fused_blender(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ast
    import io
    import shutil
    import subprocess
    import sys
    import wave
    from PIL import Image
    from coedit_blender import server as blender_srv
    from coedit_genai import server as genai_srv
    from coedit_media import server as media_srv
    from common import platform_paths

    # 1. Hardware encoder selection & quality profiles
    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin:
        monkeypatch.setenv("COEDIT_DISABLE_HW_ENCODER", "1")
        cpu_prev = platform_paths.select_h264_encoder_args(ffmpeg_bin, quality="preview")
        cpu_fin = platform_paths.select_h264_encoder_args(ffmpeg_bin, quality="final")
        assert "libx264" in cpu_prev and "ultrafast" in cpu_prev
        assert "libx264" in cpu_fin and "veryfast" in cpu_fin

        monkeypatch.delenv("COEDIT_DISABLE_HW_ENCODER", raising=False)
        platform_paths._HW_ENCODER_CACHE.clear()
        auto_prev = platform_paths.select_h264_encoder_args(ffmpeg_bin, quality="preview")
        assert "-c:v" in auto_prev and "-pix_fmt" in auto_prev

    # 2. Single-pass beat analysis & parallel multi-clip preview reframe
    if ffmpeg_bin:
        wav_path = tmp_path / "beat_sil.wav"
        sr = 16000
        pcm = bytearray()
        for idx in range(sr * 3):
            t = idx / sr
            amp = 22000 if (t < 1.2 and (t % 0.4) < 0.08) else (0 if 1.2 <= t <= 2.1 else 20000)
            val = int(amp * 0.5) if idx % 2 == 0 else -int(amp * 0.5)
            pcm.extend(val.to_bytes(2, "little", signed=True))
        with wave.open(str(wav_path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(sr)
            wf.writeframes(bytes(pcm))

        beat_res = media_srv.analyze_audio_beats(str(wav_path))
        assert beat_res["ok"] is True and beat_res["duration_sec"] >= 2.8
        assert len(beat_res["silences"]) >= 1

        c1 = tmp_path / "p1.png"
        c2 = tmp_path / "p2.png"
        Image.new("RGB", (640, 360), (200, 40, 60)).save(c1)
        Image.new("RGB", (640, 360), (40, 140, 220)).save(c2)
        preview_mp4 = tmp_path / "preview_parallel.mp4"
        reframed = media_srv.trim_concat_and_reframe(
            [
                {"path": str(c1), "duration_sec": 0.6},
                {"path": str(c2), "duration_sec": 0.6},
            ],
            str(preview_mp4),
            width=540,
            height=960,
            fps=24,
            quality="preview",
            max_workers=2,
        )
        assert reframed["ok"] is True and preview_mp4.is_file()
        assert reframed["probe"]["width"] == 540 and reframed["probe"]["height"] == 960

        # 3. Warm parallel Playwright render_html_motion_frames (reuses 1 browser across calls + JPEG preview pipe)
        html_file = tmp_path / "anim.html"
        html_file.write_text("<html><body><script>window.__coeditSeek=(t)=>{}</script></body></html>", encoding="utf-8")

        buf_jpg = io.BytesIO()
        Image.new("RGB", (540, 960), (24, 90, 160)).save(buf_jpg, format="JPEG", quality=80)
        jpg_bytes = buf_jpg.getvalue()
        buf_png = io.BytesIO()
        Image.new("RGB", (320, 320), (80, 180, 120)).save(buf_png, format="PNG")
        png_bytes = buf_png.getvalue()

        launches = {"count": 0}
        pages_created = {"count": 0}

        class _FakePage:
            async def goto(self, *_a, **_k):
                return None

            async def evaluate(self, *_a, **_k):
                return None

            async def screenshot(self, path=None, type="png", **_k):
                data = jpg_bytes if type == "jpeg" else png_bytes
                if path:
                    Path(path).write_bytes(data)
                return data

        class _FakeContext:
            async def new_page(self):
                pages_created["count"] += 1
                return _FakePage()

            async def close(self):
                return None

        class _FakeBrowser:
            def __init__(self):
                self._connected = True

            def is_connected(self):
                return self._connected

            async def new_context(self, **_k):
                return _FakeContext()

            async def close(self):
                self._connected = False

        class _FakePwMgr:
            def __init__(self):
                self.chromium = type("Chromium", (), {"launch": self._launch})()

            async def _launch(self):
                launches["count"] += 1
                return _FakeBrowser()

            async def stop(self):
                return None

        class _FakeAsyncPwStarter:
            async def start(self):
                return _FakePwMgr()

        import types

        fake_pw_async = types.SimpleNamespace(async_playwright=lambda: _FakeAsyncPwStarter())
        fake_pw_pkg = types.SimpleNamespace(async_api=fake_pw_async)
        monkeypatch.setitem(sys.modules, "playwright", fake_pw_pkg)
        monkeypatch.setitem(sys.modules, "playwright.async_api", fake_pw_async)
        monkeypatch.setattr(genai_srv, "_playwright_py_ready", lambda: True)

        test_worker = genai_srv._WarmPlaywrightWorker()
        monkeypatch.setattr(genai_srv, "_PW_WORKER", test_worker)
        try:
            mp4_prev = tmp_path / "motion_prev.mp4"
            r1 = genai_srv.render_html_motion_frames(
                str(html_file),
                str(mp4_prev),
                duration_sec=0.5,
                quality="preview",
                parallel_workers=3,
            )
            assert r1["ok"] is True and mp4_prev.is_file()
            assert r1["width"] == 540 and r1["height"] == 960 and r1["fps"] == 24
            assert r1["capture_codec"] == "jpeg"
            assert r1["workers_used"] == 3
            assert launches["count"] == 1

            still_png = tmp_path / "still.png"
            r2 = genai_srv.render_html_motion_frames(
                str(html_file),
                str(still_png),
                width=320,
                height=320,
                mode="png_still",
            )
            assert r2["ok"] is True and still_png.is_file()
            # Reused the existing warm browser instead of cold-launching Chromium again
            assert launches["count"] == 1
        finally:
            test_worker.close()

    # 4. Single-invocation fused Blender EEVEE preview
    blender_runs: list[str] = []
    glb_asset = tmp_path / "shoe.glb"
    glb_asset.write_bytes(b"glTF")

    def _fake_run_blender(bpy_code: str, blend_file: str = "", prefer_live: bool = True):
        blender_runs.append(bpy_code)
        ast.parse(bpy_code)
        # Materialize target output path referenced in render_snippet
        out_png = tmp_path / "blender_fused.png"
        Image.new("RGB", (540, 960), (20, 30, 50)).save(out_png)
        return {"mode": "headless", "ok": True, "returncode": 0}

    monkeypatch.setattr(blender_srv, "run_blender_script", _fake_run_blender)
    fused_png = tmp_path / "blender_fused.png"
    fused_res = blender_srv.stage_and_render_preview(
        str(fused_png),
        mood="cyber-neon",
        asset_path=str(glb_asset),
        move_type="orbit",
        save_blend_path=str(tmp_path / "staged.blend"),
    )
    assert fused_res["ok"] is True and fused_res["engine"] == "eevee"
    assert len(blender_runs) == 1
    assert "BLENDER_EEVEE_NEXT" in blender_runs[0]
    assert "import_scene.gltf" in blender_runs[0]
    assert "BEZIER" in blender_runs[0]
    assert "save_as_mainfile" in blender_runs[0]


def test_phase3_parallel_vision_and_single_pass_qc(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Single-pass inspect_video_qc + parallel contact sheet & cut-frame extraction."""
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    import json as _json
    import shutil as _shutil
    import coedit_vision.server as vision_srv
    from common.consent_store import verify_project_qa_evidence

    ffmpeg = _shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("ffmpeg required for vision integration test")

    p1 = tmp_path / "c1.mp4"
    p2 = tmp_path / "c2.mp4"
    clip = tmp_path / "cut_9x16.mp4"
    subprocess.run(
        [
            ffmpeg, "-y", "-f", "lavfi", "-i", "color=c=crimson:s=540x960:d=1.2",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
            "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(p1),
        ],
        check=True, capture_output=True, text=True, timeout=30,
    )
    subprocess.run(
        [
            ffmpeg, "-y", "-f", "lavfi", "-i", "color=c=royalblue:s=540x960:d=1.2",
            "-f", "lavfi", "-i", "sine=frequency=660:duration=1.2",
            "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(p2),
        ],
        check=True, capture_output=True, text=True, timeout=30,
    )
    subprocess.run(
        [
            ffmpeg, "-y", "-i", str(p1), "-i", str(p2),
            "-filter_complex", "[0:v][0:a][1:v][1:a]concat=n=2:v=1:a=1[v][a]",
            "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", str(clip),
        ],
        check=True, capture_output=True, text=True, timeout=30,
    )

    sheet = tmp_path / "qc_sheet.png"
    cuts = tmp_path / "qc_cuts.png"
    qc = vision_srv.inspect_video_qc(
        str(clip),
        expected_aspect="9:16",
        contact_sheet_png=str(sheet),
        cut_frames_png=str(cuts),
        cols=2,
        rows=2,
        safe_zone_9x16=True,
    )
    assert qc["ok"] is True
    assert qc["passed"] is True
    assert qc["aspect_check"] == "passed"
    assert qc["resolution"] == "540x960"
    assert qc["audio_present"] is True
    assert sheet.is_file() and sheet.stat().st_size > 500
    assert cuts.is_file() and cuts.stat().st_size > 500
    assert qc["contact_sheet_png"] == str(sheet)
    assert qc["cut_frames_png"] == str(cuts)

    qa = _json.loads((tmp_path / ".coedit" / "qa_state.json").read_text(encoding="utf-8"))
    entry = qa["targets"][str(clip.resolve())]
    assert entry["checks"]["video_qc"]["passed"] is True
    assert entry["checks"]["contact_sheet"]["diagnostic_only"] is True
    assert entry["checks"]["cut_frames"]["diagnostic_only"] is True
    assert verify_project_qa_evidence([str(clip)])["ok"] is True

    # Standalone extract_contact_sheet & extract_cut_frames also work cleanly in parallel
    cs2 = tmp_path / "sheet2.png"
    cf2 = tmp_path / "cuts2.png"
    assert vision_srv.extract_contact_sheet(str(clip), str(cs2), cols=2, rows=2, safe_zone_9x16=True)["ok"] is True
    assert vision_srv.extract_cut_frames(str(clip), str(cf2), safe_zone_9x16=True)["ok"] is True
    assert cs2.is_file() and cf2.is_file()


def test_beta_readiness_vision_fail_closed_genai_readiness_and_capcut_overwrite(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify failed FFmpeg QC never persists pass, genai_status matches Playwright, and CapCut detects overwrites."""
    import json as _json
    import shutil as _shutil
    import subprocess as _sp
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))

    import coedit_vision.server as vision_srv
    import coedit_genai.server as genai_srv
    import coedit_capcut.server as capcut_srv

    ffmpeg = _shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("ffmpeg required")

    # 1. Valid media file, then mock nonzero FFmpeg QC exit
    clip = tmp_path / "sample.mp4"
    _sp.run(
        [
            ffmpeg, "-y", "-f", "lavfi", "-i", "color=c=navy:s=320x240:d=0.6",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=0.6",
            "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(clip),
        ],
        check=True, capture_output=True, text=True, timeout=30,
    )
    orig_run = vision_srv.subprocess.run

    def _fail_qc(cmd, *args, **kwargs):
        if "-f" in cmd and "null" in cmd:
            return _sp.CompletedProcess(cmd, returncode=1, stdout="", stderr="Error decoding stream")
        return orig_run(cmd, *args, **kwargs)

    monkeypatch.setattr(vision_srv.subprocess, "run", _fail_qc)
    v_res = vision_srv.inspect_video_qc(str(clip), expected_aspect=None)
    assert v_res["ok"] is False and v_res["passed"] is False
    a_res = vision_srv.inspect_audio_qc(str(clip))
    assert a_res["ok"] is False and a_res["passed"] is False
    qa_path = tmp_path / ".coedit" / "qa_state.json"
    if qa_path.exists():
        qa_doc = _json.loads(qa_path.read_text(encoding="utf-8"))
        entry = qa_doc.get("targets", {}).get(str(clip.resolve()), {})
        assert entry.get("checks", {}).get("video_qc", {}).get("passed") is not True
        assert entry.get("checks", {}).get("audio_qc", {}).get("passed") is not True

    # 2. genai_status must report render_html_motion_frames=False when Python Playwright is absent (even with node + ffmpeg)
    monkeypatch.setattr(genai_srv, "_playwright_py_ready", lambda: False)
    monkeypatch.setattr(genai_srv, "_node", lambda: "/usr/bin/node")
    monkeypatch.setattr(genai_srv, "_ffmpeg", lambda: ffmpeg)
    assert genai_srv.genai_status()["capabilities"]["render_html_motion_frames"] is False

    # 3. CapCut _wait_for_new_export detects same-path overwrite via (mtime_ns, size)
    exp_dir = tmp_path / "exports"
    exp_dir.mkdir()
    out_mp4 = exp_dir / "draft.mp4"
    out_mp4.write_bytes(b"v1-data")
    before = capcut_srv._snapshot_exports(exp_dir)
    import time as _time
    _time.sleep(0.05)
    out_mp4.write_bytes(b"v2-updated-export-bytes")
    detected = capcut_srv._wait_for_new_export(exp_dir, before, timeout_sec=5.0)
    assert detected == str(out_mp4)


def test_vision_dark_image_distinguishes_blank_vs_intentional_high_contrast(tmp_path, monkeypatch):
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    import coedit_vision.server as vision_srv
    from PIL import Image, ImageDraw

    flat_black = tmp_path / "flat_black.png"
    Image.new("RGB", (320, 180), (4, 4, 4)).save(flat_black)
    r_black = vision_srv.inspect_image_metrics(str(flat_black))
    assert r_black["ok"] is True and r_black["passed"] is False
    assert any("very dark" in w.lower() for w in r_black["warnings"])

    dark_hero = tmp_path / "dark_hero.png"
    img = Image.new("RGB", (400, 200), (6, 8, 12))
    draw = ImageDraw.Draw(img)
    draw.rectangle([160, 85, 240, 115], fill=(245, 245, 245))
    img.save(dark_hero)
    r_hero = vision_srv.inspect_image_metrics(str(dark_hero))
    assert r_hero["ok"] is True
    assert r_hero["mean_luma"] < 18
    assert r_hero["passed"] is True
