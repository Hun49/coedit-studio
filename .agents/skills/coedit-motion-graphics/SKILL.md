---
name: coedit-motion-graphics
description: End-to-end MIT motion graphics, kinetic typography, launch films, continuous scenes, closed-form spring UI animations, and Playwright/Remotion subframe video rendering.
---

# CoEdit Motion Graphics & Launch Films

Produce studio-grade promo reels, SaaS/product launch films, UI motion ads, lyric/kinetic typography videos, and continuous camera animations without heavy desktop setups.

## Engine Selection

1. **HTML/CSS/Spring Launch Films (Best for UI reels, SaaS promos, kinetic headlines, cursors & morphs)**:
   - Load `product-launch-motion` for the creative methodology: single morphing shapes that never hard-cut awkwardly, blurred content cross-dissolves, real domain typography/metrics (no filler text), closed-form spring motion (`seek(t)`), and logo/CTA impact endings.
   - Render deterministic subframes via `coedit-genai` (`render_html_motion_frames`) using headless Playwright + FFmpeg into `projects/<slug>/working/` or `preview/` or `outputs/`.
   - Pair audio beats and SFX via `coedit-media` (`analyze_audio_beats`, `mix_audio_duck_normalize`) and add narration via `generate_speech_gemini` (if `GEMINI_API_KEY` is configured).
2. **React/Remotion 9:16 Compositing (`coedit-remotion-motion`)**:
   - Build reusable data-driven compositions inside `templates/remotion-studio/` when React component composition, Remotion timelines, or captioned vertical reels are needed.
3. **Optional External Packs (`find-skills`)**:
   - If the user asks specifically for upstream Remotion rules or HyperFrames registries (`remotion-best-practices` / `hyperframes`), suggest or install them via `npx skills add` using `find-skills`.

## Verification Contract

- Always verify rendered launch/motion videos with `coedit-vision` (`inspect_video_qc` with matching `expected_aspect` + `extract_contact_sheet` / `extract_cut_frames` visual inspection) before marking checkpoints approved.
