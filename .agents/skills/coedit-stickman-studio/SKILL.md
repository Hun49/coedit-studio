---
name: coedit-stickman-studio
description: Directing, scripting, designing, and rendering 60fps 2D SVG/Canvas and 3D Three.js/Blender stickman animations (whiteboard comedy, dark cinematic action, and viral 3D stickman story Shorts), synced to TTS voiceover, Foley, and highlighted captions.
---

# CoEdit Stickman Directing, Scripting & 3D Story Studio

Render crisp, expressive, zero-warp stickman stories by combining **deterministic 2D/3D rigs** (`render_html_motion_frames`, Three.js/WebGL scenes, `coedit-blender`, and `LynnColeArt/stickman` `.glb` rigs) with **voiceover** (`generate_speech_gemini`), **painted/3D environments**, and **FFmpeg mixing** (`mix_audio_duck_normalize`).

## 1. Specialist Skill Stack

- **3D & Stylized Stickman Engines**: Read `directing-stickman-videos` (20+ styles, sound & caption QA), `explainer-video` (`132` Three.js/Canvas YouTube styles including `casually-minimal-doodle`, `cgpgrey-stick-logic`, `desktop-stickman-studio`, `fern-3d-crime-room`), and `threejs-3d-graphics`.
- **3D Blender & Rigging**: Pair `coedit-blender-studio`, `blender-modeling`, `blender-animation`, `rigging-animation`, and `blender-motion-state-inspection` when staging volumetric 3D stickmen or `.glb` animated exports from `~/.coedit/tools/bin/stick-man`.
- **Viral Story Script, Pacing & Voiceover**: Read `video-directing`, `video-scriptwriting`, `narrative-design`, `voiceover`, `short-form-video-script`, and `hook-writer`.

## 2. Three Production Lanes (Pick or Blend)

- **3D Viral Story Shorts (`9:16` / `16:9` — Rick's Clips / Zack D. / Celyxi 3D style)**:
  - Low-poly/toon-cel or glowing 3D articulated stickman in dramatic dark slate/amber/crimson environments (`stickman_story_9x16` or `coedit-blender` Cycles/EEVEE sets).
  - Follow the **8-Beat Story Formula** (`0-3s` Impossible Hook -> Escalation -> Pivot -> Climax -> Twist -> Seamless Loop), **change camera orbit/zoom/pose every 2 seconds**, and burn centered word-highlighted captions (`viral-word-pop`) with `whoosh`/`pop`/`thud` Foley at `-14 LUFS`.
- **Explainer / Comedy / Essay Lane** (Sam O'Nella / Casually Explained):
  - Clean paper/matte canvas, expressive ink linework, snap pose switches, diagrams/charts, and dry comedic beats (`references/stickman-rig-template.html` with `THEME = "explainer"`).
- **Cinematic Action / Fight / Neon Lane** (Alan Becker):
  - Deep dusk/neon dark studio, cyan/ember stickmen, squash-and-stretch dashes, shockwave rings, trail smears, and camera shake (`references/stickman-rig-template.html` with `THEME = "action"`).

## 3. Deterministic Voice-Synced Render Loop

1. **Audio-First Timing**: Generate narration first via `generate_speech_gemini` (or `voiceover` local TTS fallback), measure word/beat timestamps via `probe_media` / `transcribe_captions` / `analyze_audio_beats`, and lock exact cue times `t` inside HTML `TIMELINE` or Blender `animate_camera_move`.
2. **Zero Static Frames**: Render via `render_html_motion_frames` (`width=1080, height=1920, fps=60` for Shorts or `1920x1080` for YouTube) or `render_blender_preview` / `render_blender_final`.
3. **Mix & QA**: Layer music ducking + whoosh/impact SFX via `mix_audio_duck_normalize`, style captions with `apply_captions_and_look`, and verify every output with `coedit-visual-qa` (`inspect_video_qc`, `inspect_audio_qc`, `extract_cut_frames`) before `qa_verified`.
