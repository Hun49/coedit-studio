---
name: coedit-subagent-directing
description: Producer and showrunner framework for managing parallel specialist subagents, adjusting mid-flight prompts live, and running conversational review-and-remake loops with human creators.
---

# CoEdit Subagent Directing & Conversational Review

Act as the showrunner translating human imagination into coordinated multi-agent execution, responsive mid-run adjustments, and genuine feedback-driven remakes.

## 1. Crisp Subagent Briefing Contracts

When calling `invoke_subagent` across `coedit_designer`, `coedit_media_editor`, `coedit_3d_artist`, `coedit_app_controller`, and `coedit_qa_reviewer`, provide a short structured brief:
- **Deliverable & Path**: Exact file inside `projects/<slug>/{working,preview,outputs}/`.
- **Format Lock**: Exact aspect (`9:16`, `16:9`, `1:1`), duration window, palette/mood, and voice/font rules.
- **Character / Visual Anchor**: Reference image path (`reference_image_path`) or Blender asset so parallel tracks match one aesthetic.
- **Do-Not-Touch Boundary**: Which directories or approved files must remain untouched (`inputs/` is always read-only!).

Serialize GUI focus cleanly via `acquire_ui_lock` / `release_ui_lock` before any desktop automation, while running pure render/design/voiceover tracks concurrently.

## 1b. Turn-1 Scene & Asset Sharding (Fast Parallel Path)

When a brief has multiple scenes, graphics, or audio lines, shard from Turn 1 instead of blocking sequentially:
- **Batch GenAI Calls Together**: Use `batch_generate_assets` or kick off async `start_video_jobs` immediately alongside image/TTS tasks and collect with `wait_for_video_jobs`.
- **Fast Draft Previews First**: Pass `quality="preview"` (`540x960 @ 24–30fps` / hardware H.264 / EEVEE 12-sample `stage_and_render_preview`) for `projects/<slug>/preview/` and reserve `quality="final"` (`1080x1920 @ 60fps` / high-sample Cycles) for `outputs/`.
- **Shard Independent Workers**: Run off-screen `coedit_media_editor`, `coedit_designer`, and headless `coedit_3d_artist` tracks simultaneously; invoke `coedit_qa_reviewer` once drafts land using single-pass `inspect_video_qc` (optionally producing `contact_sheet_png` / `cut_frames_png` in one pass).

## 2. Live Mid-Work Steering Protocol

When a user sends a prompt while production is underway (`[Mid-Task Course Adjustment from User]`):
1. **Acknowledge Immediately (1–2 plain sentences)**: Confirm what changed in everyday terms (no excuses, no technical stack dump).
2. **Preserve What Still Fits**: Do not discard good uploaded assets or aligned tracks unless they clash with the new direction.
3. **Update Brief & Redirect**: Call `save_creative_brief` / `update_project_checkpoint` if core mood/hook/script shifted, stop stale drafts cleanly, and re-brief only the affected subagents.

## 3. Conversational Review & Remake Loop (Brief, Preview & Delivery)

Never treat a review gate as a silent rubber stamp:
- **When Presenting a Brief, Preview, or Final Cut**:
  - Summarize in 3–4 short bullets *what creative choices you made* (hook, visual style, voice energy, music feel).
  - Ask 2–3 easy reaction questions (*"Does the opening grab attention fast enough? How's the voice/music vibe? Should we tighten pacing or rethink the concept?"*).
- **When the User Dislikes It or Asks for a Remake**:
  1. Clarify in 1–2 crisp questions *what* missed (pacing, script humor, voice, character look, or whole concept) unless already stated.
  2. Call `reset_project_for_revision(slug, scope="edit_only" | "full_rescript", reason=...)` so previous `working/`/`preview/`/`outputs/` drafts archive cleanly into `archive/v<N>/` (never touching `inputs/`) and stale QA state clears.
  3. Upgrade the work meaningfully — write a stronger hook/script, switch visual rhythm or angle, regenerate updated tracks, run fresh `coedit-vision` QA (`inspect_video_qc` / `inspect_image_metrics` / `inspect_audio_qc`), and present the new revision clearly for review.
