---
name: coedit-roblox-content
description: Directing, scripting, multi-voice production, Blender R6/R15 avatar staging, gameplay compositing, and high-CTR thumbnail/icon packaging for Roblox videos, Shorts, and trailers.
---

# CoEdit Roblox Video & Content Studio

Create scroll-stopping Roblox Shorts, storytime/commentary videos, machinima trailers, and high-CTR YouTube thumbnails/game icons.

## 1. Format Routing

Pick the matching lane from [references/roblox-formats-and-rigs.md](references/roblox-formats-and-rigs.md):
- **Roblox `9:16` Shorts / Storytime / Meme Edits**: Open with an instant `0–1.5s` visual/verbal hook, layer clean gameplay or obby movement under expressive character cutaways, punch key moments with scale zoom/shake + readable bouncing captions (`coedit-media` + `coedit-remotion-motion`), and loop the ending smoothly.
- **Roblox Machinima / Lore / Game Trailers**: Stage Roblox R6/R15 character `.obj`/`.mtl` exports in `coedit-blender` (`import_asset_and_frame`, `stage_product_studio`, `animate_camera_move`), lock consistent avatar designs with `generate_image_gemini` (`reference_image_path`) + Veo image-to-video (`generate_video_gemini`), and mix dramatic SFX.
- **Multi-Character Dialogue Skits**: Split lines per character and synthesize distinct voices with `generate_speech_gemini` (alternating `voice_name` choices like `Kore`, `Puck`, `Fenrir`, `Aoede`), duck music cleanly beneath speech via `mix_audio_duck_normalize`.
- **Roblox Thumbnails & Icons (`16:9` / `1:1`)**: High-saturation focal avatar pose, glossy Cycles rim light or NanoBanana stylized GFX + strong color separation and at most 2–4 mobile-legible words (`coedit-designer`, `thumbnail-design`, verified with `inspect_image_metrics`).

## 2. Gameplay & Studio Capture Hygiene

- Prefer clean user gameplay clips in `projects/<slug>/inputs/` or consented OBS / Roblox Studio window capture coordinated via `.coedit/ui_lock.json` (`coedit-pc-control` — ask consent first!).
- Never strip Roblox UI watermarks destructively or use copyrighted music without clearance (`ai-music-and-sound`); rely on royalty-free synth/SFX beds + punchy Foley (pop, whoosh, UI ding, comedic thud).
- Always run `coedit-vision` (`inspect_video_qc` / `inspect_image_metrics`) on final renders before `qa_verified`.
