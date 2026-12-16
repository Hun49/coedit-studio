---
name: coedit-multisource-production
description: Combines uploaded footage, Gemini NanoBanana stills, Veo/Omni video clips, Blender 3D scenes, deterministic HTML/Playwright motion, Remotion, and Gemini TTS + SFX into one cohesive video.
---

# CoEdit Multi-Source Production Pipeline

Use this workflow whenever a creative piece blends multiple media sources instead of relying on a single generator.

## 1. Per-Shot Source Routing Matrix

Break the script into a beat sheet first (`0–3s hook`, `setup`, `escalations`, `climax/reveal`, `CTA/loop`), assigning each beat to the strongest engine:

| Beat Need | Best Source / Engine | Tool / Skill |
| :--- | :--- | :--- |
| Real user product / gameplay / talking head | Uploaded clips / gameplay in `inputs/` | `coedit-media` (`trim_concat_and_reframe`) |
| Character anchor / bespoke painted background / hero key-art | Gemini **NanoBanana** image gen/edit | `coedit-genai` (`generate_image_gemini`) |
| Cinematic establishing motion / surreal transition | Gemini **Veo / Omni** (prefer `image_path` anchor) | `coedit-genai` (`generate_video_gemini`) |
| Glossy 3D product / avatar turnaround / lighting | Headless or live **Blender** | `coedit-blender` (`stage_product_studio`, `animate_camera_move`) |
| Crisp UI cards, charts, kinetic type, 2D stickmen, callouts | **HTML/SVG/Playwright** or **Remotion** | `coedit-genai` (`render_html_motion_frames`) / `coedit-remotion-motion` |
| Character/narrator dialogue | **Gemini TTS** (`generate_speech_gemini`) | `coedit-genai` + `ai-voiceover` |
| Captions, ducked music beds & final normalization | **FFmpeg + faster-whisper** | `coedit-media` (`auto_cut_to_beats`, `mix_audio_duck_normalize`, `apply_captions_and_look`) |

## 2. Visual & Character Continuity Locks

- **Anchor First**: Generate the hero character/world turnaround or key frame via `generate_image_gemini` first and save in `projects/<slug>/working/anchors/`.
- **Propagate References**: Pass `reference_image_path` to subsequent `generate_image_gemini` variations and `image_path` (+ optional `last_frame_path`) to `generate_video_gemini` so clothing, palette, lighting, and face/avatar proportions stay consistent across shots.
- **Normalize Canvas Early**: Convert every incoming visual clip to exact project target aspect (`9:16` `1080x1920`, `16:9` `1920x1080`, or `1:1` `1080x1080`) and matching frame rate (`30` or `60` fps) before cutting, preventing stretch or aspect drift.
- **Audio Glue**: Keep dialogue/TTS crisp in the center, duck background music consistently via `mix_audio_duck_normalize`, and bridge harsh visual cuts with subtle whoosh/room transitions.

## 3. Sourcing Hygiene & Legal Safety

- Prefer user uploads (`inputs/`), procedural HTML/SVG/Blender assets generated in CoEdit, or properly licensed / AI-generated visuals. Never build deliverables from watermarked stock previews or unlicensed scraped videos.
- Verify mixed outputs end-to-end with `coedit-visual-qa` (`inspect_video_qc`, `inspect_audio_qc`, `extract_contact_sheet`) before delivery.
