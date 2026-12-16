---
name: coedit-stickman-studio
description: Directing, scripting, designing, and rendering deterministic 60fps SVG/Canvas stickman animations (whiteboard explainer/comedy and dark cinematic action), synced to Gemini TTS voiceover and hybrid AI/FFmpeg scenes.
---

# CoEdit Stickman Directing, Scripting & Generation Studio

Render crisp, expressive, 100% limb-consistent stickman videos without AI anatomy warping by pairing **HTML/SVG/Canvas deterministic rigs** (`render_html_motion_frames`) with **Gemini TTS** (`generate_speech_gemini`), **NanoBanana painted backdrops** (`generate_image_gemini`), and **FFmpeg sound mixing** (`mix_audio_duck_normalize`).

## 1. Two Production Lanes (Pick or Blend)

- **Explainer / Comedy / Essay Lane** (Sam O'Nella / Casually Explained style):
  - Clean paper/chalkboard/matte canvas, thick expressive ink linework, articulated head tilt, reactive brows/eyes, snap pose switches (`neutral`, `point`, `shrug`, `smug`, `panicked`, `flip_desk`, `whiteboard_draw`), speech bubbles, arrows, and live animated charts/diagrams.
- **Cinematic Action / Fight / Neon Lane** (Alan Becker style):
  - Deep dusk or dark studio environment (procedural SVG or painted NanoBanana backdrop), colored stickman silhouettes (`#38bdf8` cyan, `#f97316` ember, crisp ivory ink), velocity squash-and-stretch dashes, shockwave rings, trail smears, and dynamic camera pans/shakes inside `window.__coeditSeek(t)`.

Start from [references/stickman-rig-template.html](references/stickman-rig-template.html), customizing its `TIMELINE` cue array and `THEME` (`"explainer"` vs `"action"`), then render deterministic frames via `render_html_motion_frames(html_path, output_path, width=..., height=..., fps=60, duration_sec=..., mode="mp4")`.

## 2. Scripting & Voice-Sync Craft

1. **Setup → Escalation → Visual Gag**: Keep narration tight (`130–160 wpm`), pause `0.25s–0.45s` on punchlines, and pair every comedic beat with a snap pose switch, prop pop-in (`diagram`, `mug`, `laptop`, `dollar`, `sword`), or eyebrow flick.
2. **Generate Voiceover First (`generate_speech_gemini`)**: Measure exact clip duration with `probe_media` / beat timestamps, write those exact `t` timestamps into the stickman HTML `TIMELINE` cues, and render silent video at matching `duration_sec`.
3. **Composite & Mix**: Attach voiceover, whoosh/pop SFX, and ducked music bed via `mix_audio_duck_normalize` and optional stylized captions via `apply_captions_and_look`.
4. **Fast Revision Support**: Because `TIMELINE`, dialogue lines, and expressions live in structured cues inside HTML, any mid-work feedback (*"make him panic on beat 2, use dark neon theme, faster dash"*) edits cleanly in seconds without re-generating random frames.

## 3. Multi-Source & QA Discipline

- Use `coedit-multisource-production` when blending NanoBanana scenery, Veo establishing sweeps (`generate_video_gemini`), or Blender 3D props with 2D stickmen.
- Verify every rendered stickman video via `coedit-visual-qa` (`inspect_video_qc`, `inspect_audio_qc`, `extract_cut_frames`) before `qa_verified`.
