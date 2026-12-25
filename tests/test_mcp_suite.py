"""Comprehensive automated tests for all 9 CoEdit MCP servers, GenAI, browser routing, beat sync, Vision QA, Blender/Adobe codegen, project state & REA probing."""

from __future__ import annotations

import ast
import asyncio
import io
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import pytest
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

REPO_ROOT = Path(__file__).resolve().parents[1]

ALL_SERVERS = [
    ("coedit_bootstrap", "coedit_preflight_check"),
    ("coedit_media", "probe_media"),
    ("coedit_vision", "extract_contact_sheet"),
    ("coedit_genai", "genai_status"),
    ("coedit_blender", "discover_blender"),
    ("coedit_capcut", "discover_capcut_install"),
    ("coedit_adobe", "discover_adobe_apps"),
    ("coedit_resolve", "discover_resolve"),
    ("coedit_pc_control", "list_windows"),
]


async def _handshake(mod: str, expected_tool: str) -> list[str]:
    env = dict(os.environ)
    env["COEDIT_ROOT"] = str(REPO_ROOT)
    env["PYTHONPATH"] = os.pathsep.join([
        str(REPO_ROOT / "mcp-servers"),
        str(REPO_ROOT / "mcp-servers" / "custom"),
    ])
    params = StdioServerParameters(
        command=sys.executable,
        args=["-m", mod],
        cwd=str(REPO_ROOT),
        env=env,
    )
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            res = await session.list_tools()
            names = [t.name for t in res.tools]
            assert expected_tool in names, f"{mod} missing {expected_tool} in {names}"
            for t in names:
                assert len(t) <= 42, f"Tool name '{t}' in {mod} too long ({len(t)} chars)"
            return names


@pytest.mark.parametrize("mod,expected_tool", ALL_SERVERS)
def test_mcp_stdio_handshake_and_tool_lengths(mod: str, expected_tool: str) -> None:
    asyncio.run(_handshake(mod, expected_tool))


def test_preflight_state_does_not_store_blocked_as_success(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    from common.consent_store import save_preflight_state

    path = save_preflight_state({"status": "blocked"})
    assert json.loads(path.read_text(encoding="utf-8"))["ok"] is False
    path = save_preflight_state({"status": "ready_with_warnings"})
    assert json.loads(path.read_text(encoding="utf-8"))["ok"] is True


def test_preflight_and_linux_capabilities_report_blockers(monkeypatch: pytest.MonkeyPatch) -> None:
    from coedit_bootstrap import server as bootstrap

    inventory = {
        "platform": "linux",
        "coedit_root": "/tmp/coedit",
        "runtimes": {
            "python": sys.executable,
            "node": None,
            "uv": None,
            "ffmpeg": None,
            "ffprobe": None,
            "faster_whisper": False,
            "rea": None,
        },
        "apps": {
            key: {"installed": False}
            for key in (
                "ffmpeg_media", "blender", "capcut", "davinci_resolve", "obs",
                "photoshop", "after_effects", "premiere_pro", "illustrator",
            )
        },
    }
    monkeypatch.setattr(bootstrap, "discover_all_creative_apps", lambda: inventory)
    monkeypatch.setattr(bootstrap, "_list_repo_skills", lambda: [])
    monkeypatch.setattr(bootstrap, "_check_rea_status", lambda _: {"installed": False, "ready": False})
    monkeypatch.setattr(bootstrap, "get_consent_ledger", lambda: {"grants": {}})
    monkeypatch.setattr(bootstrap, "save_preflight_state", lambda _: Path("/tmp/preflight.json"))
    report = bootstrap.coedit_preflight_check()
    assert report["status"] == "blocked"
    assert report["blockers"] == ["ffmpeg", "ffprobe"]
    inventory["runtimes"]["ffmpeg"] = "/usr/bin/ffmpeg"
    inventory["runtimes"]["ffprobe"] = "/usr/bin/ffprobe"
    report = bootstrap.coedit_preflight_check()
    assert report["status"] == "ready_with_warnings"
    assert "rea_doctor" in report["warnings"]

    monkeypatch.setattr(bootstrap, "is_windows", lambda: False)
    monkeypatch.setattr(bootstrap, "is_macos", lambda: False)
    monkeypatch.setattr(bootstrap, "is_linux", lambda: True)
    requirements = bootstrap.check_task_requirements(["pc_control"])
    assert requirements["all_ready"] is False
    assert requirements["missing"][0]["supported_operations"] == ["list_windows", "focus"]


def test_bootstrap_project_lifecycle_and_rea_surface_probe() -> None:
    prev = os.environ.get("COEDIT_ROOT")
    with tempfile.TemporaryDirectory(prefix="coedit_proj_") as tmp:
        os.environ["COEDIT_ROOT"] = tmp
        try:
            from coedit_bootstrap.server import (
                get_project_state,
                init_creative_project,
                probe_app_surface,
                save_creative_brief,
                update_project_checkpoint,
            )

            snap = init_creative_project("sneaker-drop", "Make a futuristic sneaker reel")
            assert snap["state"]["phase"] == "intake"
            assert Path(snap["project_dir"], "inputs").exists()

            brief_snap = save_creative_brief(
                "sneaker-drop",
                {"vibe": "Cyber neon punchy ad"},
                {"width": 1080, "height": 1920, "fps": 30},
                ["shortform_9x16", "image_design", "blender_3d"],
                approved=False,
            )
            assert brief_snap["state"]["phase"] == "brief_pending"
            assert "ready" in brief_snap["task_requirements"]

            update_project_checkpoint("sneaker-drop", "brief_approved", approved=True)
            # Path traversal and missing preview artifacts must be rejected
            assert update_project_checkpoint(
                "sneaker-drop", "midway_preview", approved=True, artifact_paths=["../outside.mp4"],
            )["error"] == "artifact_outside_project"
            assert update_project_checkpoint(
                "sneaker-drop", "midway_preview", approved=True, artifact_paths=["preview/missing.mp4"],
            )["error"] == "artifact_not_found"

            proj_dir = Path(snap["project_dir"])
            rough_file = proj_dir / "preview" / "rough.mp4"
            rough_file.write_bytes(b"FAKE_PREVIEW_DATA")
            update_project_checkpoint("sneaker-drop", "midway_preview", approved=True, artifact_paths=["preview/rough.mp4"])

            # Empty/missing output must fail final_render
            empty_out = proj_dir / "outputs" / "empty.mp4"
            empty_out.write_bytes(b"")
            assert update_project_checkpoint("sneaker-drop", "final_render", artifact_paths=["outputs/empty.mp4"])["error"] == "artifact_not_found"

            final_file = proj_dir / "outputs" / "final.mp4"
            final_file.write_bytes(b"REAL_RENDER_V1")
            update_project_checkpoint("sneaker-drop", "final_render", artifact_paths=["outputs/final.mp4"])

            # Diagnostic-only contact_sheet without video_qc must fail with qa_required_check_missing
            from common.consent_store import record_qa_verification

            record_qa_verification(str(final_file), "contact_sheet", {"status": "generated", "diagnostic_only": True})
            assert update_project_checkpoint(
                "sneaker-drop", "qa_verified", approved=True, artifact_paths=["outputs/final.mp4"],
            )["error"] == "qa_required_check_missing"

            record_qa_verification(str(final_file), "video_qc", {"passed": False, "warnings": ["Black frames"]})
            assert update_project_checkpoint(
                "sneaker-drop", "qa_verified", approved=True, artifact_paths=["outputs/final.mp4"],
            )["error"] == "qa_verification_failed"

            # Passing contact_sheet alone must NOT mask a failing video_qc check on the same file
            record_qa_verification(str(final_file), "contact_sheet", {"passed": True})
            assert update_project_checkpoint(
                "sneaker-drop", "qa_verified", approved=True, artifact_paths=["outputs/final.mp4"],
            )["error"] == "qa_verification_failed"

            # Fix QC -> stale check triggers if artifact changes size afterward (even if a new contact_sheet ran!)
            record_qa_verification(str(final_file), "video_qc", {"passed": True, "warnings": []})
            final_file.write_bytes(b"REAL_RENDER_V2_MODIFIED")
            record_qa_verification(str(final_file), "contact_sheet", {"status": "generated", "diagnostic_only": True})
            assert update_project_checkpoint(
                "sneaker-drop", "qa_verified", approved=True, artifact_paths=["outputs/final.mp4"],
            )["error"] == "qa_verification_stale"

            # Re-verify current file -> delivery succeeds
            record_qa_verification(str(final_file), "video_qc", {"passed": True, "warnings": []})
            final = update_project_checkpoint("sneaker-drop", "qa_verified", approved=True, artifact_paths=["outputs/final.mp4"], notes="All checks green")
            assert final["state"]["phase"] == "delivered"
            assert Path(final["project_dir"], "qa-report.md").exists()
            assert get_project_state("sneaker-drop")["state"]["qa_verified"] is True

            from coedit_bootstrap.server import list_creative_projects
            listed = list_creative_projects()
            assert listed["ok"] is True and listed["count"] >= 1
            assert listed["projects"][0]["slug"] == "sneaker-drop"

            init_creative_project("skipped-project")
            save_creative_brief("skipped-project", {}, {}, [], approved=False)
            invalid = update_project_checkpoint("skipped-project", "final_render", artifact_paths=["outputs/skip.mp4"])
            assert invalid["error"] == "preview_not_approved"

            # Probe local python executable (and CapCut if on macOS)
            py_probe = probe_app_surface(sys.executable)
            assert py_probe["ok"] is True and len(py_probe["surfaces"]) >= 1
            if sys.platform == "darwin" and Path("/Applications/CapCut.app").exists():
                cc_probe = probe_app_surface("/Applications/CapCut.app")
                assert cc_probe["ok"] is True
                assert "macos_bundle_plist" in cc_probe["surfaces"]
        finally:
            os.environ["COEDIT_ROOT"] = prev or str(REPO_ROOT)


def _write_beat_wav(path: Path, duration_sec: float = 4.0, beat_interval: float = 0.5) -> None:
    sr = 16000
    total = int(sr * duration_sec)
    frames = bytearray()
    for n in range(total):
        t = n / sr
        mod = t % beat_interval
        env = 0.85 if mod < 0.08 else 0.08
        if t >= 2.0:
            env = min(0.95, env * 1.4)
        val = int(env * 28000 * math.sin(2 * math.pi * 180 * t))
        frames.extend(struct.pack("<h", max(-32767, min(32767, val))))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(bytes(frames))


def test_media_beat_sync_30cue_captions_and_vision_suite() -> None:
    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg not installed on host")

    os.environ["COEDIT_ROOT"] = str(REPO_ROOT)
    from coedit_media.server import (
        analyze_audio_beats,
        apply_captions_and_look,
        auto_cut_to_beats,
        create_thumbnail_or_poster,
        export_timeline_interchange,
        mix_audio_duck_normalize,
        probe_media,
    )
    from coedit_vision.server import (
        create_storyboard_sheet,
        extract_contact_sheet,
        extract_cut_frames,
        inspect_image_metrics,
        inspect_video_qc,
        render_audio_waveform_png,
    )

    with tempfile.TemporaryDirectory(prefix="coedit_e2e_") as tmp:
        d = Path(tmp)
        raw_clip = d / "raw.mp4"
        beat_wav = d / "beats.wav"
        beat_mp4 = d / "beat_cut.mp4"
        mixed = d / "mixed.mp4"
        final_mp4 = d / "final.mp4"
        srt = d / "caps.srt"
        sheet = d / "contact_sheet.png"
        cut_sheet = d / "cut_frames.png"
        waveform = d / "waveform.png"
        storyboard = d / "storyboard.png"
        poster = d / "poster.png"
        fcpxml = d / "timeline.fcpxml"

        subprocess.run(
            [
                "ffmpeg", "-y",
                "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=4",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(raw_clip),
            ],
            check=True, capture_output=True,
        )
        _write_beat_wav(beat_wav, duration_sec=4.0, beat_interval=0.5)

        beats = analyze_audio_beats(str(beat_wav), min_gap_sec=0.35)
        assert beats["ok"] is True
        assert beats["beats_count"] >= 4
        assert beats["estimated_bpm"] is not None

        bcut = auto_cut_to_beats(
            [{"path": str(raw_clip), "start_sec": 0.0}],
            str(beat_wav),
            str(beat_mp4),
            target_duration_sec=3.5,
            width=1080,
            height=1920,
            fps=30,
            cuts_per_n_beats=2,
        )
        assert bcut["ok"] is True
        assert bcut["probe"]["width"] == 1080 and bcut["probe"]["height"] == 1920
        assert len(bcut["cut_timestamps"]) >= 3

        # Build 30-cue SRT to verify scalable single-pass concat caption rendering
        srt_blocks = []
        for idx in range(30):
            s = idx * 0.11
            e = s + 0.09
            srt_blocks.append(f"{idx + 1}\n00:00:{s:06.3f}".replace(".", ",") + " --> " + f"00:00:{e:06.3f}".replace(".", ",") + f"\nWORD {idx + 1}\n")
        srt.write_text("\n".join(srt_blocks), encoding="utf-8")

        mix_res = mix_audio_duck_normalize(str(beat_mp4), str(mixed), music_path=str(beat_wav), target_profile="social-reels")
        assert mix_res["ok"] is True

        look_res = apply_captions_and_look(str(mixed), str(final_mp4), subtitle_path=str(srt), look_preset="cyber-contrast")
        assert look_res["ok"] is True and final_mp4.exists()

        cs = extract_contact_sheet(str(final_mp4), str(sheet), cols=3, rows=2, safe_zone_9x16=True)
        assert cs["ok"] is True and sheet.exists()

        cf = extract_cut_frames(str(final_mp4), str(cut_sheet), safe_zone_9x16=True)
        assert cf["ok"] is True and cut_sheet.exists()

        wf = render_audio_waveform_png(str(final_mp4), str(waveform))
        assert wf["ok"] is True and waveform.exists()

        qc = inspect_video_qc(str(final_mp4), expected_aspect="9:16")
        assert qc["ok"] is True and qc["integrated_lufs"] is not None
        assert qc["audio_present"] is True and qc["aspect_check"] == "passed"

        silent_video = d / "silent.mp4"
        subprocess.run(
            [
                "ffmpeg", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=1",
                "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(silent_video),
            ],
            check=True, capture_output=True,
        )
        silent_qc = inspect_video_qc(str(silent_video), expected_aspect="16:9")
        assert silent_qc["audio_present"] is False
        assert silent_qc["aspect_check"] == "passed"
        assert inspect_video_qc(str(silent_video), expected_aspect="4:3")["error"] == "unsupported_expected_aspect"
        assert render_audio_waveform_png(str(silent_video), str(d / "no-audio.png"))["error"] == "no_audio_or_decode_failed"

        thumb = create_thumbnail_or_poster(str(poster), width=1280, height=720, title_text="DROP READY", subtitle_text="COEDIT STUDIO")
        assert thumb["ok"] is True and poster.exists()

        metrics = inspect_image_metrics(str(poster))
        assert metrics["ok"] is True and len(metrics["dominant_palette"]) >= 1

        sb = create_storyboard_sheet(
            [
                {"label": "Hook", "beat_time": "0.0s", "caption": "Bold opening", "image_path": str(poster)},
                {"label": "Drop", "beat_time": "2.0s", "caption": "Product reveal", "bg_hex": "#1E293B"},
            ],
            str(storyboard),
        )
        assert sb["ok"] is True and storyboard.exists()

        xml = export_timeline_interchange([{"path": str(raw_clip), "duration_sec": 2.0}], str(fcpxml))
        assert xml["ok"] is True and "<fcpxml" in fcpxml.read_text(encoding="utf-8")


def test_blender_and_adobe_code_generators() -> None:
    from coedit_adobe.server import after_effects_build_comp, photoshop_build_poster
    from coedit_blender.server import build_camera_move_code, build_studio_scene_code

    studio_py = build_studio_scene_code(mood="cyber-neon", lens_mm=50.0)
    cam_py = build_camera_move_code(move_type="hero_reveal", duration_sec=4.0)
    ast.parse(studio_py)
    ast.parse(cam_py)

    ps = photoshop_build_poster("/tmp/out.psd", "/tmp/out.png", "NEON DROP", "2026", execute=False)
    ae = after_effects_build_comp("HeroComp", "/tmp/hero.aep", "NEON DROP", execute=False)
    assert ps["ok"] is True and "var doc =" in ps["jsx_code"]
    assert "let " not in ps["jsx_code"] and "const " not in ps["jsx_code"]
    assert ae["ok"] is True and "var comp =" in ae["jsx_code"]
    assert "let " not in ae["jsx_code"] and "const " not in ae["jsx_code"]


def test_blender_live_execution_requires_consent(monkeypatch: pytest.MonkeyPatch) -> None:
    from coedit_blender import server

    monkeypatch.setattr(server, "has_user_consent", lambda app_name: False)
    monkeypatch.setattr(server, "_send_live", lambda payload: pytest.fail("live bridge called without consent"))
    result = server.run_blender_script("bpy.ops.wm.save_as_mainfile(filepath='/tmp/test.blend')")
    assert result["ok"] is False
    assert result["error"] == "consent_required"


def test_capcut_rich_draft_backup_and_consent_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    prev = os.environ.get("COEDIT_ROOT")
    try:
        with tempfile.TemporaryDirectory(prefix="coedit_cc_root_") as tmp_root:
            tmp_repo = Path(tmp_root)
            os.environ["COEDIT_ROOT"] = str(tmp_repo)

            from common.consent_store import set_user_consent
            from coedit_capcut import server as capcut
            from coedit_capcut.server import create_or_update_draft, inspect_capcut_draft
            from coedit_pc_control.server import click_element

            assert click_element("CapCut", element_name="Export")["error"] == "consent_required"

            drafts_dir = tmp_repo / "drafts"
            assert create_or_update_draft(
                "TestReel", [{"path": str(tmp_repo / "clip.mp4"), "duration_sec": 2.0}],
                draft_root_override=str(drafts_dir),
            )["error"] == "consent_required"

            set_user_consent("capcut", True, note="test")
            assert capcut.sync_with_capcut_ui(action="not-a-real-action")["error"] == "unsupported_action"
            monkeypatch.setattr(capcut, "find_capcut_paths", lambda: {})
            monkeypatch.setattr(capcut, "focus_window", lambda app_name: {"ok": True})
            monkeypatch.setattr(capcut, "click_element", lambda *args, **kwargs: {"ok": False, "error": "click_failed"})
            monkeypatch.setattr(capcut, "capture_window_and_diff", lambda *args, **kwargs: {"ok": True})
            failed_ui = capcut.sync_with_capcut_ui(
                action="click_button",
                element_name="Export",
                screenshot_before_png=str(tmp_repo / "before.png"),
                screenshot_after_png=str(tmp_repo / "after.png"),
            )
            assert failed_ui["ok"] is False
            assert failed_ui["action_result"]["ok"] is False

            res1 = create_or_update_draft(
                "TestReel",
                [{"path": str(tmp_repo / "clip.mp4"), "duration_sec": 2.0, "fade_in_sec": 0.4}],
                texts=[{"text": "HELLO", "start_sec": 0.2, "duration_sec": 1.5}],
                audios=[{"path": str(tmp_repo / "music.wav"), "duration_sec": 2.0}],
                draft_root_override=str(drafts_dir),
            )
            assert res1["ok"] is True
            assert Path(res1["draft_dir"], "draft_info.json").exists()
            insp = inspect_capcut_draft(res1["draft_dir"])
            assert insp["plaintext_json"] is True
            assert insp["track_types"] == ["video", "audio", "text"]

            # Second edit creates timestamped backup
            res2 = create_or_update_draft(
                "TestReel",
                [{"path": str(tmp_repo / "clip.mp4"), "duration_sec": 3.0}],
                draft_root_override=str(drafts_dir),
            )
            assert res2["ok"] is True
            assert len(list((tmp_repo / ".coedit" / "backups" / "capcut").glob("TestReel_*"))) >= 1

            # Encrypted draft guard
            enc_dir = drafts_dir / "EncryptedProj"
            enc_dir.mkdir(parents=True)
            (enc_dir / "draft_content.json").write_bytes(b"\x00\xffENCRYPTED_CAPCUT_PAYLOAD")
            enc_check = inspect_capcut_draft(str(enc_dir))
            assert enc_check["plaintext_json"] is False and enc_check["encrypted_or_binary"] is True
            assert create_or_update_draft(
                "EncryptedProj", [{"path": str(tmp_repo / "clip.mp4"), "duration_sec": 2.0}],
                draft_root_override=str(drafts_dir),
            )["error"] == "encrypted_draft_schema"
    finally:
        os.environ["COEDIT_ROOT"] = prev or str(REPO_ROOT)


def test_bootstrap_scaffolds_and_validates_custom_mcp() -> None:
    prev = os.environ.get("COEDIT_ROOT")
    try:
        with tempfile.TemporaryDirectory(prefix="coedit_fac_") as tmp_root:
            tmp_repo = Path(tmp_root)
            os.environ["COEDIT_ROOT"] = str(tmp_repo)
            (tmp_repo / "mcp-servers" / "templates").mkdir(parents=True)
            for f in (
                "python_fastmcp_server.py.tmpl",
                "test_mcp_server.py.tmpl",
                "node_mcp_server.mjs.tmpl",
                "test_node_mcp_server.mjs.tmpl",
            ):
                shutil.copy2(REPO_ROOT / "mcp-servers" / "templates" / f, tmp_repo / "mcp-servers" / "templates" / f)
            shutil.copytree(REPO_ROOT / "mcp-servers" / "common", tmp_repo / "mcp-servers" / "common")
            shutil.copytree(REPO_ROOT / "mcp-servers" / "coedit_pc_control", tmp_repo / "mcp-servers" / "coedit_pc_control")
            shutil.copytree(REPO_ROOT / "mcp-servers" / "coedit_vision", tmp_repo / "mcp-servers" / "coedit_vision")
            (tmp_repo / "plugins" / "coedit").mkdir(parents=True)
            shutil.copy2(REPO_ROOT / "plugins" / "coedit" / "mcp_config.json", tmp_repo / "plugins" / "coedit" / "mcp_config.json")
            shutil.copy2(REPO_ROOT / ".mcp.json", tmp_repo / ".mcp.json")
            shutil.copy2(REPO_ROOT / "opencode.json", tmp_repo / "opencode.json")
            (tmp_repo / ".cursor").mkdir(parents=True)
            shutil.copy2(REPO_ROOT / ".cursor" / "mcp.json", tmp_repo / ".cursor" / "mcp.json")

            from common.consent_store import set_user_consent
            from coedit_bootstrap.server import scaffold_and_register_mcp

            set_user_consent("obs-studio", True, note="test")
            res = scaffold_and_register_mcp("OBS Studio", "obs64", register_everywhere=True, include_ui_sync=True)
            assert res["ok"] is True
            assert res["runtime"] == "python"
            assert res["handshake_passed"] is True
            assert len(res["registration"]["updated_files"]) == 4

            oc = json.loads((tmp_repo / "opencode.json").read_text(encoding="utf-8"))
            assert "coedit-obs-studio" in oc["mcp"]

            # Also verify Node MCP runtime scaffolding & real stdio handshake + healthcheck
            nm_src = REPO_ROOT / "node_modules"
            if nm_src.exists():
                nm_dst = tmp_repo / "node_modules"
                try:
                    nm_dst.symlink_to(nm_src, target_is_directory=True)
                except OSError:
                    shutil.copytree(nm_src, nm_dst)
                set_user_consent("reaper-daw", True, note="node test")
                node_res = scaffold_and_register_mcp(
                    "Reaper DAW", "reaper", register_everywhere=True, runtime="node",
                )
                assert node_res["ok"] is True, node_res
                assert node_res["runtime"] == "node"
                assert node_res["handshake_passed"] is True
                assert node_res["entrypoint"].endswith("server.mjs")
    finally:
        os.environ["COEDIT_ROOT"] = prev or str(REPO_ROOT)


def test_consent_normalization_revocation_and_ui_lock(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    from common.consent_store import acquire_ui_lock, has_user_consent, release_ui_lock, set_user_consent
    from coedit_adobe import server as adobe
    from coedit_pc_control import server as pc

    # Umbrella consent ("adobe") covers individual products unless explicitly revoked
    set_user_consent("adobe", True)
    assert has_user_consent("Photoshop") is True
    assert has_user_consent("after_effects") is True

    # Explicit denial on slug must beat all-desktop-apps regardless of spacing/casing
    set_user_consent("all-desktop-apps", True)
    set_user_consent("obs-studio", False)
    assert has_user_consent("OBS Studio") is False

    # Cooperative Single GUI Lock prevents concurrent workflows from colliding
    lock1 = acquire_ui_lock("agent-a", app_name="CapCut", workflow_id="wf-1", ttl_sec=30.0)
    assert lock1["ok"] is True
    lock2 = acquire_ui_lock("agent-b", app_name="Photoshop", workflow_id="wf-2", ttl_sec=30.0)
    assert lock2["ok"] is False and lock2["error"] == "ui_lock_busy"
    assert pc.focus_window("CapCut", workflow_id="wf-2")["error"] == "ui_lock_busy"
    assert release_ui_lock(workflow_id="wf-2")["error"] == "ui_lock_not_owner"
    assert release_ui_lock(workflow_id="wf-1")["ok"] is True

    # sync_adobe_ui must propagate failure instead of falsely returning ok=True
    monkeypatch.setattr(adobe, "focus_window", lambda title: {"ok": False, "error": "window_not_found"})
    monkeypatch.setattr(adobe, "capture_window_and_diff", lambda out, **kw: {"ok": True})
    sync_fail = adobe.sync_adobe_ui("photoshop", str(tmp_path / "shot.png"))
    assert sync_fail["ok"] is False


def test_probe_app_surface_cross_platform_cli_and_slugs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    from coedit_bootstrap import server as bootstrap
    from common.agent_registry import sanitize_server_slug

    s1 = sanitize_server_slug("Adobe Audition Pro")
    s2 = sanitize_server_slug("Adobe Audition CC")
    assert len(s1) <= 14 and len(s2) <= 14 and s1 != s2

    cli_script = tmp_path / "fake_tool.py"
    cli_script.write_text("#!/usr/bin/env python3\nprint('ok')\n", encoding="utf-8")
    monkeypatch.setattr(bootstrap, "is_windows", lambda: True)
    monkeypatch.setattr(bootstrap, "is_macos", lambda: False)
    monkeypatch.setattr(bootstrap, "is_linux", lambda: False)
    monkeypatch.setattr(
        bootstrap.subprocess,
        "run",
        lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, stdout="Usage: fake --render", stderr=""),
    )
    probed = bootstrap.probe_app_surface(str(cli_script))
    assert probed["ok"] is True
    assert "cli_executable" in probed["surfaces"]
    assert "cli_help_flags" in probed["surfaces"]


def test_mcp_hardening_input_validation_and_media_edge_cases(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    from coedit_adobe.server import create_illustrator_svg, render_after_effects_comp, run_extendscript
    from coedit_blender import server as blender
    from coedit_capcut.server import create_or_update_draft, sync_with_capcut_ui
    from coedit_media.server import export_timeline_interchange, mix_audio_duck_normalize, probe_media, trim_concat_and_reframe
    from coedit_resolve.server import import_and_build_timeline
    from coedit_vision.server import extract_contact_sheet, inspect_image_metrics, inspect_video_qc
    from common.consent_store import set_user_consent

    # Blender validation & headless preview default
    assert blender.run_blender_script("   ")["error"] == "empty_bpy_code"
    assert blender.run_blender_script("print(1)", blend_file=str(tmp_path / "missing.blend"))["error"] == "blend_file_not_found"
    assert blender.render_blender_preview(str(tmp_path / "p.png"), width=0)["error"] == "invalid_render_settings"
    called_live = []
    monkeypatch.setattr(blender, "_send_live", lambda payload: called_live.append(payload) or {"ok": True})
    monkeypatch.setattr(blender, "find_blender_paths", lambda: {"installed": False, "executable": None})
    preview_headless = blender.render_blender_preview(str(tmp_path / "p.png"))
    assert preview_headless["error"] == "blender_not_installed" and not called_live

    # CapCut validation
    set_user_consent("capcut", True)
    assert create_or_update_draft("EmptyProj", [], draft_root_override=str(tmp_path / "d"))["error"] == "empty_clips"
    assert create_or_update_draft("BadSpeed", [{"path": "x.mp4", "speed": 0}], draft_root_override=str(tmp_path / "d"))["error"] == "invalid_clip_speed"
    bad_export_file = tmp_path / "not_a_dir.txt"
    bad_export_file.write_text("hi", encoding="utf-8")
    assert sync_with_capcut_ui(
        action="trigger_export",
        export_dir=str(bad_export_file),
        screenshot_before_png="a.png",
        screenshot_after_png="b.png",
    )["error"] == "invalid_export_dir"

    # Adobe & Resolve validation
    assert run_extendscript("notepad", "var x=1;")["error"] == "unsupported_adobe_product"
    assert run_extendscript("photoshop", " ")["error"] == "empty_jsx"
    assert render_after_effects_comp(str(tmp_path / "missing.aep"), "Comp1", str(tmp_path / "out.mov"))["error"] == "project_not_found"
    assert create_illustrator_svg("not svg", str(tmp_path / "bad.svg"))["error"] == "invalid_svg_content"
    set_user_consent("davinci_resolve", True)
    assert import_and_build_timeline("", media_paths=[str(tmp_path / "clip.mp4")])["error"] == "timeline_name_required"
    assert import_and_build_timeline("Main", fcpxml_path=str(tmp_path / "missing.fcpxml"))["error"] == "file_not_found"

    # Vision & Media validation
    assert extract_contact_sheet(str(tmp_path / "missing.mp4"), str(tmp_path / "cs.png"), cols=0)["error"] == "invalid_grid_dimensions"
    corrupt_img = tmp_path / "corrupt.png"
    corrupt_img.write_bytes(b"not-a-png")
    assert inspect_image_metrics(str(corrupt_img))["error"] == "invalid_image_file"
    assert probe_media(str(tmp_path / "nope.mp4"))["error"] == "file_not_found"
    assert export_timeline_interchange([], str(tmp_path / "empty.otio"))["error"] == "empty_clips"

    # Real OTIO + 1:1 / speed / non-ducked mix test when ffmpeg is available
    if shutil.which("ffmpeg"):
        sq_clip = tmp_path / "sq.mp4"
        mus_wav = tmp_path / "mus.wav"
        subprocess.run(
            [
                "ffmpeg", "-y",
                "-f", "lavfi", "-i", "testsrc2=size=320x320:rate=30:duration=2",
                "-f", "lavfi", "-i", "sine=frequency=520:duration=2",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(sq_clip),
            ],
            check=True, capture_output=True,
        )
        _write_beat_wav(mus_wav, duration_sec=2.0)

        qc_sq = inspect_video_qc(str(sq_clip), expected_aspect="1:1")
        assert qc_sq["ok"] is True and qc_sq["aspect_check"] == "passed"

        odd_reframe = trim_concat_and_reframe(
            [{"path": str(sq_clip), "duration_sec": 2.0, "speed": 4.0}],
            str(tmp_path / "fast_even.mp4"),
            width=321,
            height=321,
        )
        assert odd_reframe["ok"] is True
        assert odd_reframe["probe"]["width"] == 320 and odd_reframe["probe"]["height"] == 320

        mixed_noduck = mix_audio_duck_normalize(
            str(sq_clip), str(tmp_path / "mixed_noduck.mp4"), music_path=str(mus_wav), duck_music_below_dialogue=False,
        )
        assert mixed_noduck["ok"] is True and probe_media(mixed_noduck["output_path"])["has_audio"] is True

        otio_path = tmp_path / "timeline.otio"
        otio = export_timeline_interchange([{"path": str(sq_clip), "duration_sec": 2.0}], str(otio_path), format="otio")
        assert otio["ok"] is True and otio["format"] == "otio"
        assert json.loads(otio_path.read_text(encoding="utf-8"))["OTIO_SCHEMA"] == "Timeline.1"


def test_security_hardening_blender_auth_scopes_qa_types_media_probes_and_ui_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    monkeypatch.setenv("COEDIT_BLENDER_BRIDGE_TOKEN", "test-bridge-secret-token-0123456789abcdef")

    # 1. Blender bridge requires auth_token and disables raw exec_bpy unless opted-in + consented
    from types import SimpleNamespace
    from coedit_blender.addons import coedit_blender_bridge as bridge
    from common.consent_store import has_user_consent, inspect_user_consent, record_qa_verification, set_user_consent
    from common.project_store import init_project, save_brief, update_checkpoint

    monkeypatch.setattr(bridge, "bpy", SimpleNamespace(app=SimpleNamespace(version_string="4.2.0")))
    ping = bridge._handle_payload({"action": "ping"})
    assert ping["ok"] is True and ping["auth_required"] is True
    assert bridge._handle_payload({"action": "get_scene_info"})["error"] == "unauthorized"
    assert bridge._handle_payload({"action": "exec_bpy", "code": "x=1", "auth_token": "wrong"})["error"] == "unauthorized"
    assert bridge._handle_payload({
        "action": "exec_bpy",
        "code": "result['x']=1",
        "auth_token": "test-bridge-secret-token-0123456789abcdef",
        "coedit_root": str(tmp_path),
    })["error"] == "raw_exec_disabled"

    monkeypatch.setenv("COEDIT_BLENDER_ALLOW_RAW_EXEC", "1")
    assert bridge._handle_payload({
        "action": "exec_bpy",
        "code": "result['x']=1",
        "auth_token": "test-bridge-secret-token-0123456789abcdef",
        "coedit_root": str(tmp_path),
    })["error"] == "consent_required"

    set_user_consent("blender", True, scope="ui-and-bridge")
    ok_exec = bridge._handle_payload({
        "action": "exec_bpy",
        "code": "result['x']=42",
        "auth_token": "test-bridge-secret-token-0123456789abcdef",
        "coedit_root": str(tmp_path),
    })
    assert ok_exec["ok"] is True and ok_exec["result"]["x"] == 42

    # 2. Scoped consent enforcement & wildcard transparency
    set_user_consent("capcut", True, scope="draft-only")
    assert has_user_consent("capcut", required_scope="draft") is True
    assert has_user_consent("capcut", required_scope="ui") is False
    set_user_consent("all-desktop-apps", True, scope="ui-and-bridge")
    wild = inspect_user_consent("photoshop")
    assert wild["granted"] is True and wild["granted_by_wildcard"] is True

    # 3. Trusted UI approval gate blocks unverified brief/preview approvals when ui_session.json is live
    from common.consent_store import sha256_hex

    (tmp_path / ".coedit").mkdir(parents=True, exist_ok=True)
    secret = "engine-ui-secret-xyz"
    (tmp_path / ".coedit" / "ui_session.json").write_text(
        json.dumps({"pid": os.getpid(), "secret_digest": sha256_hex(secret)}),
        encoding="utf-8",
    )
    init_project("ui-gate", "Test UI approval")
    blocked_pre = save_brief("ui-gate", {"mood": "bold"}, {}, ["shortform_9x16"], approved=True)
    assert blocked_pre["error"] == "ui_approval_required"
    save_brief("ui-gate", {"mood": "bold"}, {}, ["shortform_9x16"], approved=False)
    blocked_cp = update_checkpoint("ui-gate", "brief_approved", approved=True)
    assert blocked_cp["error"] == "ui_approval_required"

    monkeypatch.setenv("COEDIT_UI_APPROVAL_SECRET", secret)
    approved_cp = update_checkpoint("ui-gate", "brief_approved", approved=True)
    assert approved_cp["state"]["brief_approved"] is True
    assert approved_cp["state"]["approval_sources"]["brief_approved"] == "desktop_ui"
    monkeypatch.delenv("COEDIT_UI_APPROVAL_SECRET", raising=False)
    (tmp_path / ".coedit" / "ui_session.json").unlink(missing_ok=True)

    # 4. Audio QC & Image metrics type-matching + Media probe failure propagation
    wav_out = Path(approved_cp["project_dir"]) / "outputs" / "mix.wav"
    _write_beat_wav(wav_out, duration_sec=1.5)
    record_qa_verification(str(wav_out), "audio_waveform", {"status": "generated", "diagnostic_only": True})
    assert "image_metrics" not in (json.loads((tmp_path / ".coedit" / "qa_state.json").read_text())["targets"][str(wav_out.resolve())]["checks"])

    img_out = Path(approved_cp["project_dir"]) / "outputs" / "thumb.png"
    from coedit_media import server as media
    from coedit_vision.server import inspect_audio_qc, inspect_image_metrics

    media.create_thumbnail_or_poster(str(img_out), title_text="TEST")
    record_qa_verification(str(img_out), "storyboard", {"status": "generated", "diagnostic_only": True})
    assert inspect_image_metrics(str(img_out))["ok"] is True

    if shutil.which("ffmpeg"):
        aqc = inspect_audio_qc(str(wav_out))
        assert aqc["ok"] is True

        # Failed final probe in trim_concat_and_reframe / auto_cut_to_beats must fail outer ok=False
        vid_in = tmp_path / "clip_in.mp4"
        subprocess.run(
            [
                "ffmpeg", "-y",
                "-f", "lavfi", "-i", "testsrc2=size=320x320:rate=30:duration=1",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", str(vid_in),
            ],
            check=True, capture_output=True,
        )
        monkeypatch.setattr(media, "_verify_media_output", lambda *a, **kw: {"ok": False, "error": "output_probe_failed"})
        failed_reframe = media.trim_concat_and_reframe([{"path": str(vid_in), "duration_sec": 1.0}], str(tmp_path / "out_bad.mp4"))
        assert failed_reframe["ok"] is False and failed_reframe["error"] == "output_probe_failed"

    # 5. AppleScript escape strips newlines too
    from coedit_pc_control.server import _applescript_escape

    assert "\n" not in _applescript_escape('App"\ndo shell script "id"\n"')


def test_genai_secrets_browser_and_requirements(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    (tmp_path / ".agents" / "skills").mkdir(parents=True, exist_ok=True)
    from common.consent_store import load_coedit_secrets, resolve_coedit_secret, save_coedit_secrets
    from coedit_bootstrap.server import check_task_requirements, coedit_preflight_check, inspect_browser_capabilities
    from coedit_genai import server as genai_srv

    # 1. Secrets vault writes 0600 .coedit/secrets.env and never leaks via status
    assert genai_srv.genai_status()["gemini_api_key_configured"] is False
    saved = save_coedit_secrets({"GEMINI_API_KEY": "test-secret-abc"})
    assert saved["GEMINI_API_KEY"] is True
    sec_file = tmp_path / ".coedit" / "secrets.env"
    assert sec_file.is_file()
    if os.name != "nt":
        assert (sec_file.stat().st_mode & 0o777) == 0o600
    assert load_coedit_secrets().get("GEMINI_API_KEY") == "test-secret-abc"
    assert resolve_coedit_secret("GEMINI_API_KEY") == "test-secret-abc"
    assert genai_srv.genai_status()["gemini_api_key_configured"] is True

    cleared = save_coedit_secrets({"GEMINI_API_KEY": ""})
    assert cleared["GEMINI_API_KEY"] is False
    assert resolve_coedit_secret("GEMINI_API_KEY") == ""

    # 2. GenAI validation fails honestly when key is unset or inputs invalid
    missing_img = genai_srv.generate_image_gemini("minimal poster", str(tmp_path / "out.png"))
    assert missing_img["ok"] is False and missing_img["error"] == "gemini_api_key_missing"
    bad_aspect = genai_srv.generate_image_gemini("poster", str(tmp_path / "out.png"), aspect_ratio="7:3")
    assert bad_aspect["ok"] is False and bad_aspect["error"] == "unsupported_aspect_ratio"
    missing_vid = genai_srv.generate_video_gemini("hero clip", str(tmp_path / "out.mp4"))
    assert missing_vid["ok"] is False and missing_vid["error"] == "gemini_api_key_missing"
    missing_tts = genai_srv.generate_speech_gemini("hello", str(tmp_path / "voice.wav"))
    assert missing_tts["ok"] is False and missing_tts["error"] == "gemini_api_key_missing"
    bad_html = genai_srv.render_html_motion_frames(str(tmp_path / "missing.html"), str(tmp_path / "out.mp4"))
    assert bad_html["ok"] is False and bad_html["error"] == "html_not_found"

    # 3. Mocked Gemini SDK happy paths verify PNG/WAV generation cleanly
    buf = io.BytesIO()
    from PIL import Image

    Image.new("RGB", (64, 64), (20, 40, 80)).save(buf, format="PNG")
    png_bytes = buf.getvalue()

    class _Inline:
        def __init__(self, data: bytes, mime_type: str = ""):
            self.data = data
            self.mime_type = mime_type

    class _Part:
        def __init__(self, inline_data):
            self.inline_data = inline_data

    class _Cand:
        def __init__(self, parts):
            self.content = type("Content", (), {"parts": parts})()

    class _FakeModels:
        def generate_content(self, model: str, contents, config=None):
            if "tts" in model:
                return type("Resp", (), {"candidates": [_Cand([_Part(_Inline(b"\x00\x01" * 480, "audio/pcm"))])]})()
            return type("Resp", (), {"candidates": [_Cand([_Part(_Inline(png_bytes, "image/png"))])]})()

    monkeypatch.setattr(genai_srv, "_gemini_client", lambda: (type("Client", (), {"models": _FakeModels()})(), None))
    img_res = genai_srv.generate_image_gemini("sneaker hero", str(tmp_path / "gen.png"), aspect_ratio="1:1")
    assert img_res["ok"] is True and img_res["width"] == 64 and Path(img_res["output_path"]).is_file()
    tts_res = genai_srv.generate_speech_gemini("Drop incoming.", str(tmp_path / "tts.wav"))
    assert tts_res["ok"] is True and Path(tts_res["output_path"]).is_file()

    # 4. Browser capabilities & preflight/task requirements include creative expansion
    caps = inspect_browser_capabilities()
    assert {"recommended_by_runtime", "opencode_browse", "antigravity_chrome_devtools", "playwright", "chromium_installed"} <= set(caps.keys())
    pref = coedit_preflight_check()
    assert "browser" in pref and "genai" in pref
    req = check_task_requirements(["ui_design", "launch_motion", "genai_image", "genai_video", "genai_voice", "browser_control"])
    checked = {x["capability"] for x in req["ready"] + req["missing"]}
    assert checked == {"ui_design", "launch_motion", "genai_image", "genai_video", "genai_voice", "browser_control"}


def test_capability_catalog_requests_and_managed_tools_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    tools_dir = tmp_path / "managed_tools"
    monkeypatch.setenv("COEDIT_TOOLS_DIR", str(tools_dir))
    (tmp_path / ".agents" / "skills").mkdir(parents=True, exist_ok=True)
    (tmp_path / "skills").mkdir(parents=True, exist_ok=True)
    shutil.copy2(REPO_ROOT / "skills" / "external-catalog.json", tmp_path / "skills" / "external-catalog.json")

    from coedit_bootstrap.server import (
        inspect_capability_catalog,
        list_capability_requests,
        request_capability_install,
    )
    from common.consent_store import decide_capability_request
    from common.platform_paths import find_executable

    # 1. COEDIT_TOOLS_DIR binaries resolve first in find_executable
    (tools_dir / "bin").mkdir(parents=True, exist_ok=True)
    fake_bin = tools_dir / "bin" / "coedit_dummy_tool"
    fake_bin.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
    fake_bin.chmod(0o755)
    assert find_executable(["coedit_dummy_tool"]) == str(fake_bin)

    # 2. Catalog lookup filters external packs cleanly
    cat = inspect_capability_catalog("remotion")
    assert cat["ok"] is True
    assert any("remotion" in str(p.get("package", "")) for p in cat["recommended_external"])

    # 3. Trust tier classification & duplicate pending request dedupe
    r1 = request_capability_install(
        kind="skill",
        name="remotion-best-practices",
        source="remotion-dev/skills@remotion-best-practices",
        reason="Need advanced Remotion composition helpers.",
    )
    assert r1["ok"] is True and r1["status"] == "pending_user_approval"
    assert r1["request"]["trust_tier"] == "verified_catalog"

    r1_dup = request_capability_install(
        kind="skill",
        name="remotion-best-practices",
        source="remotion-dev/skills@remotion-best-practices",
        reason="Need advanced Remotion composition helpers.",
    )
    assert r1_dup["request"]["id"] == r1["request"]["id"]

    r2 = request_capability_install(
        kind="cli",
        name="opencode",
        source="opencode-ai",
        reason="Open-source coding CLI.",
    )
    assert r2["request"]["trust_tier"] == "official_registry"

    r3 = request_capability_install(
        kind="skill",
        name="custom-ext",
        source="https://github.com/someone/custom-ext",
        reason="Custom external skill.",
    )
    assert r3["request"]["trust_tier"] == "external_unverified"

    listed = list_capability_requests()
    assert len(listed["requests"]) == 3
    dec = decide_capability_request(r3["request"]["id"], approved=False, note="Unverified")
    assert dec["ok"] is True and dec["request"]["status"] == "denied"


def test_revision_reset_checkpoint_rewind_and_creative_skills(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    (tmp_path / ".coedit").mkdir(parents=True, exist_ok=True)
    from coedit_bootstrap.server import (
        init_creative_project,
        reset_project_for_revision,
        save_creative_brief,
        update_project_checkpoint,
    )
    from common.consent_store import record_qa_verification, verify_project_qa_evidence
    from coedit_media import server as media

    # 1. Initialize project, create input + draft artifacts, reach delivered state
    proj = init_creative_project("rev-test", "Make a stickman explainer")
    proj_dir = Path(proj["project_dir"])
    input_file = proj_dir / "inputs" / "clip.txt"
    input_file.write_text("user input untouched", encoding="utf-8")
    save_creative_brief("rev-test", {"mood": "witty"}, {}, ["shortform_9x16"], approved=True)

    prev_img = proj_dir / "preview" / "board.png"
    out_img = proj_dir / "outputs" / "final.png"
    media.create_thumbnail_or_poster(str(prev_img), title_text="V1 PREVIEW")
    media.create_thumbnail_or_poster(str(out_img), title_text="V1 FINAL")

    update_project_checkpoint("rev-test", "midway_preview", approved=True, artifact_paths=["preview/board.png"])
    update_project_checkpoint("rev-test", "final_render", approved=True, artifact_paths=["outputs/final.png"])
    record_qa_verification(str(out_img), "image_metrics", {"passed": True, "ok": True})
    done = update_project_checkpoint("rev-test", "qa_verified", approved=True, artifact_paths=["outputs/final.png"])
    assert done["state"]["phase"] == "delivered"

    # 2. edit_only reset archives generated files to archive/v1/, preserves inputs/, clears QA, keeps brief_approved
    r_edit = reset_project_for_revision("rev-test", scope="edit_only", reason="Punchier pacing", archive_previous=True)
    assert r_edit["ok"] is True and r_edit["revision"] == 2
    assert r_edit["state"]["phase"] == "production"
    assert r_edit["state"]["brief_approved"] is True
    assert r_edit["state"]["midway_preview_approved"] is False
    assert r_edit["state"]["qa_verified"] is False
    assert input_file.is_file() and input_file.read_text(encoding="utf-8") == "user input untouched"
    assert not prev_img.exists() and not out_img.exists()
    archived_out = proj_dir / "archive" / "v1" / "outputs" / "final.png"
    assert archived_out.is_file()
    assert verify_project_qa_evidence([str(archived_out)])["ok"] is False

    # 3. full_rescript reset rewinds back to brief_pending cleanly even after approval
    r_full = reset_project_for_revision("rev-test", scope="full_rescript", reason="New angle", archive_previous=True)
    assert r_full["ok"] is True and r_full["revision"] == 3
    assert r_full["state"]["phase"] == "brief_pending"
    assert r_full["state"]["brief_approved"] is False

    # 4. Rejecting checkpoint after delivery rewinds cleanly too
    media.create_thumbnail_or_poster(str(prev_img), title_text="V3 PREVIEW")
    update_project_checkpoint("rev-test", "brief_approved", approved=True)
    update_project_checkpoint("rev-test", "midway_preview", approved=True, artifact_paths=["preview/board.png"])
    rew = update_project_checkpoint("rev-test", "midway_preview", approved=False, notes="Need tighter opening")
    assert rew["state"]["phase"] == "production"
    assert rew["state"]["midway_preview_approved"] is False

    # 5. Verify new MIT directing/multisource/roblox/stickman skills & seekable rig template
    for s in ("coedit-subagent-directing", "coedit-multisource-production", "coedit-roblox-content", "coedit-stickman-studio"):
        assert (REPO_ROOT / ".agents" / "skills" / s / "SKILL.md").is_file()
    rig = (REPO_ROOT / ".agents" / "skills" / "coedit-stickman-studio" / "references" / "stickman-rig-template.html").read_text(encoding="utf-8")
    assert "window.__coeditSeek" in rig


def test_enterprise_security_blender_final_and_secret_priority(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    monkeypatch.setenv("GEMINI_API_KEY", "ambient-stale-env-key")
    (tmp_path / ".coedit").mkdir(parents=True, exist_ok=True)
    from common.consent_store import resolve_coedit_secret, save_coedit_secrets
    from coedit_blender import server as blender_srv
    from coedit_genai import server as genai_srv

    # 1. Settings secrets.env overrides ambient shell environment
    save_coedit_secrets({"GEMINI_API_KEY": "settings-vault-priority-key"})
    assert resolve_coedit_secret("GEMINI_API_KEY") == "settings-vault-priority-key"

    # 2. render_blender_final accepts prefer_live without NameError, stage_product_studio runs headless cleanly without live consent error
    monkeypatch.setattr(blender_srv, "has_user_consent", lambda _a: False)
    monkeypatch.setattr(blender_srv, "find_blender_paths", lambda: {"installed": False, "executable": None, "addons_dirs": []})
    res_final = blender_srv.render_blender_final(str(tmp_path / "final.png"))
    assert res_final["ok"] is False and res_final["error"] == "blender_not_installed"
    res_stage = blender_srv.stage_product_studio()
    assert res_stage["ok"] is False and res_stage["error"] == "blender_not_installed"

    # 3. render_html_motion_frames enforces bounded width/duration limits
    html_file = tmp_path / "index.html"
    html_file.write_text("<html><body></body></html>", encoding="utf-8")
    res_lim = genai_srv.render_html_motion_frames(str(html_file), str(tmp_path / "huge.mp4"), width=8192)
    assert res_lim["ok"] is False and res_lim["error"] == "render_limits_exceeded"


def test_media_reframe_title_overlay_and_macos_pc_control_fixes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    (tmp_path / ".coedit").mkdir(parents=True, exist_ok=True)
    from coedit_media import server as media
    from coedit_pc_control import server as pc
    from common.consent_store import set_user_consent

    # 1. trim_concat_and_reframe supports top title_text overlay badge cleanly
    img_in = tmp_path / "frame.png"
    media.create_thumbnail_or_poster(str(img_in), width=720, height=1280, title_text="SRC")
    vid_out = tmp_path / "reframed_titled.mp4"
    res = media.trim_concat_and_reframe(
        clips=[{"path": str(img_in), "duration_sec": 1.2}],
        output_path=str(vid_out),
        width=540,
        height=960,
        fps=24,
        quality="preview",
        title_text="DEMO CLIP",
    )
    assert res["ok"] is True
    assert res["probe"]["width"] == 540 and res["probe"]["height"] == 960

    # 2. coedit_pc_control macOS list_windows & coordinate click_element
    set_user_consent("Finder", granted=True, scope="ui-and-bridge")
    monkeypatch.setattr(pc, "is_windows", lambda: False)
    monkeypatch.setattr(pc, "is_linux", lambda: False)
    monkeypatch.setattr(pc, "is_macos", lambda: True)
    monkeypatch.setattr(pc.shutil, "which", lambda _cmd: "/usr/bin/osascript")

    class _FakeProc:
        def __init__(self, stdout: str = "", returncode: int = 0) -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = ""

    monkeypatch.setattr(pc.subprocess, "run", lambda *a, **k: _FakeProc("Finder|101, CoEdit|202"))
    lw = pc.list_windows()
    assert lw["ok"] is True and lw["platform"] == "darwin"
    assert lw["windows"] == [{"name": "Finder", "pid": 101}, {"name": "CoEdit", "pid": 202}]

    monkeypatch.setattr(pc, "_macos_click_xy", lambda x, y: {"ok": True, "clicked_xy": [x, y]})
    ck = pc.click_element("Finder", x=120, y=240)
    assert ck == {"ok": True, "clicked_xy": [120, 240]}
    bad_ck = pc.click_element("Finder", x=-5, y=10)
    assert bad_ck["ok"] is False and bad_ck["error"] == "invalid_coordinates"


def test_extract_audio_and_media_proxy(tmp_path: Path, monkeypatch) -> None:
    """Verify coedit_media audio extraction, optional video strip, conditional 540p proxy, and path containment."""
    ffmpeg = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
    if not Path(ffmpeg).exists():
        pytest.skip("ffmpeg not available")

    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    from coedit_media import server as media

    proj = tmp_path / "projects" / "demo-ingest"
    inputs = proj / "inputs"
    ingest = proj / "working" / "ingest"
    inputs.mkdir(parents=True)
    ingest.mkdir(parents=True)

    av_clip = inputs / "speech_clip.mp4"
    silent_clip = inputs / "silent_clip.mp4"
    large_clip = inputs / "ultra_vertical.mp4"

    subprocess.run(
        [
            ffmpeg, "-y",
            "-f", "lavfi", "-i", "color=c=navy:s=720x1280:d=1.2:r=24",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2:sample_rate=48000",
            "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest",
            str(av_clip),
        ],
        check=True, capture_output=True, timeout=30,
    )
    subprocess.run(
        [
            ffmpeg, "-y",
            "-f", "lavfi", "-i", "color=c=black:s=640x360:d=0.8:r=24",
            "-c:v", "libx264", "-preset", "ultrafast", "-an",
            str(silent_clip),
        ],
        check=True, capture_output=True, timeout=30,
    )
    subprocess.run(
        [
            ffmpeg, "-y",
            "-f", "lavfi", "-i", "color=c=teal:s=1280x2276:d=0.8:r=30",
            "-c:v", "libx264", "-preset", "ultrafast", "-an",
            str(large_clip),
        ],
        check=True, capture_output=True, timeout=30,
    )

    out_m4a = ingest / "speech_clip_audio.m4a"
    out_nosound = ingest / "speech_clip_nosound.mp4"
    ext = media.extract_audio_from_media(
        str(av_clip),
        str(out_m4a),
        output_format="m4a",
        strip_video_path=str(out_nosound),
    )
    assert ext["ok"] is True
    assert ext["has_audio"] is True
    assert out_m4a.is_file() and out_m4a.stat().st_size > 0
    assert out_nosound.is_file() and ext.get("stripped_has_audio") is False
    assert media.probe_media(str(out_nosound))["has_audio"] is False

    silent_res = media.extract_audio_from_media(str(silent_clip), str(ingest / "silent_audio.m4a"))
    assert silent_res["ok"] is True
    assert silent_res["has_audio"] is False
    assert silent_res["skipped"] == "no_audio_stream"

    escaped = media.extract_audio_from_media(str(av_clip), str(tmp_path / "escaped.m4a"))
    assert escaped["ok"] is False and escaped["error"] == "unsafe_path_outside_project"

    sym_target = ingest / "sym_audio.m4a"
    sym_target.symlink_to(tmp_path / "outside.m4a")
    sym_res = media.extract_audio_from_media(str(av_clip), str(sym_target))
    assert sym_res["ok"] is False and sym_res["error"] == "unsafe_symlink"

    proxy_out = ingest / "ultra_vertical_proxy_540p.mp4"
    px = media.create_media_proxy(str(large_clip), str(proxy_out), max_short_side=540, fps=24)
    assert px["ok"] is True
    assert px["width"] == 540
    assert px["height"] == 960
    assert abs(float(px["fps"]) - 24.0) < 0.5
    assert proxy_out.is_file() and proxy_out.stat().st_size > 0

    no_vid = media.create_media_proxy(str(out_m4a), str(ingest / "bad_proxy.mp4"))
    assert no_vid["ok"] is False and no_vid["error"] == "no_video_stream"

    bad_proxy_esc = media.create_media_proxy(str(large_clip), str(tmp_path / "esc_proxy.mp4"))
    assert bad_proxy_esc["ok"] is False and bad_proxy_esc["error"] == "unsafe_path_outside_project"


def test_pc_control_os_permissions_fast_open_macro_and_surface_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify OS permission checks, direct file opening, batched UI macros, browser CDP gating, and .coedit/app_surfaces caching."""
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    (tmp_path / ".coedit").mkdir(parents=True, exist_ok=True)
    mcp_tpl_src = REPO_ROOT / "mcp-servers" / "templates"
    (tmp_path / "mcp-servers").mkdir(parents=True, exist_ok=True)
    shutil.copytree(mcp_tpl_src, tmp_path / "mcp-servers" / "templates", dirs_exist_ok=True)

    from common.consent_store import set_user_consent
    from coedit_bootstrap import server as boot
    from coedit_pc_control import server as pc

    perms = pc.check_os_permissions()
    assert perms["ok"] is True
    assert perms["platform"] in ("darwin", "win32", "linux")

    sample_file = tmp_path / "demo.mp4"
    sample_file.write_bytes(b"0" * 64)
    sym_file = tmp_path / "sym.mp4"
    sym_file.symlink_to(sample_file)

    assert pc.open_file_in_app("CapCut", str(sample_file))["error"] == "consent_required"
    set_user_consent("CapCut", True, scope="ui-and-bridge")
    assert pc.open_file_in_app("CapCut", str(tmp_path / "missing.mp4"))["error"] == "file_not_found"
    assert pc.open_file_in_app("CapCut", str(sym_file))["error"] == "unsafe_symlink"

    monkeypatch.setattr(pc, "_open_file_os", lambda app_name, resolved_file: {"ok": True, "app_name": app_name})
    monkeypatch.setattr(pc, "list_windows", lambda: {"ok": True, "windows": [{"name": "CapCut", "pid": 42}]})
    monkeypatch.setattr(pc, "focus_window", lambda app_name, workflow_id="": {"ok": True, "app_name": app_name})
    op = pc.open_file_in_app("CapCut", str(sample_file), wait_ready_sec=1.0)
    assert op["ok"] is True and op["window_ready"] is True

    exp_dir = tmp_path / "exports"
    exp_dir.mkdir(parents=True, exist_ok=True)

    def _fake_hotkey(app_name: str, keys: list[str], workflow_id: str = "") -> dict[str, Any]:
        (exp_dir / "rendered.mp4").write_bytes(b"mp4bytes")
        return {"ok": True, "sent": keys}

    monkeypatch.setattr(pc, "send_hotkey", _fake_hotkey)
    from coedit_vision import server as vision

    mid_shot = tmp_path / "mid_shot.png"
    capture_calls: list[str] = []

    def _fake_capture(output_png: str, window_title: str = "", previous_png: str = "") -> dict[str, Any]:
        capture_calls.append(output_png)
        Path(output_png).write_bytes(b"\x89PNG\r\n\x1a\n")
        return {"ok": True, "output_png": output_png}

    monkeypatch.setattr(vision, "capture_window_and_diff", _fake_capture)
    mac = pc.run_ui_macro(
        "CapCut",
        steps=[
            {"op": "focus"},
            {"op": "open_file", "file_path": str(sample_file)},
            {"op": "wait_ms", "ms": 20},
            {"op": "screenshot"},
            {"op": "hotkey", "keys": ["command", "e"]},
            {"op": "wait_export", "export_dir": str(exp_dir), "timeout_sec": 3.0},
        ],
        screenshot_after_png=str(mid_shot),
        export_dir=str(exp_dir),
    )
    assert mac["ok"] is True
    assert mac["steps_completed"] == 6
    assert capture_calls == [str(mid_shot)]
    assert mac["after_screenshot"]["output_png"] == str(mid_shot)
    assert str(exp_dir.resolve() / "rendered.mp4") == mac["exported_file"]

    bad_mac = pc.run_ui_macro("CapCut", steps=[{"op": "focus"}, {"op": "unknown_step"}])
    assert bad_mac["ok"] is False and bad_mac["failed_step"] == 1

    # Browser CDP gating: read actions allowed without consent, write actions require 'browser' consent
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        unused_port = sock.getsockname()[1]

    assert pc.browser_session_action(action="invalid_op")["error"] == "unsupported_browser_action"
    assert pc.browser_session_action(action="open_url", url="https://example.com")["error"] == "consent_required"
    st = pc.browser_session_action(action="status", port=unused_port)
    assert st["ok"] is True and st["connected"] is False
    set_user_consent("browser", True, scope="ui-and-bridge")
    bad_scheme = pc.browser_session_action(action="open_url", url="javascript:alert(1)", headless=True, port=unused_port)
    assert bad_scheme["error"] == "unsupported_url_scheme"

    # probe_app_surface caches .coedit/app_surfaces/<slug>.json and scaffold exposes rich open_media_file/run_app_macro
    probed = boot.probe_app_surface(sys.executable)
    assert probed["ok"] is True
    assert probed.get("fast_load_strategy")
    assert Path(probed["surface_cache_path"]).is_file()

    set_user_consent("mytool", True, scope="mcp-factory")
    set_user_consent("MyTool", True, scope="ui-and-bridge")
    scaf = boot.scaffold_and_register_mcp("MyTool", Path(sys.executable).name, register_everywhere=False, include_ui_sync=True)
    assert scaf["ok"] is True and scaf["handshake_passed"] is True
    gen_code = (tmp_path / "mcp-servers" / "custom" / "mytool_mcp" / "server.py").read_text(encoding="utf-8")
    assert "def open_media_file(" in gen_code and "def run_app_macro(" in gen_code


def test_roblox_stickman_surface_discovery_and_presets(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify Roblox Studio / Stick Man built-in MCP detection and upgraded story templates & presets."""
    monkeypatch.setenv("COEDIT_ROOT", str(tmp_path))
    (tmp_path / ".coedit").mkdir(parents=True, exist_ok=True)
    from coedit_bootstrap import server as boot

    fake_studio = tmp_path / "RobloxStudio.app"
    studio_mcp = fake_studio / "Contents" / "MacOS" / "StudioMCP"
    studio_mcp.parent.mkdir(parents=True, exist_ok=True)
    studio_mcp.write_bytes(b"#!/bin/sh\n")

    fake_stick = tmp_path / "Stick Man.app"
    stick_bin = fake_stick / "Contents" / "MacOS" / "stick-man"
    stick_bin.parent.mkdir(parents=True, exist_ok=True)
    stick_bin.write_bytes(b"#!/bin/sh\n")

    p_studio = boot.probe_app_surface(str(fake_studio))
    assert p_studio["ok"] is True
    assert "builtin_mcp_server" in p_studio["surfaces"]
    assert p_studio["recommended_tier"] == "Tier 1 (CLI / Built-in MCP Bridge)"
    assert p_studio["details"]["builtin_mcp_command"] == str(studio_mcp)

    p_stick = boot.probe_app_surface(str(fake_stick))
    assert p_stick["ok"] is True
    assert "builtin_mcp_server" in p_stick["surfaces"]
    assert "--mcp" in p_stick["details"]["builtin_mcp_command"]

    presets = json.loads((REPO_ROOT / "presets" / "defaults.json").read_text(encoding="utf-8"))
    assert "viral-word-pop" in presets["captions"]
    assert "roblox-vibrant" in presets["color_looks"]
    assert "stickman-noir-slate" in presets["color_looks"]
    assert "roblox-blockbuster" in presets["motion_themes"]
    assert "stickman-neon-3d" in presets["motion_themes"]

    catalog = json.loads((REPO_ROOT / "templates" / "catalog.json").read_text(encoding="utf-8"))
    tpl_ids = {t["id"]: t for t in catalog["templates"]}
    assert "stickman_story_9x16" in tpl_ids
    assert "roblox_story_9x16" in tpl_ids
    assert (REPO_ROOT / tpl_ids["stickman_story_9x16"]["file"]).is_file()
    assert (REPO_ROOT / tpl_ids["roblox_story_9x16"]["file"]).is_file()
