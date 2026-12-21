---
name: coedit-visual-qa
description: Multimodal visual and audio quality inspection workflow using coedit-vision (scene-cut frames, audio waveform strips, safe-zone overlays, storyboards, image metrics, and UI diffs).
---

# CoEdit Visual & Audio QA

Never declare a creative output or UI automation step done based solely on exit code `0`.

## Mandatory Checks

1. **Videos (`9:16` / `16:9` / `1:1` / `4:5`)**:
   - Run `inspect_video_qc` first, passing the requested `expected_aspect` — optionally pass `cut_frames_png` / `contact_sheet_png` (and `safe_zone_9x16=true` only for `9:16` renders) in the same call for fast single-pass inspection. Check `audio_present` before requesting audio-only checks.
   - Run `render_audio_waveform_png` only when `audio_present` is true; if false, record that audio QA is not applicable.
   - Or run `extract_cut_frames` / `extract_contact_sheet` directly when inspecting extra timestamps. Set `safe_zone_9x16=true` only for a 9:16 deliverable.
   - Visually inspect generated PNGs with an image-viewing tool available to the agent. If none is available, report that visual review could not be performed; do not claim it passed.
   - Diagnostic generators (`extract_contact_sheet`, `extract_cut_frames`, `render_audio_waveform_png`, `create_storyboard_sheet`, `capture_window_and_diff`) do not satisfy delivery QA on their own; `qa_verified` and `qa_stop_hook` require a passing type-matched check (`inspect_video_qc` for videos, `inspect_image_metrics` for images, or `inspect_audio_qc` for audio-only renders).
2. **Mid-Way Preview Storyboard**:
   - Show a rough preview for user approval. Create a storyboard when a still overview helps explain the work; it is not required when the preview itself is clear.
3. **Images / 3D Renders**:
   - Run `inspect_image_metrics` (brightness, contrast, sharpness, center balance, shadow/highlight clipping, palette swatches) and visually inspect the PNG with an available image-viewing tool.
4. **Audio-Only Renders**:
   - Run `inspect_audio_qc` to check stream presence, duration, LUFS, true peak clipping, and unexpected silence gaps.
5. **Desktop UI Control**:
   - Run `capture_window_and_diff` before and after clicks/exports and visually confirm the screen state changed cleanly.
6. **Record Checkpoint (Verified Evidence Enforced)**:
   - `update_project_checkpoint(slug, "qa_verified", approved=True, artifact_paths=[...])` independently validates that every output exists inside the project folder and has current, passing type-matched `.coedit/qa_state.json` evidence.
   - If any check returned `passed: false`, fix the underlying issue and re-run `coedit-vision` before closing out or marking `qa_verified`.
