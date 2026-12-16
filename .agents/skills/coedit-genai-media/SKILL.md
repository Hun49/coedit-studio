---
name: coedit-genai-media
description: Unified Google Gemini AI image (NanoBanana Pro), video (Veo / Gemini Omni Flash), and speech (Gemini TTS) generation & editing workflow with automatic free local fallbacks.
---

# CoEdit Generative AI Media (Gemini)

Create or transform bespoke images, b-roll/hero video shots, multi-frame video transitions, and studio voiceovers cleanly inside `projects/<slug>/` using `coedit-genai`.

## Prerequisite Check

1. Call `genai_status` (from `coedit-genai`) first to verify whether `GEMINI_API_KEY` and `google-genai` are ready.
2. If `GEMINI_API_KEY` is missing:
   - Explain clearly in plain everyday English (no jargon) that the user can paste a Gemini API key in Studio Settings (or `.coedit/secrets.env`), **or** proceed immediately with CoEdit's free local engines (`coedit-motion-graphics`, `coedit-media`, `coedit-blender`). Never block a project silently.

## Generation Routing

- **AI Images, Edits & Product Staging Stills (`generate_image_gemini`)**:
  - Load `nanobanana-prompting` + `nano-banana` first for structured lighting, lens, materials, and negative-prompt discipline. Use image editing (`reference_image_path`) to keep product/brand consistency.
  - Pair generated stills with HTML/SVG typography via `coedit-ui-graphic-design` rather than relying on diffusion text for small UI labels.
- **AI Video Clips, Extensions & Frame Transitions (`generate_video_gemini`)**:
  - Load `omni-prompting`, `gemini-omni-flash-api`, `veo-3`, and `ai-video` for camera motion, physics continuity, and image-to-video / first-and-last-frame transitions (`image_path` / `last_frame_path`).
  - Pass generated clips into `trim_concat_and_reframe` / `auto_cut_to_beats` (`coedit-media`) or `coedit-motion-graphics` for retention editing and captions.
- **AI Voiceover & Narration (`generate_speech_gemini`)**:
  - Load `ai-voiceover` and `voice-builder` to match brand cadence and pacing cleanly, saving `.wav` directly for `mix_audio_duck_normalize`.

## QA Mandate

- Always verify generated outputs via `coedit-vision`: `inspect_image_metrics` for images, `inspect_video_qc` for videos, and `inspect_audio_qc` for speech `.wav` files before delivery.
