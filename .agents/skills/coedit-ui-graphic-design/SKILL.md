---
name: coedit-ui-graphic-design
description: Comprehensive UI/UX interface design, brand systems, social posters, banners, thumbnails, slide decks, and multi-channel asset production using CoEdit's design skills and renderers.
---

# CoEdit UI & Graphic Design

Design crisp product interfaces, landing-page mockups, brand boards, social carousels, YouTube/TikTok thumbnails, posters, and print/vector graphics.

## Workflow & Companion Skills

1. **Brand & Visual Direction First**:
   - Load `brand-profile`, `brand-guidelines`, and `voice-builder` when establishing identity, palette, voice, and guardrails before rendering pixels.
   - Load `frontend-design` + `design-system` for interactive web/desktop UI layouts, typography scale, spacing tokens, accessible contrast, and component structure.
   - Load `design`, `banner-design`, `thumbnail-design`, `slides`, `carousel-writer`, and `design-and-templates` for high-converting graphic campaigns.
2. **Choose the Best Rendering Target**:
   - **High-DPI UI Mockups, Cards, Slides & Social Graphics**: Author clean responsive HTML/CSS/SVG and render crystal-sharp PNG frames with `render_html_motion_frames(..., mode="png_still")`.
   - **Quick Stamped Thumbnails & Posters**: Call `create_thumbnail_or_poster` (`coedit-media`) or composite generated hero art cleanly.
   - **AI Hero Artwork / Backgrounds / Product Scenes**: Generate key visual plates with `generate_image_gemini` (`coedit-genai`) paired with `nanobanana-prompting`, then overlay clean SVG/HTML typography on top so lettering stays Razor-sharp.
   - **Vector / Adobe / Figma / Canva Workflows**: Export layered vector SVG via `create_illustrator_svg`, drive Photoshop/Illustrator ExtendScript (`photoshop_build_poster`, `run_extendscript`), or drive Figma/Canva in the user's browser via `coedit-browser-control`.
3. **Visual QA Gate**:
   - Run `inspect_image_metrics` (`coedit-vision`) and inspect every output PNG visually for contrast, framing, clipping, and text legibility before delivery.
