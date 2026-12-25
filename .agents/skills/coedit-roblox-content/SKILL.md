---
name: coedit-roblox-content
description: Directing, scripting, multi-voice production, StudioMCP live playtests, Blender R6/R15 avatar staging, gameplay compositing, and high-CTR thumbnail/icon packaging for viral Roblox stories, Shorts, and trailers.
---

# CoEdit Roblox Video & Content Studio

Create scroll-stopping **Roblox viral `9:16` story Shorts**, block-world commentary/skits, machinima trailers, live Studio playtest captures, and high-CTR thumbnails/game icons.

## 1. Specialist Skill & MCP Routing

- **Luau, Studio Architecture & StudioMCP**: Read `roblox-brain`, `roblox-studio-mcp`, and `roblox-development` before authoring scripts, staging Studio scenes, capturing viewports, or automating solo/multiplayer playtests (via built-in `StudioMCP` or `@chrrxs/robloxstudio-mcp`).
- **3D Avatar & Set Renders**: Load `blender-modeling`, `blender-animation`, `rigging-animation`, and `blender-motion-state-inspection` when posing R6/R15 blocky characters or rendering Cycles/EEVEE cutaways.
- **Viral Story Directing, Scripting & Narration**: Follow `video-directing`, `video-scriptwriting`, `narrative-design`, `voiceover`, `short-form-video-script`, and `hook-writer`.

## 2. Production Lanes

Pick the matching lane from [references/roblox-formats-and-rigs.md](references/roblox-formats-and-rigs.md):
- **Viral Roblox `9:16` Story Shorts (8-Beat Retention Formula)**: Start with an instant `0–3s` Impossible Hook (`roblox_story_9x16` / gameplay / Blender R6/R15 close-up), change camera angles/cuts every `1.5–3s`, narrate crisp `150–200` word stories with highlighted center captions (`viral-word-pop` at `-14 LUFS`), layer whoosh/pop/block-thud Foley, and loop Beat 8 smoothly back to Beat 1.
- **Roblox Machinima / Lore / Game Trailers**: Stage Roblox R6/R15 `.obj`/`.mtl`/`.glb` exports in `coedit-blender` (`import_asset_and_frame`, `stage_product_studio`, `animate_camera_move`, `render_blender_preview`, `render_blender_final`), pair consistent anchors with `generate_image_gemini` (`reference_image_path`) + `generate_video_gemini`, and mix dramatic SFX.
- **Multi-Character Dialogue Skits**: Split lines per character and synthesize distinct voices via `generate_speech_gemini` (e.g., `Kore`, `Puck`, `Fenrir`, `Aoede`), ducking music via `mix_audio_duck_normalize`.
- **Roblox Thumbnails & Icons (`16:9` / `1:1`)**: High-saturation R6/R15 rim-lit focal pose + `1–4` crisp mobile-legible words (`coedit-designer`, `thumbnail-design`, verified with `inspect_image_metrics`).

## 3. Studio, Capture & QA Hygiene

- Use `probe_app_surface("Roblox Studio")` to inspect `StudioMCP` / `@chrrxs/robloxstudio-mcp` readiness, or capture consented Studio/Player windows cleanly (`open_file_in_app`, `run_ui_macro`, `acquire_ui_lock`, `release_ui_lock`, `capture_window_and_diff`).
- Rely on royalty-free synth/SFX beds + punchy Foley (`ai-music-and-sound`) and normalize with `mix_audio_duck_normalize`, `trim_concat_and_reframe`, and `apply_captions_and_look`.
- Always verify deliverables with `coedit-visual-qa` (`inspect_video_qc`, `inspect_image_metrics`, `inspect_audio_qc`) before `qa_verified`.
